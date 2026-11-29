import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { Types } from "mongoose";
import { Temporal } from "@js-temporal/polyfill";

import { config } from "../config/env.js";
import StaffAccess, { type StaffPermission } from "../models/access/StaffAccess.js";
import AttendanceRecord, { type ILocationEvidence } from "../models/attendance/AttendanceRecord.js";
import AttendanceDevice from "../models/attendance/AttendanceDevice.js";
import BranchAttendanceSettings from "../models/attendance/BranchAttendanceSettings.js";
import Branch from "../models/business/Branch.js";
import Employee from "../models/staff/Employee.js";
import EmployeeSchedule from "../models/scheduling/EmployeeSchedule.js";
import TimeOff from "../models/scheduling/TimeOff.js";
import { recordAudit, type AuditActorContext } from "./audit.service.js";
import { redisService } from "./redis.service.js";
import { ApiError } from "../utils/ApiError.js";
import { withTransaction } from "../utils/database.js";
import type { AttendanceAction, AttendanceCorrection, AttendanceDecision, AttendanceList, AttendanceManual, AttendanceSettingsInput } from "../validation/attendance.schemas.js";

type Scope = { allBranches: boolean; branchIds: Types.ObjectId[]; permissions: StaffPermission[] };
const oid = (value: string) => new Types.ObjectId(value);
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const dateAt = (time: Date) => Temporal.Instant.fromEpochMilliseconds(time.getTime()).toZonedDateTimeISO(config.TIME_ZONE);
const localDate = (time: Date) => dateAt(time).toPlainDate().toString();
const minuteDiff = (later: Date, earlier: Date) => Math.max(0, Math.round((later.getTime() - earlier.getTime()) / 60000));
const consumedBreakMinutes = (breaks: Array<{ startAt: Date; endAt: Date }> | undefined, start: Date, end: Date) =>
  Math.round((breaks ?? []).reduce((sum, entry) => sum + Math.max(0, Math.min(end.getTime(), new Date(entry.endAt).getTime()) - Math.max(start.getTime(), new Date(entry.startAt).getTime())), 0) / 60000);
const asInstant = (date: string, clock: string) => {
  const [year, month, day] = date.split("-").map(Number);
  const [hour, minute] = clock.split(":").map(Number);
  return new Date(Temporal.ZonedDateTime.from({ timeZone: config.TIME_ZONE, year, month, day, hour, minute }).epochMilliseconds);
};
const radians = (degrees: number) => degrees * Math.PI / 180;
const haversine = (a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }) => {
  const latitude = radians(b.latitude - a.latitude);
  const longitude = radians(b.longitude - a.longitude);
  const x = Math.sin(latitude / 2) ** 2 + Math.cos(radians(a.latitude)) * Math.cos(radians(b.latitude)) * Math.sin(longitude / 2) ** 2;
  return Math.round(6371008.8 * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x)));
};
const publicDevice = (device: { toObject: () => Record<string, unknown> }) => {
  const { secretHash: _secretHash, ...safe } = device.toObject();
  void _secretHash;
  return safe;
};

class AttendanceService {
  async scope(userId: string, permission: StaffPermission): Promise<Scope> {
    const access = await StaffAccess.findOne({ userId: oid(userId), status: "active" }).lean();
    if (!access || !access.permissions.includes(permission)) throw ApiError.forbidden("Attendance permission is required", "ATTENDANCE_FORBIDDEN");
    return access;
  }

  private assertBranch(scope: Scope, branchId: string): void {
    if (!scope.allBranches && !scope.branchIds.some((id) => id.toString() === branchId)) {
      throw ApiError.forbidden("Branch is outside your access scope", "BRANCH_ACCESS_FORBIDDEN");
    }
  }

  private async ownEmployee(userId: string) {
    const employee = await Employee.findOne({ userId: oid(userId), status: "active" });
    if (!employee) throw ApiError.forbidden("An active employee profile is required", "EMPLOYEE_PROFILE_REQUIRED");
    return employee;
  }

  private async branchSettings(branchId: string) {
    const [branch, settings] = await Promise.all([
      Branch.findOne({ _id: oid(branchId), isActive: true }).lean(),
      BranchAttendanceSettings.findOne({ branchId: oid(branchId) }).lean(),
    ]);
    if (!branch) throw ApiError.notFound("Active branch not found", "BRANCH_NOT_FOUND");
    if (!settings?.enabled) throw ApiError.forbidden("Attendance is not enabled at this branch", "ATTENDANCE_DISABLED");
    return settings;
  }

  private async shift(employeeId: Types.ObjectId, branchId: Types.ObjectId, now: Date) {
    const today = localDate(now);
    const yesterday = Temporal.PlainDate.from(today).subtract({ days: 1 }).toString();
    const schedules = await EmployeeSchedule.find({ employeeId, branchId, status: "active", effectiveFrom: { $lte: today },
      $or: [{ effectiveUntil: { $exists: false } }, { effectiveUntil: { $gte: yesterday } }] }).sort({ effectiveFrom: -1 }).lean();
    for (const date of [yesterday, today]) {
      const weekday = Temporal.PlainDate.from(date).dayOfWeek % 7;
      const schedule = schedules.find((entry) => entry.effectiveFrom <= date && (!entry.effectiveUntil || entry.effectiveUntil >= date) && entry.days.some((day) => day.dayOfWeek === weekday));
      const day = schedule?.days.find((entry) => entry.dayOfWeek === weekday);
      if (!day) continue;
      for (const interval of day.shifts) {
        const startAt = asInstant(date, interval.start);
        const endAt = asInstant(date, interval.end);
        if (endAt <= startAt) endAt.setUTCDate(endAt.getUTCDate() + 1);
        if (date === yesterday && now > new Date(endAt.getTime() + 4 * 3600000)) continue;
        const breaks = day.breaks.map((item) => ({ startAt: asInstant(date, item.start), endAt: asInstant(date, item.end) }));
        const breakMinutes = breaks.reduce((sum, item) => sum + Math.max(0, (item.endAt.getTime() - item.startAt.getTime()) / 60000), 0);
        return { date, snapshot: { startAt, endAt, breakMinutes: Math.round(breakMinutes), breaks, scheduleId: schedule!._id } };
      }
    }
    return { date: today, snapshot: undefined };
  }

  private evidence(location: NonNullable<AttendanceAction["location"]>, settings: Awaited<ReturnType<AttendanceService["branchSettings"]>>, now: Date): ILocationEvidence {
    const capturedAt = new Date(location.capturedAt);
    if (now.getTime() - capturedAt.getTime() > 90_000 || capturedAt.getTime() - now.getTime() > 5000) {
      throw ApiError.badRequest("Location is stale. Obtain a fresh GPS reading", "LOCATION_STALE");
    }
    if (location.accuracy > settings.maximumAccuracyMeters) {
      throw ApiError.badRequest(`GPS accuracy must be within ${settings.maximumAccuracyMeters} metres`, "LOCATION_INACCURATE");
    }
    const distanceMeters = haversine(location, settings);
    if (distanceMeters > settings.radiusMeters) throw ApiError.forbidden(`You are ${distanceMeters} metres from the branch; move within ${settings.radiusMeters} metres`, "OUTSIDE_GEOFENCE");
    return { latitude: location.latitude, longitude: location.longitude, accuracyMeters: location.accuracy, capturedAt,
      distanceMeters, insideGeofence: true, verified: true };
  }

  private async verifyDevice(employeeId: Types.ObjectId, deviceId: string, secret: string, requireApproved: boolean, audit: AuditActorContext) {
    const device = await AttendanceDevice.findOne({ deviceId }).select("+secretHash");
    if (device && !device.employeeId.equals(employeeId)) {
      await recordAudit({ context: audit, action: "attendance.device.cross_account_attempt", entityType: "AttendanceDevice", entityId: device._id,
        changes: { attemptedEmployeeId: employeeId } });
    }
    if (!device || !device.employeeId.equals(employeeId)) throw ApiError.forbidden("This device is not enrolled for your account", "DEVICE_UNRECOGNIZED");
    const candidate = Buffer.from(digest(secret), "hex");
    const expected = Buffer.from(device.secretHash, "hex");
    if (candidate.length !== expected.length || !timingSafeEqual(candidate, expected)) throw ApiError.forbidden("Device credential is invalid", "DEVICE_UNRECOGNIZED");
    if (device.status === "revoked" || device.status === "rejected") throw ApiError.forbidden("This device has been blocked", "DEVICE_BLOCKED");
    if (requireApproved && device.status !== "approved") throw ApiError.forbidden("This device is awaiting administrator approval", "DEVICE_PENDING_APPROVAL");
    await AttendanceDevice.updateOne({ _id: device._id }, { $set: { lastSeenAt: new Date() } });
    return device;
  }

  async registerDevice(userId: string, input: { deviceId: string; label: string; browser?: string; os?: string }, audit: AuditActorContext) {
    await this.scope(userId, "view_own_attendance");
    const employee = await this.ownEmployee(userId);
    const existing = await AttendanceDevice.findOne({ deviceId: input.deviceId });
    if (existing) {
      if (!existing.employeeId.equals(employee._id)) {
        await recordAudit({ context: audit, action: "attendance.device.shared_attempt", entityType: "AttendanceDevice", entityId: existing._id,
          changes: { attemptedEmployeeId: employee.id } });
        throw ApiError.conflict("This browser credential is already associated with another employee. Contact an administrator", "DEVICE_SHARED_SUSPECTED");
      }
      throw ApiError.conflict("Device already enrolled. Restore its saved credential or ask an administrator to revoke it", "DEVICE_ALREADY_ENROLLED");
    }
    const secret = randomBytes(32).toString("base64url");
    return withTransaction(async (session) => {
      const [device] = await AttendanceDevice.create([{ employeeId: employee._id, deviceId: input.deviceId, secretHash: digest(secret),
        label: input.label, browser: input.browser, os: input.os, status: "pending" }], { session });
      await recordAudit({ context: audit, action: "attendance.device.enrolled", entityType: "AttendanceDevice", entityId: device._id,
        changes: { employeeId: employee.id, status: "pending" } }, session);
      return { device: publicDevice(device), deviceSecret: secret };
    });
  }

  async myDevices(userId: string) {
    await this.scope(userId, "view_own_attendance");
    const employee = await this.ownEmployee(userId);
    return AttendanceDevice.find({ employeeId: employee._id }).select("-secretHash").sort({ lastSeenAt: -1 }).lean();
  }

  async myState(userId: string) {
    const scope = await this.scope(userId, "view_own_attendance");
    const employee = await this.ownEmployee(userId);
    const open = await AttendanceRecord.findOne({ employeeId: employee._id, status: "OPEN" }).lean();
    const today = localDate(new Date());
    const todayRecord = open ?? await AttendanceRecord.findOne({ employeeId: employee._id, attendanceDate: today }).sort({ createdAt: -1 }).lean();
    const onApprovedLeave = !open && await TimeOff.exists({ employeeId: employee._id, status: "approved", startAt: { $lte: new Date() }, endAt: { $gt: new Date() } });
    const branches = await Branch.find({ _id: { $in: employee.branchIds.filter((id) => scope.allBranches || scope.branchIds.some((allowed) => allowed.equals(id))) }, isActive: true }).select("name code").lean();
    const settings = await BranchAttendanceSettings.find({ branchId: { $in: branches.map((branch) => branch._id) }, enabled: true }).select("-__v").lean();
    return { employee, state: open ? "CHECKED_IN" : onApprovedLeave ? "ON_LEAVE" : todayRecord?.status === "COMPLETED" ? "CHECKED_OUT" : todayRecord?.status === "MISSED" ? "MISSED" : todayRecord?.status === "ON_LEAVE" ? "ON_LEAVE" : "NOT_CHECKED_IN", record: todayRecord,
      currentWorkedMinutes: open?.checkInAt ? Math.max(0, minuteDiff(new Date(), open.checkInAt) - consumedBreakMinutes(open.shift?.breaks, open.checkInAt, new Date())) : todayRecord?.workedMinutes ?? 0,
      branches: branches.map((branch) => ({ ...branch, attendance: settings.find((item) => item.branchId.equals(branch._id)) ?? null })), timeZone: config.TIME_ZONE, serverNow: new Date() };
  }

  async mutateOwn(userId: string, mode: "check-in" | "check-out", input: AttendanceAction, key: string, audit: AuditActorContext) {
    const scope = await this.scope(userId, "view_own_attendance");
    const employee = await this.ownEmployee(userId);
    this.assertBranch(scope, input.branchId);
    if (!employee.branchIds.some((id) => id.toString() === input.branchId)) throw ApiError.forbidden("You are not assigned to this branch", "EMPLOYEE_BRANCH_FORBIDDEN");
    const requestHash = digest(JSON.stringify({ mode, branchId: input.branchId, deviceId: input.deviceId, credentialHash: digest(input.deviceSecret), location: input.location, note: input.note }));
    const replayField = mode === "check-in" ? "checkInRequestHash" : "checkOutRequestHash";
    const previous = await AttendanceRecord.findOne({ employeeId: employee._id, [mode === "check-in" ? "checkInKey" : "checkOutKey"]: key });
    if (previous) {
      if (previous[replayField] !== requestHash) throw ApiError.conflict("Idempotency key was used for a different request", "IDEMPOTENCY_CONFLICT");
      return previous;
    }
    const lock = await redisService.acquireLock(`attendance:${employee.id}`, 15_000);
    if (!lock) throw ApiError.conflict("An attendance action is in progress. Retry shortly with the same key", "ATTENDANCE_BUSY");
    try {
      const again = await AttendanceRecord.findOne({ employeeId: employee._id, [mode === "check-in" ? "checkInKey" : "checkOutKey"]: key });
      if (again) {
        if (again[replayField] !== requestHash) throw ApiError.conflict("Idempotency key was used for a different request", "IDEMPOTENCY_CONFLICT");
        return again;
      }
      const now = new Date();
      const settings = await this.branchSettings(input.branchId);
      const device = await this.verifyDevice(employee._id, input.deviceId, input.deviceSecret, settings.requireApprovedDevice, audit);
      let evidence: ILocationEvidence | undefined;
      if (!input.location && (mode === "check-in" || settings.requireLocation)) {
        throw ApiError.badRequest("A fresh GPS reading is required for this attendance action", "LOCATION_REQUIRED");
      }
      try { if (input.location) evidence = this.evidence(input.location, settings, now); }
      catch (error) {
        await redisService.incrementWithExpiry(`attendance:failed-location:${employee.id}`, 86_400);
        throw error;
      }
      if (mode === "check-in") {
        if (!evidence || !input.location) throw ApiError.badRequest("Check-in requires verified location", "LOCATION_REQUIRED");
        if (await AttendanceRecord.exists({ employeeId: employee._id, status: "OPEN" })) throw ApiError.conflict("You are already checked in", "ALREADY_CHECKED_IN");
        const shift = await this.shift(employee._id, oid(input.branchId), now);
        if (await AttendanceRecord.exists({ employeeId: employee._id, branchId: oid(input.branchId), attendanceDate: shift.date })) {
          throw ApiError.conflict("An attendance record already exists for this shift date; ask an administrator to review it", "ATTENDANCE_DATE_EXISTS");
        }
        if (shift.snapshot && now.getTime() < shift.snapshot.startAt.getTime() - settings.earlyCheckInMinutes * 60000) {
          throw ApiError.forbidden("It is too early to check in for your shift", "CHECK_IN_TOO_EARLY");
        }
        const leave = await TimeOff.exists({ employeeId: employee._id, status: "approved", startAt: { $lte: now }, endAt: { $gt: now },
          $or: [{ allBranches: true }, { branchIds: oid(input.branchId) }] });
        if (leave) throw ApiError.conflict("You are on approved leave. Ask an administrator to review", "APPROVED_LEAVE_CONFLICT");
        const lateMinutes = shift.snapshot ? Math.max(0, minuteDiff(now, shift.snapshot.startAt) - settings.lateGraceMinutes) : 0;
        const recent = await AttendanceRecord.findOne({ employeeId: employee._id, checkOutAt: { $lt: now, $gt: new Date(now.getTime() - 4 * 3600000) } }).sort({ checkOutAt: -1 }).lean();
        const travelMinutes = recent?.checkOutAt ? minuteDiff(now, recent.checkOutAt) : 0;
        const travelKm = recent?.checkOutLocation ? haversine(input.location, recent.checkOutLocation) / 1000 : 0;
        const failedLocationCount = await redisService.get<number>(`attendance:failed-location:${employee.id}`);
        const riskFlags = [device.status !== "approved" ? "UNAPPROVED_DEVICE" : "", !shift.snapshot ? "NO_SCHEDULE" : "", lateMinutes > 120 ? "VERY_LATE" : "",
          travelMinutes && travelKm / (travelMinutes / 60) > 160 ? "IMPOSSIBLE_TRAVEL" : "",
          (failedLocationCount ?? 0) >= 3 ? "REPEATED_LOCATION_FAILURES" : ""].filter(Boolean);
        return withTransaction(async (session) => {
          const [record] = await AttendanceRecord.create([{ employeeId: employee._id, branchId: oid(input.branchId), attendanceDate: shift.date,
            shift: shift.snapshot, checkInAt: now, checkInLocation: evidence, checkInDeviceId: device._id, checkInKey: key, checkInRequestHash: requestHash,
            source: "EMPLOYEE_WEB", status: "OPEN", approvalStatus: settings.requireAdminApproval || riskFlags.length ? "PENDING" : "APPROVED",
            lateMinutes, breakMinutes: 0, riskFlags, employeeNote: input.note, createdBy: oid(userId), updatedBy: oid(userId) }], { session });
          await recordAudit({ context: audit, action: "attendance.check_in", entityType: "AttendanceRecord", entityId: record._id,
            changes: { branchId: input.branchId, location: evidence, deviceId: device.id, riskFlags } }, session);
          return record;
        });
      }
      const open = await AttendanceRecord.findOne({ employeeId: employee._id, status: "OPEN" });
      if (!open) throw ApiError.conflict("No open check-in was found", "NOT_CHECKED_IN");
      if (open.branchId.toString() !== input.branchId) throw ApiError.conflict("Check out at the same branch where you checked in", "BRANCH_MISMATCH");
      const breakMinutes = consumedBreakMinutes(open.shift?.breaks, open.checkInAt!, now);
      const workedMinutes = Math.max(0, minuteDiff(now, open.checkInAt!) - breakMinutes);
      const earlyDepartureMinutes = open.shift ? Math.max(0, minuteDiff(open.shift.endAt, now) - settings.checkoutGraceMinutes) : 0;
      const overtimeMinutes = open.shift ? Math.max(0, minuteDiff(now, open.shift.endAt) - settings.overtimeAfterMinutes) : 0;
      const checkoutRiskFlags = [earlyDepartureMinutes > 120 ? "VERY_EARLY_DEPARTURE" : "", !evidence ? "CHECKOUT_LOCATION_MISSING" : ""].filter(Boolean);
      return withTransaction(async (session) => {
        const record = await AttendanceRecord.findOneAndUpdate({ _id: open._id, status: "OPEN" }, { $set: { status: "COMPLETED", checkOutAt: now,
          checkOutLocation: evidence, checkOutDeviceId: device._id, checkOutKey: key, checkOutRequestHash: requestHash, breakMinutes, workedMinutes, earlyDepartureMinutes, overtimeMinutes, updatedBy: oid(userId),
          ...(checkoutRiskFlags.length ? { approvalStatus: "PENDING" } : {}) },
          ...(checkoutRiskFlags.length ? { $addToSet: { riskFlags: { $each: checkoutRiskFlags } } } : {}) }, { new: true, runValidators: true, session });
        if (!record) throw ApiError.conflict("Attendance was already checked out", "ALREADY_CHECKED_OUT");
        await recordAudit({ context: audit, action: "attendance.check_out", entityType: "AttendanceRecord", entityId: record._id,
          changes: { location: evidence, deviceId: device.id, workedMinutes } }, session);
        return record;
      });
    } finally { await redisService.releaseLock(`attendance:${employee.id}`, lock); }
  }

  async list(userId: string, query: AttendanceList, own = false) {
    const scope = await this.scope(userId, own ? "view_own_attendance" : "manage_attendance");
    const filter: Record<string, unknown> = {};
    if (own) filter.employeeId = (await this.ownEmployee(userId))._id;
    else if (query.employeeId) {
      const employee = await Employee.findById(query.employeeId).lean();
      if (!employee || !employee.branchIds.some((id) => scope.allBranches || scope.branchIds.some((allowed) => allowed.equals(id)))) throw ApiError.notFound("Employee not found in your branch scope");
      filter.employeeId = oid(query.employeeId);
    }
    if (query.branchId) { this.assertBranch(scope, query.branchId); filter.branchId = oid(query.branchId); }
    else if (!scope.allBranches) filter.branchId = { $in: scope.branchIds };
    if (query.from || query.to) filter.attendanceDate = { ...(query.from ? { $gte: query.from } : {}), ...(query.to ? { $lte: query.to } : {}) };
    if (query.status) filter.status = query.status;
    if (query.approvalStatus) filter.approvalStatus = query.approvalStatus;
    if (query.risk) filter["riskFlags.0"] = query.risk === "yes" ? { $exists: true } : { $exists: false };
    if (query.deviceId) filter.$or = [{ checkInDeviceId: oid(query.deviceId) }, { checkOutDeviceId: oid(query.deviceId) }];
    const [items, total] = await Promise.all([AttendanceRecord.find(filter).sort({ attendanceDate: -1, checkInAt: -1 }).skip((query.page - 1) * query.limit).limit(query.limit).populate("employeeId", "name employeeCode").populate("branchId", "name code").lean(), AttendanceRecord.countDocuments(filter)]);
    return { items, pagination: { page: query.page, limit: query.limit, total,
      totalPages: Math.ceil(total / query.limit), hasNextPage: query.page * query.limit < total, hasPreviousPage: query.page > 1 } };
  }

  async detail(userId: string, id: string, own = false) {
    const scope = await this.scope(userId, own ? "view_own_attendance" : "manage_attendance");
    const record = await AttendanceRecord.findById(id).lean();
    if (!record) throw ApiError.notFound("Attendance record not found");
    if (own) { const employee = await this.ownEmployee(userId); if (!record.employeeId.equals(employee._id)) throw ApiError.notFound("Attendance record not found"); }
    else this.assertBranch(scope, record.branchId.toString());
    if (own) return record;
    const branchAttendance = await BranchAttendanceSettings.findOne({ branchId: record.branchId }).select("latitude longitude radiusMeters maximumAccuracyMeters").lean();
    return { ...record, branchAttendance };
  }

  async settings(userId: string, branchId: string, input?: AttendanceSettingsInput, audit?: AuditActorContext) {
    const scope = await this.scope(userId, "manage_attendance_settings");
    this.assertBranch(scope, branchId);
    if (!await Branch.exists({ _id: oid(branchId), isActive: true })) throw ApiError.notFound("Active branch not found");
    if (!input) return BranchAttendanceSettings.findOne({ branchId: oid(branchId) }).lean();
    if (!audit) throw ApiError.badRequest("Audit context is required for settings changes");
    return withTransaction(async (session) => {
      const before = await BranchAttendanceSettings.findOne({ branchId: oid(branchId) }).session(session).lean();
      const after = await BranchAttendanceSettings.findOneAndUpdate({ branchId: oid(branchId) }, { $set: input, $setOnInsert: { branchId: oid(branchId) } }, { upsert: true, new: true, runValidators: true, session });
      await recordAudit({ context: audit, action: "attendance.settings.updated", entityType: "BranchAttendanceSettings", entityId: after._id,
        changes: { before, after: input } }, session);
      return after;
    });
  }

  async adminDevices(userId: string, query: { branchId?: string; employeeId?: string; status?: "pending" | "approved" | "rejected" | "revoked"; page: number; limit: number }) {
    const scope = await this.scope(userId, "manage_attendance_devices");
    if (query.branchId) this.assertBranch(scope, query.branchId);
    const employees = await Employee.find({ ...(query.employeeId ? { _id: oid(query.employeeId) } : {}),
      branchIds: query.branchId ? oid(query.branchId) : { $in: scope.allBranches ? (await Branch.find().distinct("_id")) : scope.branchIds } }).select("_id").lean();
    const filter = { employeeId: { $in: employees.map((e) => e._id) }, ...(query.status ? { status: query.status } : {}) };
    const [items, total] = await Promise.all([AttendanceDevice.find(filter).select("-secretHash").populate("employeeId", "name employeeCode").sort({ createdAt: -1 }).skip((query.page - 1) * query.limit).limit(query.limit).lean(), AttendanceDevice.countDocuments(filter)]);
    return { items, pagination: { page: query.page, limit: query.limit, total, totalPages: Math.ceil(total / query.limit),
      hasNextPage: query.page * query.limit < total, hasPreviousPage: query.page > 1 } };
  }

  async updateDevice(userId: string, id: string, input: { status?: "approved" | "rejected" | "revoked"; label?: string }, audit: AuditActorContext, own = false) {
    const scope = await this.scope(userId, own ? "view_own_attendance" : "manage_attendance_devices");
    const device = await AttendanceDevice.findById(id);
    if (!device) throw ApiError.notFound("Device not found");
    const employee = await Employee.findById(device.employeeId);
    if (!employee || (own ? employee.userId?.toString() !== userId : !employee.branchIds.some((branch) => scope.allBranches || scope.branchIds.some((allowed) => allowed.equals(branch))))) throw ApiError.notFound("Device not found");
    if (own && input.status !== "revoked" && input.status !== undefined) throw ApiError.forbidden("Only administrators can approve devices");
    if (device.status === "revoked" && input.status && input.status !== "revoked") throw ApiError.conflict("A revoked device must be re-enrolled");
    const previousValues = { status: device.status, label: device.label };
    const lockKey = `attendance:device-approval:${employee.id}`;
    const lock = input.status === "approved" ? await redisService.acquireLock(lockKey, 10_000) : null;
    if (input.status === "approved" && !lock) throw ApiError.conflict("Another device approval is in progress. Retry shortly", "DEVICE_APPROVAL_BUSY");
    try {
      if (input.status === "approved") {
        const settings = await BranchAttendanceSettings.find({ branchId: { $in: employee.branchIds }, enabled: true }).lean();
        const maximum = settings.length ? Math.min(...settings.map((item) => item.maxApprovedDevices)) : 2;
        const count = await AttendanceDevice.countDocuments({ employeeId: employee._id, status: "approved", _id: { $ne: device._id } });
        if (count >= maximum) throw ApiError.conflict("Approved device limit reached");
        device.approvedBy = oid(userId); device.approvedAt = new Date();
      }
      if (input.status === "revoked") { device.revokedBy = oid(userId); device.revokedAt = new Date(); }
      if (input.status) device.status = input.status;
      if (input.label) device.label = input.label;
      await withTransaction(async (session) => {
        await device.save({ session });
        await recordAudit({ context: audit, action: "attendance.device.updated", entityType: "AttendanceDevice", entityId: device._id,
          changes: { employeeId: employee.id, previousValues, newValues: { status: device.status, label: device.label } } }, session);
      });
      return publicDevice(device);
    } finally { if (lock) await redisService.releaseLock(lockKey, lock); }
  }

  async manual(userId: string, input: AttendanceManual, audit: AuditActorContext) {
    const scope = await this.scope(userId, "manage_attendance"); this.assertBranch(scope, input.branchId);
    const employee = await Employee.findById(input.employeeId).lean();
    if (!employee || !employee.branchIds.some((id) => id.toString() === input.branchId)) throw ApiError.badRequest("Employee is not assigned to this branch");
    const checkInAt = new Date(input.checkInAt), checkOutAt = input.checkOutAt ? new Date(input.checkOutAt) : undefined;
    if (localDate(checkInAt) !== input.attendanceDate) throw ApiError.badRequest("Check-in date must match attendance date in salon timezone");
    if (checkOutAt && minuteDiff(checkOutAt, checkInAt) > 1440) throw ApiError.badRequest("A shift cannot exceed 24 hours");
    return withTransaction(async (session) => {
      if (await AttendanceRecord.exists({ employeeId: employee._id, branchId: oid(input.branchId), attendanceDate: input.attendanceDate }).session(session)) throw ApiError.conflict("An attendance record already exists for this employee, date and branch");
      const [record] = await AttendanceRecord.create([{ employeeId: employee._id, branchId: oid(input.branchId), attendanceDate: input.attendanceDate,
        checkInAt, checkOutAt, source: "ADMIN_MANUAL", status: checkOutAt ? "COMPLETED" : "OPEN", approvalStatus: "PENDING",
        workedMinutes: checkOutAt ? minuteDiff(checkOutAt, checkInAt) : 0, riskFlags: ["ADMIN_MANUAL", "LOCATION_NOT_VERIFIED", "DEVICE_NOT_VERIFIED"],
        adminNote: input.adminNote, createdBy: oid(userId), updatedBy: oid(userId) }], { session });
      await recordAudit({ context: audit, action: "attendance.manual_created", entityType: "AttendanceRecord", entityId: record._id,
        changes: { reason: input.reason, newValues: input } }, session);
      return record;
    });
  }

  async correct(userId: string, id: string, input: AttendanceCorrection, audit: AuditActorContext) {
    const previous = await this.detail(userId, id);
    const scope = await this.scope(userId, "manage_attendance"); this.assertBranch(scope, previous.branchId.toString());
    const checkInAt = input.checkInAt ? new Date(input.checkInAt) : previous.checkInAt;
    const checkOutAt = input.checkOutAt === null ? undefined : input.checkOutAt ? new Date(input.checkOutAt) : previous.checkOutAt;
    if (!checkInAt || (checkOutAt && checkOutAt <= checkInAt)) throw ApiError.badRequest("Checkout must follow check-in");
    if (localDate(checkInAt) !== previous.attendanceDate) throw ApiError.badRequest("Correction cannot move the attendance date; create a new record instead");
    return withTransaction(async (session) => {
      const record = await AttendanceRecord.findOneAndUpdate({ _id: oid(id), __v: (previous as { __v?: number }).__v }, { $set: {
        checkInAt, checkOutAt, source: "ADMIN_CORRECTION", status: checkOutAt ? "COMPLETED" : "OPEN", approvalStatus: "PENDING", adminNote: input.adminNote,
        workedMinutes: checkOutAt ? Math.max(0, minuteDiff(checkOutAt, checkInAt) - previous.breakMinutes) : 0, updatedBy: oid(userId),
      }, $addToSet: { riskFlags: { $each: ["ADMIN_CORRECTION", "TIMES_NOT_GPS_VERIFIED"] } }, $inc: { __v: 1 } }, { new: true, runValidators: true, session });
      if (!record) throw ApiError.conflict("Record changed; reload before correcting");
      await recordAudit({ context: audit, action: "attendance.corrected", entityType: "AttendanceRecord", entityId: record._id,
        changes: { reason: input.reason, previousValues: previous, newValues: { checkInAt, checkOutAt, adminNote: input.adminNote } } }, session);
      return record;
    });
  }

  async decide(userId: string, id: string, input: AttendanceDecision, audit: AuditActorContext) {
    const scope = await this.scope(userId, "approve_attendance");
    const before = await AttendanceRecord.findById(id).lean();
    if (!before) throw ApiError.notFound("Attendance record not found"); this.assertBranch(scope, before.branchId.toString());
    return withTransaction(async (session) => {
      const record = await AttendanceRecord.findOneAndUpdate({ _id: oid(id), __v: (before as { __v?: number }).__v }, { $set: {
        ...(input.decision === "CORRECTION_REQUESTED" ? { approvalStatus: "PENDING", correctionRequestedAt: new Date() } : { approvalStatus: input.decision }),
        adminNote: input.remark, decidedBy: oid(userId), decidedAt: new Date(), updatedBy: oid(userId),
      }, $inc: { __v: 1 } }, { new: true, session });
      if (!record) throw ApiError.conflict("Record changed; reload before deciding");
      await recordAudit({ context: audit, action: `attendance.${input.decision.toLowerCase()}`, entityType: "AttendanceRecord", entityId: record._id,
        changes: { previousValues: { approvalStatus: before.approvalStatus, adminNote: before.adminNote, decidedBy: before.decidedBy, decidedAt: before.decidedAt },
          newValues: { approvalStatus: record.approvalStatus, adminNote: record.adminNote, decidedBy: record.decidedBy, decidedAt: record.decidedAt },
          decision: input.decision, reason: input.remark } }, session);
      return record;
    });
  }

  async stats(userId: string, query: AttendanceList) {
    const scope = await this.scope(userId, "manage_attendance");
    if (query.branchId) this.assertBranch(scope, query.branchId);
    const from = query.from ?? localDate(new Date()), to = query.to ?? from;
    if (Temporal.PlainDate.from(to).since(Temporal.PlainDate.from(from)).days > 366) throw ApiError.badRequest("Statistics range cannot exceed 366 days");
    const match: Record<string, unknown> = { attendanceDate: { $gte: from, $lte: to },
      branchId: query.branchId ? oid(query.branchId) : scope.allBranches ? { $exists: true } : { $in: scope.branchIds } };
    type StatsGroup = { _id: { branchId: Types.ObjectId; date: string }; present: number; checkedOut: number; absent: number; late: number;
      early: number; pending: number; suspicious: number; workedMinutes: number; overtimeMinutes: number };
    const groups = await AttendanceRecord.aggregate<StatsGroup>([{ $match: match }, { $group: { _id: { branchId: "$branchId", date: "$attendanceDate" },
      present: { $sum: { $cond: [{ $in: ["$status", ["OPEN", "COMPLETED"]] }, 1, 0] } }, checkedOut: { $sum: { $cond: [{ $eq: ["$status", "COMPLETED"] }, 1, 0] } },
      absent: { $sum: { $cond: [{ $eq: ["$status", "MISSED"] }, 1, 0] } }, late: { $sum: { $cond: [{ $gt: ["$lateMinutes", 0] }, 1, 0] } },
      early: { $sum: { $cond: [{ $gt: ["$earlyDepartureMinutes", 0] }, 1, 0] } }, pending: { $sum: { $cond: [{ $eq: ["$approvalStatus", "PENDING"] }, 1, 0] } },
      suspicious: { $sum: { $cond: [{ $gt: [{ $size: "$riskFlags" }, 0] }, 1, 0] } }, workedMinutes: { $sum: "$workedMinutes" }, overtimeMinutes: { $sum: "$overtimeMinutes" } } }, { $sort: { "_id.date": 1 } }]);
    const total = (key: keyof Omit<StatsGroup, "_id">) => groups.reduce((sum, group) => sum + group[key], 0);
    const localToday = localDate(new Date());
    const weekday = Temporal.PlainDate.from(localToday).dayOfWeek % 7;
    const scheduledIds = await EmployeeSchedule.distinct("employeeId", { status: "active", effectiveFrom: { $lte: localToday },
      $or: [{ effectiveUntil: { $exists: false } }, { effectiveUntil: { $gte: localToday } }], "days.dayOfWeek": weekday,
      branchId: query.branchId ? oid(query.branchId) : scope.allBranches ? { $exists: true } : { $in: scope.branchIds } });
    const scheduledToday = await Employee.countDocuments({ _id: { $in: scheduledIds }, status: "active" });
    const presentNow = await AttendanceRecord.countDocuments({ status: "OPEN", branchId: query.branchId ? oid(query.branchId) : scope.allBranches ? { $exists: true } : { $in: scope.branchIds } });
    const ranking = await AttendanceRecord.aggregate<{ employeeId: Types.ObjectId; employeeName: string; present: number; late: number; workedMinutes: number; overtimeMinutes: number }>([{ $match: match }, { $group: { _id: "$employeeId", present: { $sum: { $cond: [{ $in: ["$status", ["OPEN", "COMPLETED"]] }, 1, 0] } },
      late: { $sum: { $cond: [{ $gt: ["$lateMinutes", 0] }, 1, 0] } }, workedMinutes: { $sum: "$workedMinutes" }, overtimeMinutes: { $sum: "$overtimeMinutes" } } },
      { $sort: { present: -1, workedMinutes: -1 } }, { $limit: 25 }, { $lookup: { from: "employees", localField: "_id", foreignField: "_id", as: "employee" } },
      { $project: { employeeId: "$_id", present: 1, late: 1, workedMinutes: 1, overtimeMinutes: 1, employeeName: { $arrayElemAt: ["$employee.name", 0] } } }]);
    const present = total("present"), absent = total("absent"), late = total("late");
    return { scheduledToday, presentNow, present, checkedOut: total("checkedOut"), absent, late, earlyDepartures: total("early"), pendingApprovals: total("pending"),
      suspicious: total("suspicious"), totalWorkedHours: +(total("workedMinutes") / 60).toFixed(2), averageWorkedHours: present ? +(total("workedMinutes") / present / 60).toFixed(2) : 0,
      overtimeHours: +(total("overtimeMinutes") / 60).toFixed(2), attendancePercentage: present + absent ? +(present / (present + absent) * 100).toFixed(1) : 0,
      punctualityPercentage: present ? +((present - late) / present * 100).toFixed(1) : 0, branchComparison: groups, employeeRanking: ranking,
      dailyTrend: Object.values(groups.reduce<Record<string, { date: string; present: number; absent: number; late: number }>>((acc, group) => {
        const day = group._id.date; const entry = acc[day] ?? { date: day, present: 0, absent: 0, late: 0 };
        entry.present += group.present; entry.absent += group.absent; entry.late += group.late; acc[day] = entry; return acc;
      }, {})) };
  }
}
export const attendanceService = new AttendanceService();

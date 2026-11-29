import { Temporal } from "@js-temporal/polyfill";
import { config } from "../config/env.js";
import AttendanceRecord from "../models/attendance/AttendanceRecord.js";
import BranchAttendanceSettings from "../models/attendance/BranchAttendanceSettings.js";
import Employee from "../models/staff/Employee.js";
import EmployeeSchedule from "../models/scheduling/EmployeeSchedule.js";
import TimeOff from "../models/scheduling/TimeOff.js";
import { recordAudit } from "./audit.service.js";
import { redisService } from "./redis.service.js";
import { withTransaction } from "../utils/database.js";

const localNow = () => Temporal.Now.zonedDateTimeISO(config.TIME_ZONE);
const instant = (date: string, clock: string) => {
  const [year, month, day] = date.split("-").map(Number);
  const [hour, minute] = clock.split(":").map(Number);
  return new Date(Temporal.ZonedDateTime.from({ timeZone: config.TIME_ZONE, year, month, day, hour, minute }).epochMilliseconds);
};

/** Materialize completed scheduled days; uniqueness makes repeated worker cycles safe. */
export async function materializeMissedAttendance(lookbackDays = 2): Promise<"busy" | "idle" | "worked"> {
  const lock = await redisService.acquireLock("attendance:materialize", 55_000);
  if (!lock) return "busy";
  let inserted = 0;
  try {
    const now = localNow();
    const enabled = await BranchAttendanceSettings.find({ enabled: true }).lean();
    for (let offset = lookbackDays - 1; offset >= 0; offset--) {
      const day = now.subtract({ days: offset }).toPlainDate().toString();
      const weekday = Temporal.PlainDate.from(day).dayOfWeek % 7;
      for (const settings of enabled) {
        if (settings.holidayDates?.includes(day)) continue;
        const cursor = EmployeeSchedule.find({ branchId: settings.branchId, status: "active", effectiveFrom: { $lte: day },
          $or: [{ effectiveUntil: { $exists: false } }, { effectiveUntil: { $gte: day } }], "days.dayOfWeek": weekday }).sort({ effectiveFrom: -1 }).cursor();
        const seen = new Set<string>();
        for await (const schedule of cursor) {
          if (seen.has(schedule.employeeId.toString())) continue;
          seen.add(schedule.employeeId.toString());
          const part = schedule.days.find((item) => item.dayOfWeek === weekday);
          if (!part?.shifts.length) continue;
          const endAt = part.shifts.map((shift) => {
            const start = instant(day, shift.start), end = instant(day, shift.end);
            if (end <= start) end.setUTCDate(end.getUTCDate() + 1);
            return end;
          }).sort((a, b) => b.getTime() - a.getTime())[0];
          if (Date.now() < endAt.getTime() + settings.checkoutGraceMinutes * 60000) continue;
          if (!await Employee.exists({ _id: schedule.employeeId, status: { $in: ["active", "on_leave"] } })) continue;
          const leave = await TimeOff.exists({ employeeId: schedule.employeeId, status: "approved", startAt: { $lte: endAt }, endAt: { $gte: endAt },
            $or: [{ allBranches: true }, { branchIds: settings.branchId }] });
          if (await AttendanceRecord.exists({ employeeId: schedule.employeeId, branchId: settings.branchId, attendanceDate: day })) continue;
          try {
            await withTransaction(async (session) => {
              const result = await AttendanceRecord.updateOne({ employeeId: schedule.employeeId, branchId: settings.branchId, attendanceDate: day }, { $setOnInsert: {
                employeeId: schedule.employeeId, branchId: settings.branchId, attendanceDate: day, source: "SYSTEM", status: leave ? "ON_LEAVE" : "MISSED",
                approvalStatus: leave ? "APPROVED" : "PENDING", riskFlags: leave ? [] : ["MISSED_SHIFT"],
                shift: { startAt: instant(day, part.shifts[0].start), endAt, breakMinutes: 0, scheduleId: schedule._id },
                lateMinutes: 0, earlyDepartureMinutes: 0, overtimeMinutes: 0, workedMinutes: 0, breakMinutes: 0,
              } }, { upsert: true, session });
              if (result.upsertedId) {
                await recordAudit({ context: { actorType: "system" }, action: leave ? "attendance.leave_materialized" : "attendance.missed_materialized",
                  entityType: "AttendanceRecord", entityId: result.upsertedId, changes: { employeeId: schedule.employeeId, branchId: settings.branchId, attendanceDate: day } }, session);
                inserted++;
              }
            });
          } catch (error) {
            if (!(error && typeof error === "object" && "code" in error && error.code === 11000)) throw error;
          }
        }
      }
    }
    return inserted ? "worked" : "idle";
  } finally { await redisService.releaseLock("attendance:materialize", lock); }
}

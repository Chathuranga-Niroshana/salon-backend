import type { Request } from "express";
import { randomUUID } from "node:crypto";
import { attendanceService } from "../../services/attendance.service.js";
import { ApiError } from "../../utils/ApiError.js";
import { catchAsync } from "../../utils/catchAsync.js";
import { sendCreated, sendPaginated, sendSuccess } from "../../utils/httpResponse.js";
import type { AttendanceAction, AttendanceCorrection, AttendanceDecision, AttendanceList, AttendanceManual, AttendanceSettingsInput } from "../../validation/attendance.schemas.js";
import { getAuditContext, getValidatedParam } from "./request-audit-context.js";

const actor = (req: Request) => {
  if (!req.auth) throw ApiError.unauthorized();
  return req.auth.userId;
};
const key = (req: Request) => {
  const value = req.get("idempotency-key");
  if (!value || !/^[A-Za-z0-9_-]{16,128}$/.test(value)) throw ApiError.badRequest("Idempotency-Key must be a random 16–128 character value", "IDEMPOTENCY_KEY_REQUIRED");
  return value;
};
export const myAttendanceState = catchAsync(async (req, res) => sendSuccess(res, await attendanceService.myState(actor(req))));
export const myAttendanceList = catchAsync(async (req, res) => {
  const result = await attendanceService.list(actor(req), req.query as unknown as AttendanceList, true);
  sendPaginated(res, result.items, result.pagination);
});
export const myAttendanceDetail = catchAsync(async (req, res) => sendSuccess(res, await attendanceService.detail(actor(req), getValidatedParam(req, "id"), true)));
export const checkIn = catchAsync(async (req, res) => sendCreated(res, await attendanceService.mutateOwn(actor(req), "check-in", req.body as AttendanceAction, key(req), getAuditContext(req, res))));
export const checkOut = catchAsync(async (req, res) => sendSuccess(res, await attendanceService.mutateOwn(actor(req), "check-out", req.body as AttendanceAction, key(req), getAuditContext(req, res))));
export const myDevices = catchAsync(async (req, res) => sendSuccess(res, await attendanceService.myDevices(actor(req))));
export const registerDevice = catchAsync(async (req, res) => sendCreated(res, await attendanceService.registerDevice(actor(req), req.body as { deviceId: string; label: string; browser?: string; os?: string }, getAuditContext(req, res))));
export const updateMyDevice = catchAsync(async (req, res) => sendSuccess(res, await attendanceService.updateDevice(actor(req), getValidatedParam(req, "id"), req.body as { label?: string; status?: "revoked" }, getAuditContext(req, res), true)));
export const adminAttendanceList = catchAsync(async (req, res) => {
  const result = await attendanceService.list(actor(req), req.query as unknown as AttendanceList);
  sendPaginated(res, result.items, result.pagination);
});
export const adminAttendanceDetail = catchAsync(async (req, res) => sendSuccess(res, await attendanceService.detail(actor(req), getValidatedParam(req, "id"))));
export const adminAttendanceStats = catchAsync(async (req, res) => sendSuccess(res, await attendanceService.stats(actor(req), req.query as unknown as AttendanceList)));
export const manualAttendance = catchAsync(async (req, res) => sendCreated(res, await attendanceService.manual(actor(req), req.body as AttendanceManual, getAuditContext(req, res))));
export const correctAttendance = catchAsync(async (req, res) => sendSuccess(res, await attendanceService.correct(actor(req), getValidatedParam(req, "id"), req.body as AttendanceCorrection, getAuditContext(req, res))));
export const decideAttendance = catchAsync(async (req, res) => sendSuccess(res, await attendanceService.decide(actor(req), getValidatedParam(req, "id"), req.body as AttendanceDecision, getAuditContext(req, res))));
export const bulkDecideAttendance = catchAsync(async (req, res) => {
  const input = req.body as { ids: string[]; decision: "APPROVED" | "REJECTED"; remark: string };
  const results = [];
  for (const id of [...new Set(input.ids)]) {
    try { results.push({ id, success: true, record: await attendanceService.decide(actor(req), id, input, getAuditContext(req, res)) }); }
    catch (error) { results.push({ id, success: false, code: error instanceof ApiError ? error.code : "INTERNAL_ERROR" }); }
  }
  sendSuccess(res, results);
});
export const getAttendanceSettings = catchAsync(async (req, res) => sendSuccess(res, await attendanceService.settings(actor(req), getValidatedParam(req, "branchId"))));
export const putAttendanceSettings = catchAsync(async (req, res) => sendSuccess(res, await attendanceService.settings(actor(req), getValidatedParam(req, "branchId"), req.body as AttendanceSettingsInput, getAuditContext(req, res))));
export const listAdminDevices = catchAsync(async (req, res) => {
  const result = await attendanceService.adminDevices(actor(req), req.query as unknown as { branchId?: string; employeeId?: string; status?: "pending" | "approved" | "rejected" | "revoked"; page: number; limit: number });
  sendPaginated(res, result.items, result.pagination);
});
export const updateAdminDevice = catchAsync(async (req, res) => sendSuccess(res, await attendanceService.updateDevice(actor(req), getValidatedParam(req, "id"), req.body as { label?: string; status?: "approved" | "rejected" | "revoked" }, getAuditContext(req, res))));

// Export implementation is kept in its own module to avoid loading Excel code on normal requests.
export const exportAttendance = catchAsync(async (req, res) => {
  const { streamAttendanceExport } = await import("../../services/attendance-export.service.js");
  await streamAttendanceExport(actor(req), req.query as unknown as AttendanceList & { format: "csv" | "xlsx"; layout: "detailed" | "matrix" }, res, randomUUID());
});

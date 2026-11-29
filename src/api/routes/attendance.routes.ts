import { Router } from "express";
import { authenticate } from "../middlewares/auth.middleware.js";
import { authorizeRoles, requirePermissions } from "../middlewares/role.middleware.js";
import { createRateLimiter } from "../middlewares/rate-limit.middleware.js";
import { validate } from "../middlewares/validate.middleware.js";
import * as controller from "../controllers/attendance.controller.js";
import * as schemas from "../../validation/attendance.schemas.js";

const attemptLimiter = createRateLimiter({ namespace: "attendance-attempt", limit: 12, windowSeconds: 60,
  keyGenerator: (req) => `${req.auth?.userId ?? req.ip}:${req.path}` });
const exportLimiter = createRateLimiter({ namespace: "attendance-export", limit: 10, windowSeconds: 60,
  keyGenerator: (req) => req.auth?.userId ?? req.ip ?? "unknown" });
export const employeeAttendanceRouter = Router();
employeeAttendanceRouter.use(authenticate, authorizeRoles("employee"), requirePermissions("view_own_attendance"));
employeeAttendanceRouter.get("/state", controller.myAttendanceState);
employeeAttendanceRouter.get("/history", validate({ query: schemas.attendanceListSchema }), controller.myAttendanceList);
employeeAttendanceRouter.get("/history/:id", validate({ params: schemas.attendanceIdParams }), controller.myAttendanceDetail);
employeeAttendanceRouter.post("/check-in", attemptLimiter, validate({ body: schemas.attendanceActionSchema }), controller.checkIn);
employeeAttendanceRouter.post("/check-out", attemptLimiter, validate({ body: schemas.attendanceActionSchema }), controller.checkOut);
employeeAttendanceRouter.get("/devices", controller.myDevices);
employeeAttendanceRouter.post("/devices", attemptLimiter, validate({ body: schemas.deviceRegisterSchema }), controller.registerDevice);
employeeAttendanceRouter.patch("/devices/:id", validate({ params: schemas.attendanceDeviceParams, body: schemas.deviceUpdateSchema }), controller.updateMyDevice);

export const adminAttendanceRouter = Router();
adminAttendanceRouter.use(authenticate, authorizeRoles("admin", "employee"));
adminAttendanceRouter.get("/", requirePermissions("manage_attendance"), validate({ query: schemas.attendanceListSchema }), controller.adminAttendanceList);
adminAttendanceRouter.get("/statistics", requirePermissions("manage_attendance"), validate({ query: schemas.attendanceListSchema }), controller.adminAttendanceStats);
adminAttendanceRouter.get("/export", requirePermissions("export_attendance"), exportLimiter, validate({ query: schemas.attendanceExportSchema }), controller.exportAttendance);
adminAttendanceRouter.post("/manual", requirePermissions("manage_attendance"), validate({ body: schemas.attendanceManualSchema }), controller.manualAttendance);
adminAttendanceRouter.post("/decisions/bulk", requirePermissions("approve_attendance"), validate({ body: schemas.attendanceBulkDecisionSchema }), controller.bulkDecideAttendance);
adminAttendanceRouter.get("/devices", requirePermissions("manage_attendance_devices"), validate({ query: schemas.attendanceDeviceListSchema }), controller.listAdminDevices);
adminAttendanceRouter.patch("/devices/:id", requirePermissions("manage_attendance_devices"), validate({ params: schemas.attendanceDeviceParams, body: schemas.deviceUpdateSchema }), controller.updateAdminDevice);
adminAttendanceRouter.get("/branches/:branchId/settings", requirePermissions("manage_attendance_settings"), validate({ params: schemas.attendanceBranchParams }), controller.getAttendanceSettings);
adminAttendanceRouter.put("/branches/:branchId/settings", requirePermissions("manage_attendance_settings"), validate({ params: schemas.attendanceBranchParams, body: schemas.branchAttendanceSettingsSchema }), controller.putAttendanceSettings);
adminAttendanceRouter.get("/:id", requirePermissions("manage_attendance"), validate({ params: schemas.attendanceIdParams }), controller.adminAttendanceDetail);
adminAttendanceRouter.patch("/:id", requirePermissions("manage_attendance"), validate({ params: schemas.attendanceIdParams, body: schemas.attendanceCorrectionSchema }), controller.correctAttendance);
adminAttendanceRouter.post("/:id/decision", requirePermissions("approve_attendance"), validate({ params: schemas.attendanceIdParams, body: schemas.attendanceDecisionSchema }), controller.decideAttendance);

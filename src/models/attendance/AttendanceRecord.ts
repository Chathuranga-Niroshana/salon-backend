import { Schema, type Types } from "mongoose";
import { getOrCreateModel } from "../core/shared.js";

export interface ILocationEvidence {
  latitude: number;
  longitude: number;
  accuracyMeters: number;
  capturedAt: Date;
  distanceMeters: number;
  insideGeofence: boolean;
  verified: boolean;
}
export interface IAttendanceRecord {
  employeeId: Types.ObjectId;
  branchId: Types.ObjectId;
  attendanceDate: string;
  shift?: { startAt: Date; endAt: Date; breakMinutes: number; breaks?: Array<{ startAt: Date; endAt: Date }>; scheduleId?: Types.ObjectId };
  checkInAt?: Date;
  checkOutAt?: Date;
  checkInLocation?: ILocationEvidence;
  checkOutLocation?: ILocationEvidence;
  checkInDeviceId?: Types.ObjectId;
  checkOutDeviceId?: Types.ObjectId;
  checkInKey?: string;
  checkOutKey?: string;
  checkInRequestHash?: string;
  checkOutRequestHash?: string;
  source: "EMPLOYEE_WEB" | "ADMIN_MANUAL" | "ADMIN_CORRECTION" | "SYSTEM";
  status: "OPEN" | "COMPLETED" | "MISSED" | "ON_LEAVE";
  approvalStatus: "PENDING" | "APPROVED" | "REJECTED";
  lateMinutes: number;
  earlyDepartureMinutes: number;
  overtimeMinutes: number;
  breakMinutes: number;
  workedMinutes: number;
  riskFlags: string[];
  employeeNote?: string;
  adminNote?: string;
  createdBy?: Types.ObjectId;
  updatedBy?: Types.ObjectId;
  decidedBy?: Types.ObjectId;
  decidedAt?: Date;
  correctionRequestedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}
const locationSchema = new Schema<ILocationEvidence>({
  latitude: { type: Number, required: true }, longitude: { type: Number, required: true },
  accuracyMeters: { type: Number, required: true }, capturedAt: { type: Date, required: true },
  distanceMeters: { type: Number, required: true }, insideGeofence: { type: Boolean, required: true },
  verified: { type: Boolean, required: true },
}, { _id: false });
const schema = new Schema<IAttendanceRecord>({
  employeeId: { type: Schema.Types.ObjectId, ref: "Employee", required: true },
  branchId: { type: Schema.Types.ObjectId, ref: "Branch", required: true },
  attendanceDate: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
  shift: { startAt: Date, endAt: Date, breakMinutes: Number, breaks: [{ _id: false, startAt: Date, endAt: Date }], scheduleId: Schema.Types.ObjectId },
  checkInAt: Date, checkOutAt: Date,
  checkInLocation: locationSchema, checkOutLocation: locationSchema,
  checkInDeviceId: { type: Schema.Types.ObjectId, ref: "AttendanceDevice" },
  checkOutDeviceId: { type: Schema.Types.ObjectId, ref: "AttendanceDevice" },
  checkInKey: String, checkOutKey: String,
  checkInRequestHash: String, checkOutRequestHash: String,
  source: { type: String, enum: ["EMPLOYEE_WEB", "ADMIN_MANUAL", "ADMIN_CORRECTION", "SYSTEM"], required: true },
  status: { type: String, enum: ["OPEN", "COMPLETED", "MISSED", "ON_LEAVE"], required: true },
  approvalStatus: { type: String, enum: ["PENDING", "APPROVED", "REJECTED"], required: true },
  lateMinutes: { type: Number, default: 0 }, earlyDepartureMinutes: { type: Number, default: 0 },
  overtimeMinutes: { type: Number, default: 0 }, breakMinutes: { type: Number, default: 0 },
  workedMinutes: { type: Number, default: 0 }, riskFlags: { type: [String], default: [] },
  employeeNote: { type: String, trim: true, maxlength: 1000 },
  adminNote: { type: String, trim: true, maxlength: 2000 },
  createdBy: { type: Schema.Types.ObjectId, ref: "User" },
  updatedBy: { type: Schema.Types.ObjectId, ref: "User" },
  decidedBy: { type: Schema.Types.ObjectId, ref: "User" }, decidedAt: Date, correctionRequestedAt: Date,
}, { timestamps: true, optimisticConcurrency: true });
schema.index({ employeeId: 1, status: 1 }, { unique: true, partialFilterExpression: { status: "OPEN" } });
schema.index({ employeeId: 1, attendanceDate: -1, branchId: 1 });
schema.index({ employeeId: 1, branchId: 1, attendanceDate: 1 }, { unique: true });
schema.index({ branchId: 1, attendanceDate: -1, approvalStatus: 1 });
schema.index({ employeeId: 1, checkInKey: 1 }, { unique: true, partialFilterExpression: { checkInKey: { $type: "string" } } });
schema.index({ employeeId: 1, checkOutKey: 1 }, { unique: true, partialFilterExpression: { checkOutKey: { $type: "string" } } });
export default getOrCreateModel<IAttendanceRecord>("AttendanceRecord", schema);

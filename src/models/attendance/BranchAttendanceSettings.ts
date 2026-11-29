import { Schema, type Types } from "mongoose";
import { getOrCreateModel } from "../core/shared.js";

export interface IBranchAttendanceSettings {
  branchId: Types.ObjectId;
  latitude: number;
  longitude: number;
  radiusMeters: number;
  maximumAccuracyMeters: number;
  enabled: boolean;
  requireLocation: boolean;
  requireApprovedDevice: boolean;
  requireAdminApproval: boolean;
  maxApprovedDevices: number;
  earlyCheckInMinutes: number;
  lateGraceMinutes: number;
  checkoutGraceMinutes: number;
  overtimeAfterMinutes: number;
  holidayDates: string[];
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<IBranchAttendanceSettings>({
  branchId: { type: Schema.Types.ObjectId, ref: "Branch", required: true },
  latitude: { type: Number, required: true, min: -90, max: 90 },
  longitude: { type: Number, required: true, min: -180, max: 180 },
  radiusMeters: { type: Number, required: true, min: 20, max: 5000 },
  maximumAccuracyMeters: { type: Number, required: true, min: 5, max: 500 },
  enabled: { type: Boolean, default: false },
  requireLocation: { type: Boolean, default: true },
  requireApprovedDevice: { type: Boolean, default: true },
  requireAdminApproval: { type: Boolean, default: false },
  maxApprovedDevices: { type: Number, default: 2, min: 1, max: 10 },
  earlyCheckInMinutes: { type: Number, default: 60, min: 0, max: 240 },
  lateGraceMinutes: { type: Number, default: 10, min: 0, max: 120 },
  checkoutGraceMinutes: { type: Number, default: 10, min: 0, max: 120 },
  overtimeAfterMinutes: { type: Number, default: 15, min: 0, max: 240 },
  holidayDates: { type: [String], default: [] },
}, { timestamps: true, optimisticConcurrency: true });
schema.index({ branchId: 1 }, { unique: true });
export default getOrCreateModel<IBranchAttendanceSettings>("BranchAttendanceSettings", schema);

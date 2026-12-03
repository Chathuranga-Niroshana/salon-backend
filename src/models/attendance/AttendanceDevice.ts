import { Schema, type Types } from "mongoose";
import { getOrCreateModel } from "../core/shared.js";

export interface IAttendanceDevice {
  employeeId: Types.ObjectId;
  deviceId: string;
  secretHash: string;
  label: string;
  browser?: string;
  os?: string;
  status: "pending" | "approved" | "rejected" | "revoked";
  firstSeenAt: Date;
  lastSeenAt: Date;
  approvedBy?: Types.ObjectId;
  approvedAt?: Date;
  revokedBy?: Types.ObjectId;
  revokedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}
const schema = new Schema<IAttendanceDevice>({
  employeeId: { type: Schema.Types.ObjectId, ref: "Employee", required: true },
  deviceId: { type: String, required: true, maxlength: 128, immutable: true },
  secretHash: { type: String, required: true, select: false, immutable: true },
  label: { type: String, required: true, trim: true, maxlength: 80 },
  browser: { type: String, trim: true, maxlength: 80 },
  os: { type: String, trim: true, maxlength: 80 },
  status: { type: String, enum: ["pending", "approved", "rejected", "revoked"], default: "pending" },
  firstSeenAt: { type: Date, default: Date.now, immutable: true },
  lastSeenAt: { type: Date, default: Date.now },
  approvedBy: { type: Schema.Types.ObjectId, ref: "User" },
  approvedAt: Date,
  revokedBy: { type: Schema.Types.ObjectId, ref: "User" },
  revokedAt: Date,
}, { timestamps: true, optimisticConcurrency: true });
schema.index({ deviceId: 1 }, { unique: true });
schema.index({ employeeId: 1, status: 1 });
export default getOrCreateModel<IAttendanceDevice>("AttendanceDevice", schema);

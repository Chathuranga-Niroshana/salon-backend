import { connectDB, disconnectDB } from "../config/database.js";
import StaffAccess, { STAFF_PERMISSIONS } from "../models/access/StaffAccess.js";
import User from "../models/auth/User.js";
import { recordAudit } from "../services/audit.service.js";
import { withTransaction } from "../utils/database.js";

const attendance = STAFF_PERMISSIONS.filter((item) => item.includes("attendance"));
const original = STAFF_PERMISSIONS.filter((item) => !item.includes("attendance"));
const configuredEmail = process.env.ATTENDANCE_GRANT_ADMIN_EMAIL?.trim().toLowerCase();

try {
  await connectDB();
  let user = configuredEmail
    ? await User.findOne({ email: configuredEmail, role: "admin", isActive: true })
    : null;
  if (!configuredEmail) {
    const adminIds = await User.find({ role: "admin", isActive: true }).distinct("_id");
    const eligibleAccess = await StaffAccess.find({
      userId: { $in: adminIds },
      status: "active",
      allBranches: true,
      permissions: { $all: original },
    }).select("userId").limit(2).lean();
    if (eligibleAccess.length > 1) {
      throw new Error("More than one eligible administrator exists; set ATTENDANCE_GRANT_ADMIN_EMAIL explicitly");
    }
    if (eligibleAccess[0]) user = await User.findById(eligibleAccess[0].userId);
  }
  if (!user) throw new Error("No eligible active administrator was found");
  const email = user.email ?? user.phone ?? user.id;
  const access = await StaffAccess.findOne({ userId: user._id, status: "active", allBranches: true });
  if (!access || original.some((permission) => !access.permissions.includes(permission))) {
    throw new Error("Refusing to elevate an administrator without every pre-existing staff permission and all-branch access");
  }
  const newlyGranted = attendance.filter((permission) => !access.permissions.includes(permission));
  if (newlyGranted.length) {
    await withTransaction(async (session) => {
      const currentAccess = await StaffAccess.findOne({
        _id: access._id,
        status: "active",
        allBranches: true,
      }).session(session);
      if (!currentAccess) throw new Error("Administrator access changed while attendance permissions were being granted");
      currentAccess.permissions = [...currentAccess.permissions, ...newlyGranted];
      await currentAccess.save({ session });
      await recordAudit({ context: { actorType: "system" }, action: "attendance.permission_rollout", entityType: "StaffAccess", entityId: currentAccess._id,
        changes: { userId: user.id, newlyGranted, reason: "One-time attendance rollout to existing full-access administrator" } }, session);
    });
  }
  console.info(`Attendance permissions ready for ${email}; newly granted: ${newlyGranted.join(", ") || "none"}`);
} finally { await disconnectDB(); }

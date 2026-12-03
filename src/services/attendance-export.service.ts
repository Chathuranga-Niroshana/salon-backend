import { once } from "node:events";
import type { Response } from "express";
import { Temporal } from "@js-temporal/polyfill";
import ExcelJS from "exceljs";
import { Types } from "mongoose";
import { config } from "../config/env.js";
import AttendanceRecord from "../models/attendance/AttendanceRecord.js";
import BranchAttendanceSettings from "../models/attendance/BranchAttendanceSettings.js";
import Branch from "../models/business/Branch.js";
import Employee from "../models/staff/Employee.js";
import EmployeeSchedule from "../models/scheduling/EmployeeSchedule.js";
import TimeOff from "../models/scheduling/TimeOff.js";
import { attendanceService } from "./attendance.service.js";
import { ApiError } from "../utils/ApiError.js";
import type { AttendanceList } from "../validation/attendance.schemas.js";

type Query = AttendanceList & { format: "csv" | "xlsx"; layout: "detailed" | "matrix" };
const safeCell = (value: unknown): string | number => {
  if (typeof value === "number") return value;
  const text = value instanceof Date ? value.toISOString() : typeof value === "string" ? value : typeof value === "boolean" ? String(value) : "";
  return /^[\s]*[=+\-@]/.test(text) ? `'${text}` : text;
};
const csv = (values: unknown[]) => values.map((value) => `"${String(safeCell(value)).replaceAll('"', '""')}"`).join(",") + "\r\n";
const dates = function* (from: string, to: string) {
  for (let day = Temporal.PlainDate.from(from); Temporal.PlainDate.compare(day, Temporal.PlainDate.from(to)) <= 0; day = day.add({ days: 1 })) yield day;
};
const instantLocalDate = (date: Date) => Temporal.Instant.fromEpochMilliseconds(date.getTime()).toZonedDateTimeISO(config.TIME_ZONE).toPlainDate().toString();
const code = (record: { source: string; approvalStatus: string; status: string; lateMinutes: number } | undefined, off: boolean, leave: boolean, holiday: boolean) => {
  if (leave) return "LV";
  if (holiday && !record) return "H";
  if (!record) return off ? "WO" : "A";
  if (record.approvalStatus === "PENDING") return "?";
  if (record.source !== "EMPLOYEE_WEB") return "M";
  if (record.status === "MISSED") return "A";
  return record.lateMinutes > 0 ? "L" : "P";
};

export async function streamAttendanceExport(userId: string, query: Query, res: Response, requestId: string): Promise<void> {
  const scope = await attendanceService.scope(userId, "export_attendance");
  if (query.branchId && !scope.allBranches && !scope.branchIds.some((id) => id.toString() === query.branchId)) throw ApiError.forbidden("Branch is outside your access scope");
  const today = instantLocalDate(new Date());
  const requestedFrom = query.from ?? today;
  const from = query.layout === "matrix" ? Temporal.PlainDate.from(requestedFrom).with({ day: 1 }).toString() : requestedFrom;
  const to = query.layout === "matrix" ? Temporal.PlainDate.from(from).add({ months: 1 }).subtract({ days: 1 }).toString() : query.to ?? from;
  const periodDays = Temporal.PlainDate.from(to).since(Temporal.PlainDate.from(from)).days + 1;
  if (periodDays > (query.layout === "matrix" ? 31 : 366)) throw ApiError.badRequest("Selected export range is too large");
  const allowedBranches = query.branchId ? [new Types.ObjectId(query.branchId)] : scope.allBranches ? await Branch.find({ isActive: true }).distinct("_id") : scope.branchIds;
  const branches = await Branch.find({ _id: { $in: allowedBranches } }).select("name").lean();
  const holidaySettings = await BranchAttendanceSettings.find({ branchId: { $in: allowedBranches } }).select("branchId holidayDates").lean();
  const branchNames = new Map(branches.map((branch) => [branch._id.toString(), branch.name]));
  const employees = Employee.find({ ...(query.employeeId ? { _id: new Types.ObjectId(query.employeeId) } : {}),
    branchIds: { $in: allowedBranches }, status: { $in: ["active", "on_leave", "inactive"] } }).select("name employeeCode branchIds").sort({ name: 1 }).cursor();
  const dayList = [...dates(from, to)];
  const headers = query.layout === "matrix"
    ? ["#", "Employee name", ...dayList.map((day) => day.day.toString().padStart(2, "0")), "Present days", "Absent days", "Late days", "Worked hours", "Overtime"]
    : ["Employee code", "Employee name", "Branch", "Date", "Code", "Status", "Approval", "Check in (UTC)", "Check out (UTC)", "Late minutes", "Early departure minutes", "Worked minutes", "Overtime minutes", "Risk flags", "Admin note"];
  res.setHeader("Content-Disposition", `attachment; filename="attendance-${query.layout}-${from}-${to}.${query.format}"`);
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Content-Type", query.format === "csv" ? "text/csv; charset=utf-8" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  const workbook = query.format === "xlsx" ? new ExcelJS.stream.xlsx.WorkbookWriter({ stream: res, useStyles: true, useSharedStrings: false }) : null;
  const sheet = workbook?.addWorksheet("Attendance", { views: [{ state: "frozen", ySplit: 4, xSplit: 2 }] });
  if (sheet) {
    sheet.addRow(["Salon attendance", `${from} to ${to}`, `Branch: ${query.branchId ? branchNames.get(query.branchId) ?? query.branchId : "All allowed"}`, `Generated ${new Date().toISOString()}`]).commit();
    sheet.addRow(["Legend", "P Present", "L Late", "A Absent", "LV Leave", "WO Weekly off", "M Manual", "? Pending"]).commit();
    sheet.addRow([]).commit();
    const header = sheet.addRow(headers.map(safeCell));
    header.font = { bold: true, color: { argb: "FFFFFFFF" } }; header.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF2C3036" } };
    header.commit();
    sheet.autoFilter = { from: { row: 4, column: 1 }, to: { row: 4, column: headers.length } };
    headers.forEach((_, index) => { sheet.getColumn(index + 1).width = index === 1 ? 28 : 17; });
  } else res.write("\uFEFF" + csv(["Salon attendance", from, to, query.branchId ? branchNames.get(query.branchId) : "All allowed", new Date().toISOString(), requestId]) + csv(["Legend", "P=present", "L=late", "A=absent", "LV=leave", "WO=weekly off", "H=holiday", "M=manual", "?=pending"]) + csv(headers));

  let number = 0;
  for await (const employee of employees) {
    const employeeBranchIds = employee.branchIds.filter((id) => allowedBranches.some((allowed) => allowed.equals(id)));
    const [records, schedules, leave] = await Promise.all([
      AttendanceRecord.find({ employeeId: employee._id, branchId: { $in: employeeBranchIds }, attendanceDate: { $gte: from, $lte: to },
        ...(query.approvalStatus ? { approvalStatus: query.approvalStatus } : {}) }).lean(),
      EmployeeSchedule.find({ employeeId: employee._id, branchId: { $in: employeeBranchIds }, status: "active", effectiveFrom: { $lte: to },
        $or: [{ effectiveUntil: { $exists: false } }, { effectiveUntil: { $gte: from } }] }).lean(),
      TimeOff.find({ employeeId: employee._id, status: "approved", startAt: { $lte: new Date(`${to}T23:59:59Z`) }, endAt: { $gte: new Date(`${from}T00:00:00Z`) } }).lean(),
    ]);
    const rows: unknown[][] = [];
    let present = 0, absent = 0, late = 0, worked = 0, overtime = 0;
    const dayCodes: string[] = [];
    for (const day of dayList) {
      const date = day.toString();
      const record = records.find((item) => item.attendanceDate === date);
      const scheduled = schedules.some((schedule) => schedule.effectiveFrom <= date && (!schedule.effectiveUntil || schedule.effectiveUntil >= date) &&
        schedule.days.some((entry) => entry.dayOfWeek === day.dayOfWeek % 7 && entry.shifts.length > 0));
      const onLeave = leave.some((entry) => instantLocalDate(entry.startAt) <= date && instantLocalDate(entry.endAt) >= date);
      const holiday = holidaySettings.some((entry) => employeeBranchIds.some((branch) => branch.equals(entry.branchId)) && entry.holidayDates?.includes(date));
      const mark = code(record, !scheduled, onLeave, holiday);
      dayCodes.push(mark);
      if (["P", "L", "M", "?"].includes(mark)) present++;
      if (mark === "A") absent++;
      if (record?.lateMinutes) late++;
      worked += record?.workedMinutes ?? 0; overtime += record?.overtimeMinutes ?? 0;
      if (query.layout === "detailed" && (!query.status || record?.status === query.status)) {
        rows.push([employee.employeeCode, employee.name, branchNames.get((record?.branchId ?? employeeBranchIds[0])?.toString() ?? "") ?? "", date, mark,
          record?.status ?? (onLeave ? "ON_LEAVE" : holiday ? "HOLIDAY" : scheduled ? "MISSED" : "WEEKLY_OFF"), record?.approvalStatus ?? "",
          record?.checkInAt, record?.checkOutAt, record?.lateMinutes ?? 0, record?.earlyDepartureMinutes ?? 0, record?.workedMinutes ?? 0,
          record?.overtimeMinutes ?? 0, record?.riskFlags.join("; ") ?? "", record?.adminNote ?? ""]);
      }
    }
    if (query.layout === "matrix") rows.push([++number, employee.name, ...dayCodes, present, absent, late, +(worked / 60).toFixed(2), +(overtime / 60).toFixed(2)]);
    for (const row of rows) {
      if (sheet) {
        const excelRow = sheet.addRow(row.map(safeCell));
        if (query.layout === "matrix") excelRow.eachCell((cell, index) => {
          if (index >= 3 && index < 3 + dayList.length) {
            const color = cell.value === "A" ? "FFFEE2E2" : cell.value === "L" ? "FFFFF3C4" : cell.value === "P" ? "FFDCFCE7" : undefined;
            if (color) cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: color } };
          }
        });
        excelRow.commit();
      } else if (!res.write(csv(row))) await once(res, "drain");
    }
  }
  if (workbook) await workbook.commit(); else res.end();
}

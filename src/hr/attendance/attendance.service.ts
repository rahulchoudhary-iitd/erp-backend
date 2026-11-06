import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import ExcelJS from 'exceljs';
import { Model, Types } from 'mongoose';
import { AuthUser } from '../../common/decorators';
import { eq, oid } from '../../common/db/objectid';
import { daysInMonth, eachDay, monthRange, toZoned, ymd, zonedToInstant } from '../../common/utils/dates';
import { toCsv } from '../../common/utils/csv';
import { AuditService } from '../../audit/audit.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { Department, User } from '../../org/org.schemas';
import { UsersService } from '../../org/users.service';
import { LeaveRequest } from '../leave/leave.schemas';
import { AttendanceDeduction, ExtraWork, Punch, Regularisation } from './attendance.schemas';
import { WorkCalendarService, toRules } from './calendar.service';
import { DayResult, evaluateRange, MonthSummary } from './engine';

export type Scope = 'self' | 'team' | 'all';

const CODE: Record<string, string> = { present: 'P', grace: 'G', short: 'S', absent: 'A', missing_punch: 'M', leave: 'L', holiday: 'H', weekly_off: 'W', deducted: 'D', working: '•', upcoming: '', na: '-' };

interface UserLite {
  _id: Types.ObjectId;
  name: string;
  email: string;
  employeeCode?: string;
  designation?: string;
  departmentId?: Types.ObjectId | null;
  managerId?: Types.ObjectId | null;
  shiftId?: Types.ObjectId | null;
  joiningDate?: string;
  exitDate?: string;
  attendanceTracked: boolean;
  biometricId?: string;
}

@Injectable()
export class AttendanceService {
  constructor(
    @InjectModel(User.name) private readonly users: Model<User>,
    @InjectModel(Department.name) private readonly depts: Model<Department>,
    @InjectModel(Punch.name) private readonly punches: Model<Punch>,
    @InjectModel(AttendanceDeduction.name) private readonly deductions: Model<AttendanceDeduction>,
    @InjectModel(Regularisation.name) private readonly regs: Model<Regularisation>,
    @InjectModel(ExtraWork.name) private readonly extraWork: Model<ExtraWork>,
    @InjectModel(LeaveRequest.name) private readonly leaves: Model<LeaveRequest>,
    private readonly cal: WorkCalendarService,
    private readonly usersSvc: UsersService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
  ) {}

  // ---------------------------------------------------------------- access control

  /** Which people may `actor` see? Self-only, their reporting tree, or everyone - decided purely by permissions. */
  async scopeFor(actor: AuthUser): Promise<Scope | null> {
    if (actor.permissions.has('attendance.view_all')) return 'all';
    if (actor.permissions.has('attendance.team')) return 'team';
    if (actor.permissions.has('attendance.self')) return 'self';
    return null;
  }

  async assertCanView(eid: string, actor: AuthUser, targetId: string) {
    if (eq(actor.sub, targetId)) {
      if (!actor.permissions.has('attendance.self') && !actor.permissions.has('attendance.view_all') && !actor.permissions.has('attendance.team')) throw new ForbiddenException();
      return;
    }
    const scope = await this.scopeFor(actor);
    if (scope === 'all') return;
    if (scope === 'team' && (await this.usersSvc.reportIds(eid, actor.sub)).includes(targetId)) return;
    throw new ForbiddenException('You cannot view this person\'s attendance');
  }

  async visibleUserIds(eid: string, actor: AuthUser, departmentId?: string): Promise<Types.ObjectId[]> {
    const scope = await this.scopeFor(actor);
    const filter: any = { enterpriseId: oid(eid), status: { $ne: 'invited' } };
    if (departmentId) filter.departmentId = oid(departmentId);
    if (scope === 'team') filter._id = { $in: (await this.usersSvc.reportIds(eid, actor.sub)).map(oid) };
    else if (scope !== 'all') filter._id = oid(actor.sub);
    return (await this.users.find(filter).select('_id').lean()).map((u) => u._id);
  }

  // ---------------------------------------------------------------- month computation

  async computeMonth(eid: string, people: UserLite[], year: number, month: number) {
    if (month < 1 || month > 12) throw new BadRequestException('Invalid month');
    const { from, to } = monthRange(year, month);
    const ids = people.map((p) => p._id);
    const tz = await this.cal.timezone(eid);
    const now = toZoned(new Date(), tz);
    const { byId, def } = await this.cal.shiftMap(eid);

    const [punchDocs, leaveDocs, dedDocs, regDocs, extraDocs] = await Promise.all([
      this.punches.find({ enterpriseId: oid(eid), userId: { $in: ids }, date: { $gte: from, $lte: to }, rejected: { $exists: false } }).select('userId date minutes').lean(),
      this.leaves.find({ enterpriseId: oid(eid), userId: { $in: ids }, status: { $in: ['pending', 'approved'] }, startDate: { $lte: to }, endDate: { $gte: from } }).lean(),
      this.deductions.find({ enterpriseId: oid(eid), userId: { $in: ids }, date: { $gte: from, $lte: to } }).lean(),
      this.regs.find({ enterpriseId: oid(eid), userId: { $in: ids }, status: 'approved', date: { $gte: from, $lte: to } }).lean(),
      this.extraWork.find({ enterpriseId: oid(eid), userId: { $in: ids }, status: 'approved', date: { $gte: from, $lte: to } }).select('userId hours dayMinutes').lean(),
    ]);
    // department-scoped holidays need the per-department view: reload only if any are scoped
    const deptHolidayCache = new Map<string, Map<string, string>>();
    const holidaysFor = async (deptId?: Types.ObjectId | null) => {
      const k = deptId ? String(deptId) : '';
      if (!deptHolidayCache.has(k)) deptHolidayCache.set(k, await this.cal.holidayMapFor(eid, from, to, deptId));
      return deptHolidayCache.get(k)!;
    };

    const group = <T extends { userId: Types.ObjectId }>(docs: T[]) => {
      const m = new Map<string, T[]>();
      for (const d of docs) m.set(String(d.userId), [...(m.get(String(d.userId)) ?? []), d]);
      return m;
    };
    const punchesBy = group(punchDocs as any[]);
    const leavesBy = group(leaveDocs as any[]);
    const dedBy = group(dedDocs as any[]);
    const regBy = group(regDocs as any[]);
    const extraBy = group(extraDocs as any[]);

    const out = new Map<string, { days: DayResult[]; summary: MonthSummary; shift: { id: string; name: string } }>();
    for (const p of people) {
      const shift: any = (p.shiftId && byId.get(String(p.shiftId))) || def;
      const pm = new Map<string, number[]>();
      for (const x of (punchesBy.get(String(p._id)) ?? []) as any[]) pm.set(x.date, [...(pm.get(x.date) ?? []), x.minutes]);
      const lm = new Map<string, { days: number; paid: boolean; approved: boolean; name?: string }>();
      for (const l of (leavesBy.get(String(p._id)) ?? []) as any[]) {
        for (const [date, d] of Object.entries(l.breakdown ?? {})) if (date >= from && date <= to) lm.set(date, { days: d as number, paid: l.paid !== false, approved: l.status === 'approved', name: l.leaveTypeName });
      }
      const dm = new Map<string, { fraction: number; reason: string }>();
      for (const d of (dedBy.get(String(p._id)) ?? []) as any[]) dm.set(d.date, { fraction: d.fraction, reason: d.reason });
      const em = new Map<string, { in?: boolean; out?: boolean; inTime?: string; outTime?: string }>();
      for (const r of (regBy.get(String(p._id)) ?? []) as any[]) {
        const prev = em.get(r.date) ?? {};
        em.set(r.date, {
          in: prev.in || r.type === 'in' || r.type === 'both',
          out: prev.out || r.type === 'out' || r.type === 'both',
          inTime: r.inTime ?? prev.inTime,
          outTime: r.outTime ?? prev.outTime,
        });
      }
      const result = evaluateRange(
        { from, to, rules: toRules(shift), punchesByDate: pm, holidays: await holidaysFor(p.departmentId), leaves: lm, deductions: dm, excuses: em },
        { today: now.date, nowMinutes: now.minutes, joiningDate: p.joiningDate, exitDate: p.exitDate, tracked: p.attendanceTracked !== false },
      );
      // approved extra hours are paid on top: they can take payable days past the days in the month
      const extras = (extraBy.get(String(p._id)) ?? []) as any[];
      result.summary.extraHours = Math.round(extras.reduce((a, e) => a + e.hours, 0) * 100) / 100;
      result.summary.extraDays = Math.round(extras.reduce((a, e) => a + (e.hours * 60) / e.dayMinutes, 0) * 100) / 100;
      result.summary.payableDays = Math.round((result.summary.payableDays + result.summary.extraDays) * 100) / 100;
      out.set(String(p._id), { ...result, shift: { id: String(shift._id), name: shift.name } });
    }
    return out;
  }

  private async liteUsers(eid: string, ids: Types.ObjectId[]): Promise<UserLite[]> {
    return (await this.users.find({ enterpriseId: oid(eid), _id: { $in: ids } }).select('name email employeeCode designation departmentId managerId shiftId joiningDate exitDate attendanceTracked biometricId').sort({ name: 1 }).lean()) as any;
  }

  async myMonth(eid: string, actor: AuthUser, userId: string, year: number, month: number) {
    await this.assertCanView(eid, actor, userId);
    const [u] = await this.liteUsers(eid, [oid(userId)]);
    if (!u) throw new NotFoundException('User not found');
    const r = (await this.computeMonth(eid, [u], year, month)).get(userId)!;
    const tz = await this.cal.timezone(eid);
    return { user: { id: String(u._id), name: u.name, email: u.email, employeeCode: u.employeeCode, biometricId: u.biometricId }, year, month, timezone: tz, shift: r.shift, days: r.days, summary: r.summary };
  }

  async teamMonth(eid: string, actor: AuthUser, year: number, month: number, departmentId?: string, q?: string) {
    const ids = await this.visibleUserIds(eid, actor, departmentId);
    let people = await this.liteUsers(eid, ids);
    if (q) people = people.filter((p) => `${p.name} ${p.email} ${p.employeeCode ?? ''}`.toLowerCase().includes(q.toLowerCase()));
    const res = await this.computeMonth(eid, people, year, month);
    const deptNames = new Map((await this.depts.find({ enterpriseId: oid(eid) }).lean()).map((d) => [String(d._id), d.name]));
    return {
      year,
      month,
      daysInMonth: daysInMonth(year, month),
      rows: people.map((p) => {
        const r = res.get(String(p._id))!;
        return {
          userId: String(p._id),
          name: p.name,
          employeeCode: p.employeeCode,
          designation: p.designation,
          department: p.departmentId ? deptNames.get(String(p.departmentId)) ?? null : null,
          shift: r.shift.name,
          summary: r.summary,
          // compact grid: status + fraction + times for each day
          days: r.days.map((d) => ({ s: d.status, a: d.absentFraction || undefined, in: d.firstIn || undefined, out: d.lastOut || undefined })),
        };
      }),
    };
  }

  async todayBoard(eid: string, actor: AuthUser, departmentId?: string) {
    const tz = await this.cal.timezone(eid);
    const t = toZoned(new Date(), tz);
    const [y, m] = t.date.split('-').map(Number);
    const ids = await this.visibleUserIds(eid, actor, departmentId);
    const people = await this.liteUsers(eid, ids);
    const res = await this.computeMonth(eid, people, y, m);
    const idx = Number(t.date.split('-')[2]) - 1;
    const rows = people.map((p) => {
      const d = res.get(String(p._id))!.days[idx];
      return { userId: String(p._id), name: p.name, designation: p.designation, status: d.status, in: d.firstIn, out: d.lastOut, punchCount: d.punchCount, leave: d.leave?.name ?? null };
    });
    const counts = rows.reduce<Record<string, number>>((a, r) => ((a[r.status] = (a[r.status] ?? 0) + 1), a), {});
    return { date: t.date, counts, rows };
  }

  // ---------------------------------------------------------------- punches (manual) & drill-down

  async punchesOf(eid: string, actor: AuthUser, userId: string, date: string) {
    await this.assertCanView(eid, actor, userId);
    return this.punches.find({ enterpriseId: oid(eid), userId: oid(userId), date }).sort({ minutes: 1, seconds: 1 });
  }

  async addManualPunch(eid: string, actor: AuthUser, dto: { userId: string; date: string; time: string; note?: string }) {
    const u = await this.users.findOne({ _id: oid(dto.userId), enterpriseId: oid(eid) }).lean();
    if (!u) throw new NotFoundException('User not found');
    const tz = await this.cal.timezone(eid);
    const [h, mi] = dto.time.split(':').map(Number);
    const p = await this.punches.create({
      enterpriseId: oid(eid),
      userId: u._id,
      pin: u.biometricId,
      source: 'manual',
      at: zonedToInstant(`${dto.date} ${dto.time}:00`, tz),
      date: dto.date,
      minutes: h * 60 + mi,
      seconds: 0,
      note: dto.note,
      createdBy: oid(actor.sub),
    });
    this.audit.record(actor, 'attendance.punch_added', 'user', u._id, { date: dto.date, time: dto.time, note: dto.note });
    return p;
  }

  async deletePunch(eid: string, actor: AuthUser, id: string) {
    const p = await this.punches.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!p) throw new NotFoundException('Punch not found');
    if (p.source === 'device') throw new BadRequestException('Device punches are an immutable record and cannot be deleted');
    await p.deleteOne();
    this.audit.record(actor, 'attendance.punch_deleted', 'user', p.userId ?? undefined, { date: p.date, minutes: p.minutes });
    return { ok: true };
  }

  // ---------------------------------------------------------------- manual deductions

  async listDeductions(eid: string, year: number, month: number, userId?: string) {
    const { from, to } = monthRange(year, month);
    const filter: any = { enterpriseId: oid(eid), date: { $gte: from, $lte: to } };
    if (userId) filter.userId = oid(userId);
    return this.deductions.find(filter).sort({ date: 1 });
  }

  async setDeduction(eid: string, actor: AuthUser, dto: { userId: string; date: string; fraction: number; reason: string }) {
    if (!(await this.users.exists({ _id: oid(dto.userId), enterpriseId: oid(eid) }))) throw new NotFoundException('User not found');
    const d = await this.deductions.findOneAndUpdate(
      { enterpriseId: oid(eid), userId: oid(dto.userId), date: dto.date },
      { fraction: dto.fraction, reason: dto.reason, createdBy: oid(actor.sub) },
      { upsert: true, new: true },
    );
    await this.notifications.notify(eid, [dto.userId], { type: 'attendance.deduction', title: `Attendance deduction on ${dto.date}`, body: `${dto.fraction} day · ${dto.reason}`, link: '/attendance' });
    this.audit.record(actor, 'attendance.deduction_set', 'user', dto.userId, dto);
    return d;
  }

  async removeDeduction(eid: string, actor: AuthUser, id: string) {
    const d = await this.deductions.findOneAndDelete({ _id: oid(id), enterpriseId: oid(eid) });
    if (d) this.audit.record(actor, 'attendance.deduction_removed', 'user', d.userId, { date: d.date });
    return { ok: true };
  }

  // ---------------------------------------------------------------- export

  async exportMonth(eid: string, actor: AuthUser, year: number, month: number, format: 'xlsx' | 'csv', departmentId?: string) {
    const data = await this.teamMonth(eid, actor, year, month, departmentId);
    const n = data.daysInMonth;
    const header = ['Code', 'Name', 'Department', 'Shift', 'Working days', 'Present', 'Absent', 'Paid leave', 'Unpaid leave', 'Grace used', 'Late days', 'Extra hours', 'Payable days', ...Array.from({ length: n }, (_, i) => String(i + 1))];
    const rows = data.rows.map((r) => [
      r.employeeCode ?? '', r.name, r.department ?? '', r.shift,
      r.summary.workingDays, r.summary.presentDays, r.summary.absentDays, r.summary.paidLeaveDays, r.summary.unpaidLeaveDays, r.summary.graceUsed, r.summary.lateDays, r.summary.extraHours, r.summary.payableDays,
      ...r.days.map((d) => CODE[d.s] ?? ''),
    ]);
    const name = `attendance-${ymd(year, month, 1).slice(0, 7)}`;
    if (format === 'csv') return { filename: `${name}.csv`, contentType: 'text/csv', buffer: Buffer.from(toCsv([header, ...rows])) };

    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet(`${year}-${String(month).padStart(2, '0')}`, { views: [{ state: 'frozen', xSplit: 2, ySplit: 1 }] });
    ws.addRow(header).font = { bold: true };
    rows.forEach((r) => ws.addRow(r));
    ws.columns.forEach((c, i) => (c.width = i === 1 ? 26 : i < 13 ? 14 : 4));
    const legend = wb.addWorksheet('Legend');
    legend.addRows([['P', 'Present'], ['G', 'Present (grace used)'], ['S', 'Short day (partial deduction)'], ['A', 'Absent'], ['M', 'Missing punch'], ['L', 'Leave'], ['H', 'Holiday'], ['W', 'Weekly off'], ['D', 'Manual deduction'], ['•', 'In progress'], ['-', 'Not applicable']]);
    return { filename: `${name}.xlsx`, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: Buffer.from(await wb.xlsx.writeBuffer()) };
  }
}

export { eachDay };

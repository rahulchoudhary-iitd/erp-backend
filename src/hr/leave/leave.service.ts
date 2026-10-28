import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { AuthUser } from '../../common/decorators';
import { eq, oid } from '../../common/db/objectid';
import { addDays, eachDay, todayIn } from '../../common/utils/dates';
import { r2 } from '../../common/utils/num';
import { historyEntry } from '../../common/history';
import { AuditService } from '../../audit/audit.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { User } from '../../org/org.schemas';
import { UsersService } from '../../org/users.service';
import { Holiday } from '../attendance/attendance.schemas';
import { WorkCalendarService } from '../attendance/calendar.service';
import { isWeeklyOff } from '../attendance/engine';
import { LeaveBalance, LeaveRequest, LeaveType } from './leave.schemas';

export const DEFAULT_LEAVE_TYPES = [
  { name: 'Casual leave', code: 'CL', paid: true, annualQuota: 12, carryForwardMax: 0, allowHalfDay: true, color: '#6366f1' },
  { name: 'Sick leave', code: 'SL', paid: true, annualQuota: 6, carryForwardMax: 0, allowHalfDay: true, color: '#ef4444' },
  { name: 'Earned leave', code: 'EL', paid: true, annualQuota: 12, carryForwardMax: 30, allowHalfDay: true, color: '#10b981' },
  { name: 'Loss of pay', code: 'LOP', paid: false, annualQuota: 0, unlimited: true, carryForwardMax: 0, allowHalfDay: true, color: '#64748b' },
];

export interface RequestLeaveDto {
  leaveTypeId: string;
  startDate: string;
  endDate: string;
  halfDay?: 'first' | 'second' | null;
  reason: string;
}

@Injectable()
export class LeaveService {
  constructor(
    @InjectModel(LeaveType.name) private readonly types: Model<LeaveType>,
    @InjectModel(LeaveBalance.name) private readonly balances: Model<LeaveBalance>,
    @InjectModel(LeaveRequest.name) private readonly requests: Model<LeaveRequest>,
    @InjectModel(User.name) private readonly users: Model<User>,
    @InjectModel(Holiday.name) private readonly holidays: Model<Holiday>,
    private readonly cal: WorkCalendarService,
    private readonly usersSvc: UsersService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
  ) {}

  // ---------------------------------------------------------------- types

  listTypes(eid: string, includeInactive = false) {
    return this.types.find({ enterpriseId: oid(eid), ...(includeInactive ? {} : { active: true }) }).sort({ name: 1 });
  }

  async saveType(eid: string, id: string | null, dto: Partial<LeaveType>, actor: AuthUser) {
    if (id) {
      const t = await this.types.findOneAndUpdate({ _id: oid(id), enterpriseId: oid(eid) }, dto, { new: true });
      if (!t) throw new NotFoundException('Leave type not found');
      this.audit.record(actor, 'leave.type_updated', 'leave_type', t._id);
      return t;
    }
    const t = await this.types.create({ ...dto, enterpriseId: oid(eid) });
    this.audit.record(actor, 'leave.type_created', 'leave_type', t._id);
    return t;
  }

  // ---------------------------------------------------------------- balances

  private async ensureBalance(eid: string, userId: Types.ObjectId, type: LeaveType & { _id: Types.ObjectId }, year: number) {
    const key = { enterpriseId: oid(eid), userId, leaveTypeId: type._id, year };
    const existing = await this.balances.findOne(key);
    if (existing) return existing;
    let carried = 0;
    if (type.carryForwardMax > 0) {
      const prev = await this.balances.findOne({ ...key, year: year - 1 });
      if (prev) carried = Math.max(0, Math.min(type.carryForwardMax, prev.allocated + prev.carriedForward + prev.adjustment - prev.used));
    }
    try {
      return await this.balances.create({ ...key, allocated: type.annualQuota, carriedForward: carried });
    } catch (e: any) {
      if (e.code === 11000) return (await this.balances.findOne(key))!;
      throw e;
    }
  }

  async balancesFor(eid: string, userId: string, year: number) {
    const types = await this.types.find({ enterpriseId: oid(eid), active: true }).sort({ name: 1 });
    const out = [];
    for (const t of types) {
      const b = await this.ensureBalance(eid, oid(userId), t as any, year);
      const total = b.allocated + b.carriedForward + b.adjustment;
      out.push({
        leaveTypeId: String(t._id), name: t.name, code: t.code, color: t.color, paid: t.paid, unlimited: t.unlimited, requiresApproval: t.requiresApproval,
        allocated: b.allocated, carriedForward: b.carriedForward, adjustment: b.adjustment, used: b.used, pending: b.pending,
        available: t.unlimited ? null : r2(total - b.used - b.pending),
      });
    }
    return out;
  }

  async adjust(eid: string, actor: AuthUser, dto: { userId: string; leaveTypeId: string; year: number; delta: number; note: string }) {
    const t = await this.types.findOne({ _id: oid(dto.leaveTypeId), enterpriseId: oid(eid) });
    if (!t) throw new NotFoundException('Leave type not found');
    if (!(await this.users.exists({ _id: oid(dto.userId), enterpriseId: oid(eid) }))) throw new NotFoundException('User not found');
    await this.ensureBalance(eid, oid(dto.userId), t as any, dto.year);
    await this.balances.updateOne({ enterpriseId: oid(eid), userId: oid(dto.userId), leaveTypeId: t._id, year: dto.year }, { $inc: { adjustment: dto.delta } });
    this.audit.record(actor, 'leave.balance_adjusted', 'user', dto.userId, dto);
    await this.notifications.notify(eid, [dto.userId], { type: 'leave.balance_adjusted', title: `${t.name} balance adjusted by ${dto.delta > 0 ? '+' : ''}${dto.delta}`, body: dto.note, link: '/leave?tab=mine' });
    return this.balancesFor(eid, dto.userId, dto.year);
  }

  // ---------------------------------------------------------------- request lifecycle

  /** Day-by-day consumption: weekly offs and holidays are free, a half day only applies to a single date. */
  async breakdownFor(eid: string, user: User & { _id: Types.ObjectId }, start: string, end: string, half?: 'first' | 'second' | null) {
    const shift: any = await this.cal.shiftFor(eid, user);
    const holidays = await this.cal.holidayMapFor(eid, start, end, user.departmentId);
    const breakdown: Record<string, number> = {};
    for (const d of eachDay(start, end)) {
      if (holidays.has(d)) continue;
      if (isWeeklyOff({ weeklyOffs: shift.weeklyOffs }, d)) continue;
      breakdown[d] = 1;
    }
    if (half) {
      if (start !== end) throw new BadRequestException('A half day can only be taken on a single date');
      if (breakdown[start]) breakdown[start] = 0.5;
    }
    return breakdown;
  }

  async request(eid: string, actor: AuthUser, dto: RequestLeaveDto) {
    if (dto.startDate > dto.endDate) throw new BadRequestException('Start date cannot be after end date');
    const type = await this.types.findOne({ _id: oid(dto.leaveTypeId), enterpriseId: oid(eid), active: true });
    if (!type) throw new BadRequestException('Unknown leave type');
    if (dto.halfDay && !type.allowHalfDay) throw new BadRequestException(`${type.name} cannot be taken as a half day`);
    const user = await this.users.findById(oid(actor.sub));
    if (!user) throw new NotFoundException();
    // leave that needs approval goes to the person you report to - without one nobody would ever see it
    if (type.requiresApproval) await this.usersSvc.requireManager(eid, actor.sub, 'a leave request');

    const tz = await this.cal.timezone(eid);
    const today = todayIn(tz);
    if (type.minNoticeDays > 0 && dto.startDate < addDays(today, type.minNoticeDays)) {
      throw new BadRequestException(`${type.name} needs at least ${type.minNoticeDays} day(s) of notice`);
    }
    const breakdown = await this.breakdownFor(eid, user as any, dto.startDate, dto.endDate, dto.halfDay);
    const days = r2(Object.values(breakdown).reduce((a, b) => a + b, 0));
    if (days === 0) throw new BadRequestException('Those dates are all holidays or weekly offs - nothing to apply for');

    const overlap = await this.requests.exists({ enterpriseId: oid(eid), userId: user._id, status: { $in: ['pending', 'approved'] }, startDate: { $lte: dto.endDate }, endDate: { $gte: dto.startDate } });
    if (overlap) throw new ConflictException('You already have leave requested for some of these dates');

    const year = Number(dto.startDate.slice(0, 4));
    if (dto.endDate.slice(0, 4) !== dto.startDate.slice(0, 4)) throw new BadRequestException('Please split requests that span two calendar years');
    const bal = await this.ensureBalance(eid, user._id, type as any, year);
    if (!type.unlimited) {
      const available = bal.allocated + bal.carriedForward + bal.adjustment - bal.used - bal.pending;
      if (days > available + 1e-9) throw new BadRequestException(`Only ${r2(available)} day(s) of ${type.name} available`);
    }

    const auto = !type.requiresApproval;
    const req = await this.requests.create({
      enterpriseId: oid(eid), userId: user._id, leaveTypeId: type._id, leaveTypeName: type.name, paid: type.paid,
      startDate: dto.startDate, endDate: dto.endDate, halfDay: dto.halfDay ?? null, days, reason: dto.reason,
      status: auto ? 'approved' : 'pending', approverId: user.managerId ?? null, breakdown,
      ...(auto ? { decidedAt: new Date(), decidedBy: user._id } : {}),
      history: [
        historyEntry(actor, 'created', `Applied for ${days} day${days === 1 ? '' : 's'} of ${type.name} (${dto.startDate}${dto.startDate === dto.endDate ? '' : ` to ${dto.endDate}`}${dto.halfDay ? `, ${dto.halfDay} half` : ''})`, dto.reason, { days, available: type.unlimited ? null : r2(bal.allocated + bal.carriedForward + bal.adjustment - bal.used - bal.pending), approverId: user.managerId ? String(user.managerId) : null }),
        ...(auto ? [historyEntry(actor, 'approved', `${type.name} does not need approval - approved automatically`)] : []),
      ],
    });
    await this.balances.updateOne({ _id: bal._id }, { $inc: auto ? { used: days } : { pending: days } });

    if (!auto) {
      const note = { type: 'leave.requested', title: `${actor.name} requested ${days} day(s) of ${type.name}`, body: `${dto.startDate} → ${dto.endDate} · ${dto.reason}`, link: '/leave?tab=approvals', email: true };
      if (user.managerId) await this.notifications.notify(eid, [user.managerId], note);
      else await this.notifications.notifyPermission(eid, 'leave.approve', note, actor.sub);
    }
    return req;
  }

  private canDecide(r: LeaveRequest, actor: AuthUser) {
    if (eq(r.userId, actor.sub)) return false;
    return eq(r.approverId, actor.sub) || actor.permissions.has('leave.approve');
  }

  async decide(eid: string, actor: AuthUser, id: string, approve: boolean, note?: string) {
    const r = await this.requests.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!r) throw new NotFoundException('Request not found');
    if (r.status !== 'pending') throw new BadRequestException(`Request is already ${r.status}`);
    if (!this.canDecide(r, actor)) throw new ForbiddenException('You cannot decide this request');
    const claimed = await this.requests.findOneAndUpdate({ _id: r._id, status: 'pending' }, { status: approve ? 'approved' : 'rejected', decidedBy: oid(actor.sub), decidedAt: new Date(), decisionNote: note, $push: { history: historyEntry(actor, approve ? 'approved' : 'rejected', `${approve ? 'Approved' : 'Rejected'} ${r.days} day${r.days === 1 ? '' : 's'} of ${r.leaveTypeName}${eq(r.approverId, actor.sub) ? '' : ' (not the assigned approver)'}`, note, { days: r.days }) } }, { new: true });
    if (!claimed) throw new ConflictException('Someone else just decided this request');
    const year = Number(r.startDate.slice(0, 4));
    await this.balances.updateOne({ enterpriseId: oid(eid), userId: r.userId, leaveTypeId: r.leaveTypeId, year }, { $inc: { pending: -r.days, ...(approve ? { used: r.days } : {}) } });
    await this.notifications.notify(eid, [r.userId], { type: `leave.${claimed.status}`, title: `Your ${r.leaveTypeName} request was ${claimed.status}`, body: `${r.startDate} → ${r.endDate}${note ? ` · ${note}` : ''}`, link: '/leave?tab=mine', email: true });
    this.audit.record(actor, `leave.${claimed.status}`, 'leave_request', r._id, { userId: String(r.userId), days: r.days });
    return claimed;
  }

  async cancel(eid: string, actor: AuthUser, id: string) {
    const r = await this.requests.findOne({ _id: oid(id), enterpriseId: oid(eid), userId: oid(actor.sub) });
    if (!r) throw new NotFoundException('Request not found');
    if (!['pending', 'approved'].includes(r.status)) throw new BadRequestException(`A ${r.status} request cannot be cancelled`);
    const today = todayIn(await this.cal.timezone(eid));
    if (r.status === 'approved' && r.startDate <= today) throw new BadRequestException('Leave that has already started cannot be cancelled - ask your manager');
    const was = r.status;
    const claimed = await this.requests.findOneAndUpdate({ _id: r._id, status: was }, { status: 'cancelled', cancelledBy: oid(actor.sub), cancelledAt: new Date(), $push: { history: historyEntry(actor, 'cancelled', `Cancelled ${was === 'approved' ? 'approved' : 'pending'} leave - ${r.days} day${r.days === 1 ? '' : 's'} given back`) } }, { new: true });
    if (!claimed) throw new ConflictException('The request changed - refresh and retry');
    const year = Number(r.startDate.slice(0, 4));
    await this.balances.updateOne({ enterpriseId: oid(eid), userId: r.userId, leaveTypeId: r.leaveTypeId, year }, { $inc: was === 'pending' ? { pending: -r.days } : { used: -r.days } });
    if (r.approverId) await this.notifications.notify(eid, [r.approverId], { type: 'leave.cancelled', title: `${actor.name} cancelled their leave`, body: `${r.startDate} → ${r.endDate}`, link: '/leave?tab=approvals' });
    return claimed;
  }

  async list(eid: string, actor: AuthUser, scope: 'mine' | 'approvals' | 'team' | 'all', status?: string, year?: number) {
    const filter: any = { enterpriseId: oid(eid) };
    if (status) filter.status = status;
    if (year) filter.startDate = { $gte: `${year}-01-01`, $lte: `${year}-12-31` };
    if (scope === 'mine') filter.userId = oid(actor.sub);
    else if (scope === 'approvals') {
      filter.userId = { $ne: oid(actor.sub) };
      filter.$or = [{ approverId: oid(actor.sub) }, ...(actor.permissions.has('leave.approve') ? [{ approverId: null }] : [])];
    } else if (scope === 'team') {
      filter.userId = { $in: (await this.usersSvc.reportIds(eid, actor.sub)).map(oid) };
    } else if (!actor.permissions.has('leave.view_all')) throw new ForbiddenException();
    const items = await this.requests.find(filter).sort({ createdAt: -1 }).limit(500).lean();
    const people = await this.users.find({ _id: { $in: items.flatMap((i: any) => [i.userId, i.approverId, i.decidedBy, i.cancelledBy].filter(Boolean)) } }).select('name designation').lean();
    const m = new Map(people.map((p) => [String(p._id), p]));
    const nm = (x: any) => (x ? m.get(String(x))?.name ?? null : null);
    return items.map((i: any) => ({ ...i, id: String(i._id), _id: undefined, user: { id: String(i.userId), name: m.get(String(i.userId))?.name, designation: m.get(String(i.userId))?.designation }, approverName: nm(i.approverId), decidedByName: nm(i.decidedBy), cancelledByName: nm(i.cancelledBy) }));
  }

  /** One request with everything an approver needs: balance, who else is away on those dates, and the full history. */
  async detail(eid: string, actor: AuthUser, id: string) {
    const r = await this.requests.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!r) throw new NotFoundException('Request not found');
    const mine = eq(r.userId, actor.sub);
    const reports = mine ? [] : (await this.usersSvc.reportIds(eid, actor.sub)).map(String);
    if (!mine && !eq(r.approverId, actor.sub) && !actor.permissions.has('leave.view_all') && !actor.permissions.has('leave.approve') && !reports.includes(String(r.userId))) throw new ForbiddenException();
    const requester: any = await this.users.findById(r.userId).select('name designation managerId departmentId').lean();
    const people = await this.users.find({ _id: { $in: [r.approverId, r.decidedBy, r.cancelledBy, requester?.managerId].filter(Boolean) } }).select('name').lean();
    const nm = new Map(people.map((p: any) => [String(p._id), p.name]));
    const year = Number(r.startDate.slice(0, 4));
    const bal = (await this.balancesFor(eid, String(r.userId), year)).find((b) => b.leaveTypeId === String(r.leaveTypeId)) ?? null;
    const clashFilter: any = { enterpriseId: oid(eid), status: { $in: ['approved', 'pending'] }, _id: { $ne: r._id }, startDate: { $lte: r.endDate }, endDate: { $gte: r.startDate } };
    if (requester?.managerId) clashFilter.userId = { $in: (await this.users.find({ enterpriseId: oid(eid), managerId: requester.managerId, _id: { $ne: r.userId } }).select('_id').lean()).map((u: any) => u._id) };
    else clashFilter.userId = { $in: [] };
    const clashes = await this.requests.find(clashFilter).limit(20).lean();
    const cp = new Map((await this.users.find({ _id: { $in: clashes.map((c: any) => c.userId) } }).select('name').lean()).map((p: any) => [String(p._id), p.name]));
    const o: any = r.toJSON();
    return {
      ...o, user: { id: String(r.userId), name: requester?.name, designation: requester?.designation }, managerName: requester?.managerId ? nm.get(String(requester.managerId)) ?? null : null,
      approverName: r.approverId ? nm.get(String(r.approverId)) ?? null : null, decidedByName: r.decidedBy ? nm.get(String(r.decidedBy)) ?? null : null, cancelledByName: r.cancelledBy ? nm.get(String(r.cancelledBy)) ?? null : null,
      balance: bal, clashes: clashes.map((c: any) => ({ id: String(c._id), name: cp.get(String(c.userId)), status: c.status, startDate: c.startDate, endDate: c.endDate, type: c.leaveTypeName })),
    };
  }

  /** Who is out in [from, to]? Respects the viewer's reporting scope. */
  async whoIsOut(eid: string, actor: AuthUser, from: string, to: string) {
    const filter: any = { enterpriseId: oid(eid), status: 'approved', startDate: { $lte: to }, endDate: { $gte: from } };
    if (!actor.permissions.has('leave.view_all')) {
      const ids = [actor.sub, ...(await this.usersSvc.reportIds(eid, actor.sub))];
      filter.userId = { $in: ids.map(oid) };
    }
    const items = await this.requests.find(filter).lean();
    const people = await this.users.find({ _id: { $in: items.map((i) => i.userId) } }).select('name').lean();
    const m = new Map(people.map((p) => [String(p._id), p.name]));
    return items.map((i: any) => ({ id: String(i._id), userId: String(i.userId), name: m.get(String(i.userId)), type: i.leaveTypeName, startDate: i.startDate, endDate: i.endDate, days: i.days, halfDay: i.halfDay }));
  }
}

import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { AuthUser } from '../../common/decorators';
import { eq, oid } from '../../common/db/objectid';
import { fmt, isWeeklyOff, TimeWindow, windowsOverlap } from './engine';
import { hmToMinutes, todayIn } from '../../common/utils/dates';
import { historyEntry } from '../../common/history';
import { AuditService } from '../../audit/audit.service';
import { UsersService } from '../../org/users.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { User } from '../../org/org.schemas';
import { ExtraWork } from './attendance.schemas';
import { toRules, WorkCalendarService } from './calendar.service';

/** Extra working hours: logged by the person, approved by their manager, then paid as days on top of the month. */
@Injectable()
export class ExtraWorkService {
  constructor(
    @InjectModel(ExtraWork.name) private readonly items: Model<ExtraWork>,
    @InjectModel(User.name) private readonly users: Model<User>,
    private readonly cal: WorkCalendarService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
    private readonly usersSvc: UsersService,
  ) {}

  /** Time an extra entry may not use: the shift on a working day, and the person's other extra entries. */
  private async busyWindows(eid: string, userId: string, date: string, skipExtraId?: string) {
    const u: any = await this.users.findById(oid(userId)).select('shiftId departmentId').lean();
    const shift: any = await this.cal.shiftFor(eid, u ?? {});
    const holidays = await this.cal.holidayMapFor(eid, date, date, u?.departmentId);
    const out: Array<TimeWindow & { what: string }> = [];
    if (!holidays.has(date) && !isWeeklyOff(toRules(shift), date)) out.push({ start: hmToMinutes(shift.startTime), end: hmToMinutes(shift.endTime), what: `the shift (${shift.startTime}-${shift.endTime})` });
    const extras = await this.items.find({ enterpriseId: oid(eid), userId: oid(userId), date, status: { $in: ['pending', 'approved'] }, ...(skipExtraId ? { _id: { $ne: oid(skipExtraId) } } : {}) }).lean();
    for (const e of extras as any[]) out.push({ start: hmToMinutes(e.startTime), end: hmToMinutes(e.endTime), what: `another extra hours entry (${e.startTime}-${e.endTime})` });
    return out;
  }

  private async assertFree(eid: string, userId: string, date: string, w: TimeWindow, skipExtraId?: string) {
    const clash = (await this.busyWindows(eid, userId, date, skipExtraId)).find((b) => windowsOverlap(w, b));
    if (clash) throw new BadRequestException(`${fmt(w.start)}-${fmt(w.end)} overlaps ${clash.what}. Extra hours must be outside the shift and not overlap each other`);
  }

  async create(eid: string, actor: AuthUser, dto: { date: string; startTime: string; endTime: string; reason: string }) {
    const tz = await this.cal.timezone(eid);
    if (dto.date > todayIn(tz)) throw new BadRequestException('You can only log extra hours for today or past days');
    const w = { start: hmToMinutes(dto.startTime), end: hmToMinutes(dto.endTime) };
    if (w.end <= w.start) throw new BadRequestException('The end time must be after the start time (within one day)');
    await this.usersSvc.requireManager(eid, actor.sub, 'an extra hours request');
    await this.assertFree(eid, actor.sub, dto.date, w);
    const me: any = await this.users.findById(oid(actor.sub)).select('managerId name shiftId').lean();
    const shift: any = await this.cal.shiftFor(eid, me);
    const dayMinutes = hmToMinutes(shift.endTime) - hmToMinutes(shift.startTime);
    if (dayMinutes <= 0) throw new BadRequestException('Your shift has no fixed length, ask HR to check it');
    const hours = Math.round(((w.end - w.start) / 60) * 100) / 100;
    const r = await this.items.create({
      ...dto, hours, enterpriseId: oid(eid), userId: oid(actor.sub), dayMinutes, approverId: me.managerId ?? null, status: 'pending',
      history: [historyEntry(actor, 'created', `Logged ${dto.startTime}-${dto.endTime} (${hours}h) extra on ${dto.date}`, dto.reason)],
    });
    await this.notifications.notify(eid, [me.managerId], { type: 'attendance.extra_work_requested', title: `${actor.name} logged extra working hours`, body: `${dto.date} · ${dto.startTime}-${dto.endTime} · ${dto.reason}`, link: '/attendance/regularisation' });
    return r;
  }

  async list(eid: string, actor: AuthUser, scope: 'mine' | 'approvals' | 'all', status?: string) {
    const filter: any = { enterpriseId: oid(eid) };
    if (status) filter.status = status;
    if (scope === 'mine') filter.userId = oid(actor.sub);
    else if (scope === 'approvals') {
      filter.userId = { $ne: oid(actor.sub) };
      filter.$or = [{ approverId: oid(actor.sub) }, ...(actor.permissions.has('attendance.approve') ? [{ approverId: null }] : [])];
    } else if (!actor.permissions.has('attendance.view_all')) throw new ForbiddenException();
    const items = await this.items.find(filter).sort({ createdAt: -1 }).limit(300).lean();
    const people = await this.users.find({ _id: { $in: items.flatMap((i: any) => [i.userId, i.approverId, i.decidedBy].filter(Boolean)) } }).select('name designation').lean();
    const m = new Map(people.map((p: any) => [String(p._id), p]));
    const nm = (x: any) => (x ? (m.get(String(x)) as any)?.name ?? null : null);
    return items.map((i: any) => ({ ...i, id: String(i._id), _id: undefined, days: Math.round(((i.hours * 60) / i.dayMinutes) * 100) / 100, user: { id: String(i.userId), name: nm(i.userId), designation: (m.get(String(i.userId)) as any)?.designation }, approverName: nm(i.approverId), decidedByName: nm(i.decidedBy) }));
  }

  async decide(eid: string, actor: AuthUser, id: string, approve: boolean, note?: string) {
    const r = await this.items.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!r) throw new NotFoundException('Request not found');
    if (r.status !== 'pending') throw new BadRequestException(`Request is already ${r.status}`);
    if (eq(r.userId, actor.sub) || !(eq(r.approverId, actor.sub) || actor.permissions.has('attendance.approve'))) throw new ForbiddenException('You cannot decide this request');
    // re-checked: the shift or another entry may have changed since it was asked for
    if (approve) await this.assertFree(eid, String(r.userId), r.date, { start: hmToMinutes(r.startTime), end: hmToMinutes(r.endTime) }, id);
    r.status = approve ? 'approved' : 'rejected';
    r.decidedBy = oid(actor.sub);
    r.decidedAt = new Date();
    r.decisionNote = note;
    r.history.push(historyEntry(actor, approve ? 'approved' : 'rejected', `${approve ? 'Approved' : 'Rejected'} ${r.startTime}-${r.endTime} extra on ${r.date}${eq(r.approverId, actor.sub) ? '' : ' (not the assigned approver)'}`, note));
    await r.save();
    await this.notifications.notify(eid, [r.userId], { type: `attendance.extra_work_${r.status}`, title: `Your extra hours on ${r.date} were ${r.status}`, body: note, link: '/attendance/regularisation' });
    this.audit.record(actor, `attendance.extra_work_${r.status}`, 'user', r.userId, { date: r.date, hours: r.hours });
    return r;
  }

  async cancel(eid: string, actor: AuthUser, id: string) {
    const r = await this.items.findOne({ _id: oid(id), enterpriseId: oid(eid), userId: oid(actor.sub) });
    if (!r) throw new NotFoundException('Request not found');
    if (r.status !== 'pending') throw new BadRequestException('Only pending requests can be cancelled');
    r.status = 'cancelled';
    r.history.push(historyEntry(actor, 'cancelled', 'Cancelled by the requester'));
    await r.save();
    return r;
  }
}

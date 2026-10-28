import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { AuthUser } from '../../common/decorators';
import { eq, oid } from '../../common/db/objectid';
import { todayIn } from '../../common/utils/dates';
import { historyEntry } from '../../common/history';
import { AuditService } from '../../audit/audit.service';
import { UsersService } from '../../org/users.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { User } from '../../org/org.schemas';
import { Punch, Regularisation } from './attendance.schemas';
import { WorkCalendarService } from './calendar.service';

export interface CreateRegularisation {
  date: string;
  type: 'in' | 'out' | 'both';
  inTime?: string;
  outTime?: string;
  reason: string;
}

@Injectable()
export class RegularisationService {
  constructor(
    @InjectModel(Regularisation.name) private readonly regs: Model<Regularisation>,
    @InjectModel(User.name) private readonly users: Model<User>,
    @InjectModel(Punch.name) private readonly punches: Model<Punch>,
    private readonly cal: WorkCalendarService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
    private readonly usersSvc: UsersService,
  ) {}

  async create(eid: string, actor: AuthUser, dto: CreateRegularisation) {
    const tz = await this.cal.timezone(eid);
    if (dto.date > todayIn(tz)) throw new BadRequestException('You can only regularise today or past days');
    if ((dto.type === 'in' || dto.type === 'both') && !dto.inTime) throw new BadRequestException('Please give the arrival time');
    if ((dto.type === 'out' || dto.type === 'both') && !dto.outTime) throw new BadRequestException('Please give the departure time');
    if (await this.regs.exists({ enterpriseId: oid(eid), userId: oid(actor.sub), date: dto.date, status: 'pending' })) {
      throw new ConflictException('You already have a pending request for this date');
    }
    // it goes to the person you report to - without one nobody would act on it
    await this.usersSvc.requireManager(eid, actor.sub, 'a regularisation request');
    const me = await this.users.findById(oid(actor.sub)).select('managerId name').lean();
    const r = await this.regs.create({ ...dto, enterpriseId: oid(eid), userId: oid(actor.sub), approverId: me?.managerId ?? null, status: 'pending', history: [historyEntry(actor, 'created', `Asked to regularise ${dto.date} (${dto.type === 'both' ? 'arrival and departure' : dto.type === 'in' ? 'arrival' : 'departure'})`, dto.reason, { inTime: dto.inTime, outTime: dto.outTime })] });
    const note = { type: 'attendance.regularisation_requested', title: `${actor.name} requested attendance regularisation`, body: `${dto.date} · ${dto.type} · ${dto.reason}`, link: '/attendance/regularisation' };
    await this.notifications.notify(eid, [me!.managerId], note);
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
    const items = await this.regs.find(filter).sort({ createdAt: -1 }).limit(300).lean();
    const people = await this.users.find({ _id: { $in: items.flatMap((i: any) => [i.userId, i.approverId, i.decidedBy, i.cancelledBy].filter(Boolean)) } }).select('name designation').lean();
    const m = new Map(people.map((p) => [String(p._id), p]));
    const nm = (x: any) => (x ? (m.get(String(x)) as any)?.name ?? null : null);
    return items.map((i: any) => ({ ...i, id: String(i._id), _id: undefined, user: { id: String(i.userId), name: m.get(String(i.userId))?.name, designation: m.get(String(i.userId))?.designation }, approverName: nm(i.approverId), decidedByName: nm(i.decidedBy), cancelledByName: nm(i.cancelledBy) }));
  }

  private canDecide(r: Regularisation, actor: AuthUser) {
    if (eq(r.userId, actor.sub)) return false; // never approve your own request
    return eq(r.approverId, actor.sub) || actor.permissions.has('attendance.approve');
  }

  async decide(eid: string, actor: AuthUser, id: string, approve: boolean, note?: string) {
    const r = await this.regs.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!r) throw new NotFoundException('Request not found');
    if (r.status !== 'pending') throw new BadRequestException(`Request is already ${r.status}`);
    if (!this.canDecide(r, actor)) throw new ForbiddenException('You cannot decide this request');
    r.status = approve ? 'approved' : 'rejected';
    r.decidedBy = oid(actor.sub);
    r.decidedAt = new Date();
    r.decisionNote = note;
    r.history.push(historyEntry(actor, approve ? 'approved' : 'rejected', `${approve ? 'Approved' : 'Rejected'} the regularisation for ${r.date}${eq(r.approverId, actor.sub) ? '' : ' (not the assigned approver)'}`, note));
    await r.save();
    await this.notifications.notify(eid, [r.userId], { type: `attendance.regularisation_${r.status}`, title: `Your regularisation for ${r.date} was ${r.status}`, body: note, link: '/attendance/regularisation' });
    this.audit.record(actor, `attendance.regularisation_${r.status}`, 'user', r.userId, { date: r.date });
    return r;
  }

  /** One request with the day it is about: the shift, what was actually punched, and the full history. */
  async detail(eid: string, actor: AuthUser, id: string) {
    const r = await this.regs.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!r) throw new NotFoundException('Request not found');
    if (!eq(r.userId, actor.sub) && !eq(r.approverId, actor.sub) && !actor.permissions.has('attendance.approve') && !actor.permissions.has('attendance.view_all')) throw new ForbiddenException();
    const requester: any = await this.users.findById(r.userId).select('name designation managerId').lean();
    const ids = [r.approverId, r.decidedBy, r.cancelledBy, requester?.managerId].filter(Boolean);
    const people = new Map((await this.users.find({ _id: { $in: ids } }).select('name').lean()).map((p: any) => [String(p._id), p.name]));
    const shift: any = await this.cal.shiftFor(eid, { ...requester, _id: r.userId } as any).catch(() => null);
    const punches = await this.punches.find({ enterpriseId: oid(eid), userId: r.userId, date: r.date }).sort({ at: 1 }).lean();
    const o: any = r.toJSON();
    const hm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
    return {
      ...o, user: { id: String(r.userId), name: requester?.name, designation: requester?.designation }, managerName: requester?.managerId ? people.get(String(requester.managerId)) ?? null : null,
      approverName: r.approverId ? people.get(String(r.approverId)) ?? null : null, decidedByName: r.decidedBy ? people.get(String(r.decidedBy)) ?? null : null, cancelledByName: r.cancelledBy ? people.get(String(r.cancelledBy)) ?? null : null,
      shift: shift ? { name: shift.name, startTime: shift.startTime, endTime: shift.endTime } : null,
      punches: punches.map((p: any) => ({ id: String(p._id), time: hm(p.minutes), source: p.source, note: p.note, rejected: p.rejected ?? null })),
    };
  }

  async cancel(eid: string, actor: AuthUser, id: string) {
    const r = await this.regs.findOne({ _id: oid(id), enterpriseId: oid(eid), userId: oid(actor.sub) });
    if (!r) throw new NotFoundException('Request not found');
    if (r.status !== 'pending') throw new BadRequestException('Only pending requests can be cancelled');
    r.status = 'cancelled';
    r.cancelledBy = oid(actor.sub);
    r.cancelledAt = new Date();
    r.history.push(historyEntry(actor, 'cancelled', 'Cancelled by the requester'));
    await r.save();
    return r;
  }
}

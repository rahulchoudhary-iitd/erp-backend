import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { AuthUser } from '../../common/decorators';
import { eq, oid } from '../../common/db/objectid';
import { todayIn } from '../../common/utils/dates';
import { AuditService } from '../../audit/audit.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { User } from '../../org/org.schemas';
import { Regularisation } from './attendance.schemas';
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
    private readonly cal: WorkCalendarService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
  ) {}

  async create(eid: string, actor: AuthUser, dto: CreateRegularisation) {
    const tz = await this.cal.timezone(eid);
    if (dto.date > todayIn(tz)) throw new BadRequestException('You can only regularise today or past days');
    if ((dto.type === 'in' || dto.type === 'both') && !dto.inTime) throw new BadRequestException('Please give the arrival time');
    if ((dto.type === 'out' || dto.type === 'both') && !dto.outTime) throw new BadRequestException('Please give the departure time');
    if (await this.regs.exists({ enterpriseId: oid(eid), userId: oid(actor.sub), date: dto.date, status: 'pending' })) {
      throw new ConflictException('You already have a pending request for this date');
    }
    const me = await this.users.findById(oid(actor.sub)).select('managerId name').lean();
    const r = await this.regs.create({ ...dto, enterpriseId: oid(eid), userId: oid(actor.sub), approverId: me?.managerId ?? null, status: 'pending' });
    const note = { type: 'attendance.regularisation_requested', title: `${actor.name} requested attendance regularisation`, body: `${dto.date} · ${dto.type} · ${dto.reason}`, link: '/attendance/regularisation' };
    if (me?.managerId) await this.notifications.notify(eid, [me.managerId], note);
    else await this.notifications.notifyPermission(eid, 'attendance.approve', note, actor.sub);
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
    const people = await this.users.find({ _id: { $in: items.map((i) => i.userId) } }).select('name designation').lean();
    const m = new Map(people.map((p) => [String(p._id), p]));
    return items.map((i: any) => ({ ...i, id: String(i._id), _id: undefined, user: { id: String(i.userId), name: m.get(String(i.userId))?.name, designation: m.get(String(i.userId))?.designation } }));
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
    await r.save();
    await this.notifications.notify(eid, [r.userId], { type: `attendance.regularisation_${r.status}`, title: `Your regularisation for ${r.date} was ${r.status}`, body: note, link: '/attendance/regularisation' });
    this.audit.record(actor, `attendance.regularisation_${r.status}`, 'user', r.userId, { date: r.date });
    return r;
  }

  async cancel(eid: string, actor: AuthUser, id: string) {
    const r = await this.regs.findOne({ _id: oid(id), enterpriseId: oid(eid), userId: oid(actor.sub) });
    if (!r) throw new NotFoundException('Request not found');
    if (r.status !== 'pending') throw new BadRequestException('Only pending requests can be cancelled');
    r.status = 'cancelled';
    await r.save();
    return r;
  }
}

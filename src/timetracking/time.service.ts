import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { AuthUser } from '../common/decorators';
import { eq, oid } from '../common/db/objectid';
import { TxService } from '../common/tx.service';
import { monthRange, toZoned } from '../common/utils/dates';
import { r2, r4 } from '../common/utils/num';
import { WorkCalendarService } from '../hr/attendance/calendar.service';
import { User } from '../org/org.schemas';
import { UsersService } from '../org/users.service';
import { ProjectsService } from '../projects/projects.service';
import { TimeEntry } from './time.schemas';

/** A forgotten running timer is capped so it cannot silently book a whole weekend. */
const MAX_OPEN_HOURS = 12;

export function intervalsOf(events: Array<{ type: string; time: Date }>, now = new Date()): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let open: number | null = null;
  for (const e of events) {
    const t = new Date(e.time).getTime();
    if (e.type === 'start' || e.type === 'resume') open = t;
    else if ((e.type === 'hold' || e.type === 'complete') && open !== null) {
      out.push([open, t]);
      open = null;
    }
  }
  if (open !== null) out.push([open, Math.min(now.getTime(), open + MAX_OPEN_HOURS * 3600_000)]);
  return out;
}

export const minutesOf = (events: Array<{ type: string; time: Date }>, now = new Date()) => Math.round(intervalsOf(events, now).reduce((a, [s, e]) => a + (e - s), 0) / 60000);

@Injectable()
export class TimeService {
  constructor(
    @InjectModel(TimeEntry.name) private readonly entries: Model<TimeEntry>,
    @InjectModel(User.name) private readonly users: Model<User>,
    private readonly projects: ProjectsService,
    private readonly cal: WorkCalendarService,
    private readonly usersSvc: UsersService,
    private readonly tx: TxService,
  ) {}

  private async view(e: any, tz: string) {
    const o = e.toObject ? e.toObject() : e;
    return { ...o, id: String(o._id), _id: undefined, minutes: minutesOf(o.events), running: o.status === 'active' };
  }

  /** Book the not-yet-booked minutes (and their cost) of an entry to its deliverable. */
  private async book(eid: string, e: TimeEntry & { _id: Types.ObjectId; save: any }, session?: any) {
    const total = minutesOf(e.events);
    const delta = total - e.bookedMinutes;
    if (delta > 0) {
      e.bookedMinutes = total;
      if (e.deliverableId) await this.projects.bookCost(eid, { deliverableId: e.deliverableId }, { minutes: delta, labor: r4((delta / 60) * (e.hourlyRate || 0)) }, session);
    }
    await e.save({ session });
  }

  async mine(eid: string, actor: AuthUser, month?: number, year?: number) {
    const tz = await this.cal.timezone(eid);
    const filter: any = { enterpriseId: oid(eid), userId: oid(actor.sub) };
    if (month && year) {
      const { from, to } = monthRange(year, month);
      filter.date = { $gte: from, $lte: to };
    }
    const rows = await this.entries.find(filter).sort({ createdAt: -1 }).limit(500);
    return Promise.all(rows.map((r) => this.view(r, tz)));
  }

  async start(eid: string, actor: AuthUser, dto: { title: string; deliverableId?: string; projectId?: string }) {
    const tz = await this.cal.timezone(eid);
    const t = await this.projects.resolveTarget(eid, dto.deliverableId, dto.projectId);
    const me = await this.users.findById(oid(actor.sub)).select('hourlyRate').lean();
    return this.tx.run(async (session) => {
      const now = new Date();
      // one running timer at a time: starting a new one parks the previous
      const running = await this.entries.find({ enterpriseId: oid(eid), userId: oid(actor.sub), status: 'active' }).session(session ?? null);
      for (const r of running) {
        r.events.push({ type: 'hold', time: now });
        r.status = 'held';
        await this.book(eid, r as any, session);
      }
      const [e] = await this.entries.create(
        [{ enterpriseId: oid(eid), userId: oid(actor.sub), title: dto.title.trim(), projectId: t.projectId, deliverableId: t.deliverableId, projectName: t.project?.name, deliverableName: t.deliverable?.name, status: 'active', events: [{ type: 'start', time: now }], date: toZoned(now, tz).date, hourlyRate: me?.hourlyRate ?? 0 }],
        { session },
      );
      return this.view(e, tz);
    });
  }

  private async mutate(eid: string, actor: AuthUser, id: string, fn: (e: any, now: Date, session: any) => Promise<void>) {
    const tz = await this.cal.timezone(eid);
    return this.tx.run(async (session) => {
      const e = await this.entries.findOne({ _id: oid(id), enterpriseId: oid(eid) }).session(session ?? null);
      if (!e) throw new NotFoundException('Entry not found');
      if (!eq(e.userId, actor.sub)) throw new ForbiddenException('That is not your timer');
      await fn(e, new Date(), session);
      return this.view(e, tz);
    });
  }

  hold(eid: string, actor: AuthUser, id: string) {
    return this.mutate(eid, actor, id, async (e, now, session) => {
      if (e.status !== 'active') throw new BadRequestException('Only a running timer can be put on hold');
      e.events.push({ type: 'hold', time: now });
      e.status = 'held';
      await this.book(eid, e, session);
    });
  }

  resume(eid: string, actor: AuthUser, id: string) {
    return this.mutate(eid, actor, id, async (e, now, session) => {
      if (e.status !== 'held') throw new BadRequestException('Only a held timer can be resumed');
      if (await this.entries.exists({ enterpriseId: oid(eid), userId: e.userId, status: 'active' })) throw new ConflictException('Another timer is already running - hold or complete it first');
      e.events.push({ type: 'resume', time: now });
      e.status = 'active';
      await e.save({ session });
    });
  }

  complete(eid: string, actor: AuthUser, id: string) {
    return this.mutate(eid, actor, id, async (e, now, session) => {
      if (e.status === 'completed') throw new BadRequestException('Already completed');
      e.events.push({ type: 'complete', time: now });
      e.status = 'completed';
      await this.book(eid, e, session);
    });
  }

  /** minutes per local day for the viewer's month - drives the calendar heat-map */
  async calendar(eid: string, userId: string, year: number, month: number) {
    const tz = await this.cal.timezone(eid);
    const { from, to } = monthRange(year, month);
    const rows = await this.entries.find({ enterpriseId: oid(eid), userId: oid(userId), date: { $gte: from, $lte: to } }).lean();
    const perDay = new Map<string, number>();
    for (const r of rows) for (const [s, e] of intervalsOf(r.events)) {
      // split an interval at local midnights so a timer left over midnight is attributed to the right days
      let cur = s;
      while (cur < e) {
        const day = toZoned(new Date(cur), tz).date;
        const next = Math.min(e, this.nextMidnight(cur, tz));
        perDay.set(day, (perDay.get(day) ?? 0) + (next - cur) / 60000);
        cur = next;
      }
    }
    return [...perDay].filter(([d]) => d >= from && d <= to).map(([date, minutes]) => ({ date, minutes: Math.round(minutes) })).sort((a, b) => a.date.localeCompare(b.date));
  }

  private nextMidnight(ms: number, tz: string): number {
    const z = toZoned(new Date(ms), tz);
    return ms + ((24 * 60 - z.minutes) * 60 - z.seconds) * 1000;
  }

  async team(eid: string, actor: AuthUser, year: number, month: number, userId?: string) {
    const all = actor.permissions.has('time.view_all');
    const allowed = all ? null : [actor.sub, ...(await this.usersSvc.reportIds(eid, actor.sub))];
    if (userId && allowed && !allowed.includes(userId)) throw new ForbiddenException();
    const { from, to } = monthRange(year, month);
    const filter: any = { enterpriseId: oid(eid), date: { $gte: from, $lte: to } };
    if (userId) filter.userId = oid(userId);
    else if (allowed) filter.userId = { $in: allowed.map(oid) };
    const rows = await this.entries.find(filter).sort({ createdAt: -1 }).lean();
    const people = await this.usersSvc.refs(rows.map((r) => r.userId));
    const byUser = new Map<string, { userId: string; name?: string; minutes: number; entries: number; byDay: Record<string, number>; cost: number }>();
    for (const r of rows) {
      const k = String(r.userId);
      const m = minutesOf(r.events);
      const cur = byUser.get(k) ?? { userId: k, name: people.get(k)?.name, minutes: 0, entries: 0, byDay: {}, cost: 0 };
      cur.minutes += m;
      cur.entries++;
      cur.byDay[r.date] = (cur.byDay[r.date] ?? 0) + m;
      cur.cost = r2(cur.cost + (m / 60) * (r.hourlyRate || 0));
      byUser.set(k, cur);
    }
    return { summary: [...byUser.values()].sort((a, b) => b.minutes - a.minutes), entries: rows.slice(0, 300).map((r: any) => ({ ...r, id: String(r._id), _id: undefined, userName: people.get(String(r.userId))?.name, minutes: minutesOf(r.events) })) };
  }
}

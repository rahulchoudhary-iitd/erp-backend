import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { onLambda } from '../common/background';
import { AuthUser } from '../common/decorators';
import { eq, oid } from '../common/db/objectid';
import { TxService } from '../common/tx.service';
import { monthRange, toZoned, zonedToInstant } from '../common/utils/dates';
import { r2, r4 } from '../common/utils/num';
import { Punch, Regularisation } from '../hr/attendance/attendance.schemas';
import { WorkCalendarService } from '../hr/attendance/calendar.service';
import { User } from '../org/org.schemas';
import { UsersService } from '../org/users.service';
import { Enterprise } from '../platform/enterprise.schema';
import { ProjectsService } from '../projects/projects.service';
import { TasksService } from '../tasks/tasks.service';
import { TimeEntry } from './time.schemas';
import { WorkWindow, autoHoldAt, countedMinutes, countedPieces, countedSeconds, countingNow } from './work-window';

const UNFINISHED = ['active', 'held'];

@Injectable()
export class TimeService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly log = new Logger('Time');
  private timer?: NodeJS.Timeout;

  constructor(
    @InjectModel(TimeEntry.name) private readonly entries: Model<TimeEntry>,
    @InjectModel(User.name) private readonly users: Model<User>,
    @InjectModel(Punch.name) private readonly punches: Model<Punch>,
    @InjectModel(Regularisation.name) private readonly regs: Model<Regularisation>,
    @InjectModel(Enterprise.name) private readonly enterprises: Model<Enterprise>,
    private readonly projects: ProjectsService,
    private readonly tasks: TasksService,
    private readonly cal: WorkCalendarService,
    private readonly usersSvc: UsersService,
    private readonly tx: TxService,
  ) {}

  // ---------------------------------------------------------------- attendance windows

  /**
   * Each person's attendance window per local day (first in, last out) from punches and approved regularisations, between
   * two dates. People not tracked by attendance - or every one, when the enterprise has no attendance module - get raw time.
   */
  private async windows(eid: string | Types.ObjectId, userIds: Array<Types.ObjectId | string>, from: string, to: string): Promise<Map<string, WorkWindow>> {
    const tz = await this.cal.timezone(eid);
    const now = Date.now();
    const today = toZoned(new Date(now), tz).date;
    const ids = [...new Set(userIds.map(String))].map(oid);
    const ent = await this.enterprises.findById(oid(eid)).select('enabledModules').lean();
    const attendanceOn = !!ent?.enabledModules?.includes('attendance');
    const people = await this.users.find({ _id: { $in: ids } }).select('attendanceTracked').lean();
    const days = new Map<string, Map<string, [number, number]>>();
    const widen = (uid: string, date: string, s: number, e = s) => {
      const m = days.get(uid) ?? new Map<string, [number, number]>();
      const cur = m.get(date);
      m.set(date, cur ? [Math.min(cur[0], s), Math.max(cur[1], e)] : [s, e]);
      days.set(uid, m);
    };
    if (attendanceOn && ids.length) {
      const [ps, rs] = await Promise.all([
        this.punches.find({ enterpriseId: oid(eid), userId: { $in: ids }, date: { $gte: from, $lte: to }, rejected: { $exists: false } }).select('userId date at').lean(),
        this.regs.find({ enterpriseId: oid(eid), userId: { $in: ids }, status: 'approved', date: { $gte: from, $lte: to } }).select('userId date inTime outTime').lean(),
      ]);
      for (const p of ps) widen(String(p.userId), p.date, new Date(p.at).getTime());
      for (const r of rs) for (const t of [r.inTime, r.outTime]) if (t && /^\d{2}:\d{2}/.test(t)) widen(String(r.userId), r.date, zonedToInstant(`${r.date} ${t}`, tz).getTime());
    }
    const out = new Map<string, WorkWindow>();
    for (const id of ids.map(String)) {
      const tracked = attendanceOn && people.find((p) => String(p._id) === id)?.attendanceTracked !== false;
      out.set(id, { tracked, days: days.get(id) ?? new Map(), today, now, tz });
    }
    return out;
  }

  /** The date range a set of entries can touch: the earliest start among them up to today. */
  private span(rows: Array<{ events: Array<{ time: Date }> }>, tz: string) {
    const first = Math.min(Date.now(), ...rows.map((r) => (r.events[0] ? new Date(r.events[0].time).getTime() : Date.now())));
    return { from: toZoned(new Date(first), tz).date, to: toZoned(new Date(), tz).date };
  }

  private async windowsForEntries(eid: string | Types.ObjectId, rows: Array<{ userId: Types.ObjectId; events: Array<{ time: Date }> }>) {
    const tz = await this.cal.timezone(eid);
    const { from, to } = this.span(rows, tz);
    return this.windows(eid, rows.map((r) => r.userId), from, to);
  }

  private view(e: any, w: WorkWindow) {
    const o = e.toObject ? e.toObject() : e;
    const last = o.events[o.events.length - 1];
    const counting = o.status === 'active' && countingNow(o.events, w);
    return {
      ...o,
      id: String(o._id),
      _id: undefined,
      minutes: countedMinutes(o.events, w),
      seconds: countedSeconds(o.events, w),
      running: o.status === 'active',
      // the browser adds (now - asOf) to `seconds` only while this is true
      counting,
      asOf: new Date(w.now).toISOString(),
      notCounting: o.status === 'active' && !counting ? (w.tracked ? 'no_punch_in' : 'capped') : null,
      autoPausedAt: o.status === 'held' && last?.type === 'hold' && last.auto ? last.time : null,
      attendanceTracked: w.tracked,
    };
  }

  /** Book the change in counted minutes (and their cost) of an entry to its task and deliverable - also negative, when a day closes. */
  private async book(eid: string | Types.ObjectId, e: TimeEntry & { _id: Types.ObjectId; save: any }, w: WorkWindow, session?: any) {
    const total = countedMinutes(e.events, w);
    const delta = total - e.bookedMinutes;
    if (delta !== 0) {
      e.bookedMinutes = total;
      if (e.deliverableId) await this.projects.bookCost(eid, { deliverableId: e.deliverableId }, { minutes: delta, labor: r4((delta / 60) * (e.hourlyRate || 0)) }, session);
      if (e.taskId) await this.tasks.bookTimer(eid, e.taskId, e, total, delta, session);
    }
    await e.save({ session });
  }

  // ---------------------------------------------------------------- automatic pause at last out

  onApplicationBootstrap() {
    // on Lambda the EventBridge schedule calls closeDays() (see lambda.ts)
    if (process.env.NODE_ENV === 'test' || onLambda) return;
    const run = () => this.closeDays().catch((e) => this.log.warn(`closing days failed: ${e.message}`));
    setTimeout(run, 60_000).unref();
    this.timer = setInterval(run, 15 * 60_000);
    this.timer.unref();
  }

  onApplicationShutdown() {
    if (this.timer) clearInterval(this.timer);
  }

  /**
   * Once a day is over: pause every timer still running from it at the person's last out (it is not resumed the next
   * morning), and re-book recently stopped timers whose counted time shrank when their day closed (time after the last
   * out stops counting). Safe to run any number of times. Without arguments it covers every enterprise.
   */
  async closeDays(eid?: string, userId?: string) {
    const base: any = {};
    if (eid) base.enterpriseId = oid(eid);
    if (userId) base.userId = oid(userId);
    const running = await this.entries.find({ ...base, status: 'active' });
    const recent = await this.entries.find({ ...base, status: { $ne: 'active' }, updatedAt: { $gte: new Date(Date.now() - 3 * 86400_000) } });
    const rows = [...running, ...recent];
    let paused = 0;
    for (const ent of [...new Set(rows.map((r) => String(r.enterpriseId)))]) {
      const mine = rows.filter((r) => String(r.enterpriseId) === ent);
      const ws = await this.windowsForEntries(ent, mine);
      for (const e of mine) {
        const w = ws.get(String(e.userId))!;
        if (e.status === 'active') {
          const at = autoHoldAt(e.events, w);
          if (at === null) continue;
          e.events.push({ type: 'hold', time: new Date(at), auto: true } as any);
          e.status = 'held';
          paused++;
        }
        if (countedMinutes(e.events, w) !== e.bookedMinutes || e.isModified()) await this.book(ent, e as any, w);
      }
    }
    if (paused && !userId) this.log.log(`paused ${paused} timer(s) at the last out of their day`);
    return { paused };
  }

  // ---------------------------------------------------------------- my timers

  /** The month's timers, plus every unfinished timer (running or on hold) whatever month it started in - those first. */
  async mine(eid: string, actor: AuthUser, month?: number, year?: number) {
    await this.closeDays(eid, actor.sub);
    const filter: any = { enterpriseId: oid(eid), userId: oid(actor.sub) };
    if (month && year) {
      const { from, to } = monthRange(year, month);
      filter.$or = [{ date: { $gte: from, $lte: to } }, { status: { $in: UNFINISHED } }];
    }
    const rows = await this.entries.find(filter).sort({ createdAt: -1 }).limit(500);
    const ws = await this.windowsForEntries(eid, rows);
    const out = rows.map((r) => this.view(r, ws.get(String(r.userId))!));
    // unfinished first (running before held), each group newest first
    const rank = (x: any) => (x.status === 'active' ? 0 : x.status === 'held' ? 1 : 2);
    return out.sort((a, b) => rank(a) - rank(b));
  }

  private async windowFor(eid: string, e: { userId: Types.ObjectId; events: Array<{ time: Date }> }) {
    return (await this.windowsForEntries(eid, [e])).get(String(e.userId))!;
  }

  async start(eid: string, actor: AuthUser, dto: { title?: string; taskId?: string; projectId?: string }) {
    const task = dto.taskId ? await this.tasks.forTimer(eid, actor, dto.taskId) : null;
    // a timer is either on a task assigned to you (named after it) or on free text - never both
    const title = task ? task.title : dto.title?.trim();
    if (!title) throw new BadRequestException('Say what you are working on, or pick one of your tasks');
    await this.closeDays(eid, actor.sub);
    const tz = await this.cal.timezone(eid);
    // time on a task of a deliverable still counts as that deliverable's time and labour cost
    const t = task ? await this.projects.resolveTarget(eid, task.deliverableId && String(task.deliverableId), task.projectId && String(task.projectId)) : await this.projects.resolveTarget(eid, null, dto.projectId);
    const me = await this.users.findById(oid(actor.sub)).select('hourlyRate').lean();
    return this.tx.run(async (session) => {
      const now = new Date();
      // one running timer at a time: starting a new one parks the previous
      const running = await this.entries.find({ enterpriseId: oid(eid), userId: oid(actor.sub), status: 'active' }).session(session ?? null);
      for (const r of running) {
        r.events.push({ type: 'hold', time: now });
        r.status = 'held';
        await this.book(eid, r as any, await this.windowFor(eid, r), session);
      }
      const [e] = await this.entries.create(
        [{ enterpriseId: oid(eid), userId: oid(actor.sub), title, projectId: t.projectId, deliverableId: t.deliverableId, projectName: t.project?.name, deliverableName: t.deliverable?.name, taskId: task?.id ?? null, taskKey: task?.key, taskTitle: task?.title, status: 'active', events: [{ type: 'start', time: now }], date: toZoned(now, tz).date, hourlyRate: me?.hourlyRate ?? 0 }],
        { session },
      );
      return this.view(e, await this.windowFor(eid, e));
    });
  }

  private async mutate(eid: string, actor: AuthUser, id: string, fn: (e: any, now: Date, w: WorkWindow, session: any) => Promise<void>) {
    await this.closeDays(eid, actor.sub);
    return this.tx.run(async (session) => {
      const e = await this.entries.findOne({ _id: oid(id), enterpriseId: oid(eid) }).session(session ?? null);
      if (!e) throw new NotFoundException('Entry not found');
      if (!eq(e.userId, actor.sub)) throw new ForbiddenException('That is not your timer');
      const w = await this.windowFor(eid, e);
      await fn(e, new Date(), w, session);
      return this.view(e, w);
    });
  }

  hold(eid: string, actor: AuthUser, id: string) {
    return this.mutate(eid, actor, id, async (e, now, w, session) => {
      if (e.status !== 'active') throw new BadRequestException('Only a running timer can be put on hold');
      e.events.push({ type: 'hold', time: now });
      e.status = 'held';
      await this.book(eid, e, w, session);
    });
  }

  resume(eid: string, actor: AuthUser, id: string) {
    return this.mutate(eid, actor, id, async (e, now, _w, session) => {
      if (e.status !== 'held') throw new BadRequestException('Only a held timer can be resumed');
      if (await this.entries.exists({ enterpriseId: oid(eid), userId: e.userId, status: 'active' })) throw new ConflictException('Another timer is already running - hold or complete it first');
      e.events.push({ type: 'resume', time: now });
      e.status = 'active';
      await e.save({ session });
    });
  }

  complete(eid: string, actor: AuthUser, id: string) {
    return this.mutate(eid, actor, id, async (e, now, w, session) => {
      if (e.status === 'completed') throw new BadRequestException('Already completed');
      e.events.push({ type: 'complete', time: now });
      e.status = 'completed';
      await this.book(eid, e, w, session);
    });
  }

  /** counted minutes per local day for the viewer's month - drives the calendar heat-map */
  async calendar(eid: string, userId: string, year: number, month: number) {
    const { from, to } = monthRange(year, month);
    // a timer started late last month can still count on the first days of this one
    const rows = await this.entries.find({ enterpriseId: oid(eid), userId: oid(userId), $or: [{ date: { $gte: from, $lte: to } }, { status: { $in: UNFINISHED } }] }).lean();
    const w = (await this.windowsForEntries(eid, rows.length ? rows : [{ userId: oid(userId), events: [] }])).get(userId)!;
    const perDay = new Map<string, number>();
    for (const r of rows) for (const p of countedPieces(r.events, w)) perDay.set(p.date, (perDay.get(p.date) ?? 0) + (p.e - p.s) / 60000);
    return [...perDay].filter(([d]) => d >= from && d <= to).map(([date, minutes]) => ({ date, minutes: Math.round(minutes) })).filter((d) => d.minutes > 0).sort((a, b) => a.date.localeCompare(b.date));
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
    const ws = await this.windowsForEntries(eid, rows);
    const people = await this.usersSvc.refs(rows.map((r) => r.userId));
    const byUser = new Map<string, { userId: string; name?: string; minutes: number; entries: number; byDay: Record<string, number>; cost: number }>();
    const minutesOfRow = (r: any) => countedMinutes(r.events, ws.get(String(r.userId))!);
    for (const r of rows) {
      const k = String(r.userId);
      const m = minutesOfRow(r);
      const cur = byUser.get(k) ?? { userId: k, name: people.get(k)?.name, minutes: 0, entries: 0, byDay: {}, cost: 0 };
      cur.minutes += m;
      cur.entries++;
      cur.byDay[r.date] = (cur.byDay[r.date] ?? 0) + m;
      cur.cost = r2(cur.cost + (m / 60) * (r.hourlyRate || 0));
      byUser.set(k, cur);
    }
    return { summary: [...byUser.values()].sort((a, b) => b.minutes - a.minutes), entries: rows.slice(0, 300).map((r: any) => ({ ...r, id: String(r._id), _id: undefined, userName: people.get(String(r.userId))?.name, minutes: minutesOfRow(r) })) };
  }
}

import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { AuthUser } from '../common/decorators';
import { eq, oid } from '../common/db/objectid';
import { CounterService } from '../common/counter.service';
import { TxService } from '../common/tx.service';
import { escapeRegex } from '../common/utils/pagination';
import { toZoned } from '../common/utils/dates';
import { r2, r4 } from '../common/utils/num';
import { AuditService } from '../audit/audit.service';
import { Deliverable, Project } from '../projects/projects.schemas';
import { ProjectsService } from '../projects/projects.service';
import { Enterprise } from '../platform/enterprise.schema';
import { LabourLog, Worker } from './time.schemas';

export function labourCost(type: string, rate: number, hours: number, std: { standardHoursPerDay: number; standardDaysPerMonth: number }) {
  if (type === 'hourly') return rate * hours;
  if (type === 'daily') return rate * (hours / std.standardHoursPerDay);
  return rate * (hours / (std.standardHoursPerDay * std.standardDaysPerMonth)); // monthly
}

@Injectable()
export class LabourService {
  constructor(
    @InjectModel(Worker.name) private readonly workers: Model<Worker>,
    @InjectModel(LabourLog.name) private readonly logs: Model<LabourLog>,
    @InjectModel(Deliverable.name) private readonly deliverables: Model<Deliverable>,
    @InjectModel(Project.name) private readonly projectModel: Model<Project>,
    @InjectModel(Enterprise.name) private readonly enterprises: Model<Enterprise>,
    private readonly projects: ProjectsService,
    private readonly counters: CounterService,
    private readonly tx: TxService,
    private readonly audit: AuditService,
  ) {}

  // ---------------------------------------------------------------- workers

  async list(eid: string, q: { q?: string; status?: string }) {
    const filter: any = { enterpriseId: oid(eid) };
    if (q.status) filter.status = q.status;
    if (q.q) filter.$or = [{ name: new RegExp(escapeRegex(q.q), 'i') }, { code: new RegExp(escapeRegex(q.q), 'i') }];
    return this.workers.find(filter).sort({ name: 1 }).limit(1000);
  }

  async create(eid: string, actor: AuthUser, dto: any) {
    const code = dto.code?.trim() || `W-${String(await this.counters.next(oid(eid), 'WORKER')).padStart(4, '0')}`;
    try {
      const w = await this.workers.create({ ...dto, code, enterpriseId: oid(eid) });
      this.audit.record(actor, 'worker.created', 'worker', w._id, { name: w.name });
      return w;
    } catch (e: any) {
      if (e.code === 11000) throw new ConflictException('A worker with this code already exists');
      throw e;
    }
  }

  async update(eid: string, actor: AuthUser, id: string, dto: any) {
    const w = await this.workers.findOneAndUpdate({ _id: oid(id), enterpriseId: oid(eid) }, dto, { new: true });
    if (!w) throw new NotFoundException('Worker not found');
    this.audit.record(actor, 'worker.updated', 'worker', w._id);
    return w;
  }

  // ---------------------------------------------------------------- logs

  private costOf(w: { salaryType: string; rate: number }, hours: number | null, units?: number | null, pieceRate?: number | null, std?: any) {
    if (units != null && pieceRate != null) return r2(units * pieceRate);
    if (hours === null) return 0;
    return r2(labourCost(w.salaryType, w.rate, hours, std));
  }

  private async settings(eid: string) {
    const e = await this.enterprises.findById(oid(eid)).select('settings timezone').lean();
    return { standardHoursPerDay: e?.settings?.standardHoursPerDay ?? 8, standardDaysPerMonth: e?.settings?.standardDaysPerMonth ?? 26, tz: e?.settings?.timezone ?? 'Asia/Kolkata' };
  }

  /**
   * Where a log's work went: a factory deliverable (and its project), a project only, or not decided yet. Only a deliverable
   * carries labour cost, so a log without one books nothing until it is given one.
   */
  private async target(eid: string, deliverableId?: string | null, projectId?: string | null) {
    const t = await this.projects.resolveTarget(eid, deliverableId, projectId);
    const d = t.deliverable as any;
    if (d && d.kind !== 'furniture') throw new BadRequestException('Labour is logged against factory deliverables');
    if (d && projectId && !eq(d.projectId, projectId)) throw new BadRequestException('The deliverable belongs to another project');
    return { deliverableId: (t.deliverableId as Types.ObjectId | null) ?? null, projectId: (t.projectId as Types.ObjectId | null) ?? null, stage: d?.status as string | undefined };
  }

  async log(eid: string, actor: AuthUser, dto: { workerId: string; projectId?: string | null; deliverableId?: string | null; startTime: string; endTime?: string; unitsCompleted?: number; pieceRate?: number; note?: string }) {
    const [worker, t, std] = await Promise.all([this.workers.findOne({ _id: oid(dto.workerId), enterpriseId: oid(eid) }), this.target(eid, dto.deliverableId, dto.projectId), this.settings(eid)]);
    if (!worker) throw new BadRequestException('Unknown worker');
    if (worker.status !== 'active') throw new BadRequestException(`${worker.name} is disabled - enable the worker to log work`);
    if ((dto.unitsCompleted != null) !== (dto.pieceRate != null)) throw new BadRequestException('Units completed and piece rate go together');
    const start = new Date(dto.startTime);
    const end = dto.endTime ? new Date(dto.endTime) : null;
    if (isNaN(start.getTime()) || (end && isNaN(end.getTime()))) throw new BadRequestException('Invalid date/time');
    if (end && end <= start) throw new BadRequestException('End time must be after start time');
    if (end && end.getTime() - start.getTime() > 24 * 3600_000) throw new BadRequestException('A single log cannot exceed 24 hours');
    const hours = end ? r4((end.getTime() - start.getTime()) / 3600_000) : null;
    const cost = this.costOf(worker, hours, dto.unitsCompleted, dto.pieceRate, std);
    return this.tx.run(async (session) => {
      const [l] = await this.logs.create(
        [{ enterpriseId: oid(eid), workerId: worker._id, workerName: worker.name, deliverableId: t.deliverableId, projectId: t.projectId, date: toZoned(start, std.tz).date, startTime: start, endTime: end, hours, unitsCompleted: dto.unitsCompleted ?? null, pieceRate: dto.pieceRate ?? null, rateSnapshot: worker.rate, salaryTypeSnapshot: worker.salaryType, cost, stage: t.stage, note: dto.note, loggedBy: oid(actor.sub) }],
        { session },
      );
      if (cost && t.deliverableId) await this.projects.bookCost(eid, { deliverableId: t.deliverableId }, { labor: cost, minutes: hours ? Math.round(hours * 60) : 0 }, session);
      return l;
    });
  }

  /** Changes a log's times, units or note, and gives it (or changes, or clears) its project and deliverable; the cost follows. */
  async updateLog(eid: string, actor: AuthUser, id: string, dto: { projectId?: string | null; deliverableId?: string | null; startTime?: string; endTime?: string; unitsCompleted?: number; pieceRate?: number; note?: string }) {
    const std = await this.settings(eid);
    const retarget = dto.deliverableId !== undefined || dto.projectId !== undefined;
    const t = retarget ? await this.target(eid, dto.deliverableId, dto.projectId) : null;
    return this.tx.run(async (session) => {
      const l = await this.logs.findOne({ _id: oid(id), enterpriseId: oid(eid) }).session(session ?? null);
      if (!l) throw new NotFoundException('Log not found');
      const start = dto.startTime ? new Date(dto.startTime) : l.startTime;
      const end = dto.endTime ? new Date(dto.endTime) : l.endTime ?? null;
      if (isNaN(start.getTime()) || (end && isNaN(end.getTime()))) throw new BadRequestException('Invalid date/time');
      if (end && end <= start) throw new BadRequestException('End time must be after start time');
      if (end && end.getTime() - start.getTime() > 24 * 3600_000) throw new BadRequestException('A single log cannot exceed 24 hours');
      const units = dto.unitsCompleted ?? l.unitsCompleted ?? null;
      const piece = dto.pieceRate ?? l.pieceRate ?? null;
      if ((units != null) !== (piece != null)) throw new BadRequestException('Units completed and piece rate go together');
      const hours = end ? r4((end.getTime() - start.getTime()) / 3600_000) : null;
      const cost = this.costOf({ salaryType: l.salaryTypeSnapshot, rate: l.rateSnapshot }, hours, units, piece, std);
      const was = { deliverableId: l.deliverableId ?? null, cost: l.cost, minutes: Math.round((l.hours ?? 0) * 60) };
      const now = { deliverableId: t ? t.deliverableId : was.deliverableId, cost, minutes: Math.round((hours ?? 0) * 60) };
      Object.assign(l, { startTime: start, endTime: end, hours, unitsCompleted: units, pieceRate: piece, cost, date: toZoned(start, std.tz).date, note: dto.note ?? l.note });
      if (t) {
        // a log moved to another deliverable takes that deliverable's current stage
        if (!eq(was.deliverableId, t.deliverableId)) l.stage = t.stage;
        l.deliverableId = t.deliverableId;
        l.projectId = t.projectId;
      }
      await l.save({ session: session ?? undefined });
      if (eq(was.deliverableId, now.deliverableId)) {
        const dCost = r2(now.cost - was.cost), dMin = now.minutes - was.minutes;
        if (now.deliverableId && (dCost || dMin)) await this.projects.bookCost(eid, { deliverableId: now.deliverableId }, { labor: dCost, minutes: dMin }, session);
      } else {
        if (was.deliverableId) await this.projects.bookCost(eid, { deliverableId: was.deliverableId }, { labor: -was.cost, minutes: -was.minutes }, session);
        if (now.deliverableId) await this.projects.bookCost(eid, { deliverableId: now.deliverableId }, { labor: now.cost, minutes: now.minutes }, session);
      }
      this.audit.record(actor, 'labour.log_updated', 'labour_log', l._id, { cost, ...(t ? { deliverableId: t.deliverableId, projectId: t.projectId } : {}) });
      return l;
    });
  }

  async removeLog(eid: string, actor: AuthUser, id: string) {
    return this.tx.run(async (session) => {
      const l = await this.logs.findOne({ _id: oid(id), enterpriseId: oid(eid) }).session(session ?? null);
      if (!l) throw new NotFoundException();
      if (l.deliverableId) await this.projects.bookCost(eid, { deliverableId: l.deliverableId }, { labor: -l.cost, minutes: -Math.round((l.hours ?? 0) * 60) }, session);
      await l.deleteOne({ session: session ?? undefined });
      this.audit.record(actor, 'labour.log_deleted', 'labour_log', id, { cost: l.cost });
      return { ok: true };
    });
  }

  async listLogs(eid: string, q: { workerId?: string; deliverableId?: string; projectId?: string; from?: string; to?: string; page?: number; limit?: number; unassigned?: boolean }) {
    const filter: any = { enterpriseId: oid(eid) };
    // logs still waiting for their deliverable (those with a project only included)
    if (q.unassigned) filter.deliverableId = null;
    if (q.workerId) filter.workerId = oid(q.workerId);
    if (q.deliverableId) filter.deliverableId = oid(q.deliverableId);
    if (q.projectId) filter.projectId = oid(q.projectId);
    if (q.from || q.to) filter.date = { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lte: q.to } : {}) };
    const page = q.page ?? 1;
    const limit = Math.min(q.limit ?? 50, 200);
    const [rows, total] = await Promise.all([this.logs.find(filter).sort({ startTime: -1 }).skip((page - 1) * limit).limit(limit).lean(), this.logs.countDocuments(filter)]);
    const dl = await this.names(rows.map((r) => r.deliverableId).filter(Boolean));
    // logs with a project but no deliverable yet
    const pn = new Map((await this.projectModel.find({ _id: { $in: rows.filter((r) => !r.deliverableId && r.projectId).map((r) => r.projectId) } }).select('name').lean()).map((p: any) => [String(p._id), p.name as string]));
    return {
      items: rows.map((r: any) => {
        const n = r.deliverableId ? dl.get(String(r.deliverableId)) : undefined;
        return { ...r, id: String(r._id), _id: undefined, deliverableId: r.deliverableId ? String(r.deliverableId) : null, deliverableName: n?.name, projectId: r.projectId ? String(r.projectId) : n?.projectId ?? null, projectName: n?.projectName ?? (r.projectId ? pn.get(String(r.projectId)) ?? null : null) };
      }),
      total, page, limit,
    };
  }

  /** Deliverable and project names for log rows. */
  private async names(ids: any[]) {
    const dels = await this.deliverables.find({ _id: { $in: ids } }).select('name projectId').lean();
    const pm = new Map((await this.projectModel.find({ _id: { $in: dels.map((d: any) => d.projectId).filter(Boolean) } }).select('name').lean()).map((p: any) => [String(p._id), p.name as string]));
    return new Map(dels.map((d: any) => [String(d._id), { name: d.name as string, projectId: d.projectId ? String(d.projectId) : null, projectName: pm.get(String(d.projectId)) ?? null }]));
  }

  async profile(eid: string, id: string) {
    const w = await this.workers.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!w) throw new NotFoundException('Worker not found');
    const byDeliverable = await this.logs.aggregate([
      { $match: { enterpriseId: oid(eid), workerId: w._id } },
      { $group: { _id: '$deliverableId', hours: { $sum: { $ifNull: ['$hours', 0] } }, units: { $sum: { $ifNull: ['$unitsCompleted', 0] } }, cost: { $sum: '$cost' }, logs: { $sum: 1 }, last: { $max: '$startTime' } } },
      { $sort: { last: -1 } },
    ]);
    const dl = await this.names(byDeliverable.map((b) => b._id));
    const totals = byDeliverable.reduce((a, b) => ({ hours: a.hours + b.hours, units: a.units + b.units, cost: a.cost + b.cost }), { hours: 0, units: 0, cost: 0 });
    return { worker: w, totals: { hours: r4(totals.hours), units: totals.units, cost: r2(totals.cost) }, deliverables: byDeliverable.map((b) => ({ deliverableId: b._id ? String(b._id) : null, name: dl.get(String(b._id))?.name, projectId: dl.get(String(b._id))?.projectId ?? null, projectName: dl.get(String(b._id))?.projectName ?? null, hours: r4(b.hours), units: b.units, cost: r2(b.cost), logs: b.logs, last: b.last })) };
  }

  /** labour cost / hours by production stage (deliverable status when logged) */
  async costByStage(eid: string, deliverableId: string) {
    const rows = await this.logs.aggregate([
      { $match: { enterpriseId: oid(eid), deliverableId: oid(deliverableId) } },
      { $group: { _id: '$stage', hours: { $sum: { $ifNull: ['$hours', 0] } }, units: { $sum: { $ifNull: ['$unitsCompleted', 0] } }, cost: { $sum: '$cost' }, logs: { $sum: 1 } } },
      { $sort: { cost: -1 } },
    ]);
    return rows.map((r) => ({ stage: r._id ?? 'unknown', hours: r4(r.hours), units: r.units, cost: r2(r.cost), logs: r.logs }));
  }
}

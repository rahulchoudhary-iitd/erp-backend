import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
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
import { ProductionOrder } from '../products/products.schemas';
import { openProductionOrder } from '../products/production-target';
import ExcelJS from 'exceljs';
import { LogError, LogInput, LOG_HEADERS, excelFile, overlaps, readLogWorkbook, rejectLogs, timeErrors, workbookSheet } from './labour-excel';

/** Where a log's cost goes: its deliverable, or its production order. */
const costTarget = (l: { deliverableId?: Types.ObjectId | null; productionOrderId?: Types.ObjectId | null }) => (l.productionOrderId ? { productionOrderId: l.productionOrderId } : l.deliverableId ? { deliverableId: l.deliverableId } : null);
const sameTarget = (a: ReturnType<typeof costTarget>, b: ReturnType<typeof costTarget>) => (!a && !b) || (!!a && !!b && eq((a as any).productionOrderId ?? (a as any).deliverableId, (b as any).productionOrderId ?? (b as any).deliverableId));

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
    @InjectModel(ProductionOrder.name) private readonly productionOrders: Model<ProductionOrder>,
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
  private async target(eid: string, deliverableId?: string | null, projectId?: string | null, productionOrderId?: string | null) {
    if (productionOrderId) {
      if (deliverableId || projectId) throw new BadRequestException('Work is on a production order or a project, not both');
      const o = await openProductionOrder(this.productionOrders, eid, productionOrderId);
      return { deliverableId: null, projectId: null, productionOrderId: o._id as Types.ObjectId, stage: o.status as string | undefined };
    }
    const t = await this.projects.resolveTarget(eid, deliverableId, projectId);
    const d = t.deliverable as any;
    if (d && d.kind !== 'furniture') throw new BadRequestException('Labour is logged against factory deliverables');
    if (d && projectId && !eq(d.projectId, projectId)) throw new BadRequestException('The deliverable belongs to another project');
    return { deliverableId: (t.deliverableId as Types.ObjectId | null) ?? null, projectId: (t.projectId as Types.ObjectId | null) ?? null, productionOrderId: null as Types.ObjectId | null, stage: d?.status as string | undefined };
  }

  private async lockWorkers(eid: string, ids: string[], session: ClientSession) {
    // A stable order avoids deadlocks between batches. Every creator/editor takes the same worker lock.
    for (const id of [...new Set(ids)].sort()) await this.workers.updateOne({ enterpriseId: oid(eid), _id: oid(id) }, { $inc: { logRevision: 1 } }, { session });
  }

  private async overlapErrors(eid: string, entries: Array<{ workerId: Types.ObjectId; startTime: Date; endTime?: Date | null; row?: number; workerCode?: string }>, session: ClientSession, exclude?: string) {
    const errors: LogError[] = [];
    if (!entries.length) return errors;
    const first = new Date(Math.min(...entries.map((e) => +e.startTime)));
    const last = new Date(Math.max(...entries.map((e) => +(e.endTime ?? e.startTime))));
    const existing = await this.logs.find({ enterpriseId: oid(eid), workerId: { $in: entries.map((e) => e.workerId) }, ...(exclude ? { _id: { $ne: oid(exclude) } } : {}), startTime: { $lte: last }, $or: [{ endTime: { $gt: first } }, { endTime: null, startTime: { $gte: first } }] }).session(session).lean();
    entries.forEach((entry, i) => {
      for (const log of existing) if (eq(log.workerId, entry.workerId) && overlaps(entry, log)) errors.push({ row: entry.row, workerCode: entry.workerCode, field: 'time', code: 'OVERLAPPING_LOG', conflictingLogId: String(log._id), message: 'This worker already has a log overlapping this time. Choose a non-overlapping time.' });
      for (let j = 0; j < i; j++) if (eq(entries[j].workerId, entry.workerId) && overlaps(entry, entries[j])) {
        errors.push({ row: entry.row, workerCode: entry.workerCode, field: 'time', code: 'OVERLAPPING_FILE_ROWS', conflictingRow: entries[j].row, message: `This worker has overlapping times in rows ${entries[j].row} and ${entry.row}.` });
      }
    });
    return errors;
  }

  async log(eid: string, actor: AuthUser, dto: LogInput) {
    const result = await this.saveLogs(eid, actor, [dto]);
    return result.logs![0];
  }

  private async saveLogs(eid: string, actor: AuthUser, inputs: LogInput[], initialErrors: LogError[] = [], preview = false) {
    const std = await this.settings(eid);
    return this.tx.required(async (session) => {
      const errors = [...initialErrors];
      const workers = await this.workers.find({ enterpriseId: oid(eid), $or: [{ _id: { $in: inputs.filter((i) => i.workerId).map((i) => oid(i.workerId!)) } }, { code: { $in: inputs.map((i) => i.workerCode).filter(Boolean) } }] }).session(session);
      await this.lockWorkers(eid, workers.map((w) => String(w._id)), session);
      const prepared: any[] = [];
      for (const input of inputs) {
        const worker = workers.find((w) => input.workerId ? eq(w._id, input.workerId) : w.code === input.workerCode);
        const meta = { row: input.row, workerCode: worker?.code ?? input.workerCode };
        const error = (field: string, code: string, message: string) => errors.push({ ...meta, field, code, message });
        if (!worker) error('workerCode', 'UNKNOWN_WORKER', 'Worker code does not exist in this company. Use a code from the Workers sheet.');
        else {
          if (worker.status !== 'active') error('workerCode', 'INACTIVE_WORKER', `${worker.name} is disabled. Enable the worker before logging work.`);
          if (input.workerName && input.workerName.trim().toLowerCase() !== worker.name.trim().toLowerCase()) error('workerName', 'WORKER_NAME_MISMATCH', `Worker code ${worker.code} belongs to ${worker.name}.`);
        }
        const piece = input.unitsCompleted != null && input.pieceRate != null;
        if ((input.unitsCompleted != null) !== (input.pieceRate != null)) error('pieceRate', 'PIECE_RATE_REQUIRED', 'Units completed and piece rate must be provided together.');
        const start = new Date(input.startTime), end = input.endTime ? new Date(input.endTime) : null;
        const invalidTime = timeErrors(start, end, std.tz, piece);
        errors.push(...invalidTime.map((e) => ({ ...e, ...meta })));
        let target: Awaited<ReturnType<LabourService['target']>> | undefined;
        try { target = await this.target(eid, input.deliverableId, input.projectId, input.productionOrderId); }
        catch (e) {
          if (!(e instanceof BadRequestException || e instanceof NotFoundException)) throw e;
          error('assignment', 'INVALID_ASSIGNMENT', e.message);
        }
        if (!worker || invalidTime.length || !target) continue;
        const hours = end ? r4((+end - +start) / 3600_000) : null;
        const cost = this.costOf(worker, hours, input.unitsCompleted, input.pieceRate, std);
        prepared.push({ ...meta, enterpriseId: oid(eid), workerId: worker._id, workerName: worker.name, ...target, date: toZoned(start, std.tz).date, startTime: start, endTime: end, hours, unitsCompleted: input.unitsCompleted ?? null, pieceRate: input.pieceRate ?? null, rateSnapshot: worker.rate, salaryTypeSnapshot: worker.salaryType, cost, note: input.note, loggedBy: oid(actor.sub) });
      }
      errors.push(...await this.overlapErrors(eid, prepared, session));
      if (errors.length) rejectLogs(errors);
      if (preview) return { imported: 0, valid: true, rows: prepared.map((p) => ({ row: p.row, workerCode: p.workerCode, workerName: p.workerName, date: p.date, hours: p.hours, unitsCompleted: p.unitsCompleted, cost: p.cost, projectId: p.projectId, deliverableId: p.deliverableId, productionOrderId: p.productionOrderId })) };
      const logs = [];
      for (const entry of prepared) {
        const { row, workerCode, ...data } = entry;
        const [log] = await this.logs.create([data], { session });
        const to = costTarget(entry);
        if (to) await this.projects.bookCost(eid, to, { labor: entry.cost, minutes: entry.hours ? Math.round(entry.hours * 60) : 0 }, session);
        logs.push(log);
      }
      return { imported: logs.length, logs };
    });
  }

  async importExcel(eid: string, actor: AuthUser, buffer: Buffer, preview: boolean, assignment: { projectId?: string; deliverableId?: string; confirmUnassigned?: boolean } = {}) {
    const { tz } = await this.settings(eid);
    const { rows, errors } = await readLogWorkbook(buffer, tz);
    // One selection applies to the whole file; never take assignments from workbook cells.
    try { await this.target(eid, assignment.deliverableId, assignment.projectId); }
    catch (e) {
      if (!(e instanceof BadRequestException || e instanceof NotFoundException)) throw e;
      rejectLogs([...errors, { field: 'assignment', code: 'INVALID_ASSIGNMENT', message: e.message }]);
    }
    if (!preview && !assignment.deliverableId && !assignment.confirmUnassigned) {
      errors.push({ field: 'assignment', code: 'UNASSIGNED_CONFIRMATION_REQUIRED', message: 'Confirm importing without a deliverable. Work logs can be assigned later; their costs will not be booked to a deliverable yet.' });
    }
    const inputs = rows.map((row) => ({ ...row, projectId: assignment.projectId || undefined, deliverableId: assignment.deliverableId || undefined }));
    const result = await this.saveLogs(eid, actor, inputs, errors, preview);
    return preview ? result : { imported: result.imported };
  }

  async excelTemplate(eid: string) {
    const [workers, std] = await Promise.all([
      this.workers.find({ enterpriseId: oid(eid), status: 'active' }).sort({ code: 1 }).lean(),
      this.settings(eid),
    ]);
    const wb = new ExcelJS.Workbook();
    const work = workbookSheet(wb, 'Work Logs', LOG_HEADERS, []);
    for (const i of [1, 2, 3, 4]) work.getColumn(i).numFmt = '@';
    workbookSheet(wb, 'Examples', LOG_HEADERS, [
      ['W-0001', '2026-12-16', '09:00', '13:00'],
      ['W-0001', '2026-12-16', '14:00', '16:00'],
    ]);
    workbookSheet(wb, 'Workers', ['Worker Code', 'Worker Name', 'Designation'], workers.map((w) => [w.code, w.name, w.designation ?? '']));
    const instructions = workbookSheet(wb, 'Instructions', ['Instructions'], [
      ['Only Work Logs is imported. Examples are illustrative; use your actual worker codes from Workers.'],
      ['Fill only Worker Code, Work Date, Start Time and End Time. All four fields are required.'],
      [`All dates/times use the company timezone: ${std.tz}. Use YYYY-MM-DD and 24-hour HH:mm.`],
      ['Work Date applies to both times. End time must be later than start time; overnight sessions are not allowed.'],
      ['Times cannot overlap for the same worker, either in this file or existing logs. Adjacent sessions are allowed.'],
      ['Choose project and deliverable on the upload screen to apply them to every row. No assignment references belong in this file.'],
      ['You may leave project and deliverable blank. Confirm the warning before importing; assign the saved work logs later.'],
      ['Amounts are calculated from the worker rate and worked hours.'],
      ['Enter plain values, not formulas. Maximum 500 rows and 2 MB per upload.'],
      ['Preview first. If any row has an error, the entire file is rejected and no logs or costs are saved.'],
    ]);
    instructions.getColumn(1).width = 120;
    return excelFile(wb, 'worker-log-template.xlsx');
  }

  async monthlySummary(eid: string, month: string) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month ?? '') || Number(month.slice(0, 4)) < 1900) throw new BadRequestException('month must use YYYY-MM format, for example 2026-12');
    const rows = await this.logs.aggregate([
      { $match: { enterpriseId: oid(eid), date: { $gte: `${month}-01`, $lte: `${month}-31` } } },
      { $group: { _id: '$workerId', workerName: { $last: '$workerName' }, hours: { $sum: { $ifNull: ['$hours', 0] } }, amount: { $sum: '$cost' }, logs: { $sum: 1 }, units: { $sum: { $ifNull: ['$unitsCompleted', 0] } } } },
    ]);
    const workers = await this.workers.find({ enterpriseId: oid(eid), _id: { $in: rows.map((r) => r._id) } }).lean();
    const items = rows.map((r) => {
      const w = workers.find((w) => eq(w._id, r._id));
      return { workerId: String(r._id), workerCode: w?.code ?? '', workerName: w?.name ?? r.workerName ?? 'Deleted worker', hours: r4(r.hours), amount: r2(r.amount), logs: r.logs, units: r.units };
    }).sort((a, b) => a.workerCode.localeCompare(b.workerCode) || a.workerName.localeCompare(b.workerName));
    return { month, items, totals: { workers: items.length, hours: r4(items.reduce((n, r) => n + r.hours, 0)), amount: r2(items.reduce((n, r) => n + r.amount, 0)) } };
  }

  async monthlyExcel(eid: string, month: string) {
    const summary = await this.monthlySummary(eid, month);
    const wb = new ExcelJS.Workbook();
    const ws = workbookSheet(wb, 'Monthly worker pay', ['Worker Code', 'Worker Name', 'Logs', 'Worked Hours', 'Units Completed', 'Amount to be Paid'], summary.items.map((r) => [r.workerCode, r.workerName, r.logs, r.hours, r.units, r.amount]));
    ws.addRow(['', 'Total', summary.items.reduce((n, r) => n + r.logs, 0), summary.totals.hours, summary.items.reduce((n, r) => n + r.units, 0), summary.totals.amount]).font = { bold: true };
    ws.getColumn(4).numFmt = '0.0000';
    ws.getColumn(6).numFmt = '0.00';
    workbookSheet(wb, 'Notes', ['Notes'], [[`Month: ${month}`], ['Includes every worker with at least one log in this month, including inactive workers.'], ['Amount is the sum of saved log costs, including piece-rate work; later rate changes do not recalculate past logs.'], ['Hourly, daily and monthly rates use the existing logged-hours calculation. Advances, deductions and previous payments are not subtracted.']]);
    return excelFile(wb, `worker-pay-${month}.xlsx`);
  }

  /** Changes a log's times, units or note, and gives it (or changes, or clears) its project and deliverable; the cost follows. */
  async updateLog(eid: string, actor: AuthUser, id: string, dto: { projectId?: string | null; deliverableId?: string | null; productionOrderId?: string | null; startTime?: string; endTime?: string; unitsCompleted?: number; pieceRate?: number; note?: string }) {
    const std = await this.settings(eid);
    const retarget = dto.deliverableId !== undefined || dto.projectId !== undefined || dto.productionOrderId !== undefined;
    const t = retarget ? await this.target(eid, dto.deliverableId, dto.projectId, dto.productionOrderId) : null;
    return this.tx.required(async (session) => {
      const l = await this.logs.findOne({ _id: oid(id), enterpriseId: oid(eid) }).session(session ?? null);
      if (!l) throw new NotFoundException('Log not found');
      await this.lockWorkers(eid, [String(l.workerId)], session);
      // cost already in a completed production order's stock value stays where it is
      if (l.productionOrderId) await openProductionOrder(this.productionOrders, eid, String(l.productionOrderId));
      const start = dto.startTime ? new Date(dto.startTime) : l.startTime;
      const end = dto.endTime ? new Date(dto.endTime) : l.endTime ?? null;
      const units = dto.unitsCompleted ?? l.unitsCompleted ?? null;
      const piece = dto.pieceRate ?? l.pieceRate ?? null;
      if ((units != null) !== (piece != null)) throw new BadRequestException('Units completed and piece rate go together');
      const errors = timeErrors(start, end, std.tz, units != null && piece != null);
      if (!errors.length) errors.push(...await this.overlapErrors(eid, [{ workerId: l.workerId, startTime: start, endTime: end }], session, id));
      if (errors.length) rejectLogs(errors);
      const hours = end ? r4((end.getTime() - start.getTime()) / 3600_000) : null;
      const cost = this.costOf({ salaryType: l.salaryTypeSnapshot, rate: l.rateSnapshot }, hours, units, piece, std);
      const was = { target: costTarget(l), deliverableId: l.deliverableId ?? null, cost: l.cost, minutes: Math.round((l.hours ?? 0) * 60) };
      const now = { target: t ? costTarget(t) : was.target, cost, minutes: Math.round((hours ?? 0) * 60) };
      Object.assign(l, { startTime: start, endTime: end, hours, unitsCompleted: units, pieceRate: piece, cost, date: toZoned(start, std.tz).date, note: dto.note ?? l.note });
      if (t) {
        // a log moved to another deliverable takes that deliverable's current stage
        if (!sameTarget(was.target, now.target)) l.stage = t.stage;
        l.deliverableId = t.deliverableId;
        l.projectId = t.projectId;
        l.productionOrderId = t.productionOrderId;
      }
      await l.save({ session: session ?? undefined });
      if (sameTarget(was.target, now.target)) {
        const dCost = r2(now.cost - was.cost), dMin = now.minutes - was.minutes;
        if (now.target && (dCost || dMin)) await this.projects.bookCost(eid, now.target, { labor: dCost, minutes: dMin }, session);
      } else {
        if (was.target) await this.projects.bookCost(eid, was.target, { labor: -was.cost, minutes: -was.minutes }, session);
        if (now.target) await this.projects.bookCost(eid, now.target, { labor: now.cost, minutes: now.minutes }, session);
      }
      this.audit.record(actor, 'labour.log_updated', 'labour_log', l._id, { cost, ...(t ? { deliverableId: t.deliverableId, projectId: t.projectId, productionOrderId: t.productionOrderId } : {}) });
      return l;
    });
  }

  async removeLog(eid: string, actor: AuthUser, id: string) {
    return this.tx.required(async (session) => {
      const l = await this.logs.findOne({ _id: oid(id), enterpriseId: oid(eid) }).session(session ?? null);
      if (!l) throw new NotFoundException();
      await this.lockWorkers(eid, [String(l.workerId)], session);
      if (l.productionOrderId) await openProductionOrder(this.productionOrders, eid, String(l.productionOrderId));
      const from = costTarget(l);
      if (from) await this.projects.bookCost(eid, from, { labor: -l.cost, minutes: -Math.round((l.hours ?? 0) * 60) }, session);
      await l.deleteOne({ session: session ?? undefined });
      this.audit.record(actor, 'labour.log_deleted', 'labour_log', id, { cost: l.cost });
      return { ok: true };
    });
  }

  async listLogs(eid: string, q: { workerId?: string; deliverableId?: string; projectId?: string; productionOrderId?: string; from?: string; to?: string; page?: number; limit?: number; unassigned?: boolean }) {
    const filter: any = { enterpriseId: oid(eid) };
    // logs still waiting for their deliverable (those with a project only included); production order work is assigned
    if (q.unassigned) Object.assign(filter, { deliverableId: null, productionOrderId: null });
    if (q.productionOrderId) filter.productionOrderId = oid(q.productionOrderId);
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
    const orders = new Map((await this.productionOrders.find({ _id: { $in: rows.map((r) => r.productionOrderId).filter(Boolean) } }).select('label').lean()).map((o) => [String(o._id), o.label]));
    return {
      items: rows.map((r: any) => {
        const n = r.deliverableId ? dl.get(String(r.deliverableId)) : undefined;
        return { ...r, id: String(r._id), _id: undefined, deliverableId: r.deliverableId ? String(r.deliverableId) : null, deliverableName: n?.name, productionOrderId: r.productionOrderId ? String(r.productionOrderId) : null, productionLabel: r.productionOrderId ? orders.get(String(r.productionOrderId)) ?? null : null, projectId: r.projectId ? String(r.projectId) : n?.projectId ?? null, projectName: n?.projectName ?? (r.projectId ? pn.get(String(r.projectId)) ?? null : null) };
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
      { $group: { _id: { $ifNull: ['$productionOrderId', '$deliverableId'] }, production: { $max: { $cond: [{ $ifNull: ['$productionOrderId', false] }, true, false] } }, hours: { $sum: { $ifNull: ['$hours', 0] } }, units: { $sum: { $ifNull: ['$unitsCompleted', 0] } }, cost: { $sum: '$cost' }, logs: { $sum: 1 }, last: { $max: '$startTime' } } },
      { $sort: { last: -1 } },
    ]);
    const dl = await this.names(byDeliverable.filter((b) => !b.production).map((b) => b._id));
    // production orders (products) are listed the same way, by their label
    for (const o of await this.productionOrders.find({ _id: { $in: byDeliverable.filter((b) => b.production).map((b) => b._id) } }).select('label').lean()) dl.set(String(o._id), { name: o.label, projectId: null, projectName: null });
    const totals = byDeliverable.reduce((a, b) => ({ hours: a.hours + b.hours, units: a.units + b.units, cost: a.cost + b.cost }), { hours: 0, units: 0, cost: 0 });
    return { worker: w, totals: { hours: r4(totals.hours), units: totals.units, cost: r2(totals.cost) }, deliverables: byDeliverable.map((b) => ({ deliverableId: b._id && !b.production ? String(b._id) : null, productionOrderId: b.production ? String(b._id) : null, name: dl.get(String(b._id))?.name, projectId: dl.get(String(b._id))?.projectId ?? null, projectName: dl.get(String(b._id))?.projectName ?? null, hours: r4(b.hours), units: b.units, cost: r2(b.cost), logs: b.logs, last: b.last })) };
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

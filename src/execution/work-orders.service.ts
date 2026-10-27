import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { AuditService } from '../audit/audit.service';
import { CounterService } from '../common/counter.service';
import { AuthUser } from '../common/decorators';
import { eq, oid } from '../common/db/objectid';
import { historyEntry } from '../common/history';
import { TxService } from '../common/tx.service';
import { r2, r4 } from '../common/utils/num';
import { NotificationsService } from '../notifications/notifications.service';
import { UsersService } from '../org/users.service';
import { Project } from '../projects/projects.schemas';
import { ExecBoqService } from './boq.service';
import { ExecCatalogService } from './catalog.service';
import { ExecCostService } from './cost.service';
import { P, notSelf, seesWoPrices, strip } from './exec-access';
import { BoqKind, ExecWorkOrder } from './execution.schemas';

export interface WoLineIn {
  boqLineId?: string | null;
  description: string;
  unit: string;
  qty: number;
  rate: number;
}
export interface WoIn {
  projectId: string;
  type?: 'work' | 'labour';
  contractorId: string;
  title: string;
  scope?: string;
  lines: WoLineIn[];
  gstPercent?: number;
  startDate?: string;
  endDate?: string;
  terms?: Record<string, any>;
  attachments?: Array<{ key: string; name: string }>;
}

/**
 * Work orders - contracts for construction work or labour: scope, line prices, GST, dates and terms, approved by someone
 * other than the person who wrote them. Lines may be tied to (and are then limited by) the BOQ's labour / work lines.
 * Executed quantity is recorded as the work happens and booked to the project's real cost; the rest is committed.
 */
@Injectable()
export class ExecWorkOrdersService {
  constructor(
    @InjectModel(ExecWorkOrder.name) readonly wos: Model<ExecWorkOrder>,
    @InjectModel(Project.name) private readonly projects: Model<Project>,
    private readonly catalog: ExecCatalogService,
    private readonly boq: ExecBoqService,
    private readonly cost: ExecCostService,
    private readonly counters: CounterService,
    private readonly tx: TxService,
    private readonly notifications: NotificationsService,
    private readonly users: UsersService,
    private readonly audit: AuditService,
  ) {}

  private lines(input: WoLineIn[]) {
    if (!input.length) throw new BadRequestException('Add at least one line');
    return input.map((l) => {
      if (!l.description?.trim() || !l.unit?.trim()) throw new BadRequestException('Every line needs a description and a unit');
      if (!(l.qty > 0) || !(l.rate >= 0)) throw new BadRequestException('Every line needs a quantity and a price');
      return { boqLineId: l.boqLineId ? oid(l.boqLineId) : null, description: l.description.trim(), unit: l.unit.trim(), qty: r4(l.qty), rate: r4(l.rate), amount: r2(l.qty * l.rate), executedQty: 0 };
    });
  }

  private totals(lines: Array<{ amount: number }>, gstPercent: number) {
    const subtotal = r2(lines.reduce((a, l) => a + l.amount, 0));
    const gstAmount = r2((subtotal * (gstPercent || 0)) / 100);
    return { subtotal, gstAmount, totalAmount: r2(subtotal + gstAmount) };
  }

  async create(eid: string, actor: AuthUser, dto: WoIn) {
    const p = await this.projects.findOne({ _id: oid(dto.projectId), enterpriseId: oid(eid) }).select('name').lean();
    if (!p) throw new NotFoundException('Project not found');
    const c = await this.catalog.vendors.findOne({ _id: oid(dto.contractorId), enterpriseId: oid(eid), active: true }).lean();
    if (!c) throw new BadRequestException('Unknown contractor');
    const lines = this.lines(dto.lines);
    await this.boq.assertWorkOrderFits(eid, p._id, lines);
    const number = await this.counters.next(oid(eid), 'EXEC_WO');
    const wo = await this.wos.create({
      enterpriseId: oid(eid), number, projectId: p._id, projectName: p.name, type: dto.type ?? 'work', contractorId: c._id, contractorName: c.name, title: dto.title, scope: dto.scope, lines,
      gstPercent: dto.gstPercent ?? 0, ...this.totals(lines, dto.gstPercent ?? 0), startDate: dto.startDate, endDate: dto.endDate, terms: dto.terms ?? {}, attachments: dto.attachments ?? [],
      status: 'pending_approval', createdBy: oid(actor.sub), history: [historyEntry(actor, 'created', `Work order for ${p.name} with ${c.name}: ${dto.title}`)],
    });
    await this.notifications.notifyPermission(eid, P.woApprove, { type: 'execution.wo_pending', title: `Work order #${number} for ${p.name} needs approval`, body: `${c.name} · ${dto.title}`, link: `/execution/work-orders/${wo._id}` }, actor.sub);
    this.audit.record(actor, 'execution.wo_created', 'exec_wo', wo._id, { number });
    return wo;
  }

  private async load(eid: string, id: string) {
    const wo = await this.wos.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!wo) throw new NotFoundException('Work order not found');
    return wo;
  }

  /** Edit while waiting for approval (or after being sent back, which puts it back to pending). */
  async update(eid: string, actor: AuthUser, id: string, dto: Partial<WoIn>) {
    const wo = await this.load(eid, id);
    if (!['pending_approval', 'rejected'].includes(wo.status)) throw new BadRequestException('An approved work order cannot be edited - cancel it and write a new one');
    if (!eq(wo.createdBy, actor.sub)) throw new ForbiddenException('Only the person who wrote it can edit this work order');
    if (dto.lines) {
      const lines = this.lines(dto.lines);
      await this.boq.assertWorkOrderFits(eid, wo.projectId, lines, wo._id);
      wo.lines = lines as any;
    }
    for (const k of ['title', 'scope', 'startDate', 'endDate', 'terms', 'type', 'gstPercent'] as const) if (dto[k] !== undefined) (wo as any)[k] = dto[k];
    Object.assign(wo, this.totals(wo.lines, wo.gstPercent));
    wo.status = 'pending_approval';
    wo.history.push(historyEntry(actor, 'edited', 'Work order edited'));
    await wo.save();
    return wo;
  }

  async decide(eid: string, actor: AuthUser, id: string, approve: boolean, reason?: string) {
    const wo = await this.load(eid, id);
    if (wo.status !== 'pending_approval') throw new BadRequestException('This work order is not waiting for approval');
    notSelf(actor, wo.createdBy, 'work order');
    if (approve) await this.boq.assertWorkOrderFits(eid, wo.projectId, wo.lines, wo._id);
    wo.status = approve ? 'approved' : 'rejected';
    if (approve) Object.assign(wo, { approvedBy: oid(actor.sub), approvedAt: new Date() });
    else wo.rejectionReason = reason;
    wo.history.push(historyEntry(actor, wo.status, approve ? `Approved - total ${wo.totalAmount}` : 'Sent back', reason));
    await wo.save();
    await this.notifications.notify(eid, [wo.createdBy], { type: `execution.wo_${wo.status}`, title: `Work order #${wo.number} ${approve ? 'approved' : 'sent back'}`, body: reason, link: `/execution/work-orders/${wo._id}` });
    this.audit.record(actor, `execution.wo_${wo.status}`, 'exec_wo', wo._id, { number: wo.number });
    return wo;
  }

  /** Record work done on lines: booked to the project's real cost at the line's rate (before GST). */
  async progress(eid: string, actor: AuthUser, id: string, dto: { lines: Array<{ lineId: string; qty: number }>; note?: string }) {
    return this.tx.run(async (session) => {
      const wo = await this.wos.findOne({ _id: oid(id), enterpriseId: oid(eid) }).session(session ?? null);
      if (!wo) throw new NotFoundException('Work order not found');
      if (wo.status !== 'approved') throw new BadRequestException('Work can only be recorded on an approved work order');
      const b = wo.lines.some((l) => l.boqLineId) ? await this.boq.approved(eid, wo.projectId, session) : null;
      const parts: string[] = [];
      for (const r of dto.lines.filter((x) => x.qty > 0)) {
        const l = wo.lines.find((x) => String(x._id) === r.lineId);
        if (!l) throw new NotFoundException('Line not found');
        const left = r4(l.qty - l.executedQty);
        if (r.qty > left + 1e-9) throw new BadRequestException(`Only ${left} ${l.unit} of "${l.description}" is left on this work order`);
        l.executedQty = r4(l.executedQty + r.qty);
        const category: BoqKind = (b?.lines.find((x) => l.boqLineId && eq(x._id, l.boqLineId))?.kind as BoqKind) ?? (wo.type === 'labour' ? 'labour' : 'work');
        await this.cost.book(eid, { projectId: wo.projectId, category, source: 'work_order', description: `${wo.title}: ${l.description}`, qty: r.qty, unitCost: l.rate, amount: r2(r.qty * l.rate), refType: 'exec_wo', refId: wo._id, refNumber: wo.number, counterparty: wo.contractorName, note: dto.note }, actor, session);
        parts.push(`${r.qty} ${l.unit} ${l.description}`);
      }
      if (!parts.length) throw new BadRequestException('Enter the work done');
      if (wo.lines.every((l) => l.executedQty >= l.qty - 1e-9)) wo.status = 'completed';
      wo.history.push(historyEntry(actor, 'progress', `Work done: ${parts.join(', ')}${wo.status === 'completed' ? ' - work order complete' : ''}`, dto.note));
      await wo.save({ session: session ?? undefined });
      this.audit.record(actor, 'execution.wo_progress', 'exec_wo', wo._id, { number: wo.number });
      return wo;
    });
  }

  /** Close an approved work order: whatever was not executed stops being committed. */
  async complete(eid: string, actor: AuthUser, id: string, note?: string) {
    const wo = await this.load(eid, id);
    if (wo.status !== 'approved') throw new BadRequestException('Only an approved work order can be closed');
    wo.status = 'completed';
    wo.history.push(historyEntry(actor, 'completed', 'Closed - nothing more is due on it', note));
    await wo.save();
    return wo;
  }

  async cancel(eid: string, actor: AuthUser, id: string, reason?: string) {
    const wo = await this.load(eid, id);
    if (!['pending_approval', 'rejected', 'approved'].includes(wo.status) || wo.lines.some((l) => l.executedQty > 0)) throw new BadRequestException('A work order with recorded work cannot be cancelled - close it instead');
    if (!eq(wo.createdBy, actor.sub) && !actor.permissions.has(P.woApprove)) throw new ForbiddenException('Only the person who wrote it or an approver can cancel this work order');
    wo.status = 'cancelled';
    wo.history.push(historyEntry(actor, 'cancelled', 'Cancelled', reason));
    await wo.save();
    return wo;
  }

  async attach(eid: string, actor: AuthUser, id: string, file: { key: string; name: string }) {
    const wo = await this.load(eid, id);
    wo.attachments.push(file as any);
    wo.history.push(historyEntry(actor, 'attached', `Attached ${file.name}`));
    await wo.save();
    return wo;
  }

  private view(wo: any, actor: AuthUser, people: Map<string, any>) {
    const nm = (x: any) => (x ? people.get(String(x))?.name ?? null : null);
    const lines = wo.lines.map((l: any) => ({ ...l, id: String(l._id), _id: undefined, remainingQty: r4(l.qty - l.executedQty), executedAmount: r2(l.executedQty * l.rate) }));
    const out = { ...wo, id: String(wo._id), _id: undefined, lines, executedAmount: r2(lines.reduce((a: number, l: any) => a + l.executedAmount, 0)), createdByName: nm(wo.createdBy), approvedByName: nm(wo.approvedBy), pricesVisible: seesWoPrices(actor) };
    return seesWoPrices(actor) ? out : strip(out, ['subtotal', 'gstAmount', 'totalAmount', 'executedAmount'], { lines: ['rate', 'amount', 'executedAmount'] });
  }

  async list(eid: string, actor: AuthUser, q: { projectId?: string; status?: string; page?: number; limit?: number }) {
    const filter: any = { enterpriseId: oid(eid) };
    if (q.projectId) filter.projectId = oid(q.projectId);
    if (q.status === 'open') filter.status = { $in: ['pending_approval', 'approved'] };
    else if (q.status) filter.status = q.status;
    const page = q.page ?? 1, limit = Math.min(q.limit ?? 30, 100);
    const [rows, total] = await Promise.all([this.wos.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(), this.wos.countDocuments(filter)]);
    const people = await this.users.refs(rows.flatMap((r) => [r.createdBy, r.approvedBy]));
    return { items: rows.map((r) => this.view(r, actor, people)), total, page, limit };
  }

  async detail(eid: string, actor: AuthUser, id: string) {
    const wo = await this.wos.findOne({ _id: oid(id), enterpriseId: oid(eid) }).lean();
    if (!wo) throw new NotFoundException('Work order not found');
    const people = await this.users.refs([wo.createdBy, wo.approvedBy]);
    return this.view(wo, actor, people);
  }
}

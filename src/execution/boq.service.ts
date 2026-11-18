import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import { AuditService } from '../audit/audit.service';
import { CounterService } from '../common/counter.service';
import { AuthUser } from '../common/decorators';
import { eq, oid } from '../common/db/objectid';
import { historyEntry } from '../common/history';
import { r2, r4 } from '../common/utils/num';
import { NotificationsService } from '../notifications/notifications.service';
import { UsersService } from '../org/users.service';
import { Project } from '../projects/projects.schemas';
import { P, notSelf, seesBoqPrices, strip } from './exec-access';
import { BoqKind, ExecBoq, ExecBoqChange, ExecBoqTemplate, ExecFulfilment, ExecItem, ExecRequest, ExecSettings, ExecSiteStock, ExecWorkOrder } from './execution.schemas';

export interface BoqLineIn {
  kind: BoqKind;
  itemId?: string | null;
  description?: string;
  unit?: string;
  qty: number;
  rate: number;
}
export interface BoqOpIn extends Partial<BoqLineIn> {
  op: 'add' | 'update' | 'remove';
  lineId?: string;
}

/** How much of an item a site has used against its BOQ: what it holds (delivered - returned) plus what is still pending. */
export interface Usage {
  held: number;
  pending: number;
  used: number;
}

@Injectable()
export class ExecBoqService {
  constructor(
    @InjectModel(ExecBoq.name) readonly boqs: Model<ExecBoq>,
    @InjectModel(ExecBoqChange.name) readonly changes: Model<ExecBoqChange>,
    @InjectModel(ExecBoqTemplate.name) readonly templates: Model<ExecBoqTemplate>,
    @InjectModel(ExecSettings.name) private readonly settingsModel: Model<ExecSettings>,
    @InjectModel(ExecItem.name) private readonly items: Model<ExecItem>,
    @InjectModel(ExecSiteStock.name) private readonly siteStock: Model<ExecSiteStock>,
    @InjectModel(ExecRequest.name) private readonly requests: Model<ExecRequest>,
    @InjectModel(ExecFulfilment.name) private readonly fulfilments: Model<ExecFulfilment>,
    @InjectModel(ExecWorkOrder.name) private readonly workOrders: Model<ExecWorkOrder>,
    @InjectModel(Project.name) private readonly projects: Model<Project>,
    private readonly counters: CounterService,
    private readonly notifications: NotificationsService,
    private readonly users: UsersService,
    private readonly audit: AuditService,
  ) {}

  // ---------------------------------------------------------------- settings

  async settings(eid: string | Types.ObjectId) {
    return (await this.settingsModel.findOne({ enterpriseId: oid(eid) }).lean()) ?? { flagPercent: 90, reminderDays: 2, allowRequestsWithoutBoq: false };
  }
  async saveSettings(eid: string, actor: AuthUser, dto: { flagPercent?: number; reminderDays?: number; allowRequestsWithoutBoq?: boolean }) {
    const s = await this.settingsModel.findOneAndUpdate({ enterpriseId: oid(eid) }, { $set: Object.fromEntries(Object.entries(dto).filter(([, v]) => v !== undefined)) }, { upsert: true, new: true });
    this.audit.record(actor, 'execution.settings_updated', 'exec_settings', s._id, dto);
    return s;
  }

  // ---------------------------------------------------------------- usage

  /**
   * Per item: what the site holds (= delivered - returned - sent away; consumption is not tracked) plus everything still
   * pending - lines waiting for either approval and channels approved but not yet delivered.
   */
  async usage(eid: string | Types.ObjectId, projectId: Types.ObjectId | string, session?: ClientSession): Promise<Map<string, Usage>> {
    const pid = oid(projectId);
    const [stock, reqs, fs] = await Promise.all([
      this.siteStock.find({ enterpriseId: oid(eid), projectId: pid }).session(session ?? null).lean(),
      this.requests.find({ enterpriseId: oid(eid), projectId: pid, 'lines.status': { $in: ['created', 'pm_approved'] } }).session(session ?? null).lean(),
      this.fulfilments.find({ enterpriseId: oid(eid), projectId: pid, status: { $in: ['awaiting_provider', 'created', 'dispatched'] } }).session(session ?? null).lean(),
    ]);
    const out = new Map<string, Usage>();
    const at = (k: string) => out.get(k) ?? (out.set(k, { held: 0, pending: 0, used: 0 }), out.get(k)!);
    for (const s of stock) at(String(s.itemId)).held += s.qty;
    for (const r of reqs) for (const l of r.lines) if (l.status === 'created' || l.status === 'pm_approved') at(String(l.itemId)).pending += l.pmQty ?? l.qty;
    for (const f of fs) at(String(f.itemId)).pending += Math.max(0, f.qty - f.received - (f.closedQty ?? 0));
    for (const u of out.values()) {
      u.held = r4(u.held);
      u.pending = r4(u.pending);
      u.used = r4(u.held + u.pending);
    }
    return out;
  }

  /** The approved BOQ's material line for an item, or null. */
  async lineFor(eid: string | Types.ObjectId, projectId: Types.ObjectId | string, itemId: Types.ObjectId | string, session?: ClientSession) {
    const b = await this.boqs.findOne({ enterpriseId: oid(eid), projectId: oid(projectId), version: { $gt: 0 } }).session(session ?? null).lean();
    return b?.lines.find((l) => l.kind === 'material' && l.itemId && eq(l.itemId, itemId)) ?? null;
  }

  /** The approved BOQ (version >= 1), even while a new draft of the first version is being edited (not possible after approval). */
  async approved(eid: string | Types.ObjectId, projectId: Types.ObjectId | string, session?: ClientSession) {
    return this.boqs.findOne({ enterpriseId: oid(eid), projectId: oid(projectId), version: { $gt: 0 } }).session(session ?? null).lean();
  }

  async flagPercent(eid: string | Types.ObjectId, projectId: Types.ObjectId | string) {
    const b = await this.boqs.findOne({ enterpriseId: oid(eid), projectId: oid(projectId) }).select('flagPercent').lean();
    return b?.flagPercent ?? (await this.settings(eid)).flagPercent;
  }

  /** BOQ position of one item for a site, as shown to requesters and approvers. */
  position(boqQty: number, used: number, extra = 0, flagPercent = 90) {
    const after = used + extra;
    const usagePercent = boqQty > 0 ? r2((after / boqQty) * 100) : 100;
    return { boqQty: r4(boqQty), used: r4(used), remaining: r4(boqQty - used), afterThis: r4(after), usagePercent, flagged: usagePercent >= flagPercent };
  }

  // ---------------------------------------------------------------- reading

  private async project(eid: string, projectId: string) {
    const p = await this.projects.findOne({ _id: oid(projectId), enterpriseId: oid(eid) }).select('name budgets budget').lean();
    if (!p) throw new NotFoundException('Project not found');
    return p;
  }

  /** The BOQ of a project with each material line's usage. Rates and amounts only for people who may see BOQ prices. */
  async get(eid: string, actor: AuthUser, projectId: string) {
    await this.project(eid, projectId);
    const b = await this.boqs.findOne({ enterpriseId: oid(eid), projectId: oid(projectId) });
    if (!b) return null;
    const usage = await this.usage(eid, projectId);
    const woQty = await this.workOrderQty(eid, projectId);
    const flagPercent = b.flagPercent ?? (await this.settings(eid)).flagPercent;
    const people = await this.users.refs([b.preparedBy, b.approvedBy]);
    const prices = seesBoqPrices(actor);
    const json: any = b.toJSON();
    const lines = json.lines.map((l: any) => {
      const u = l.kind === 'material' && l.itemId ? usage.get(String(l.itemId)) : undefined;
      const used = l.kind === 'material' ? u?.used ?? 0 : woQty.get(String(l.id)) ?? 0;
      const row = { ...l, held: u?.held ?? 0, pending: u?.pending ?? 0, used: r4(used), remaining: r4(l.qty - used), usagePercent: l.qty > 0 ? r2((used / l.qty) * 100) : 0, flagged: l.qty > 0 && (used / l.qty) * 100 >= flagPercent };
      return prices ? row : strip(row, ['rate', 'amount']);
    });
    const pending = await this.changes.countDocuments({ enterpriseId: oid(eid), projectId: oid(projectId), status: 'pending' });
    const out = { ...json, lines, flagPercent, preparedByName: people.get(String(b.preparedBy))?.name ?? null, approvedByName: people.get(String(b.approvedBy))?.name ?? null, pendingChanges: pending, pricesVisible: prices };
    return prices ? out : strip(out, ['totalAmount']);
  }

  /** Quantity already given out on work orders per BOQ line (not rejected / cancelled). */
  private async workOrderQty(eid: string | Types.ObjectId, projectId: string | Types.ObjectId, exceptWoId?: Types.ObjectId) {
    const wos = await this.workOrders.find({ enterpriseId: oid(eid), projectId: oid(projectId), status: { $in: ['pending_approval', 'approved', 'completed'] }, ...(exceptWoId ? { _id: { $ne: exceptWoId } } : {}) }).lean();
    const m = new Map<string, number>();
    for (const w of wos) for (const l of w.lines) if (l.boqLineId) m.set(String(l.boqLineId), r4((m.get(String(l.boqLineId)) ?? 0) + l.qty));
    return m;
  }

  /** Work orders may not give out more of a BOQ line than it has. */
  async assertWorkOrderFits(eid: string, projectId: Types.ObjectId | string, lines: Array<{ boqLineId?: string | Types.ObjectId | null; qty: number }>, exceptWoId?: Types.ObjectId) {
    const linked = lines.filter((l) => l.boqLineId);
    if (!linked.length) return;
    const b = await this.approved(eid, projectId);
    if (!b) throw new BadRequestException('The project has no approved BOQ yet');
    const given = await this.workOrderQty(eid, projectId, exceptWoId);
    for (const l of linked) {
      const bl = b.lines.find((x) => eq(x._id, l.boqLineId!));
      if (!bl || bl.kind === 'material') throw new BadRequestException('Work order lines can only use labour / work / equipment / other BOQ lines');
      const left = r4(bl.qty - (given.get(String(bl._id)) ?? 0));
      if (l.qty > left + 1e-9) throw new BadRequestException(`Only ${left} ${bl.unit} of "${bl.description}" is left in the BOQ - raise a BOQ change first`);
      given.set(String(bl._id), r4((given.get(String(bl._id)) ?? 0) + l.qty));
    }
  }

  // ---------------------------------------------------------------- preparing

  private async normalise(eid: string, lines: BoqLineIn[]) {
    const ids = lines.filter((l) => l.kind === 'material').map((l) => l.itemId);
    if (ids.some((i) => !i)) throw new BadRequestException('Every material line needs an item from the catalog');
    if (new Set(ids).size !== ids.length) throw new BadRequestException('Each item can appear only once in a BOQ');
    const items = new Map((await this.items.find({ _id: { $in: ids.map((i) => oid(i!)) }, enterpriseId: oid(eid) }).lean()).map((i) => [String(i._id), i]));
    return lines.map((l) => {
      if (!(l.qty > 0) || !(l.rate >= 0)) throw new BadRequestException('Quantities must be above zero and rates zero or more');
      if (l.kind === 'material') {
        const it = items.get(String(l.itemId));
        if (!it) throw new BadRequestException('One of the items was not found');
        return { kind: l.kind, itemId: it._id, description: l.description?.trim() || it.name, unit: it.unit, qty: r4(l.qty), rate: r4(l.rate), amount: r2(l.qty * l.rate) };
      }
      if (!l.description?.trim() || !l.unit?.trim()) throw new BadRequestException('Non-material lines need a description and a unit');
      return { kind: l.kind, itemId: null, description: l.description.trim(), unit: l.unit.trim(), qty: r4(l.qty), rate: r4(l.rate), amount: r2(l.qty * l.rate) };
    });
  }

  /** Create or edit the BOQ while it is a draft (or was sent back). */
  async saveDraft(eid: string, actor: AuthUser, projectId: string, dto: { lines: BoqLineIn[]; flagPercent?: number | null }) {
    const p = await this.project(eid, projectId);
    const lines = await this.normalise(eid, dto.lines);
    const total = r2(lines.reduce((a, l) => a + l.amount, 0));
    const b = await this.boqs.findOne({ enterpriseId: oid(eid), projectId: p._id });
    if (b && !['draft', 'rejected'].includes(b.status)) throw new BadRequestException(b.status === 'approved' ? 'The BOQ is approved - request a change instead' : 'The BOQ is waiting for approval');
    if (!b) {
      const created = await this.boqs.create({ enterpriseId: oid(eid), projectId: p._id, projectName: p.name, lines, totalAmount: total, flagPercent: dto.flagPercent ?? null, preparedBy: oid(actor.sub), history: [historyEntry(actor, 'created', `BOQ drafted with ${lines.length} line(s)`)] });
      this.audit.record(actor, 'execution.boq_drafted', 'exec_boq', created._id, { project: p.name });
      return created;
    }
    b.set({ lines, totalAmount: total, flagPercent: dto.flagPercent === undefined ? b.flagPercent : dto.flagPercent, preparedBy: oid(actor.sub), status: 'draft' });
    b.history.push(historyEntry(actor, 'edited', `BOQ edited: ${lines.length} line(s)`));
    await b.save();
    return b;
  }

  async submit(eid: string, actor: AuthUser, projectId: string) {
    const b = await this.boqs.findOne({ enterpriseId: oid(eid), projectId: oid(projectId) });
    if (!b) throw new NotFoundException('Prepare the BOQ first');
    if (!['draft', 'rejected'].includes(b.status)) throw new BadRequestException('Only a draft BOQ can be submitted');
    if (!b.lines.length) throw new BadRequestException('Add at least one line');
    b.status = 'submitted';
    b.submittedAt = new Date();
    b.history.push(historyEntry(actor, 'submitted', 'Submitted for approval'));
    await b.save();
    await this.notifications.notifyPermission(eid, P.boqApprove, { type: 'execution.boq_submitted', title: `BOQ for ${b.projectName} needs approval`, body: `${b.lines.length} lines`, link: `/execution/sites/${projectId}?tab=boq` }, actor.sub);
    return b;
  }

  async decide(eid: string, actor: AuthUser, projectId: string, approve: boolean, reason?: string) {
    const b = await this.boqs.findOne({ enterpriseId: oid(eid), projectId: oid(projectId) });
    if (!b || b.status !== 'submitted') throw new BadRequestException('There is no BOQ waiting for approval');
    notSelf(actor, b.preparedBy, 'BOQ');
    if (approve) {
      b.status = 'approved';
      b.version = 1;
      b.approvedBy = oid(actor.sub);
      b.approvedAt = new Date();
      b.history.push(historyEntry(actor, 'approved', `BOQ approved (version 1) - total ${b.totalAmount}`));
      // the approved BOQ is the execution budget unless one was set explicitly
      await this.projects.updateOne({ _id: b.projectId, $or: [{ 'budgets.execution': { $exists: false } }, { 'budgets.execution': 0 }] }, { $set: { 'budgets.execution': b.totalAmount } });
    } else {
      b.status = 'rejected';
      b.rejectionReason = reason;
      b.history.push(historyEntry(actor, 'rejected', 'BOQ sent back', reason));
    }
    await b.save();
    await this.notifications.notify(eid, [b.preparedBy], { type: `execution.boq_${b.status}`, title: `BOQ for ${b.projectName} ${approve ? 'approved' : 'sent back'}`, body: reason, link: `/execution/sites/${projectId}?tab=boq` });
    this.audit.record(actor, `execution.boq_${b.status}`, 'exec_boq', b._id, { project: b.projectName });
    return b;
  }

  // ---------------------------------------------------------------- templates

  async listTemplates(eid: string) {
    const rows = await this.templates.find({ enterpriseId: oid(eid) }).sort({ name: 1 }).lean();
    return rows.map((t: any) => ({ id: String(t._id), name: t.name, description: t.description, lineCount: t.lines.length, totalAmount: t.totalAmount, sourceProjectName: t.sourceProjectName, updatedAt: t.updatedAt }));
  }

  /** A template's lines ready for the editor: catalog items that are gone or switched off are left out and reported. */
  async getTemplate(eid: string, id: string) {
    const t = await this.templates.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!t) throw new NotFoundException('Template not found');
    const ids = t.lines.filter((l) => l.itemId).map((l) => l.itemId!);
    const live = new Map((await this.items.find({ _id: { $in: ids }, enterpriseId: oid(eid), active: true }).select('name unit').lean()).map((i) => [String(i._id), i]));
    const lines: any[] = [];
    const skipped: string[] = [];
    for (const l of t.lines) {
      if (l.kind === 'material') {
        const it = l.itemId ? live.get(String(l.itemId)) : undefined;
        if (!it) { skipped.push(l.description); continue; }
        lines.push({ kind: l.kind, itemId: String(it._id), description: it.name, unit: it.unit, qty: l.qty, rate: l.rate });
      } else lines.push({ kind: l.kind, itemId: null, description: l.description, unit: l.unit, qty: l.qty, rate: l.rate });
    }
    return { id: String(t._id), name: t.name, description: t.description, lines, skipped };
  }

  /** Save lines (given, or copied from a site's BOQ) as a named template. */
  async createTemplate(eid: string, actor: AuthUser, dto: { name: string; description?: string; projectId?: string; lines?: BoqLineIn[] }) {
    let source: string | undefined;
    let input = dto.lines;
    if (dto.projectId) {
      const b = await this.boqs.findOne({ enterpriseId: oid(eid), projectId: oid(dto.projectId) });
      if (!b || !b.lines.length) throw new BadRequestException('That site has no BOQ lines to save');
      input = b.lines.map((l) => ({ kind: l.kind, itemId: l.itemId ? String(l.itemId) : null, description: l.description, unit: l.unit, qty: l.qty, rate: l.rate }));
      source = b.projectName;
    }
    if (!input?.length) throw new BadRequestException('A template needs at least one line');
    const name = dto.name.trim();
    if (await this.templates.exists({ enterpriseId: oid(eid), name }).collation({ locale: 'en', strength: 2 })) throw new ConflictException('A template with this name already exists');
    const lines = await this.normalise(eid, input);
    const t = await this.templates.create({ enterpriseId: oid(eid), name, description: dto.description?.trim(), lines, totalAmount: r2(lines.reduce((a, l) => a + l.amount, 0)), sourceProjectName: source, createdBy: oid(actor.sub), updatedBy: oid(actor.sub) });
    this.audit.record(actor, 'execution.boq_template_created', 'exec_boq_template', t._id, { name, lines: lines.length });
    return { id: String(t._id), name: t.name, lineCount: lines.length };
  }

  async deleteTemplate(eid: string, actor: AuthUser, id: string) {
    const t = await this.templates.findOneAndDelete({ _id: oid(id), enterpriseId: oid(eid) });
    if (!t) throw new NotFoundException('Template not found');
    this.audit.record(actor, 'execution.boq_template_deleted', 'exec_boq_template', t._id, { name: t.name });
    return { ok: true };
  }

  // ---------------------------------------------------------------- changes

  async requestChange(eid: string, actor: AuthUser, projectId: string, dto: { ops: BoqOpIn[]; reason: string }) {
    const b = await this.boqs.findOne({ enterpriseId: oid(eid), projectId: oid(projectId) });
    if (!b || b.status !== 'approved') throw new BadRequestException('Changes can be requested once the BOQ is approved');
    if (!dto.ops.length) throw new BadRequestException('Describe at least one change');
    const usage = await this.usage(eid, projectId);
    const woQty = await this.workOrderQty(eid, projectId);
    const ops: any[] = [];
    let delta = 0;
    for (const o of dto.ops) {
      if (o.op === 'add') {
        const [l] = await this.normalise(eid, [{ kind: o.kind!, itemId: o.itemId, description: o.description, unit: o.unit, qty: o.qty!, rate: o.rate ?? 0 }]);
        if (l.kind === 'material' && b.lines.some((x) => x.kind === 'material' && eq(x.itemId!, l.itemId!))) throw new ConflictException(`${l.description} is already in the BOQ - change its quantity instead`);
        ops.push({ op: 'add', ...l });
        delta += l.amount;
        continue;
      }
      const cur = b.lines.find((x) => String(x._id) === o.lineId);
      if (!cur) throw new BadRequestException('A changed line was not found in the BOQ');
      const used = cur.kind === 'material' ? usage.get(String(cur.itemId))?.used ?? 0 : woQty.get(String(cur._id)) ?? 0;
      const before = { description: cur.description, unit: cur.unit, qty: cur.qty, rate: cur.rate, amount: cur.amount };
      if (o.op === 'remove') {
        if (used > 1e-9) throw new BadRequestException(`"${cur.description}" is already used (${used} ${cur.unit}) and cannot be removed`);
        ops.push({ op: 'remove', lineId: cur._id, before });
        delta -= cur.amount;
      } else {
        const qty = o.qty ?? cur.qty, rate = o.rate ?? cur.rate;
        if (!(qty > 0) || !(rate >= 0)) throw new BadRequestException('Quantities must be above zero and rates zero or more');
        if (qty < used - 1e-9) throw new BadRequestException(`"${cur.description}" cannot go below the ${used} ${cur.unit} already used`);
        ops.push({ op: 'update', lineId: cur._id, qty: r4(qty), rate: r4(rate), description: o.description?.trim() || cur.description, before });
        delta += r2(qty * rate) - cur.amount;
      }
    }
    const number = await this.counters.next(oid(eid), 'EXEC_BOQ_CHANGE');
    const c = await this.changes.create({ enterpriseId: oid(eid), number, boqId: b._id, projectId: b.projectId, projectName: b.projectName, ops, reason: dto.reason, requestedBy: oid(actor.sub), amountDelta: r2(delta), history: [historyEntry(actor, 'created', `BOQ change requested: ${ops.length} change(s)`, dto.reason)] });
    await this.notifications.notifyPermission(eid, P.boqApprove, { type: 'execution.boq_change', title: `BOQ change #${number} for ${b.projectName}`, body: dto.reason, link: `/execution/sites/${projectId}?tab=boq` }, actor.sub);
    this.audit.record(actor, 'execution.boq_change_requested', 'exec_boq_change', c._id, { number });
    return c;
  }

  async decideChange(eid: string, actor: AuthUser, changeId: string, approve: boolean, note?: string) {
    const c = await this.changes.findOne({ _id: oid(changeId), enterpriseId: oid(eid) });
    if (!c) throw new NotFoundException('Change request not found');
    if (c.status !== 'pending') throw new BadRequestException('This change has already been decided');
    notSelf(actor, c.requestedBy, 'BOQ change');
    if (approve) {
      const b = await this.boqs.findById(c.boqId);
      if (!b) throw new NotFoundException('BOQ not found');
      // re-check against usage now: things may have moved since the change was asked for
      const usage = await this.usage(eid, b.projectId);
      const woQty = await this.workOrderQty(eid, b.projectId);
      for (const o of c.ops) {
        if (o.op === 'add') {
          if (o.kind === 'material' && b.lines.some((x) => x.kind === 'material' && eq(x.itemId!, o.itemId!))) throw new ConflictException(`${o.description} was added to the BOQ meanwhile`);
          b.lines.push({ kind: o.kind!, itemId: o.itemId ?? null, description: o.description!, unit: o.unit!, qty: o.qty!, rate: o.rate ?? 0, amount: r2(o.qty! * (o.rate ?? 0)) } as any);
          continue;
        }
        const cur = b.lines.find((x) => eq(x._id, o.lineId!));
        if (!cur) throw new BadRequestException('A line in this change no longer exists');
        const used = cur.kind === 'material' ? usage.get(String(cur.itemId))?.used ?? 0 : woQty.get(String(cur._id)) ?? 0;
        if (o.op === 'remove') {
          if (used > 1e-9) throw new BadRequestException(`"${cur.description}" has been used meanwhile and cannot be removed`);
          b.lines = b.lines.filter((x) => !eq(x._id, cur._id)) as any;
        } else {
          if (o.qty! < used - 1e-9) throw new BadRequestException(`"${cur.description}" is now used ${used} ${cur.unit} - more than the new quantity`);
          Object.assign(cur, { qty: o.qty, rate: o.rate, description: o.description ?? cur.description, amount: r2(o.qty! * o.rate!) });
        }
      }
      b.totalAmount = r2(b.lines.reduce((a, l) => a + l.amount, 0));
      b.version += 1;
      b.history.push(historyEntry(actor, 'changed', `Change #${c.number} applied - version ${b.version}`, c.reason, { amountDelta: c.amountDelta }));
      await b.save();
    }
    c.status = approve ? 'approved' : 'rejected';
    c.decidedBy = oid(actor.sub);
    c.decidedAt = new Date();
    c.decisionNote = note;
    c.history.push(historyEntry(actor, c.status, approve ? 'Approved and applied to the BOQ' : 'Rejected', note));
    await c.save();
    await this.notifications.notify(eid, [c.requestedBy], { type: `execution.boq_change_${c.status}`, title: `BOQ change #${c.number} ${c.status}`, body: note, link: `/execution/sites/${c.projectId}?tab=boq` });
    this.audit.record(actor, `execution.boq_change_${c.status}`, 'exec_boq_change', c._id, { number: c.number });
    return c;
  }

  async cancelChange(eid: string, actor: AuthUser, changeId: string) {
    const c = await this.changes.findOne({ _id: oid(changeId), enterpriseId: oid(eid) });
    if (!c) throw new NotFoundException('Change request not found');
    if (!eq(c.requestedBy, actor.sub)) throw new BadRequestException('Only the requester can cancel');
    if (c.status !== 'pending') throw new BadRequestException('Only a pending change can be cancelled');
    c.status = 'cancelled';
    c.history.push(historyEntry(actor, 'cancelled', 'Cancelled by the requester'));
    await c.save();
    return c;
  }

  /** Change requests of all sites (or only the given ones), newest first, with the number waiting for a decision. */
  async listAllChanges(eid: string, actor: AuthUser, q: { projectId?: string; status?: string; q?: string; from?: string; to?: string; page?: number; limit?: number }, onlyProjects?: Types.ObjectId[]) {
    const base: any = { enterpriseId: oid(eid) };
    if (onlyProjects) base.projectId = { $in: onlyProjects };
    if (q.projectId) base.projectId = onlyProjects && !onlyProjects.some((p) => eq(p, q.projectId!)) ? { $in: [] } : oid(q.projectId);
    const filter: any = { ...base };
    if (q.status) filter.status = q.status;
    if (q.from || q.to) filter.createdAt = { ...(q.from ? { $gte: new Date(`${q.from}T00:00:00.000Z`) } : {}), ...(q.to ? { $lte: new Date(`${q.to}T23:59:59.999Z`) } : {}) };
    const text = q.q?.trim();
    if (text) {
      const rx = new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const n = /^#?\d+$/.test(text) ? Number(text.replace('#', '')) : null;
      filter.$or = [{ projectName: rx }, { reason: rx }, { 'ops.description': rx }, ...(n !== null ? [{ number: n }] : [])];
    }
    const page = q.page ?? 1, limit = Math.min(q.limit ?? 25, 100);
    const [rows, total, pending] = await Promise.all([
      this.changes.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      this.changes.countDocuments(filter),
      this.changes.countDocuments({ ...base, status: 'pending' }),
    ]);
    const people = await this.users.refs(rows.flatMap((r) => [r.requestedBy, r.decidedBy]));
    const prices = seesBoqPrices(actor);
    const items = rows.map((r: any) => {
      const row = { ...r, id: String(r._id), _id: undefined, requestedByName: people.get(String(r.requestedBy))?.name ?? null, decidedByName: r.decidedBy ? people.get(String(r.decidedBy))?.name ?? null : null };
      return prices ? row : strip({ ...row, ops: r.ops.map((o: any) => strip({ ...o, before: o.before ? strip(o.before, ['rate', 'amount']) : null }, ['rate', 'amount'])) }, ['amountDelta']);
    });
    return { items, total, page, limit, pending };
  }

  async listChanges(eid: string, actor: AuthUser, projectId: string) {
    const rows = await this.changes.find({ enterpriseId: oid(eid), projectId: oid(projectId) }).sort({ createdAt: -1 }).limit(200).lean();
    const people = await this.users.refs(rows.flatMap((r) => [r.requestedBy, r.decidedBy]));
    const prices = seesBoqPrices(actor);
    return rows.map((r: any) => {
      const row = { ...r, id: String(r._id), _id: undefined, requestedByName: people.get(String(r.requestedBy))?.name ?? null, decidedByName: r.decidedBy ? people.get(String(r.decidedBy))?.name ?? null : null };
      return prices ? row : strip({ ...row, ops: r.ops.map((o: any) => strip({ ...o, before: o.before ? strip(o.before, ['rate', 'amount']) : null }, ['rate', 'amount'])) }, ['amountDelta']);
    });
  }
}

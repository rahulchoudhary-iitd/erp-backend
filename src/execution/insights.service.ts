import { Injectable, Logger, NotFoundException, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { onLambda } from '../common/background';
import { AuthUser } from '../common/decorators';
import { eq, oid } from '../common/db/objectid';
import { r2, r4 } from '../common/utils/num';
import { NotificationsService } from '../notifications/notifications.service';
import { Enterprise } from '../platform/enterprise.schema';
import { Project } from '../projects/projects.schemas';
import { Table } from '../reports/reports.service';
import { ExecBoqService } from './boq.service';
import { ExecCostService } from './cost.service';
import { P, seesCosts } from './exec-access';
import { ExecBoq, ExecBoqChange, ExecFulfilment, ExecItem, ExecLoan, ExecPo, ExecRequest, ExecSite, ExecStockTxn, ExecWorkOrder } from './execution.schemas';
import { unallocatedOf } from './line-state';
import { ExecScopeService } from './scope.service';
import { loanOutstanding } from './loans.service';
import { poLineDue } from './po.service';

const DAY = 86400_000;

/** Project cost (budget / BOQ / committed / actual), the undelivered pipeline, material reconciliation and approval reminders. */
@Injectable()
export class ExecInsightsService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly log = new Logger('ExecInsights');
  private timer?: NodeJS.Timeout;
  constructor(
    @InjectModel(Project.name) private readonly projects: Model<Project>,
    @InjectModel(Enterprise.name) private readonly enterprises: Model<Enterprise>,
    @InjectModel(ExecRequest.name) private readonly requests: Model<ExecRequest>,
    @InjectModel(ExecFulfilment.name) private readonly fulfilments: Model<ExecFulfilment>,
    @InjectModel(ExecPo.name) private readonly pos: Model<ExecPo>,
    @InjectModel(ExecWorkOrder.name) private readonly wos: Model<ExecWorkOrder>,
    @InjectModel(ExecLoan.name) private readonly loans: Model<ExecLoan>,
    @InjectModel(ExecItem.name) private readonly items: Model<ExecItem>,
    @InjectModel(ExecSite.name) private readonly sites: Model<ExecSite>,
    @InjectModel(ExecStockTxn.name) private readonly txns: Model<ExecStockTxn>,
    @InjectModel(ExecBoq.name) private readonly boqs: Model<ExecBoq>,
    @InjectModel(ExecBoqChange.name) private readonly changes: Model<ExecBoqChange>,
    private readonly boq: ExecBoqService,
    private readonly scopes: ExecScopeService,
    private readonly cost: ExecCostService,
    private readonly notifications: NotificationsService,
  ) {}

  // ---------------------------------------------------------------- project cost

  async projectCost(eid: string, projectId: string) {
    const p = await this.projects.findOne({ _id: oid(projectId), enterpriseId: oid(eid) }).select('name budget budgets').lean();
    if (!p) throw new NotFoundException('Project not found');
    const [actual, byItem, b, pos, wos, loansIn, loansOut] = await Promise.all([
      this.cost.actual(eid, projectId),
      this.cost.byItem(eid, projectId),
      this.boq.approved(eid, projectId),
      this.pos.find({ enterpriseId: oid(eid), projectId: oid(projectId), status: { $in: ['approved', 'partially_received'] } }).lean(),
      this.wos.find({ enterpriseId: oid(eid), projectId: oid(projectId), status: { $in: ['approved', 'completed'] } }).lean(),
      this.loans.find({ enterpriseId: oid(eid), toProjectId: oid(projectId), status: 'open' }).lean(),
      this.loans.find({ enterpriseId: oid(eid), fromProjectId: oid(projectId), status: 'open' }).lean(),
    ]);
    // committed: ordered or contracted but not yet delivered / executed (before GST)
    const poCommitted = new Map<string, number>();
    let committedPo = 0;
    for (const po of pos) for (const l of po.lines) { const v = r2(poLineDue(l) * l.rate); committedPo += v; poCommitted.set(String(l.itemId), r2((poCommitted.get(String(l.itemId)) ?? 0) + v)); }
    const woByBoqLine = new Map<string, { contracted: number; executed: number; committed: number }>();
    let committedWo = 0, unlinkedWo = { contracted: 0, executed: 0, committed: 0 };
    for (const w of wos) for (const l of w.lines) {
      const open = w.status === 'approved' ? r2((l.qty - l.executedQty) * l.rate) : 0;
      committedWo += open;
      const row = { contracted: l.amount, executed: r2(l.executedQty * l.rate), committed: open };
      if (l.boqLineId) { const k = String(l.boqLineId); const cur = woByBoqLine.get(k) ?? { contracted: 0, executed: 0, committed: 0 }; woByBoqLine.set(k, { contracted: r2(cur.contracted + row.contracted), executed: r2(cur.executed + row.executed), committed: r2(cur.committed + row.committed) }); }
      else unlinkedWo = { contracted: r2(unlinkedWo.contracted + row.contracted), executed: r2(unlinkedWo.executed + row.executed), committed: r2(unlinkedWo.committed + row.committed) };
    }
    const lines = (b?.lines ?? []).map((l) => {
      if (l.kind === 'material') {
        const got = byItem.get(String(l.itemId)) ?? { amount: 0, qty: 0 };
        const committed = poCommitted.get(String(l.itemId)) ?? 0;
        return { id: String(l._id), kind: l.kind, description: l.description, unit: l.unit, boqQty: l.qty, boqRate: l.rate, boqAmount: l.amount, actualQty: got.qty, actualAmount: got.amount, committed, forecast: r2(got.amount + committed), variance: r2(l.amount - got.amount - committed) };
      }
      const w = woByBoqLine.get(String(l._id)) ?? { contracted: 0, executed: 0, committed: 0 };
      return { id: String(l._id), kind: l.kind, description: l.description, unit: l.unit, boqQty: l.qty, boqRate: l.rate, boqAmount: l.amount, contracted: w.contracted, actualAmount: w.executed, committed: w.committed, forecast: r2(w.executed + w.committed), variance: r2(l.amount - w.executed - w.committed) };
    });
    const inBoq = new Set((b?.lines ?? []).filter((l) => l.kind === 'material').map((l) => String(l.itemId)));
    const outside = [...byItem].filter(([k]) => !inBoq.has(k));
    const outsideItems = new Map((await this.items.find({ _id: { $in: outside.map(([k]) => oid(k)) } }).select('name unit').lean()).map((i) => [String(i._id), i]));
    const committed = r2(committedPo + committedWo);
    const budget = p.budgets?.execution || 0;
    return {
      project: { id: String(p._id), name: p.name },
      budget: { execution: budget, all: p.budgets ?? { studio: 0, furniture: 0, execution: 0 }, total: p.budget },
      boq: b ? { version: b.version, totalAmount: b.totalAmount } : null,
      actual,
      committed: { total: committed, purchaseOrders: r2(committedPo), workOrders: r2(committedWo) },
      forecast: r2(actual.total + committed),
      remainingBudget: r2(budget - actual.total - committed),
      loans: {
        borrowedValue: r2(loansIn.reduce((a, l) => a + loanOutstanding(l) * l.unitCost, 0)),
        lentValue: r2(loansOut.reduce((a, l) => a + loanOutstanding(l) * l.unitCost, 0)),
        borrowed: loansIn.map((l) => ({ id: String(l._id), number: l.number, item: l.itemName, unit: l.unit, from: l.fromName, outstanding: loanOutstanding(l), value: r2(loanOutstanding(l) * l.unitCost) })),
        lent: loansOut.map((l) => ({ id: String(l._id), number: l.number, item: l.itemName, unit: l.unit, to: l.toName, outstanding: loanOutstanding(l), value: r2(loanOutstanding(l) * l.unitCost) })),
      },
      lines,
      outsideBoq: {
        materials: outside.map(([k, v]) => ({ itemId: k, name: outsideItems.get(k)?.name, unit: outsideItems.get(k)?.unit, qty: v.qty, amount: v.amount })),
        workOrders: unlinkedWo,
      },
    };
  }

  // ---------------------------------------------------------------- undelivered at each stage

  private async scope(eid: string, actor: AuthUser, projectId?: string): Promise<Types.ObjectId[] | null> {
    const sc = await this.scopes.scope(eid, actor);
    if (sc.all) return projectId ? [oid(projectId)] : null;
    const mine = sc.projects;
    return projectId ? mine.filter((m) => eq(m, projectId)) : mine;
  }

  /** Everything not yet delivered, stage by stage, oldest first. Values only for people who may see costs. */
  async pipeline(eid: string, actor: AuthUser, q: { projectId?: string }) {
    const ids = await this.scope(eid, actor, q.projectId);
    const pf = (field = 'projectId') => (ids ? { [field]: { $in: ids } } : {});
    const now = Date.now();
    const age = (d?: Date) => (d ? Math.floor((now - new Date(d).getTime()) / DAY) : null);
    const rows: any[] = [];
    const reqs = await this.requests.find({ enterpriseId: oid(eid), ...pf(), 'lines.status': { $in: ['created', 'pm_approved', 'approved'] } }).lean();
    const fsAll = await this.fulfilments.find({ enterpriseId: oid(eid), requestId: { $in: reqs.map((r) => r._id) } }).lean();
    for (const r of reqs) for (const l of r.lines) {
      const base = { project: r.projectName, projectId: String(r.projectId), item: l.itemName, unit: l.unit, ref: `Request #${r.number}`, refId: String(r._id), refType: 'request' };
      if (l.status === 'created') rows.push({ ...base, stage: 'awaiting_pm', qty: l.qty, since: (r as any).createdAt, flagged: !!l.boq?.flagged });
      else if (l.status === 'pm_approved') rows.push({ ...base, stage: 'awaiting_procurement', qty: l.pmQty ?? l.qty, since: l.pmApprovedAt, flagged: !!l.boq?.flagged });
      else if (l.status === 'approved') {
        const open = unallocatedOf(l, fsAll.filter((f) => eq(f.lineId, l._id)));
        if (open > 1e-9) rows.push({ ...base, stage: 'to_reallocate', qty: open, since: l.processedAt });
      }
    }
    const fs = await this.fulfilments.find({ enterpriseId: oid(eid), status: { $in: ['awaiting_provider', 'created', 'dispatched'] }, ...(ids ? { $or: [{ projectId: { $in: ids } }, { fromSiteId: { $in: ids } }] } : {}) }).lean();
    for (const f of fs) {
      const due = r4(f.qty - f.received - (f.closedQty ?? 0));
      if (due <= 1e-9 || f.kind === 'purchase') continue; // purchases show as PO lines below
      const stage = f.status === 'awaiting_provider' ? 'awaiting_provider_pm' : f.kind === 'local' ? 'local_purchase_open' : f.status === 'created' ? 'not_dispatched' : 'in_transit';
      rows.push({ stage, project: f.projectName, projectId: String(f.projectId), item: f.itemName, unit: f.unit, qty: due, ref: `Request #${f.requestNumber}`, refId: String(f.requestId), refType: 'request', from: f.kind === 'store' ? 'Central store' : f.kind === 'site' ? `${f.fromSiteName}${f.transferType === 'loan' ? ' (loan)' : ''}` : 'Local purchase', since: f.dispatchedAt ?? (f as any).createdAt });
    }
    const pos = await this.pos.find({ enterpriseId: oid(eid), status: { $in: ['pending_approval', 'approved', 'partially_received'] }, ...(ids ? { projectId: { $in: ids } } : {}) }).lean();
    for (const po of pos) for (const l of po.lines) {
      const due = poLineDue(l);
      if (due <= 1e-9) continue;
      rows.push({ stage: po.status === 'pending_approval' ? 'po_awaiting_approval' : 'po_not_delivered', project: po.projectName ?? 'Central store', projectId: po.projectId ? String(po.projectId) : null, item: l.itemName, unit: l.unit, qty: due, ref: `PO #${po.number}`, refId: String(po._id), refType: 'po', from: po.vendorName, since: po.approvedAt ?? (po as any).createdAt, expected: po.expectedDate, value: r2(due * l.rate) });
    }
    const loans = await this.loans.find({ enterpriseId: oid(eid), status: 'open', ...(ids ? { $or: [{ toProjectId: { $in: ids } }, { fromProjectId: { $in: ids } }] } : {}) }).lean();
    for (const l of loans) {
      const out = loanOutstanding(l);
      if (out <= 1e-9) continue;
      rows.push({ stage: 'loan_outstanding', project: l.toName, projectId: String(l.toProjectId), item: l.itemName, unit: l.unit, qty: out, ref: `Loan #${l.number}`, refId: String(l._id), refType: 'loan', from: l.fromName, since: (l as any).createdAt, value: r2(out * l.unitCost) });
    }
    const out = rows.map((r) => ({ ...r, ageDays: age(r.since) })).sort((a, b) => (b.ageDays ?? 0) - (a.ageDays ?? 0));
    const visible = seesCosts(actor) ? out : out.map(({ value, ...x }) => x);
    const counts: Record<string, number> = {};
    for (const r of out) counts[r.stage] = (counts[r.stage] ?? 0) + 1;
    return { rows: visible, counts };
  }

  static STAGE_LABEL: Record<string, string> = {
    awaiting_pm: 'Awaiting project manager', awaiting_procurement: 'Awaiting procurement', to_reallocate: 'Approved, not allocated', awaiting_provider_pm: 'Transfer awaiting providing site',
    not_dispatched: 'Allocated, not dispatched', in_transit: 'Dispatched, not received', local_purchase_open: 'Local purchase not received', po_awaiting_approval: 'PO awaiting approval',
    po_not_delivered: 'PO not delivered', loan_outstanding: 'Loan not returned',
  };

  pipelineTable(data: Awaited<ReturnType<ExecInsightsService['pipeline']>>, withValue: boolean): Table {
    return {
      title: 'Undelivered by stage',
      columns: ['Stage', 'Project', 'Item', 'Qty', 'Unit', 'Reference', 'From', 'Waiting (days)', ...(withValue ? ['Value'] : [])],
      rows: data.rows.map((r: any) => [ExecInsightsService.STAGE_LABEL[r.stage] ?? r.stage, r.project, r.item, r.qty, r.unit, r.ref, r.from ?? '', r.ageDays, ...(withValue ? [r.value ?? null] : [])]),
    };
  }

  // ---------------------------------------------------------------- material reconciliation

  /** Per item for a site: BOQ vs what came in (by channel), what went out, loans, what it holds, what is pending and what is left. */
  async reconciliation(eid: string, actor: AuthUser, projectId: string) {
    const p = await this.projects.findOne({ _id: oid(projectId), enterpriseId: oid(eid) }).select('name').lean();
    if (!p) throw new NotFoundException('Project not found');
    const [b, usage, moves, loansIn, loansOut, byItem] = await Promise.all([
      this.boq.approved(eid, projectId),
      this.boq.usage(eid, projectId),
      this.txns.aggregate([{ $match: { enterpriseId: oid(eid), scope: 'site', projectId: oid(projectId) } }, { $group: { _id: { item: '$itemId', type: '$type' }, qty: { $sum: '$qtyDelta' } } }]),
      this.loans.find({ enterpriseId: oid(eid), toProjectId: oid(projectId), status: 'open' }).lean(),
      this.loans.find({ enterpriseId: oid(eid), fromProjectId: oid(projectId), status: 'open' }).lean(),
      this.cost.byItem(eid, projectId),
    ]);
    const IN: Record<string, string> = { receipt_from_store: 'fromStore', transferred_from_site: 'fromSites', borrowed_from_site: 'borrowed', loan_returned_in: 'loanReturnedIn', local_purchase: 'localPurchase', vendor_purchase: 'vendorPurchase' };
    const OUT: Record<string, string> = { return_out: 'returned', transferred_to_site: 'toSites', lent_to_site: 'lent', loan_returned_out: 'loanReturnedOut' };
    const rows = new Map<string, any>();
    const row = (k: string) => rows.get(k) ?? (rows.set(k, { itemId: k, boqQty: 0, boqAmount: 0, in: {}, out: {}, totalIn: 0, totalOut: 0 }), rows.get(k));
    for (const l of b?.lines ?? []) if (l.kind === 'material' && l.itemId) Object.assign(row(String(l.itemId)), { boqQty: l.qty, boqAmount: l.amount, boqRate: l.rate });
    for (const m of moves) {
      const r = row(String(m._id.item));
      if (IN[m._id.type]) { r.in[IN[m._id.type]] = r4((r.in[IN[m._id.type]] ?? 0) + m.qty); r.totalIn = r4(r.totalIn + m.qty); }
      else if (OUT[m._id.type]) { r.out[OUT[m._id.type]] = r4((r.out[OUT[m._id.type]] ?? 0) - m.qty); r.totalOut = r4(r.totalOut - m.qty); }
    }
    const items = new Map((await this.items.find({ _id: { $in: [...rows.keys()].map(oid) } }).select('name unit').lean()).map((i) => [String(i._id), i]));
    const costs = seesCosts(actor);
    const list = [...rows.values()].map((r) => {
      const u = usage.get(r.itemId) ?? { held: 0, pending: 0, used: 0 };
      const loanedIn = r4(loansIn.filter((l) => eq(l.itemId, r.itemId)).reduce((a, l) => a + loanOutstanding(l), 0));
      const loanedOut = r4(loansOut.filter((l) => eq(l.itemId, r.itemId)).reduce((a, l) => a + loanOutstanding(l), 0));
      const out: any = { ...r, name: items.get(r.itemId)?.name, unit: items.get(r.itemId)?.unit, held: u.held, pending: u.pending, used: u.used, remaining: r4(r.boqQty - u.used), loanedIn, loanedOut, inBoq: r.boqQty > 0 };
      if (costs) Object.assign(out, { actualAmount: byItem.get(r.itemId)?.amount ?? 0 });
      else { delete out.boqAmount; delete out.boqRate; }
      return out;
    }).sort((a, b) => String(a.name).localeCompare(String(b.name)));
    return { project: { id: String(p._id), name: p.name }, boqVersion: b?.version ?? 0, rows: list };
  }

  reconciliationTable(data: Awaited<ReturnType<ExecInsightsService['reconciliation']>>, withValue: boolean): Table {
    return {
      title: `Material reconciliation - ${data.project.name}`,
      columns: ['Item', 'Unit', 'BOQ qty', 'From store', 'From sites', 'Borrowed', 'Local purchase', 'Vendor POs', 'Returned', 'To sites', 'Lent', 'Loans out now', 'Loans in now', 'Held', 'Pending', 'Remaining BOQ', ...(withValue ? ['BOQ amount', 'Actual cost'] : [])],
      rows: data.rows.map((r: any) => [r.name, r.unit, r.boqQty, r.in.fromStore ?? 0, r.in.fromSites ?? 0, r.in.borrowed ?? 0, r.in.localPurchase ?? 0, r.in.vendorPurchase ?? 0, r.out.returned ?? 0, r.out.toSites ?? 0, r.out.lent ?? 0, r.loanedOut, r.loanedIn, r.held, r.pending, r.remaining, ...(withValue ? [r.boqAmount ?? 0, r.actualAmount ?? 0] : [])]),
    };
  }

  // ---------------------------------------------------------------- reminders

  onApplicationBootstrap() {
    // on Lambda the hourly EventBridge schedule calls remind() (see lambda.ts)
    if (process.env.NODE_ENV === 'test' || onLambda) return;
    const run = () => this.remind().catch((e) => this.log.warn(`reminders failed: ${e.message}`));
    this.timer = setInterval(run, 60 * 60_000);
    this.timer.unref();
  }
  onApplicationShutdown() {
    if (this.timer) clearInterval(this.timer);
  }

  /**
   * Remind approvers of anything waiting longer than the enterprise's reminder days - at most once a day per item.
   * Runs on the hourly schedule. Covers request lines (both levels), transfers, POs, work orders, BOQs and BOQ changes.
   */
  async remind() {
    const ents = await this.enterprises.find({ status: 'active', enabledModules: 'execution' }).select('_id').lean();
    let sent = 0;
    for (const e of ents) {
      const eid = String(e._id);
      const days = (await this.boq.settings(eid)).reminderDays ?? 2;
      if (!days) continue;
      const before = new Date(Date.now() - days * DAY);
      const quiet = { $or: [{ lastReminderAt: null }, { lastReminderAt: { $exists: false } }, { lastReminderAt: { $lt: new Date(Date.now() - DAY) } }] };
      const ping = async (to: { users?: any[]; perm?: string | string[] }, title: string, link: string) => {
        if (to.users?.length) await this.notifications.notify(eid, to.users, { type: 'execution.reminder', title, link });
        if (to.perm) await this.notifications.notifyPermission(eid, to.perm, { type: 'execution.reminder', title, link });
        sent++;
      };
      const sites = new Map((await this.sites.find({ enterpriseId: e._id }).lean()).map((s) => [String(s.projectId), s]));
      const reqs = await this.requests.find({ enterpriseId: e._id, 'lines.status': { $in: ['created', 'pm_approved'] } });
      for (const r of reqs) {
        let touched = false;
        for (const l of r.lines) {
          const waitingSince = l.status === 'created' ? (r as any).createdAt : l.status === 'pm_approved' ? l.pmApprovedAt : null;
          if (!waitingSince || waitingSince > before || (l.lastReminderAt && l.lastReminderAt > new Date(Date.now() - DAY))) continue;
          if (l.status === 'created') await ping({ users: [sites.get(String(r.projectId))?.managerId] }, `Reminder: request #${r.number} (${l.itemName}) from ${r.projectName} is waiting for your approval`, `/execution/requests/${r._id}`);
          else await ping(sites.get(String(r.projectId))?.procurementManagerId ? { users: [sites.get(String(r.projectId))!.procurementManagerId] } : { perm: P.approveProcurement }, `Reminder: request #${r.number} (${l.itemName}) from ${r.projectName} is waiting for procurement`, `/execution/requests/${r._id}`);
          l.lastReminderAt = new Date();
          touched = true;
        }
        if (touched) await r.save();
      }
      for (const f of await this.fulfilments.find({ enterpriseId: e._id, status: 'awaiting_provider', createdAt: { $lt: before }, ...quiet })) {
        await ping({ users: [sites.get(String(f.fromSiteId))?.managerId] }, `Reminder: approve giving ${f.qty} ${f.unit} ${f.itemName} to ${f.projectName}`, '/execution/transfers');
        await this.fulfilments.updateOne({ _id: f._id }, { lastReminderAt: new Date() });
      }
      for (const po of await this.pos.find({ enterpriseId: e._id, status: 'pending_approval', createdAt: { $lt: before }, ...quiet })) {
        await ping({ perm: [P.approveProcurement, 'execution.procurement_manager'] }, `Reminder: PO #${po.number} (${po.vendorName}) is waiting for approval`, `/execution/pos/${po._id}`);
        await this.pos.updateOne({ _id: po._id }, { lastReminderAt: new Date() });
      }
      for (const w of await this.wos.find({ enterpriseId: e._id, status: 'pending_approval', updatedAt: { $lt: before }, ...quiet })) {
        await ping({ perm: P.woApprove }, `Reminder: work order #${w.number} for ${w.projectName} is waiting for approval`, `/execution/work-orders/${w._id}`);
        await this.wos.updateOne({ _id: w._id }, { lastReminderAt: new Date() });
      }
      for (const b of await this.boqs.find({ enterpriseId: e._id, status: 'submitted', submittedAt: { $lt: before }, ...quiet })) {
        await ping({ perm: P.boqApprove }, `Reminder: the BOQ for ${b.projectName} is waiting for approval`, `/execution/sites/${b.projectId}?tab=boq`);
        await this.boqs.updateOne({ _id: b._id }, { lastReminderAt: new Date() });
      }
      for (const c of await this.changes.find({ enterpriseId: e._id, status: 'pending', createdAt: { $lt: before }, ...quiet })) {
        await ping({ perm: P.boqApprove }, `Reminder: BOQ change #${c.number} for ${c.projectName} is waiting for approval`, `/execution/sites/${c.projectId}?tab=boq`);
        await this.changes.updateOne({ _id: c._id }, { lastReminderAt: new Date() });
      }
    }
    if (sent) this.log.log(`sent ${sent} execution approval reminder(s)`);
    return { sent };
  }
}

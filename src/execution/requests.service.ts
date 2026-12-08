import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import { AuthUser } from '../common/decorators';
import { eq, oid } from '../common/db/objectid';
import { CounterService } from '../common/counter.service';
import { TxService } from '../common/tx.service';
import { r2, r4 } from '../common/utils/num';
import { historyEntry } from '../common/history';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { UsersService } from '../org/users.service';
import { Project } from '../projects/projects.schemas';
import { ExecBoqService } from './boq.service';
import { ExecCatalogService } from './catalog.service';
import { ExecCostService } from './cost.service';
import { P, notSelf } from './exec-access';
import { ExecFulfilment, ExecItem, ExecPurchase, ExecRequest, ExecRequestComment, ExecSite, ExecStore, ExecStoreQuery, ExecStoreStock, supervises } from './execution.schemas';
import { refreshLine, unallocatedOf } from './line-state';
import { ExecLoansService } from './loans.service';
import { ExecPoService } from './po.service';
import { ExecScopeService } from './scope.service';

export interface AllocationInput {
  /** quantity per store - procurement decides which store(s) provide the line */
  stores?: Array<{ storeId: string; qty: number }>;
  /** legacy: quantity from the default store */
  fromStore?: number;
  localPurchase?: number;
  purchase?: number;
  vendorId?: string;
  rate?: number;
  gstPercent?: number;
  expectedDate?: string;
  siteToSite?: Array<{ siteId: string; qty: number; transferType?: 'permanent' | 'loan' }>;
}
export interface ReceiveInput {
  /** what arrived from each store (a line can be served by several) */
  stores?: Array<{ storeId: string; qty: number }>;
  /** legacy: what arrived from the stores, in total (taken from the dispatched deliveries in turn) */
  fromStore?: number;
  localPurchase?: number;
  /** total bill amount of the local purchase received now (before GST) */
  localAmount?: number;
  localBill?: { key: string; name: string } | null;
  purchase?: number;
  siteToSite?: Array<{ siteId: string; qty: number }>;
  challanNo?: string;
  challan?: { key: string; name: string } | null;
}
export interface PmDecision {
  lineId: string;
  approve: boolean;
  qty?: number;
  note?: string;
}

/** Overall state of a request, derived from its lines. */
export function requestStatus(lines: Array<{ status: string }>): 'pending' | 'approved' | 'received' | 'closed' {
  if (lines.some((l) => l.status === 'created' || l.status === 'pm_approved')) return 'pending';
  if (lines.some((l) => l.status === 'approved')) return 'approved';
  if (lines.some((l) => l.status === 'received')) return 'received';
  return 'closed';
}

@Injectable()
export class ExecRequestsService {
  constructor(
    @InjectModel(ExecRequest.name) readonly requests: Model<ExecRequest>,
    @InjectModel(ExecRequestComment.name) private readonly requestComments: Model<ExecRequestComment>,
    @InjectModel(ExecStore.name) private readonly stores: Model<ExecStore>,
    @InjectModel(ExecStoreQuery.name) private readonly storeQueriesM: Model<ExecStoreQuery>,
    @InjectModel(ExecStoreStock.name) private readonly storeStock: Model<ExecStoreStock>,
    @InjectModel(ExecFulfilment.name) readonly fulfilments: Model<ExecFulfilment>,
    @InjectModel(ExecPurchase.name) readonly purchases: Model<ExecPurchase>,
    @InjectModel(ExecItem.name) private readonly items: Model<ExecItem>,
    @InjectModel(ExecSite.name) private readonly sites: Model<ExecSite>,
    @InjectModel(Project.name) private readonly projects: Model<Project>,
    private readonly catalog: ExecCatalogService,
    private readonly scope: ExecScopeService,
    private readonly boq: ExecBoqService,
    private readonly cost: ExecCostService,
    private readonly po: ExecPoService,
    private readonly loans: ExecLoansService,
    private readonly counters: CounterService,
    private readonly tx: TxService,
    private readonly notifications: NotificationsService,
    private readonly users: UsersService,
    private readonly audit: AuditService,
  ) {}

  // ---------------------------------------------------------------- raising

  /**
   * Only a supervisor assigned to a site can raise requests for it, only for items in its approved BOQ, and never beyond
   * the BOQ: held at the site + everything still pending + this request may not exceed the item's BOQ quantity.
   */
  async create(eid: string, actor: AuthUser, dto: { projectId: string; lines: Array<{ itemId: string; qty: number; notes?: string; image?: { key: string; name: string } }> }) {
    const project = await this.projects.findOne({ _id: oid(dto.projectId), enterpriseId: oid(eid) }).lean();
    if (!project) throw new NotFoundException('Project not found');
    const site = await this.catalog.siteFor(eid, project._id);
    if (!site || !supervises(site, actor.sub)) throw new ForbiddenException('Only a site supervisor of this project can raise material requests');
    // level 1 is the site's project manager - without one the request would wait for nobody
    if (!site.managerId) throw new BadRequestException(`${project.name} has no project manager assigned, so nobody can approve its requests. Ask an administrator to assign one in Sites & stock.`);
    if (!(await this.users.isActive(eid, site.managerId))) throw new BadRequestException(`The project manager of ${project.name} is no longer active. Ask an administrator to assign a new one in Sites & stock.`);
    const ids = dto.lines.map((l) => l.itemId);
    if (new Set(ids).size !== ids.length) throw new BadRequestException('Each item can appear only once per request');
    const items = await this.items.find({ _id: { $in: ids.map(oid) }, enterpriseId: oid(eid), active: true }).lean();
    if (items.length !== ids.length) throw new BadRequestException('One or more items were not found');
    const byId = new Map(items.map((i) => [String(i._id), i]));

    const boq = await this.boq.approved(eid, project._id);
    // before the BOQ is approved, requests are allowed only when the setting says so - and then nothing is checked against a BOQ
    if (!boq && !(await this.boq.settings(eid)).allowRequestsWithoutBoq) throw new BadRequestException('This site has no approved BOQ yet - requests can be raised once it is approved');
    const usage = boq ? await this.boq.usage(eid, project._id) : new Map<string, { used: number }>();
    const flagPercent = await this.boq.flagPercent(eid, project._id);
    const positions = new Map<string, ReturnType<ExecBoqService['position']>>();
    for (const l of boq ? dto.lines : []) {
      const it = byId.get(l.itemId)!;
      const bl = boq!.lines.find((x) => x.kind === 'material' && x.itemId && eq(x.itemId, it._id));
      if (!bl) throw new BadRequestException(`${it.name} is not in the BOQ - request a BOQ change to add it first`);
      const pos = this.boq.position(bl.qty, usage.get(l.itemId)?.used ?? 0, l.qty, flagPercent);
      if (pos.afterThis > bl.qty + 1e-9) throw new BadRequestException(`${it.name}: BOQ ${bl.qty} ${it.unit}, already used ${pos.used} (held + pending) - only ${Math.max(0, pos.remaining)} can still be requested. Raise a BOQ change for more.`);
      positions.set(l.itemId, pos);
    }

    const number = await this.counters.next(oid(eid), 'EXEC_REQUEST');
    const req = await this.requests.create({
      enterpriseId: oid(eid), number, projectId: project._id, projectName: project.name, requestedBy: oid(actor.sub),
      lines: dto.lines.map((l) => {
        const p = positions.get(l.itemId);
        return { itemId: oid(l.itemId), itemName: byId.get(l.itemId)!.name, unit: byId.get(l.itemId)!.unit, qty: l.qty, notes: l.notes, image: l.image ?? null, status: 'created', boq: p ? { boqQty: p.boqQty, usedBefore: p.used, usagePercent: p.usagePercent, flagged: p.flagged } : undefined };
      }),
      history: [historyEntry(actor, 'created', `Raised request for ${project.name}`, undefined, { lines: dto.lines.map((l) => ({ item: byId.get(l.itemId)!.name, qty: l.qty, unit: byId.get(l.itemId)!.unit })) })],
    });
    const flagged = [...positions.values()].some((p) => p.flagged);
    await this.notifications.notify(eid, [site.managerId], { type: 'execution.request_created', title: `Site request #${number} from ${project.name} needs your approval${flagged ? ' (BOQ usage flagged)' : ''}`, body: `${actor.name} asked for ${dto.lines.length} item(s)`, link: `/execution/requests/${req._id}` });
    this.audit.record(actor, 'execution.request_created', 'exec_request', req._id, { number, project: project.name });
    return req;
  }

  private async load(eid: string, id: string, session?: ClientSession) {
    const r = await this.requests.findOne({ _id: oid(id), enterpriseId: oid(eid) }).session(session ?? null);
    if (!r) throw new NotFoundException('Request not found');
    return r;
  }
  private lineOf(r: ExecRequest, lineId: string) {
    const l = r.lines.find((x) => String(x._id) === lineId);
    if (!l) throw new NotFoundException('Line not found');
    return l;
  }

  async cancelLine(eid: string, actor: AuthUser, id: string, lineId: string) {
    const r = await this.load(eid, id);
    if (!eq(r.requestedBy, actor.sub)) throw new ForbiddenException('Only the requester can cancel');
    const l = this.lineOf(r, lineId);
    if (!['created', 'pm_approved'].includes(l.status)) throw new BadRequestException('Only a line still waiting for approval can be cancelled');
    l.status = 'cancelled';
    l.cancelledBy = oid(actor.sub);
    l.cancelledAt = new Date();
    r.history.push(historyEntry(actor, 'cancelled', `Cancelled ${l.itemName} (${l.qty} ${l.unit})`));
    await r.save();
    return r;
  }

  // ---------------------------------------------------------------- level 1: project manager of the site

  /** The site's project manager approves (optionally less) or rejects lines - whatever channel they will later come through. */
  async pmDecide(eid: string, actor: AuthUser, id: string, decisions: PmDecision[]) {
    const r = await this.load(eid, id);
    const site = await this.catalog.siteFor(eid, r.projectId);
    if (!site?.managerId || !eq(site.managerId, actor.sub)) throw new ForbiddenException(`Only the project manager of ${r.projectName} can approve its requests`);
    notSelf(actor, r.requestedBy, 'request');
    if (!decisions.length) throw new BadRequestException('Decide at least one line');
    const ok: string[] = [], no: string[] = [];
    for (const d of decisions) {
      const l = this.lineOf(r, d.lineId);
      if (l.status !== 'created') throw new BadRequestException(`${l.itemName} is not waiting for the project manager`);
      if (d.approve) {
        const qty = d.qty ?? l.qty;
        if (!(qty > 0) || qty > l.qty + 1e-9) throw new BadRequestException(`Approve between 0 and ${l.qty} ${l.unit} of ${l.itemName}`);
        Object.assign(l, { status: 'pm_approved', pmQty: r4(qty), pmApprovedBy: oid(actor.sub), pmApprovedAt: new Date(), pmNote: d.note });
        r.history.push(historyEntry(actor, 'pm_approved', `Project manager approved ${qty}${qty < l.qty ? ` of ${l.qty}` : ''} ${l.unit} ${l.itemName}`, d.note, { item: l.itemName, qty, requested: l.qty }));
        ok.push(l.itemName);
      } else {
        Object.assign(l, { status: 'rejected', rejectionReason: d.note, processedBy: oid(actor.sub), processedAt: new Date() });
        r.history.push(historyEntry(actor, 'rejected', `Project manager rejected ${l.itemName}`, d.note));
        no.push(l.itemName);
      }
    }
    await r.save();
    if (ok.length) await this.scope.notifyProcurement(eid, r.projectId, { type: 'execution.request_pm_approved', title: `Request #${r.number} from ${r.projectName} is ready for procurement`, body: ok.join(', '), link: `/execution/requests/${r._id}` }, actor.sub);
    if (no.length) await this.notifications.notify(eid, [r.requestedBy], { type: 'execution.line_rejected', title: `Not approved: ${no.join(', ')}`, body: `Request #${r.number}`, link: `/execution/requests/${r._id}` });
    this.audit.record(actor, 'execution.request_pm_decided', 'exec_request', r._id, { number: r.number, approved: ok.length, rejected: no.length });
    return r;
  }

  // ---------------------------------------------------------------- level 2: procurement (approves + decides how)

  private async procurementChecks(eid: string, actor: AuthUser, r: ExecRequest, l: { pmApprovedBy?: Types.ObjectId }) {
    await this.scope.assertProcurementOf(eid, actor, r.projectId, r.projectName, 'decide this request');
    notSelf(actor, r.requestedBy, 'request');
    // the same person may be both the project manager and the procurement manager: they approve at each level, the only bar is approving a request they raised themselves
  }

  async rejectLine(eid: string, actor: AuthUser, id: string, lineId: string, reason?: string) {
    const r = await this.load(eid, id);
    const l = this.lineOf(r, lineId);
    if (l.status !== 'pm_approved') throw new BadRequestException(l.status === 'created' ? 'The project manager has to decide first' : 'This line has already been decided');
    await this.procurementChecks(eid, actor, r, l);
    Object.assign(l, { status: 'rejected', rejectionReason: reason, processedBy: oid(actor.sub), processedAt: new Date() });
    r.history.push(historyEntry(actor, 'rejected', `Procurement rejected ${l.itemName} (${l.pmQty ?? l.qty} ${l.unit})`, reason));
    await r.save();
    await this.notifications.notify(eid, [r.requestedBy], { type: 'execution.line_rejected', title: `${l.itemName} was not approved`, body: reason ?? `Request #${r.number}`, link: `/execution/requests/${r._id}` });
    this.audit.record(actor, 'execution.line_rejected', 'exec_request', r._id, { number: r.number, item: l.itemName });
    return r;
  }

  /** Quantity of an item already promised (not yet received) from the store / from a given site. */
  private async promised(eid: string, itemId: Types.ObjectId, kind: 'store' | 'site', fromSiteId?: Types.ObjectId, session?: ClientSession, storeId?: Types.ObjectId) {
    const rows = await this.fulfilments.find({ enterpriseId: oid(eid), itemId, kind, status: { $in: ['awaiting_provider', 'created', 'dispatched'] }, ...(fromSiteId ? { fromSiteId } : {}), ...(storeId ? { storeId } : {}) }).session(session ?? null).lean();
    return r4(rows.reduce((a, f) => a + (f.qty - f.received - (f.closedQty ?? 0)), 0));
  }

  /**
   * Procurement approves the line by deciding how it is provided: from the store, from other sites (permanent or on loan
   * - the providing site's project manager then approves), bought locally by the site, or on a PO to a vendor (with its
   * price). Can be called again for quantity a providing site refused or a vendor never delivered.
   */
  async allocate(eid: string, actor: AuthUser, id: string, lineId: string, a: AllocationInput) {
    return this.tx.run(async (session) => {
      const r = await this.load(eid, id, session);
      const line = this.lineOf(r, lineId);
      if (line.status === 'created') throw new BadRequestException('The project manager has to approve this line first');
      if (!['pm_approved', 'approved'].includes(line.status)) throw new BadRequestException('This line has already been decided');
      await this.procurementChecks(eid, actor, r, line);
      const existing = await this.fulfilments.find({ requestId: r._id, lineId: line._id }).session(session ?? null).lean();
      const open = unallocatedOf(line, existing);
      // the store(s) that provide the line are procurement's decision; a bare quantity means the only / default store
      const fromStores: Array<{ storeId: Types.ObjectId; qty: number; name: string }> = [];
      const asked = (a.stores ?? []).filter((x) => x.qty > 0);
      if (new Set(asked.map((x) => x.storeId)).size !== asked.length) throw new BadRequestException('List each store only once');
      for (const x of asked) {
        const st = await this.scope.storeOrFail(eid, x.storeId);
        fromStores.push({ storeId: st._id, qty: r4(x.qty), name: st.name });
      }
      if ((a.fromStore ?? 0) > 0) {
        const open = await this.catalog.stores.find({ enterpriseId: oid(eid), active: true }).select('_id').limit(2).lean();
        if (open.length > 1) throw new BadRequestException('Choose which store provides this');
        const st = await this.scope.defaultStore(eid);
        const at = fromStores.find((x) => eq(x.storeId, st._id));
        if (at) at.qty = r4(at.qty + a.fromStore!); else fromStores.push({ storeId: st._id, qty: r4(a.fromStore!), name: st.name });
      }
      const store = r4(fromStores.reduce((x, y) => x + y.qty, 0));
      const local = r4(a.localPurchase ?? 0), buy = r4(a.purchase ?? 0);
      const borrow = (a.siteToSite ?? []).filter((s) => s.qty > 0);
      const total = r4(store + local + buy + borrow.reduce((x, s) => x + s.qty, 0));
      if ([store, local, buy].some((n) => n < 0)) throw new BadRequestException('Quantities cannot be negative');
      if (total <= 0) throw new BadRequestException('Allocate some quantity, or reject the line');
      if (total > open + 1e-9) throw new BadRequestException(`Only ${open} ${line.unit} of ${line.itemName} is approved and not yet allocated`);
      if (new Set(borrow.map((s) => s.siteId)).size !== borrow.length) throw new BadRequestException('List each source site only once');

      const item = await this.items.findById(line.itemId).session(session ?? null);
      if (!item) throw new NotFoundException('Item not found');
      for (const fs of fromStores) {
        const free = r4((await this.catalog.storeHolds(eid, fs.storeId, item._id)) - (await this.promised(eid, item._id, 'store', undefined, session, fs.storeId)));
        if (fs.qty > free + 1e-9) throw new BadRequestException(`Only ${Math.max(0, free)} ${item.unit} of ${item.name} is free in ${fs.name}`);
      }
      if (buy > 0) {
        if (!a.vendorId) throw new BadRequestException('Choose the vendor for the purchase');
        if (a.rate === undefined || !(a.rate >= 0)) throw new BadRequestException('A purchase order needs the price per unit');
      }
      const sources: Array<{ siteId: Types.ObjectId; siteName: string; qty: number; transferType: 'permanent' | 'loan' }> = [];
      for (const s of borrow) {
        if (eq(s.siteId, r.projectId)) throw new BadRequestException('A site cannot provide to itself');
        const p = await this.projects.findOne({ _id: oid(s.siteId), enterpriseId: oid(eid) }).select('name').lean();
        if (!p) throw new BadRequestException('Unknown source site');
        const held = await this.catalog.siteHolds(eid, p._id, line.itemId);
        const free = r4(held - (await this.promised(eid, line.itemId, 'site', p._id, session)));
        if (s.qty > free + 1e-9) throw new BadRequestException(`${p.name} can only spare ${free} ${item.unit}`);
        sources.push({ siteId: p._id, siteName: p.name, qty: s.qty, transferType: s.transferType === 'loan' ? 'loan' : 'permanent' });
      }

      const base = { history: [historyEntry(actor, 'created', 'Allocated by procurement')], enterpriseId: oid(eid), requestId: r._id, lineId: line._id, requestNumber: r.number, projectId: r.projectId, projectName: r.projectName, itemId: line.itemId, itemName: line.itemName, unit: line.unit };
      for (const fs of fromStores) await this.fulfilments.create([{ ...base, kind: 'store', qty: fs.qty, storeId: fs.storeId, storeName: fs.name, status: 'created' }], { session });
      if (local > 0) await this.fulfilments.create([{ ...base, kind: 'local', qty: local, status: 'created' }], { session });
      for (const s of sources) await this.fulfilments.create([{ ...base, kind: 'site', qty: s.qty, fromSiteId: s.siteId, fromSiteName: s.siteName, transferType: s.transferType, status: 'awaiting_provider' }], { session });
      let vendorName: string | undefined;
      let poId: Types.ObjectId | null = null;
      if (buy > 0) {
        const [f] = await this.fulfilments.create([{ ...base, kind: 'purchase', qty: buy, status: 'created' }], { session });
        const made = await this.po.createForRequestLine(eid, actor, { vendorId: a.vendorId!, projectId: r.projectId, projectName: r.projectName, requestId: r._id, requestNumber: r.number, lineId: line._id, itemId: line.itemId, itemName: line.itemName, unit: line.unit, qty: buy, rate: a.rate!, gstPercent: a.gstPercent, fulfilmentId: f._id, expectedDate: a.expectedDate }, session);
        await this.fulfilments.updateOne({ _id: f._id }, { $set: { poId: made.po._id, poLineId: made.po.lines[0]._id } }, { session });
        vendorName = made.vendorName;
        poId = made.po._id;
      }
      const prev = line.allocation ?? { fromStore: 0, localPurchase: 0, purchase: 0, siteToSite: [] };
      line.allocation = {
        fromStore: r4((prev.fromStore ?? 0) + store), localPurchase: r4((prev.localPurchase ?? 0) + local), purchase: r4((prev.purchase ?? 0) + buy),
        vendorId: buy > 0 ? oid(a.vendorId!) : prev.vendorId ?? null, vendorName: vendorName ?? prev.vendorName, poId: poId ?? prev.poId ?? null,
        siteToSite: [...(prev.siteToSite ?? []), ...sources],
      } as any;
      Object.assign(line, { status: 'approved', processedBy: oid(actor.sub), processedAt: new Date() });
      const parts = [...fromStores.map((x) => `${x.qty} from ${x.name}`), ...sources.map((x) => `${x.qty} from ${x.siteName}${x.transferType === 'loan' ? ' (loan)' : ''}`), local > 0 && `${local} bought locally`, buy > 0 && `${buy} on a PO to ${vendorName}`].filter(Boolean);
      r.history.push(historyEntry(actor, 'approved', `Procurement approved ${total} ${line.unit} ${line.itemName}: ${parts.join(', ')}`, undefined, { item: line.itemName, store, local, purchase: buy, vendor: vendorName, sites: sources.map((x) => ({ site: x.siteName, qty: x.qty, type: x.transferType })) }));
      await r.save({ session: session ?? undefined });

      await this.notifications.notify(eid, [r.requestedBy], { type: 'execution.line_approved', title: `${line.itemName} approved for ${r.projectName}`, body: `Request #${r.number}: ${parts.join(', ')}`, link: `/execution/requests/${r._id}` });
      for (const fs of fromStores) await this.scope.notifyStore(eid, fs.storeId, { type: 'execution.dispatch_needed', title: `Dispatch ${fs.qty} ${line.unit} ${line.itemName} from ${fs.name} to ${r.projectName}`, body: `Request #${r.number}`, link: '/execution/dispatches' }, actor.sub);
      for (const s of sources) {
        const from = await this.catalog.siteFor(eid, s.siteId);
        await this.notifications.notify(eid, [from?.managerId], { type: 'execution.transfer_approval', title: `Approve giving ${s.qty} ${line.unit} ${line.itemName} to ${r.projectName}${s.transferType === 'loan' ? ' on loan' : ''}`, body: `Request #${r.number}`, link: '/execution/transfers' });
      }
      this.audit.record(actor, 'execution.line_allocated', 'exec_request', r._id, { number: r.number, item: line.itemName, store, local, buy, sites: sources.length });
      return r;
    });
  }

  /** Procurement will not provide the rest of an approved line (nothing left to allocate is wanted). */
  async shortClose(eid: string, actor: AuthUser, id: string, lineId: string, reason?: string) {
    const r = await this.load(eid, id);
    const l = this.lineOf(r, lineId);
    await this.scope.assertProcurementOf(eid, actor, r.projectId, r.projectName, 'close the rest of this request short');
    if (l.status !== 'approved') throw new BadRequestException('Only an approved line can be closed short');
    const fs = await this.fulfilments.find({ requestId: r._id, lineId: l._id }).lean();
    const open = unallocatedOf(l, fs);
    if (open <= 1e-9) throw new BadRequestException('Everything approved on this line is already allocated');
    l.shortClosedQty = r4((l.shortClosedQty ?? 0) + open);
    l.shortClosedReason = reason;
    r.history.push(historyEntry(actor, 'short_closed', `${open} ${l.unit} ${l.itemName} will not be provided`, reason));
    await r.save();
    await refreshLine(this.requests, this.fulfilments, r._id, l._id);
    return this.load(eid, id);
  }

  // ---------------------------------------------------------------- providing site's approval of a transfer

  async decideTransfer(eid: string, actor: AuthUser, fulfilmentId: string, approve: boolean, note?: string) {
    const f = await this.fulfilments.findOne({ _id: oid(fulfilmentId), enterpriseId: oid(eid) });
    if (!f) throw new NotFoundException('Transfer not found');
    if (f.kind !== 'site' || f.status !== 'awaiting_provider') throw new BadRequestException('This transfer is not waiting for approval');
    const from = await this.catalog.siteFor(eid, f.fromSiteId!);
    if (!from?.managerId || !eq(from.managerId, actor.sub)) throw new ForbiddenException(`Only the project manager of ${f.fromSiteName} can approve giving its material`);
    f.status = approve ? 'created' : 'cancelled';
    Object.assign(f, { providerDecidedBy: oid(actor.sub), providerDecidedAt: new Date(), providerNote: note });
    f.history.push(historyEntry(actor, approve ? 'approved' : 'rejected', approve ? `${f.fromSiteName} agreed to provide ${f.qty} ${f.unit}${f.transferType === 'loan' ? ' on loan' : ''}` : `${f.fromSiteName} refused`, note));
    await f.save();
    await this.requests.updateOne({ _id: f.requestId }, { $push: { history: historyEntry(actor, approve ? 'transfer_approved' : 'transfer_rejected', `${f.fromSiteName} ${approve ? 'approved' : 'refused'} ${f.qty} ${f.unit} ${f.itemName}${f.transferType === 'loan' ? ' (loan)' : ''}`, note) } });
    if (approve) {
      await this.notifications.notify(eid, from.supervisorIds ?? [], { type: 'execution.dispatch_needed', title: `Send ${f.qty} ${f.unit} ${f.itemName} to ${f.projectName}`, body: `Request #${f.requestNumber}`, link: '/execution/dispatches' });
    } else {
      await refreshLine(this.requests, this.fulfilments, f.requestId, f.lineId);
      await this.scope.notifyProcurement(eid, f.projectId, { type: 'execution.transfer_rejected', title: `${f.fromSiteName} will not provide ${f.qty} ${f.unit} ${f.itemName}`, body: `Request #${f.requestNumber} - allocate it another way`, link: `/execution/requests/${f.requestId}` }, actor.sub);
    }
    this.audit.record(actor, `execution.transfer_${approve ? 'approved' : 'rejected'}`, 'exec_fulfilment', f._id, { qty: f.qty });
    return f;
  }

  // ---------------------------------------------------------------- dispatch & receipt

  /** Store keeper (store channel) or the providing site's supervisor (site channel) sends the goods. */
  async dispatch(eid: string, actor: AuthUser, fulfilmentId: string) {
    const f = await this.fulfilments.findOne({ _id: oid(fulfilmentId), enterpriseId: oid(eid) });
    if (!f) throw new NotFoundException('Not found');
    if (!['store', 'site'].includes(f.kind)) throw new BadRequestException('Only store and site transfers are dispatched');
    if (f.status === 'awaiting_provider') throw new BadRequestException(`${f.fromSiteName}'s project manager has not approved this transfer yet`);
    if (f.status !== 'created') throw new BadRequestException('Already dispatched');
    if (f.kind === 'store') {
      await this.scope.assertManagesStore(eid, actor, f.storeId ?? (await this.scope.defaultStore(eid))._id, 'dispatch from it');
    } else {
      const from = await this.catalog.siteFor(eid, f.fromSiteId!);
      if (!supervises(from, actor.sub)) throw new ForbiddenException('Only a supervisor of the providing site can dispatch this');
    }
    f.status = 'dispatched';
    f.dispatchedBy = oid(actor.sub);
    f.dispatchedAt = new Date();
    const from = f.kind === 'store' ? f.storeName ?? 'the store' : f.fromSiteName;
    f.history.push(historyEntry(actor, 'dispatched', `Dispatched ${f.qty} ${f.unit} from ${from}`));
    await f.save();
    await this.requests.updateOne({ _id: f.requestId }, { $push: { history: historyEntry(actor, 'dispatched', `Dispatched ${f.qty} ${f.unit} ${f.itemName} from ${from}`, undefined, { item: f.itemName, qty: f.qty, from }) } });
    const r = await this.requests.findById(f.requestId).lean();
    await this.notifications.notify(eid, [r?.requestedBy], { type: 'execution.dispatched', title: `${f.itemName} is on its way to ${f.projectName}`, body: `${f.qty} ${f.unit} from ${from}`, link: `/execution/requests/${f.requestId}` });
    this.audit.record(actor, 'execution.dispatched', 'exec_fulfilment', f._id, { qty: f.qty, from: f.kind });
    return f;
  }

  /**
   * The site's supervisors (or whoever raised the request) book what actually arrived, channel by channel and in as many instalments as it takes.
   * Stock moves now and its cost is booked to the project: store issues at the store's average cost, transfers at the
   * providing site's average cost (credited to it), local purchases at the bill amount, PO deliveries at the PO price.
   */
  async receive(eid: string, actor: AuthUser, id: string, lineId: string, input: ReceiveInput) {
    return this.tx.run(async (session) => {
      const r = await this.load(eid, id, session);
      if (!eq(r.requestedBy, actor.sub) && !supervises(await this.catalog.siteFor(eid, r.projectId), actor.sub)) throw new ForbiddenException('Only a supervisor of this site can book receipts');
      const line = this.lineOf(r, lineId);
      if (line.status !== 'approved') throw new BadRequestException('Nothing is awaiting receipt on this line');
      const fs = await this.fulfilments.find({ enterpriseId: oid(eid), requestId: r._id, lineId: line._id, status: { $nin: ['cancelled', 'awaiting_provider'] } }).session(session ?? null);
      const grn = { challanNo: input.challanNo, challan: input.challan ?? null };

      const book = async (f: ExecFulfilment & { _id: Types.ObjectId; save: (o?: any) => Promise<any> }, qty: number) => {
        if (qty <= 0) return 0;
        if (['store', 'site'].includes(f.kind) && f.status !== 'dispatched' && f.status !== 'received') throw new BadRequestException(`${f.kind === 'store' ? f.storeName ?? 'The store' : f.fromSiteName} has not dispatched ${f.itemName} yet`);
        const due = r4(f.qty - f.received - (f.closedQty ?? 0));
        if (qty > due + 1e-9) throw new BadRequestException(`Only ${due} ${f.unit} is still due on that channel`);
        const ref = { refType: 'exec_request', refId: r._id, refNumber: r.number, actor };
        const ledger = { projectId: r.projectId, category: 'material' as const, itemId: f.itemId, description: f.itemName, refType: 'exec_request', refId: r._id, refNumber: r.number };
        let amount = 0;
        let bill: any = null;
        let channel = '';
        if (f.kind === 'store') {
          const out = await this.catalog.addStoreStock(eid, f.itemId, -qty, session, { ...ref, type: 'issued_to_site', counterparty: r.projectName }, undefined, f.storeId);
          amount = r2(-out.movedAt.valueDelta);
          const storeName = f.storeName ?? out.storeName ?? 'Central store';
          await this.catalog.addSiteStock(eid, r.projectId, f.itemId, qty, session, { ...ref, type: 'receipt_from_store', counterparty: storeName }, amount / qty);
          await this.cost.book(eid, { ...ledger, source: 'store_issue', qty, unitCost: amount / qty, amount, counterparty: storeName }, actor, session);
          channel = storeName;
        } else if (f.kind === 'site') {
          const loan = f.transferType === 'loan';
          const out = await this.catalog.addSiteStock(eid, f.fromSiteId!, f.itemId, -qty, session, { ...ref, type: loan ? 'lent_to_site' : 'transferred_to_site', counterparty: r.projectName });
          amount = r2(-out.movedAt.valueDelta);
          await this.catalog.addSiteStock(eid, r.projectId, f.itemId, qty, session, { ...ref, type: loan ? 'borrowed_from_site' : 'transferred_from_site', counterparty: f.fromSiteName }, amount / qty);
          await this.cost.book(eid, { ...ledger, projectId: f.fromSiteId!, source: loan ? 'loan_out' : 'site_transfer_out', qty: -qty, unitCost: amount / qty, amount: -amount, counterparty: r.projectName }, actor, session);
          await this.cost.book(eid, { ...ledger, source: loan ? 'loan_in' : 'site_transfer_in', qty, unitCost: amount / qty, amount, counterparty: f.fromSiteName }, actor, session);
          if (loan) await this.loans.record(eid, actor, { fulfilmentId: f._id, requestId: r._id, requestNumber: r.number, fromProjectId: f.fromSiteId!, fromName: f.fromSiteName, toProjectId: r.projectId, toName: r.projectName, itemId: f.itemId, itemName: f.itemName, unit: f.unit, qty, amount }, session);
          channel = `${f.fromSiteName}${loan ? ' (loan)' : ''}`;
        } else if (f.kind === 'local') {
          if (input.localAmount === undefined || !(input.localAmount >= 0)) throw new BadRequestException('Enter the bill amount of the local purchase');
          if (!input.localBill) throw new BadRequestException('Attach the bill of the local purchase');
          amount = r2(input.localAmount);
          bill = input.localBill;
          await this.catalog.addSiteStock(eid, r.projectId, f.itemId, qty, session, { ...ref, type: 'local_purchase', counterparty: 'Bought locally' }, amount / qty);
          await this.cost.book(eid, { ...ledger, source: 'local_purchase', qty, unitCost: amount / qty, amount, counterparty: 'Local purchase' }, actor, session);
          channel = 'a local purchase';
        } else {
          let rate = 0;
          let vendor = line.allocation?.vendorName;
          if (f.poId && f.poLineId) {
            const got = await this.po.recordSiteReceipt(eid, actor, f.poId, f.poLineId, qty, grn, session);
            rate = got.rate;
            vendor = got.vendorName;
          } else if (f.purchaseId && f.received + qty >= f.qty - 1e-9) {
            // legacy single-item purchase (before POs had prices)
            await this.purchases.updateOne({ _id: f.purchaseId }, { $set: { status: 'received', receivedBy: oid(actor.sub), receivedAt: new Date() }, $push: { history: historyEntry(actor, 'received', `Delivered to ${r.projectName}: ${f.qty} ${f.unit}`) } }, { session });
          }
          amount = r2(qty * rate);
          await this.catalog.addSiteStock(eid, r.projectId, f.itemId, qty, session, { ...ref, type: 'vendor_purchase', counterparty: vendor }, rate);
          await this.cost.book(eid, { ...ledger, source: 'vendor_purchase', qty, unitCost: rate, amount, counterparty: vendor }, actor, session);
          channel = vendor ? `the PO to ${vendor}` : 'the vendor purchase';
        }
        f.received = r4(f.received + qty);
        f.receipts.push({ at: new Date(), qty, by: oid(actor.sub), byName: actor.name, unitCost: r4(amount / qty), amount, bill, challanNo: input.challanNo, challan: input.challan ?? null } as any);
        if (f.received + (f.closedQty ?? 0) >= f.qty - 1e-9) f.status = 'received';
        f.receivedBy = oid(actor.sub);
        f.receivedAt = new Date();
        f.history.push(historyEntry(actor, 'received', `Received ${qty} ${f.unit} from ${channel}${f.status === 'received' ? ' - complete' : ` (${f.received} of ${f.qty})`}`));
        await f.save({ session: session ?? undefined });
        r.history.push(historyEntry(actor, 'received', `Received ${qty} ${f.unit} ${f.itemName} from ${channel}${f.status === 'received' ? ' - this channel is complete' : ` (${f.received} of ${f.qty})`}`, undefined, { item: f.itemName, qty, channel: f.kind, challanNo: input.challanNo }));
        return qty;
      };
      const pick = (kind: string, siteId?: string) => fs.find((f) => f.kind === kind && f.status !== 'received' && (!siteId || String(f.fromSiteId) === siteId)) ?? fs.find((f) => f.kind === kind && (!siteId || String(f.fromSiteId) === siteId));
      let total = 0;
      for (const s of input.stores ?? []) {
        if (!(s.qty > 0)) continue;
        const f = fs.find((x) => x.kind === 'store' && x.status !== 'received' && String(x.storeId) === s.storeId) ?? fs.find((x) => x.kind === 'store' && String(x.storeId) === s.storeId);
        if (!f) throw new BadRequestException('That store is not providing this line');
        total += await book(f as any, s.qty);
      }
      let spread = r4(input.fromStore ?? 0);
      for (const f of fs.filter((x) => x.kind === 'store' && x.status === 'dispatched')) {
        if (spread <= 1e-9) break;
        const take = Math.min(spread, r4(f.qty - f.received - (f.closedQty ?? 0)));
        if (take > 1e-9) { total += await book(f as any, take); spread = r4(spread - take); }
      }
      if (spread > 1e-9) {
        const f = fs.find((x) => x.kind === 'store' && x.status !== 'received');
        if (!f) throw new BadRequestException('This line has no store issue to receive');
        total += await book(f as any, spread);
      }
      for (const [kind, qty] of [['local', input.localPurchase], ['purchase', input.purchase]] as const) {
        if (!qty || qty <= 0) continue;
        const f = pick(kind);
        if (!f) throw new BadRequestException(`This line has no ${kind === 'local' ? 'local purchase' : 'vendor purchase'} to receive`);
        total += await book(f as any, qty);
      }
      for (const s of input.siteToSite ?? []) {
        const f = pick('site', s.siteId);
        if (!f) throw new BadRequestException('That site is not providing this line (or has not approved yet)');
        total += await book(f as any, s.qty);
      }
      if (total <= 0) throw new BadRequestException('Enter what you received');
      await r.save({ session: session ?? undefined });
      await refreshLine(this.requests, this.fulfilments, r._id, line._id, session);
      this.audit.record(actor, 'execution.received', 'exec_request', r._id, { number: r.number, item: line.itemName, qty: total });
      return this.load(eid, id, session);
    });
  }

  // ---------------------------------------------------------------- queries

  /**
   * Which requests a person sees. Everyone sees what they raised; supervisors, project managers and procurement managers
   * see every request of the sites they have a part in (whatever its stage, so they can follow it through); sites asked to
   * give material see those requests; store managers see the requests their store has to serve. The blanket jobs see all.
   */
  private async scopeFilter(eid: string, actor: AuthUser) {
    const sc = await this.scope.scope(eid, actor);
    if (sc.all) return {};
    // whoever runs a store sees every request, so they can answer "do you have this?" and plan what is coming
    if (sc.stores.length) return {};
    const giving = sc.projects.length ? await this.fulfilments.find({ enterpriseId: oid(eid), kind: 'site', fromSiteId: { $in: sc.projects } }).select('requestId').lean() : [];
    const serving = sc.stores.length ? await this.fulfilments.find({ enterpriseId: oid(eid), kind: 'store', storeId: { $in: sc.stores } }).select('requestId').lean() : [];
    return { $or: [{ requestedBy: oid(actor.sub) }, { projectId: { $in: sc.projects } }, { _id: { $in: [...giving, ...serving].map((g) => g.requestId) } }] };
  }

  async list(eid: string, actor: AuthUser, q: { projectId?: string; status?: string; awaiting?: string; page?: number; limit?: number }) {
    const filter: any = { enterpriseId: oid(eid), ...(await this.scopeFilter(eid, actor)) };
    if (q.projectId) filter.projectId = oid(q.projectId);
    if (q.awaiting === 'pm') {
      filter.projectId = { $in: (await this.scope.scope(eid, actor)).managed };
      filter['lines.status'] = 'created';
    } else if (q.awaiting === 'procurement') {
      filter['lines.status'] = 'pm_approved';
      if (!actor.permissions.has(P.approveProcurement)) filter.projectId = { $in: (await this.scope.scope(eid, actor)).procured };
    }
    const all = await this.requests.find(filter).sort({ createdAt: -1 }).limit(1000).lean();
    let rows = all.map((r: any) => ({ ...r, id: String(r._id), _id: undefined, status: requestStatus(r.lines), flagged: r.lines.some((l: any) => l.boq?.flagged && ['created', 'pm_approved'].includes(l.status)), lines: r.lines.map((l: any) => ({ ...l, id: String(l._id), _id: undefined })) }));
    if (q.status) rows = rows.filter((r) => r.status === q.status);
    const page = q.page ?? 1, limit = Math.min(q.limit ?? 30, 100);
    const people = await this.users.refs(rows.map((r) => r.requestedBy));
    return { items: rows.slice((page - 1) * limit, page * limit).map((r) => ({ ...r, requestedByUser: people.get(String(r.requestedBy)) ?? null, requestedByName: people.get(String(r.requestedBy))?.name ?? null })), total: rows.length, page, limit };
  }

  /** Anyone who can see a request can read and write its discussion. */
  private async visible(eid: string, actor: AuthUser, id: string) {
    const r = await this.load(eid, id);
    const scope = await this.scopeFilter(eid, actor);
    if (Object.keys(scope).length && !(await this.requests.exists({ _id: r._id, ...scope }))) throw new ForbiddenException();
    return r;
  }

  async comments(eid: string, actor: AuthUser, id: string) {
    const r = await this.visible(eid, actor, id);
    const rows = await this.requestComments.find({ enterpriseId: oid(eid), requestId: r._id }).sort({ createdAt: 1 }).limit(1000).lean();
    return rows.map((c: any) => ({ id: String(c._id), parentId: c.parentId ? String(c.parentId) : null, replyToName: c.replyToName ?? null, authorId: String(c.authorId), authorName: c.authorName ?? null, body: c.body, createdAt: c.createdAt }));
  }

  /** A comment, or a reply to one. The people on the request are told: the requester, the site's three approvers, and whoever is replied to. */
  async addComment(eid: string, actor: AuthUser, id: string, body: string, parentId?: string) {
    const r = await this.visible(eid, actor, id);
    const text = body?.trim();
    if (!text) throw new BadRequestException('Write something first');
    let parent: any = null;
    if (parentId) {
      parent = await this.requestComments.findOne({ _id: oid(parentId), enterpriseId: oid(eid), requestId: r._id }).lean();
      if (!parent) throw new NotFoundException('The comment you are replying to no longer exists');
    }
    const c = await this.requestComments.create({
      enterpriseId: oid(eid), requestId: r._id, authorId: oid(actor.sub), authorName: actor.name, body: text,
      // a reply to a reply joins the same thread, still addressed to the person it answers
      parentId: parent ? parent.parentId ?? parent._id : null, replyToName: parent?.authorName,
    });
    const site = await this.catalog.siteFor(eid, r.projectId);
    const who = [r.requestedBy, ...(site?.supervisorIds ?? []), site?.managerId, site?.procurementManagerId, parent?.authorId].filter((x) => x && !eq(x, actor.sub));
    await this.notifications.notify(eid, who, { type: 'execution.request_comment', title: `${actor.name} ${parent ? 'replied on' : 'commented on'} site request #${r.number} (${r.projectName})`, body: text.slice(0, 200), link: `/execution/requests/${r._id}` });
    return { id: String(c._id), parentId: c.parentId ? String(c.parentId) : null, replyToName: c.replyToName ?? null, authorId: String(c.authorId), authorName: c.authorName ?? null, body: c.body, createdAt: (c as any).createdAt };
  }

  // ---------------------------------------------------------------- store availability

  /** Questions asked of stores on this request, the stores that can be asked, and what the viewer may do. */
  async storeQueries(eid: string, actor: AuthUser, id: string) {
    const r = await this.visible(eid, actor, id);
    const rows = await this.storeQueriesM.find({ enterpriseId: oid(eid), requestId: r._id }).sort({ createdAt: 1 }).lean();
    const canAsk = await this.scope.isProcurementOf(eid, actor, r.projectId);
    const stores = await this.stores.find({ enterpriseId: oid(eid), active: true }).sort({ name: 1 }).lean();
    const people = await this.users.refs(stores.map((x) => x.managerId));
    const held = rows.length ? await this.storeStock.find({ enterpriseId: oid(eid), $or: rows.map((q) => ({ storeId: q.storeId, itemId: q.itemId })) }).lean() : [];
    const qtyIn = (q: any) => held.find((h) => eq(h.storeId, q.storeId) && eq(h.itemId, q.itemId))?.qty ?? 0;
    const items = await Promise.all(rows.map(async (q: any) => ({
      id: String(q._id), lineId: String(q.lineId), itemName: q.itemName, unit: q.unit, qtyNeeded: q.qtyNeeded, storeId: String(q.storeId), storeName: q.storeName,
      askedByName: q.askedByName, askedAt: q.createdAt, note: q.note ?? null, status: q.status,
      answer: q.answer ?? null, answerQty: q.answerQty ?? null, answerNote: q.answerNote ?? null, answeredByName: q.answeredByName ?? null, answeredAt: q.answeredAt ?? null,
      // what the books say the store holds - a hint for whoever answers; only the store's own people see it
      systemQty: q.status === 'open' && (await this.scope.managesStore(eid, actor, q.storeId)) ? qtyIn(q) : null,
      canAnswer: q.status === 'open' && (await this.scope.managesStore(eid, actor, q.storeId)),
    })));
    return {
      items, canAsk,
      stores: canAsk ? stores.map((x) => ({ id: String(x._id), name: x.name, managerName: x.managerId ? people.get(String(x.managerId))?.name ?? null : null })) : [],
    };
  }

  /** Procurement (of this site) asks a store's manager whether an item of the request is available in that store. */
  async askStore(eid: string, actor: AuthUser, id: string, lineId: string, storeId: string, note?: string) {
    const r = await this.visible(eid, actor, id);
    await this.scope.assertProcurementOf(eid, actor, r.projectId, r.projectName, 'ask a store about this request');
    const line = this.lineOf(r, lineId);
    if (line.status !== 'pm_approved') throw new BadRequestException('A store can be asked while the line is waiting for procurement');
    const store = await this.stores.findOne({ _id: oid(storeId), enterpriseId: oid(eid), active: true }).lean();
    if (!store) throw new NotFoundException('Store not found');
    if (!store.managerId) throw new BadRequestException(`${store.name} has no manager yet, so nobody can answer. Assign one in Stores first.`);
    if (await this.storeQueriesM.exists({ enterpriseId: oid(eid), requestId: r._id, lineId: line._id, storeId: store._id, status: 'open' })) throw new ConflictException(`${store.name} has already been asked about ${line.itemName} and has not answered yet`);
    const q = await this.storeQueriesM.create({ enterpriseId: oid(eid), requestId: r._id, lineId: line._id, itemId: line.itemId, itemName: line.itemName, unit: line.unit, qtyNeeded: line.pmQty ?? line.qty, storeId: store._id, storeName: store.name, askedBy: oid(actor.sub), askedByName: actor.name, note: note?.trim() || undefined });
    r.history.push(historyEntry(actor, 'store_asked', `Asked ${store.name} whether ${line.itemName} is available`, note?.trim() || undefined, { item: line.itemName, store: store.name }));
    await r.save();
    await this.notifications.notify(eid, [store.managerId], { type: 'execution.store_question', title: `${actor.name} asks if ${line.itemName} is available in ${store.name}`, body: `Site request #${r.number} (${r.projectName}) - ${line.pmQty ?? line.qty} ${line.unit} needed${note?.trim() ? `. ${note.trim()}` : ''}`, link: `/execution/requests/${r._id}` });
    return { id: String(q._id) };
  }

  /** The store's manager answers: yes, only some, or no. */
  async answerStore(eid: string, actor: AuthUser, id: string, queryId: string, dto: { answer: 'available' | 'partial' | 'unavailable'; qty?: number; note?: string }) {
    const r = await this.visible(eid, actor, id);
    const q = await this.storeQueriesM.findOne({ _id: oid(queryId), enterpriseId: oid(eid), requestId: r._id });
    if (!q) throw new NotFoundException('Question not found');
    if (!(await this.scope.managesStore(eid, actor, q.storeId))) throw new ForbiddenException(`Only the manager of ${q.storeName ?? 'this store'} can answer`);
    if (q.status !== 'open') throw new ConflictException('This question has already been answered');
    if (dto.answer === 'partial' && !(dto.qty! > 0)) throw new BadRequestException('Say how much the store can give');
    if (dto.answer === 'partial' && q.qtyNeeded != null && dto.qty! >= q.qtyNeeded) throw new BadRequestException('That covers everything needed - answer "available" instead');
    const qty = dto.answer === 'unavailable' ? 0 : dto.answer === 'available' ? dto.qty ?? q.qtyNeeded : dto.qty;
    q.set({ status: 'answered', answer: dto.answer, answerQty: qty, answerNote: dto.note?.trim() || undefined, answeredBy: oid(actor.sub), answeredByName: actor.name, answeredAt: new Date() });
    await q.save();
    const what = dto.answer === 'available' ? `is available${qty != null ? ` (${qty} ${q.unit ?? ''})` : ''}` : dto.answer === 'partial' ? `only ${qty} ${q.unit ?? ''} is available` : 'is not available';
    r.history.push(historyEntry(actor, 'store_answered', `${q.storeName}: ${q.itemName} ${what}`, dto.note?.trim() || undefined, { item: q.itemName, store: q.storeName, answer: dto.answer, qty }));
    await r.save();
    await this.notifications.notify(eid, [q.askedBy], { type: 'execution.store_answer', title: `${q.storeName}: ${q.itemName} ${what}`, body: `Site request #${r.number} (${r.projectName})${dto.note?.trim() ? `. ${dto.note.trim()}` : ''}`, link: `/execution/requests/${r._id}` });
    return { ok: true };
  }

  /** Detail with each line's live BOQ position, so approvers see what is left before they decide. */
  async detail(eid: string, actor: AuthUser, id: string) {
    const r = await this.load(eid, id);
    const scope = await this.scopeFilter(eid, actor);
    if (Object.keys(scope).length) {
      const mine = await this.requests.exists({ _id: r._id, ...scope });
      if (!mine) throw new ForbiddenException();
    }
    const fs = await this.fulfilments.find({ enterpriseId: oid(eid), requestId: r._id }).sort({ createdAt: 1 }).lean();
    const site = await this.catalog.siteFor(eid, r.projectId);
    const people = await this.users.refs([r.requestedBy, ...(site?.supervisorIds ?? []), site?.managerId, site?.procurementManagerId, ...r.lines.flatMap((l) => [l.processedBy, l.cancelledBy, l.pmApprovedBy]), ...fs.flatMap((f) => [f.dispatchedBy, f.receivedBy, f.providerDecidedBy])]);
    const nm = (x: any) => (x ? people.get(String(x))?.name ?? null : null);
    const boq = await this.boq.approved(eid, r.projectId);
    const usage = await this.boq.usage(eid, r.projectId);
    const flagPercent = await this.boq.flagPercent(eid, r.projectId);
    const json: any = r.toJSON();
    const procurement = await this.scope.isProcurementOf(eid, actor, r.projectId);
    const sc = await this.scope.scope(eid, actor);
    const stores = new Map((await this.catalog.stores.find({ enterpriseId: oid(eid) }).select('name managerId').lean()).map((x) => [String(x._id), x]));
    const canDispatch = async (f: any) => {
      if (f.status !== 'created') return false;
      if (f.kind === 'store') return this.scope.managesStore(eid, actor, f.storeId);
      return !!f.fromSiteId && sc.supervised.some((p) => eq(p, f.fromSiteId));
    };
    const canDispatchById = new Map<string, boolean>();
    for (const f of fs) canDispatchById.set(String(f._id), await canDispatch(f));
    return {
      ...json, status: requestStatus(r.lines), requestedByName: nm(r.requestedBy), supervisorName: (site?.supervisorIds ?? []).map(nm).filter(Boolean).join(', ') || null, managerName: nm(site?.managerId), managerId: site?.managerId ? String(site.managerId) : null,
      procurementManagerName: nm(site?.procurementManagerId), procurementManagerId: site?.procurementManagerId ? String(site.procurementManagerId) : null,
      // what this person may do with the request, so screens show actions only to the people who can use them
      can: { pmDecide: !!site?.managerId && eq(site.managerId, actor.sub) && !eq(r.requestedBy, actor.sub), procurementDecide: procurement && !eq(r.requestedBy, actor.sub), receive: eq(r.requestedBy, actor.sub) || supervises(site, actor.sub), cancel: eq(r.requestedBy, actor.sub) },
      lines: json.lines.map((l: any) => {
        const bl = boq?.lines.find((x) => x.kind === 'material' && x.itemId && eq(x.itemId, l.itemId));
        const lfs = fs.filter((f) => String(f.lineId) === String(l.id));
        const used = usage.get(String(l.itemId))?.used ?? 0;
        return {
          ...l, processedByName: nm(l.processedBy), cancelledByName: nm(l.cancelledBy), pmApprovedByName: nm(l.pmApprovedBy),
          unallocated: ['pm_approved', 'approved'].includes(l.status) ? unallocatedOf(l, lfs) : 0,
          // "used" already includes this line while it is pending, so remaining is what is left after it
          boqNow: bl ? this.boq.position(bl.qty, used, 0, flagPercent) : null,
          fulfilments: lfs.map((f: any) => ({ ...f, id: String(f._id), _id: undefined, storeName: f.kind === 'store' ? f.storeName ?? (f.storeId ? stores.get(String(f.storeId))?.name : null) ?? 'Central store' : undefined, canDispatch: canDispatchById.get(String(f._id)) ?? false, dispatchedByName: nm(f.dispatchedBy), receivedByName: nm(f.receivedBy), providerDecidedByName: nm(f.providerDecidedBy) })),
        };
      }),
    };
  }

  /** Transfers waiting for this person's approval as the project manager of the providing site. */
  async transferQueue(eid: string, actor: AuthUser) {
    const managed = (await this.scope.scope(eid, actor)).managed;
    const rows = await this.fulfilments.find({ enterpriseId: oid(eid), kind: 'site', status: 'awaiting_provider', fromSiteId: { $in: managed } }).sort({ createdAt: 1 }).lean();
    return rows.map((f: any) => ({ ...f, id: String(f._id), _id: undefined }));
  }

  /** Work queues: what this person has to dispatch, and what is on its way to the sites they supervise. */
  async dispatchQueue(eid: string, actor: AuthUser) {
    const sc = await this.scope.scope(eid, actor);
    const or: any[] = [{ kind: 'site', fromSiteId: { $in: sc.supervised } }];
    if (actor.permissions.has(P.store)) or.push({ kind: 'store' });
    else if (sc.stores.length) or.push({ kind: 'store', $or: [{ storeId: { $in: sc.stores } }] });
    const rows = await this.fulfilments.find({ enterpriseId: oid(eid), status: 'created', $or: or }).sort({ createdAt: 1 }).lean();
    return rows.map((f: any) => ({ ...f, id: String(f._id), _id: undefined }));
  }

  async incoming(eid: string, actor: AuthUser) {
    const mine = await this.requests.find({ enterpriseId: oid(eid), requestedBy: oid(actor.sub) }).select('_id').lean();
    const rows = await this.fulfilments.find({ enterpriseId: oid(eid), requestId: { $in: mine.map((m) => m._id) }, status: { $in: ['awaiting_provider', 'created', 'dispatched'] } }).sort({ createdAt: 1 }).lean();
    return rows.map((f: any) => ({ ...f, id: String(f._id), _id: undefined }));
  }

  /** What every open store holds of the given items and how much of it is already promised to other requests - for deciding where to serve a line from. */
  async availability(eid: string, itemIds: string[]) {
    const ids = itemIds.map(oid);
    const [stores, bal, promised] = await Promise.all([
      this.catalog.stores.find({ enterpriseId: oid(eid), active: true }).sort({ isDefault: -1, name: 1 }).lean(),
      this.catalog.storeStock.find({ enterpriseId: oid(eid), itemId: { $in: ids }, qty: { $gt: 1e-9 } }).lean(),
      this.fulfilments.aggregate([
        { $match: { enterpriseId: oid(eid), kind: 'store', itemId: { $in: ids }, status: { $in: ['created', 'dispatched'] } } },
        { $group: { _id: { s: '$storeId', i: '$itemId' }, qty: { $sum: { $subtract: ['$qty', { $add: ['$received', { $ifNull: ['$closedQty', 0] }] }] } } } },
      ]),
    ]);
    const def = stores.find((x) => x.isDefault) ?? stores[0];
    const owed = new Map(promised.map((p) => [`${String(p._id.s ?? def?._id)}|${String(p._id.i)}`, p.qty as number]));
    return {
      stores: stores.map((x) => ({ id: String(x._id), name: x.name, code: x.code ?? null })),
      items: Object.fromEntries(itemIds.map((i) => [i, Object.fromEntries(bal.filter((b) => eq(b.itemId, i)).map((b) => [String(b.storeId), { qty: r4(b.qty), free: r4(Math.max(0, b.qty - (owed.get(`${String(b.storeId)}|${i}`) ?? 0))) }]))])),
    };
  }
}

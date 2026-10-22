import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import { AuthUser } from '../common/decorators';
import { eq, oid } from '../common/db/objectid';
import { CounterService } from '../common/counter.service';
import { TxService } from '../common/tx.service';
import { r4 } from '../common/utils/num';
import { historyEntry } from '../common/history';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { UsersService } from '../org/users.service';
import { Project } from '../projects/projects.schemas';
import { ExecCatalogService } from './catalog.service';
import { ExecFulfilment, ExecItem, ExecPurchase, ExecRequest, ExecSite } from './execution.schemas';

export interface AllocationInput {
  fromStore?: number;
  localPurchase?: number;
  purchase?: number;
  vendorId?: string;
  siteToSite?: Array<{ siteId: string; qty: number }>;
}
export interface ReceiveInput {
  fromStore?: number;
  localPurchase?: number;
  purchase?: number;
  siteToSite?: Array<{ siteId: string; qty: number }>;
}

/** Overall state of a request, derived from its lines. */
export function requestStatus(lines: Array<{ status: string }>): 'pending' | 'approved' | 'received' | 'closed' {
  if (lines.some((l) => l.status === 'created')) return 'pending';
  if (lines.some((l) => l.status === 'approved')) return 'approved';
  if (lines.some((l) => l.status === 'received')) return 'received';
  return 'closed';
}

@Injectable()
export class ExecRequestsService {
  constructor(
    @InjectModel(ExecRequest.name) readonly requests: Model<ExecRequest>,
    @InjectModel(ExecFulfilment.name) readonly fulfilments: Model<ExecFulfilment>,
    @InjectModel(ExecPurchase.name) readonly purchases: Model<ExecPurchase>,
    @InjectModel(ExecItem.name) private readonly items: Model<ExecItem>,
    @InjectModel(ExecSite.name) private readonly sites: Model<ExecSite>,
    @InjectModel(Project.name) private readonly projects: Model<Project>,
    private readonly catalog: ExecCatalogService,
    private readonly counters: CounterService,
    private readonly tx: TxService,
    private readonly notifications: NotificationsService,
    private readonly users: UsersService,
    private readonly audit: AuditService,
  ) {}

  private seesAll(actor: AuthUser) {
    return ['execution.view_all', 'execution.allocate', 'execution.store', 'execution.procure'].some((p) => actor.permissions.has(p));
  }

  // ---------------------------------------------------------------- raising

  /** Only the supervisor assigned to a site can raise requests for it. */
  async create(eid: string, actor: AuthUser, dto: { projectId: string; lines: Array<{ itemId: string; qty: number; notes?: string; image?: { key: string; name: string } }> }) {
    const project = await this.projects.findOne({ _id: oid(dto.projectId), enterpriseId: oid(eid) }).lean();
    if (!project) throw new NotFoundException('Project not found');
    const site = await this.catalog.siteFor(eid, project._id);
    if (!site?.supervisorId || !eq(site.supervisorId, actor.sub)) throw new ForbiddenException('Only the site supervisor of this project can raise material requests');
    const ids = dto.lines.map((l) => l.itemId);
    if (new Set(ids).size !== ids.length) throw new BadRequestException('Each item can appear only once per request');
    const items = await this.items.find({ _id: { $in: ids.map(oid) }, enterpriseId: oid(eid), active: true }).lean();
    if (items.length !== ids.length) throw new BadRequestException('One or more items were not found');
    const byId = new Map(items.map((i) => [String(i._id), i]));
    const number = await this.counters.next(oid(eid), 'EXEC_REQUEST');
    const req = await this.requests.create({
      enterpriseId: oid(eid), number, projectId: project._id, projectName: project.name, requestedBy: oid(actor.sub),
      lines: dto.lines.map((l) => ({ itemId: oid(l.itemId), itemName: byId.get(l.itemId)!.name, unit: byId.get(l.itemId)!.unit, qty: l.qty, notes: l.notes, image: l.image ?? null, status: 'created' })),
      history: [historyEntry(actor, 'created', `Raised request for ${project.name}`, undefined, { lines: dto.lines.map((l) => ({ item: byId.get(l.itemId)!.name, qty: l.qty, unit: byId.get(l.itemId)!.unit })) })],
    });
    await this.notifications.notifyPermission(eid, 'execution.allocate', { type: 'execution.request_created', title: `Site request #${number} from ${project.name}`, body: `${actor.name} asked for ${dto.lines.length} item(s)`, link: `/execution/requests/${req._id}` }, actor.sub);
    await this.notifications.notify(eid, [site.managerId], { type: 'execution.request_created', title: `Site request #${number} from ${project.name}`, body: `${actor.name} asked for ${dto.lines.length} item(s)`, link: `/execution/requests/${req._id}` });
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
    if (l.status !== 'created') throw new BadRequestException('Only a line awaiting a decision can be cancelled');
    l.status = 'cancelled';
    l.cancelledBy = oid(actor.sub);
    l.cancelledAt = new Date();
    r.history.push(historyEntry(actor, 'cancelled', `Cancelled ${l.itemName} (${l.qty} ${l.unit})`));
    await r.save();
    return r;
  }

  async rejectLine(eid: string, actor: AuthUser, id: string, lineId: string, reason?: string) {
    const r = await this.load(eid, id);
    const l = this.lineOf(r, lineId);
    if (l.status !== 'created') throw new BadRequestException('This line has already been decided');
    Object.assign(l, { status: 'rejected', rejectionReason: reason, processedBy: oid(actor.sub), processedAt: new Date() });
    r.history.push(historyEntry(actor, 'rejected', `Rejected ${l.itemName} (${l.qty} ${l.unit})`, reason));
    await r.save();
    await this.notifications.notify(eid, [r.requestedBy], { type: 'execution.line_rejected', title: `${l.itemName} was not approved`, body: reason ?? `Request #${r.number}`, link: `/execution/requests/${r._id}` });
    this.audit.record(actor, 'execution.line_rejected', 'exec_request', r._id, { number: r.number, item: l.itemName });
    return r;
  }

  // ---------------------------------------------------------------- allocation

  /** Quantity of an item already promised (not yet received) from the store / from a given site. */
  private async promised(eid: string, itemId: Types.ObjectId, kind: 'store' | 'site', fromSiteId?: Types.ObjectId, session?: ClientSession) {
    const rows = await this.fulfilments.find({ enterpriseId: oid(eid), itemId, kind, status: { $in: ['created', 'dispatched'] }, ...(fromSiteId ? { fromSiteId } : {}) }).session(session ?? null).lean();
    return r4(rows.reduce((a, f) => a + (f.qty - f.received), 0));
  }

  /**
   * The approver decides how a line is fulfilled: from the store, borrowed from other sites, bought locally
   * by the site, or bought from a vendor. Each channel then lives its own life (dispatch, partial receipts).
   */
  async allocate(eid: string, actor: AuthUser, id: string, lineId: string, a: AllocationInput) {
    return this.tx.run(async (session) => {
      const r = await this.load(eid, id, session);
      const line = this.lineOf(r, lineId);
      if (line.status !== 'created') throw new BadRequestException('This line has already been decided');
      const store = r4(a.fromStore ?? 0), local = r4(a.localPurchase ?? 0), buy = r4(a.purchase ?? 0);
      const borrow = (a.siteToSite ?? []).filter((s) => s.qty > 0);
      const total = r4(store + local + buy + borrow.reduce((x, s) => x + s.qty, 0));
      if ([store, local, buy].some((n) => n < 0)) throw new BadRequestException('Quantities cannot be negative');
      if (total <= 0) throw new BadRequestException('Allocate some quantity, or reject the line');
      if (total > line.qty + 1e-9) throw new BadRequestException(`That is more than the ${line.qty} ${line.unit} requested`);
      if (new Set(borrow.map((s) => s.siteId)).size !== borrow.length) throw new BadRequestException('List each source site only once');

      const item = await this.items.findById(line.itemId).session(session ?? null);
      if (!item) throw new NotFoundException('Item not found');
      if (store > 0) {
        const free = r4(item.storeQty - (await this.promised(eid, item._id, 'store', undefined, session)));
        if (store > free + 1e-9) throw new BadRequestException(`Only ${free} ${item.unit} of ${item.name} is free in the store`);
      }
      let vendor: { _id: Types.ObjectId; name: string } | null = null;
      if (buy > 0) {
        if (!a.vendorId) throw new BadRequestException('Choose the vendor for the purchase');
        const v = await this.catalog.vendors.findOne({ _id: oid(a.vendorId), enterpriseId: oid(eid), active: true }).session(session ?? null);
        if (!v) throw new BadRequestException('Unknown vendor');
        vendor = { _id: v._id, name: v.name };
      }
      const sources: Array<{ siteId: Types.ObjectId; siteName: string; qty: number }> = [];
      for (const s of borrow) {
        if (eq(s.siteId, r.projectId)) throw new BadRequestException('A site cannot lend to itself');
        const p = await this.projects.findOne({ _id: oid(s.siteId), enterpriseId: oid(eid) }).select('name').lean();
        if (!p) throw new BadRequestException('Unknown source site');
        const held = await this.catalog.siteHolds(eid, p._id, line.itemId);
        const free = r4(held - (await this.promised(eid, line.itemId, 'site', p._id, session)));
        if (s.qty > free + 1e-9) throw new BadRequestException(`${p.name} can only spare ${free} ${item.unit}`);
        sources.push({ siteId: p._id, siteName: p.name, qty: s.qty });
      }

      const base = { history: [historyEntry(actor, 'created', 'Allocated from the request')], enterpriseId: oid(eid), requestId: r._id, lineId: line._id, requestNumber: r.number, projectId: r.projectId, projectName: r.projectName, itemId: line.itemId, itemName: line.itemName, unit: line.unit, status: 'created' as const };
      if (store > 0) await this.fulfilments.create([{ ...base, kind: 'store', qty: store }], { session });
      if (local > 0) await this.fulfilments.create([{ ...base, kind: 'local', qty: local }], { session });
      for (const s of sources) await this.fulfilments.create([{ ...base, kind: 'site', qty: s.qty, fromSiteId: s.siteId, fromSiteName: s.siteName }], { session });
      if (buy > 0) {
        const requesterName = (await this.users.refs([r.requestedBy])).get(String(r.requestedBy))?.name;
        const number = await this.counters.next(oid(eid), 'EXEC_PURCHASE', session);
        const [pur] = await this.purchases.create([{
          enterpriseId: oid(eid), number, type: 'site', itemId: line.itemId, itemName: line.itemName, unit: line.unit, qty: buy, requestedBy: r.requestedBy, projectId: r.projectId, projectName: r.projectName,
          requestId: r._id, requestNumber: r.number, vendorId: vendor!._id, vendorName: vendor!.name, status: 'approved', decidedBy: oid(actor.sub), decidedAt: new Date(),
          history: [
            historyEntry({ sub: String(r.requestedBy), name: requesterName }, 'created', `Raised from site request #${r.number} for ${r.projectName}`),
            historyEntry(actor, 'approved', `Approved with ${vendor!.name} as the vendor`),
          ],
        }], { session });
        await this.fulfilments.create([{ ...base, kind: 'purchase', qty: buy, purchaseId: pur._id }], { session });
      }
      line.allocation = { fromStore: store, localPurchase: local, purchase: buy, vendorId: vendor?._id ?? null, vendorName: vendor?.name, siteToSite: sources };
      Object.assign(line, { status: 'approved', processedBy: oid(actor.sub), processedAt: new Date() });
      const parts = [store > 0 && `${store} from the store`, ...sources.map((x) => `${x.qty} from ${x.siteName}`), local > 0 && `${local} bought locally`, buy > 0 && `${buy} from ${vendor!.name}`].filter(Boolean);
      r.history.push(historyEntry(actor, 'approved', `Approved ${total} of ${line.qty} ${line.unit} ${line.itemName}: ${parts.join(', ')}`, undefined, { item: line.itemName, requested: line.qty, store, local, purchase: buy, vendor: vendor?.name, sites: sources.map((x) => ({ site: x.siteName, qty: x.qty })) }));
      await r.save({ session: session ?? undefined });

      await this.notifications.notify(eid, [r.requestedBy], { type: 'execution.line_approved', title: `${line.itemName} approved for ${r.projectName}`, body: `Request #${r.number}`, link: `/execution/requests/${r._id}` });
      if (store > 0) await this.notifications.notifyPermission(eid, 'execution.store', { type: 'execution.dispatch_needed', title: `Dispatch ${store} ${line.unit} ${line.itemName} to ${r.projectName}`, body: `Request #${r.number}`, link: '/execution/dispatches' }, actor.sub);
      for (const s of sources) {
        const from = await this.catalog.siteFor(eid, s.siteId);
        await this.notifications.notify(eid, [from?.supervisorId], { type: 'execution.dispatch_needed', title: `Send ${s.qty} ${line.unit} ${line.itemName} to ${r.projectName}`, body: `Request #${r.number}`, link: '/execution/dispatches' });
      }
      if (buy > 0) await this.notifications.notifyPermission(eid, 'execution.procure', { type: 'execution.purchase_needed', title: `Buy ${buy} ${line.unit} ${line.itemName} from ${vendor!.name}`, body: `For ${r.projectName}`, link: '/execution/purchases' }, actor.sub);
      this.audit.record(actor, 'execution.line_allocated', 'exec_request', r._id, { number: r.number, item: line.itemName, store, local, buy, sites: sources.length });
      return r;
    });
  }

  // ---------------------------------------------------------------- dispatch & receipt

  /** Store keeper (store channel) or the lending site's supervisor (site channel) sends the goods. */
  async dispatch(eid: string, actor: AuthUser, fulfilmentId: string) {
    const f = await this.fulfilments.findOne({ _id: oid(fulfilmentId), enterpriseId: oid(eid) });
    if (!f) throw new NotFoundException('Not found');
    if (!['store', 'site'].includes(f.kind)) throw new BadRequestException('Only store and site transfers are dispatched');
    if (f.status !== 'created') throw new BadRequestException('Already dispatched');
    if (f.kind === 'store') {
      if (!actor.permissions.has('execution.store')) throw new ForbiddenException('Only the store can dispatch this');
    } else {
      const from = await this.catalog.siteFor(eid, f.fromSiteId!);
      if (!from?.supervisorId || !eq(from.supervisorId, actor.sub)) throw new ForbiddenException('Only the supervisor of the lending site can dispatch this');
    }
    f.status = 'dispatched';
    f.dispatchedBy = oid(actor.sub);
    f.dispatchedAt = new Date();
    const from = f.kind === 'store' ? 'the store' : f.fromSiteName;
    f.history.push(historyEntry(actor, 'dispatched', `Dispatched ${f.qty} ${f.unit} from ${from}`));
    await f.save();
    await this.requests.updateOne({ _id: f.requestId }, { $push: { history: historyEntry(actor, 'dispatched', `Dispatched ${f.qty} ${f.unit} ${f.itemName} from ${from}`, undefined, { item: f.itemName, qty: f.qty, from }) } });
    const r = await this.requests.findById(f.requestId).lean();
    await this.notifications.notify(eid, [r?.requestedBy], { type: 'execution.dispatched', title: `${f.itemName} is on its way to ${f.projectName}`, body: `${f.qty} ${f.unit} from ${f.kind === 'store' ? 'the store' : f.fromSiteName}`, link: `/execution/requests/${f.requestId}` });
    this.audit.record(actor, 'execution.dispatched', 'exec_fulfilment', f._id, { qty: f.qty, from: f.kind });
    return f;
  }

  /**
   * The requesting supervisor books what actually arrived, channel by channel and in as many instalments as it takes.
   * Stock moves now: the store or lending site loses it, the receiving site gains it.
   */
  async receive(eid: string, actor: AuthUser, id: string, lineId: string, input: ReceiveInput) {
    return this.tx.run(async (session) => {
      const r = await this.load(eid, id, session);
      if (!eq(r.requestedBy, actor.sub)) throw new ForbiddenException('Only the site supervisor who raised the request can book receipts');
      const line = this.lineOf(r, lineId);
      if (line.status !== 'approved') throw new BadRequestException('Nothing is awaiting receipt on this line');
      const fs = await this.fulfilments.find({ enterpriseId: oid(eid), requestId: r._id, lineId: line._id, status: { $ne: 'cancelled' } }).session(session ?? null);

      const book = async (f: ExecFulfilment & { save: (o?: any) => Promise<any> }, qty: number) => {
        if (qty <= 0) return 0;
        if (['store', 'site'].includes(f.kind) && f.status !== 'dispatched' && f.status !== 'received') throw new BadRequestException(`The ${f.kind === 'store' ? 'store' : f.fromSiteName} has not dispatched ${f.itemName} yet`);
        if (f.received + qty > f.qty + 1e-9) throw new BadRequestException(`Only ${r4(f.qty - f.received)} ${f.unit} is still due on that channel`);
        const ref = { refType: 'exec_request', refId: r._id, refNumber: r.number, actor };
        const channel = { store: 'the store', site: f.fromSiteName ?? 'another site', local: 'a local purchase', purchase: 'the vendor purchase' }[f.kind];
        if (f.kind === 'store') {
          await this.catalog.addStoreStock(eid, f.itemId, -qty, session, { ...ref, type: 'issued_to_site', counterparty: r.projectName });
          await this.catalog.addSiteStock(eid, r.projectId, f.itemId, qty, session, { ...ref, type: 'receipt_from_store', counterparty: 'Central store' });
        } else if (f.kind === 'site') {
          await this.catalog.addSiteStock(eid, f.fromSiteId!, f.itemId, -qty, session, { ...ref, type: 'lent_to_site', counterparty: r.projectName });
          await this.catalog.addSiteStock(eid, r.projectId, f.itemId, qty, session, { ...ref, type: 'borrowed_from_site', counterparty: f.fromSiteName });
        } else {
          await this.catalog.addSiteStock(eid, r.projectId, f.itemId, qty, session, { ...ref, type: f.kind === 'local' ? 'local_purchase' : 'vendor_purchase', counterparty: f.kind === 'local' ? 'Bought locally' : line.allocation?.vendorName });
        }
        f.received = r4(f.received + qty);
        f.receipts.push({ at: new Date(), qty, by: oid(actor.sub), byName: actor.name });
        f.status = f.received >= f.qty - 1e-9 ? 'received' : f.status;
        f.receivedBy = oid(actor.sub);
        f.receivedAt = new Date();
        f.history.push(historyEntry(actor, 'received', `Received ${qty} ${f.unit} from ${channel}${f.status === 'received' ? ' - complete' : ` (${f.received} of ${f.qty})`}`));
        await f.save({ session: session ?? undefined });
        r.history.push(historyEntry(actor, 'received', `Received ${qty} ${f.unit} ${f.itemName} from ${channel}${f.status === 'received' ? ' - this channel is complete' : ` (${f.received} of ${f.qty})`}`, undefined, { item: f.itemName, qty, channel: f.kind }));
        if (f.kind === 'purchase' && f.purchaseId && f.status === 'received') {
          await this.purchases.updateOne({ _id: f.purchaseId }, { $set: { status: 'received', receivedBy: oid(actor.sub), receivedAt: new Date() }, $push: { history: historyEntry(actor, 'received', `Delivered to ${r.projectName}: ${f.qty} ${f.unit}`) } }, { session });
        }
        return qty;
      };
      const pick = (kind: string, siteId?: string) => fs.find((f) => f.kind === kind && (!siteId || String(f.fromSiteId) === siteId));
      let total = 0;
      for (const [kind, qty] of [['store', input.fromStore], ['local', input.localPurchase], ['purchase', input.purchase]] as const) {
        if (!qty || qty <= 0) continue;
        const f = pick(kind);
        if (!f) throw new BadRequestException(`This line has no ${kind === 'store' ? 'store' : kind === 'local' ? 'local purchase' : 'vendor purchase'} to receive`);
        total += await book(f as any, qty);
      }
      for (const s of input.siteToSite ?? []) {
        const f = pick('site', s.siteId);
        if (!f) throw new BadRequestException('That site is not supplying this line');
        total += await book(f as any, s.qty);
      }
      if (total <= 0) throw new BadRequestException('Enter what you received');
      if (fs.every((f) => f.status === 'received')) {
        line.status = 'received';
        r.history.push(historyEntry(actor, 'received', `${line.itemName} fully received - line complete`));
      }
      await r.save({ session: session ?? undefined });
      this.audit.record(actor, 'execution.received', 'exec_request', r._id, { number: r.number, item: line.itemName, qty: total });
      return r;
    });
  }

  // ---------------------------------------------------------------- queries

  private async scopeFilter(eid: string, actor: AuthUser) {
    if (this.seesAll(actor)) return {};
    const mine = await this.sites.find({ enterpriseId: oid(eid), $or: [{ supervisorId: oid(actor.sub) }, { managerId: oid(actor.sub) }] }).select('projectId').lean();
    return { $or: [{ requestedBy: oid(actor.sub) }, { projectId: { $in: mine.map((m) => m.projectId) } }] };
  }

  async list(eid: string, actor: AuthUser, q: { projectId?: string; status?: string; page?: number; limit?: number }) {
    const filter: any = { enterpriseId: oid(eid), ...(await this.scopeFilter(eid, actor)) };
    if (q.projectId) filter.projectId = oid(q.projectId);
    const all = await this.requests.find(filter).sort({ createdAt: -1 }).limit(1000).lean();
    let rows = all.map((r: any) => ({ ...r, id: String(r._id), _id: undefined, status: requestStatus(r.lines), lines: r.lines.map((l: any) => ({ ...l, id: String(l._id), _id: undefined })) }));
    if (q.status) rows = rows.filter((r) => r.status === q.status);
    const page = q.page ?? 1, limit = Math.min(q.limit ?? 30, 100);
    const people = await this.users.refs(rows.map((r) => r.requestedBy));
    return { items: rows.slice((page - 1) * limit, page * limit).map((r) => ({ ...r, requestedByUser: people.get(String(r.requestedBy)) ?? null, requestedByName: people.get(String(r.requestedBy))?.name ?? null })), total: rows.length, page, limit };
  }

  async detail(eid: string, actor: AuthUser, id: string) {
    const r = await this.load(eid, id);
    const scope = await this.scopeFilter(eid, actor);
    if (Object.keys(scope).length) {
      const mine = await this.requests.exists({ _id: r._id, ...scope });
      if (!mine) throw new ForbiddenException();
    }
    const fs = await this.fulfilments.find({ enterpriseId: oid(eid), requestId: r._id }).sort({ createdAt: 1 }).lean();
    const site = await this.catalog.siteFor(eid, r.projectId);
    const people = await this.users.refs([r.requestedBy, site?.supervisorId, site?.managerId, ...r.lines.flatMap((l) => [l.processedBy, l.cancelledBy]), ...fs.flatMap((f) => [f.dispatchedBy, f.receivedBy])]);
    const nm = (x: any) => (x ? people.get(String(x))?.name ?? null : null);
    const json: any = r.toJSON();
    return {
      ...json, status: requestStatus(r.lines), requestedByName: nm(r.requestedBy), supervisorName: nm(site?.supervisorId), managerName: nm(site?.managerId),
      lines: json.lines.map((l: any) => ({
        ...l, processedByName: nm(l.processedBy), cancelledByName: nm(l.cancelledBy),
        fulfilments: fs.filter((f) => String(f.lineId) === String(l.id)).map((f: any) => ({ ...f, id: String(f._id), _id: undefined, dispatchedByName: nm(f.dispatchedBy), receivedByName: nm(f.receivedBy) })),
      })),
    };
  }

  /** Work queues: what this person has to dispatch, and what is on its way to the sites they supervise. */
  async dispatchQueue(eid: string, actor: AuthUser) {
    const mySites = await this.sites.find({ enterpriseId: oid(eid), supervisorId: oid(actor.sub) }).select('projectId').lean();
    const or: any[] = [{ kind: 'site', fromSiteId: { $in: mySites.map((s) => s.projectId) } }];
    if (actor.permissions.has('execution.store')) or.push({ kind: 'store' });
    const rows = await this.fulfilments.find({ enterpriseId: oid(eid), status: 'created', $or: or }).sort({ createdAt: 1 }).lean();
    return rows.map((f: any) => ({ ...f, id: String(f._id), _id: undefined }));
  }

  async incoming(eid: string, actor: AuthUser) {
    const mine = await this.requests.find({ enterpriseId: oid(eid), requestedBy: oid(actor.sub) }).select('_id').lean();
    const rows = await this.fulfilments.find({ enterpriseId: oid(eid), requestId: { $in: mine.map((m) => m._id) }, status: { $in: ['created', 'dispatched'] } }).sort({ createdAt: 1 }).lean();
    return rows.map((f: any) => ({ ...f, id: String(f._id), _id: undefined }));
  }
}

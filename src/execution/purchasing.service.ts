import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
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
import { ExecCatalogService } from './catalog.service';
import { ExecCostService } from './cost.service';
import { ExecItem, ExecPurchase, ExecReturn, ExecSite } from './execution.schemas';
import { ExecScopeService } from './scope.service';

/** Purchase requests (store restocking and vendor buys for a site): quotes, approval, receipt, invoices. */
@Injectable()
export class ExecPurchasingService {
  constructor(
    @InjectModel(ExecPurchase.name) readonly purchases: Model<ExecPurchase>,
    @InjectModel(ExecItem.name) private readonly items: Model<ExecItem>,
    private readonly catalog: ExecCatalogService,
    private readonly scope: ExecScopeService,
    private readonly counters: CounterService,
    private readonly tx: TxService,
    private readonly notifications: NotificationsService,
    private readonly users: UsersService,
    private readonly audit: AuditService,
  ) {}

  private decorate(r: any, people: Map<string, any>) {
    const nm = (x: any) => (x ? people.get(String(x))?.name ?? null : null);
    return {
      ...r, id: String(r._id), _id: undefined, requestedByUser: people.get(String(r.requestedBy)) ?? null, requestedByName: nm(r.requestedBy), decidedByName: nm(r.decidedBy), receivedByName: nm(r.receivedBy),
      quotes: r.quotes.map((x: any) => ({ ...x, id: String(x._id), _id: undefined })),
      invoices: (r.invoices ?? []).map((x: any) => ({ ...x, uploadedByName: nm(x.uploadedBy) })),
    };
  }

  async list(eid: string, q: { status?: string; type?: string; page?: number; limit?: number }) {
    const filter: any = { enterpriseId: oid(eid) };
    if (q.status) filter.status = q.status;
    if (q.type) filter.type = q.type;
    const page = q.page ?? 1, limit = Math.min(q.limit ?? 30, 100);
    const [rows, total] = await Promise.all([this.purchases.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(), this.purchases.countDocuments(filter)]);
    const people = await this.users.refs(rows.flatMap((r) => [r.requestedBy, r.decidedBy, r.receivedBy]));
    return { items: rows.map((r: any) => this.decorate(r, people)), total, page, limit };
  }

  async detail(eid: string, id: string) {
    const r = await this.purchases.findOne({ _id: oid(id), enterpriseId: oid(eid) }).lean();
    if (!r) throw new NotFoundException('Purchase request not found');
    const people = await this.users.refs([r.requestedBy, r.decidedBy, r.receivedBy, ...r.invoices.map((i) => i.uploadedBy)]);
    return this.decorate(r, people);
  }

  private async load(eid: string, id: string) {
    const p = await this.purchases.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!p) throw new NotFoundException('Purchase request not found');
    return p;
  }

  /** Restock the central store. */
  async createForStore(eid: string, actor: AuthUser, dto: { itemId: string; qty: number; vendorId?: string; storeId?: string }) {
    const store = await this.scope.storeFor(eid, dto.storeId);
    const item = await this.items.findOne({ _id: oid(dto.itemId), enterpriseId: oid(eid), active: true });
    if (!item) throw new NotFoundException('Item not found');
    const vendor = dto.vendorId ? await this.catalog.vendors.findOne({ _id: oid(dto.vendorId), enterpriseId: oid(eid), active: true }) : null;
    if (dto.vendorId && !vendor) throw new BadRequestException('Unknown vendor');
    const number = await this.counters.next(oid(eid), 'EXEC_PURCHASE');
    const p = await this.purchases.create({ enterpriseId: oid(eid), number, type: 'store', storeId: store._id, itemId: item._id, itemName: item.name, unit: item.unit, qty: dto.qty, requestedBy: oid(actor.sub), vendorId: vendor?._id ?? null, vendorName: vendor?.name, history: [historyEntry(actor, 'created', `Raised to restock the store: ${dto.qty} ${item.unit} ${item.name}`, undefined, { qty: dto.qty, vendor: vendor?.name })] });
    await this.notifications.notifyPermission(eid, ['execution.allocate', 'execution.approve_procurement', 'execution.procurement_manager'], { type: 'execution.purchase_created', title: `Store purchase #${number} for ${store.name}: ${dto.qty} ${item.unit} ${item.name}`, body: actor.name, link: `/execution/purchases?open=${p._id}` }, actor.sub);
    this.audit.record(actor, 'execution.purchase_created', 'exec_purchase', p._id, { number });
    return p;
  }

  async addQuote(eid: string, actor: AuthUser, id: string, dto: { vendorName: string; price: number }) {
    const p = await this.load(eid, id);
    if (!['created', 'quoted'].includes(p.status)) throw new BadRequestException('This purchase is no longer open for quotes');
    p.quotes.push({ userId: oid(actor.sub), userName: actor.name, vendorName: dto.vendorName, price: dto.price, at: new Date() } as any);
    p.status = 'quoted';
    p.history.push(historyEntry(actor, 'quoted', `Quote added: ${dto.vendorName} at ${dto.price}`, undefined, { vendor: dto.vendorName, price: dto.price }));
    await p.save();
    return p;
  }

  async setVendor(eid: string, actor: AuthUser, id: string, vendorId: string) {
    const p = await this.load(eid, id);
    if (['received', 'declined'].includes(p.status)) throw new BadRequestException('This purchase is closed');
    const v = await this.catalog.vendors.findOne({ _id: oid(vendorId), enterpriseId: oid(eid), active: true });
    if (!v) throw new BadRequestException('Unknown vendor');
    p.vendorId = v._id;
    p.vendorName = v.name;
    p.history.push(historyEntry(actor, 'vendor_set', `Vendor set to ${v.name}`));
    await p.save();
    return p;
  }

  /** Approving needs a vendor to have been chosen. */
  async decide(eid: string, actor: AuthUser, id: string, approve: boolean) {
    const p = await this.load(eid, id);
    if (!['execution.allocate', 'execution.approve_procurement', 'execution.procurement_manager'].some((x) => actor.permissions.has(x))) throw new ForbiddenException('Only procurement can decide this purchase');
    if (!['created', 'quoted'].includes(p.status)) throw new BadRequestException('This purchase has already been decided');
    if (approve && !p.vendorId) throw new BadRequestException('Choose a vendor before approving');
    p.status = approve ? 'approved' : 'declined';
    p.decidedBy = oid(actor.sub);
    p.decidedAt = new Date();
    p.history.push(historyEntry(actor, approve ? 'approved' : 'declined', approve ? `Approved with ${p.vendorName} as the vendor` : 'Declined'));
    await p.save();
    await this.notifications.notify(eid, [p.requestedBy], { type: `execution.purchase_${p.status}`, title: `Purchase #${p.number} ${p.status}`, body: `${p.qty} ${p.unit} ${p.itemName}`, link: `/execution/purchases?open=${p._id}` });
    if (approve && p.type === 'store') await this.scope.notifyStore(eid, p.storeId, { type: 'execution.purchase_approved', title: `Expect ${p.qty} ${p.unit} ${p.itemName} from ${p.vendorName}`, body: `Purchase #${p.number}`, link: `/execution/purchases?open=${p._id}` }, actor.sub);
    this.audit.record(actor, `execution.purchase_${p.status}`, 'exec_purchase', p._id, { number: p.number });
    return p;
  }

  /** Goods for the store arrived: the store quantity goes up. (Site purchases are received by the site supervisor on the request.) */
  async markReceived(eid: string, actor: AuthUser, id: string) {
    return this.tx.run(async (session) => {
      const p = await this.purchases.findOne({ _id: oid(id), enterpriseId: oid(eid) }).session(session ?? null);
      if (!p) throw new NotFoundException('Purchase request not found');
      if (p.type !== 'store') throw new BadRequestException('Site purchases are received on the site request');
      const store = p.storeId ? await this.scope.storeOrFail(eid, p.storeId) : await this.scope.defaultStore(eid);
      await this.scope.assertManagesStore(eid, actor, store._id, 'receive this purchase');
      if (p.status !== 'approved') throw new BadRequestException('Approve the purchase before receiving it');
      // legacy single-item purchase: valued at the chosen vendor's quote, if there is one
      const quote = p.quotes.filter((q) => q.vendorName === p.vendorName).sort((a, b) => a.price - b.price)[0];
      await this.catalog.addStoreStock(eid, p.itemId, p.qty, session, { type: 'purchase_receipt', actor, refType: 'exec_purchase', refId: p._id, refNumber: p.number, counterparty: p.vendorName }, quote?.price ?? 0, store._id);
      Object.assign(p, { status: 'received', receivedBy: oid(actor.sub), receivedAt: new Date() });
      p.history.push(historyEntry(actor, 'received', `Received ${p.qty} ${p.unit} into ${store.name} from ${p.vendorName ?? 'the vendor'}`));
      await p.save({ session: session ?? undefined });
      this.audit.record(actor, 'execution.purchase_received', 'exec_purchase', p._id, { number: p.number, qty: p.qty });
      return p;
    });
  }

  async attachInvoice(eid: string, actor: AuthUser, id: string, file: { key: string; name: string }) {
    const p = await this.load(eid, id);
    p.invoices.push({ key: file.key, name: file.name, uploadedBy: oid(actor.sub), at: new Date() });
    p.history.push(historyEntry(actor, 'invoice_attached', `Invoice attached: ${file.name}`));
    await p.save();
    return p;
  }
}

/** Material coming back from a site, either to the store or to the vendor. */
@Injectable()
export class ExecReturnsService {
  constructor(
    @InjectModel(ExecReturn.name) readonly returns: Model<ExecReturn>,
    @InjectModel(ExecItem.name) private readonly items: Model<ExecItem>,
    @InjectModel(ExecSite.name) private readonly sites: Model<ExecSite>,
    @InjectModel(Project.name) private readonly projects: Model<Project>,
    private readonly catalog: ExecCatalogService,
    private readonly scope: ExecScopeService,
    private readonly cost: ExecCostService,
    private readonly counters: CounterService,
    private readonly tx: TxService,
    private readonly notifications: NotificationsService,
    private readonly users: UsersService,
    private readonly audit: AuditService,
  ) {}

  async create(eid: string, actor: AuthUser, dto: { projectId: string; itemId: string; qty: number; reason?: string }) {
    const site = await this.catalog.siteFor(eid, dto.projectId);
    if (!site?.supervisorId || !eq(site.supervisorId, actor.sub)) throw new ForbiddenException('Only the site supervisor can raise returns for this site');
    const item = await this.items.findOne({ _id: oid(dto.itemId), enterpriseId: oid(eid) });
    const project = await this.projects.findOne({ _id: oid(dto.projectId), enterpriseId: oid(eid) }).select('name').lean();
    if (!item || !project) throw new NotFoundException('Item or project not found');
    const held = await this.catalog.siteHolds(eid, dto.projectId, dto.itemId);
    const open = (await this.returns.find({ enterpriseId: oid(eid), projectId: oid(dto.projectId), itemId: item._id, status: { $in: ['created', 'approved_store', 'approved_vendor'] } }).lean()).reduce((a, r) => a + r.qty, 0);
    if (dto.qty > held - open + 1e-9) throw new BadRequestException(`The site only holds ${r4(held - open)} ${item.unit} of ${item.name} that is not already being returned`);
    const number = await this.counters.next(oid(eid), 'EXEC_RETURN');
    const r = await this.returns.create({ enterpriseId: oid(eid), number, projectId: project._id, projectName: project.name, itemId: item._id, itemName: item.name, unit: item.unit, qty: dto.qty, reason: dto.reason, requestedBy: oid(actor.sub), history: [historyEntry(actor, 'created', `Return raised from ${project.name}: ${dto.qty} ${item.unit} ${item.name}`, dto.reason)] });
    await this.scope.notifyProcurement(eid, project._id, { type: 'execution.return_created', title: `Return #${number} from ${project.name}`, body: `${dto.qty} ${item.unit} ${item.name}`, link: `/execution/returns?open=${r._id}` }, actor.sub, ['execution.allocate', 'execution.approve_procurement']);
    return r;
  }

  private async load(eid: string, id: string) {
    const r = await this.returns.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!r) throw new NotFoundException('Return not found');
    return r;
  }

  async cancel(eid: string, actor: AuthUser, id: string) {
    const r = await this.load(eid, id);
    if (!eq(r.requestedBy, actor.sub)) throw new ForbiddenException();
    if (r.status !== 'created') throw new BadRequestException('Only a return awaiting a decision can be cancelled');
    r.status = 'cancelled';
    r.cancelledBy = oid(actor.sub);
    r.cancelledAt = new Date();
    r.history.push(historyEntry(actor, 'cancelled', 'Return cancelled by the requester'));
    await r.save();
    return r;
  }

  /** Who decides a site's return: the site's procurement manager, or someone with the blanket permission. */
  private async assertDecider(eid: string, actor: AuthUser, r: ExecReturn) {
    if (actor.permissions.has('execution.allocate')) return;
    await this.scope.assertProcurementOf(eid, actor, r.projectId, r.projectName, 'decide this return');
  }

  /** Procurement chooses where it goes: back to a store (which one is their call), or back to the vendor. */
  async approve(eid: string, actor: AuthUser, id: string, toVendor: boolean, storeId?: string) {
    const r = await this.load(eid, id);
    await this.assertDecider(eid, actor, r);
    if (r.status !== 'created') throw new BadRequestException('This return has already been decided');
    let store: { _id: any; name: string } | null = null;
    if (!toVendor) {
      if (!storeId && (await this.catalog.stores.countDocuments({ enterpriseId: oid(eid), active: true })) > 1) throw new BadRequestException('Choose the store it goes back to');
      store = await this.scope.storeFor(eid, storeId);
    }
    Object.assign(r, { storeId: store?._id ?? null, storeName: store?.name, status: toVendor ? 'approved_vendor' : 'approved_store', processedBy: oid(actor.sub), processedAt: new Date(), decidedBy: oid(actor.sub), decidedAt: new Date() });
    r.history.push(historyEntry(actor, 'approved', toVendor ? 'Approved - goes back to the vendor' : `Approved - goes back to ${store!.name}`));
    await r.save();
    await this.notifications.notify(eid, [r.requestedBy], { type: 'execution.return_approved', title: `Return #${r.number} approved`, body: toVendor ? 'It goes back to the vendor' : `It goes back to ${store!.name}`, link: `/execution/returns?open=${r._id}` });
    const incoming = { type: 'execution.return_incoming', title: `Return #${r.number}: ${r.qty} ${r.unit} ${r.itemName} from ${r.projectName}`, body: toVendor ? 'Collect for the vendor' : 'Receive into the store', link: `/execution/returns?open=${r._id}` };
    if (toVendor) await this.notifications.notifyPermission(eid, 'execution.procure', incoming, actor.sub);
    else await this.scope.notifyStore(eid, r.storeId, incoming, actor.sub);
    return r;
  }

  async reject(eid: string, actor: AuthUser, id: string) {
    const r = await this.load(eid, id);
    await this.assertDecider(eid, actor, r);
    if (r.status !== 'created') throw new BadRequestException('This return has already been decided');
    Object.assign(r, { status: 'rejected', processedBy: oid(actor.sub), processedAt: new Date(), decidedBy: oid(actor.sub), decidedAt: new Date() });
    r.history.push(historyEntry(actor, 'rejected', 'Return not accepted'));
    await r.save();
    await this.notifications.notify(eid, [r.requestedBy], { type: 'execution.return_rejected', title: `Return #${r.number} was not accepted`, link: `/execution/returns?open=${r._id}` });
    return r;
  }

  /** The store keeper (or the procurement person, for vendor returns) confirms the goods arrived; the site's stock goes down. */
  async receive(eid: string, actor: AuthUser, id: string, qty?: number) {
    return this.tx.run(async (session) => {
      const r = await this.returns.findOne({ _id: oid(id), enterpriseId: oid(eid) }).session(session ?? null);
      if (!r) throw new NotFoundException('Return not found');
      const toVendor = r.status === 'approved_vendor';
      if (!toVendor && r.status !== 'approved_store') throw new BadRequestException('This return is not awaiting receipt');
      const store = toVendor ? null : r.storeId ? { _id: r.storeId, name: r.storeName } : await this.scope.defaultStore(eid);
      if (toVendor) { if (!actor.permissions.has('execution.procure')) await this.scope.assertProcurementOf(eid, actor, r.projectId, r.projectName, 'close a vendor return'); }
      else await this.scope.assertManagesStore(eid, actor, store!._id, 'receive this return');
      const finalQty = toVendor && qty !== undefined ? qty : r.qty;
      if (!(finalQty > 0) || finalQty > r.qty + 1e-9) throw new BadRequestException(`Quantity must be between 0 and ${r.qty}`);
      const ref = { actor, refType: 'exec_return', refId: r._id, refNumber: r.number };
      // it leaves the site at the site's average cost: credited to the project, and (to the store) valued at that cost there
      const out = await this.catalog.addSiteStock(eid, r.projectId, r.itemId, -finalQty, session, { ...ref, type: 'return_out', counterparty: toVendor ? 'Vendor' : store!.name ?? 'Central store' });
      const amount = r2(-out.movedAt.valueDelta);
      if (!toVendor) await this.catalog.addStoreStock(eid, r.itemId, finalQty, session, { ...ref, type: 'return_in', counterparty: r.projectName }, amount / finalQty, store!._id);
      await this.cost.book(eid, { projectId: r.projectId, category: 'material', source: toVendor ? 'return_to_vendor' : 'return_to_store', itemId: r.itemId, description: r.itemName, qty: -finalQty, unitCost: amount / finalQty, amount: -amount, refType: 'exec_return', refId: r._id, refNumber: r.number, counterparty: toVendor ? 'Vendor' : 'Central store' }, actor, session);
      Object.assign(r, { status: 'received', finalQty, returnedTo: toVendor ? 'vendor' : 'store', processedBy: oid(actor.sub), processedAt: new Date(), receivedBy: oid(actor.sub), receivedAt: new Date() });
      r.history.push(historyEntry(actor, 'received', `Received ${finalQty} ${r.unit} ${toVendor ? 'for the vendor' : `back into ${store!.name}`}${finalQty < r.qty ? ` (of ${r.qty} returned)` : ''}`));
      await r.save({ session: session ?? undefined });
      await this.notifications.notify(eid, [r.requestedBy], { type: 'execution.return_received', title: `Return #${r.number} received`, body: `${finalQty} ${r.unit} ${r.itemName}`, link: `/execution/returns?open=${r._id}` });
      this.audit.record(actor, 'execution.return_received', 'exec_return', r._id, { number: r.number, finalQty, to: r.returnedTo });
      return r;
    });
  }

  async list(eid: string, actor: AuthUser, q: { status?: string; projectId?: string }) {
    const filter: any = { enterpriseId: oid(eid) };
    if (q.status) filter.status = q.status;
    if (q.projectId) filter.projectId = oid(q.projectId);
    const sc = await this.scope.scope(eid, actor);
    if (!sc.all && !actor.permissions.has('execution.allocate')) {
      // the sites they have a part in, and the returns coming back to the stores they run
      delete filter.projectId;
      filter.$and = [{ $or: [{ projectId: { $in: sc.projects } }, { storeId: { $in: sc.stores } }] }, ...(q.projectId ? [{ projectId: oid(q.projectId) }] : [])];
    }
    const rows = await this.returns.find(filter).sort({ createdAt: -1 }).limit(300).lean();
    const people = await this.users.refs(rows.flatMap((r) => [r.requestedBy, r.decidedBy, r.receivedBy, r.cancelledBy]));
    const out = [];
    for (const r of rows as any[]) {
      const decide = r.status === 'created' && (actor.permissions.has('execution.allocate') || (await this.scope.isProcurementOf(eid, actor, r.projectId)));
      const receive = r.status === 'approved_store' ? await this.scope.managesStore(eid, actor, r.storeId ?? (await this.scope.defaultStore(eid))._id)
        : r.status === 'approved_vendor' ? actor.permissions.has('execution.procure') || (await this.scope.isProcurementOf(eid, actor, r.projectId)) : false;
      out.push({ ...this.decorate(r, people), can: { decide, receive, cancel: r.status === 'created' && eq(r.requestedBy, actor.sub) } });
    }
    return out;
  }

  private decorate(r: any, people: Map<string, any>) {
    const nm = (x: any) => (x ? people.get(String(x))?.name ?? null : null);
    return { ...r, id: String(r._id), _id: undefined, requestedByUser: people.get(String(r.requestedBy)) ?? null, requestedByName: nm(r.requestedBy), decidedByName: nm(r.decidedBy), receivedByName: nm(r.receivedBy), cancelledByName: nm(r.cancelledBy) };
  }

  async detail(eid: string, actor: AuthUser, id: string) {
    const r = await this.returns.findOne({ _id: oid(id), enterpriseId: oid(eid) }).lean();
    if (!r) throw new NotFoundException('Return not found');
    const sc = await this.scope.scope(eid, actor);
    const mine = sc.all || actor.permissions.has('execution.allocate') || sc.projects.some((p) => eq(p, r.projectId)) || (!!r.storeId && sc.stores.some((s) => eq(s, r.storeId)));
    if (!mine) throw new ForbiddenException();
    const people = await this.users.refs([r.requestedBy, r.decidedBy, r.receivedBy, r.cancelledBy]);
    return this.decorate(r, people);
  }
}

import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import { AuthUser } from '../common/decorators';
import { eq, oid } from '../common/db/objectid';
import { CounterService } from '../common/counter.service';
import { TxService } from '../common/tx.service';
import { escapeRegex, defined } from '../common/utils/pagination';
import { r2, r4 } from '../common/utils/num';
import { historyEntry } from '../common/history';
import { AuditService } from '../audit/audit.service';
import { CatalogService } from '../inventory/catalog.service';
import { PlantsService } from '../inventory/plants.service';
import { InventoryItem, Movement, StockLocation } from '../inventory/inventory.schemas';
import { RequestsService } from '../inventory/requests.service';
import { StockEngine } from '../inventory/stock.engine';
import { NotificationsService } from '../notifications/notifications.service';
import { UsersService } from '../org/users.service';
import { Enterprise } from '../platform/enterprise.schema';
import { PrLine, PurchaseOrder, PurchaseRequest, Quote, ReturnMode, Vendor } from './procurement.schemas';

export function prLineStatus(quantity: number, allocated: number, received: number): string {
  if (received >= quantity - 1e-9 && quantity > 0) return 'fully_received';
  if (received > 0) return 'partially_received';
  if (allocated >= quantity - 1e-9 && quantity > 0) return 'fully_allocated';
  if (allocated > 0) return 'partially_allocated';
  return 'open';
}

/** What a purchase request line still has to buy: its quantity less what was closed as not needed. */
export const prLineNeed = (l: { quantity: number; closedQty?: number }) => l.quantity - (l.closedQty ?? 0);

type PoQty = { qty: number; receivedQty: number; returnedQty?: number; closedQty?: number };

/** Received on a purchase order line and still held: not sent back to the vendor. */
export const poLineHeld = (l: PoQty) => l.receivedQty - (l.returnedQty ?? 0);

/** Still expected from the vendor on a purchase order line (returns to be replaced are expected again). */
export const poLineDue = (l: PoQty) => l.qty - poLineHeld(l) - (l.closedQty ?? 0);

export function poLineStatus(l: PoQty): string {
  if (poLineDue(l) > 1e-9) return poLineHeld(l) > 1e-9 ? 'partially_received' : 'pending';
  return (l.closedQty ?? 0) > 0 ? 'closed' : 'fully_received';
}

/** Header status from the lines: "closed" (rather than fully received) once anything was closed short. */
export function poStatus(lines: PoQty[]): string {
  if (lines.some((l) => poLineDue(l) > 1e-9)) return lines.some((l) => poLineHeld(l) > 1e-9) ? 'partially_received' : 'approved';
  return lines.some((l) => (l.closedQty ?? 0) > 0) ? 'closed' : 'fully_received';
}

/** Charges still to go into stock cost, per unit received of a line: remaining charges spread by what is still due, valued at price. */
/** A quote price with GST added on top: the stored unitPrice is GST-inclusive, basePrice/gstPercent keep how it was built. */
export function priced(price: number, gstPercent?: number): { unitPrice: number; basePrice?: number; gstPercent?: number } {
  return gstPercent ? { unitPrice: r4(price * (1 + gstPercent / 100)), basePrice: price, gstPercent } : { unitPrice: price, basePrice: undefined, gstPercent: undefined };
}

export function chargePerUnit(po: { chargesTotal?: number; chargesBooked?: number; lines: Array<PoQty & { unitPrice: number }> }, unitPrice: number): number {
  const left = (po.chargesTotal ?? 0) - (po.chargesBooked ?? 0);
  const dueValue = po.lines.reduce((a, l) => a + Math.max(0, poLineDue(l)) * l.unitPrice, 0);
  return left > 1e-9 && dueValue > 1e-9 ? (left * unitPrice) / dueValue : 0;
}

type ChargeIn = { type: 'delivery' | 'insurance' | 'loading' | 'other'; amount: number; note?: string };
const cleanCharges = (cs: ChargeIn[] = []) => cs.map((c) => ({ type: c.type, amount: r2(c.amount), note: c.note?.trim() || undefined }));

/**
 * What the vendor owes back on one return: the goods (unless replaced) less the return's charges, which the returner
 * bears, plus the round off. Negative when the charges are more than what is credited: we owe the vendor that much.
 */
const RETURN_THEN: Record<string, string> = { replace: 'to be replaced', reorder: 'to be credited and ordered again', not_needed: 'to be credited, not needed' };

/** Owed back over the returns that took effect (pending, rejected and withdrawn ones do not count). */
export const creditOf = (returns: Array<{ status?: string; credit?: number }>) => r2(returns.filter((r) => (r.status ?? 'approved') === 'approved').reduce((a, r) => a + (r.credit ?? 0), 0));

export const returnCredit = (r: { mode: string; value: number; chargesTotal?: number; roundOff?: number }) => r2((r.mode === 'replace' ? 0 : r.value) - (r.chargesTotal ?? 0) + (r.roundOff ?? 0));

export function prHeaderStatus(lineStatuses: string[]): string {
  if (lineStatuses.every((s) => s === 'cancelled')) return 'cancelled';
  if (lineStatuses.every((s) => s === 'fully_received' || s === 'cancelled')) return 'closed';
  if (lineStatuses.every((s) => ['fully_allocated', 'fully_received', 'partially_received', 'cancelled'].includes(s))) return 'fully_approved';
  if (lineStatuses.some((s) => s !== 'open' && s !== 'cancelled')) return 'partially_approved';
  return 'open';
}

@Injectable()
export class ProcurementService {
  constructor(
    @InjectModel(Vendor.name) private readonly vendors: Model<Vendor>,
    @InjectModel(PurchaseRequest.name) private readonly prs: Model<PurchaseRequest>,
    @InjectModel(PurchaseOrder.name) private readonly pos: Model<PurchaseOrder>,
    @InjectModel(InventoryItem.name) private readonly items: Model<InventoryItem>,
    @InjectModel(StockLocation.name) private readonly locations: Model<StockLocation>,
    @InjectModel(Movement.name) private readonly movements: Model<Movement>,
    @InjectModel(Enterprise.name) private readonly enterprises: Model<Enterprise>,
    private readonly engine: StockEngine,
    private readonly catalog: CatalogService,
    private readonly requestsSvc: RequestsService,
    private readonly plants: PlantsService,
    private readonly counters: CounterService,
    private readonly tx: TxService,
    private readonly notifications: NotificationsService,
    private readonly users: UsersService,
    private readonly audit: AuditService,
  ) {}

  // ---------------------------------------------------------------- vendors

  async listVendors(eid: string, q?: string, includeInactive = false) {
    const filter: any = { enterpriseId: oid(eid) };
    if (!includeInactive) filter.active = true;
    if (q) filter.name = new RegExp(escapeRegex(q), 'i');
    return this.vendors.find(filter).sort({ name: 1 }).limit(500);
  }

  async saveVendor(eid: string, id: string | null, dto: Partial<Vendor>, actor: AuthUser) {
    if (id) {
      const v = await this.vendors.findOneAndUpdate({ _id: oid(id), enterpriseId: oid(eid) }, dto, { new: true });
      if (!v) throw new NotFoundException('Vendor not found');
      this.audit.record(actor, 'vendor.updated', 'vendor', v._id);
      return v;
    }
    try {
      const v = await this.vendors.create({ ...dto, enterpriseId: oid(eid), createdBy: oid(actor.sub) });
      this.audit.record(actor, 'vendor.created', 'vendor', v._id, { name: v.name });
      return v;
    } catch (e: any) {
      if (e.code === 11000) throw new ConflictException('A vendor with this name already exists');
      throw e;
    }
  }

  // ---------------------------------------------------------------- purchase requests

  /** Purchase requests and orders of a plant are handled by its purchase manager - or anyone with the blanket permission. */
  private buyer(eid: string, actor: AuthUser, blanket: string, plantId: Types.ObjectId | null | undefined, what: string) {
    return this.plants.assertBuyer(eid, actor, blanket, plantId, what);
  }

  /** Blanket viewers see their plants; purchase managers their plants; store managers the orders coming to their stores. */
  private async visibility(eid: string, actor: AuthUser, kind: 'pr' | 'po') {
    const or: any[] = [];
    if (actor.permissions.has('procurement.view')) {
      const mine = await this.plants.visiblePlantIds(eid, actor);
      if (!mine) return {};
      or.push({ plantId: { $in: mine } }, { plantId: null });
    }
    const buying = await this.plants.purchasingPlantIds(eid, actor);
    if (buying.length) or.push({ plantId: { $in: buying } });
    const stores = await this.plants.managedStoreIds(eid, actor);
    if (stores.length) or.push(kind === 'po' ? { deliverToLocationId: { $in: stores } } : { 'lines.deliverToLocationId': { $in: stores } });
    return or.length ? { $or: or } : { _id: null };
  }

  private async loadPr(eid: string, id: string, session?: ClientSession) {
    const pr = await this.prs.findOne({ _id: oid(id), enterpriseId: oid(eid) }).session(session ?? null);
    if (!pr) throw new NotFoundException('Purchase request not found');
    return pr;
  }

  /** Recomputes derived quantities/statuses of every line and the header. */
  private recompute(pr: PurchaseRequest & { markModified?: any }) {
    for (const l of pr.lines) {
      if (l.status === 'cancelled') continue;
      l.allocatedQty = r4(l.quotes.filter((q) => !q.cancelled && q.allocation && q.allocation.status !== 'unapproved').reduce((a, q) => a + (q.allocation?.qty ?? 0), 0));
      const need = prLineNeed(l);
      // everything left on the line was closed as not needed and nothing arrived: nothing to buy any more
      l.status = need <= 1e-9 && l.receivedQty <= 1e-9 ? 'cancelled' : prLineStatus(need, l.allocatedQty, l.receivedQty);
    }
    pr.status = prHeaderStatus(pr.lines.map((l) => l.status));
  }

  async createStandalone(eid: string, actor: AuthUser, dto: { lines: Array<{ itemId: string; qty: number }>; notes?: string; storeId?: string; plantId?: string }) {
    const ids = dto.lines.map((l) => l.itemId);
    const items = await this.items.find({ _id: { $in: ids.map(oid) }, enterpriseId: oid(eid) }).lean();
    if (new Set(ids).size !== ids.length || items.length !== ids.length) throw new BadRequestException('Check the items: each must exist and appear once');
    const by = new Map(items.map((i) => [String(i._id), i]));
    // bought for a store (by default the plant's primary store); the store's plant buys
    const def = dto.storeId ? await this.plants.storeOrFail(eid, dto.storeId) : await this.plants.defaultStoreFor(eid, dto.plantId ?? (await this.plants.onlyPlant(eid)));
    await this.buyer(eid, actor, 'procurement.request', def.plantId, 'raise purchase requests for this plant');
    const number = await this.counters.next(oid(eid), 'PURCHASE_REQUEST');
    const pr = await this.prs.create({
      enterpriseId: oid(eid), number, initiation: 'standalone', plantId: def.plantId ?? null, createdBy: oid(actor.sub), notes: dto.notes,
      lines: dto.lines.map((l) => ({ itemId: oid(l.itemId), itemName: by.get(l.itemId)!.name, unit: by.get(l.itemId)!.unit, quantity: l.qty, deliverToLocationId: def._id, quotes: [], status: 'open' })),
      history: [historyEntry(actor, 'created', `Raised a purchase request for ${dto.lines.length} item${dto.lines.length === 1 ? '' : 's'}`, dto.notes)],
    });
    this.audit.record(actor, 'procurement.pr_created', 'purchase_request', pr._id, { number });
    await this.tellBuyer(eid, def.plantId, { type: 'procurement.pr_created', title: `Purchase request #${number} for ${def.name}`, body: `${dto.lines.length} item${dto.lines.length === 1 ? '' : 's'}`, link: `/procurement/requests/${pr._id}` }, actor.sub);
    return pr;
  }

  /** Raise a purchase request for the unfulfilled part of a material-request line. */
  async createFromRequestLine(eid: string, actor: AuthUser, dto: { requestId: string; lineId: string; qty: number }) {
    return this.tx.run(async (session) => {
      const { request, line } = await this.requestsSvc.markPurchaseRequested(eid, dto.requestId, dto.lineId, dto.qty, session, actor);
      // the shortage is bought into the line's store, for the requesting plant
      const store = line.storeId ? await this.plants.storeOrFail(eid, line.storeId, false) : await this.plants.defaultStoreFor(eid, request.plantId);
      if (!actor.permissions.has('procurement.request') && !(await this.plants.managesStore(eid, actor, store._id)) && !(await this.plants.isPurchaseManager(eid, actor, request.plantId))) throw new ForbiddenException('Only the store, the plant\'s purchase manager or purchasing can raise this purchase');
      const deliverTo = store._id;
      const number = await this.counters.next(oid(eid), 'PURCHASE_REQUEST', session);
      const [pr] = await this.prs.create(
        [{ enterpriseId: oid(eid), number, initiation: 'material_request', plantId: request.plantId ?? store.plantId ?? null, createdBy: oid(actor.sub), lines: [{ itemId: line.itemId, itemName: line.itemName, unit: line.unit, quantity: dto.qty, deliverToLocationId: deliverTo, originRequestId: request._id, originLineId: line._id, originNumber: request.number, quotes: [], status: 'open' }], history: [historyEntry(actor, 'created', `Raised from material request #${request.number} for ${dto.qty} ${line.unit} of ${line.itemName}`, undefined, { item: line.itemName, qty: dto.qty, request: request.number })] }],
        { session },
      );
      this.audit.record(actor, 'procurement.pr_from_request', 'purchase_request', pr._id, { number, request: request.number });
      await this.tellBuyer(eid, request.plantId ?? store.plantId, { type: 'procurement.pr_created', title: `Purchase request #${number}: ${dto.qty} ${line.unit} ${line.itemName}`, body: `For material request #${request.number}`, link: `/procurement/requests/${pr._id}` }, actor.sub);
      return pr;
    });
  }

  /** The plant's purchase manager is told about new purchase requests; with none set, everyone who allocates is. */
  private async tellBuyer(eid: string, plantId: Types.ObjectId | null | undefined, n: { type: string; title: string; body?: string; link: string }, except: string) {
    const p = plantId ? await this.plants.plantOrFail(eid, plantId).catch(() => null) : null;
    if (p?.purchaseManagerId && !eq(p.purchaseManagerId, except)) await this.notifications.notify(eid, [p.purchaseManagerId], n);
    else await this.notifications.notifyPermission(eid, 'procurement.allocate', n, except);
  }

  async listPrs(eid: string, actor: AuthUser, q: { status?: string; plantId?: string; page?: number; limit?: number }) {
    const filter: any = { enterpriseId: oid(eid), ...(await this.visibility(eid, actor, 'pr')) };
    if (q.status) filter.status = q.status;
    if (q.plantId) filter.plantId = oid(q.plantId);
    const page = q.page ?? 1;
    const limit = Math.min(q.limit ?? 30, 100);
    const [items, total] = await Promise.all([this.prs.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(), this.prs.countDocuments(filter)]);
    const people = await this.users.refs(items.map((i) => i.createdBy));
    const originOf = await this.origins(eid, items.flatMap((p) => p.lines));
    return { items: items.map((p: any) => ({ ...p, id: String(p._id), _id: undefined, createdByUser: people.get(String(p.createdBy)) ?? null, createdByName: people.get(String(p.createdBy))?.name ?? null, lines: p.lines.map((l: any) => ({ ...this.lineOut(l), origin: originOf(l) })) })), total, page, limit };
  }

  private lineOut = (l: any) => ({ ...l, id: String(l._id), _id: undefined, quotes: (l.quotes ?? []).map((q: any) => ({ ...q, id: String(q._id), _id: undefined })) });

  /** For lines raised from a material request: which request, project and deliverable they are for (null on standalone lines). */
  private async origins(eid: string, lines: Array<{ originRequestId?: Types.ObjectId | null }>) {
    const ids = [...new Set(lines.map((l) => l.originRequestId).filter(Boolean).map(String))];
    const reqs = ids.length ? await this.requestsSvc.requests.find({ _id: { $in: ids.map(oid) }, enterpriseId: oid(eid) }).select('number projectId projectName deliverableId deliverableName').lean() : [];
    const by = new Map(reqs.map((r: any) => [String(r._id), { requestId: String(r._id), requestNumber: r.number, projectId: r.projectId ? String(r.projectId) : null, projectName: r.projectName ?? null, deliverableId: r.deliverableId ? String(r.deliverableId) : null, deliverableName: r.deliverableName ?? null }]));
    return (l: { originRequestId?: Types.ObjectId | null }) => (l.originRequestId ? by.get(String(l.originRequestId)) ?? null : null);
  }

  async getPr(eid: string, id: string) {
    const pr = await this.loadPr(eid, id);
    const people = await this.users.refs([pr.createdBy, pr.cancelledBy, ...pr.lines.flatMap((l) => l.quotes.flatMap((q) => [q.quotedBy, q.allocation?.approvedBy]))]);
    const poIds = [...new Set(pr.lines.flatMap((l) => l.quotes.map((q) => q.allocation?.poId)).filter(Boolean).map(String))];
    const poNums = new Map((poIds.length ? await this.pos.find({ _id: { $in: poIds.map(oid) } }).select('poNumber status').lean() : []).map((p: any) => [String(p._id), p]));
    const locs = new Map((await this.locations.find({ enterpriseId: oid(eid) }).select('name').lean()).map((l) => [String(l._id), l.name]));
    const o: any = pr.toJSON();
    const originOf = await this.origins(eid, pr.lines);
    return { ...o, createdByName: people.get(String(pr.createdBy))?.name, lines: o.lines.map((l: any) => ({ ...l, origin: originOf(l), deliverToName: l.deliverToLocationId ? locs.get(String(l.deliverToLocationId)) : null, quotes: l.quotes.map((q: any) => ({ ...q, quotedByName: people.get(String(q.quotedBy))?.name, allocation: q.allocation ? { ...q.allocation, approvedByName: people.get(String(q.allocation.approvedBy))?.name ?? null, poNumber: q.allocation.poId ? (poNums.get(String(q.allocation.poId)) as any)?.poNumber ?? null : null } : q.allocation })) })) };
  }

  async cancelLine(eid: string, actor: AuthUser, prId: string, lineId: string) {
    return this.tx.run(async (session) => {
      const pr = await this.loadPr(eid, prId, session);
      if (!actor.permissions.has('procurement.allocate')) await this.buyer(eid, actor, 'procurement.request', pr.plantId, 'cancel purchase request lines of this plant');
      const line = pr.lines.find((l) => String(l._id) === lineId);
      if (!line) throw new NotFoundException('Line not found');
      if (line.quotes.some((q) => q.allocation?.status === 'locked')) throw new BadRequestException('This line is already on a purchase order');
      line.status = 'cancelled';
      pr.status = prHeaderStatus(pr.lines.map((l) => l.status));
      pr.history.push(historyEntry(actor, 'cancelled', `Cancelled the line for ${line.itemName}`, undefined, { item: line.itemName, qty: line.quantity }));
      await pr.save({ session: session ?? undefined });
      if (line.originRequestId && line.originLineId) {
        // give the shortfall back to the requester's line so it can be fulfilled another way
        await this.requestsSvc.requests.updateOne({ _id: line.originRequestId, 'lines._id': line.originLineId }, { $inc: { 'lines.$.purchaseRequestedQty': -(prLineNeed(line) - line.receivedQty) } }, { session });
        await this.requestsSvc.refreshLine(line.originRequestId, line.originLineId, session);
      }
      this.audit.record(actor, 'procurement.pr_line_cancelled', 'purchase_request', pr._id);
      return pr;
    });
  }

  // ---------------------------------------------------------------- quotes & allocations

  async addQuote(eid: string, actor: AuthUser, prId: string, lineId: string, dto: { vendorId: string; unitPrice: number; gstPercent?: number; quantityOffered: number; validUntil?: string; leadTimeDays?: number; notes?: string }) {
    const vendor = await this.vendors.findOne({ _id: oid(dto.vendorId), enterpriseId: oid(eid), active: true });
    if (!vendor) throw new BadRequestException('Unknown vendor');
    await this.tx.run(async (session) => {
      const pr = await this.loadPr(eid, prId, session);
      await this.buyer(eid, actor, 'procurement.quote', pr.plantId, 'add quotes for this plant');
      const line = pr.lines.find((l) => String(l._id) === lineId);
      if (!line || line.status === 'cancelled') throw new NotFoundException('Line not found');
      if (line.quotes.some((q) => !q.cancelled && eq(q.vendorId, vendor._id))) throw new ConflictException('This vendor has already quoted for the line - edit that quote instead');
      line.quotes.push({ vendorId: vendor._id, vendorName: vendor.name, ...priced(dto.unitPrice, dto.gstPercent), quantityOffered: dto.quantityOffered, quotedBy: oid(actor.sub), quotedAt: new Date(), validUntil: dto.validUntil, leadTimeDays: dto.leadTimeDays, notes: dto.notes, allocation: null, cancelled: false } as any);
      pr.history.push(historyEntry(actor, 'quoted', `${vendor.name} quoted ${dto.quantityOffered} ${line.unit} of ${line.itemName} at ${priced(dto.unitPrice, dto.gstPercent).unitPrice}${dto.gstPercent ? ` (${dto.unitPrice} + ${dto.gstPercent}% GST)` : ''}`, dto.notes, { vendor: vendor.name, item: line.itemName, unitPrice: priced(dto.unitPrice, dto.gstPercent).unitPrice, qty: dto.quantityOffered, leadTimeDays: dto.leadTimeDays }));
      await pr.save({ session: session ?? undefined });
    });
    return this.getPr(eid, prId);
  }

  async editQuote(eid: string, actor: AuthUser, prId: string, lineId: string, quoteId: string, dto: { unitPrice?: number; gstPercent?: number; quantityOffered?: number; validUntil?: string; leadTimeDays?: number; notes?: string }) {
    const pr = await this.loadPr(eid, prId);
    await this.buyer(eid, actor, 'procurement.quote', pr.plantId, 'edit quotes for this plant');
    const q = pr.lines.find((l) => String(l._id) === lineId)?.quotes.find((x) => String(x._id) === quoteId);
    if (!q) throw new NotFoundException('Quote not found');
    if (q.allocation && q.allocation.status !== 'unapproved') throw new BadRequestException('Un-approve the allocation before changing this quote');
    const { unitPrice, gstPercent, ...rest } = dto;
    Object.assign(q, defined(rest));
    // price and GST are re-worked together: the entered price is before GST when a rate is set
    if (unitPrice != null || gstPercent != null) Object.assign(q, priced(unitPrice ?? q.basePrice ?? q.unitPrice, gstPercent ?? q.gstPercent));
    pr.history.push(historyEntry(actor, 'quote_edited', `Changed ${q.vendorName}'s quote`, undefined, { vendor: q.vendorName, unitPrice: q.unitPrice, qty: q.quantityOffered }));
    await pr.save();
    return this.getPr(eid, prId);
  }

  async cancelQuote(eid: string, actor: AuthUser, prId: string, lineId: string, quoteId: string) {
    await this.tx.run(async (session) => {
      const pr = await this.loadPr(eid, prId, session);
      await this.buyer(eid, actor, 'procurement.quote', pr.plantId, 'cancel quotes for this plant');
      const line = pr.lines.find((l) => String(l._id) === lineId);
      const q = line?.quotes.find((x) => String(x._id) === quoteId);
      if (!line || !q) throw new NotFoundException('Quote not found');
      if (q.allocation?.status === 'locked') throw new BadRequestException('This quote is already on a purchase order');
      q.cancelled = true;
      if (q.allocation) q.allocation.status = 'unapproved';
      pr.history.push(historyEntry(actor, 'cancelled', `Withdrew ${q.vendorName}'s quote for ${line.itemName}`));
      this.recompute(pr);
      await pr.save({ session: session ?? undefined });
    });
    return this.getPr(eid, prId);
  }

  async allocate(eid: string, actor: AuthUser, prId: string, lineId: string, quoteId: string, qty: number) {
    await this.tx.run(async (session) => {
      const pr = await this.loadPr(eid, prId, session);
      await this.buyer(eid, actor, 'procurement.allocate', pr.plantId, 'allocate for this plant');
      const line = pr.lines.find((l) => String(l._id) === lineId);
      const q = line?.quotes.find((x) => String(x._id) === quoteId);
      if (!line || !q || q.cancelled) throw new NotFoundException('Quote not found');
      if (q.allocation?.status === 'locked') throw new ForbiddenException('This allocation is already on a purchase order');
      if (qty > q.quantityOffered + 1e-9) throw new BadRequestException(`The vendor only offered ${q.quantityOffered}`);
      const others = line.quotes.filter((x) => String(x._id) !== quoteId && !x.cancelled && x.allocation && x.allocation.status !== 'unapproved').reduce((a, x) => a + (x.allocation?.qty ?? 0), 0);
      if (qty > prLineNeed(line) - others + 1e-9) throw new BadRequestException(`Only ${r4(prLineNeed(line) - others)} is left to allocate`);
      q.allocation = { qty, status: 'approved', approvedBy: oid(actor.sub), approvedAt: new Date() } as any;
      pr.history.push(historyEntry(actor, 'approved', `Chose ${q.vendorName} for ${qty} ${line.unit} of ${line.itemName}`, undefined, { vendor: q.vendorName, item: line.itemName, qty, unitPrice: q.unitPrice, value: r2(qty * q.unitPrice) }));
      this.recompute(pr);
      await pr.save({ session: session ?? undefined });
      this.audit.record(actor, 'procurement.allocated', 'purchase_request', pr._id, { vendor: q.vendorName, qty });
    });
    return this.getPr(eid, prId);
  }

  async unallocate(eid: string, actor: AuthUser, prId: string, lineId: string, quoteId: string) {
    await this.tx.run(async (session) => {
      const pr = await this.loadPr(eid, prId, session);
      await this.buyer(eid, actor, 'procurement.allocate', pr.plantId, 'change allocations for this plant');
      const q = pr.lines.find((l) => String(l._id) === lineId)?.quotes.find((x) => String(x._id) === quoteId);
      if (!q?.allocation) throw new NotFoundException('Nothing allocated');
      if (q.allocation.status === 'locked') throw new ForbiddenException('Already on a purchase order');
      q.allocation.status = 'unapproved';
      pr.history.push(historyEntry(actor, 'unapproved', `Withdrew the choice of ${q.vendorName}`));
      this.recompute(pr);
      await pr.save({ session: session ?? undefined });
    });
    return this.getPr(eid, prId);
  }

  /** Approved, not-yet-ordered allocations across all requests - what a PO can be assembled from. */
  async openAllocations(eid: string, vendorId?: string, actor?: AuthUser) {
    // purchase managers without the blanket permission see only their plants' allocations
    const onlyPlants = actor && !actor.permissions.has('procurement.order') && !actor.permissions.has('procurement.allocate') ? await this.plants.purchasingPlantIds(eid, actor) : null;
    const prs = await this.prs.find({ enterpriseId: oid(eid), status: { $in: ['partially_approved', 'fully_approved'] }, ...(onlyPlants ? { plantId: { $in: onlyPlants } } : {}) }).lean();
    const originOf = await this.origins(eid, prs.flatMap((p) => p.lines));
    const { storeName, plantName } = await this.plants.names(eid);
    const out: any[] = [];
    for (const p of prs) for (const l of p.lines) for (const q of l.quotes) {
      if (q.cancelled || q.allocation?.status !== 'approved') continue;
      if (vendorId && String(q.vendorId) !== vendorId) continue;
      out.push({ origin: originOf(l), prId: String(p._id), prNumber: p.number, plantId: p.plantId ? String(p.plantId) : null, plantName: p.plantId ? plantName.get(String(p.plantId)) ?? null : null, deliverToName: l.deliverToLocationId ? storeName.get(String(l.deliverToLocationId)) ?? null : null, lineId: String(l._id), quoteId: String(q._id), itemId: String(l.itemId), itemName: l.itemName, unit: l.unit, qty: q.allocation!.qty, unitPrice: q.unitPrice, vendorId: String(q.vendorId), vendorName: q.vendorName, deliverToLocationId: l.deliverToLocationId ? String(l.deliverToLocationId) : null, originNumber: l.originNumber });
    }
    return out;
  }

  // ---------------------------------------------------------------- purchase orders

  async createPo(eid: string, actor: AuthUser, dto: { vendorId: string; allocations: Array<{ prId: string; lineId: string; quoteId: string }>; expectedDate?: string; notes?: string; terms?: string; charges?: Array<{ type: 'delivery' | 'insurance' | 'loading' | 'other'; amount: number; note?: string }>; roundOff?: number }) {
    const vendor = await this.vendors.findOne({ _id: oid(dto.vendorId), enterpriseId: oid(eid) }).lean();
    if (!vendor) throw new NotFoundException('Vendor not found');
    const ent = await this.enterprises.findById(oid(eid)).lean();
    if (!ent) throw new NotFoundException();

    return this.tx.run(async (session) => {
      const cache = new Map<string, any>();
      const lines: any[] = [];
      for (const a of dto.allocations) {
        const pr = cache.get(a.prId) ?? (await this.loadPr(eid, a.prId, session));
        cache.set(a.prId, pr);
        const line = pr.lines.find((l: PrLine) => String(l._id) === a.lineId);
        const q = line?.quotes.find((x: Quote) => String(x._id) === a.quoteId);
        if (!line || !q || q.cancelled || q.allocation?.status !== 'approved') throw new BadRequestException('Every allocation must currently be approved and not yet ordered');
        if (!eq(q.vendorId, vendor._id)) throw new BadRequestException('All lines on a purchase order must be for the same vendor');
        lines.push({ pr, line, q });
      }
      // a PO delivers to one store: the store its lines were raised for
      const stores = [...new Set(lines.map(({ line }) => String(line.deliverToLocationId ?? '')))];
      if (stores.length > 1) throw new BadRequestException('These lines are for different stores - make one purchase order per store');
      const targetLoc = stores[0] ? await this.plants.storeOrFail(eid, stores[0], false) : await this.plants.defaultStoreFor(eid, lines[0].pr.plantId);
      const target = targetLoc._id;
      for (const pr of new Set(lines.map((x) => x.pr))) await this.buyer(eid, actor, 'procurement.order', (pr as any).plantId, 'order for this plant');
      const goods = r2(lines.reduce((s, x) => s + x.q.allocation.qty * x.q.unitPrice, 0));
      const charges = (dto.charges ?? []).map((c) => ({ type: c.type, amount: r2(c.amount), note: c.note?.trim() || undefined }));
      const chargesTotal = r2(charges.reduce((a, c) => a + c.amount, 0));
      const roundOff = r2(dto.roundOff ?? 0);
      const total = r2(goods + chargesTotal + roundOff);
      const number = await this.counters.next(oid(eid), 'PURCHASE_ORDER', session);
      const prefix = ent.settings?.poPrefix || 'PO';
      // furniture rule: every purchase order waits for an approver
      const [po] = await this.pos.create(
        [{
          enterpriseId: oid(eid), number, poNumber: `${prefix}-${String(number).padStart(5, '0')}`, vendorId: vendor._id,
          vendorSnapshot: { name: vendor.name, gstNumber: vendor.gstNumber, address: vendor.address, contactName: vendor.contactName, contactPhone: vendor.contactPhone, contactEmail: vendor.contactEmail, bankAccountName: vendor.bankAccountName, bankAccountNumber: vendor.bankAccountNumber, bankIfsc: vendor.bankIfsc, paymentTerms: vendor.paymentTerms },
          enterpriseSnapshot: { name: ent.name, legalName: ent.legalName, gstNumber: ent.gstNumber, addressLine1: ent.addressLine1, addressLine2: ent.addressLine2, city: ent.city, state: ent.state, pincode: ent.pincode, country: ent.country, contactEmail: ent.contactEmail, contactPhone: ent.contactPhone },
          status: 'pending_approval', deliverToLocationId: target, deliverToName: targetLoc?.name, plantId: targetLoc.plantId ?? lines[0].pr.plantId ?? null, expectedDate: dto.expectedDate, notes: dto.notes, terms: (dto.terms !== undefined ? dto.terms : ent.settings?.poTerms)?.trim() || undefined, totalAmount: total, goodsTotal: goods, charges, chargesTotal, chargesBooked: 0, roundOff,
          createdBy: oid(actor.sub),
          history: [historyEntry(actor, 'created', `Created ${prefix}-${String(number).padStart(5, '0')} for ${vendor.name} (${lines.length} line${lines.length === 1 ? '' : 's'}, total ${total}${chargesTotal ? ` incl. ${chargesTotal} charges` : ''})`, dto.notes, { vendor: vendor.name, total, goods, chargesTotal, expectedDate: dto.expectedDate })],
          lines: lines.map(({ pr, line, q }) => ({ prId: pr._id, prLineId: line._id, quoteId: q._id, itemId: line.itemId, itemName: line.itemName, unit: line.unit, qty: q.allocation.qty, unitPrice: q.unitPrice, basePrice: q.basePrice, gstPercent: q.gstPercent, lineTotal: r2(q.allocation.qty * q.unitPrice), receivedQty: 0, status: 'pending', originRequestId: line.originRequestId, originLineId: line.originLineId })),
        }],
        { session },
      );
      for (const { q } of lines) {
        q.allocation.status = 'locked';
        q.allocation.poId = po._id;
      }
      for (const pr of cache.values()) {
        pr.history.push(historyEntry(actor, 'ordered', `Placed on ${po.poNumber} with ${vendor.name}`, undefined, { po: po.poNumber, vendor: vendor.name }));
        this.recompute(pr);
        await pr.save({ session: session ?? undefined });
      }
      await this.notifications.notifyPermission(eid, 'procurement.approve', { type: 'procurement.po_pending', title: `${po.poNumber} needs approval`, body: `${vendor.name} · ${total}`, link: `/procurement/orders/${po._id}` }, actor.sub);
      this.audit.record(actor, 'procurement.po_created', 'purchase_order', po._id, { poNumber: po.poNumber, total });
      return po;
    });
  }

  async listPos(eid: string, actor: AuthUser, q: { q?: string; from?: string; to?: string; status?: string; vendorId?: string; open?: boolean; plantId?: string; storeId?: string; page?: number; limit?: number }) {
    const filter: any = { enterpriseId: oid(eid), ...(await this.visibility(eid, actor, 'po')) };
    if (q.plantId) filter.plantId = oid(q.plantId);
    if (q.storeId) filter.deliverToLocationId = oid(q.storeId);
    if (q.status) filter.status = q.status;
    if (q.vendorId) filter.vendorId = oid(q.vendorId);
    if (q.open) filter.status = { $in: ['approved', 'partially_received'] };
    // search: the order number, the vendor or any item on it
    if (q.q?.trim()) { const re = new RegExp(escapeRegex(q.q.trim()), 'i'); filter.$and = [{ $or: [{ poNumber: re }, { 'vendorSnapshot.name': re }, { 'lines.itemName': re }, { notes: re }] }]; }
    if (q.from || q.to) filter.createdAt = { ...(q.from ? { $gte: new Date(`${q.from}T00:00:00+05:30`) } : {}), ...(q.to ? { $lt: new Date(new Date(`${q.to}T00:00:00+05:30`).getTime() + 86_400_000) } : {}) };
    const page = q.page ?? 1;
    const limit = Math.min(q.limit ?? 30, 100);
    const [items, total] = await Promise.all([this.pos.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(), this.pos.countDocuments(filter)]);
    const people = await this.users.refs(items.flatMap((p: any) => [p.createdBy, p.approvedBy, p.cancelledBy]));
    const nm = (x: any) => (x ? people.get(String(x))?.name ?? null : null);
    const originOf = await this.origins(eid, items.flatMap((p) => p.lines));
    return { items: items.map((p: any) => ({ ...p, id: String(p._id), _id: undefined, vendorName: p.vendorSnapshot?.name, createdByName: nm(p.createdBy), approvedByName: nm(p.approvedBy), cancelledByName: nm(p.cancelledBy), lines: p.lines.map((l: any) => ({ ...this.lineOut(l), origin: originOf(l) })) })), total, page, limit };
  }

  async getPo(eid: string, id: string) {
    const po = await this.pos.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!po) throw new NotFoundException('Purchase order not found');
    const people = await this.users.refs([po.createdBy, po.approvedBy, po.cancelledBy, ...po.lines.map((l) => l.closedBy), ...(po.returns ?? []).flatMap((r) => [r.returnedBy, r.decidedBy, r.reversedBy])]);
    const prs = new Map((await this.prs.find({ _id: { $in: [...new Set(po.lines.map((l) => String(l.prId)))].map(oid) } }).select('number').lean()).map((p: any) => [String(p._id), p.number]));
    const o: any = po.toJSON();
    // orders raised before the company profile was filled in have a thin snapshot: fill the gaps from the current profile
    const ent: any = await this.enterprises.findById(oid(eid)).lean();
    const snap = o.enterpriseSnapshot ?? {};
    if (ent) for (const k of ['name', 'legalName', 'gstNumber', 'addressLine1', 'addressLine2', 'city', 'state', 'pincode', 'country', 'contactEmail', 'contactPhone']) if (!snap[k] && ent[k]) snap[k] = ent[k];
    o.enterpriseSnapshot = snap;
    const originOf = await this.origins(eid, po.lines);
    return {
      ...o, createdByName: people.get(String(po.createdBy))?.name, approvedByName: po.approvedBy ? people.get(String(po.approvedBy))?.name : null, cancelledByName: po.cancelledBy ? people.get(String(po.cancelledBy))?.name : null,
      /** what is owed to the vendor once credited returns come off */
      payable: r2(po.totalAmount - (po.creditTotal ?? 0)),
      /** what sending goods back cost us over all returns (already taken off creditTotal) */
      returnChargesTotal: r2((po.returns ?? []).reduce((a, r) => a + (r.chargesTotal ?? 0), 0)),
      returns: (o.returns ?? []).map((r: any) => ({ ...r, status: r.status ?? 'approved', returnedByName: r.returnedBy ? people.get(String(r.returnedBy))?.name ?? null : null, decidedByName: r.decidedBy ? people.get(String(r.decidedBy))?.name ?? null : null, reversedByName: r.reversedBy ? people.get(String(r.reversedBy))?.name ?? null : null })),
      lines: o.lines.map((l: any) => ({ ...l, prNumber: prs.get(String(l.prId)) ?? null, origin: originOf(l), pending: r4(Math.max(0, poLineDue(l))), held: r4(Math.max(0, poLineHeld(l))), returnable: r4(Math.max(0, this.returnable(po, po.lines.find((x) => String(x._id) === String(l.id ?? l._id)) ?? l))), closedByName: l.closedBy ? people.get(String(l.closedBy))?.name ?? null : null })),
    };
  }

  async approvePo(eid: string, actor: AuthUser, id: string) {
    const po = await this.pos.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!po) throw new NotFoundException();
    if (po.status !== 'pending_approval') throw new BadRequestException('This purchase order is not awaiting approval');
    po.status = 'approved';
    po.approvedBy = oid(actor.sub);
    po.approvedAt = new Date();
    po.history.push(historyEntry(actor, 'approved', `Approved ${po.poNumber} (${po.totalAmount})`, undefined, { total: po.totalAmount }));
    await po.save();
    await this.notifications.notify(eid, [po.createdBy], { type: 'procurement.po_approved', title: `${po.poNumber} approved`, link: `/procurement/orders/${po._id}`, email: true });
    this.audit.record(actor, 'procurement.po_approved', 'purchase_order', po._id, { poNumber: po.poNumber });
    return po;
  }

  async cancelPo(eid: string, actor: AuthUser, id: string, reason?: string) {
    return this.tx.run(async (session) => {
      const po = await this.pos.findOne({ _id: oid(id), enterpriseId: oid(eid) }).session(session ?? null);
      if (!po) throw new NotFoundException();
      if (!actor.permissions.has('procurement.approve')) await this.buyer(eid, actor, 'procurement.order', po.plantId, 'cancel orders of this plant');
      if (po.status === 'cancelled') return po;
      if (po.lines.some((l) => l.receivedQty > 0)) throw new BadRequestException('Goods have already been received against this order');
      po.status = 'cancelled';
      po.cancelReason = reason;
      po.cancelledBy = oid(actor.sub);
      po.cancelledAt = new Date();
      po.history.push(historyEntry(actor, 'cancelled', `Cancelled ${po.poNumber}`, reason));
      po.lines.forEach((l) => (l.status = 'cancelled'));
      await po.save({ session: session ?? undefined });
      // allocations return to the pool so the lines can be ordered again
      for (const prId of new Set(po.lines.map((l) => String(l.prId)))) {
        const pr = await this.loadPr(eid, prId, session);
        for (const l of pr.lines) for (const q of l.quotes) if (q.allocation?.status === 'locked' && eq(q.allocation.poId, po._id)) {
          q.allocation.status = 'approved';
          q.allocation.poId = undefined;
        }
        this.recompute(pr);
        await pr.save({ session: session ?? undefined });
      }
      this.audit.record(actor, 'procurement.po_cancelled', 'purchase_order', po._id, { poNumber: po.poNumber, reason });
      return po;
    });
  }

  /**
   * Flat charges (delivery, insurance...) of an order. They go into stock cost as goods arrive, so after approval they
   * can still change (with a reason) but never below what receipts already booked.
   */
  /** The terms and conditions belong to the order: they can be written or changed until the order is cancelled. */
  async setTerms(eid: string, actor: AuthUser, id: string, input: string) {
    const po = await this.pos.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!po) throw new NotFoundException('Purchase order not found');
    if (!actor.permissions.has('procurement.approve')) await this.buyer(eid, actor, 'procurement.order', po.plantId, 'change terms on orders of this plant');
    if (po.status === 'cancelled') throw new BadRequestException('A cancelled order cannot be changed');
    const terms = input.trim() || undefined;
    const had = !!po.terms;
    if (terms === (po.terms || undefined)) return this.getPo(eid, id);
    po.set({ terms });
    po.history.push(historyEntry(actor, 'terms_changed', terms ? `Terms and conditions ${had ? 'updated' : 'added'} on ${po.poNumber}` : `Terms and conditions removed from ${po.poNumber}`));
    await po.save();
    this.audit.record(actor, 'procurement.po_terms', 'purchase_order', po._id, { poNumber: po.poNumber });
    return this.getPo(eid, id);
  }

  async setCharges(eid: string, actor: AuthUser, id: string, input: Array<{ type: 'delivery' | 'insurance' | 'loading' | 'other'; amount: number; note?: string }>, reason?: string, roundOffIn?: number) {
    const po = await this.pos.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!po) throw new NotFoundException('Purchase order not found');
    if (!actor.permissions.has('procurement.approve')) await this.buyer(eid, actor, 'procurement.order', po.plantId, 'change charges on orders of this plant');
    if (['cancelled', 'fully_received', 'closed'].includes(po.status)) throw new BadRequestException('Nothing more is coming on this order, so its charges can no longer change');
    const approved = po.status !== 'pending_approval';
    if (approved && !reason?.trim()) throw new BadRequestException('Give a reason for changing the charges of an approved order');
    const charges = input.map((c) => ({ type: c.type, amount: r2(c.amount), note: c.note?.trim() || undefined }));
    const total = r2(charges.reduce((a, c) => a + c.amount, 0));
    if (total < (po.chargesBooked ?? 0) - 0.005) throw new BadRequestException(`${po.chargesBooked} of the charges is already in the cost of goods received, so they cannot go below that`);
    const before = po.chargesTotal ?? 0;
    const roundOff = roundOffIn === undefined ? po.roundOff ?? 0 : r2(roundOffIn);
    const roundBefore = po.roundOff ?? 0;
    po.set({ charges, chargesTotal: total, roundOff, totalAmount: r2((po.goodsTotal ?? 0) + total + roundOff) });
    po.history.push(historyEntry(actor, 'charges_changed', `Flat charges ${before} → ${total}${roundOff !== roundBefore ? `, round off ${roundBefore} → ${roundOff}` : ''} on ${po.poNumber}`, reason, { before, after: total, roundOff, charges: charges.map((c) => ({ type: c.type, amount: c.amount })) }));
    await po.save();
    this.audit.record(actor, 'procurement.po_charges', 'purchase_order', po._id, { poNumber: po.poNumber, before, after: total });
    return this.getPo(eid, id);
  }

  /**
   * Close what is still due on one line of an approved order while the other lines carry on. The order line keeps its
   * ordered quantity and records closedQty. On the purchase request the vendor's locked allocation shrinks to what
   * arrived; then either
   *   reorder    - the shortfall is open on the purchase request again, to be bought (from this or another vendor), or
   *   not_needed - it is closed there too and handed back to the originating material request line, which the store can
   *                then issue from stock or the requester can close.
   * Stock and cost are untouched - nothing closed ever arrived.
   */
  async closePoLine(eid: string, actor: AuthUser, id: string, lineId: string, dto: { mode: 'reorder' | 'not_needed'; reason?: string }) {
    return this.tx.run(async (session) => {
      const po = await this.pos.findOne({ _id: oid(id), enterpriseId: oid(eid) }).session(session ?? null);
      if (!po) throw new NotFoundException('Purchase order not found');
      if (!actor.permissions.has('procurement.approve')) await this.buyer(eid, actor, 'procurement.order', po.plantId, 'close order lines of this plant');
      if (!['approved', 'partially_received'].includes(po.status)) throw new BadRequestException(po.status === 'pending_approval' ? 'This order is not approved yet - change or cancel it instead' : 'Nothing is due on this order any more');
      const line = po.lines.find((l) => String(l._id) === lineId);
      if (!line) throw new NotFoundException('Line not found on this order');
      const qty = r4(poLineDue(line));
      if (qty <= 1e-9) throw new BadRequestException(`Nothing more is due for ${line.itemName}`);

      line.closedQty = r4((line.closedQty ?? 0) + qty);
      line.closedMode = dto.mode;
      line.closedReason = dto.reason;
      line.closedBy = oid(actor.sub);
      line.closedAt = new Date();
      line.status = poLineStatus(line);
      po.status = poStatus(po.lines);
      const what = `${qty} ${line.unit} of ${line.itemName}`;
      po.history.push(historyEntry(actor, 'line_closed', `Closed ${what} that will not be received - ${dto.mode === 'reorder' ? 'to be ordered again' : 'no longer needed'}`, dto.reason, { item: line.itemName, qty, unit: line.unit, mode: dto.mode, value: r2(qty * line.unitPrice) }));
      await po.save({ session: session ?? undefined });

      const pr = await this.loadPr(eid, String(line.prId), session);
      const prl = pr.lines.find((l) => eq(l._id, line.prLineId));
      const q = prl?.quotes.find((x) => eq(x._id, line.quoteId));
      if (q?.allocation) {
        const left = r4(q.allocation.qty - qty);
        q.allocation = left > 1e-9 ? ({ ...(q.allocation as any).toObject?.() ?? q.allocation, qty: left } as any) : null;
      }
      if (prl && dto.mode === 'not_needed') prl.closedQty = r4((prl.closedQty ?? 0) + qty);
      pr.history.push(historyEntry(actor, dto.mode === 'reorder' ? 'reopened' : 'line_closed', dto.mode === 'reorder' ? `${what} not delivered on ${po.poNumber} - open to order again` : `${what} not delivered on ${po.poNumber} - no longer needed`, dto.reason, { po: po.poNumber, item: line.itemName, qty }));
      this.recompute(pr);
      await pr.save({ session: session ?? undefined });

      if (dto.mode === 'not_needed' && prl?.originRequestId && prl.originLineId) {
        // the requester's line stops waiting for this purchase: the store can issue it from stock, or the requester can close it
        await this.requestsSvc.requests.updateOne({ _id: prl.originRequestId, 'lines._id': prl.originLineId }, { $inc: { 'lines.$.purchaseRequestedQty': -qty } }, { session });
        await this.requestsSvc.refreshLine(prl.originRequestId, prl.originLineId, session);
        await this.notifications.notifyPermission(eid, 'inventory.issue', { type: 'procurement.po_line_closed', title: `${what} will not be purchased`, body: `Closed on ${po.poNumber}${dto.reason ? ` - ${dto.reason}` : ''}. Request #${prl.originNumber ?? ''} can be issued from stock or closed.`.replace(' #.', '.'), link: `/inventory/requests/${prl.originRequestId}` }, actor.sub);
      } else if (dto.mode === 'reorder') {
        await this.notifications.notifyPermission(eid, 'procurement.allocate', { type: 'procurement.po_line_reorder', title: `Order ${what} again`, body: `Not delivered on ${po.poNumber}${dto.reason ? ` - ${dto.reason}` : ''}`, link: `/procurement/requests/${pr._id}` }, actor.sub);
      }
      this.audit.record(actor, 'procurement.po_line_closed', 'purchase_order', po._id, { poNumber: po.poNumber, item: line.itemName, qty, mode: dto.mode });
      return po;
    });
  }

  async receivePo(eid: string, actor: AuthUser, id: string, dto: { lines: Array<{ lineId: string; qty: number }>; invoiceNo?: string; note?: string }) {
    return this.tx.run(async (session) => {
      const po = await this.pos.findOne({ _id: oid(id), enterpriseId: oid(eid) }).session(session ?? null);
      if (!po) throw new NotFoundException('Purchase order not found');
      await this.plants.assertStoreHand(eid, actor, 'procurement.receive', po.deliverToLocationId, 'receive deliveries at this store');
      if (po.status === 'pending_approval') throw new BadRequestException('This purchase order has not been approved yet');
      if (po.status === 'cancelled') throw new BadRequestException('This purchase order is cancelled');

      const prCache = new Map<string, any>();
      // flat charges still to book, spread over what is still due: fixed before this delivery is applied
      const perUnit = new Map(po.lines.map((l) => [String(l._id), chargePerUnit(po, l.unitPrice)]));
      let booked = 0;
      for (const r of dto.lines) {
        const line = po.lines.find((l) => String(l._id) === r.lineId);
        if (!line) throw new NotFoundException('Line not found on this order');
        const remaining = poLineDue(line);
        if (r.qty > remaining + 1e-9) throw new BadRequestException(remaining > 1e-9 ? `Only ${r4(remaining)} ${line.unit} of ${line.itemName} is still due` : `Nothing more is due for ${line.itemName}`);
        const extra = r4(perUnit.get(String(line._id)) ?? 0);
        const landed = r4(line.unitPrice + extra);
        booked += r2(r.qty * extra);
        line.chargeBooked = r2((line.chargeBooked ?? 0) + r.qty * extra);
        await this.engine.increase(eid, { itemId: line.itemId, locationId: po.deliverToLocationId, qty: r.qty, type: 'purchase_receipt', refType: 'po_line', refId: line._id, userId: actor.sub, note: [po.poNumber, dto.invoiceNo, dto.note].filter(Boolean).join(' · ') }, landed, session);
        await this.movements.create([{ enterpriseId: oid(eid), type: 'receipt', itemId: line.itemId, qty: r.qty, unitCost: landed, toLocationId: po.deliverToLocationId, sourceType: 'purchase_order', sourceId: po._id, requestId: line.originRequestId, lineId: line.originLineId, status: 'received', receivedBy: oid(actor.sub), receivedAt: new Date(), dispatchedAt: new Date(), note: po.poNumber }], { session });
        line.receivedQty = r4(line.receivedQty + r.qty);
        line.status = poLineStatus(line);

        const pr = prCache.get(String(line.prId)) ?? (await this.loadPr(eid, String(line.prId), session));
        prCache.set(String(line.prId), pr);
        const prl = pr.lines.find((l: PrLine) => eq(l._id, line.prLineId));
        if (prl) prl.receivedQty = r4(prl.receivedQty + r.qty);
        if (line.originRequestId && line.originLineId) {
          await this.requestsSvc.onPurchaseReceived(eid, line.originRequestId, line.originLineId, r.qty, actor, session);
        }
      }
      po.chargesBooked = Math.min(po.chargesTotal ?? 0, r2((po.chargesBooked ?? 0) + booked));
      po.status = poStatus(po.lines);
      const got = dto.lines.map((r) => { const l = po.lines.find((x) => String(x._id) === r.lineId)!; return { item: l.itemName, qty: r.qty, unit: l.unit, value: r2(r.qty * l.unitPrice) }; });
      po.history.push(historyEntry(actor, 'received', `Received ${got.map((g) => `${g.qty} ${g.unit} ${g.item}`).join(', ')} into ${po.deliverToName ?? 'the store'}`, dto.note, { invoiceNo: dto.invoiceNo, lines: got, value: r2(got.reduce((a, g) => a + g.value, 0)) }));
      await po.save({ session: session ?? undefined });
      for (const pr of prCache.values()) {
        this.recompute(pr);
        await pr.save({ session: session ?? undefined });
      }
      this.audit.record(actor, 'procurement.po_received', 'purchase_order', po._id, { poNumber: po.poNumber, lines: dto.lines.length });
      return po;
    });
  }

  /** What a line could still go back to the vendor: held, less what other returns waiting for approval already ask for. */
  private returnable(po: any, line: any, exceptReturnId?: string) {
    const asked = (po.returns ?? []).filter((r: any) => r.status === 'pending' && String(r._id) !== exceptReturnId).flatMap((r: any) => r.lines).filter((l: any) => eq(l.lineId, line._id)).reduce((a: number, l: any) => a + l.qty, 0);
    return r4(poLineHeld(line) - asked);
  }

  /**
   * Ask to send received goods back to the vendor: any part of any line, up to what is still held from this order (less
   * what other pending returns ask for). Nothing moves yet - the return waits for someone allowed to approve returns to
   * vendor (see decideReturn). The store or the buyer asks.
   */
  async returnPo(eid: string, actor: AuthUser, id: string, dto: { lines: Array<{ lineId: string; qty: number }>; mode: ReturnMode; reason: string; note?: string; charges?: ChargeIn[]; roundOff?: number }) {
    const po = await this.pos.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!po) throw new NotFoundException('Purchase order not found');
    await this.plants.assertStoreHand(eid, actor, 'procurement.receive', po.deliverToLocationId, 'return goods from this store').catch(async (e) => {
      if (actor.permissions.has('procurement.approve') || actor.permissions.has('procurement.approve_return')) return;
      await this.buyer(eid, actor, 'procurement.order', po.plantId, 'return goods on orders of this plant').catch(() => { throw e; });
    });
    if (['pending_approval', 'cancelled'].includes(po.status)) throw new BadRequestException('Nothing has been received on this order');
    const reason = dto.reason?.trim();
    if (!reason) throw new BadRequestException('Give a reason for the return');
    if (new Set(dto.lines.map((l) => l.lineId)).size !== dto.lines.length) throw new BadRequestException('Each line can appear once in a return');
    const out = dto.lines.map((r) => {
      const line = po.lines.find((l) => String(l._id) === r.lineId);
      if (!line) throw new NotFoundException('Line not found on this order');
      const can = this.returnable(po, line);
      if (r.qty > can + 1e-9) throw new BadRequestException(can > 1e-9 ? `Only ${can} ${line.unit} of ${line.itemName} can be returned${can < poLineHeld(line) - 1e-9 ? ' (the rest is already on a return waiting for approval)' : ''}` : `Nothing of ${line.itemName} is left to return`);
      return { lineId: line._id, itemName: line.itemName, unit: line.unit, qty: r.qty, unitPrice: line.unitPrice, value: r2(r.qty * line.unitPrice), charge: 0 };
    });
    const value = r2(out.reduce((a, l) => a + l.value, 0));
    const charges = cleanCharges(dto.charges);
    const chargesTotal = r2(charges.reduce((a, c) => a + c.amount, 0));
    const roundOff = r2(dto.roundOff ?? 0);
    const rec = { number: (po.returns?.length ?? 0) + 1, status: 'pending', mode: dto.mode, lines: out, value, charges, chargesTotal, roundOff, credit: 0, reason, note: dto.note?.trim() || undefined, returnedBy: oid(actor.sub), returnedAt: new Date() };
    rec.credit = returnCredit(rec);
    po.returns.push(rec as any);
    const what = out.map((l) => `${l.qty} ${l.unit} ${l.itemName}`).join(', ');
    po.history.push(historyEntry(actor, 'return_requested', `Asked to return ${what} to ${po.vendorSnapshot?.name ?? 'the vendor'} (return ${rec.number}, ${RETURN_THEN[dto.mode]}) - waiting for approval`, reason, { return: rec.number, mode: dto.mode, value, chargesTotal, roundOff, credit: rec.credit, note: dto.note }));
    await po.save();
    const n = { type: 'procurement.po_return_pending', title: `${po.poNumber}: return ${rec.number} needs approval`, body: `${what} to ${po.vendorSnapshot?.name ?? 'the vendor'} - ${reason}`, link: `/procurement/orders/${po._id}` };
    await this.notifications.notifyPermission(eid, 'procurement.approve_return', n, actor.sub);
    this.audit.record(actor, 'procurement.po_return_requested', 'purchase_order', po._id, { poNumber: po.poNumber, return: rec.number, mode: dto.mode, value });
    return this.getPo(eid, id);
  }

  /**
   * approve: the return takes effect. The goods leave the store at what they cost (price plus their share of the flat
   * charges), so the store keeps the value of what remains. Then, by mode:
   *   replace    - the vendor sends them again: due on this order again (the next receipt books the charges again);
   *   reorder    - the vendor credits them: closed on this order, open on the purchase request to buy again;
   *   not_needed - the vendor credits them: closed here and on the purchase request, handed back to the material request.
   * reject: by an approver, nothing happens. cancel: the person who asked (or an approver) withdraws it while pending.
   */
  async decideReturn(eid: string, actor: AuthUser, id: string, returnId: string, decision: 'approve' | 'reject' | 'cancel', why?: string) {
    const approver = actor.permissions.has('procurement.approve_return') || actor.permissions.has('procurement.approve');
    await this.tx.run(async (session) => {
      const po = await this.pos.findOne({ _id: oid(id), enterpriseId: oid(eid) }).session(session ?? null);
      if (!po) throw new NotFoundException('Purchase order not found');
      const rec = po.returns.find((x) => String(x._id) === returnId);
      if (!rec) throw new NotFoundException('Return not found on this order');
      if (rec.status !== 'pending') throw new BadRequestException(`Return ${rec.number} is already ${rec.status}`);
      const what = rec.lines.map((l) => `${l.qty} ${l.unit} ${l.itemName}`).join(', ');
      if (decision !== 'approve') {
        if (decision === 'reject' && !approver) throw new ForbiddenException('Only someone who approves returns to vendor can reject one');
        if (decision === 'cancel' && !approver && !eq(rec.returnedBy, actor.sub)) throw new ForbiddenException('Only the person who asked for the return can withdraw it');
        Object.assign(rec, { status: decision === 'reject' ? 'rejected' : 'cancelled', decidedBy: oid(actor.sub), decidedAt: new Date(), rejectionReason: why?.trim() || undefined });
        po.markModified('returns');
        po.history.push(historyEntry(actor, decision === 'reject' ? 'return_rejected' : 'return_cancelled', `Return ${rec.number} (${what}) ${decision === 'reject' ? 'rejected' : 'withdrawn'} - nothing goes back`, why, { return: rec.number }));
        await po.save({ session: session ?? undefined });
        if (decision === 'reject' && rec.returnedBy && !eq(rec.returnedBy, actor.sub)) await this.notifications.notify(eid, [rec.returnedBy], { type: 'procurement.po_return_rejected', title: `${po.poNumber}: return ${rec.number} rejected`, body: why, link: `/procurement/orders/${po._id}` });
        return;
      }
      if (!approver) throw new ForbiddenException('You are not allowed to approve returns to vendor');
      if (['pending_approval', 'cancelled'].includes(po.status)) throw new BadRequestException('Nothing has been received on this order');
      const credit = rec.mode !== 'replace';
      const prCache = new Map<string, any>();
      let chargeOut = 0;
      for (const rl of rec.lines) {
        const line = po.lines.find((l) => eq(l._id, rl.lineId));
        if (!line) throw new NotFoundException('Line not found on this order');
        const held = r4(poLineHeld(line));
        if (rl.qty > this.returnable(po, line, returnId) + 1e-9) throw new BadRequestException(`Only ${held} ${line.unit} of ${line.itemName} is still held from this order`);
        // the returned units take their share of the charges that went into stock with them
        const charge = r2(held > 1e-9 ? ((line.chargeBooked ?? 0) * rl.qty) / held : 0);
        const landed = r4(line.unitPrice + charge / rl.qty);
        await this.engine.decrease(eid, { itemId: line.itemId, locationId: po.deliverToLocationId, qty: rl.qty, type: 'purchase_return', refType: 'po_line', refId: line._id, userId: actor.sub, note: [po.poNumber, `return ${rec.number} to vendor`, rec.reason].join(' · ') }, session, landed);
        await this.movements.create([{ enterpriseId: oid(eid), type: 'return', itemId: line.itemId, qty: rl.qty, unitCost: landed, fromLocationId: po.deliverToLocationId, toLocationId: null, sourceType: 'purchase_return', sourceId: po._id, requestId: line.originRequestId, lineId: line.originLineId, status: 'received', dispatchedBy: oid(actor.sub), dispatchedAt: new Date(), note: `${po.poNumber} returned to ${po.vendorSnapshot?.name ?? 'vendor'}` }], { session });
        line.returnedQty = r4((line.returnedQty ?? 0) + rl.qty);
        line.chargeBooked = r2(Math.max(0, (line.chargeBooked ?? 0) - charge));
        if (credit) line.closedQty = r4((line.closedQty ?? 0) + rl.qty);
        line.status = poLineStatus(line);
        rl.charge = charge;
        chargeOut += charge;

        const pr = prCache.get(String(line.prId)) ?? (await this.loadPr(eid, String(line.prId), session));
        prCache.set(String(line.prId), pr);
        const prl: PrLine | undefined = pr.lines.find((l: PrLine) => eq(l._id, line.prLineId));
        if (!prl) continue;
        prl.receivedQty = r4(Math.max(0, prl.receivedQty - rl.qty));
        if (credit) {
          // the vendor will not send these again: its allocation shrinks to what it still delivers
          const q = prl.quotes.find((x) => eq(x._id, line.quoteId));
          if (q?.allocation) {
            const left = r4(q.allocation.qty - rl.qty);
            q.allocation = left > 1e-9 ? ({ ...((q.allocation as any).toObject?.() ?? q.allocation), qty: left } as any) : null;
          }
        }
        if (rec.mode === 'not_needed') {
          prl.closedQty = r4((prl.closedQty ?? 0) + rl.qty);
          if (prl.originRequestId && prl.originLineId) {
            await this.requestsSvc.requests.updateOne({ _id: prl.originRequestId, 'lines._id': prl.originLineId }, { $inc: { 'lines.$.purchaseRequestedQty': -rl.qty } }, { session });
            await this.requestsSvc.refreshLine(prl.originRequestId, prl.originLineId, session);
          }
        }
      }
      Object.assign(rec, { status: 'approved', decidedBy: oid(actor.sub), decidedAt: new Date() });
      po.markModified('returns');
      po.chargesBooked = r2(Math.max(0, (po.chargesBooked ?? 0) - chargeOut));
      po.creditTotal = creditOf(po.returns);
      po.status = poStatus(po.lines);
      const less = rec.chargesTotal ? ` after ${rec.chargesTotal} return charges` : '';
      const then = { replace: `to be replaced${rec.chargesTotal ? `; ${rec.chargesTotal} return charges payable` : ''}`, reorder: `credited ${rec.credit}${less} - to be ordered again`, not_needed: `credited ${rec.credit}${less} - no longer needed` }[rec.mode];
      po.history.push(historyEntry(actor, 'returned', `Approved return ${rec.number}: ${what} back to ${po.vendorSnapshot?.name ?? 'the vendor'} - ${then}`, rec.reason, { return: rec.number, mode: rec.mode, lines: rec.lines.map((l) => ({ item: l.itemName, qty: l.qty, unit: l.unit, value: l.value })), value: rec.value, chargesTotal: rec.chargesTotal, roundOff: rec.roundOff, credit: rec.credit }));
      await po.save({ session: session ?? undefined });
      for (const pr of prCache.values()) {
        pr.history.push(historyEntry(actor, 'returned', `${what} returned to the vendor on ${po.poNumber} - ${then}`, rec.reason, { po: po.poNumber, mode: rec.mode }));
        this.recompute(pr);
        await pr.save({ session: session ?? undefined });
      }
      const link = `/procurement/orders/${po._id}`;
      const tell = [...new Set([po.createdBy, rec.returnedBy].filter((x) => x && !eq(x, actor.sub)).map(String))];
      if (tell.length) await this.notifications.notify(eid, tell, { type: 'procurement.po_returned', title: `${po.poNumber}: return ${rec.number} approved`, body: `${what} - ${then}`, link });
      if (rec.mode === 'reorder') for (const pr of prCache.values()) await this.notifications.notifyPermission(eid, 'procurement.allocate', { type: 'procurement.po_line_reorder', title: `Order ${what} again`, body: `Returned on ${po.poNumber} - ${rec.reason}`, link: `/procurement/requests/${pr._id}` }, actor.sub);
      this.audit.record(actor, 'procurement.po_returned', 'purchase_order', po._id, { poNumber: po.poNumber, return: rec.number, mode: rec.mode, value: rec.value, credit: rec.credit });
    });
    return this.getPo(eid, id);
  }

  /**
   * Undo an approved return (e.g. raised by mistake): the goods come back into the store at the cost they left at, the
   * order line, its share of the charges, the purchase request (and its material request) and what is owed back are
   * restored. Refused when what happened since makes that impossible - the replacement already arrived, or the shortfall
   * was ordered again elsewhere.
   */
  async reverseReturn(eid: string, actor: AuthUser, id: string, returnId: string, reason: string) {
    if (!actor.permissions.has('procurement.approve_return') && !actor.permissions.has('procurement.approve')) throw new ForbiddenException('You are not allowed to undo returns to vendor');
    if (!reason?.trim()) throw new BadRequestException('Say why the return is being undone');
    await this.tx.run(async (session) => {
      const po = await this.pos.findOne({ _id: oid(id), enterpriseId: oid(eid) }).session(session ?? null);
      if (!po) throw new NotFoundException('Purchase order not found');
      const rec = po.returns.find((x) => String(x._id) === returnId);
      if (!rec) throw new NotFoundException('Return not found on this order');
      if ((rec.status ?? 'approved') !== 'approved') throw new BadRequestException(`Return ${rec.number} is ${rec.status} - only an approved return can be undone`);
      const credit = rec.mode !== 'replace';
      const prCache = new Map<string, any>();
      let chargeBack = 0;
      for (const rl of rec.lines) {
        const line = po.lines.find((l) => eq(l._id, rl.lineId));
        if (!line) throw new NotFoundException('Line not found on this order');
        if ((line.returnedQty ?? 0) < rl.qty - 1e-9) throw new BadRequestException(`${line.itemName}: less than ${rl.qty} ${line.unit} is recorded as returned`);
        line.returnedQty = r4((line.returnedQty ?? 0) - rl.qty);
        if (credit) line.closedQty = r4(Math.max(0, (line.closedQty ?? 0) - rl.qty));
        // a replacement that already arrived means the goods are both back and replaced: nothing to undo into
        if (poLineDue(line) < -1e-9) throw new BadRequestException(`${line.itemName}: the replacement has already been received, so this return cannot be undone`);
        line.chargeBooked = r2((line.chargeBooked ?? 0) + (rl.charge ?? 0));
        line.status = poLineStatus(line);
        chargeBack += rl.charge ?? 0;
        const landed = r4(line.unitPrice + (rl.charge ?? 0) / rl.qty);
        await this.engine.increase(eid, { itemId: line.itemId, locationId: po.deliverToLocationId, qty: rl.qty, type: 'purchase_return', refType: 'po_line', refId: line._id, userId: actor.sub, note: [po.poNumber, `return ${rec.number} undone`, reason.trim()].join(' · ') }, landed, session);

        const pr = prCache.get(String(line.prId)) ?? (await this.loadPr(eid, String(line.prId), session));
        prCache.set(String(line.prId), pr);
        const prl: PrLine | undefined = pr.lines.find((l: PrLine) => eq(l._id, line.prLineId));
        if (!prl) continue;
        prl.receivedQty = r4(prl.receivedQty + rl.qty);
        if (rec.mode === 'not_needed') {
          prl.closedQty = r4(Math.max(0, (prl.closedQty ?? 0) - rl.qty));
          if (prl.originRequestId && prl.originLineId) {
            await this.requestsSvc.requests.updateOne({ _id: prl.originRequestId, 'lines._id': prl.originLineId }, { $inc: { 'lines.$.purchaseRequestedQty': rl.qty } }, { session });
            await this.requestsSvc.refreshLine(prl.originRequestId, prl.originLineId, session);
          }
        }
        if (credit) {
          // the vendor's allocation grows back - unless the shortfall was meanwhile given to someone else
          const others = prl.quotes.filter((x) => !eq(x._id, line.quoteId) && !x.cancelled && x.allocation && x.allocation.status !== 'unapproved').reduce((a, x) => a + (x.allocation?.qty ?? 0), 0);
          const q = prl.quotes.find((x) => eq(x._id, line.quoteId));
          const mine = q?.allocation?.qty ?? 0;
          if (others + mine + rl.qty > prLineNeed(prl) + 1e-9) throw new BadRequestException(`${line.itemName}: the quantity was already ordered again on purchase request #${pr.number}, so this return cannot be undone`);
          if (q) q.allocation = { ...((q.allocation as any)?.toObject?.() ?? q.allocation ?? { status: 'locked', poId: po._id, approvedBy: oid(actor.sub), approvedAt: new Date() }), qty: r4(mine + rl.qty), status: 'locked', poId: po._id } as any;
        }
      }
      Object.assign(rec, { status: 'reversed', reversedBy: oid(actor.sub), reversedAt: new Date(), reversalReason: reason.trim() });
      po.markModified('returns');
      po.chargesBooked = r2(Math.min(po.chargesTotal ?? 0, (po.chargesBooked ?? 0) + chargeBack));
      po.creditTotal = creditOf(po.returns);
      po.status = poStatus(po.lines);
      const what = rec.lines.map((l) => `${l.qty} ${l.unit} ${l.itemName}`).join(', ');
      po.history.push(historyEntry(actor, 'return_reversed', `Undid return ${rec.number}: ${what} back in ${po.deliverToName ?? 'the store'}`, reason.trim(), { return: rec.number, mode: rec.mode, credit: rec.credit }));
      await po.save({ session: session ?? undefined });
      for (const pr of prCache.values()) {
        pr.history.push(historyEntry(actor, 'return_reversed', `Return ${rec.number} on ${po.poNumber} undone: ${what} counted as received again`, reason.trim(), { po: po.poNumber }));
        this.recompute(pr);
        await pr.save({ session: session ?? undefined });
      }
      this.audit.record(actor, 'procurement.po_return_reversed', 'purchase_order', po._id, { poNumber: po.poNumber, return: rec.number });
    });
    return this.getPo(eid, id);
  }

  /** The charges and round off of a return, once the vendor's acknowledgement or the transporter's bill is in: always with a reason. */
  async setReturnCharges(eid: string, actor: AuthUser, id: string, returnId: string, input: ChargeIn[], reason: string | undefined, roundOffIn?: number) {
    const po = await this.pos.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!po) throw new NotFoundException('Purchase order not found');
    if (!actor.permissions.has('procurement.approve')) await this.buyer(eid, actor, 'procurement.order', po.plantId, 'change returns on orders of this plant');
    const r = po.returns.find((x) => String(x._id) === returnId);
    if (!r) throw new NotFoundException('Return not found on this order');
    if (!['pending', 'approved'].includes(r.status ?? 'approved')) throw new BadRequestException(`Return ${r.number} is ${r.status}`);
    if (r.status !== 'pending' && !reason?.trim()) throw new BadRequestException('Give a reason for changing the charges of a return');
    const before = r.credit ?? 0;
    const charges = cleanCharges(input);
    const chargesTotal = r2(charges.reduce((a, c) => a + c.amount, 0));
    const roundOff = roundOffIn === undefined ? r.roundOff ?? 0 : r2(roundOffIn);
    const credit = returnCredit({ mode: r.mode, value: r.value, chargesTotal, roundOff });
    Object.assign(r, { charges, chargesTotal, roundOff, credit });
    po.markModified('returns');
    po.creditTotal = creditOf(po.returns);
    po.history.push(historyEntry(actor, 'return_charges_changed', `Return ${r.number}: return charges ${chargesTotal}, round off ${roundOff} - owed back ${before} → ${credit}`, reason?.trim() || undefined, { return: r.number, before, after: credit, chargesTotal, roundOff }));
    await po.save();
    this.audit.record(actor, 'procurement.po_return_charges', 'purchase_order', po._id, { poNumber: po.poNumber, return: r.number, before, after: credit });
    return this.getPo(eid, id);
  }

  async attach(eid: string, id: string, file: { key: string; name: string; size?: number; contentType?: string }) {
    const po = await this.pos.findOneAndUpdate({ _id: oid(id), enterpriseId: oid(eid) }, { $push: { attachments: file } }, { new: true });
    if (!po) throw new NotFoundException();
    return po;
  }
}

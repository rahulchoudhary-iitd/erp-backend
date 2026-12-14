import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../common/decorators';
import { eq, oid } from '../common/db/objectid';
import { CounterService } from '../common/counter.service';
import { historyEntry } from '../common/history';
import { TxService } from '../common/tx.service';
import { r2, r4 } from '../common/utils/num';
import { StockBalance } from '../inventory/inventory.schemas';
import { PlantsService } from '../inventory/plants.service';
import { StockEngine } from '../inventory/stock.engine';
import { NotificationsService } from '../notifications/notifications.service';
import { UsersService } from '../org/users.service';
import { MoveKind, mvNo, ProductionOrder, ProductStockMove, ProductVariant, SalesOrder } from './products.schemas';
import { ProductsService } from './products.service';
import { PERM, seesCost } from './perms';

export const MOVE_LABEL: Record<MoveKind, string> = { production_in: 'Production stock-in', adjust_in: 'Stock increase', adjust_out: 'Stock decrease', transfer: 'Transfer', dispatch: 'Dispatch' };
const OUTGOING: MoveKind[] = ['adjust_out', 'transfer', 'dispatch'];

export interface MoveIn {
  kind: MoveKind;
  storeId: string;
  toStoreId?: string;
  lines: Array<{ variantId: string; qty: number; price?: number | null; salesLineId?: Types.ObjectId | string | null }>;
  reason?: string;
  productionOrderId?: Types.ObjectId;
  salesOrderId?: Types.ObjectId;
  refLabel?: string;
  vehicle?: string;
  challanNo?: string;
}

/** Sales order status from what its lines have had dispatched. */
export function salesStatusFrom(lines: Array<{ qty: number; dispatchedQty: number }>, current: string) {
  if (['draft', 'cancelled', 'closed'].includes(current)) return current;
  const any = lines.some((l) => l.dispatchedQty > 1e-9);
  const all = lines.every((l) => l.dispatchedQty >= l.qty - 1e-9);
  return all ? 'dispatched' : any ? 'partly_dispatched' : 'confirmed';
}

/**
 * Product stock changes. Nothing changes the stock of a finished product except an approved move: production stock-in,
 * increases and decreases, transfers between stores and dispatches to customers. The person who raised a move can never
 * approve it - it always takes a second person with "Approve product stock changes".
 */
@Injectable()
export class ProductStockService {
  constructor(
    @InjectModel(ProductStockMove.name) private readonly moves: Model<ProductStockMove>,
    @InjectModel(ProductVariant.name) private readonly variants: Model<ProductVariant>,
    @InjectModel(ProductionOrder.name) private readonly orders: Model<ProductionOrder>,
    @InjectModel(SalesOrder.name) private readonly sales: Model<SalesOrder>,
    @InjectModel(StockBalance.name) private readonly balances: Model<StockBalance>,
    private readonly products: ProductsService,
    private readonly engine: StockEngine,
    private readonly plants: PlantsService,
    private readonly tx: TxService,
    private readonly counters: CounterService,
    private readonly notifications: NotificationsService,
    private readonly users: UsersService,
    private readonly audit: AuditService,
  ) {}

  /** Pieces of a variant already promised out of a store by moves still waiting for approval. */
  async pendingOut(eid: string, itemId: Types.ObjectId, storeId: Types.ObjectId, exceptMoveId?: Types.ObjectId) {
    const rows = await this.moves.aggregate([
      { $match: { enterpriseId: oid(eid), status: 'pending', kind: { $in: OUTGOING }, storeId, ...(exceptMoveId ? { _id: { $ne: exceptMoveId } } : {}) } },
      { $unwind: '$lines' },
      { $match: { 'lines.itemId': itemId } },
      { $group: { _id: null, q: { $sum: '$lines.qty' } } },
    ]);
    return r4(rows[0]?.q ?? 0);
  }

  /** Raises a move (used by production stock-in and sales dispatch as well). Checks stock for anything going out. */
  async raise(eid: string, actor: AuthUser, m: MoveIn) {
    if (!m.lines.length) throw new BadRequestException('Add at least one product');
    const store = await this.plants.storeOrFail(eid, m.storeId);
    const to = m.kind === 'transfer' ? await this.plants.storeOrFail(eid, m.toStoreId ?? '') : null;
    if (m.kind === 'transfer' && eq(store._id, to!._id)) throw new BadRequestException('Pick a different store to move the stock to');
    if (['adjust_in', 'adjust_out', 'transfer'].includes(m.kind) && !m.reason?.trim()) throw new BadRequestException('Say why the stock changes');
    const seen = new Set<string>();
    const lines: any[] = [];
    for (const l of m.lines) {
      if (!(l.qty > 0)) throw new BadRequestException('Quantities must be above zero');
      const key = `${l.variantId}|${l.salesLineId ?? ''}`;
      if (seen.has(key)) throw new BadRequestException('A product is listed twice - put it on one line');
      seen.add(key);
      const { v, p, label } = await this.products.variantOrFail(eid, l.variantId);
      if (OUTGOING.includes(m.kind)) {
        const free = r4((await this.engine.available(v.itemId, store._id)) - (await this.pendingOut(eid, v.itemId, store._id)));
        const already = lines.filter((x) => eq(x.itemId, v.itemId)).reduce((a, x) => a + x.qty, 0);
        if (l.qty + already > free + 1e-9) throw new BadRequestException(`Only ${Math.max(0, free - already)} ${p.unit} of ${label} free in ${store.name}${free > 0 ? '' : ' (the rest is already on other moves waiting for approval)'}`);
      }
      lines.push({ variantId: v._id, productId: p._id, itemId: v.itemId, name: label, unit: p.unit, qty: r4(l.qty), price: m.kind === 'adjust_in' ? l.price ?? null : null, salesLineId: l.salesLineId ? oid(String(l.salesLineId)) : null });
    }
    const number = await this.counters.next(oid(eid), 'PRODUCT_STOCK_MOVE');
    const what = lines.length === 1 ? `${lines[0].qty} ${lines[0].unit} of ${lines[0].name}` : `${lines.length} products`;
    const mv = await this.moves.create({
      enterpriseId: oid(eid), number, kind: m.kind, lines, storeId: store._id, toStoreId: to?._id ?? null, plantId: store.plantId ?? null, productionOrderId: m.productionOrderId ?? null, salesOrderId: m.salesOrderId ?? null,
      refLabel: m.refLabel, reason: m.reason?.trim() || undefined, vehicle: m.vehicle?.trim() || undefined, challanNo: m.challanNo?.trim() || undefined, requestedBy: oid(actor.sub), status: 'pending',
      history: [historyEntry(actor, 'created', `${MOVE_LABEL[m.kind]} of ${what} ${m.kind === 'transfer' ? `from ${store.name} to ${to!.name}` : m.kind === 'dispatch' ? `from ${store.name}` : `${m.kind === 'adjust_out' ? 'from' : 'into'} ${store.name}`} requested`, m.reason, { refLabel: m.refLabel })],
    });
    await this.notifications.notifyPermission(eid, PERM.stockApprove, { type: 'products.stock_move', title: `${MOVE_LABEL[m.kind]} ${mvNo(number)} needs approval`, body: `${what}${m.refLabel ? ` · ${m.refLabel}` : ''} · by ${actor.name}`, link: '/products/stock?tab=approvals' }, actor.sub);
    this.audit.record(actor, 'products.stock_move_requested', 'product_stock_move', mv._id, { number, kind: m.kind });
    return mv;
  }

  private async load(eid: string, id: string, session?: ClientSession) {
    const m = await this.moves.findOne({ _id: oid(id), enterpriseId: oid(eid) }).session(session ?? null);
    if (!m) throw new NotFoundException('Stock change not found');
    return m;
  }

  async approve(eid: string, actor: AuthUser, id: string) {
    const done = await this.tx.run(async (session) => {
      const m = await this.load(eid, id, session);
      if (m.status !== 'pending') throw new BadRequestException('This stock change has already been decided');
      if (eq(m.requestedBy, actor.sub)) throw new ForbiddenException('You raised this stock change, so someone else has to approve it');
      const ref = { refType: 'product_move', refId: m._id, userId: actor.sub, note: `${MOVE_LABEL[m.kind]} ${mvNo(m.number)}${m.refLabel ? ` · ${m.refLabel}` : ''}` };
      let value = 0;
      if (m.kind === 'production_in') {
        const o = await this.orders.findOne({ _id: m.productionOrderId, enterpriseId: oid(eid) }).session(session ?? null);
        if (!o) throw new NotFoundException('Production order not found');
        if (o.status === 'completed' || o.status === 'cancelled') throw new BadRequestException(`${o.label} is ${o.status}`);
        // into stock at the estimate; the order's real cost replaces it when the order is completed
        const est = (await this.products.estimates(eid, [await this.variants.findById(o.variantId).lean() as any])).get(String(o.variantId))!;
        for (const l of m.lines) {
          await this.engine.increase(eid, { ...ref, itemId: l.itemId, locationId: m.storeId, qty: l.qty, type: 'production_receipt', productionOrderId: o._id }, est.total, session);
          l.unitCost = est.total;
          value += l.qty * est.total;
          o.producedQty = r4(o.producedQty + l.qty);
          o.provisionalValue = r2(o.provisionalValue + l.qty * est.total);
        }
        if (o.status === 'planned') o.status = 'in_progress';
        o.history.push(historyEntry(actor, 'stock_in', `${m.lines.reduce((a, l) => a + l.qty, 0)} ${o.unit} went into stock (${mvNo(m.number)})`, undefined, { produced: o.producedQty, of: o.qty }));
        await o.save({ session: session ?? undefined });
      } else if (m.kind === 'adjust_in') {
        for (const l of m.lines) {
          const bal = await this.balances.findOne({ itemId: l.itemId, locationId: m.storeId }).session(session ?? null).lean();
          const cost = l.price ?? (bal && bal.qty > 0 ? bal.avgCost : null) ?? (await this.products.estimates(eid, [await this.variants.findById(l.variantId).lean() as any])).get(String(l.variantId))!.total;
          await this.engine.increase(eid, { ...ref, itemId: l.itemId, locationId: m.storeId, qty: l.qty, type: 'adjustment' }, cost, session);
          l.unitCost = r4(cost);
          value += l.qty * cost;
        }
      } else if (m.kind === 'adjust_out') {
        for (const l of m.lines) {
          const { unitCost } = await this.engine.decrease(eid, { ...ref, itemId: l.itemId, locationId: m.storeId, qty: l.qty, type: 'adjustment' }, session);
          l.unitCost = unitCost;
          value -= l.qty * unitCost;
        }
      } else if (m.kind === 'transfer') {
        for (const l of m.lines) {
          const { unitCost } = await this.engine.decrease(eid, { ...ref, itemId: l.itemId, locationId: m.storeId, qty: l.qty, type: 'transfer_out' }, session);
          await this.engine.increase(eid, { ...ref, itemId: l.itemId, locationId: m.toStoreId!, qty: l.qty, type: 'transfer_in' }, unitCost, session);
          l.unitCost = unitCost;
        }
      } else if (m.kind === 'dispatch') {
        const so = await this.sales.findOne({ _id: m.salesOrderId, enterpriseId: oid(eid) }).session(session ?? null);
        if (!so) throw new NotFoundException('Sales order not found');
        if (!['confirmed', 'partly_dispatched'].includes(so.status)) throw new BadRequestException(`Sales order is ${so.status.replace('_', ' ')} - nothing more can be dispatched on it`);
        for (const l of m.lines) {
          const sl = so.lines.find((x) => eq(x._id, l.salesLineId));
          if (!sl) throw new BadRequestException(`${l.name} is no longer on the sales order`);
          if (sl.dispatchedQty + l.qty > sl.qty + 1e-9) throw new BadRequestException(`Only ${r4(sl.qty - sl.dispatchedQty)} of ${l.name} is still to be dispatched`);
          const { unitCost } = await this.engine.decrease(eid, { ...ref, itemId: l.itemId, locationId: m.storeId, qty: l.qty, type: 'sale_dispatch' }, session);
          l.unitCost = unitCost;
          value -= l.qty * unitCost;
          sl.dispatchedQty = r4(sl.dispatchedQty + l.qty);
          sl.dispatchedCost = r2(sl.dispatchedCost + l.qty * unitCost);
        }
        so.status = salesStatusFrom(so.lines, so.status) as any;
        so.history.push(historyEntry(actor, 'dispatched', `Dispatched ${m.lines.map((l) => `${l.qty} × ${l.name}`).join(', ')} (${mvNo(m.number)})${m.challanNo ? ` - challan ${m.challanNo}` : ''}`, undefined, { vehicle: m.vehicle }));
        await so.save({ session: session ?? undefined });
      }
      m.status = 'approved';
      m.decidedBy = oid(actor.sub);
      m.decidedAt = new Date();
      m.valueImpact = r2(value);
      m.history.push(historyEntry(actor, 'approved', 'Approved - stock updated', undefined, { value: m.valueImpact }));
      await m.save({ session: session ?? undefined });
      return m;
    });
    await this.notifications.notify(eid, [done.requestedBy], { type: 'products.stock_move_approved', title: `${MOVE_LABEL[done.kind]} ${mvNo(done.number)} approved`, body: done.refLabel, link: '/products/stock?tab=approvals' });
    this.audit.record(actor, 'products.stock_move_approved', 'product_stock_move', done._id, { number: done.number, kind: done.kind, value: done.valueImpact });
    return done;
  }

  async reject(eid: string, actor: AuthUser, id: string, reason?: string) {
    const m = await this.load(eid, id);
    if (m.status !== 'pending') throw new BadRequestException('This stock change has already been decided');
    if (eq(m.requestedBy, actor.sub)) throw new ForbiddenException('You raised this stock change - cancel it instead');
    Object.assign(m, { status: 'rejected', decidedBy: oid(actor.sub), decidedAt: new Date(), rejectionReason: reason });
    m.history.push(historyEntry(actor, 'rejected', 'Rejected', reason));
    await m.save();
    await this.notifications.notify(eid, [m.requestedBy], { type: 'products.stock_move_rejected', title: `${MOVE_LABEL[m.kind]} ${mvNo(m.number)} rejected`, body: reason, link: '/products/stock?tab=approvals' });
    this.audit.record(actor, 'products.stock_move_rejected', 'product_stock_move', m._id, { number: m.number });
    return m;
  }

  async cancel(eid: string, actor: AuthUser, id: string) {
    const m = await this.load(eid, id);
    if (!eq(m.requestedBy, actor.sub)) throw new ForbiddenException('Only the person who raised it can cancel it');
    if (m.status !== 'pending') throw new BadRequestException('Only a stock change waiting for approval can be cancelled');
    Object.assign(m, { status: 'cancelled', cancelledBy: oid(actor.sub), cancelledAt: new Date() });
    m.history.push(historyEntry(actor, 'cancelled', 'Cancelled by the requester'));
    await m.save();
    return m;
  }

  async list(eid: string, actor: AuthUser, q: { status?: string; kind?: string; productionOrderId?: string; salesOrderId?: string; storeId?: string; mine?: string; page?: number; limit?: number }) {
    const filter: any = { enterpriseId: oid(eid) };
    // approvers and those who see all product stock see every move; everyone else their own
    const all = [PERM.stockApprove, PERM.view, PERM.prodViewAll, PERM.salesView].some((p) => actor.permissions.has(p));
    if (!all || q.mine === 'true') filter.requestedBy = oid(actor.sub);
    if (q.status) filter.status = q.status;
    if (q.kind) filter.kind = q.kind;
    if (q.productionOrderId) filter.productionOrderId = oid(q.productionOrderId);
    if (q.salesOrderId) filter.salesOrderId = oid(q.salesOrderId);
    if (q.storeId) filter.$or = [{ storeId: oid(q.storeId) }, { toStoreId: oid(q.storeId) }];
    const page = q.page ?? 1;
    const limit = Math.min(q.limit ?? 30, 100);
    const [rows, total] = await Promise.all([this.moves.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(), this.moves.countDocuments(filter)]);
    return { items: await this.decorate(eid, actor, rows), total, page, limit };
  }

  async decorate(eid: string, actor: AuthUser, rows: any[]) {
    const people = await this.users.refs(rows.flatMap((m) => [m.requestedBy, m.decidedBy, m.cancelledBy]));
    const nm = (x: any) => (x ? people.get(String(x))?.name ?? null : null);
    const { storeName } = await this.plants.names(eid);
    const cost = seesCost(actor);
    const approver = actor.permissions.has(PERM.stockApprove);
    return rows.map((m) => ({
      ...m, id: String(m._id), _id: undefined, number: m.number, code: mvNo(m.number), kindLabel: MOVE_LABEL[m.kind as MoveKind],
      storeName: storeName.get(String(m.storeId)) ?? null, toStoreName: m.toStoreId ? storeName.get(String(m.toStoreId)) ?? null : null,
      lines: m.lines.map((l: any) => ({ ...l, id: String(l._id), _id: undefined, ...(cost ? {} : { unitCost: undefined, price: undefined }) })),
      valueImpact: cost ? m.valueImpact : undefined,
      requestedByName: nm(m.requestedBy), decidedByName: nm(m.decidedBy), cancelledByName: nm(m.cancelledBy),
      can: { approve: m.status === 'pending' && approver && !eq(m.requestedBy, actor.sub), cancel: m.status === 'pending' && eq(m.requestedBy, actor.sub) },
    }));
  }

  /** Product stock by variant and store, with what is waiting to go out. */
  async overview(eid: string, actor: AuthUser, q: { q?: string; storeId?: string; lowOnly?: string }) {
    const vs = await this.products.variantOptions(eid, { q: q.q });
    const cost = seesCost(actor);
    const stock = await this.products.stockOf(eid, vs.map((v) => oid(v.itemId)));
    const pending = await this.moves.aggregate([
      { $match: { enterpriseId: oid(eid), status: 'pending' } },
      { $unwind: '$lines' },
      { $group: { _id: { item: '$lines.itemId', out: { $in: ['$kind', OUTGOING] } }, q: { $sum: '$lines.qty' } } },
    ]);
    const pend = (itemId: string, out: boolean) => r4(pending.find((p) => String(p._id.item) === itemId && p._id.out === out)?.q ?? 0);
    const { storeName } = await this.plants.names(eid);
    let rows = vs.map((v) => {
      const s = stock.get(v.itemId);
      const stores = (s?.stores ?? []).filter((x) => !q.storeId || x.storeId === q.storeId);
      const qty = r4(stores.reduce((a, x) => a + x.qty, 0));
      return {
        variantId: v.id, productId: v.productId, label: v.label, sku: v.sku, unit: v.unit, image: v.image, qty, incoming: pend(v.itemId, false), outgoing: pend(v.itemId, true),
        minStock: v.minStock,
        stores: stores.map((x) => ({ storeId: x.storeId, storeName: storeName.get(x.storeId) ?? null, qty: x.qty, ...(cost ? { value: x.value } : {}) })),
        ...(cost ? { value: r2(stores.reduce((a, x) => a + x.value, 0)) } : {}),
      };
    });
    // low: at or under the variant's level (or the product's, when the variant has none)
    if (q.lowOnly === 'true') rows = rows.filter((r) => r.minStock !== null && r.qty <= (r.minStock ?? 0));
    return { items: rows, totals: cost ? { value: r2(rows.reduce((a, r: any) => a + (r.value ?? 0), 0)) } : undefined };
  }
}

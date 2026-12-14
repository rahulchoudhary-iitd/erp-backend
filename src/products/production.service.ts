import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../common/decorators';
import { eq, oid } from '../common/db/objectid';
import { CounterService } from '../common/counter.service';
import { historyEntry } from '../common/history';
import { TxService } from '../common/tx.service';
import { r2, r4 } from '../common/utils/num';
import { escapeRegex } from '../common/utils/pagination';
import { MaterialRequest, StockAdjustment, StockReturn } from '../inventory/inventory.schemas';
import { PlantsService } from '../inventory/plants.service';
import { StockEngine } from '../inventory/stock.engine';
import { NotificationsService } from '../notifications/notifications.service';
import { UsersService } from '../org/users.service';
import { LabourLog } from '../timetracking/time.schemas';
import { prdNo, ProductionOrder, ProductStockMove } from './products.schemas';
import { ProductsService } from './products.service';
import { ProductStockService } from './product-stock.service';
import { PERM, seesCost } from './perms';

/**
 * Production for stock: an order to make N pieces of a product variant, run by a floor in-charge. Created by anyone with
 * "Start production" - no separate approval. Material requests, returns, wastage and labour are booked to it with the
 * same rules as factory deliverables. Finished pieces go into stock only when a second person approves the stock-in;
 * their value is fixed from the order's real cost when the order is completed.
 */
@Injectable()
export class ProductionService {
  constructor(
    @InjectModel(ProductionOrder.name) private readonly orders: Model<ProductionOrder>,
    @InjectModel(ProductStockMove.name) private readonly moves: Model<ProductStockMove>,
    @InjectModel(MaterialRequest.name) private readonly requests: Model<MaterialRequest>,
    @InjectModel(StockReturn.name) private readonly returns: Model<StockReturn>,
    @InjectModel(StockAdjustment.name) private readonly adjustments: Model<StockAdjustment>,
    @InjectModel(LabourLog.name) private readonly labour: Model<LabourLog>,
    private readonly products: ProductsService,
    private readonly stock: ProductStockService,
    private readonly plants: PlantsService,
    private readonly engine: StockEngine,
    private readonly tx: TxService,
    private readonly counters: CounterService,
    private readonly notifications: NotificationsService,
    private readonly users: UsersService,
    private readonly audit: AuditService,
  ) {}

  private manages = (u: AuthUser) => u.permissions.has(PERM.prodCreate);
  private seesAll = (u: AuthUser) => [PERM.prodViewAll, PERM.prodCreate, PERM.manage].some((p) => u.permissions.has(p));

  private async load(eid: string, id: string) {
    const o = await this.orders.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!o) throw new NotFoundException('Production order not found');
    return o;
  }

  private assertOpen(o: { status: string; label: string }) {
    if (o.status === 'completed' || o.status === 'cancelled') throw new BadRequestException(`${o.label} is ${o.status}`);
  }

  async create(eid: string, actor: AuthUser, dto: { variantId: string; qty: number; plantId?: string; storeId?: string; inchargeId?: string; dueDate?: string; notes?: string }) {
    const { v, p, label } = await this.products.variantOrFail(eid, dto.variantId);
    if (!p.active || !v.active) throw new BadRequestException(`${label} is switched off`);
    if (!(dto.qty > 0)) throw new BadRequestException('Make at least one piece');
    const plantId = dto.plantId ? (await this.plants.plantOrFail(eid, dto.plantId))._id : await this.plants.onlyPlant(eid);
    if (!plantId) throw new BadRequestException('Choose the plant that makes it');
    const store = dto.storeId ? await this.plants.storeOrFail(eid, dto.storeId) : await this.plants.defaultStoreFor(eid, plantId);
    if (dto.inchargeId) await this.plants.assertEligible(eid, dto.inchargeId, 'production_incharge', plantId);
    const number = await this.counters.next(oid(eid), 'PRODUCTION_ORDER');
    const fullLabel = `${prdNo(number)} · ${r4(dto.qty)} × ${label}`;
    const o = await this.orders.create({
      enterpriseId: oid(eid), number, productId: p._id, variantId: v._id, itemId: v.itemId, productName: p.name, variantName: v.isDefault ? '' : v.name, unit: p.unit, label: fullLabel,
      qty: r4(dto.qty), plantId: oid(plantId), storeId: store._id, inchargeId: dto.inchargeId ? oid(dto.inchargeId) : null, bomId: v.bomId ?? p.bomId ?? null, dueDate: dto.dueDate, notes: dto.notes,
      status: 'planned', createdBy: oid(actor.sub),
      history: [historyEntry(actor, 'created', `Started production of ${r4(dto.qty)} ${p.unit} of ${label} into ${store.name}`, dto.notes, { due: dto.dueDate })],
    });
    if (o.inchargeId && !eq(o.inchargeId, actor.sub)) await this.tellIncharge(eid, o, actor);
    this.audit.record(actor, 'production.created', 'production_order', o._id, { number, qty: o.qty, variant: label });
    return o;
  }

  private tellIncharge(eid: string, o: ProductionOrder & { _id: Types.ObjectId }, actor: AuthUser) {
    return this.notifications.notify(eid, [o.inchargeId], { type: 'products.production_assigned', title: `You are in charge of ${o.label}`, body: `${o.dueDate ? `Due ${o.dueDate} · ` : ''}by ${actor.name}`, link: `/production/${o._id}`, email: true });
  }

  async update(eid: string, actor: AuthUser, id: string, dto: { qty?: number; inchargeId?: string | null; storeId?: string; dueDate?: string | null; notes?: string }) {
    const o = await this.load(eid, id);
    this.assertOpen(o);
    const changes: string[] = [];
    if (dto.qty !== undefined && dto.qty !== o.qty) {
      const waiting = await this.pendingIn(eid, o._id);
      if (dto.qty < o.producedQty + waiting - 1e-9) throw new BadRequestException(`${r4(o.producedQty + waiting)} pieces are already made or waiting to go into stock`);
      changes.push(`quantity ${o.qty} → ${dto.qty}`);
      o.qty = r4(dto.qty);
      o.label = `${prdNo(o.number)} · ${o.qty} × ${o.productName}${o.variantName ? ` (${o.variantName})` : ''}`;
    }
    if (dto.storeId !== undefined && !eq(dto.storeId, o.storeId)) {
      if (o.producedQty > 0 || (await this.pendingIn(eid, o._id)) > 0) throw new BadRequestException('Pieces have already gone (or are going) into the first store - the store cannot change now');
      const st = await this.plants.storeOrFail(eid, dto.storeId);
      o.storeId = st._id;
      changes.push(`store → ${st.name}`);
    }
    let reassigned = false;
    if (dto.inchargeId !== undefined && !eq(dto.inchargeId, o.inchargeId)) {
      if (dto.inchargeId) await this.plants.assertEligible(eid, dto.inchargeId, 'production_incharge', o.plantId);
      o.inchargeId = dto.inchargeId ? oid(dto.inchargeId) : null;
      reassigned = !!o.inchargeId;
      changes.push(dto.inchargeId ? 'new floor in-charge' : 'floor in-charge removed');
    }
    if (dto.dueDate !== undefined && dto.dueDate !== o.dueDate) {
      o.dueDate = dto.dueDate ?? undefined;
      changes.push(`due ${dto.dueDate ?? 'date cleared'}`);
    }
    if (dto.notes !== undefined) o.notes = dto.notes;
    if (changes.length) o.history.push(historyEntry(actor, 'edited', `Changed ${changes.join(', ')}`));
    await o.save();
    // existing material requests keep showing the order under its current label
    await this.requests.updateMany({ productionOrderId: o._id }, { $set: { productionLabel: o.label } });
    if (reassigned && !eq(o.inchargeId, actor.sub)) await this.tellIncharge(eid, o, actor);
    return o;
  }

  /** Pieces reported finished but still waiting for the stock-in approval. */
  private async pendingIn(eid: string, orderId: Types.ObjectId) {
    const rows = await this.moves.aggregate([{ $match: { enterpriseId: oid(eid), productionOrderId: orderId, kind: 'production_in', status: 'pending' } }, { $unwind: '$lines' }, { $group: { _id: null, q: { $sum: '$lines.qty' } } }]);
    return r4(rows[0]?.q ?? 0);
  }

  /** The in-charge (or whoever runs production) reports finished pieces: a stock-in for a second person to approve. */
  async stockIn(eid: string, actor: AuthUser, id: string, dto: { qty: number; note?: string }) {
    const o = await this.load(eid, id);
    this.assertOpen(o);
    if (!eq(o.inchargeId, actor.sub) && !this.manages(actor)) throw new ForbiddenException('Only the floor in-charge of this order can report finished pieces');
    const left = r4(o.qty - o.producedQty - (await this.pendingIn(eid, o._id)));
    if (dto.qty > left + 1e-9) throw new BadRequestException(left > 0 ? `Only ${left} more ${o.unit} can be reported on this order` : 'Every piece of this order is already reported');
    const mv = await this.stock.raise(eid, actor, { kind: 'production_in', storeId: String(o.storeId), lines: [{ variantId: String(o.variantId), qty: dto.qty }], reason: dto.note, productionOrderId: o._id, refLabel: o.label });
    o.history.push(historyEntry(actor, 'reported', `Reported ${dto.qty} ${o.unit} finished - waiting for approval to go into stock`, dto.note));
    await o.save();
    return mv;
  }

  /**
   * Closes the order and fixes the value of what it made: real cost ÷ pieces made. The difference from the estimate the
   * pieces went into stock at is added to (or taken from) the order's store, in proportion to the pieces still there;
   * the part belonging to pieces already gone is kept on the order as its cost difference.
   */
  async complete(eid: string, actor: AuthUser, id: string, note?: string) {
    const out = await this.tx.run(async (session) => {
      const o = await this.orders.findOne({ _id: oid(id), enterpriseId: oid(eid) }).session(session ?? null);
      if (!o) throw new NotFoundException('Production order not found');
      this.assertOpen(o);
      if (!(o.producedQty > 0)) throw new BadRequestException('Nothing has gone into stock yet - cancel the order instead if it is not going ahead');
      const E = oid(eid);
      if (await this.moves.exists({ enterpriseId: E, productionOrderId: o._id, status: 'pending' }).session(session ?? null)) throw new BadRequestException('A stock-in for this order is still waiting for approval - approve or reject it first');
      if (await this.returns.exists({ enterpriseId: E, productionOrderId: o._id, status: { $in: ['pending', 'approved', 'dispatched'] } }).session(session ?? null)) throw new BadRequestException('Material is still on its way back to the store - receive or cancel the return first');
      if (await this.adjustments.exists({ enterpriseId: E, productionOrderId: o._id, status: 'pending' }).session(session ?? null)) throw new BadRequestException('Wastage on this order is waiting for a decision - decide it first');
      const total = r2(o.totalCost);
      const diff = r2(total - o.provisionalValue);
      const inStore = await this.engine.available(o.itemId, o.storeId);
      const share = Math.min(1, inStore / o.producedQty);
      const { applied } = await this.engine.revalue(eid, { itemId: o.itemId, locationId: o.storeId, type: 'revaluation', refType: 'production_order', refId: o._id, productionOrderId: o._id, userId: actor.sub, note: `${prdNo(o.number)} completed: real cost replaces the estimate` }, r2(diff * share), session);
      o.finalUnitCost = r4(total / o.producedQty);
      o.revaluedAmount = r2(applied);
      o.costDifference = r2(diff - applied);
      o.status = 'completed';
      o.completedAt = new Date();
      o.completedBy = oid(actor.sub);
      const short = o.producedQty < o.qty - 1e-9 ? ` (short-closed: ${o.producedQty} of ${o.qty} made)` : '';
      o.history.push(historyEntry(actor, 'completed', `Completed${short} - real cost ${total} for ${o.producedQty} ${o.unit}, ${o.finalUnitCost} each`, note, { estimate: o.provisionalValue, revalued: o.revaluedAmount, difference: o.costDifference }));
      await o.save({ session: session ?? undefined });
      return o;
    });
    if (out.inchargeId && !eq(out.inchargeId, actor.sub)) await this.notifications.notify(eid, [out.inchargeId], { type: 'products.production_completed', title: `${out.label} completed`, body: `${out.producedQty} ${out.unit} made`, link: `/production/${out._id}` });
    this.audit.record(actor, 'production.completed', 'production_order', out._id, { number: out.number, cost: out.totalCost, made: out.producedQty });
    return out;
  }

  async cancel(eid: string, actor: AuthUser, id: string, reason?: string) {
    const o = await this.load(eid, id);
    this.assertOpen(o);
    if (o.producedQty > 0) throw new BadRequestException('Pieces have gone into stock - complete the order instead (it can be short-closed)');
    if (Math.abs(o.totalCost) > 0.005) throw new BadRequestException('Material or labour is already booked to this order - return the material and remove the labour, or complete it instead');
    if (await this.moves.exists({ enterpriseId: oid(eid), productionOrderId: o._id, status: 'pending' })) throw new BadRequestException('A stock-in is waiting for approval - reject it first');
    // material requests still waiting for approval have nothing to be for any more
    await this.requests.updateMany({ enterpriseId: oid(eid), productionOrderId: o._id, status: 'pending' }, { $set: { status: 'cancelled', cancelledBy: oid(actor.sub), cancelledAt: new Date(), 'lines.$[].status': 'cancelled' }, $push: { history: historyEntry(actor, 'cancelled', `Cancelled with ${o.label}`) } });
    o.status = 'cancelled';
    o.history.push(historyEntry(actor, 'cancelled', 'Cancelled', reason));
    await o.save();
    this.audit.record(actor, 'production.cancelled', 'production_order', o._id, { number: o.number });
    return o;
  }

  // ---------------------------------------------------------------- reading

  async list(eid: string, actor: AuthUser, q: { status?: string; q?: string; mine?: string; productId?: string; variantId?: string; plantId?: string; page?: number; limit?: number }) {
    const filter: any = { enterpriseId: oid(eid) };
    if (!this.seesAll(actor) || q.mine === 'true') filter.$or = [{ inchargeId: oid(actor.sub) }, { createdBy: oid(actor.sub) }];
    if (q.status === 'open') filter.status = { $in: ['planned', 'in_progress'] };
    else if (q.status) filter.status = q.status;
    if (q.productId) filter.productId = oid(q.productId);
    if (q.variantId) filter.variantId = oid(q.variantId);
    if (q.plantId) filter.plantId = oid(q.plantId);
    if (q.q?.trim()) {
      const t = q.q.trim();
      const num = /^(?:prd-?)?0*(\d+)$/i.exec(t);
      (filter.$and ??= []).push({ $or: [...(num ? [{ number: +num[1] }] : []), { label: new RegExp(escapeRegex(t), 'i') }] });
    }
    const page = q.page ?? 1;
    const limit = Math.min(q.limit ?? 30, 100);
    const [rows, total, counts] = await Promise.all([
      this.orders.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      this.orders.countDocuments(filter),
      this.orders.aggregate([{ $match: { ...filter, status: { $exists: true } } }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
    ]);
    const pend = rows.length ? await this.moves.aggregate([{ $match: { enterpriseId: oid(eid), productionOrderId: { $in: rows.map((r) => r._id) }, kind: 'production_in', status: 'pending' } }, { $unwind: '$lines' }, { $group: { _id: '$productionOrderId', q: { $sum: '$lines.qty' } } }]) : [];
    return { items: await this.decorate(eid, actor, rows, new Map(pend.map((p) => [String(p._id), r4(p.q)]))), total, page, limit, counts: Object.fromEntries(counts.map((c) => [c._id, c.n])) };
  }

  private async decorate(eid: string, actor: AuthUser, rows: any[], pending: Map<string, number>) {
    const people = await this.users.refs(rows.flatMap((o) => [o.inchargeId, o.createdBy, o.completedBy]));
    const nm = (x: any) => (x ? people.get(String(x))?.name ?? null : null);
    const { storeName, plantName } = await this.plants.names(eid);
    const cost = seesCost(actor);
    return rows.map((o) => ({
      id: String(o._id), number: o.number, code: prdNo(o.number), label: o.label, productId: String(o.productId), variantId: String(o.variantId), productName: o.productName, variantName: o.variantName, unit: o.unit,
      qty: o.qty, producedQty: o.producedQty, pendingQty: pending.get(String(o._id)) ?? 0, status: o.status, dueDate: o.dueDate ?? null, notes: o.notes ?? null,
      overdue: !!o.dueDate && ['planned', 'in_progress'].includes(o.status) && o.dueDate < new Date().toISOString().slice(0, 10),
      plantId: String(o.plantId), plantName: plantName.get(String(o.plantId)) ?? null, storeId: String(o.storeId), storeName: storeName.get(String(o.storeId)) ?? null,
      inchargeId: o.inchargeId ? String(o.inchargeId) : null, inchargeName: nm(o.inchargeId), createdByName: nm(o.createdBy), createdAt: o.createdAt, completedAt: o.completedAt ?? null, completedByName: nm(o.completedBy),
      ...(cost ? { materialCost: r2(o.materialCost), laborCost: r2(o.laborCost), totalCost: r2(o.totalCost), provisionalValue: o.provisionalValue, finalUnitCost: o.finalUnitCost ?? null, revaluedAmount: o.revaluedAmount, costDifference: o.costDifference, costPerPiece: o.producedQty > 0 ? r2(o.totalCost / o.producedQty) : null } : {}),
    }));
  }

  async detail(eid: string, actor: AuthUser, id: string) {
    const o = await this.orders.findOne({ _id: oid(id), enterpriseId: oid(eid) }).lean();
    if (!o) throw new NotFoundException('Production order not found');
    const mine = eq(o.inchargeId, actor.sub) || eq(o.createdBy, actor.sub);
    if (!this.seesAll(actor) && !mine) throw new ForbiddenException('This production order is not yours');
    const E = oid(eid);
    const pendingQty = await this.pendingIn(eid, o._id);
    const [row] = await this.decorate(eid, actor, [o], new Map([[String(o._id), pendingQty]]));
    const [reqs, rets, logs, moves, wastage] = await Promise.all([
      this.requests.find({ enterpriseId: E, productionOrderId: o._id }).sort({ createdAt: -1 }).lean(),
      this.returns.find({ enterpriseId: E, productionOrderId: o._id }).sort({ createdAt: -1 }).lean(),
      this.labour.find({ enterpriseId: E, productionOrderId: o._id }).sort({ startTime: -1 }).limit(200).lean(),
      this.moves.find({ enterpriseId: E, productionOrderId: o._id }).sort({ createdAt: -1 }).lean(),
      this.adjustments.find({ enterpriseId: E, productionOrderId: o._id }).sort({ createdAt: -1 }).lean(),
    ]);
    const cost = seesCost(actor);
    const variant = await this.products.variantOrFail(eid, String(o.variantId));
    const est = cost ? (await this.products.estimates(eid, [variant.v as any])).get(String(o.variantId)) : undefined;
    const open = o.status === 'planned' || o.status === 'in_progress';
    const isIncharge = eq(o.inchargeId, actor.sub);
    return {
      ...row, bomId: o.bomId ? String(o.bomId) : null, history: o.history,
      image: variant.v.images[0] ?? variant.p.images[0] ?? null,
      ...(cost ? { estimate: est, labourHours: r2((o.trackedMinutes ?? 0) / 60) } : {}),
      materialRequests: reqs.map((r: any) => ({ id: String(r._id), number: r.number, status: r.status, createdAt: r.createdAt, lines: r.lines.map((l: any) => ({ itemName: l.itemName, unit: l.unit, requestedQty: l.requestedQty, approvedQty: l.approvedQty, providedQty: l.providedQty, receivedQty: l.receivedQty, status: l.status })) })),
      returns: rets.map((r: any) => ({ id: String(r._id), number: r.number, status: r.status, createdAt: r.createdAt, lines: r.lines.map((l: any) => ({ itemName: l.itemName, unit: l.unit, qty: l.qty })) })),
      wastage: wastage.map((a: any) => ({ id: String(a._id), number: a.number, status: a.status, itemName: a.itemName, qty: a.qty, reason: a.reason, ...(cost ? { value: Math.abs(a.valueImpact ?? 0) } : {}) })),
      labour: logs.map((l: any) => ({ id: String(l._id), workerName: l.workerName, date: l.date, hours: l.hours, unitsCompleted: l.unitsCompleted, note: l.note, ...(cost ? { cost: l.cost } : {}) })),
      stockMoves: await this.stock.decorate(eid, actor, moves),
      can: {
        edit: open && this.manages(actor),
        reportFinished: open && (isIncharge || this.manages(actor)),
        requestMaterial: open && isIncharge && actor.permissions.has('inventory.request'),
        complete: open && this.manages(actor),
        cancel: open && this.manages(actor),
      },
    };
  }

  /** People who can be the floor in-charge at a plant. */
  eligibleIncharges(eid: string, plantId?: string) {
    return this.plants.eligible(eid, 'production_incharge', plantId);
  }
}

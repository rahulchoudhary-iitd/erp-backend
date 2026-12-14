import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { AuthUser } from '../common/decorators';
import { eq, oid } from '../common/db/objectid';
import { CounterService } from '../common/counter.service';
import { TxService } from '../common/tx.service';
import { r2, r4 } from '../common/utils/num';
import { historyEntry } from '../common/history';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { UsersService } from '../org/users.service';
import { ProjectsService } from '../projects/projects.service';
import { CatalogService, itemKey } from './catalog.service';
import { PlantsService, stockChangeDenied } from './plants.service';
import { InventoryItem, LedgerEntry, MaterialRequest, Movement, StockAdjustment, StockBalance, StockLocation, StockReturn } from './inventory.schemas';
import { StockEngine, WorkRef, workMatch } from './stock.engine';
import { ProductionOrder } from '../products/products.schemas';
import { openProductionOrder } from '../products/production-target';
import { ToolsService } from './tools.service';

@Injectable()
export class ReturnsService {
  constructor(
    @InjectModel(StockReturn.name) private readonly returns: Model<StockReturn>,
    @InjectModel(InventoryItem.name) private readonly items: Model<InventoryItem>,
    @InjectModel(StockLocation.name) private readonly locations: Model<StockLocation>,
    @InjectModel(LedgerEntry.name) private readonly ledger: Model<LedgerEntry>,
    @InjectModel(Movement.name) private readonly movements: Model<Movement>,
    @InjectModel(MaterialRequest.name) private readonly requests: Model<MaterialRequest>,
    @InjectModel(ProductionOrder.name) private readonly productionOrders: Model<ProductionOrder>,
    private readonly engine: StockEngine,
    private readonly catalog: CatalogService,
    private readonly projectsSvc: ProjectsService,
    private readonly counters: CounterService,
    private readonly tx: TxService,
    private readonly notifications: NotificationsService,
    private readonly users: UsersService,
    private readonly audit: AuditService,
    private readonly plants: PlantsService,
    private readonly tools: ToolsService,
  ) {}

  /** Your own; with a blanket permission, your plants'; as a plant head, your plants'; as a store manager, those coming to your stores. */
  private async visibility(eid: string, actor: AuthUser) {
    const or: any[] = [{ requestedBy: oid(actor.sub) }];
    if (['inventory.approve_return', 'inventory.issue', 'inventory.receive_return'].some((p) => actor.permissions.has(p))) {
      const mine = await this.plants.visiblePlantIds(eid, actor);
      if (!mine) return {};
      or.push({ plantId: { $in: mine } });
    }
    const headed = await this.plants.headedPlantIds(eid, actor);
    if (headed.length) or.push({ plantId: { $in: headed } });
    const stores = await this.plants.managedStoreIds(eid, actor);
    if (stores.length) or.push({ toLocationId: { $in: stores } });
    return { $or: or };
  }

  private async tellApprover(eid: string, plantId: Types.ObjectId | null | undefined, n: { type: string; title: string; body?: string; link: string }, except: string) {
    const p = plantId ? await this.plants.plantOrFail(eid, plantId).catch(() => null) : null;
    if (p?.headId && !eq(p.headId, except)) await this.notifications.notify(eid, [p.headId], n);
    else await this.notifications.notifyPermission(eid, 'inventory.approve_return', n, except);
  }

  /** Net quantity of an item currently "held" by a deliverable: issued - returned. */
  async heldByDeliverable(eid: string, deliverableId: string, itemId: string): Promise<number> {
    return this.heldByWork(eid, { deliverableId }, itemId);
  }

  /** The same for any work: a deliverable or a production order (products). */
  async heldByWork(eid: string, work: WorkRef, itemId: string): Promise<number> {
    const rows = await this.ledger.aggregate([
      { $match: { enterpriseId: oid(eid), ...workMatch(work), itemId: oid(itemId), type: { $in: ['issue', 'consume', 'return_in'] } } },
      { $group: { _id: null, q: { $sum: { $multiply: ['$qtyDelta', -1] } } } },
    ]);
    return r4(rows[0]?.q ?? 0);
  }

  /** What a deliverable (or production order) holds of an item and may return: tools by the tool account, material by issues less returns. */
  async heldForReturn(eid: string, work: WorkRef, itemId: string) {
    const item = await this.items.findOne({ _id: oid(itemId), enterpriseId: oid(eid) }).select('isTool').lean();
    if (item?.isTool) return { qty: work.deliverableId ? await this.tools.held(eid, String(work.deliverableId), itemId) : 0, isTool: true };
    return { qty: await this.heldByWork(eid, work, itemId), isTool: false };
  }

  /** Furniture rule: material comes back from a deliverable to its store, several items on one return. Cost is reversed when the store confirms receipt. */
  async create(eid: string, actor: AuthUser, dto: { lines?: Array<{ itemId: string; qty: number; condition?: 'good' | 'damaged' | 'lost' }>; itemId?: string; qty?: number; deliverableId?: string; productionOrderId?: string; reason?: string; storeId?: string; condition?: 'good' | 'damaged' | 'lost' }) {
    const asked = dto.lines?.length ? dto.lines : dto.itemId && dto.qty ? [{ itemId: dto.itemId, qty: dto.qty, condition: dto.condition }] : [];
    if (!asked.length) throw new BadRequestException('Add at least one item to return');
    if (!dto.deliverableId && !dto.productionOrderId) throw new BadRequestException('Choose the deliverable or production order the material is coming back from');
    // a production order (products) returns material the same way a deliverable does
    const order = dto.productionOrderId ? await openProductionOrder(this.productionOrders, eid, dto.productionOrderId) : null;
    const t = order
      ? { deliverable: { name: order.label, plantId: order.plantId } as any, project: null as any, deliverableId: null, projectId: null }
      : await this.projectsSvc.resolveTarget(eid, dto.deliverableId!, undefined);
    if (!t.deliverable) throw new NotFoundException('Deliverable not found');
    const work: WorkRef = order ? { productionOrderId: order._id } : { deliverableId: dto.deliverableId };
    const items = new Map((await this.items.find({ _id: { $in: asked.map((l) => oid(l.itemId)) }, enterpriseId: oid(eid) }).lean()).map((i) => [String(i._id), i]));
    // already on its way back from this deliverable, per item
    const pending = new Map((await this.returns.aggregate([
      { $match: { enterpriseId: oid(eid), ...workMatch(work), status: { $in: ['pending', 'approved', 'dispatched'] } } },
      { $unwind: '$lines' },
      { $match: { 'lines.writtenOff': { $ne: true } } },
      { $group: { _id: '$lines.itemId', q: { $sum: '$lines.qty' } } },
    ])).map((x) => [String(x._id), x.q as number]));
    const seen = new Set<string>();
    const lines: any[] = [];
    for (const l of asked) {
      const item = items.get(String(l.itemId));
      if (!item) throw new NotFoundException('Item not found');
      if (seen.has(String(item._id))) throw new BadRequestException(`${item.name} is listed twice - put it on one line`);
      seen.add(String(item._id));
      // a tool comes back the same way, in some condition - or is reported lost (approved as a write-off, nothing comes back)
      const isTool = !!item.isTool;
      if (l.condition && !isTool) throw new BadRequestException(`${item.name} is not a tool - material comes back as it is`);
      const condition = isTool ? l.condition ?? 'good' : undefined;
      if (condition === 'lost' && !dto.reason?.trim()) throw new BadRequestException(`Say how ${item.name} was lost`);
      const held = (await this.heldForReturn(eid, work, String(item._id))).qty;
      const free = r4(held - (pending.get(String(item._id)) ?? 0));
      if (l.qty > free + 1e-9) throw new BadRequestException(`Only ${free} ${item.unit} of ${item.name} can still be returned from this ${order ? 'production order' : 'deliverable'}`);
      lines.push({ itemId: item._id, itemName: item.name, unit: item.unit, qty: l.qty, isTool, condition, writtenOff: false, unitCost: null });
    }
    const plantId = (t.deliverable as any).plantId ?? (await this.plants.onlyPlant(eid));
    // back to the store the items came from unless told otherwise
    const lastIssue = await this.ledger.findOne({ enterpriseId: oid(eid), ...workMatch(work), itemId: { $in: lines.map((l) => l.itemId) }, type: { $in: ['issue', 'tool_issue'] } }).sort({ createdAt: -1 }).select('locationId').lean();
    const store = dto.storeId ? await this.plants.storeOrFail(eid, dto.storeId) : lastIssue ? await this.plants.storeOrFail(eid, lastIssue.locationId).catch(() => this.plants.defaultStoreFor(eid, plantId)) : await this.plants.defaultStoreFor(eid, plantId);
    const number = await this.counters.next(oid(eid), 'STOCK_RETURN');
    const allLost = lines.every((l) => l.condition === 'lost');
    const r = await this.returns.create({
      enterpriseId: oid(eid), number, lines, deliverableId: t.deliverableId, projectId: t.projectId, plantId: plantId ? oid(plantId) : null,
      ...(order ? { productionOrderId: order._id, productionLabel: order.label } : { deliverableName: t.deliverable.name, projectName: t.project?.name }),
      fromLocationId: null, returnTo: 'store', toLocationId: store._id, reason: dto.reason, requestedBy: oid(actor.sub), status: 'pending',
      history: [historyEntry(actor, 'created', allLost ? `Reported ${describe(lines)} lost on ${t.deliverable.name}` : `Asked to return ${describe(lines)} from ${t.deliverable.name} to ${store.name}`, dto.reason, { items: lines.length, store: store.name })],
    });
    await this.tellApprover(eid, plantId ? oid(plantId) : null, { type: 'inventory.return_requested', title: `${allLost ? 'Lost tool' : 'Return'} #${number}: ${describe(lines)}`, body: dto.reason, link: '/inventory/requests?tab=returns' }, actor.sub);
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
    if (!['pending', 'approved'].includes(r.status)) throw new BadRequestException('This return can no longer be cancelled');
    if (r.lines.some((l) => l.writtenOff)) throw new BadRequestException('A lost tool on this return has already been written off - it can no longer be cancelled');
    r.status = 'cancelled';
    r.cancelledBy = oid(actor.sub);
    r.cancelledAt = new Date();
    r.history.push(historyEntry(actor, 'cancelled', 'Cancelled by the requester'));
    await r.save();
    return r;
  }

  /** Approves the whole return. Tools reported lost are written off now; whatever else is on it is to be sent back. */
  async approve(eid: string, actor: AuthUser, id: string, storeId?: string) {
    const r = await this.load(eid, id);
    if (r.status !== 'pending') throw new BadRequestException('This return has already been actioned');
    await this.plants.assertApprover(eid, actor, 'inventory.approve_return', r.plantId, 'approve returns of this plant');
    if (storeId && !eq(storeId, r.toLocationId)) {
      const st = await this.plants.storeOrFail(eid, storeId);
      r.toLocationId = st._id;
      r.history.push(historyEntry(actor, 'store_changed', `It goes back to ${st.name} instead`));
    }
    r.decidedBy = oid(actor.sub);
    r.decidedAt = new Date();
    // lost tools: nothing comes back, the deliverable stops holding them; written off at their issue cost, still not the deliverable's cost
    const lost = r.lines.filter((l) => l.isTool && l.condition === 'lost');
    for (const l of lost) {
      l.unitCost = await this.tools.avgIssueCost(eid, r.deliverableId!, l.itemId);
      l.writtenOff = true;
    }
    if (lost.length) r.history.push(historyEntry(actor, 'lost', `Approved as lost - ${describe(lost)} written off`, undefined, { value: r2(lost.reduce((a, l) => a + l.qty * (l.unitCost ?? 0), 0)) }));
    const coming = r.lines.filter((l) => !l.writtenOff);
    if (!coming.length) {
      r.status = 'lost';
      await r.save();
      await this.notifications.notify(eid, [r.requestedBy], { type: 'inventory.return_approved', title: `Lost tool #${r.number} written off`, body: describe(lost), link: '/inventory/requests?tab=returns' });
      this.audit.record(actor, 'inventory.tool_lost', 'stock_return', r._id, { number: r.number, items: lost.length });
      return r;
    }
    r.status = 'approved';
    r.history.push(historyEntry(actor, 'approved', `Approved - send ${describe(coming)} back`));
    await r.save();
    if (lost.length) this.audit.record(actor, 'inventory.tool_lost', 'stock_return', r._id, { number: r.number, items: lost.length });
    await this.notifications.notify(eid, [r.requestedBy], { type: 'inventory.return_approved', title: `Return #${r.number} approved`, body: `Send ${describe(coming)} back and mark it dispatched.`, link: '/inventory/requests?tab=returns' });
    return r;
  }

  async reject(eid: string, actor: AuthUser, id: string, reason?: string) {
    const r = await this.load(eid, id);
    if (r.status !== 'pending') throw new BadRequestException('This return has already been actioned');
    await this.plants.assertApprover(eid, actor, 'inventory.approve_return', r.plantId, 'reject returns of this plant');
    Object.assign(r, { status: 'rejected', decidedBy: oid(actor.sub), decidedAt: new Date(), rejectionReason: reason });
    r.history.push(historyEntry(actor, 'rejected', 'Rejected', reason));
    await r.save();
    await this.notifications.notify(eid, [r.requestedBy], { type: 'inventory.return_rejected', title: `Return #${r.number} rejected`, body: reason, link: '/inventory/requests?tab=returns' });
    return r;
  }

  /** The requester confirms the items are on their way back to the store. */
  async dispatch(eid: string, actor: AuthUser, id: string) {
    const r = await this.load(eid, id);
    if (r.status !== 'approved') throw new BadRequestException('This return must be approved before it can be dispatched');
    if (!eq(r.requestedBy, actor.sub)) throw new ForbiddenException('Only the person who requested this return can dispatch it');
    const coming = r.lines.filter((l) => !l.writtenOff);
    r.status = 'dispatched';
    r.dispatchedAt = new Date();
    r.dispatchedBy = oid(actor.sub);
    r.history.push(historyEntry(actor, 'dispatched', `Sent ${describe(coming)} back to the store`));
    await r.save();
    const st = r.toLocationId ? await this.plants.storeOrFail(eid, r.toLocationId, false).catch(() => null) : null;
    const n = { type: 'inventory.return_dispatched', title: `Return #${r.number} on its way${st ? ` to ${st.name}` : ''}`, body: describe(coming), link: '/inventory/requests?tab=returns' };
    if (st?.managerId) await this.notifications.notify(eid, [st.managerId], n);
    else await this.notifications.notifyPermission(eid, 'inventory.receive_return', n, actor.sub);
    return r;
  }

  /** Receiving end confirms every line. Material reverses the deliverable's cost at ITS OWN average issue cost. */
  async receive(eid: string, actor: AuthUser, id: string) {
    return this.tx.run(async (session) => {
      const r = await this.returns.findOne({ _id: oid(id), enterpriseId: oid(eid) }).session(session ?? null);
      if (!r) throw new NotFoundException('Return not found');
      if (r.status !== 'dispatched') throw new BadRequestException('The return has not been dispatched yet');
      await this.plants.assertStoreHand(eid, actor, 'inventory.receive_return', r.toLocationId, 'receive returns at this store');
      const coming = r.lines.filter((l) => !l.writtenOff);
      let value = 0;
      for (const l of coming) {
        // the deliverable gets back exactly what it paid on average, and the store regains the stock at that same rate;
        // a tool cost the deliverable nothing, so it only goes back on the shelf at the cost it left at
        const work: WorkRef = r.productionOrderId ? { productionOrderId: r.productionOrderId } : { deliverableId: r.deliverableId };
        const unitCost = l.isTool ? await this.tools.avgIssueCost(eid, r.deliverableId!, l.itemId, session) : await this.engine.workAvgIssueCost(oid(eid), work, l.itemId, session);
        if (!l.isTool) await this.projectsSvc.bookCost(eid, work, { material: -l.qty * unitCost }, session);
        await this.engine.increase(eid, { itemId: l.itemId, locationId: r.toLocationId!, qty: l.qty, type: l.isTool ? 'tool_return' : 'return_in', refType: 'return', refId: r._id, projectId: r.projectId, deliverableId: r.deliverableId, productionOrderId: r.productionOrderId, plantId: r.plantId, userId: actor.sub, note: `Return #${r.number}` }, unitCost, session);
        l.unitCost = unitCost;
        value += l.qty * unitCost;
      }
      r.status = 'received';
      r.receivedBy = oid(actor.sub);
      r.receivedAt = new Date();
      const damaged = coming.filter((l) => l.isTool && l.condition === 'damaged');
      r.history.push(historyEntry(actor, 'received', `Store received ${describe(coming)}${damaged.length ? ` (damaged: ${damaged.map((l) => l.itemName).join(', ')})` : ''}`, undefined, { items: coming.length, value: r2(value) }));
      await r.save({ session: session ?? undefined });
      await this.notifications.notify(eid, [r.requestedBy], { type: 'inventory.return_received', title: `Return #${r.number} received`, body: 'Credited back to stock', link: '/inventory/requests?tab=returns' });
      this.audit.record(actor, 'inventory.return_received', 'stock_return', r._id, { number: r.number });
      return r;
    });
  }

  async list(eid: string, actor: AuthUser, q: { status?: string; mine?: boolean; deliverableId?: string; productionOrderId?: string; plantId?: string; storeId?: string; page?: number; limit?: number }) {
    const filter: any = { enterpriseId: oid(eid), ...(await this.visibility(eid, actor)) };
    if (q.status) filter.status = q.status;
    if (q.deliverableId) filter.deliverableId = oid(q.deliverableId);
    if (q.productionOrderId) filter.productionOrderId = oid(q.productionOrderId);
    if (q.plantId) filter.plantId = oid(q.plantId);
    if (q.storeId) filter.toLocationId = oid(q.storeId);
    if (q.mine) filter.requestedBy = oid(actor.sub);
    const page = q.page ?? 1;
    const limit = Math.min(q.limit ?? 30, 100);
    const [items, total] = await Promise.all([this.returns.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(), this.returns.countDocuments(filter)]);
    const people = await this.users.refs(items.flatMap((i: any) => [i.requestedBy, i.decidedBy, i.dispatchedBy, i.receivedBy, i.cancelledBy]));
    const nm = (x: any) => (x ? people.get(String(x))?.name ?? null : null);
    const locs = new Map((await this.locations.find({ enterpriseId: oid(eid) }).select('name').lean()).map((l) => [String(l._id), l.name]));
    const { plantName } = await this.plants.names(eid);
    // what this person may do with each return
    const headed = new Set((await this.plants.headedPlantIds(eid, actor)).map(String));
    const managed = new Set((await this.plants.managedStoreIds(eid, actor)).map(String));
    const can = (r: any) => ({ approve: r.status === 'pending' && (actor.permissions.has('inventory.approve_return') || headed.has(String(r.plantId))), receive: r.status === 'dispatched' && (actor.permissions.has('inventory.receive_return') || managed.has(String(r.toLocationId))) });
    return {
      items: items.map((r: any) => {
        const lines = (r.lines ?? []).map((l: any) => ({ ...l, id: String(l._id), _id: undefined, value: l.unitCost != null ? r2(l.unitCost * l.qty) : null }));
        const valued = lines.filter((l: any) => l.value != null);
        return {
          ...r, id: String(r._id), _id: undefined, lines, summary: describe(r.lines ?? []), hasTools: lines.some((l: any) => l.isTool),
          plantName: r.plantId ? plantName.get(String(r.plantId)) ?? null : null, can: can(r), requestedByUser: people.get(String(r.requestedBy)) ?? null,
          fromName: r.fromLocationId ? locs.get(String(r.fromLocationId)) : null, toName: r.toLocationId ? locs.get(String(r.toLocationId)) : null,
          requestedByName: nm(r.requestedBy), decidedByName: nm(r.decidedBy), dispatchedByName: nm(r.dispatchedBy), receivedByName: nm(r.receivedBy), cancelledByName: nm(r.cancelledBy),
          value: valued.length ? r2(valued.reduce((a: number, l: any) => a + l.value, 0)) : null,
        };
      }),
      total, page, limit,
    };
  }
}

/** "3 sheet of Ply" for one line, "Ply, Hinges and 2 more" for several. */
export function describe(lines: Array<{ itemName?: string; qty: number; unit?: string }>) {
  if (lines.length === 1) return `${lines[0].qty} ${lines[0].unit ?? ''} of ${lines[0].itemName ?? 'an item'}`.replace(/\s+/g, ' ');
  const names = lines.map((l) => l.itemName ?? 'item');
  return names.length <= 3 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : `${names.slice(0, 2).join(', ')} and ${names.length - 2} more`;
}

type AdjustmentRowIn = { item?: unknown; store?: unknown; kind?: unknown; qty?: unknown; price?: unknown; reason?: unknown };

@Injectable()
export class AdjustmentsService {
  constructor(
    @InjectModel(StockAdjustment.name) private readonly adj: Model<StockAdjustment>,
    @InjectModel(InventoryItem.name) private readonly items: Model<InventoryItem>,
    @InjectModel(StockLocation.name) private readonly locations: Model<StockLocation>,
    @InjectModel(StockBalance.name) private readonly balances: Model<StockBalance>,
    @InjectModel(ProductionOrder.name) private readonly productionOrders: Model<ProductionOrder>,
    private readonly engine: StockEngine,
    private readonly catalog: CatalogService,
    private readonly projectsSvc: ProjectsService,
    private readonly returnsSvc: ReturnsService,
    private readonly counters: CounterService,
    private readonly tx: TxService,
    private readonly notifications: NotificationsService,
    private readonly users: UsersService,
    private readonly audit: AuditService,
    private readonly plants: PlantsService,
  ) {}

  async create(eid: string, actor: AuthUser, dto: { itemId: string; kind: 'increase' | 'decrease' | 'wastage'; qty: number; reason: string; deliverableId?: string; productionOrderId?: string; storeId?: string }) {
    const item = await this.items.findOne({ _id: oid(dto.itemId), enterpriseId: oid(eid) }).lean();
    if (!item) throw new NotFoundException('Item not found');
    if (item.isProduct) throw new BadRequestException(`${item.name} is a finished product - change its stock from Product stock`);
    if (dto.productionOrderId && (dto.kind !== 'wastage' || dto.deliverableId)) throw new BadRequestException('Only wastage can be recorded against a production order');
    if (dto.productionOrderId) await openProductionOrder(this.productionOrders, eid, dto.productionOrderId);
    // the store whose stock changes: as asked, else the one store this person runs, else the main store
    const mine = dto.storeId ? [] : await this.plants.managedStoreIds(eid, actor);
    const store = dto.storeId ? await this.plants.storeOrFail(eid, dto.storeId) : mine.length === 1 ? await this.plants.storeOrFail(eid, mine[0]) : await this.plants.defaultStoreFor(eid, null);
    // a quantity change: only this store's manager (or the Admin) may ask for it
    await this.plants.assertStockAuthority(eid, actor, store._id, 'raise adjustments for this store');
    const locationId = String(store._id);
    if (dto.kind === 'wastage' && (dto.deliverableId || dto.productionOrderId)) {
      const held = await this.returnsSvc.heldByWork(eid, dto.productionOrderId ? { productionOrderId: dto.productionOrderId } : { deliverableId: dto.deliverableId }, dto.itemId);
      if (dto.qty > held + 1e-9) throw new BadRequestException(`That ${dto.productionOrderId ? 'production order' : 'deliverable'} only holds ${held} ${item.unit} of ${item.name}`);
    } else if (dto.kind !== 'increase') {
      const avail = await this.engine.available(dto.itemId, locationId);
      if (dto.qty > avail + 1e-9) throw new BadRequestException(`Only ${avail} ${item.unit} in stock`);
    }
    await this.projectsSvc.resolveTarget(eid, dto.deliverableId, undefined);
    const number = await this.counters.next(oid(eid), 'STOCK_ADJUSTMENT');
    const a = await this.adj.create({ enterpriseId: oid(eid), number, itemId: item._id, itemName: item.name, locationId: oid(locationId), plantId: store.plantId ?? null, kind: dto.kind, qty: dto.qty, unitCost: null, reason: dto.reason, deliverableId: dto.deliverableId ? oid(dto.deliverableId) : null, productionOrderId: dto.productionOrderId ? oid(dto.productionOrderId) : null, requestedBy: oid(actor.sub), status: 'pending', history: [historyEntry(actor, 'created', `${dto.kind === 'wastage' ? 'Wastage' : dto.kind === 'increase' ? 'Stock increase' : 'Stock decrease'} of ${dto.qty} ${item.unit} of ${item.name} requested`, dto.reason, { item: item.name, qty: dto.qty, kind: dto.kind })] });
    const plant = store.plantId ? await this.plants.plantOrFail(eid, store.plantId).catch(() => null) : null;
    const n = { type: 'inventory.adjustment_requested', title: `${dto.kind === 'wastage' ? 'Wastage' : 'Stock adjustment'} #${number} needs approval`, body: `${dto.qty} ${item.unit} ${item.name} at ${store.name} · ${dto.reason}`, link: '/inventory/requests?tab=adjustments' };
    if (plant?.headId && !eq(plant.headId, actor.sub)) await this.notifications.notify(eid, [plant.headId], n);
    else await this.notifications.notifyPermission(eid, 'inventory.adjust_approve', n, actor.sub);
    return a;
  }

  /**
   * Checks an adjustment sheet (item, store, increase / decrease, qty, price, reason) without writing anything. Every row is a
   * request for the store's plant head to approve, and only that store's manager may ask for it. Returns each row with its problems.
   */
  async planUpload(eid: string, actor: AuthUser, rows: AdjustmentRowIn[], ignoredColumns: string[] = []) {
    if (rows.length > 2000) throw new BadRequestException('Upload at most 2,000 rows at a time');
    const [items, stores, mine] = await Promise.all([
      this.items.find({ enterpriseId: oid(eid) }).select('name sku unit active isProduct').lean(),
      this.locations.find({ enterpriseId: oid(eid), active: { $ne: false } }).select('name code plantId').lean(),
      this.plants.managedStoreIds(eid, actor),
    ]);
    const byName = new Map(items.map((i) => [itemKey(i.name), i]));
    const bySku = new Map(items.filter((i) => i.sku?.trim()).map((i) => [i.sku!.trim().toLowerCase(), i]));
    const storeNames = stores.map((s) => `"${s.name}"`).join(', ') || 'none';
    const storeOf = (t: string) => stores.find((s) => itemKey(s.name) === itemKey(t) || (s.code && itemKey(s.code) === itemKey(t)));
    const blank = (v: unknown) => v === undefined || v === null || String(v).trim() === '';
    const num = (v: unknown, label: string, errors: string[]) => {
      if (blank(v)) return undefined;
      const n = typeof v === 'number' ? v : Number(String(v).replace(/,/g, '').trim());
      if (!Number.isFinite(n)) { errors.push(`${label} "${v}" is not a number`); return undefined; }
      if (n < 0) { errors.push(`${label} cannot be negative`); return undefined; }
      return n;
    };
    const authority = new Map<string, string | null>();
    const seen = new Map<string, number>();
    const out: any[] = [];
    for (const [idx, r] of rows.entries()) {
      const errors: string[] = [];
      const itemText = String(r.item ?? '').trim();
      const item = itemText ? byName.get(itemKey(itemText)) ?? bySku.get(itemText.toLowerCase()) : undefined;
      if (!itemText) errors.push('Item is missing');
      else if (!item) errors.push(`"${itemText}" is not in the catalog`);
      else if (item.active === false) errors.push(`${item.name} is switched off`);
      else if (item.isProduct) errors.push(`${item.name} is a finished product - change its stock from Product stock`);
      // the store: as written, else the one store this person runs
      const storeText = String(r.store ?? '').trim();
      const store = storeText ? storeOf(storeText) : mine.length === 1 ? stores.find((s) => eq(s._id, mine[0])) : undefined;
      if (!storeText && mine.length !== 1) errors.push('Store is missing');
      else if (storeText && !store) errors.push(`Store "${storeText}" does not exist (stores: ${storeNames})`);
      const k = String(r.kind ?? '').trim().toLowerCase();
      const kind = /^(inc|add|in\b|\+)/.test(k) ? 'increase' : /^(dec|red|rem|out\b|-)/.test(k) ? 'decrease' : null;
      if (!k) errors.push('Increase / decrease is missing');
      else if (!kind) errors.push(`"${r.kind}" is not increase or decrease`);
      const qty = num(r.qty, 'Qty', errors);
      if (blank(r.qty)) errors.push('Qty is missing'); else if (qty !== undefined && !(qty > 0)) errors.push('Qty must be above zero');
      const price = num(r.price, 'Price', errors);
      if (kind === 'increase' && blank(r.price)) errors.push('Price is missing - an increase comes in at the price you give');
      if (kind === 'decrease' && !blank(r.price)) errors.push('Price is given for a decrease - leave it empty (stock goes out at the store\'s average cost)');
      if (store) {
        const sid = String(store._id);
        if (!authority.has(sid)) authority.set(sid, await stockChangeDenied(this.locations, eid, actor, sid));
        const why = authority.get(sid);
        if (why) errors.push(`${why} - you cannot ask for an adjustment there`);
      }
      if (item && store) {
        const key = `${item._id}|${store._id}`;
        if (seen.has(key)) errors.push(`Same item and store as row ${seen.get(key)} of the sheet - use one row per item and store`);
        else seen.set(key, idx + 2);
        if (kind === 'decrease' && qty && qty > 0) {
          const avail = await this.engine.available(String(item._id), String(store._id));
          if (qty > avail + 1e-9) errors.push(`Only ${avail} ${item.unit} of ${item.name} in ${store.name}`);
        }
      }
      out.push({
        row: idx + 2, item: item?.name ?? itemText, itemId: item ? String(item._id) : null, unit: item?.unit ?? '', store: store?.name ?? storeText, storeId: store ? String(store._id) : null,
        plantId: store?.plantId ? String(store.plantId) : null, kind, qty: qty ?? 0, price: kind === 'increase' ? price ?? null : null, value: kind === 'increase' ? r2((qty ?? 0) * (price ?? 0)) : 0,
        reason: String(r.reason ?? '').trim() || 'Stock adjustment upload', errors,
      });
    }
    const bad = out.filter((x) => x.errors.length);
    const sheetErrors = ignoredColumns.map((c) => `${c} has data but is not a column the upload understands (it would be ignored). Give it a proper header (Item, Store, Increase/Decrease, Qty, Price, Reason) or remove it`);
    return {
      ok: !bad.length && !sheetErrors.length && out.length > 0,
      sheetErrors,
      summary: { rows: out.length, valid: out.length - bad.length, invalid: bad.length, increases: out.filter((x) => x.kind === 'increase').length, decreases: out.filter((x) => x.kind === 'decrease').length, increaseValue: r2(out.reduce((a, x) => a + x.value, 0)) },
      rows: out,
    };
  }

  /** Raises one adjustment request per row - all rows or none - and tells each plant head once. */
  async createUpload(eid: string, actor: AuthUser, rows: AdjustmentRowIn[], preview = false, ignoredColumns: string[] = []) {
    const plan = await this.planUpload(eid, actor, rows, ignoredColumns);
    if (preview) return plan;
    if (!plan.ok) throw new BadRequestException({ message: !plan.rows.length ? 'The sheet has no rows' : plan.sheetErrors.length && !plan.summary.invalid ? `Nothing was requested: ${plan.sheetErrors[0]}.` : `Nothing was requested: ${plan.summary.invalid} row${plan.summary.invalid === 1 ? ' has' : 's have'} problems. Fix the sheet and try again.`, preview: plan });
    const numbers: number[] = [];
    await this.tx.run(async (session) => {
      for (const r of plan.rows) {
        const number = await this.counters.next(oid(eid), 'STOCK_ADJUSTMENT');
        numbers.push(number);
        await this.adj.create([{ enterpriseId: oid(eid), number, itemId: oid(r.itemId!), itemName: r.item, locationId: oid(r.storeId!), plantId: r.plantId ? oid(r.plantId) : null, kind: r.kind!, qty: r.qty, unitCost: r.price, reason: r.reason, requestedBy: oid(actor.sub), status: 'pending', history: [historyEntry(actor, 'created', `Stock ${r.kind} of ${r.qty} ${r.unit} of ${r.item} requested (upload)`, r.reason, { item: r.item, qty: r.qty, kind: r.kind })] }], { session });
      }
    });
    // one notice per plant head (or per approver), not one per row
    const byPlant = new Map<string, number>();
    for (const r of plan.rows) byPlant.set(r.plantId ?? '', (byPlant.get(r.plantId ?? '') ?? 0) + 1);
    for (const [plantId, n] of byPlant) {
      const plant = plantId ? await this.plants.plantOrFail(eid, plantId).catch(() => null) : null;
      const note = { type: 'inventory.adjustment_requested', title: `${n} stock adjustment${n === 1 ? '' : 's'} need approval`, body: `Uploaded by ${actor.name}`, link: '/inventory/requests?tab=adjustments' };
      if (plant?.headId && !eq(plant.headId, actor.sub)) await this.notifications.notify(eid, [plant.headId], note);
      else await this.notifications.notifyPermission(eid, 'inventory.adjust_approve', note, actor.sub);
    }
    this.audit.record(actor, 'inventory.adjustments_uploaded', 'stock_adjustment', undefined, { rows: plan.rows.length });
    return { ok: true, created: plan.rows.length, numbers };
  }

  async decide(eid: string, actor: AuthUser, id: string, approve: boolean, reason?: string) {
    return this.tx.run(async (session) => {
      const a = await this.adj.findOne({ _id: oid(id), enterpriseId: oid(eid) }).session(session ?? null);
      if (!a) throw new NotFoundException('Adjustment not found');
      if (a.status !== 'pending') throw new BadRequestException('Already actioned');
      await this.plants.assertApprover(eid, actor, 'inventory.adjust_approve', a.plantId, 'decide adjustments of this plant');
      if (eq(a.requestedBy, actor.sub) && !actor.permissions.has('inventory.adjust_approve')) throw new ForbiddenException('You raised this adjustment, so someone else has to decide it');
      a.decidedBy = oid(actor.sub);
      a.decidedAt = new Date();
      if (!approve) {
        a.status = 'rejected';
        a.rejectionReason = reason;
      } else {
        a.status = 'approved';
        if (a.kind === 'increase') {
          const bal = await this.balances.findOne({ itemId: a.itemId, locationId: a.locationId }).lean();
          // an uploaded increase carries its own price; a hand-raised one comes in at the store's average cost
          const cost = a.unitCost ?? bal?.avgCost ?? 0;
          await this.engine.increase(eid, { itemId: a.itemId, locationId: a.locationId, qty: a.qty, type: 'adjustment', refType: 'adjustment', refId: a._id, userId: actor.sub, note: a.reason }, cost, session);
          a.valueImpact = r2(a.qty * cost);
        } else if (a.kind === 'wastage' && (a.deliverableId || a.productionOrderId)) {
          // material already costed to the deliverable (or production order): record the loss at its own average cost
          const cost = await this.engine.workAvgIssueCost(oid(eid), a.productionOrderId ? { productionOrderId: a.productionOrderId } : { deliverableId: a.deliverableId }, a.itemId, session);
          a.valueImpact = -r2(a.qty * cost);
        } else {
          const { unitCost } = await this.engine.decrease(eid, { itemId: a.itemId, locationId: a.locationId, qty: a.qty, type: 'adjustment', refType: 'adjustment', refId: a._id, userId: actor.sub, note: a.reason }, session);
          a.valueImpact = -r2(a.qty * unitCost);
        }
      }
      a.history.push(historyEntry(actor, a.status === 'approved' ? 'approved' : 'rejected', a.status === 'approved' ? `Approved - stock ${a.valueImpact >= 0 ? 'value up' : 'value down'} by ${Math.abs(a.valueImpact)}` : 'Rejected', approve ? undefined : reason, { valueImpact: a.valueImpact }));
      await a.save({ session: session ?? undefined });
      await this.notifications.notify(eid, [a.requestedBy], { type: `inventory.adjustment_${a.status}`, title: `Adjustment #${a.number} ${a.status}`, body: reason, link: '/inventory/requests?tab=adjustments' });
      this.audit.record(actor, `inventory.adjustment_${a.status}`, 'stock_adjustment', a._id, { number: a.number, value: a.valueImpact });
      return a;
    });
  }

  async cancel(eid: string, actor: AuthUser, id: string) {
    const a = await this.adj.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!a) throw new NotFoundException();
    if (!eq(a.requestedBy, actor.sub)) throw new ForbiddenException();
    if (a.status !== 'pending') throw new BadRequestException('Already actioned');
    a.status = 'cancelled';
    a.cancelledBy = oid(actor.sub);
    a.cancelledAt = new Date();
    a.history.push(historyEntry(actor, 'cancelled', 'Cancelled by the requester'));
    await a.save();
    return a;
  }

  async list(eid: string, actor: AuthUser, q: { status?: string; plantId?: string; storeId?: string; page?: number; limit?: number }) {
    const or: any[] = [{ requestedBy: oid(actor.sub) }];
    let all = false;
    if (actor.permissions.has('inventory.adjust_approve')) {
      const mine = await this.plants.visiblePlantIds(eid, actor);
      if (!mine) all = true;
      else or.push({ plantId: { $in: mine } });
    }
    const headed = await this.plants.headedPlantIds(eid, actor);
    if (headed.length) or.push({ plantId: { $in: headed } });
    const stores = await this.plants.managedStoreIds(eid, actor);
    if (stores.length) or.push({ locationId: { $in: stores } });
    const filter: any = { enterpriseId: oid(eid), ...(all ? {} : { $or: or }) };
    if (q.status) filter.status = q.status;
    if (q.plantId) filter.plantId = oid(q.plantId);
    if (q.storeId) filter.locationId = oid(q.storeId);
    const page = q.page ?? 1;
    const limit = Math.min(q.limit ?? 30, 100);
    const [items, total] = await Promise.all([this.adj.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(), this.adj.countDocuments(filter)]);
    const people = await this.users.refs(items.flatMap((i: any) => [i.requestedBy, i.decidedBy, i.cancelledBy]));
    const nm = (x: any) => (x ? people.get(String(x))?.name ?? null : null);
    const locs = new Map((await this.locations.find({ enterpriseId: oid(eid) }).select('name').lean()).map((l) => [String(l._id), l.name]));
    const dels = new Map((await this.projectsSvc.deliverableNames(items.map((i: any) => i.deliverableId).filter(Boolean))).entries());
    const orders = new Map((await this.productionOrders.find({ _id: { $in: items.map((i: any) => i.productionOrderId).filter(Boolean) } }).select('label').lean()).map((o) => [String(o._id), o.label]));
    const { plantName } = await this.plants.names(eid);
    const headSet = new Set(headed.map(String));
    return { items: items.map((r: any) => ({ ...r, id: String(r._id), _id: undefined, plantName: r.plantId ? plantName.get(String(r.plantId)) ?? null : null, can: { decide: r.status === 'pending' && (actor.permissions.has('inventory.adjust_approve') || headSet.has(String(r.plantId))) && (!eq(r.requestedBy, actor.sub) || actor.permissions.has('inventory.adjust_approve')) }, requestedByUser: people.get(String(r.requestedBy)) ?? null, requestedByName: nm(r.requestedBy), decidedByName: nm(r.decidedBy), cancelledByName: nm(r.cancelledBy), locationName: locs.get(String(r.locationId)), deliverableName: r.deliverableId ? dels.get(String(r.deliverableId)) ?? null : r.productionOrderId ? orders.get(String(r.productionOrderId)) ?? null : null })), total, page, limit };
  }
}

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
import { CatalogService } from './catalog.service';
import { PlantsService } from './plants.service';
import { InventoryItem, LedgerEntry, MaterialRequest, Movement, StockAdjustment, StockBalance, StockLocation, StockReturn } from './inventory.schemas';
import { StockEngine } from './stock.engine';

@Injectable()
export class ReturnsService {
  constructor(
    @InjectModel(StockReturn.name) private readonly returns: Model<StockReturn>,
    @InjectModel(InventoryItem.name) private readonly items: Model<InventoryItem>,
    @InjectModel(StockLocation.name) private readonly locations: Model<StockLocation>,
    @InjectModel(LedgerEntry.name) private readonly ledger: Model<LedgerEntry>,
    @InjectModel(Movement.name) private readonly movements: Model<Movement>,
    @InjectModel(MaterialRequest.name) private readonly requests: Model<MaterialRequest>,
    private readonly engine: StockEngine,
    private readonly catalog: CatalogService,
    private readonly projectsSvc: ProjectsService,
    private readonly counters: CounterService,
    private readonly tx: TxService,
    private readonly notifications: NotificationsService,
    private readonly users: UsersService,
    private readonly audit: AuditService,
    private readonly plants: PlantsService,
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
    const rows = await this.ledger.aggregate([
      { $match: { enterpriseId: oid(eid), deliverableId: oid(deliverableId), itemId: oid(itemId), type: { $in: ['issue', 'consume', 'return_in'] } } },
      { $group: { _id: null, q: { $sum: { $multiply: ['$qtyDelta', -1] } } } },
    ]);
    return r4(rows[0]?.q ?? 0);
  }

  /** Furniture rule: material comes back from a deliverable to the central store. Cost is reversed when the store confirms receipt. */
  async create(eid: string, actor: AuthUser, dto: { itemId: string; qty: number; deliverableId?: string; reason?: string; storeId?: string }) {
    const item = await this.items.findOne({ _id: oid(dto.itemId), enterpriseId: oid(eid) }).lean();
    if (!item) throw new NotFoundException('Item not found');
    if (!dto.deliverableId) throw new BadRequestException('Choose the deliverable the material is coming back from');
    const t = await this.projectsSvc.resolveTarget(eid, dto.deliverableId, undefined);
    if (!t.deliverable) throw new NotFoundException('Deliverable not found');
    const held = await this.heldByDeliverable(eid, dto.deliverableId, dto.itemId);
    const pending = (await this.returns.aggregate([{ $match: { enterpriseId: oid(eid), deliverableId: oid(dto.deliverableId), itemId: oid(dto.itemId), status: { $in: ['pending', 'approved', 'dispatched'] } } }, { $group: { _id: null, q: { $sum: '$qty' } } }]))[0]?.q ?? 0;
    if (dto.qty > held - pending + 1e-9) throw new BadRequestException(`Only ${r4(held - pending)} ${item.unit} of ${item.name} can still be returned from this deliverable`);
    const plantId = (t.deliverable as any).plantId ?? (await this.plants.onlyPlant(eid));
    // back to the store it came from unless told otherwise
    const lastIssue = await this.ledger.findOne({ enterpriseId: oid(eid), deliverableId: oid(dto.deliverableId), itemId: item._id, type: 'issue' }).sort({ createdAt: -1 }).select('locationId').lean();
    const store = dto.storeId ? await this.plants.storeOrFail(eid, dto.storeId) : lastIssue ? await this.plants.storeOrFail(eid, lastIssue.locationId).catch(() => this.plants.defaultStoreFor(eid, plantId)) : await this.plants.defaultStoreFor(eid, plantId);
    const number = await this.counters.next(oid(eid), 'STOCK_RETURN');
    const r = await this.returns.create({
      enterpriseId: oid(eid), number, itemId: item._id, itemName: item.name, unit: item.unit, qty: dto.qty, deliverableId: t.deliverableId, projectId: t.projectId, plantId: plantId ? oid(plantId) : null, deliverableName: t.deliverable.name, projectName: t.project?.name,
      fromLocationId: null, returnTo: 'store', toLocationId: store._id, reason: dto.reason, requestedBy: oid(actor.sub), status: 'pending',
      history: [historyEntry(actor, 'created', `Asked to return ${dto.qty} ${item.unit} of ${item.name} from ${t.deliverable.name} to ${store.name}`, dto.reason, { item: item.name, qty: dto.qty, unit: item.unit, store: store.name })],
    });
    await this.tellApprover(eid, plantId ? oid(plantId) : null, { type: 'inventory.return_requested', title: `Return #${number}: ${dto.qty} ${item.unit} ${item.name}`, body: dto.reason, link: '/inventory/requests?tab=returns' }, actor.sub);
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
    r.status = 'cancelled';
    r.cancelledBy = oid(actor.sub);
    r.cancelledAt = new Date();
    r.history.push(historyEntry(actor, 'cancelled', 'Cancelled by the requester'));
    await r.save();
    return r;
  }

  async approve(eid: string, actor: AuthUser, id: string, storeId?: string) {
    const r = await this.load(eid, id);
    if (r.status !== 'pending') throw new BadRequestException('This return has already been actioned');
    await this.plants.assertApprover(eid, actor, 'inventory.approve_return', r.plantId, 'approve returns of this plant');
    if (storeId && !eq(storeId, r.toLocationId)) {
      const st = await this.plants.storeOrFail(eid, storeId);
      r.toLocationId = st._id;
      r.history.push(historyEntry(actor, 'store_changed', `It goes back to ${st.name} instead`));
    }
    r.status = 'approved';
    r.decidedBy = oid(actor.sub);
    r.decidedAt = new Date();
    r.history.push(historyEntry(actor, 'approved', 'Approved - send the material back'));
    await r.save();
    await this.notifications.notify(eid, [r.requestedBy], { type: 'inventory.return_approved', title: `Return #${r.number} approved`, body: 'Send the material back and mark it dispatched.', link: '/inventory/requests?tab=returns' });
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

  /** The requester confirms the material is on its way back to the store. */
  async dispatch(eid: string, actor: AuthUser, id: string) {
    const r = await this.load(eid, id);
    if (r.status !== 'approved') throw new BadRequestException('This return must be approved before it can be dispatched');
    if (!eq(r.requestedBy, actor.sub)) throw new ForbiddenException('Only the person who requested this return can dispatch it');
    r.status = 'dispatched';
    r.dispatchedAt = new Date();
    r.dispatchedBy = oid(actor.sub);
    r.history.push(historyEntry(actor, 'dispatched', `Sent ${r.qty} ${r.unit} of ${r.itemName} back to the store`));
    await r.save();
    const st = r.toLocationId ? await this.plants.storeOrFail(eid, r.toLocationId, false).catch(() => null) : null;
    const n = { type: 'inventory.return_dispatched', title: `Return #${r.number} on its way${st ? ` to ${st.name}` : ''}`, body: `${r.qty} ${r.unit} ${r.itemName}`, link: '/inventory/requests?tab=returns' };
    if (st?.managerId) await this.notifications.notify(eid, [st.managerId], n);
    else await this.notifications.notifyPermission(eid, 'inventory.receive_return', n, actor.sub);
    return r;
  }

  /** Receiving end confirms. For work-origin returns this reverses the deliverable's cost at ITS OWN average issue cost. */
  async receive(eid: string, actor: AuthUser, id: string) {
    return this.tx.run(async (session) => {
      const r = await this.returns.findOne({ _id: oid(id), enterpriseId: oid(eid) }).session(session ?? null);
      if (!r) throw new NotFoundException('Return not found');
      if (r.status !== 'dispatched') throw new BadRequestException('The return has not been dispatched yet');
      await this.plants.assertStoreHand(eid, actor, 'inventory.receive_return', r.toLocationId, 'receive returns at this store');
      // the deliverable gets back exactly what it paid on average, and the store regains the stock at that same rate
      const unitCost = await this.engine.deliverableAvgIssueCost(oid(eid), r.deliverableId!, r.itemId, session);
      await this.projectsSvc.bookCost(eid, { deliverableId: r.deliverableId }, { material: -r.qty * unitCost }, session);
      {
        await this.engine.increase(eid, { itemId: r.itemId, locationId: r.toLocationId!, qty: r.qty, type: 'return_in', refType: 'return', refId: r._id, projectId: r.projectId, deliverableId: r.deliverableId, plantId: r.plantId, userId: actor.sub, note: `Return #${r.number}` }, unitCost, session);
      }
      r.status = 'received';
      r.receivedBy = oid(actor.sub);
      r.receivedAt = new Date();
      r.unitCost = unitCost;
      r.history.push(historyEntry(actor, 'received', `Store received ${r.qty} ${r.unit} of ${r.itemName}`, undefined, { qty: r.qty, unitCost, value: r.qty * unitCost }));
      await r.save({ session: session ?? undefined });
      await this.notifications.notify(eid, [r.requestedBy], { type: 'inventory.return_received', title: `Return #${r.number} received`, body: 'Credited back to stock', link: '/inventory/requests?tab=returns' });
      this.audit.record(actor, 'inventory.return_received', 'stock_return', r._id, { number: r.number });
      return r;
    });
  }

  async list(eid: string, actor: AuthUser, q: { status?: string; mine?: boolean; deliverableId?: string; plantId?: string; storeId?: string; page?: number; limit?: number }) {
    const filter: any = { enterpriseId: oid(eid), ...(await this.visibility(eid, actor)) };
    if (q.status) filter.status = q.status;
    if (q.deliverableId) filter.deliverableId = oid(q.deliverableId);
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
    return { items: items.map((r: any) => ({ ...r, id: String(r._id), _id: undefined, plantName: r.plantId ? plantName.get(String(r.plantId)) ?? null : null, can: can(r), requestedByUser: people.get(String(r.requestedBy)) ?? null, fromName: r.fromLocationId ? locs.get(String(r.fromLocationId)) : null, toName: r.toLocationId ? locs.get(String(r.toLocationId)) : null, requestedByName: nm(r.requestedBy), decidedByName: nm(r.decidedBy), dispatchedByName: nm(r.dispatchedBy), receivedByName: nm(r.receivedBy), cancelledByName: nm(r.cancelledBy), value: r.unitCost != null ? r2(r.unitCost * r.qty) : null })), total, page, limit };
  }
}

@Injectable()
export class AdjustmentsService {
  constructor(
    @InjectModel(StockAdjustment.name) private readonly adj: Model<StockAdjustment>,
    @InjectModel(InventoryItem.name) private readonly items: Model<InventoryItem>,
    @InjectModel(StockLocation.name) private readonly locations: Model<StockLocation>,
    @InjectModel(StockBalance.name) private readonly balances: Model<StockBalance>,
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

  async create(eid: string, actor: AuthUser, dto: { itemId: string; kind: 'increase' | 'decrease' | 'wastage'; qty: number; reason: string; deliverableId?: string; storeId?: string }) {
    const item = await this.items.findOne({ _id: oid(dto.itemId), enterpriseId: oid(eid) }).lean();
    if (!item) throw new NotFoundException('Item not found');
    // the store whose stock changes: as asked, else the one store this person runs, else the main store
    const mine = dto.storeId ? [] : await this.plants.managedStoreIds(eid, actor);
    const store = dto.storeId ? await this.plants.storeOrFail(eid, dto.storeId) : mine.length === 1 ? await this.plants.storeOrFail(eid, mine[0]) : await this.plants.defaultStoreFor(eid, null);
    await this.plants.assertStoreHand(eid, actor, 'inventory.adjust', store._id, 'raise adjustments for this store');
    const locationId = String(store._id);
    if (dto.kind === 'wastage' && dto.deliverableId) {
      const held = await this.returnsSvc.heldByDeliverable(eid, dto.deliverableId, dto.itemId);
      if (dto.qty > held + 1e-9) throw new BadRequestException(`That deliverable only holds ${held} ${item.unit} of ${item.name}`);
    } else if (dto.kind !== 'increase') {
      const avail = await this.engine.available(dto.itemId, locationId);
      if (dto.qty > avail + 1e-9) throw new BadRequestException(`Only ${avail} ${item.unit} in stock`);
    }
    await this.projectsSvc.resolveTarget(eid, dto.deliverableId, undefined);
    const number = await this.counters.next(oid(eid), 'STOCK_ADJUSTMENT');
    const a = await this.adj.create({ enterpriseId: oid(eid), number, itemId: item._id, itemName: item.name, locationId: oid(locationId), plantId: store.plantId ?? null, kind: dto.kind, qty: dto.qty, unitCost: null, reason: dto.reason, deliverableId: dto.deliverableId ? oid(dto.deliverableId) : null, requestedBy: oid(actor.sub), status: 'pending', history: [historyEntry(actor, 'created', `${dto.kind === 'wastage' ? 'Wastage' : dto.kind === 'increase' ? 'Stock increase' : 'Stock decrease'} of ${dto.qty} ${item.unit} of ${item.name} requested`, dto.reason, { item: item.name, qty: dto.qty, kind: dto.kind })] });
    const plant = store.plantId ? await this.plants.plantOrFail(eid, store.plantId).catch(() => null) : null;
    const n = { type: 'inventory.adjustment_requested', title: `${dto.kind === 'wastage' ? 'Wastage' : 'Stock adjustment'} #${number} needs approval`, body: `${dto.qty} ${item.unit} ${item.name} at ${store.name} · ${dto.reason}`, link: '/inventory/requests?tab=adjustments' };
    if (plant?.headId && !eq(plant.headId, actor.sub)) await this.notifications.notify(eid, [plant.headId], n);
    else await this.notifications.notifyPermission(eid, 'inventory.adjust_approve', n, actor.sub);
    return a;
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
          const cost = bal?.avgCost ?? 0;
          await this.engine.increase(eid, { itemId: a.itemId, locationId: a.locationId, qty: a.qty, type: 'adjustment', refType: 'adjustment', refId: a._id, userId: actor.sub, note: a.reason }, cost, session);
          a.valueImpact = r2(a.qty * cost);
        } else if (a.kind === 'wastage' && a.deliverableId) {
          // material already costed to the deliverable: record the loss at that deliverable's own average cost
          const cost = await this.engine.deliverableAvgIssueCost(oid(eid), a.deliverableId, a.itemId, session);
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
    const { plantName } = await this.plants.names(eid);
    const headSet = new Set(headed.map(String));
    return { items: items.map((r: any) => ({ ...r, id: String(r._id), _id: undefined, plantName: r.plantId ? plantName.get(String(r.plantId)) ?? null : null, can: { decide: r.status === 'pending' && (actor.permissions.has('inventory.adjust_approve') || headSet.has(String(r.plantId))) && (!eq(r.requestedBy, actor.sub) || actor.permissions.has('inventory.adjust_approve')) }, requestedByUser: people.get(String(r.requestedBy)) ?? null, requestedByName: nm(r.requestedBy), decidedByName: nm(r.decidedBy), cancelledByName: nm(r.cancelledBy), locationName: locs.get(String(r.locationId)), deliverableName: r.deliverableId ? dels.get(String(r.deliverableId)) ?? null : null })), total, page, limit };
  }
}

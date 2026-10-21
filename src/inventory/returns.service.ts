import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { AuthUser } from '../common/decorators';
import { eq, oid } from '../common/db/objectid';
import { CounterService } from '../common/counter.service';
import { TxService } from '../common/tx.service';
import { r2, r4 } from '../common/utils/num';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { UsersService } from '../org/users.service';
import { ProjectsService } from '../projects/projects.service';
import { CatalogService } from './catalog.service';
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
  ) {}

  /** Net quantity of an item currently "held" by a deliverable: issued - returned. */
  async heldByDeliverable(eid: string, deliverableId: string, itemId: string): Promise<number> {
    const rows = await this.ledger.aggregate([
      { $match: { enterpriseId: oid(eid), deliverableId: oid(deliverableId), itemId: oid(itemId), type: { $in: ['issue', 'consume', 'return_in'] } } },
      { $group: { _id: null, q: { $sum: { $multiply: ['$qtyDelta', -1] } } } },
    ]);
    return r4(rows[0]?.q ?? 0);
  }

  async create(eid: string, actor: AuthUser, dto: { itemId: string; qty: number; deliverableId?: string; projectId?: string; fromLocationId?: string; returnTo?: 'store' | 'vendor'; toLocationId?: string; vendorId?: string; reason?: string }) {
    const item = await this.items.findOne({ _id: oid(dto.itemId), enterpriseId: oid(eid) }).lean();
    if (!item) throw new NotFoundException('Item not found');
    if (!dto.deliverableId && !dto.fromLocationId) throw new BadRequestException('Say where the material is coming back from (a deliverable or a location)');
    const t = await this.projectsSvc.resolveTarget(eid, dto.deliverableId, dto.projectId);
    if (dto.deliverableId) {
      const held = await this.heldByDeliverable(eid, dto.deliverableId, dto.itemId);
      const pending = (await this.returns.aggregate([{ $match: { enterpriseId: oid(eid), deliverableId: oid(dto.deliverableId), itemId: oid(dto.itemId), status: { $in: ['pending', 'approved', 'dispatched'] } } }, { $group: { _id: null, q: { $sum: '$qty' } } }]))[0]?.q ?? 0;
      if (dto.qty > held - pending + 1e-9) throw new BadRequestException(`Only ${r4(held - pending)} ${item.unit} of ${item.name} can still be returned from this deliverable`);
    } else {
      const avail = await this.engine.available(dto.itemId, dto.fromLocationId!);
      if (dto.qty > avail + 1e-9) throw new BadRequestException(`Only ${avail} ${item.unit} available at that location`);
    }
    const toLoc = (dto.returnTo ?? 'store') === 'store' ? (dto.toLocationId ? await this.locations.findOne({ _id: oid(dto.toLocationId), enterpriseId: oid(eid) }) : await this.catalog.defaultLocation(eid)) : null;
    if ((dto.returnTo ?? 'store') === 'store' && !toLoc) throw new BadRequestException('Unknown destination store');
    if (toLoc && dto.fromLocationId && eq(toLoc._id, dto.fromLocationId)) throw new BadRequestException('Source and destination are the same');
    const number = await this.counters.next(oid(eid), 'STOCK_RETURN');
    const r = await this.returns.create({
      enterpriseId: oid(eid), number, itemId: item._id, itemName: item.name, unit: item.unit, qty: dto.qty, deliverableId: t.deliverableId, projectId: t.projectId,
      fromLocationId: dto.fromLocationId ? oid(dto.fromLocationId) : null, returnTo: dto.returnTo ?? 'store', toLocationId: toLoc?._id ?? null, vendorId: dto.vendorId ? oid(dto.vendorId) : null,
      reason: dto.reason, requestedBy: oid(actor.sub), status: 'pending',
    });
    await this.notifications.notifyPermission(eid, 'inventory.approve', { type: 'inventory.return_requested', title: `Return #${number}: ${dto.qty} ${item.unit} ${item.name}`, body: dto.reason, link: '/inventory/requests?tab=returns' }, actor.sub);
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
    await r.save();
    return r;
  }

  async approve(eid: string, actor: AuthUser, id: string) {
    const r = await this.load(eid, id);
    if (r.status !== 'pending') throw new BadRequestException('This return has already been actioned');
    r.status = 'approved';
    r.decidedBy = oid(actor.sub);
    r.decidedAt = new Date();
    await r.save();
    await this.notifications.notify(eid, [r.requestedBy], { type: 'inventory.return_approved', title: `Return #${r.number} approved`, body: 'Send the material back and mark it dispatched.', link: '/inventory/requests?tab=returns' });
    return r;
  }

  async reject(eid: string, actor: AuthUser, id: string, reason?: string) {
    const r = await this.load(eid, id);
    if (r.status !== 'pending') throw new BadRequestException('This return has already been actioned');
    Object.assign(r, { status: 'rejected', decidedBy: oid(actor.sub), decidedAt: new Date(), rejectionReason: reason });
    await r.save();
    await this.notifications.notify(eid, [r.requestedBy], { type: 'inventory.return_rejected', title: `Return #${r.number} rejected`, body: reason, link: '/inventory/requests?tab=returns' });
    return r;
  }

  /** The sender confirms the material is on its way. Location-origin returns leave their location here. */
  async dispatch(eid: string, actor: AuthUser, id: string) {
    return this.tx.run(async (session) => {
      const r = await this.returns.findOne({ _id: oid(id), enterpriseId: oid(eid) }).session(session ?? null);
      if (!r) throw new NotFoundException('Return not found');
      if (r.status !== 'approved') throw new BadRequestException('Approve the return first');
      if (!eq(r.requestedBy, actor.sub) && !actor.permissions.has('inventory.issue')) throw new ForbiddenException('Only the person who raised the return can dispatch it');
      if (r.fromLocationId) {
        const { unitCost } = await this.engine.decrease(eid, { itemId: r.itemId, locationId: r.fromLocationId, qty: r.qty, type: 'return_out', refType: 'return', refId: r._id, projectId: r.projectId, userId: actor.sub, note: `Return #${r.number}` }, session);
        r.unitCost = unitCost;
      }
      r.status = 'dispatched';
      r.dispatchedAt = new Date();
      await r.save({ session: session ?? undefined });
      await this.notifications.notifyPermission(eid, 'inventory.issue', { type: 'inventory.return_dispatched', title: `Return #${r.number} on its way`, body: `${r.qty} ${r.unit} ${r.itemName}`, link: '/inventory/requests?tab=returns' }, actor.sub);
      return r;
    });
  }

  /** Receiving end confirms. For work-origin returns this reverses the deliverable's cost at ITS OWN average issue cost. */
  async receive(eid: string, actor: AuthUser, id: string) {
    return this.tx.run(async (session) => {
      const r = await this.returns.findOne({ _id: oid(id), enterpriseId: oid(eid) }).session(session ?? null);
      if (!r) throw new NotFoundException('Return not found');
      if (r.status !== 'dispatched') throw new BadRequestException('The return has not been dispatched yet');
      let unitCost = r.unitCost ?? 0;
      if (r.deliverableId) {
        unitCost = await this.engine.deliverableAvgIssueCost(oid(eid), r.deliverableId, r.itemId, session);
        await this.projectsSvc.bookCost(eid, { deliverableId: r.deliverableId }, { material: -r.qty * unitCost }, session);
      }
      if (r.returnTo === 'store' && r.toLocationId) {
        await this.engine.increase(eid, { itemId: r.itemId, locationId: r.toLocationId, qty: r.qty, type: 'return_in', refType: 'return', refId: r._id, projectId: r.projectId, deliverableId: r.deliverableId, userId: actor.sub, note: `Return #${r.number}` }, unitCost, session);
      }
      r.status = 'received';
      r.receivedBy = oid(actor.sub);
      r.receivedAt = new Date();
      r.unitCost = unitCost;
      await r.save({ session: session ?? undefined });
      await this.notifications.notify(eid, [r.requestedBy], { type: 'inventory.return_received', title: `Return #${r.number} received`, body: r.returnTo === 'store' ? 'Credited back to stock' : 'Accepted by the vendor', link: '/inventory/requests?tab=returns' });
      this.audit.record(actor, 'inventory.return_received', 'stock_return', r._id, { number: r.number });
      return r;
    });
  }

  async list(eid: string, actor: AuthUser, q: { status?: string; mine?: boolean; deliverableId?: string; page?: number; limit?: number }) {
    const filter: any = { enterpriseId: oid(eid) };
    if (q.status) filter.status = q.status;
    if (q.deliverableId) filter.deliverableId = oid(q.deliverableId);
    if (q.mine || (!actor.permissions.has('inventory.approve') && !actor.permissions.has('inventory.issue'))) filter.requestedBy = oid(actor.sub);
    const page = q.page ?? 1;
    const limit = Math.min(q.limit ?? 30, 100);
    const [items, total] = await Promise.all([this.returns.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(), this.returns.countDocuments(filter)]);
    const people = await this.users.refs(items.map((i) => i.requestedBy));
    const locs = new Map((await this.locations.find({ enterpriseId: oid(eid) }).select('name').lean()).map((l) => [String(l._id), l.name]));
    return { items: items.map((r: any) => ({ ...r, id: String(r._id), _id: undefined, requestedByUser: people.get(String(r.requestedBy)) ?? null, fromName: r.fromLocationId ? locs.get(String(r.fromLocationId)) : null, toName: r.toLocationId ? locs.get(String(r.toLocationId)) : null })), total, page, limit };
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
    private readonly projectsSvc: ProjectsService,
    private readonly returnsSvc: ReturnsService,
    private readonly counters: CounterService,
    private readonly tx: TxService,
    private readonly notifications: NotificationsService,
    private readonly users: UsersService,
    private readonly audit: AuditService,
  ) {}

  async create(eid: string, actor: AuthUser, dto: { itemId: string; locationId?: string; kind: 'increase' | 'decrease' | 'wastage'; qty: number; unitCost?: number; reason: string; deliverableId?: string }) {
    const item = await this.items.findOne({ _id: oid(dto.itemId), enterpriseId: oid(eid) }).lean();
    if (!item) throw new NotFoundException('Item not found');
    let locationId = dto.locationId;
    if (!locationId) {
      const def = await this.locations.findOne({ enterpriseId: oid(eid), isDefault: true }).lean();
      locationId = def ? String(def._id) : undefined;
    }
    if (!locationId || !(await this.locations.exists({ _id: oid(locationId), enterpriseId: oid(eid) }))) throw new BadRequestException('Choose a location');
    if (dto.kind === 'wastage' && dto.deliverableId) {
      const held = await this.returnsSvc.heldByDeliverable(eid, dto.deliverableId, dto.itemId);
      if (dto.qty > held + 1e-9) throw new BadRequestException(`That deliverable only holds ${held} ${item.unit} of ${item.name}`);
    } else if (dto.kind !== 'increase') {
      const avail = await this.engine.available(dto.itemId, locationId);
      if (dto.qty > avail + 1e-9) throw new BadRequestException(`Only ${avail} ${item.unit} in stock at that location`);
    }
    await this.projectsSvc.resolveTarget(eid, dto.deliverableId, undefined);
    const number = await this.counters.next(oid(eid), 'STOCK_ADJUSTMENT');
    const a = await this.adj.create({ enterpriseId: oid(eid), number, itemId: item._id, itemName: item.name, locationId: oid(locationId), kind: dto.kind, qty: dto.qty, unitCost: dto.unitCost ?? null, reason: dto.reason, deliverableId: dto.deliverableId ? oid(dto.deliverableId) : null, requestedBy: oid(actor.sub), status: 'pending' });
    await this.notifications.notifyPermission(eid, 'inventory.adjust_approve', { type: 'inventory.adjustment_requested', title: `${dto.kind === 'wastage' ? 'Wastage' : 'Stock adjustment'} #${number} needs approval`, body: `${dto.qty} ${item.unit} ${item.name} · ${dto.reason}`, link: '/inventory/requests?tab=adjustments' }, actor.sub);
    return a;
  }

  async decide(eid: string, actor: AuthUser, id: string, approve: boolean, reason?: string) {
    return this.tx.run(async (session) => {
      const a = await this.adj.findOne({ _id: oid(id), enterpriseId: oid(eid) }).session(session ?? null);
      if (!a) throw new NotFoundException('Adjustment not found');
      if (a.status !== 'pending') throw new BadRequestException('Already actioned');
      a.decidedBy = oid(actor.sub);
      a.decidedAt = new Date();
      if (!approve) {
        a.status = 'rejected';
        a.rejectionReason = reason;
      } else {
        a.status = 'approved';
        if (a.kind === 'increase') {
          const bal = await this.balances.findOne({ itemId: a.itemId, locationId: a.locationId }).lean();
          const cost = a.unitCost ?? bal?.avgCost ?? 0;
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
    await a.save();
    return a;
  }

  async list(eid: string, actor: AuthUser, q: { status?: string; page?: number; limit?: number }) {
    const filter: any = { enterpriseId: oid(eid) };
    if (q.status) filter.status = q.status;
    if (!actor.permissions.has('inventory.adjust_approve')) filter.requestedBy = oid(actor.sub);
    const page = q.page ?? 1;
    const limit = Math.min(q.limit ?? 30, 100);
    const [items, total] = await Promise.all([this.adj.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(), this.adj.countDocuments(filter)]);
    const people = await this.users.refs(items.map((i) => i.requestedBy));
    const locs = new Map((await this.locations.find({ enterpriseId: oid(eid) }).select('name').lean()).map((l) => [String(l._id), l.name]));
    return { items: items.map((r: any) => ({ ...r, id: String(r._id), _id: undefined, requestedByUser: people.get(String(r.requestedBy)) ?? null, locationName: locs.get(String(r.locationId)) })), total, page, limit };
  }
}

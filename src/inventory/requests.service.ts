import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import { AuthUser } from '../common/decorators';
import { eq, oid } from '../common/db/objectid';
import { CounterService } from '../common/counter.service';
import { TxService } from '../common/tx.service';
import { r4 } from '../common/utils/num';
import { escapeRegex } from '../common/utils/pagination';
import { historyEntry } from '../common/history';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { UsersService } from '../org/users.service';
import { Deliverable, Project } from '../projects/projects.schemas';
import { ProjectsService } from '../projects/projects.service';
import { CatalogService } from './catalog.service';
import { PlantsService } from './plants.service';
import { Bom, InventoryItem, MaterialRequest, Movement, RequestLine } from './inventory.schemas';
import { StockEngine } from './stock.engine';
import { ProductionOrder } from '../products/products.schemas';
import { openProductionOrder } from '../products/production-target';

type LineCounters = Pick<RequestLine, 'approvedQty' | 'providedQty' | 'directQty' | 'purchaseRequestedQty' | 'receivedQty'> & { closedQty?: number };

/** What the line still has to deliver in total: the approved quantity less any balance closed as not needed. */
export const lineTarget = (l: Pick<LineCounters, 'approvedQty' | 'closedQty'>) => (l.approvedQty ?? 0) - (l.closedQty ?? 0);

/** Approved balance that is neither fulfilled nor out for purchase - what "close balance" may close. */
export const closableQty = (l: LineCounters) => r4(Math.max(0, lineTarget(l) - l.providedQty - l.directQty - l.purchaseRequestedQty));

export function lineStatus(l: LineCounters): string {
  if (l.approvedQty === null || l.approvedQty === undefined) return 'pending';
  if (l.approvedQty === 0) return 'cancelled';
  const target = lineTarget(l);
  const fulfilled = l.providedQty + l.directQty;
  if (target <= 1e-9 && fulfilled <= 1e-9) return 'closed';
  if (l.receivedQty >= target - 1e-9) return 'fully_received';
  if (l.receivedQty > 0) return 'partially_received';
  if (fulfilled >= target - 1e-9) return 'fully_provided';
  if (fulfilled > 0) return 'partially_provided';
  if (l.purchaseRequestedQty > 0) return 'awaiting_purchase';
  return 'approved';
}

@Injectable()
export class RequestsService {
  constructor(
    @InjectModel(MaterialRequest.name) readonly requests: Model<MaterialRequest>,
    @InjectModel(Movement.name) readonly movements: Model<Movement>,
    @InjectModel(InventoryItem.name) private readonly items: Model<InventoryItem>,
    @InjectModel(Bom.name) private readonly boms: Model<Bom>,
    @InjectModel(Deliverable.name) private readonly deliverables: Model<Deliverable>,
    @InjectModel(Project.name) private readonly projects: Model<Project>,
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
  ) {}

  /** The plant head is told about new requests; with no head set, everyone who approves anywhere is. */
  private async tellApprover(eid: string, plantId: Types.ObjectId | null | undefined, n: { type: string; title: string; body?: string; link: string }, except: string) {
    const p = plantId ? await this.plants.plantOrFail(eid, plantId).catch(() => null) : null;
    if (p?.headId && !eq(p.headId, except)) await this.notifications.notify(eid, [p.headId], n);
    else await this.notifications.notifyPermission(eid, 'inventory.approve', n, except);
  }
  /** The managers of these stores are told; stores without one fall back to everyone who issues anywhere. */
  private async tellStores(eid: string, storeIds: Array<Types.ObjectId | null | undefined>, n: { type: string; title: string; body?: string; link: string }, except: string) {
    const ids = [...new Set(storeIds.filter(Boolean).map(String))];
    const managers: string[] = [];
    let orphan = !ids.length;
    for (const id of ids) {
      const st = await this.plants.storeOrFail(eid, id, false).catch(() => null);
      if (st?.managerId) managers.push(String(st.managerId));
      else orphan = true;
    }
    if (managers.length) await this.notifications.notify(eid, managers.filter((m) => m !== except), n);
    if (orphan) await this.notifications.notifyPermission(eid, 'inventory.issue', n, except);
  }

  // ---------------------------------------------------------------- create / approve

  /**
   * Furniture rule: material is always requested against a deliverable - or a production order (products) - and only its
   * production in-charge may request it.
   */
  async create(eid: string, actor: AuthUser, dto: { deliverableId?: string; productionOrderId?: string; lines: Array<{ itemId: string; qty: number; note?: string; storeId?: string }>; notes?: string; neededBy?: string }) {
    if (dto.deliverableId && dto.productionOrderId) throw new BadRequestException('Material is for a deliverable or a production order, not both');
    let target: { projectId: Types.ObjectId | null; deliverableId: Types.ObjectId | null; productionOrderId: Types.ObjectId | null; projectName?: string; deliverableName?: string; productionLabel?: string; forName: string; plantId: any };
    if (dto.productionOrderId) {
      const o = await openProductionOrder(this.productionOrders, eid, dto.productionOrderId, actor, { inchargeOnly: true, what: 'request its material' });
      target = { projectId: null, deliverableId: null, productionOrderId: o._id, productionLabel: o.label, forName: o.label, plantId: o.plantId };
    } else {
      if (!dto.deliverableId) throw new BadRequestException('Choose the deliverable or production order this material is for');
      const t = await this.projectsSvc.resolveTarget(eid, dto.deliverableId, undefined);
      if (!t.deliverable || !t.projectId) throw new NotFoundException('Deliverable not found');
      if ((t.deliverable as any).kind !== 'furniture') throw new BadRequestException('Material can only be requested for factory deliverables');
      if (!eq(t.deliverable.ownerId, actor.sub)) throw new ForbiddenException('You can only request material for a deliverable you are the production in-charge of');
      target = { projectId: t.projectId as Types.ObjectId, deliverableId: t.deliverableId as Types.ObjectId, productionOrderId: null, projectName: t.project?.name, deliverableName: t.deliverable.name, forName: t.deliverable.name, plantId: (t.deliverable as any).plantId };
    }
    const plantId = target.plantId ?? (await this.plants.onlyPlant(eid));
    if (!plantId) throw new BadRequestException('Set the plant producing this deliverable first');
    // each line names the store it comes from (any store, in any plant); by default the plant's primary store
    const fallback = await this.plants.defaultStoreFor(eid, plantId);
    const storeOf = new Map<string, Types.ObjectId>();
    for (const l of dto.lines) storeOf.set(l.itemId, l.storeId ? (await this.plants.storeOrFail(eid, l.storeId))._id : fallback._id);

    const ids = dto.lines.map((l) => l.itemId);
    if (new Set(ids).size !== ids.length) throw new BadRequestException('Each item can appear only once per request');
    const items = await this.items.find({ _id: { $in: ids.map(oid) }, enterpriseId: oid(eid), active: true }).lean();
    if (items.length !== ids.length) throw new BadRequestException('One or more items were not found');
    const product = items.find((i) => i.isProduct);
    if (product) throw new BadRequestException(`${product.name} is a finished product, not material`);
    // tools are handed out against deliverables only
    const tool = target.productionOrderId ? items.find((i) => i.isTool) : null;
    if (tool) throw new BadRequestException(`${tool.name} is a returnable tool - tools are not issued to production orders`);
    const byId = new Map(items.map((i) => [String(i._id), i]));

    const number = await this.counters.next(oid(eid), 'MATERIAL_REQUEST');
    const req = await this.requests.create({
      enterpriseId: oid(eid), number, projectId: target.projectId, deliverableId: target.deliverableId, productionOrderId: target.productionOrderId, productionLabel: target.productionLabel,
      plantId: oid(plantId), projectName: target.projectName, deliverableName: target.deliverableName,
      destination: { kind: 'work', locationId: null }, requestedBy: oid(actor.sub), notes: dto.notes, neededBy: dto.neededBy,
      lines: dto.lines.map((l) => ({ itemId: oid(l.itemId), itemName: byId.get(l.itemId)!.name, unit: byId.get(l.itemId)!.unit, isTool: !!byId.get(l.itemId)!.isTool, requestedQty: l.qty, storeId: storeOf.get(l.itemId), note: l.note, status: 'pending' })),
      history: [historyEntry(actor, 'created', `Requested ${dto.lines.length} item${dto.lines.length === 1 ? '' : 's'} for ${target.forName}`, dto.notes, { needed: dto.neededBy })],
    });
    await this.tellApprover(eid, oid(plantId), { type: 'inventory.request_created', title: `Material request #${number} needs approval`, body: `${actor.name} · ${target.forName}`, link: `/inventory/requests/${req._id}` }, actor.sub);
    this.audit.record(actor, 'inventory.request_created', 'material_request', req._id, { number });
    return req;
  }

  async createFromBom(eid: string, actor: AuthUser, deliverableId: string) {
    const d = await this.deliverables.findOne({ _id: oid(deliverableId), enterpriseId: oid(eid) }).lean();
    if (!d) throw new NotFoundException('Deliverable not found');
    if (!d.bomId) throw new BadRequestException('This deliverable has no bill of materials assigned');
    if (!d.bomQuantity) throw new BadRequestException('Set the BOM quantity on the deliverable first');
    const bom = await this.boms.findOne({ _id: d.bomId, enterpriseId: oid(eid) }).lean();
    if (!bom?.lines.length) throw new BadRequestException('The BOM is empty');
    return this.create(eid, actor, { deliverableId, lines: bom.lines.map((l) => ({ itemId: String(l.itemId), qty: r4(l.qtyPerUnit * d.bomQuantity!) })), notes: `Generated from BOM "${bom.name}" × ${d.bomQuantity}` });
  }

  /** A production order's material from its bill of materials × the pieces still to make. */
  async createFromBomForOrder(eid: string, actor: AuthUser, productionOrderId: string) {
    const o = await openProductionOrder(this.productionOrders, eid, productionOrderId, actor, { inchargeOnly: true, what: 'request its material' });
    if (!o.bomId) throw new BadRequestException(`${o.label} has no bill of materials - set one on the product or variant, or request the items by hand`);
    const bom = await this.boms.findOne({ _id: o.bomId, enterpriseId: oid(eid) }).lean();
    if (!bom?.lines.length) throw new BadRequestException('The bill of materials is empty');
    return this.create(eid, actor, { productionOrderId, lines: bom.lines.map((l) => ({ itemId: String(l.itemId), qty: r4(l.qtyPerUnit * o.qty) })), notes: `Generated from BOM "${bom.name}" × ${o.qty}` });
  }

  private async load(eid: string, id: string, session?: ClientSession) {
    const r = await this.requests.findOne({ _id: oid(id), enterpriseId: oid(eid) }).session(session ?? null);
    if (!r) throw new NotFoundException('Request not found');
    return r;
  }

  async cancel(eid: string, actor: AuthUser, id: string) {
    const r = await this.load(eid, id);
    if (!eq(r.requestedBy, actor.sub)) throw new ForbiddenException('Only the requester can cancel');
    if (r.status !== 'pending') throw new BadRequestException('Only a request awaiting approval can be cancelled');
    r.status = 'cancelled';
    r.cancelledBy = oid(actor.sub);
    r.cancelledAt = new Date();
    r.lines.forEach((l) => (l.status = 'cancelled'));
    r.history.push(historyEntry(actor, 'cancelled', 'Cancelled by the requester'));
    await r.save();
    return r;
  }

  async approve(eid: string, actor: AuthUser, id: string, lines: Array<{ lineId: string; approvedQty: number; storeId?: string }>) {
    const r = await this.load(eid, id);
    if (r.status !== 'pending') throw new BadRequestException('This request has already been actioned');
    await this.plants.assertApprover(eid, actor, 'inventory.approve', r.plantId, 'approve material requests of this plant');
    if (eq(r.requestedBy, actor.sub) && !actor.permissions.has('inventory.approve')) throw new ForbiddenException('You raised this request, so someone else has to approve it');
    // the approver may send a line to another store
    const moved: string[] = [];
    for (const x of lines) {
      if (!x.storeId) continue;
      const l = r.lines.find((y) => String(y._id) === x.lineId);
      if (!l || eq(l.storeId, x.storeId)) continue;
      const st = await this.plants.storeOrFail(eid, x.storeId);
      l.storeId = st._id;
      moved.push(`${l.itemName} → ${st.name}`);
    }
    const m = new Map(lines.map((l) => [l.lineId, l.approvedQty]));
    if (r.lines.some((l) => !m.has(String(l._id)))) throw new BadRequestException('Give an approved quantity for every line (0 to decline a line)');
    for (const l of r.lines) {
      const q = m.get(String(l._id))!;
      if (q < 0 || q > l.requestedQty + 1e-9) throw new BadRequestException(`Approved quantity for ${l.itemName} must be between 0 and ${l.requestedQty}`);
      l.approvedQty = q;
      l.status = lineStatus(l);
    }
    r.status = r.lines.every((l) => l.approvedQty === 0) ? 'rejected' : 'approved';
    r.decidedBy = oid(actor.sub);
    r.decidedAt = new Date();
    const cut = r.lines.filter((l) => (l.approvedQty ?? 0) < l.requestedQty - 1e-9);
    r.history.push(historyEntry(actor, r.status === 'rejected' ? 'rejected' : 'approved', r.status === 'rejected' ? 'Rejected - every line was set to 0' : cut.length || moved.length ? `Approved with changes (${[cut.length && `${cut.length} line${cut.length === 1 ? '' : 's'} reduced`, moved.length && `store changed: ${moved.join(', ')}`].filter(Boolean).join('; ')})` : 'Approved as requested', undefined, { lines: r.lines.map((l) => ({ item: l.itemName, requested: l.requestedQty, approved: l.approvedQty, unit: l.unit })) }));
    await r.save();
    await this.notifications.notify(eid, [r.requestedBy], { type: `inventory.request_${r.status}`, title: `Material request #${r.number} ${r.status}`, body: r.productionLabel ?? r.deliverableName ?? r.projectName, link: `/inventory/requests/${r._id}`, email: true });
    if (r.status === 'approved') await this.tellStores(eid, r.lines.filter((l) => (l.approvedQty ?? 0) > 0).map((l) => l.storeId), { type: 'inventory.request_approved', title: `Request #${r.number} approved - ready to fulfil`, body: `${r.lines.length} line(s) · ${r.productionLabel ?? r.deliverableName ?? r.projectName ?? ''}`, link: `/inventory/requests/${r._id}` }, actor.sub);
    this.audit.record(actor, 'inventory.request_approved', 'material_request', r._id, { number: r.number });
    return r;
  }

  async reject(eid: string, actor: AuthUser, id: string, reason?: string) {
    const r = await this.load(eid, id);
    if (r.status !== 'pending') throw new BadRequestException('This request has already been actioned');
    await this.plants.assertApprover(eid, actor, 'inventory.approve', r.plantId, 'reject material requests of this plant');
    r.status = 'rejected';
    r.rejectionReason = reason;
    r.decidedBy = oid(actor.sub);
    r.decidedAt = new Date();
    r.lines.forEach((l) => ((l.approvedQty = 0), (l.status = 'cancelled')));
    r.history.push(historyEntry(actor, 'rejected', 'Rejected', reason));
    await r.save();
    await this.notifications.notify(eid, [r.requestedBy], { type: 'inventory.request_rejected', title: `Material request #${r.number} rejected`, body: reason, link: `/inventory/requests/${r._id}`, email: true });
    return r;
  }

  // ---------------------------------------------------------------- fulfilment

  /** Re-derives the computed fields of one line from its current counters. */
  async refreshLine(requestId: Types.ObjectId, lineId: Types.ObjectId, session?: ClientSession) {
    const r = await this.requests.findById(requestId).session(session ?? null);
    const l = r?.lines.find((x) => eq(x._id, lineId));
    if (!r || !l) return;
    const fulfilled = l.providedQty + l.directQty;
    const clamp = Math.max(0, Math.min(l.purchaseRequestedQty, lineTarget(l) - fulfilled));
    await this.requests.updateOne({ _id: requestId, 'lines._id': lineId }, { $set: { 'lines.$.purchaseRequestedQty': r4(clamp), 'lines.$.status': lineStatus({ approvedQty: l.approvedQty, closedQty: l.closedQty, providedQty: l.providedQty, directQty: l.directQty, receivedQty: l.receivedQty, purchaseRequestedQty: clamp }) } }, { session });
  }

  /** Store keeper issues stock to the requester. Cost is locked in at the store's average at this moment and booked to the deliverable. */
  async provide(eid: string, actor: AuthUser, requestId: string, lineId: string, dto: { qty: number }) {
    return this.tx.run(async (session) => {
      const r = await this.load(eid, requestId, session);
      if (r.status !== 'approved') throw new BadRequestException('This request is not approved');
      const line = r.lines.find((l) => String(l._id) === lineId);
      if (!line) throw new NotFoundException('Line not found');
      if (line.approvedQty === null || line.approvedQty === undefined) throw new BadRequestException('This line has no approved quantity');
      if (r.productionOrderId) await openProductionOrder(this.productionOrders, eid, String(r.productionOrderId));
      // a returnable tool goes out on the deliverable's account but at no cost to it, and comes back through a return
      const isTool = !!(await this.items.findById(line.itemId).select('isTool').session(session ?? null).lean())?.isTool;
      // capacity is approved - closed - provided; "out for purchase" is only a tracker and never blocks issuing what is on the shelf
      const remaining = lineTarget(line) - line.providedQty;
      if (dto.qty > remaining + 1e-9) throw new BadRequestException(`Cannot provide more than the remaining unfulfilled quantity (${r4(remaining)})`);

      const store = line.storeId ? await this.plants.storeOrFail(eid, line.storeId) : await this.plants.defaultStoreFor(eid, r.plantId);
      await this.plants.assertStoreHand(eid, actor, 'inventory.issue', store._id, 'issue from this store');
      const { unitCost } = await this.engine.decrease(
        eid,
        { itemId: line.itemId, locationId: store._id, qty: dto.qty, type: isTool ? 'tool_issue' : 'issue', refType: 'request_line', refId: line._id, projectId: r.projectId, deliverableId: r.deliverableId, productionOrderId: r.productionOrderId, plantId: r.plantId, userId: actor.sub, note: `Request #${r.number}` },
        session,
      );
      if (!isTool) await this.projectsSvc.bookCost(eid, { deliverableId: r.deliverableId, projectId: r.projectId, productionOrderId: r.productionOrderId }, { material: dto.qty * unitCost }, session);
      if (r.productionOrderId) await this.productionOrders.updateOne({ _id: r.productionOrderId, status: 'planned' }, { $set: { status: 'in_progress' } }, { session });
      const [mv] = await this.movements.create(
        [{ enterpriseId: oid(eid), type: 'issue', itemId: line.itemId, qty: dto.qty, unitCost, fromLocationId: store._id, toLocationId: null, projectId: r.projectId ?? null, deliverableId: r.deliverableId ?? null, productionOrderId: r.productionOrderId ?? null, plantId: r.plantId ?? null, sourceType: 'request_line', requestId: r._id, lineId: line._id, sourceId: line._id, status: 'dispatched', dispatchedBy: oid(actor.sub), dispatchedAt: new Date() }],
        { session },
      );
      await this.requests.updateOne({ _id: r._id, 'lines._id': line._id }, { $inc: { 'lines.$.providedQty': dto.qty }, $push: { history: historyEntry(actor, 'dispatched', `Issued ${dto.qty} ${line.unit} of ${line.itemName}${isTool ? ' (tool - to be returned)' : ''} from ${store.name}`, undefined, { item: line.itemName, qty: dto.qty, unit: line.unit, unitCost, value: dto.qty * unitCost, movementId: String(mv._id), tool: isTool || undefined }) } }, { session });
      await this.refreshLine(r._id, line._id, session);
      await this.notifications.notify(eid, [r.requestedBy], { type: 'inventory.dispatched', title: `${line.itemName} ready for pickup`, body: `${dto.qty} ${line.unit} dispatched for request #${r.number} - please confirm when you receive it`, link: `/inventory/requests/${r._id}` });
      this.audit.record(actor, 'inventory.provided', 'material_request', r._id, { number: r.number, item: line.itemName, qty: dto.qty });
      return mv;
    });
  }

  /**
   * Hands a returnable tool straight to a person for a deliverable, with no material request. Whoever issues for the store
   * does it; the tool goes out at no cost to the deliverable, and only the named person can accept it.
   */
  async allocateTool(eid: string, actor: AuthUser, dto: { deliverableId: string; itemId: string; qty: number; receiverId: string; storeId?: string; comment?: string }) {
    return this.tx.run(async (session) => {
      const item = await this.items.findOne({ _id: oid(dto.itemId), enterpriseId: oid(eid) }).session(session ?? null).lean();
      if (!item) throw new NotFoundException('Item not found');
      if (!item.isTool) throw new BadRequestException(`${item.name} is not a returnable tool - mark it as a tool in the catalog first`);
      const t = await this.projectsSvc.resolveTarget(eid, dto.deliverableId, undefined);
      if (!t.deliverable) throw new NotFoundException('Deliverable not found');
      if ((t.deliverable as any).kind !== 'furniture') throw new BadRequestException('Tools can only be allocated to factory deliverables');
      if (!(await this.users.isActive(eid, dto.receiverId))) throw new BadRequestException('The person receiving the tool is not an active user');
      const plantId = (t.deliverable as any).plantId ?? (await this.plants.onlyPlant(eid)) ?? null;
      const store = dto.storeId ? await this.plants.storeOrFail(eid, dto.storeId) : await this.plants.defaultStoreFor(eid, plantId);
      await this.plants.assertStoreHand(eid, actor, 'inventory.issue', store._id, 'allocate tools from this store');
      const comment = dto.comment?.trim() || undefined;
      const { unitCost } = await this.engine.decrease(
        eid,
        { itemId: item._id, locationId: store._id, qty: dto.qty, type: 'tool_issue', refType: 'tool_allocation', refId: item._id, projectId: t.projectId, deliverableId: t.deliverableId, plantId: plantId ? oid(plantId) : null, userId: actor.sub, note: comment ? `Allocated: ${comment}` : 'Allocated to a deliverable' },
        session,
      );
      const [mv] = await this.movements.create(
        [{ enterpriseId: oid(eid), type: 'issue', itemId: item._id, qty: dto.qty, unitCost, fromLocationId: store._id, toLocationId: null, projectId: t.projectId ?? null, deliverableId: t.deliverableId ?? null, plantId: plantId ? oid(plantId) : null, sourceType: 'tool_allocation', status: 'dispatched', dispatchedBy: oid(actor.sub), dispatchedAt: new Date(), toUserId: oid(dto.receiverId), note: comment }],
        { session },
      );
      await this.notifications.notify(eid, [oid(dto.receiverId)], { type: 'inventory.tool_allocated', title: `${item.name} allocated to you`, body: `${dto.qty} ${item.unit} for ${t.deliverable.name}${t.project ? ` · ${t.project.name}` : ''}${comment ? ` - ${comment}` : ''}. Please confirm when you receive it.`, link: '/inventory/tools?tab=allocations' });
      this.audit.record(actor, 'inventory.tool_allocated', 'goods_movement', mv._id, { item: item.name, qty: dto.qty, deliverableId: dto.deliverableId, receiverId: dto.receiverId });
      return mv;
    });
  }

  /** The requester closes the loop on dispatched stock; a directly allocated tool is accepted by the person it was handed to. */
  async receive(eid: string, actor: AuthUser, movementId: string, comment?: string) {
    return this.tx.run(async (session) => {
      const mv = await this.movements.findOne({ _id: oid(movementId), enterpriseId: oid(eid), type: 'issue' }).session(session ?? null);
      if (!mv) throw new NotFoundException('Movement not found');
      if (mv.status !== 'dispatched') throw new BadRequestException('This movement is not awaiting receipt');
      const req = mv.requestId ? await this.requests.findById(mv.requestId).session(session ?? null) : null;
      if (mv.requestId) {
        if (!req || !eq(req.requestedBy, actor.sub)) throw new ForbiddenException('Only the original requester can mark this received');
      } else if (!mv.toUserId || !eq(mv.toUserId, actor.sub)) throw new ForbiddenException('Only the person this was allocated to can mark it received');

      const claimed = await this.movements.findOneAndUpdate({ _id: mv._id, status: 'dispatched' }, { status: 'received', receivedBy: oid(actor.sub), receivedAt: new Date(), ...(comment?.trim() ? { receiveComment: comment.trim() } : {}) }, { new: true, session });
      if (!claimed) throw new BadRequestException('Already received');
      if (req) {
        const rl = req.lines.find((l) => eq(l._id, mv.lineId));
        await this.requests.updateOne({ _id: mv.requestId, 'lines._id': mv.lineId }, { $inc: { 'lines.$.receivedQty': mv.qty }, $push: { history: historyEntry(actor, 'received', `Received ${mv.qty} ${rl?.unit ?? ''} of ${rl?.itemName ?? 'material'}`.replace('  ', ' '), comment?.trim() || undefined, { item: rl?.itemName, qty: mv.qty, movementId: String(mv._id) }) } }, { session });
        await this.refreshLine(mv.requestId!, mv.lineId!, session);
      } else {
        await this.notifications.notify(eid, [mv.dispatchedBy!], { type: 'inventory.tool_received', title: 'Tool accepted', body: `${mv.qty} accepted${comment?.trim() ? ` - ${comment.trim()}` : ''}`, link: '/inventory/tools?tab=allocations' });
      }
      this.audit.record(actor, 'inventory.received', 'goods_movement', mv._id, { qty: mv.qty });
      return claimed;
    });
  }

  /** Tools allocated straight to a deliverable: who sent them, who has to accept, and the comments on both sides. */
  async allocations(eid: string, actor: AuthUser, q: { projectId?: string; deliverableId?: string } = {}) {
    const filter: any = { enterpriseId: oid(eid), type: 'issue', sourceType: 'tool_allocation' };
    if (q.projectId) filter.projectId = oid(q.projectId);
    if (q.deliverableId) filter.deliverableId = oid(q.deliverableId);
    const sees = ['inventory.view', 'inventory.issue', 'inventory.approve', 'inventory.plant_head', 'inventory.store_manager'].some((p) => actor.permissions.has(p));
    if (!sees) filter.$or = [{ toUserId: oid(actor.sub) }, { dispatchedBy: oid(actor.sub) }];
    const mvs = await this.movements.find(filter).sort({ dispatchedAt: -1 }).limit(300).lean();
    const [items, dels, projs] = await Promise.all([
      this.items.find({ _id: { $in: mvs.map((m) => m.itemId) } }).select('name unit').lean(),
      this.deliverables.find({ _id: { $in: mvs.map((m) => m.deliverableId).filter(Boolean) } }).select('name').lean(),
      this.projects.find({ _id: { $in: mvs.map((m) => m.projectId).filter(Boolean) } }).select('name').lean(),
    ]);
    const im = new Map(items.map((i: any) => [String(i._id), i])), dm = new Map(dels.map((d: any) => [String(d._id), d.name])), pm = new Map(projs.map((p: any) => [String(p._id), p.name]));
    const people = await this.users.refs(mvs.flatMap((m) => [m.dispatchedBy, m.toUserId, m.receivedBy]));
    const { storeName } = await this.plants.names(eid);
    const nm = (x: any) => (x ? people.get(String(x))?.name ?? null : null);
    return mvs.map((m: any) => ({
      id: String(m._id), itemId: String(m.itemId), itemName: im.get(String(m.itemId))?.name, unit: im.get(String(m.itemId))?.unit, qty: m.qty, status: m.status,
      projectName: m.projectId ? pm.get(String(m.projectId)) ?? null : null, deliverableName: m.deliverableId ? dm.get(String(m.deliverableId)) ?? null : null, storeName: m.fromLocationId ? storeName.get(String(m.fromLocationId)) ?? null : null,
      allocatedBy: nm(m.dispatchedBy), allocatedAt: m.dispatchedAt, comment: m.note ?? null, receiverId: m.toUserId ? String(m.toUserId) : null, receiverName: nm(m.toUserId),
      receivedByName: nm(m.receivedBy), receivedAt: m.receivedAt ?? null, receiveComment: m.receiveComment ?? null, canReceive: m.status === 'dispatched' && eq(m.toUserId, actor.sub),
    }));
  }

  /**
   * The requester (or the store) no longer needs the approved balance that has not been issued: close it so the store
   * stops owing it. Quantity already out for purchase stays open - procurement cancels that purchase line first, which
   * hands it back here. Stock and cost are untouched (nothing closed was ever issued). Without a lineId every line is closed.
   */
  async closeBalance(eid: string, actor: AuthUser, requestId: string, lineId: string | null, reason?: string) {
    return this.tx.run(async (session) => {
      const r = await this.load(eid, requestId, session);
      const isRequester = eq(r.requestedBy, actor.sub);
      const lineStores = (lineId ? r.lines.filter((l) => String(l._id) === lineId) : r.lines).map((l) => l.storeId);
      let storeSide = actor.permissions.has('inventory.issue');
      for (const st of lineStores) if (!storeSide && (await this.plants.managesStore(eid, actor, st))) storeSide = true;
      if (!isRequester && !storeSide) throw new ForbiddenException('Only the requester or the store can close a balance');
      if (r.status !== 'approved') throw new BadRequestException('Only an approved request has a balance to close');
      const targets = lineId ? r.lines.filter((l) => String(l._id) === lineId) : r.lines;
      if (lineId && !targets.length) throw new NotFoundException('Line not found');
      const closed: Array<{ item: string; qty: number; unit: string }> = [];
      for (const l of targets) {
        const qty = closableQty(l);
        if (qty <= 1e-9) continue;
        l.closedQty = r4((l.closedQty ?? 0) + qty);
        l.closedBy = oid(actor.sub);
        l.closedAt = new Date();
        l.closedReason = reason;
        l.status = lineStatus(l);
        closed.push({ item: l.itemName, qty, unit: l.unit });
      }
      if (!closed.length) {
        const onOrder = targets.reduce((s, l) => s + (l.purchaseRequestedQty || 0), 0);
        throw new BadRequestException(onOrder > 1e-9 ? `Nothing to close: the rest is on a purchase request (${r4(onOrder)}). Ask procurement to cancel it if it is not needed.` : 'Nothing left to close - everything approved has been issued');
      }
      const what = closed.map((c) => `${c.qty} ${c.unit} of ${c.item}`).join(', ');
      r.history.push(historyEntry(actor, 'balance_closed', `Closed the balance not needed: ${what}`, reason, { lines: closed }));
      await r.save({ session: session ?? undefined });
      const n = { type: 'inventory.balance_closed', title: `Request #${r.number}: balance no longer needed`, body: `${what}${reason ? ` - ${reason}` : ''}`, link: `/inventory/requests/${r._id}` };
      if (isRequester) await this.tellStores(eid, targets.map((l) => l.storeId), n, actor.sub);
      else await this.notifications.notify(eid, [r.requestedBy], n);
      this.audit.record(actor, 'inventory.balance_closed', 'material_request', r._id, { number: r.number, lines: closed });
      return r;
    });
  }

  // ---------------------------------------------------------------- hooks used by procurement

  /** Reserve part of a line's shortfall as "out for purchase". */
  async markPurchaseRequested(eid: string, requestId: string, lineId: string, qty: number, session?: ClientSession, actor?: AuthUser) {
    const r = await this.load(eid, requestId, session);
    if (r.status !== 'approved') throw new BadRequestException('This request is not approved');
    const line = r.lines.find((l) => String(l._id) === lineId);
    if (!line) throw new NotFoundException('Line not found');
    const remaining = lineTarget(line) - line.providedQty - line.directQty - line.purchaseRequestedQty;
    if (qty > remaining + 1e-9) throw new BadRequestException(`Only ${r4(remaining)} of this line is still unfulfilled`);
    await this.requests.updateOne({ _id: r._id, 'lines._id': line._id }, { $inc: { 'lines.$.purchaseRequestedQty': qty }, $push: { history: historyEntry(actor ?? null, 'purchase_requested', `Raised a purchase request for ${qty} ${line.unit} of ${line.itemName}`, undefined, { item: line.itemName, qty }) } }, { session });
    await this.refreshLine(r._id, line._id, session);
    return { request: r, line };
  }

  /** A purchase order line raised for a request has been received into the store: tell the storekeepers it can now be issued. */
  async onPurchaseReceived(eid: string, requestId: Types.ObjectId, lineId: Types.ObjectId, qty: number, actor: AuthUser, session?: ClientSession) {
    const r = await this.requests.findById(requestId).session(session ?? null);
    const line = r?.lines.find((l) => eq(l._id, lineId));
    if (!r || !line) return;
    await this.tellStores(eid, [line.storeId], { type: 'inventory.stock_arrived', title: `${line.itemName} arrived - request #${r.number} can be fulfilled`, body: `${qty} ${line.unit} received into stock`, link: `/inventory/requests/${r._id}` }, actor.sub);
    await this.requests.updateOne({ _id: r._id }, { $push: { history: historyEntry(actor, 'stock_arrived', `${qty} ${line.unit} of ${line.itemName} arrived in the store`, undefined, { item: line.itemName, qty }) } }, { session });
    await this.refreshLine(r._id, line._id, session);
  }

  // ---------------------------------------------------------------- queries

  /**
   * Who sees which requests: your own; with the blanket approve / issue permission, every request of your plants; as a
   * plant head, your plants' requests; as a store manager, requests with lines at your stores.
   */
  private async visibility(eid: string, actor: AuthUser) {
    const or: any[] = [{ requestedBy: oid(actor.sub) }];
    if (actor.permissions.has('inventory.approve') || actor.permissions.has('inventory.issue')) {
      const mine = await this.plants.visiblePlantIds(eid, actor);
      if (!mine) return {};
      or.push({ plantId: { $in: mine } });
    }
    const headed = await this.plants.headedPlantIds(eid, actor);
    if (headed.length) or.push({ plantId: { $in: headed } });
    const stores = await this.plants.managedStoreIds(eid, actor);
    if (stores.length) or.push({ 'lines.storeId': { $in: stores } });
    return { $or: or };
  }

  async list(eid: string, actor: AuthUser, q: { status?: string; mine?: boolean; projectId?: string; deliverableId?: string; productionOrderId?: string; actionable?: boolean; plantId?: string; storeId?: string; q?: string; page?: number; limit?: number }) {
    const filter: any = { enterpriseId: oid(eid), ...(await this.visibility(eid, actor)) };
    const term = q.q?.trim();
    if (term) {
      const rx = new RegExp(escapeRegex(term), 'i');
      const num = /^(?:req-?)?0*(\d+)$/i.exec(term);
      filter.$and = [{ $or: [...(num ? [{ number: +num[1] }] : []), { projectName: rx }, { deliverableName: rx }, { productionLabel: rx }, { notes: rx }, { 'lines.itemName': rx }] }];
    }
    if (q.status) filter.status = q.status;
    if (q.mine) filter.requestedBy = oid(actor.sub);
    if (q.projectId) filter.projectId = oid(q.projectId);
    if (q.deliverableId) filter.deliverableId = oid(q.deliverableId);
    if (q.productionOrderId) filter.productionOrderId = oid(q.productionOrderId);
    if (q.plantId) filter.plantId = oid(q.plantId);
    if (q.storeId) filter['lines.storeId'] = oid(q.storeId);
    if (q.actionable) {
      // approved requests with at least one line (in the chosen store) not yet fully provided — done in the query so paging and totals stay right
      filter.status = 'approved';
      const pending: any = { $gt: [{ $subtract: [{ $subtract: [{ $ifNull: ['$$l.approvedQty', 0] }, { $ifNull: ['$$l.closedQty', 0] }] }, { $add: [{ $ifNull: ['$$l.providedQty', 0] }, { $ifNull: ['$$l.directQty', 0] }] }] }, 1e-9] };
      const cond = q.storeId ? { $and: [pending, { $eq: ['$$l.storeId', oid(q.storeId)] }] } : pending;
      (filter.$and ??= []).push({ $expr: { $gt: [{ $size: { $filter: { input: '$lines', as: 'l', cond } } }, 0] } });
    }
    const page = q.page ?? 1;
    const limit = Math.min(q.limit ?? 30, 100);
    const [items, total] = await Promise.all([this.requests.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(), this.requests.countDocuments(filter)]);
    const people = await this.users.refs(items.flatMap((i: any) => [i.requestedBy, i.decidedBy]));
    const { storeName, plantName } = await this.plants.names(eid);
    return {
      items: items.map((r: any) => ({
        ...r, id: String(r._id), _id: undefined, plantName: r.plantId ? plantName.get(String(r.plantId)) ?? null : null,
        requestedByUser: people.get(String(r.requestedBy)) ?? null, decidedByName: r.decidedBy ? people.get(String(r.decidedBy))?.name ?? null : null,
        lines: r.lines.map((l: any) => ({ ...l, id: String(l._id), _id: undefined, storeName: l.storeId ? storeName.get(String(l.storeId)) ?? null : null })),
      })),
      total, page, limit,
    };
  }

  async detail(eid: string, actor: AuthUser, id: string) {
    const r = await this.load(eid, id);
    if (!(await this.requests.exists({ _id: r._id, ...(await this.visibility(eid, actor)) }))) throw new ForbiddenException();
    const mvs = await this.movements.find({ enterpriseId: oid(eid), requestId: r._id }).sort({ createdAt: 1 }).lean();
    const people = await this.users.refs([r.requestedBy, r.decidedBy, r.cancelledBy, ...mvs.flatMap((m) => [m.dispatchedBy, m.receivedBy])]);
    const { storeName, plantName } = await this.plants.names(eid);
    const nameOf = (x: any) => (x ? people.get(String(x))?.name ?? null : null);
    // what this person may do here (the screen shows only those buttons)
    const canApprove = r.status === 'pending' && (actor.permissions.has('inventory.approve') || (await this.plants.isPlantHead(eid, actor, r.plantId))) && (!eq(r.requestedBy, actor.sub) || actor.permissions.has('inventory.approve'));
    const issueLines: string[] = [];
    for (const l of r.lines) if (actor.permissions.has('inventory.issue') || (await this.plants.managesStore(eid, actor, l.storeId))) issueLines.push(String(l._id));
    const json: any = r.toJSON();
    return {
      ...json,
      plantName: r.plantId ? plantName.get(String(r.plantId)) ?? null : null,
      lines: json.lines.map((l: any) => ({ ...l, storeName: l.storeId ? storeName.get(String(l.storeId)) ?? null : null })),
      can: { approve: canApprove, issueLines },
      requestedByName: nameOf(r.requestedBy),
      decidedByName: nameOf(r.decidedBy),
      cancelledByName: nameOf(r.cancelledBy),
      movements: mvs.map((m: any) => ({ ...m, id: String(m._id), _id: undefined, dispatchedByName: nameOf(m.dispatchedBy), receivedByName: nameOf(m.receivedBy), fromName: m.fromLocationId ? storeName.get(String(m.fromLocationId)) ?? null : null, toName: m.toLocationId ? storeName.get(String(m.toLocationId)) ?? null : null })),
    };
  }

  /** Stock dispatched to me that I still have to confirm receiving. */
  async pendingReceipts(eid: string, actor: AuthUser) {
    const filter: any = { enterpriseId: oid(eid), status: 'dispatched' };
    {
      const myReqs = await this.requests.find({ enterpriseId: oid(eid), requestedBy: oid(actor.sub) }).select('_id').lean();
      filter.$or = [{ requestId: { $in: myReqs.map((x) => x._id) } }, { toUserId: oid(actor.sub) }];
    }
    const mvs = await this.movements.find(filter).sort({ dispatchedAt: 1 }).limit(200).lean();
    const items = new Map((await this.items.find({ _id: { $in: mvs.map((m) => m.itemId) } }).select('name unit').lean()).map((i) => [String(i._id), i]));
    const reqs = new Map((await this.requests.find({ _id: { $in: mvs.map((m) => m.requestId).filter(Boolean) } }).select('number deliverableName projectName productionLabel').lean()).map((r) => [String(r._id), r]));
    const dels = new Map((await this.deliverables.find({ _id: { $in: mvs.map((m) => m.deliverableId).filter(Boolean) } }).select('name').lean()).map((d: any) => [String(d._id), d.name as string]));
    return mvs.map((m: any) => ({ ...m, id: String(m._id), _id: undefined, itemName: items.get(String(m.itemId))?.name, unit: items.get(String(m.itemId))?.unit, requestNumber: reqs.get(String(m.requestId))?.number, forName: reqs.get(String(m.requestId))?.productionLabel ?? reqs.get(String(m.requestId))?.deliverableName ?? reqs.get(String(m.requestId))?.projectName ?? (m.deliverableId ? dels.get(String(m.deliverableId)) : undefined), allocated: m.sourceType === 'tool_allocation' || undefined, comment: m.note ?? undefined }));
  }
}

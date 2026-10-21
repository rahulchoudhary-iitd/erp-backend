import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import { AuthUser } from '../common/decorators';
import { eq, oid } from '../common/db/objectid';
import { CounterService } from '../common/counter.service';
import { TxService } from '../common/tx.service';
import { r4 } from '../common/utils/num';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { UsersService } from '../org/users.service';
import { Deliverable, Project } from '../projects/projects.schemas';
import { ProjectsService } from '../projects/projects.service';
import { CatalogService } from './catalog.service';
import { Bom, InventoryItem, MaterialRequest, Movement, RequestLine, StockLocation } from './inventory.schemas';
import { StockEngine } from './stock.engine';

export function lineStatus(l: Pick<RequestLine, 'approvedQty' | 'providedQty' | 'directQty' | 'purchaseRequestedQty' | 'receivedQty'>): string {
  if (l.approvedQty === null || l.approvedQty === undefined) return 'pending';
  if (l.approvedQty === 0) return 'cancelled';
  const fulfilled = l.providedQty + l.directQty;
  if (l.receivedQty >= l.approvedQty - 1e-9) return 'fully_received';
  if (l.receivedQty > 0) return 'partially_received';
  if (fulfilled >= l.approvedQty - 1e-9) return 'fully_provided';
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
    @InjectModel(StockLocation.name) private readonly locations: Model<StockLocation>,
    @InjectModel(Bom.name) private readonly boms: Model<Bom>,
    @InjectModel(Deliverable.name) private readonly deliverables: Model<Deliverable>,
    @InjectModel(Project.name) private readonly projects: Model<Project>,
    private readonly engine: StockEngine,
    private readonly catalog: CatalogService,
    private readonly projectsSvc: ProjectsService,
    private readonly counters: CounterService,
    private readonly tx: TxService,
    private readonly notifications: NotificationsService,
    private readonly users: UsersService,
    private readonly audit: AuditService,
  ) {}

  // ---------------------------------------------------------------- create / approve

  private async assertMayRequestFor(eid: string, actor: AuthUser, deliverable: any | null, project: any | null) {
    if (actor.permissions.has('inventory.approve') || actor.permissions.has('deliverables.manage')) return;
    const me = actor.sub;
    if (deliverable && (eq(deliverable.ownerId, me) || deliverable.collaboratorIds?.some((c: any) => eq(c, me)))) return;
    if (project && (eq(project.ownerId, me) || project.memberIds?.some((m: any) => eq(m, me)))) return;
    throw new ForbiddenException('You can only request material for work you own or belong to');
  }

  async create(eid: string, actor: AuthUser, dto: { projectId?: string; deliverableId?: string; destination?: { kind: 'work' | 'location'; locationId?: string }; lines: Array<{ itemId: string; qty: number; note?: string }>; notes?: string; neededBy?: string }) {
    const t = await this.projectsSvc.resolveTarget(eid, dto.deliverableId, dto.projectId);
    const destination = dto.destination ?? { kind: t.deliverableId || t.projectId ? 'work' : 'location' };
    if (destination.kind === 'work' && !t.projectId) throw new BadRequestException('Choose the project / deliverable the material is for');
    let locId: Types.ObjectId | null = null;
    if (destination.kind === 'location') {
      const loc = destination.locationId ? await this.locations.findOne({ _id: oid(destination.locationId), enterpriseId: oid(eid), active: true }) : null;
      if (!loc) throw new BadRequestException('Choose the location the material should be delivered to');
      locId = loc._id;
    }
    await this.assertMayRequestFor(eid, actor, t.deliverable, t.project);

    const ids = dto.lines.map((l) => l.itemId);
    if (new Set(ids).size !== ids.length) throw new BadRequestException('Each item can appear only once per request');
    const items = await this.items.find({ _id: { $in: ids.map(oid) }, enterpriseId: oid(eid), active: true }).lean();
    if (items.length !== ids.length) throw new BadRequestException('One or more items were not found');
    const byId = new Map(items.map((i) => [String(i._id), i]));

    const number = await this.counters.next(oid(eid), 'MATERIAL_REQUEST');
    const req = await this.requests.create({
      enterpriseId: oid(eid), number, projectId: t.projectId, deliverableId: t.deliverableId, projectName: t.project?.name, deliverableName: t.deliverable?.name,
      destination: { kind: destination.kind, locationId: locId }, requestedBy: oid(actor.sub), notes: dto.notes, neededBy: dto.neededBy,
      lines: dto.lines.map((l) => ({ itemId: oid(l.itemId), itemName: byId.get(l.itemId)!.name, unit: byId.get(l.itemId)!.unit, requestedQty: l.qty, note: l.note, status: 'pending' })),
    });
    await this.notifications.notifyPermission(eid, 'inventory.approve', { type: 'inventory.request_created', title: `Material request #${number} needs approval`, body: `${actor.name} · ${t.deliverable?.name ?? t.project?.name ?? 'stock'}`, link: `/inventory/requests/${req._id}` }, actor.sub);
    this.audit.record(actor, 'inventory.request_created', 'material_request', req._id, { number });
    return req;
  }

  async createFromBom(eid: string, actor: AuthUser, deliverableId: string, destination?: any) {
    const d = await this.deliverables.findOne({ _id: oid(deliverableId), enterpriseId: oid(eid) }).lean();
    if (!d) throw new NotFoundException('Deliverable not found');
    if (!d.bomId) throw new BadRequestException('This deliverable has no bill of materials assigned');
    if (!d.bomQuantity) throw new BadRequestException('Set the BOM quantity on the deliverable first');
    const bom = await this.boms.findOne({ _id: d.bomId, enterpriseId: oid(eid) }).lean();
    if (!bom?.lines.length) throw new BadRequestException('The BOM is empty');
    return this.create(eid, actor, { deliverableId, destination, lines: bom.lines.map((l) => ({ itemId: String(l.itemId), qty: r4(l.qtyPerUnit * d.bomQuantity!) })), notes: `Generated from BOM "${bom.name}" × ${d.bomQuantity}` });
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
    r.lines.forEach((l) => (l.status = 'cancelled'));
    await r.save();
    return r;
  }

  async approve(eid: string, actor: AuthUser, id: string, lines: Array<{ lineId: string; approvedQty: number }>) {
    const r = await this.load(eid, id);
    if (r.status !== 'pending') throw new BadRequestException('This request has already been actioned');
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
    await r.save();
    await this.notifications.notify(eid, [r.requestedBy], { type: `inventory.request_${r.status}`, title: `Material request #${r.number} ${r.status}`, body: r.deliverableName ?? r.projectName, link: `/inventory/requests/${r._id}`, email: true });
    if (r.status === 'approved') await this.notifications.notifyPermission(eid, 'inventory.issue', { type: 'inventory.request_approved', title: `Request #${r.number} approved - ready to fulfil`, body: `${r.lines.length} line(s) · ${r.deliverableName ?? r.projectName ?? ''}`, link: `/inventory/requests/${r._id}` }, actor.sub);
    this.audit.record(actor, 'inventory.request_approved', 'material_request', r._id, { number: r.number });
    return r;
  }

  async reject(eid: string, actor: AuthUser, id: string, reason?: string) {
    const r = await this.load(eid, id);
    if (r.status !== 'pending') throw new BadRequestException('This request has already been actioned');
    r.status = 'rejected';
    r.rejectionReason = reason;
    r.decidedBy = oid(actor.sub);
    r.decidedAt = new Date();
    r.lines.forEach((l) => ((l.approvedQty = 0), (l.status = 'cancelled')));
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
    const clamp = Math.max(0, Math.min(l.purchaseRequestedQty, (l.approvedQty ?? 0) - fulfilled));
    await this.requests.updateOne({ _id: requestId, 'lines._id': lineId }, { $set: { 'lines.$.purchaseRequestedQty': r4(clamp), 'lines.$.status': lineStatus({ approvedQty: l.approvedQty, providedQty: l.providedQty, directQty: l.directQty, receivedQty: l.receivedQty, purchaseRequestedQty: clamp }) } }, { session });
  }

  async provide(eid: string, actor: AuthUser, requestId: string, lineId: string, dto: { qty: number; fromLocationId?: string }) {
    return this.tx.run(async (session) => {
      const r = await this.load(eid, requestId, session);
      if (r.status !== 'approved') throw new BadRequestException('This request is not approved');
      const line = r.lines.find((l) => String(l._id) === lineId);
      if (!line) throw new NotFoundException('Line not found');
      const remaining = (line.approvedQty ?? 0) - line.providedQty - line.directQty;
      if (dto.qty > remaining + 1e-9) throw new BadRequestException(`Only ${r4(remaining)} still needs to be provided`);

      const from = dto.fromLocationId ? await this.locations.findOne({ _id: oid(dto.fromLocationId), enterpriseId: oid(eid), active: true }) : await this.catalog.defaultLocation(eid);
      if (!from) throw new BadRequestException('Unknown source location');
      const toLoc = r.destination.kind === 'location' ? r.destination.locationId : null;
      if (toLoc && eq(toLoc, from._id)) throw new BadRequestException('The source and destination locations are the same');
      const isWork = r.destination.kind === 'work';

      const { unitCost } = await this.engine.decrease(
        eid,
        { itemId: line.itemId, locationId: from._id, qty: dto.qty, type: isWork ? 'issue' : 'transfer_out', refType: 'request_line', refId: line._id, projectId: r.projectId, deliverableId: isWork ? r.deliverableId : undefined, userId: actor.sub, note: `Request #${r.number}` },
        session,
      );
      if (isWork) await this.projectsSvc.bookCost(eid, { deliverableId: r.deliverableId, projectId: r.projectId }, { material: dto.qty * unitCost }, session);
      const [mv] = await this.movements.create(
        [{ enterpriseId: oid(eid), type: isWork ? 'issue' : 'transfer', itemId: line.itemId, qty: dto.qty, unitCost, fromLocationId: from._id, toLocationId: toLoc ?? null, projectId: r.projectId ?? null, deliverableId: r.deliverableId ?? null, sourceType: 'request_line', requestId: r._id, lineId: line._id, sourceId: line._id, status: 'dispatched', dispatchedBy: oid(actor.sub), dispatchedAt: new Date() }],
        { session },
      );
      await this.requests.updateOne({ _id: r._id, 'lines._id': line._id }, { $inc: { 'lines.$.providedQty': dto.qty } }, { session });
      await this.refreshLine(r._id, line._id, session);
      await this.notifications.notify(eid, [r.requestedBy], { type: 'inventory.dispatched', title: `${line.itemName} dispatched`, body: `${dto.qty} ${line.unit} for request #${r.number} - please confirm when you receive it`, link: `/inventory/requests/${r._id}` });
      this.audit.record(actor, 'inventory.provided', 'material_request', r._id, { number: r.number, item: line.itemName, qty: dto.qty });
      return mv;
    });
  }

  async receive(eid: string, actor: AuthUser, movementId: string) {
    return this.tx.run(async (session) => {
      const mv = await this.movements.findOne({ _id: oid(movementId), enterpriseId: oid(eid) }).session(session ?? null);
      if (!mv) throw new NotFoundException('Movement not found');
      if (mv.status !== 'dispatched') throw new BadRequestException('This movement is not awaiting receipt');
      const req = mv.requestId ? await this.requests.findById(mv.requestId).session(session ?? null) : null;
      const isRequester = !!req && eq(req.requestedBy, actor.sub);
      if (!isRequester && !actor.permissions.has('inventory.receive')) throw new ForbiddenException('Only the requester (or a receiver) can confirm receipt');

      const claimed = await this.movements.findOneAndUpdate({ _id: mv._id, status: 'dispatched' }, { status: 'received', receivedBy: oid(actor.sub), receivedAt: new Date() }, { new: true, session });
      if (!claimed) throw new BadRequestException('Already received');
      if (mv.type === 'transfer') {
        await this.engine.increase(eid, { itemId: mv.itemId, locationId: mv.toLocationId!, qty: mv.qty, type: 'transfer_in', refType: mv.sourceType ?? 'transfer', refId: mv.lineId ?? mv._id, projectId: mv.projectId, userId: actor.sub }, mv.unitCost, session);
      }
      if (mv.requestId && mv.lineId) {
        await this.requests.updateOne({ _id: mv.requestId, 'lines._id': mv.lineId }, { $inc: { 'lines.$.receivedQty': mv.qty } }, { session });
        await this.refreshLine(mv.requestId, mv.lineId, session);
      }
      return claimed;
    });
  }

  /** The site buys material locally and books it straight into the destination location. */
  async localPurchase(eid: string, actor: AuthUser, requestId: string, lineId: string, dto: { qty: number; unitCost: number; vendorName?: string; billNo?: string }) {
    return this.tx.run(async (session) => {
      const r = await this.load(eid, requestId, session);
      if (r.status !== 'approved') throw new BadRequestException('This request is not approved');
      if (r.destination.kind !== 'location' || !r.destination.locationId) throw new BadRequestException('Local purchase is only possible for requests delivered to a site / location');
      if (!eq(r.requestedBy, actor.sub) && !actor.permissions.has('inventory.receive')) throw new ForbiddenException();
      const line = r.lines.find((l) => String(l._id) === lineId);
      if (!line) throw new NotFoundException('Line not found');
      const remaining = (line.approvedQty ?? 0) - line.providedQty - line.directQty;
      if (dto.qty > remaining + 1e-9) throw new BadRequestException(`Only ${r4(remaining)} still needs to be fulfilled`);

      await this.engine.increase(eid, { itemId: line.itemId, locationId: r.destination.locationId, qty: dto.qty, type: 'local_purchase', refType: 'request_line', refId: line._id, projectId: r.projectId, userId: actor.sub, note: [dto.vendorName, dto.billNo].filter(Boolean).join(' · ') || `Local purchase for #${r.number}` }, dto.unitCost, session);
      await this.movements.create([{ enterpriseId: oid(eid), type: 'receipt', itemId: line.itemId, qty: dto.qty, unitCost: dto.unitCost, toLocationId: r.destination.locationId, projectId: r.projectId ?? null, sourceType: 'local_purchase', requestId: r._id, lineId: line._id, status: 'received', receivedBy: oid(actor.sub), receivedAt: new Date(), dispatchedAt: new Date(), note: [dto.vendorName, dto.billNo].filter(Boolean).join(' · ') }], { session });
      await this.requests.updateOne({ _id: r._id, 'lines._id': line._id }, { $inc: { 'lines.$.directQty': dto.qty, 'lines.$.receivedQty': dto.qty } }, { session });
      await this.refreshLine(r._id, line._id, session);
      return this.load(eid, requestId, session);
    });
  }

  // ---------------------------------------------------------------- hooks used by procurement

  /** Reserve part of a line's shortfall as "out for purchase". */
  async markPurchaseRequested(eid: string, requestId: string, lineId: string, qty: number, session?: ClientSession) {
    const r = await this.load(eid, requestId, session);
    if (r.status !== 'approved') throw new BadRequestException('This request is not approved');
    const line = r.lines.find((l) => String(l._id) === lineId);
    if (!line) throw new NotFoundException('Line not found');
    const remaining = (line.approvedQty ?? 0) - line.providedQty - line.directQty - line.purchaseRequestedQty;
    if (qty > remaining + 1e-9) throw new BadRequestException(`Only ${r4(remaining)} of this line is still unfulfilled`);
    await this.requests.updateOne({ _id: r._id, 'lines._id': line._id }, { $inc: { 'lines.$.purchaseRequestedQty': qty } }, { session });
    await this.refreshLine(r._id, line._id, session);
    return { request: r, line };
  }

  /** A purchase order line that was raised for a request has just been received. Direct-to-destination deliveries fulfil the line outright; store deliveries only notify the storekeepers. */
  async onPurchaseReceived(eid: string, requestId: Types.ObjectId, lineId: Types.ObjectId, qty: number, receivedAtLocation: Types.ObjectId, unitCost: number, actor: AuthUser, session?: ClientSession) {
    const r = await this.requests.findById(requestId).session(session ?? null);
    const line = r?.lines.find((l) => eq(l._id, lineId));
    if (!r || !line) return;
    const direct = r.destination.kind === 'location' && !!r.destination.locationId && eq(r.destination.locationId, receivedAtLocation);
    if (direct) {
      await this.requests.updateOne({ _id: r._id, 'lines._id': line._id }, { $inc: { 'lines.$.directQty': qty, 'lines.$.receivedQty': qty } }, { session });
      await this.notifications.notify(eid, [r.requestedBy], { type: 'inventory.delivered', title: `${line.itemName} delivered to site`, body: `${qty} ${line.unit} for request #${r.number}`, link: `/inventory/requests/${r._id}` });
    } else {
      await this.notifications.notifyPermission(eid, 'inventory.issue', { type: 'inventory.stock_arrived', title: `${line.itemName} arrived - request #${r.number} can be fulfilled`, body: `${qty} ${line.unit} received into stock`, link: `/inventory/requests/${r._id}` }, actor.sub);
    }
    await this.refreshLine(r._id, line._id, session);
  }

  // ---------------------------------------------------------------- direct stock operations

  async transfer(eid: string, actor: AuthUser, dto: { fromLocationId: string; toLocationId: string; itemId: string; qty: number; note?: string }) {
    if (dto.fromLocationId === dto.toLocationId) throw new BadRequestException('Choose two different locations');
    const [a, b] = await Promise.all([this.locations.findOne({ _id: oid(dto.fromLocationId), enterpriseId: oid(eid), active: true }), this.locations.findOne({ _id: oid(dto.toLocationId), enterpriseId: oid(eid), active: true })]);
    if (!a || !b) throw new BadRequestException('Unknown location');
    return this.tx.run(async (session) => {
      const { unitCost } = await this.engine.decrease(eid, { itemId: dto.itemId, locationId: a._id, qty: dto.qty, type: 'transfer_out', refType: 'transfer', userId: actor.sub, note: dto.note }, session);
      const [mv] = await this.movements.create([{ enterpriseId: oid(eid), type: 'transfer', itemId: oid(dto.itemId), qty: dto.qty, unitCost, fromLocationId: a._id, toLocationId: b._id, sourceType: 'transfer', status: 'dispatched', dispatchedBy: oid(actor.sub), dispatchedAt: new Date(), note: dto.note }], { session });
      await this.notifications.notifyPermission(eid, 'inventory.receive', { type: 'inventory.transfer', title: `Stock in transit to ${b.name}`, body: `${dto.qty} from ${a.name}`, link: '/inventory/requests' }, actor.sub);
      return mv;
    });
  }

  async consume(eid: string, actor: AuthUser, dto: { locationId: string; itemId: string; qty: number; projectId?: string; deliverableId?: string; note?: string }) {
    const loc = await this.locations.findOne({ _id: oid(dto.locationId), enterpriseId: oid(eid) });
    if (!loc) throw new BadRequestException('Unknown location');
    const t = await this.projectsSvc.resolveTarget(eid, dto.deliverableId, dto.projectId ?? (loc.projectId ? String(loc.projectId) : undefined));
    return this.tx.run(async (session) => {
      const { unitCost } = await this.engine.decrease(eid, { itemId: dto.itemId, locationId: loc._id, qty: dto.qty, type: 'consume', refType: 'consume', projectId: t.projectId, deliverableId: t.deliverableId, userId: actor.sub, note: dto.note }, session);
      await this.projectsSvc.bookCost(eid, { deliverableId: t.deliverableId, projectId: t.projectId }, { material: dto.qty * unitCost }, session);
      this.audit.record(actor, 'inventory.consumed', 'item', dto.itemId, { qty: dto.qty, location: loc.name });
      return { unitCost, value: r4(unitCost * dto.qty) };
    });
  }

  // ---------------------------------------------------------------- queries

  async list(eid: string, actor: AuthUser, q: { status?: string; mine?: boolean; projectId?: string; deliverableId?: string; actionable?: boolean; page?: number; limit?: number }) {
    const filter: any = { enterpriseId: oid(eid) };
    if (q.status) filter.status = q.status;
    if (q.mine) filter.requestedBy = oid(actor.sub);
    if (q.projectId) filter.projectId = oid(q.projectId);
    if (q.deliverableId) filter.deliverableId = oid(q.deliverableId);
    if (q.actionable) filter.status = 'approved';
    // people who can only request see only their own requests
    if (!actor.permissions.has('inventory.approve') && !actor.permissions.has('inventory.issue') && !actor.permissions.has('inventory.receive')) filter.requestedBy = oid(actor.sub);
    const page = q.page ?? 1;
    const limit = Math.min(q.limit ?? 30, 100);
    let [items, total] = await Promise.all([this.requests.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(), this.requests.countDocuments(filter)]);
    if (q.actionable) items = items.filter((r) => r.lines.some((l) => (l.approvedQty ?? 0) - l.providedQty - l.directQty > 1e-9));
    const people = await this.users.refs(items.map((i) => i.requestedBy));
    return { items: items.map((r: any) => ({ ...r, id: String(r._id), _id: undefined, requestedByUser: people.get(String(r.requestedBy)) ?? null, lines: r.lines.map((l: any) => ({ ...l, id: String(l._id), _id: undefined })) })), total, page, limit };
  }

  async detail(eid: string, actor: AuthUser, id: string) {
    const r = await this.load(eid, id);
    const restricted = !actor.permissions.has('inventory.approve') && !actor.permissions.has('inventory.issue') && !actor.permissions.has('inventory.receive');
    if (restricted && !eq(r.requestedBy, actor.sub)) throw new ForbiddenException();
    const mvs = await this.movements.find({ enterpriseId: oid(eid), requestId: r._id }).sort({ createdAt: 1 }).lean();
    const locs = new Map((await this.locations.find({ enterpriseId: oid(eid) }).select('name').lean()).map((l) => [String(l._id), l.name]));
    const people = await this.users.refs([r.requestedBy, r.decidedBy, ...mvs.flatMap((m) => [m.dispatchedBy, m.receivedBy])]);
    const nameOf = (x: any) => (x ? people.get(String(x))?.name ?? null : null);
    return {
      ...r.toJSON(),
      requestedByName: nameOf(r.requestedBy),
      decidedByName: nameOf(r.decidedBy),
      destinationName: r.destination.locationId ? locs.get(String(r.destination.locationId)) : null,
      movements: mvs.map((m: any) => ({ ...m, id: String(m._id), _id: undefined, fromName: m.fromLocationId ? locs.get(String(m.fromLocationId)) : null, toName: m.toLocationId ? locs.get(String(m.toLocationId)) : null, dispatchedByName: nameOf(m.dispatchedBy), receivedByName: nameOf(m.receivedBy) })),
    };
  }

  /** Dispatched, not yet received movements: "mine" = ones I must confirm. */
  async pendingReceipts(eid: string, actor: AuthUser, mine: boolean) {
    const filter: any = { enterpriseId: oid(eid), status: 'dispatched' };
    if (mine || !actor.permissions.has('inventory.receive')) {
      const myReqs = await this.requests.find({ enterpriseId: oid(eid), requestedBy: oid(actor.sub) }).select('_id').lean();
      filter.requestId = { $in: myReqs.map((x) => x._id) };
    }
    const mvs = await this.movements.find(filter).sort({ dispatchedAt: 1 }).limit(200).lean();
    const items = new Map((await this.items.find({ _id: { $in: mvs.map((m) => m.itemId) } }).select('name unit').lean()).map((i) => [String(i._id), i]));
    const locs = new Map((await this.locations.find({ enterpriseId: oid(eid) }).select('name').lean()).map((l) => [String(l._id), l.name]));
    const reqs = new Map((await this.requests.find({ _id: { $in: mvs.map((m) => m.requestId).filter(Boolean) } }).select('number deliverableName projectName').lean()).map((r) => [String(r._id), r]));
    return mvs.map((m: any) => ({ ...m, id: String(m._id), _id: undefined, itemName: items.get(String(m.itemId))?.name, unit: items.get(String(m.itemId))?.unit, fromName: m.fromLocationId ? locs.get(String(m.fromLocationId)) : null, toName: m.toLocationId ? locs.get(String(m.toLocationId)) : null, requestNumber: reqs.get(String(m.requestId))?.number, forName: reqs.get(String(m.requestId))?.deliverableName ?? reqs.get(String(m.requestId))?.projectName }));
  }
}

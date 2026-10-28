import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import { AuditService } from '../audit/audit.service';
import { CounterService } from '../common/counter.service';
import { AuthUser } from '../common/decorators';
import { eq, oid } from '../common/db/objectid';
import { historyEntry } from '../common/history';
import { TxService } from '../common/tx.service';
import { r2, r4 } from '../common/utils/num';
import { NotificationsService } from '../notifications/notifications.service';
import { UsersService } from '../org/users.service';
import { ExecCatalogService } from './catalog.service';
import { ExecScopeService } from './scope.service';
import { P, notSelf, seesPoPrices, strip } from './exec-access';
import { ExecFulfilment, ExecItem, ExecPo, ExecRequest, PoLine } from './execution.schemas';
import { refreshLine } from './line-state';

export interface PoLineIn {
  itemId: string;
  qty: number;
  rate: number;
  gstPercent?: number;
}
export interface GrnIn {
  challanNo?: string;
  challan?: { key: string; name: string } | null;
  note?: string;
}

/** Still expected from the vendor on a PO line. */
export const poLineDue = (l: Pick<PoLine, 'qty' | 'receivedQty' | 'closedQty'>) => r4(l.qty - l.receivedQty - (l.closedQty ?? 0));

/** Header status from the lines: "closed" once nothing is due and something was closed short. */
export function poStatus(lines: Array<Pick<PoLine, 'qty' | 'receivedQty' | 'closedQty'>>): string {
  if (lines.some((l) => poLineDue(l) > 1e-9)) return lines.some((l) => l.receivedQty > 0) ? 'partially_received' : 'approved';
  return lines.some((l) => (l.closedQty ?? 0) > 0) ? 'closed' : 'received';
}

const OPEN_STATUSES = ['approved', 'partially_received'];

/** Purchase orders: with prices and GST, approved by procurement, received through GRNs, closed short when needed. */
@Injectable()
export class ExecPoService {
  constructor(
    @InjectModel(ExecPo.name) readonly pos: Model<ExecPo>,
    @InjectModel(ExecItem.name) private readonly items: Model<ExecItem>,
    @InjectModel(ExecFulfilment.name) private readonly fulfilments: Model<ExecFulfilment>,
    @InjectModel(ExecRequest.name) private readonly requests: Model<ExecRequest>,
    private readonly catalog: ExecCatalogService,
    private readonly scope: ExecScopeService,
    private readonly counters: CounterService,
    private readonly tx: TxService,
    private readonly notifications: NotificationsService,
    private readonly users: UsersService,
    private readonly audit: AuditService,
  ) {}

  private totals(lines: Array<{ amount: number; gstPercent: number }>) {
    const subtotal = r2(lines.reduce((a, l) => a + l.amount, 0));
    const gstAmount = r2(lines.reduce((a, l) => a + (l.amount * (l.gstPercent || 0)) / 100, 0));
    return { subtotal, gstAmount, totalAmount: r2(subtotal + gstAmount) };
  }

  private async vendor(eid: string, vendorId: string, session?: ClientSession) {
    const v = await this.catalog.vendors.findOne({ _id: oid(vendorId), enterpriseId: oid(eid), active: true }).session(session ?? null);
    if (!v) throw new BadRequestException('Unknown vendor');
    return v;
  }

  // ---------------------------------------------------------------- creating

  /** A PO to restock a store - waits for procurement approval. */
  async createForStore(eid: string, actor: AuthUser, dto: { vendorId: string; lines: PoLineIn[]; expectedDate?: string; terms?: string; notes?: string; storeId?: string }) {
    const v = await this.vendor(eid, dto.vendorId);
    const store = await this.scope.storeFor(eid, dto.storeId);
    const ids = dto.lines.map((l) => l.itemId);
    if (new Set(ids).size !== ids.length) throw new BadRequestException('Each item can appear only once per PO');
    const items = new Map((await this.items.find({ _id: { $in: ids.map(oid) }, enterpriseId: oid(eid), active: true }).lean()).map((i) => [String(i._id), i]));
    if (items.size !== ids.length) throw new BadRequestException('One or more items were not found');
    const lines = dto.lines.map((l) => {
      if (!(l.qty > 0) || !(l.rate >= 0)) throw new BadRequestException('Every line needs a quantity and a price');
      const it = items.get(l.itemId)!;
      return { itemId: it._id, itemName: it.name, unit: it.unit, qty: r4(l.qty), rate: r4(l.rate), gstPercent: l.gstPercent ?? 0, amount: r2(l.qty * l.rate), receivedQty: 0, closedQty: 0 };
    });
    const number = await this.counters.next(oid(eid), 'EXEC_PO');
    const po = await this.pos.create({
      enterpriseId: oid(eid), number, vendorId: v._id, vendorName: v.name, deliverTo: 'store', storeId: store._id, storeName: store.name, lines, ...this.totals(lines), expectedDate: dto.expectedDate, terms: dto.terms, notes: dto.notes,
      status: 'pending_approval', createdBy: oid(actor.sub), history: [historyEntry(actor, 'created', `PO for ${store.name} with ${v.name}: ${lines.length} line(s)`)],
    });
    await this.notifications.notifyPermission(eid, [P.approveProcurement, 'execution.procurement_manager'], { type: 'execution.po_pending', title: `PO #${number} for ${store.name} needs approval`, body: `${v.name} · ${po.totalAmount}`, link: `/execution/pos/${po._id}` }, actor.sub);
    this.audit.record(actor, 'execution.po_created', 'exec_po', po._id, { number });
    return po;
  }

  /**
   * Procurement chose a vendor for (part of) a request line: the PO is created already approved - the person allocating
   * holds the procurement approval - and is delivered straight to the site.
   */
  async createForRequestLine(eid: string, actor: AuthUser, dto: { vendorId: string; projectId: Types.ObjectId; projectName?: string; requestId: Types.ObjectId; requestNumber: number; lineId: Types.ObjectId; itemId: Types.ObjectId; itemName: string; unit: string; qty: number; rate: number; gstPercent?: number; fulfilmentId: Types.ObjectId; expectedDate?: string }, session?: ClientSession) {
    const v = await this.vendor(eid, dto.vendorId, session);
    if (!(dto.rate >= 0)) throw new BadRequestException('A purchase needs its price');
    const line = { itemId: dto.itemId, itemName: dto.itemName, unit: dto.unit, qty: r4(dto.qty), rate: r4(dto.rate), gstPercent: dto.gstPercent ?? 0, amount: r2(dto.qty * dto.rate), receivedQty: 0, closedQty: 0, requestId: dto.requestId, requestLineId: dto.lineId, requestNumber: dto.requestNumber, fulfilmentId: dto.fulfilmentId };
    const number = await this.counters.next(oid(eid), 'EXEC_PO', session);
    const [po] = await this.pos.create(
      [{
        enterpriseId: oid(eid), number, vendorId: v._id, vendorName: v.name, deliverTo: 'site', projectId: dto.projectId, projectName: dto.projectName, lines: [line], ...this.totals([line]), expectedDate: dto.expectedDate,
        status: 'approved', createdBy: oid(actor.sub), approvedBy: oid(actor.sub), approvedAt: new Date(),
        history: [historyEntry(actor, 'approved', `Raised and approved from site request #${dto.requestNumber} for ${dto.projectName}`)],
      }],
      { session },
    );
    return { po, vendorName: v.name };
  }

  /** Procurement's say over a PO: the blanket permission, a procurement manager (store POs), or the procurement manager of the PO's site. */
  private async assertProcurement(eid: string, actor: AuthUser, po: Pick<ExecPo, 'deliverTo' | 'projectId'>, what: string) {
    if (actor.permissions.has(P.approveProcurement)) return;
    if (this.scope.isProcurementManager(actor) && (po.deliverTo === 'store' || !po.projectId || (await this.scope.isProcurementOf(eid, actor, po.projectId)))) return;
    throw new ForbiddenException(`Only procurement can ${what}`);
  }

  // ---------------------------------------------------------------- deciding

  private async load(eid: string, id: string, session?: ClientSession) {
    const po = await this.pos.findOne({ _id: oid(id), enterpriseId: oid(eid) }).session(session ?? null);
    if (!po) throw new NotFoundException('Purchase order not found');
    return po;
  }

  async decide(eid: string, actor: AuthUser, id: string, approve: boolean, reason?: string) {
    const po = await this.load(eid, id);
    if (po.status !== 'pending_approval') throw new BadRequestException('This PO is not waiting for approval');
    await this.assertProcurement(eid, actor, po, 'approve this PO');
    notSelf(actor, po.createdBy, 'PO');
    po.status = approve ? 'approved' : 'rejected';
    if (approve) Object.assign(po, { approvedBy: oid(actor.sub), approvedAt: new Date() });
    else po.rejectionReason = reason;
    po.history.push(historyEntry(actor, po.status, approve ? 'Approved' : 'Rejected', reason));
    await po.save();
    await this.notifications.notify(eid, [po.createdBy], { type: `execution.po_${po.status}`, title: `PO #${po.number} ${po.status}`, body: reason, link: `/execution/pos/${po._id}` });
    if (approve && po.deliverTo === 'store') await this.scope.notifyStore(eid, po.storeId, { type: 'execution.po_expected', title: `Expect PO #${po.number} from ${po.vendorName}`, body: `${po.lines.length} line(s)`, link: `/execution/pos/${po._id}` }, actor.sub);
    this.audit.record(actor, `execution.po_${po.status}`, 'exec_po', po._id, { number: po.number });
    return po;
  }

  // ---------------------------------------------------------------- receiving

  private async addGrn(eid: string, po: ExecPo & { grns: any[] }, actor: AuthUser, lines: Array<{ lineId: Types.ObjectId; qty: number }>, grn: GrnIn, session?: ClientSession) {
    const number = await this.counters.next(oid(eid), 'EXEC_GRN', session);
    po.grns.push({ number, at: new Date(), lines, challanNo: grn.challanNo, challan: grn.challan ?? null, note: grn.note, by: oid(actor.sub), byName: actor.name });
    return number;
  }

  /** Goods for a store PO arrive: the store's quantity and value go up at the PO price (before GST). */
  async receiveAtStore(eid: string, actor: AuthUser, id: string, dto: { lines: Array<{ lineId: string; qty: number }> } & GrnIn) {
    return this.tx.run(async (session) => {
      const po = await this.load(eid, id, session);
      if (po.deliverTo !== 'store') throw new BadRequestException('This PO is delivered to a site - the site books it on its request');
      const store = po.storeId ? { _id: po.storeId, name: po.storeName } : await this.scope.defaultStore(eid);
      await this.scope.assertManagesStore(eid, actor, store._id, 'receive this PO');
      if (!OPEN_STATUSES.includes(po.status)) throw new BadRequestException('This PO is not open for receipt');
      const got: Array<{ lineId: Types.ObjectId; qty: number }> = [];
      for (const r of dto.lines.filter((x) => x.qty > 0)) {
        const l = po.lines.find((x) => String(x._id) === r.lineId);
        if (!l) throw new NotFoundException('Line not found on this PO');
        const due = poLineDue(l);
        if (r.qty > due + 1e-9) throw new BadRequestException(`Only ${due} ${l.unit} of ${l.itemName} is still due`);
        await this.catalog.addStoreStock(eid, l.itemId, r.qty, session, { type: 'purchase_receipt', actor, refType: 'exec_po', refId: po._id, refNumber: po.number, counterparty: po.vendorName }, l.rate, store._id);
        l.receivedQty = r4(l.receivedQty + r.qty);
        got.push({ lineId: l._id, qty: r.qty });
      }
      if (!got.length) throw new BadRequestException('Enter what arrived');
      const n = await this.addGrn(eid, po as any, actor, got, dto, session);
      po.status = poStatus(po.lines);
      po.history.push(historyEntry(actor, 'received', `GRN #${n}: ${got.map((g) => { const l = po.lines.find((x) => eq(x._id, g.lineId))!; return `${g.qty} ${l.unit} ${l.itemName}`; }).join(', ')} into ${store.name ?? 'the store'}`, dto.note, { grn: n, challanNo: dto.challanNo }));
      await po.save({ session: session ?? undefined });
      this.audit.record(actor, 'execution.po_received', 'exec_po', po._id, { number: po.number, grn: n });
      return po;
    });
  }

  /** A site booked delivery of a site PO line on its request: count it on the PO with its GRN. */
  async recordSiteReceipt(eid: string, actor: AuthUser, poId: Types.ObjectId, lineId: Types.ObjectId, qty: number, grn: GrnIn, session?: ClientSession) {
    const po = await this.pos.findOne({ _id: poId, enterpriseId: oid(eid) }).session(session ?? null);
    if (!po) throw new NotFoundException('Purchase order not found');
    const l = po.lines.find((x) => eq(x._id, lineId));
    if (!l) throw new NotFoundException('PO line not found');
    const due = poLineDue(l);
    if (qty > due + 1e-9) throw new BadRequestException(`Only ${due} ${l.unit} is still due on PO #${po.number}`);
    l.receivedQty = r4(l.receivedQty + qty);
    const n = await this.addGrn(eid, po as any, actor, [{ lineId: l._id, qty }], grn, session);
    po.status = poStatus(po.lines);
    po.history.push(historyEntry(actor, 'received', `GRN #${n}: ${qty} ${l.unit} ${l.itemName} at ${po.projectName}`, grn.note, { grn: n, challanNo: grn.challanNo }));
    await po.save({ session: session ?? undefined });
    return { rate: l.rate, grn: n, poNumber: po.number, vendorName: po.vendorName };
  }

  /** The vendor will not deliver the rest of a line: close it. A site line's request gets that quantity back for re-sourcing. */
  async closeLine(eid: string, actor: AuthUser, id: string, lineId: string, reason?: string) {
    return this.tx.run(async (session) => {
      const po = await this.load(eid, id, session);
      if (!actor.permissions.has(P.procure)) await this.assertProcurement(eid, actor, po, 'close lines of this PO');
      if (!OPEN_STATUSES.includes(po.status)) throw new BadRequestException('Nothing is due on this PO');
      const l = po.lines.find((x) => String(x._id) === lineId);
      if (!l) throw new NotFoundException('Line not found');
      const due = poLineDue(l);
      if (due <= 1e-9) throw new BadRequestException(`Nothing more is due for ${l.itemName}`);
      l.closedQty = r4((l.closedQty ?? 0) + due);
      l.closedReason = reason;
      po.status = poStatus(po.lines);
      po.history.push(historyEntry(actor, 'line_closed', `Closed ${due} ${l.unit} ${l.itemName} that will not be delivered`, reason));
      await po.save({ session: session ?? undefined });
      if (l.fulfilmentId) await this.closeFulfilment(l.fulfilmentId, due, session);
      this.audit.record(actor, 'execution.po_line_closed', 'exec_po', po._id, { number: po.number, item: l.itemName, qty: due });
      return po;
    });
  }

  private async closeFulfilment(fulfilmentId: Types.ObjectId, qty: number, session?: ClientSession) {
    const f = await this.fulfilments.findById(fulfilmentId).session(session ?? null);
    if (!f) return;
    f.closedQty = r4((f.closedQty ?? 0) + qty);
    if (f.received + f.closedQty >= f.qty - 1e-9) f.status = f.received > 1e-9 ? 'received' : 'cancelled';
    await f.save({ session: session ?? undefined });
    await refreshLine(this.requests, this.fulfilments, f.requestId, f.lineId, session);
  }

  /** Cancel a PO nothing has arrived on (before or after approval). */
  async cancel(eid: string, actor: AuthUser, id: string, reason?: string) {
    return this.tx.run(async (session) => {
      const po = await this.load(eid, id, session);
      if (!['pending_approval', 'approved'].includes(po.status) || po.lines.some((l) => l.receivedQty > 0)) throw new BadRequestException('Only a PO nothing has arrived on can be cancelled - close its lines instead');
      if (!eq(po.createdBy, actor.sub)) await this.assertProcurement(eid, actor, po, 'cancel this PO unless they raised it');
      po.status = 'cancelled';
      po.history.push(historyEntry(actor, 'cancelled', 'Cancelled', reason));
      await po.save({ session: session ?? undefined });
      for (const l of po.lines) if (l.fulfilmentId) await this.closeFulfilment(l.fulfilmentId, poLineDue(l), session);
      return po;
    });
  }

  async attach(eid: string, actor: AuthUser, id: string, file: { key: string; name: string }) {
    const po = await this.load(eid, id);
    po.attachments.push(file as any);
    po.history.push(historyEntry(actor, 'attached', `Attached ${file.name}`));
    await po.save();
    return po;
  }

  // ---------------------------------------------------------------- reading

  private view(po: any, actor: AuthUser, people: Map<string, any>) {
    const nm = (x: any) => (x ? people.get(String(x))?.name ?? null : null);
    const lines = po.lines.map((l: any) => ({ ...l, id: String(l._id), _id: undefined, due: poLineDue(l) }));
    const out = { ...po, id: String(po._id), _id: undefined, lines, createdByName: nm(po.createdBy), approvedByName: nm(po.approvedBy), grns: (po.grns ?? []).map((g: any) => ({ ...g, id: String(g._id), _id: undefined })), pricesVisible: seesPoPrices(actor) };
    return seesPoPrices(actor) ? out : strip(out, ['subtotal', 'gstAmount', 'totalAmount'], { lines: ['rate', 'amount', 'gstPercent'] });
  }

  /**
   * Procurement and cost viewers see every PO; a procurement manager the store POs and those of their sites; a store
   * manager the POs coming to their stores; a supervisor or project manager the POs delivered to their sites.
   */
  private async scopeFilter(eid: string, actor: AuthUser) {
    const sc = await this.scope.scope(eid, actor);
    if (sc.all || seesPoPrices(actor)) return {};
    const or: any[] = [{ createdBy: oid(actor.sub) }, { deliverTo: 'site', projectId: { $in: sc.projects } }, { deliverTo: 'store', storeId: { $in: sc.stores } }];
    if (this.scope.isProcurementManager(actor)) or.push({ deliverTo: 'store' });
    return { $or: or };
  }

  async list(eid: string, actor: AuthUser, q: { status?: string; deliverTo?: string; projectId?: string; vendorId?: string; page?: number; limit?: number }) {
    const filter: any = { enterpriseId: oid(eid), ...(await this.scopeFilter(eid, actor)) };
    if (q.status === 'open') filter.status = { $in: ['pending_approval', ...OPEN_STATUSES] };
    else if (q.status) filter.status = q.status;
    if (q.deliverTo) filter.deliverTo = q.deliverTo;
    if (q.projectId) filter.projectId = oid(q.projectId);
    if (q.vendorId) filter.vendorId = oid(q.vendorId);
    const page = q.page ?? 1, limit = Math.min(q.limit ?? 30, 100);
    const [rows, total] = await Promise.all([this.pos.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(), this.pos.countDocuments(filter)]);
    const people = await this.users.refs(rows.flatMap((r) => [r.createdBy, r.approvedBy]));
    return { items: rows.map((r) => this.view(r, actor, people)), total, page, limit };
  }

  async detail(eid: string, actor: AuthUser, id: string) {
    const po = await this.pos.findOne({ _id: oid(id), enterpriseId: oid(eid), ...(await this.scopeFilter(eid, actor)) }).lean();
    if (!po) throw new NotFoundException('Purchase order not found');
    const people = await this.users.refs([po.createdBy, po.approvedBy]);
    const procurement = actor.permissions.has(P.approveProcurement) || (this.scope.isProcurementManager(actor) && (po.deliverTo === 'store' || !po.projectId || (await this.scope.isProcurementOf(eid, actor, po.projectId))));
    return {
      ...this.view(po, actor, people),
      // what this person may do, so the screen offers only that
      can: {
        decide: procurement && po.status === 'pending_approval' && !eq(po.createdBy, actor.sub),
        receive: po.deliverTo === 'store' && OPEN_STATUSES.includes(po.status) && (await this.scope.managesStore(eid, actor, po.storeId ?? (await this.scope.defaultStore(eid))._id)),
        close: procurement || actor.permissions.has(P.procure),
        cancel: eq(po.createdBy, actor.sub) || procurement,
      },
    };
  }

  /** Last prices paid for an item, newest first - shown when writing a PO. */
  async priceHistory(eid: string, itemId: string) {
    const rows = await this.pos.find({ enterpriseId: oid(eid), 'lines.itemId': oid(itemId), status: { $nin: ['rejected', 'cancelled', 'pending_approval'] } }).sort({ createdAt: -1 }).limit(10).lean();
    return rows.map((po) => { const l = po.lines.find((x) => eq(x.itemId, itemId))!; return { poId: String(po._id), number: po.number, vendorName: po.vendorName, date: (po as any).createdAt, rate: l.rate, qty: l.qty, gstPercent: l.gstPercent }; });
  }
}

import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { AuditService } from '../audit/audit.service';
import { Invoice } from '../billing/billing.schemas';
import { computeTotals } from '../billing/billing.service';
import { AuthUser } from '../common/decorators';
import { eq, oid } from '../common/db/objectid';
import { CounterService } from '../common/counter.service';
import { historyEntry } from '../common/history';
import { r2, r4 } from '../common/utils/num';
import { escapeRegex } from '../common/utils/pagination';
import { todayIn } from '../common/utils/dates';
import { canBillManage, canBillView } from '../projects/lines';
import { Enterprise } from '../platform/enterprise.schema';
import { UsersService } from '../org/users.service';
import { Customer, ProductStockMove, SalesOrder, soNo } from './products.schemas';
import { ProductsService } from './products.service';
import { ProductStockService } from './product-stock.service';
import { PERM, seesCost } from './perms';

const tidy = (s?: string | null) => (s ?? '').replace(/\s+/g, ' ').trim();

type LineIn = { variantId: string; qty: number; unitPrice?: number; taxPercent?: number; description?: string };

/**
 * Selling finished products: customers, sales orders, dispatches from stock (each approved by a second person before stock
 * goes down) and GST invoices raised from what was dispatched, through Billing as Factory invoices.
 */
@Injectable()
export class SalesService {
  constructor(
    @InjectModel(Customer.name) private readonly customers: Model<Customer>,
    @InjectModel(SalesOrder.name) private readonly orders: Model<SalesOrder>,
    @InjectModel(ProductStockMove.name) private readonly moves: Model<ProductStockMove>,
    @InjectModel(Invoice.name) private readonly invoices: Model<Invoice>,
    @InjectModel(Enterprise.name) private readonly enterprises: Model<Enterprise>,
    private readonly products: ProductsService,
    private readonly stock: ProductStockService,
    private readonly counters: CounterService,
    private readonly users: UsersService,
    private readonly audit: AuditService,
  ) {}

  // ---------------------------------------------------------------- customers

  async customerList(eid: string, q: { q?: string; active?: string }) {
    const filter: any = { enterpriseId: oid(eid) };
    if (q.active !== 'all') filter.active = q.active === 'false' ? false : true;
    if (q.q?.trim()) {
      const rx = new RegExp(escapeRegex(q.q.trim()), 'i');
      filter.$or = [{ name: rx }, { contactName: rx }, { phone: rx }, { gstin: rx }, { email: rx }];
    }
    const rows = await this.customers.find(filter).sort({ name: 1 }).limit(1000).lean();
    const totals = new Map((await this.orders.aggregate([{ $match: { enterpriseId: oid(eid), customerId: { $in: rows.map((r) => r._id) }, status: { $nin: ['draft', 'cancelled'] } } }, { $group: { _id: '$customerId', orders: { $sum: 1 }, value: { $sum: '$totalAmount' } } }])).map((t) => [String(t._id), t]));
    return rows.map((c) => ({ ...c, id: String(c._id), _id: undefined, orders: totals.get(String(c._id))?.orders ?? 0, orderValue: r2(totals.get(String(c._id))?.value ?? 0) }));
  }

  async saveCustomer(eid: string, actor: AuthUser, id: string | null, dto: Partial<Customer>) {
    const patch: any = {};
    for (const k of ['name', 'contactName', 'phone', 'email', 'gstin', 'state'] as const) if (dto[k] !== undefined) patch[k] = tidy(dto[k] as string) || undefined;
    for (const k of ['billingAddress', 'shippingAddress', 'notes'] as const) if (dto[k] !== undefined) patch[k] = (dto[k] as string)?.trim() || undefined;
    if (dto.active !== undefined) patch.active = dto.active;
    if (patch.gstin) patch.gstin = patch.gstin.toUpperCase();
    if (!id && !patch.name) throw new BadRequestException('Give the customer a name');
    if (id && dto.name !== undefined && !patch.name) throw new BadRequestException('A customer needs a name');
    if (patch.name && (await this.customers.exists({ enterpriseId: oid(eid), name: patch.name, ...(id ? { _id: { $ne: oid(id) } } : {}) }))) throw new ConflictException(`A customer called ${patch.name} already exists`);
    const c = id
      ? await this.customers.findOneAndUpdate({ _id: oid(id), enterpriseId: oid(eid) }, { $set: patch }, { new: true })
      : await this.customers.create({ ...patch, enterpriseId: oid(eid) });
    if (!c) throw new NotFoundException('Customer not found');
    this.audit.record(actor, id ? 'customer.updated' : 'customer.created', 'customer', c._id, { name: c.name });
    return c;
  }

  // ---------------------------------------------------------------- sales orders

  /** Intra- or inter-state GST: the customer's GSTIN state code (or state) against the company's. */
  private async treatmentFor(eid: string, c: { gstin?: string; state?: string }) {
    const e = await this.enterprises.findById(oid(eid)).lean();
    const ours = (e?.gstNumber?.slice(0, 2) || e?.settings?.gstStateCode || '').trim();
    const theirs = (c.gstin?.slice(0, 2) || '').trim();
    if (ours && theirs && /^\d{2}$/.test(ours) && /^\d{2}$/.test(theirs)) return ours === theirs ? 'intra_state' : 'inter_state';
    if (e?.state && c.state) return e.state.trim().toLowerCase() === c.state.trim().toLowerCase() ? 'intra_state' : 'inter_state';
    return 'intra_state';
  }

  private async buildLines(eid: string, lines: LineIn[], keep?: Map<string, any>) {
    if (!lines.length) throw new BadRequestException('Add at least one product');
    const ent = await this.enterprises.findById(oid(eid)).select('settings').lean();
    const defaultTax = ent?.settings?.defaultTaxPercent ?? 18;
    const out = [];
    for (const l of lines) {
      if (!(l.qty > 0)) throw new BadRequestException('Quantities must be above zero');
      const { v, p, label } = await this.products.variantOrFail(eid, l.variantId);
      if (!keep?.has(String(v._id)) && (!p.active || !v.active)) throw new BadRequestException(`${label} is switched off`);
      out.push({ variantId: v._id, productId: p._id, itemId: v.itemId, description: tidy(l.description) || label, unit: p.unit, hsn: p.hsn, qty: r4(l.qty), unitPrice: l.unitPrice ?? v.sellingPrice ?? p.sellingPrice ?? 0, taxPercent: l.taxPercent ?? p.taxPercent ?? defaultTax, dispatchedQty: 0, dispatchedCost: 0 });
    }
    return out;
  }

  private totals(lines: any[], treatment: 'intra_state' | 'inter_state') {
    const t = computeTotals(lines.map((l) => ({ description: l.description, qty: l.qty, unitPrice: l.unitPrice, taxPercent: l.taxPercent })), treatment, 18);
    return { lines: lines.map((l, i) => ({ ...l, lineTotal: t.lines[i].lineTotal, taxAmount: t.lines[i].taxAmount })), subtotal: t.subtotal, totalTax: t.totalTax, totalAmount: t.totalAmount };
  }

  async create(eid: string, actor: AuthUser, dto: { customerId: string; orderDate?: string; expectedDate?: string; customerRef?: string; taxTreatment?: 'intra_state' | 'inter_state'; notes?: string; shippingAddress?: string; lines: LineIn[]; confirm?: boolean }) {
    const c = await this.customers.findOne({ _id: oid(dto.customerId), enterpriseId: oid(eid) }).lean();
    if (!c) throw new NotFoundException('Customer not found');
    if (!c.active) throw new BadRequestException(`${c.name} is switched off`);
    const ent = await this.enterprises.findById(oid(eid)).select('settings').lean();
    const treatment = dto.taxTreatment ?? ((await this.treatmentFor(eid, c)) as 'intra_state' | 'inter_state');
    const t = this.totals(await this.buildLines(eid, dto.lines), treatment);
    const number = await this.counters.next(oid(eid), 'SALES_ORDER');
    const so = await this.orders.create({
      enterpriseId: oid(eid), number, customerId: c._id, customerName: c.name, customerGstin: c.gstin, billingAddress: c.billingAddress, shippingAddress: dto.shippingAddress ?? c.shippingAddress ?? c.billingAddress, customerContact: [c.contactName, c.phone].filter(Boolean).join(' · ') || undefined,
      orderDate: dto.orderDate ?? todayIn(ent?.settings?.timezone || 'Asia/Kolkata'), expectedDate: dto.expectedDate, customerRef: tidy(dto.customerRef) || undefined, taxTreatment: treatment, notes: dto.notes, ...t,
      status: 'draft', createdBy: oid(actor.sub), history: [historyEntry(actor, 'created', `Drafted an order for ${c.name}`, dto.notes, { total: t.totalAmount })],
    });
    this.audit.record(actor, 'sales.order_created', 'sales_order', so._id, { number, total: so.totalAmount });
    if (dto.confirm) return this.confirm(eid, actor, String(so._id));
    return so;
  }

  private async load(eid: string, id: string) {
    const so = await this.orders.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!so) throw new NotFoundException('Sales order not found');
    return so;
  }

  async update(eid: string, actor: AuthUser, id: string, dto: { orderDate?: string; expectedDate?: string | null; customerRef?: string; taxTreatment?: 'intra_state' | 'inter_state'; notes?: string; shippingAddress?: string; lines?: LineIn[] }) {
    const so = await this.load(eid, id);
    if (['cancelled', 'closed', 'dispatched'].includes(so.status)) throw new BadRequestException(`This order is ${so.status} and can no longer be changed`);
    // once confirmed, the lines are what the customer agreed to: only dates, reference, address and notes change
    if (so.status !== 'draft' && (dto.lines || dto.taxTreatment)) throw new BadRequestException('A confirmed order\'s products and prices cannot change - cancel it and raise a new one');
    if (dto.orderDate) so.orderDate = dto.orderDate;
    if (dto.expectedDate !== undefined) so.expectedDate = dto.expectedDate ?? undefined;
    if (dto.customerRef !== undefined) so.customerRef = tidy(dto.customerRef) || undefined;
    if (dto.notes !== undefined) so.notes = dto.notes;
    if (dto.shippingAddress !== undefined) so.shippingAddress = dto.shippingAddress;
    if (dto.taxTreatment) so.taxTreatment = dto.taxTreatment;
    if (dto.lines || dto.taxTreatment) {
      const lines = dto.lines ? await this.buildLines(eid, dto.lines, new Map(so.lines.map((l) => [String(l.variantId), l]))) : so.lines.map((l: any) => l.toObject());
      Object.assign(so, this.totals(lines, so.taxTreatment));
    }
    so.history.push(historyEntry(actor, 'edited', `Edited the order (total ${so.totalAmount})`));
    await so.save();
    return so;
  }

  async confirm(eid: string, actor: AuthUser, id: string) {
    const so = await this.load(eid, id);
    if (so.status !== 'draft') throw new BadRequestException('Only a draft order can be confirmed');
    so.status = 'confirmed';
    so.confirmedBy = oid(actor.sub);
    so.confirmedAt = new Date();
    so.history.push(historyEntry(actor, 'confirmed', 'Confirmed - ready to dispatch'));
    await so.save();
    this.audit.record(actor, 'sales.order_confirmed', 'sales_order', so._id, { number: so.number });
    return so;
  }

  async cancel(eid: string, actor: AuthUser, id: string, reason?: string) {
    const so = await this.load(eid, id);
    if (['cancelled', 'closed'].includes(so.status)) throw new BadRequestException(`This order is already ${so.status}`);
    if (so.lines.some((l) => l.dispatchedQty > 0)) throw new BadRequestException('Products have been dispatched on this order - close it instead');
    if (await this.moves.exists({ enterpriseId: oid(eid), salesOrderId: so._id, status: 'pending' })) throw new BadRequestException('A dispatch is waiting for approval - cancel or reject it first');
    so.status = 'cancelled';
    so.history.push(historyEntry(actor, 'cancelled', 'Cancelled', reason));
    await so.save();
    this.audit.record(actor, 'sales.order_cancelled', 'sales_order', so._id, { number: so.number });
    return so;
  }

  /** Nothing more will go out on this order: whatever was not dispatched is no longer owed. */
  async close(eid: string, actor: AuthUser, id: string, reason?: string) {
    const so = await this.load(eid, id);
    if (!['confirmed', 'partly_dispatched', 'dispatched'].includes(so.status)) throw new BadRequestException('Only a confirmed order can be closed');
    if (await this.moves.exists({ enterpriseId: oid(eid), salesOrderId: so._id, status: 'pending' })) throw new BadRequestException('A dispatch is waiting for approval - decide it first');
    const left = so.lines.filter((l) => l.dispatchedQty < l.qty - 1e-9);
    so.status = 'closed';
    so.history.push(historyEntry(actor, 'closed', left.length ? `Closed - not sent: ${left.map((l) => `${r4(l.qty - l.dispatchedQty)} × ${l.description}`).join(', ')}` : 'Closed', reason));
    await so.save();
    return so;
  }

  /** Pieces of each order line on dispatches still waiting for approval. */
  private async pendingByLine(eid: string, soId: Types.ObjectId) {
    const rows = await this.moves.aggregate([{ $match: { enterpriseId: oid(eid), salesOrderId: soId, kind: 'dispatch', status: 'pending' } }, { $unwind: '$lines' }, { $group: { _id: '$lines.salesLineId', q: { $sum: '$lines.qty' } } }]);
    return new Map(rows.map((r) => [String(r._id), r4(r.q)]));
  }

  /** Sends products out from a store: a dispatch for a second person to approve, after which stock goes down. */
  async dispatch(eid: string, actor: AuthUser, id: string, dto: { storeId: string; lines: Array<{ lineId: string; qty: number }>; vehicle?: string; challanNo?: string; note?: string }) {
    const so = await this.load(eid, id);
    if (!['confirmed', 'partly_dispatched'].includes(so.status)) throw new BadRequestException(so.status === 'draft' ? 'Confirm the order before dispatching' : `This order is ${so.status.replace('_', ' ')}`);
    const pending = await this.pendingByLine(eid, so._id);
    const lines = dto.lines.filter((l) => l.qty > 0).map((l) => {
      const sl = so.lines.find((x) => String(x._id) === l.lineId);
      if (!sl) throw new BadRequestException('That line is not on this order');
      const left = r4(sl.qty - sl.dispatchedQty - (pending.get(String(sl._id)) ?? 0));
      if (l.qty > left + 1e-9) throw new BadRequestException(`Only ${Math.max(0, left)} of ${sl.description} is still to be dispatched${pending.get(String(sl._id)) ? ' (some is on a dispatch waiting for approval)' : ''}`);
      return { variantId: String(sl.variantId), qty: l.qty, salesLineId: sl._id };
    });
    if (!lines.length) throw new BadRequestException('Say how many of each product go out');
    const mv = await this.stock.raise(eid, actor, { kind: 'dispatch', storeId: dto.storeId, lines, reason: dto.note, salesOrderId: so._id, refLabel: `${soNo(so.number)} · ${so.customerName}`, vehicle: dto.vehicle, challanNo: dto.challanNo });
    so.history.push(historyEntry(actor, 'dispatch_requested', `Dispatch ${lines.length === 1 ? `of ${lines[0].qty} × ${so.lines.find((x) => eq(x._id, lines[0].salesLineId))?.description}` : `of ${lines.length} products`} raised - waiting for approval`, dto.note));
    await so.save();
    return mv;
  }

  /** Quantity of each order line already on (non-cancelled) invoices. */
  private async invoicedByLine(eid: string, soId: Types.ObjectId) {
    const rows = await this.invoices.aggregate([{ $match: { enterpriseId: oid(eid), salesOrderId: soId, status: { $ne: 'cancelled' } } }, { $unwind: '$lines' }, { $match: { 'lines.salesLineId': { $ne: null } } }, { $group: { _id: '$lines.salesLineId', q: { $sum: '$lines.qty' } } }]);
    return new Map(rows.map((r) => [String(r._id), r4(r.q)]));
  }

  /** A draft Factory invoice for what has been dispatched and not invoiced yet. */
  async invoice(eid: string, actor: AuthUser, id: string) {
    if (!actor.modules.has('billing')) throw new BadRequestException('Billing is not switched on for your company');
    if (!canBillManage(actor, 'furniture')) throw new ForbiddenException('You cannot create Factory invoices');
    const so = await this.load(eid, id);
    if (['draft', 'cancelled'].includes(so.status)) throw new BadRequestException('Only a confirmed order can be invoiced');
    const done = await this.invoicedByLine(eid, so._id);
    const lines = so.lines.map((l) => ({ l, qty: r4(l.dispatchedQty - (done.get(String(l._id)) ?? 0)) })).filter((x) => x.qty > 1e-9);
    if (!lines.length) throw new BadRequestException('Everything dispatched on this order is already invoiced');
    const ent = await this.enterprises.findById(oid(eid)).lean();
    const rate = ent?.settings?.defaultTaxPercent ?? 18;
    const t = computeTotals(lines.map(({ l, qty }) => ({ description: l.description, hsn: l.hsn, qty, unitPrice: l.unitPrice, taxPercent: l.taxPercent, salesLineId: String(l._id), variantId: String(l.variantId) } as any)), so.taxTreatment, rate);
    const inv = await this.invoices.create({
      enterpriseId: oid(eid), projectId: null, salesOrderId: so._id, salesOrderNumber: soNo(so.number), kind: 'furniture',
      customerName: so.customerName, customerContact: so.customerContact, customerGstin: so.customerGstin, customerAddress: so.billingAddress, taxTreatment: so.taxTreatment, taxRatePercent: rate,
      notes: so.customerRef ? `Customer order ref: ${so.customerRef}` : undefined, createdBy: oid(actor.sub),
      ...t, lines: t.lines.map((l: any) => ({ ...l, deliverableId: null, salesLineId: oid(l.salesLineId), variantId: oid(l.variantId) })),
      history: [historyEntry(actor, 'created', `Drafted from sales order ${soNo(so.number)} for ${so.customerName}`, undefined, { total: t.totalAmount })],
    });
    so.history.push(historyEntry(actor, 'invoiced', `Draft invoice raised for ${lines.map(({ l, qty }) => `${qty} × ${l.description}`).join(', ')}`, undefined, { total: inv.totalAmount }));
    await so.save();
    this.audit.record(actor, 'invoice.created', 'invoice', inv._id, { total: inv.totalAmount, salesOrder: so.number });
    return inv;
  }

  async list(eid: string, actor: AuthUser, q: { status?: string; q?: string; customerId?: string; from?: string; to?: string; page?: number; limit?: number }) {
    const filter: any = { enterpriseId: oid(eid) };
    if (q.status === 'open') filter.status = { $in: ['confirmed', 'partly_dispatched'] };
    else if (q.status) filter.status = q.status;
    if (q.customerId) filter.customerId = oid(q.customerId);
    if (q.from || q.to) filter.orderDate = { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lte: q.to } : {}) };
    if (q.q?.trim()) {
      const t = q.q.trim();
      const rx = new RegExp(escapeRegex(t), 'i');
      const num = /^(?:so-?)?0*(\d+)$/i.exec(t);
      filter.$or = [...(num ? [{ number: +num[1] }] : []), { customerName: rx }, { customerRef: rx }, { 'lines.description': rx }];
    }
    const page = q.page ?? 1;
    const limit = Math.min(q.limit ?? 30, 100);
    const [rows, total] = await Promise.all([this.orders.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(), this.orders.countDocuments(filter)]);
    return {
      items: rows.map((so) => {
        const qty = so.lines.reduce((a, l) => a + l.qty, 0), sent = so.lines.reduce((a, l) => a + l.dispatchedQty, 0);
        return { id: String(so._id), number: so.number, code: soNo(so.number), customerId: String(so.customerId), customerName: so.customerName, orderDate: so.orderDate, expectedDate: so.expectedDate ?? null, customerRef: so.customerRef ?? null, status: so.status, lines: so.lines.length, summary: so.lines.map((l) => `${l.qty} × ${l.description}`).join(', '), qty: r4(qty), dispatchedQty: r4(sent), totalAmount: so.totalAmount, createdAt: (so as any).createdAt };
      }),
      total, page, limit,
    };
  }

  async detail(eid: string, actor: AuthUser, id: string) {
    const so = await this.orders.findOne({ _id: oid(id), enterpriseId: oid(eid) }).lean();
    if (!so) throw new NotFoundException('Sales order not found');
    const [pending, invoiced, moves, invs] = await Promise.all([
      this.pendingByLine(eid, so._id),
      this.invoicedByLine(eid, so._id),
      this.moves.find({ enterpriseId: oid(eid), salesOrderId: so._id }).sort({ createdAt: -1 }).lean(),
      canBillView(actor, 'furniture') ? this.invoices.find({ enterpriseId: oid(eid), salesOrderId: so._id }).sort({ createdAt: -1 }).select('invoiceNumber status totalAmount paidAmount createdAt').lean() : Promise.resolve([]),
    ]);
    const vs = await this.products.variantOptions(eid, { includeInactive: 'true' });
    const stockOf = new Map(vs.map((v) => [v.id, v]));
    const cost = seesCost(actor);
    const people = await this.users.refs([so.createdBy, so.confirmedBy]);
    const open = ['confirmed', 'partly_dispatched'].includes(so.status);
    const dispatchedCost = r2(so.lines.reduce((a, l) => a + l.dispatchedCost, 0));
    const dispatchedValue = r2(so.lines.reduce((a, l) => a + l.dispatchedQty * l.unitPrice, 0));
    return {
      ...so, id: String(so._id), _id: undefined, code: soNo(so.number), customerId: String(so.customerId),
      createdByName: so.createdBy ? people.get(String(so.createdBy))?.name ?? null : null, confirmedByName: so.confirmedBy ? people.get(String(so.confirmedBy))?.name ?? null : null,
      lines: so.lines.map((l: any) => {
        const v = stockOf.get(String(l.variantId));
        return {
          ...l, id: String(l._id), _id: undefined, variantId: String(l.variantId), productId: String(l.productId), itemId: String(l.itemId), dispatchedCost: cost ? l.dispatchedCost : undefined,
          pendingQty: pending.get(String(l._id)) ?? 0, invoicedQty: invoiced.get(String(l._id)) ?? 0, remainingQty: r4(Math.max(0, l.qty - l.dispatchedQty - (pending.get(String(l._id)) ?? 0))),
          inStock: v?.qty ?? 0, stores: v?.stores ?? [],
        };
      }),
      dispatches: await this.stock.decorate(eid, actor, moves),
      invoices: invs.map((i: any) => ({ id: String(i._id), invoiceNumber: i.invoiceNumber ?? null, status: i.status, totalAmount: i.totalAmount, paidAmount: i.paidAmount, createdAt: i.createdAt })),
      ...(cost ? { margin: { dispatchedValue, dispatchedCost, profit: r2(dispatchedValue - dispatchedCost), pct: dispatchedValue ? r2(((dispatchedValue - dispatchedCost) / dispatchedValue) * 100) : null } } : {}),
      can: {
        edit: so.status === 'draft' && actor.permissions.has(PERM.salesManage),
        editDetails: !['cancelled', 'closed', 'dispatched'].includes(so.status) && actor.permissions.has(PERM.salesManage),
        confirm: so.status === 'draft' && actor.permissions.has(PERM.salesManage),
        cancel: !['cancelled', 'closed'].includes(so.status) && !so.lines.some((l) => l.dispatchedQty > 0) && actor.permissions.has(PERM.salesManage),
        close: ['confirmed', 'partly_dispatched', 'dispatched'].includes(so.status) && actor.permissions.has(PERM.salesManage),
        dispatch: open && actor.permissions.has(PERM.dispatch),
        invoice: !['draft', 'cancelled'].includes(so.status) && actor.modules.has('billing') && canBillManage(actor, 'furniture') && so.lines.some((l) => l.dispatchedQty - (invoiced.get(String(l._id)) ?? 0) > 1e-9),
      },
    };
  }
}

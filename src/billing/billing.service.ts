import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { AuthUser } from '../common/decorators';
import { oid } from '../common/db/objectid';
import { CounterService } from '../common/counter.service';
import { addDays, todayIn } from '../common/utils/dates';
import { r2 } from '../common/utils/num';
import { historyEntry } from '../common/history';
import { UsersService } from '../org/users.service';
import { AuditService } from '../audit/audit.service';
import { Enterprise } from '../platform/enterprise.schema';
import { Deliverable, Project } from '../projects/projects.schemas';
import { LINE_CODE, LINE_KEYS, LineKey, billManageableLines, billViewableLines, canBillManage, canBillView, defaultLine, lineLabel } from '../projects/lines';
import { ExecCostEntry } from '../execution/execution.schemas';
import { Invoice } from './billing.schemas';
import { SalesOrder } from '../products/products.schemas';

export interface Markups { wastagePercent: number; overheadPercent: number; profitPercent: number }

/**
 * Cost -> selling price: wastage and overhead are each a percentage of the cost alone (no overhead on wastage);
 * profit is on everything before it - cost + wastage + overhead.
 * Everything is returned so the invoice can show exactly how the price was built.
 */
export function priceFromCost(cost: number, m: Markups) {
  const wastage = r2((cost * m.wastagePercent) / 100);
  const overhead = r2((cost * m.overheadPercent) / 100);
  const profit = r2(((cost + wastage + overhead) * m.profitPercent) / 100);
  return { cost: r2(cost), wastage, overhead, profit, price: r2(cost + wastage + overhead + profit) };
}

interface LineIn {
  description: string;
  hsn?: string;
  qty: number;
  unitPrice: number;
  taxPercent?: number | null;
  deliverableId?: string | null;
  /** product sales: the sales order line and variant this line bills */
  salesLineId?: string | null;
  variantId?: string | null;
  fromCost?: boolean;
  projectCost?: boolean;
  costOverride?: number | null;
  realCost?: number | null;
  costBase?: number | null;
  wastageAmount?: number | null;
  overheadAmount?: number | null;
  profitAmount?: number | null;
}

export function computeTotals(lines: LineIn[], treatment: 'intra_state' | 'inter_state', defaultRate: number) {
  let subtotal = 0;
  let totalTax = 0;
  const out = lines.map((l) => {
    const amount = r2(l.qty * l.unitPrice);
    const tax = r2(amount * ((l.taxPercent ?? defaultRate) / 100));
    subtotal += amount;
    totalTax += tax;
    return { ...l, lineTotal: amount, taxAmount: tax };
  });
  subtotal = r2(subtotal);
  totalTax = r2(totalTax);
  const half = r2(totalTax / 2);
  return {
    lines: out,
    subtotal,
    totalTax,
    cgst: treatment === 'intra_state' ? half : 0,
    sgst: treatment === 'intra_state' ? r2(totalTax - half) : 0,
    igst: treatment === 'inter_state' ? totalTax : 0,
    totalAmount: r2(subtotal + totalTax),
  };
}

@Injectable()
export class BillingService {
  private assertView(actor: AuthUser, kind: LineKey) {
    if (!canBillView(actor, kind)) throw new ForbiddenException(`You do not have access to ${lineLabel(kind)} invoices`);
  }
  private assertManage(actor: AuthUser, kind: LineKey) {
    if (!canBillManage(actor, kind)) throw new ForbiddenException(`You cannot create or change ${lineLabel(kind)} invoices`);
  }

  constructor(
    @InjectModel(Invoice.name) private readonly invoices: Model<Invoice>,
    @InjectModel(Project.name) private readonly projects: Model<Project>,
    @InjectModel(Deliverable.name) private readonly deliverables: Model<Deliverable>,
    @InjectModel(Enterprise.name) private readonly enterprises: Model<Enterprise>,
    @InjectModel(ExecCostEntry.name) private readonly execCost: Model<ExecCostEntry>,
    @InjectModel(SalesOrder.name) private readonly salesOrders: Model<SalesOrder>,
    private readonly counters: CounterService,
    private readonly audit: AuditService,
    private readonly users: UsersService,
  ) {}

  async list(eid: string, actor: AuthUser, q: { kind?: string; status?: string; projectId?: string; q?: string; page?: number; limit?: number }) {
    const visible = billViewableLines(actor);
    const base: any = { enterpriseId: oid(eid), kind: { $in: visible } };
    if (q.status) base.status = q.status;
    if (q.projectId) base.projectId = oid(q.projectId);
    if (q.q) base.$or = [{ customerName: new RegExp(q.q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') }, { invoiceNumber: new RegExp(q.q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') }];
    const filter = q.kind ? { ...base, kind: visible.includes(q.kind as LineKey) ? q.kind : { $in: [] } } : base;
    const page = q.page ?? 1;
    const limit = Math.min(q.limit ?? 30, 100);
    const [items, total, counts] = await Promise.all([this.invoices.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit), this.invoices.countDocuments(filter), this.invoices.aggregate([{ $match: base }, { $group: { _id: '$kind', n: { $sum: 1 } } }])]);
    return {
      items, total, page, limit,
      counts: Object.fromEntries(visible.map((k) => [k, counts.find((c: any) => c._id === k)?.n ?? 0])),
      lines: LINE_KEYS.filter((k) => visible.includes(k)).map((k) => ({ key: k, label: lineLabel(k), canManage: canBillManage(actor, k) })),
    };
  }

  async get(eid: string, actor: AuthUser, id: string) {
    const inv = await this.invoices.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!inv) throw new NotFoundException('Invoice not found');
    this.assertView(actor, inv.kind ?? 'studio');
    const ent = await this.enterprises.findById(oid(eid)).lean();
    const people = await this.users.refs([inv.createdBy, inv.issuedBy, inv.cancelledBy, ...inv.payments.map((p) => p.recordedBy)]);
    const nm = (x: any) => (x ? people.get(String(x))?.name ?? null : null);
    const o: any = inv.toJSON();
    return { ...o, canManage: canBillManage(actor, inv.kind ?? 'studio'), createdByName: nm(inv.createdBy), issuedByName: nm(inv.issuedBy), cancelledByName: nm(inv.cancelledBy), payments: o.payments.map((p: any) => ({ ...p, recordedByName: nm(p.recordedBy) })), seller: ent ? { name: ent.name, legalName: ent.legalName, gstNumber: ent.gstNumber, addressLine1: ent.addressLine1, addressLine2: ent.addressLine2, city: ent.city, state: ent.state, pincode: ent.pincode, contactEmail: ent.contactEmail, contactPhone: ent.contactPhone } : null };
  }

  /** Deliverables of a project with how much of their cost / price has already been invoiced - to pick lines from. */
  async billable(eid: string, actor: AuthUser, projectId: string, kind: LineKey = 'studio') {
    this.assertView(actor, kind);
    const p = await this.projects.findOne({ _id: oid(projectId), enterpriseId: oid(eid) }).lean();
    if (!p) throw new NotFoundException('Project not found');
    const ds = await this.deliverables.find({ enterpriseId: oid(eid), projectId: p._id, isHidden: { $ne: true }, kind }).select('name materialCost laborCost totalCost').sort({ order: 1 }).lean();
    const invoiced = await this.invoices.aggregate([
      { $match: { enterpriseId: oid(eid), projectId: p._id, kind, status: { $ne: 'cancelled' } } },
      { $unwind: '$lines' },
      { $match: { 'lines.deliverableId': { $ne: null } } },
      { $group: { _id: '$lines.deliverableId', amount: { $sum: '$lines.lineTotal' } } },
    ]);
    const m = new Map(invoiced.map((i) => [String(i._id), i.amount]));
    const out: any = { project: { id: String(p._id), name: p.name, customer: p.customer?.name ?? null, customerContact: p.customer?.contact ?? null }, deliverables: ds.map((d: any) => ({ id: String(d._id), name: d.name, materialCost: d.materialCost, laborCost: d.laborCost, totalCost: d.totalCost, invoicedAmount: m.get(String(d._id)) ?? 0 })) };
    if (kind === 'execution') {
      // the project's real execution cost, and how much of it earlier invoices already billed (their cost base)
      const billed = await this.invoices.aggregate([
        { $match: { enterpriseId: oid(eid), projectId: p._id, kind, status: { $ne: 'cancelled' } } },
        { $unwind: '$lines' },
        { $match: { 'lines.projectCost': true } },
        { $group: { _id: null, cost: { $sum: { $multiply: ['$lines.costBase', '$lines.qty'] } }, amount: { $sum: '$lines.lineTotal' } } },
      ]);
      out.execution = { realCost: await this.projectRealCost(eid, p._id), billedCost: r2(billed[0]?.cost ?? 0), billedAmount: r2(billed[0]?.amount ?? 0) };
    }
    return out;
  }

  /** Real cost of an execution project: the sum of its cost ledger (material on receipt, work orders as executed). */
  private async projectRealCost(eid: string, projectId: any) {
    const r = await this.execCost.aggregate([{ $match: { enterpriseId: oid(eid), projectId: oid(projectId) } }, { $group: { _id: null, total: { $sum: '$amount' } } }]);
    return r2(r[0]?.total ?? 0);
  }

  private async validateLines(eid: string, projectId: any, lines: LineIn[], kind: LineKey) {
    const ids = [...new Set(lines.map((l) => l.deliverableId).filter(Boolean) as string[])];
    if (ids.length && (await this.deliverables.countDocuments({ _id: { $in: ids.map(oid) }, enterpriseId: oid(eid), projectId })) !== ids.length) throw new BadRequestException('Some deliverables do not belong to this project');
    if (ids.length && (await this.deliverables.countDocuments({ _id: { $in: ids.map(oid) }, kind })) !== ids.length) throw new BadRequestException(`A ${lineLabel(kind).toLowerCase()} invoice can only bill ${lineLabel(kind).toLowerCase()} deliverables`);
  }

  /**
   * Lines marked "from cost" are (re)priced from the real cost - a deliverable's booked cost, or (execution) the project's
   * real cost - so the price matches the books. The cost can be changed: an override is used instead and the real cost is
   * kept next to it.
   */
  private async applyCosts(eid: string, lines: LineIn[], m: Markups, projectId?: any): Promise<LineIn[]> {
    const ids = [...new Set(lines.filter((l) => l.fromCost && l.deliverableId && !l.projectCost).map((l) => l.deliverableId as string))];
    const costs = new Map((ids.length ? await this.deliverables.find({ _id: { $in: ids.map(oid) }, enterpriseId: oid(eid) }).select('materialCost laborCost totalCost').lean() : []).map((d: any) => [String(d._id), d.totalCost ?? (d.materialCost ?? 0) + (d.laborCost ?? 0)]));
    const projectReal = lines.some((l) => l.fromCost && l.projectCost) && projectId ? await this.projectRealCost(eid, projectId) : 0;
    return lines.map((l) => {
      const fromProject = !!(l.fromCost && l.projectCost);
      if (!l.fromCost || (!l.deliverableId && !fromProject)) return { ...l, fromCost: false, projectCost: false, costOverride: null, realCost: null, costBase: null, wastageAmount: null, overheadAmount: null, profitAmount: null };
      const real = fromProject ? projectReal : costs.get(l.deliverableId!) ?? 0;
      const base = l.costOverride !== undefined && l.costOverride !== null ? l.costOverride : real;
      const p = priceFromCost(base, m);
      return { ...l, fromCost: true, projectCost: fromProject, deliverableId: fromProject ? null : l.deliverableId, realCost: r2(real), costOverride: l.costOverride ?? null, costBase: p.cost, wastageAmount: p.wastage, overheadAmount: p.overhead, profitAmount: p.profit, unitPrice: p.price };
    });
  }

  async create(eid: string, actor: AuthUser, dto: any) {
    const p = await this.projects.findOne({ _id: oid(dto.projectId), enterpriseId: oid(eid) });
    if (!p) throw new NotFoundException('Project not found');
    const kind: LineKey = dto.kind ?? defaultLine(actor, billManageableLines(actor));
    this.assertManage(actor, kind);
    await this.validateLines(eid, p._id, dto.lines, kind);
    const ent = await this.enterprises.findById(oid(eid)).lean();
    const rate = dto.taxRatePercent ?? ent?.settings?.defaultTaxPercent ?? 18;
    const treatment = dto.taxTreatment ?? 'intra_state';
    const markups: Markups = { wastagePercent: dto.wastagePercent ?? 0, overheadPercent: dto.overheadPercent ?? 0, profitPercent: dto.profitPercent ?? 0 };
    const t = computeTotals(await this.applyCosts(eid, dto.lines, markups, p._id), treatment, rate);
    const inv = await this.invoices.create({
      enterpriseId: oid(eid), projectId: p._id, projectName: p.name, kind,
      customerName: dto.customerName ?? p.customer?.name ?? 'Customer', customerContact: dto.customerContact ?? p.customer?.contact, customerGstin: dto.customerGstin, customerAddress: dto.customerAddress ?? p.customer?.address,
      taxTreatment: treatment, taxRatePercent: rate, ...markups, notes: dto.notes, dueDate: dto.dueDate, createdBy: oid(actor.sub),
      ...t, lines: t.lines.map((l) => ({ ...l, deliverableId: l.deliverableId ? oid(l.deliverableId) : null })),
      history: [historyEntry(actor, 'created', `Drafted a ${lineLabel(kind).toLowerCase()} invoice for ${dto.customerName ?? p.customer?.name ?? 'the customer'} on ${p.name}`, dto.notes, { total: t.totalAmount })],
    });
    this.audit.record(actor, 'invoice.created', 'invoice', inv._id, { total: inv.totalAmount });
    return inv;
  }

  async update(eid: string, actor: AuthUser, id: string, dto: any) {
    const inv = await this.invoices.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!inv) throw new NotFoundException('Invoice not found');
    this.assertManage(actor, inv.kind ?? 'studio');
    if (inv.status !== 'draft') throw new BadRequestException('Only a draft invoice can be edited');
    const lines = dto.lines ?? inv.lines.map((l) => ({ description: l.description, hsn: l.hsn, qty: l.qty, unitPrice: l.unitPrice, taxPercent: l.taxPercent, deliverableId: l.deliverableId ? String(l.deliverableId) : null, fromCost: l.fromCost, salesLineId: l.salesLineId ? String(l.salesLineId) : null, variantId: l.variantId ? String(l.variantId) : null }));
    if (inv.salesOrderId) {
      // a product sale's lines stay tied to the sales order lines they bill
      const known = new Set(inv.lines.map((l) => String(l.salesLineId ?? '')));
      if (lines.some((l: LineIn) => !l.salesLineId || !known.has(String(l.salesLineId)))) throw new BadRequestException('A sales order invoice can only bill the order\'s lines - change quantities and prices, or raise another invoice from the order');
      // never bill more than went out, counting the order's other invoices
      const so = await this.salesOrders.findOne({ _id: inv.salesOrderId, enterpriseId: oid(eid) }).lean();
      const others = await this.invoices.aggregate([{ $match: { enterpriseId: oid(eid), salesOrderId: inv.salesOrderId, status: { $ne: 'cancelled' }, _id: { $ne: inv._id } } }, { $unwind: '$lines' }, { $group: { _id: '$lines.salesLineId', q: { $sum: '$lines.qty' } } }]);
      for (const l of lines as LineIn[]) {
        const sl = so?.lines.find((x) => String(x._id) === String(l.salesLineId));
        const free = (sl?.dispatchedQty ?? 0) - (others.find((o) => String(o._id) === String(l.salesLineId))?.q ?? 0);
        if (l.qty > free + 1e-9) throw new BadRequestException(`Only ${Math.max(0, r2(free))} of ${sl?.description ?? 'that product'} has been dispatched and not invoiced`);
      }
    }
    await this.validateLines(eid, inv.projectId, lines, inv.kind ?? 'studio');
    const treatment = dto.taxTreatment ?? inv.taxTreatment;
    const rate = dto.taxRatePercent ?? inv.taxRatePercent;
    const markups: Markups = { wastagePercent: dto.wastagePercent ?? inv.wastagePercent ?? 0, overheadPercent: dto.overheadPercent ?? inv.overheadPercent ?? 0, profitPercent: dto.profitPercent ?? inv.profitPercent ?? 0 };
    const t = computeTotals(await this.applyCosts(eid, lines, markups, inv.projectId), treatment, rate);
    Object.assign(inv, { ...markups, taxTreatment: treatment, taxRatePercent: rate, customerName: dto.customerName ?? inv.customerName, customerContact: dto.customerContact ?? inv.customerContact, customerGstin: dto.customerGstin ?? inv.customerGstin, customerAddress: dto.customerAddress ?? inv.customerAddress, notes: dto.notes ?? inv.notes, dueDate: dto.dueDate ?? inv.dueDate, ...t, lines: t.lines.map((l) => ({ ...l, deliverableId: l.deliverableId ? oid(l.deliverableId) : null, salesLineId: l.salesLineId ? oid(l.salesLineId) : null, variantId: l.variantId ? oid(l.variantId) : null })) });
    inv.history.push(historyEntry(actor, 'edited', `Edited the draft (total now ${inv.totalAmount})`, undefined, { total: inv.totalAmount }));
    await inv.save();
    this.audit.record(actor, 'invoice.updated', 'invoice', inv._id, { total: inv.totalAmount });
    return inv;
  }

  async issue(eid: string, actor: AuthUser, id: string) {
    const inv = await this.invoices.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!inv) throw new NotFoundException('Invoice not found');
    this.assertManage(actor, inv.kind ?? 'studio');
    if (inv.status !== 'draft') throw new BadRequestException('Only a draft invoice can be issued');
    if (!inv.lines.length) throw new BadRequestException('Add at least one line');
    const ent = await this.enterprises.findById(oid(eid)).lean();
    const kind: LineKey = inv.kind ?? 'studio';
    // each line has its own series; studio keeps the original counter so numbering carries on
    const n = await this.counters.next(oid(eid), kind === 'studio' ? 'INVOICE' : `INVOICE_${kind.toUpperCase()}`);
    const tz = ent?.settings?.timezone || 'Asia/Kolkata';
    inv.invoiceNumber = `${ent?.settings?.invoicePrefix || 'INV'}-${LINE_CODE[kind]}-${String(n).padStart(5, '0')}`;
    inv.status = 'issued';
    inv.issuedAt = new Date();
    inv.issueDate = todayIn(tz);
    if (!inv.dueDate) inv.dueDate = addDays(inv.issueDate, 15);
    inv.issuedBy = oid(actor.sub);
    inv.history.push(historyEntry(actor, 'issued', `Issued as ${inv.invoiceNumber}, due ${inv.dueDate}`, undefined, { total: inv.totalAmount }));
    await inv.save();
    this.audit.record(actor, 'invoice.issued', 'invoice', inv._id, { number: inv.invoiceNumber });
    return inv;
  }

  async cancel(eid: string, actor: AuthUser, id: string) {
    const inv = await this.invoices.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!inv) throw new NotFoundException('Invoice not found');
    this.assertManage(actor, inv.kind ?? 'studio');
    if (inv.status === 'cancelled') throw new BadRequestException('Already cancelled');
    if (inv.payments.length) throw new BadRequestException('Payments are recorded against this invoice');
    inv.status = 'cancelled';
    inv.cancelledAt = new Date();
    inv.cancelledBy = oid(actor.sub);
    inv.history.push(historyEntry(actor, 'cancelled', `Cancelled${inv.invoiceNumber ? ` ${inv.invoiceNumber}` : ' the draft'}`));
    await inv.save();
    this.audit.record(actor, 'invoice.cancelled', 'invoice', inv._id);
    return inv;
  }

  async pay(eid: string, actor: AuthUser, id: string, dto: { amount: number; method: string; reference?: string; notes?: string; paidOn?: string }) {
    const inv = await this.invoices.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!inv) throw new NotFoundException('Invoice not found');
    this.assertView(actor, inv.kind ?? 'studio');
    if (!['issued', 'partially_paid'].includes(inv.status)) throw new BadRequestException('Payments can only be recorded against an issued invoice');
    const remaining = r2(inv.totalAmount - inv.paidAmount);
    if (dto.amount > remaining + 0.001) throw new BadRequestException(`Cannot record more than the balance (${remaining.toFixed(2)})`);
    const ent = await this.enterprises.findById(oid(eid)).lean();
    inv.payments.push({ amount: dto.amount, method: dto.method, reference: dto.reference, notes: dto.notes, paidOn: dto.paidOn ?? todayIn(ent?.settings?.timezone || 'Asia/Kolkata'), recordedBy: oid(actor.sub), recordedAt: new Date() } as any);
    inv.paidAmount = r2(inv.paidAmount + dto.amount);
    inv.status = inv.paidAmount >= inv.totalAmount - 0.001 ? 'paid' : 'partially_paid';
    inv.history.push(historyEntry(actor, 'payment', `Recorded ${dto.amount} by ${dto.method.replace('_', ' ')}${inv.status === 'paid' ? ' - paid in full' : ` - ${r2(inv.totalAmount - inv.paidAmount)} still due`}`, dto.notes, { value: dto.amount, invoiceNo: dto.reference }));
    await inv.save();
    this.audit.record(actor, 'invoice.payment', 'invoice', inv._id, { amount: dto.amount });
    return inv;
  }

  /** Receivables with ageing buckets. */
  async receivables(eid: string, actor: AuthUser, kind?: string) {
    const visible = billViewableLines(actor);
    const ent = await this.enterprises.findById(oid(eid)).lean();
    const today = todayIn(ent?.settings?.timezone || 'Asia/Kolkata');
    const open = await this.invoices.find({ enterpriseId: oid(eid), kind: kind && visible.includes(kind as LineKey) ? kind : { $in: visible }, status: { $in: ['issued', 'partially_paid'] } }).lean();
    const buckets = { current: 0, d1_30: 0, d31_60: 0, d61_plus: 0 };
    const byCustomer = new Map<string, number>();
    let total = 0;
    for (const i of open) {
      const due = r2(i.totalAmount - i.paidAmount);
      total += due;
      const late = i.dueDate && i.dueDate < today ? Math.floor((Date.parse(today) - Date.parse(i.dueDate)) / 86400000) : 0;
      if (late <= 0) buckets.current += due;
      else if (late <= 30) buckets.d1_30 += due;
      else if (late <= 60) buckets.d31_60 += due;
      else buckets.d61_plus += due;
      byCustomer.set(i.customerName, r2((byCustomer.get(i.customerName) ?? 0) + due));
    }
    return { total: r2(total), buckets: Object.fromEntries(Object.entries(buckets).map(([k, v]) => [k, r2(v)])), byCustomer: [...byCustomer].map(([customer, due]) => ({ customer, due })).sort((a, b) => b.due - a.due), openInvoices: open.length };
  }
}

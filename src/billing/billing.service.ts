import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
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
import { Invoice } from './billing.schemas';

interface LineIn {
  description: string;
  hsn?: string;
  qty: number;
  unitPrice: number;
  taxPercent?: number | null;
  deliverableId?: string | null;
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
  constructor(
    @InjectModel(Invoice.name) private readonly invoices: Model<Invoice>,
    @InjectModel(Project.name) private readonly projects: Model<Project>,
    @InjectModel(Deliverable.name) private readonly deliverables: Model<Deliverable>,
    @InjectModel(Enterprise.name) private readonly enterprises: Model<Enterprise>,
    private readonly counters: CounterService,
    private readonly audit: AuditService,
    private readonly users: UsersService,
  ) {}

  async list(eid: string, q: { status?: string; projectId?: string; q?: string; page?: number; limit?: number }) {
    const filter: any = { enterpriseId: oid(eid) };
    if (q.status) filter.status = q.status;
    if (q.projectId) filter.projectId = oid(q.projectId);
    if (q.q) filter.$or = [{ customerName: new RegExp(q.q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') }, { invoiceNumber: new RegExp(q.q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') }];
    const page = q.page ?? 1;
    const limit = Math.min(q.limit ?? 30, 100);
    const [items, total] = await Promise.all([this.invoices.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit), this.invoices.countDocuments(filter)]);
    return { items, total, page, limit };
  }

  async get(eid: string, id: string) {
    const inv = await this.invoices.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!inv) throw new NotFoundException('Invoice not found');
    const ent = await this.enterprises.findById(oid(eid)).lean();
    const people = await this.users.refs([inv.createdBy, inv.issuedBy, inv.cancelledBy, ...inv.payments.map((p) => p.recordedBy)]);
    const nm = (x: any) => (x ? people.get(String(x))?.name ?? null : null);
    const o: any = inv.toJSON();
    return { ...o, createdByName: nm(inv.createdBy), issuedByName: nm(inv.issuedBy), cancelledByName: nm(inv.cancelledBy), payments: o.payments.map((p: any) => ({ ...p, recordedByName: nm(p.recordedBy) })), seller: ent ? { name: ent.name, legalName: ent.legalName, gstNumber: ent.gstNumber, addressLine1: ent.addressLine1, addressLine2: ent.addressLine2, city: ent.city, state: ent.state, pincode: ent.pincode, contactEmail: ent.contactEmail, contactPhone: ent.contactPhone } : null };
  }

  /** Deliverables of a project with how much of their cost / price has already been invoiced - to pick lines from. */
  async billable(eid: string, projectId: string) {
    const p = await this.projects.findOne({ _id: oid(projectId), enterpriseId: oid(eid) }).lean();
    if (!p) throw new NotFoundException('Project not found');
    const ds = await this.deliverables.find({ enterpriseId: oid(eid), projectId: p._id, isHidden: { $ne: true } }).select('name materialCost laborCost totalCost').sort({ order: 1 }).lean();
    const invoiced = await this.invoices.aggregate([
      { $match: { enterpriseId: oid(eid), projectId: p._id, status: { $ne: 'cancelled' } } },
      { $unwind: '$lines' },
      { $match: { 'lines.deliverableId': { $ne: null } } },
      { $group: { _id: '$lines.deliverableId', amount: { $sum: '$lines.lineTotal' } } },
    ]);
    const m = new Map(invoiced.map((i) => [String(i._id), i.amount]));
    return { project: { id: String(p._id), name: p.name, customer: p.customer }, deliverables: ds.map((d: any) => ({ id: String(d._id), name: d.name, materialCost: d.materialCost, laborCost: d.laborCost, totalCost: d.totalCost, invoicedAmount: m.get(String(d._id)) ?? 0 })) };
  }

  private async validateLines(eid: string, projectId: any, lines: LineIn[]) {
    const ids = [...new Set(lines.map((l) => l.deliverableId).filter(Boolean) as string[])];
    if (ids.length && (await this.deliverables.countDocuments({ _id: { $in: ids.map(oid) }, enterpriseId: oid(eid), projectId })) !== ids.length) throw new BadRequestException('Some deliverables do not belong to this project');
  }

  async create(eid: string, actor: AuthUser, dto: any) {
    const p = await this.projects.findOne({ _id: oid(dto.projectId), enterpriseId: oid(eid) });
    if (!p) throw new NotFoundException('Project not found');
    await this.validateLines(eid, p._id, dto.lines);
    const ent = await this.enterprises.findById(oid(eid)).lean();
    const rate = dto.taxRatePercent ?? ent?.settings?.defaultTaxPercent ?? 18;
    const treatment = dto.taxTreatment ?? 'intra_state';
    const t = computeTotals(dto.lines, treatment, rate);
    const inv = await this.invoices.create({
      enterpriseId: oid(eid), projectId: p._id, projectName: p.name,
      customerName: dto.customerName ?? p.customer?.name ?? 'Customer', customerContact: dto.customerContact ?? p.customer?.contact, customerGstin: dto.customerGstin, customerAddress: dto.customerAddress ?? p.customer?.address,
      taxTreatment: treatment, taxRatePercent: rate, notes: dto.notes, dueDate: dto.dueDate, createdBy: oid(actor.sub),
      ...t, lines: t.lines.map((l) => ({ ...l, deliverableId: l.deliverableId ? oid(l.deliverableId) : null })),
      history: [historyEntry(actor, 'created', `Drafted an invoice for ${dto.customerName ?? p.customer?.name ?? 'the customer'} on ${p.name}`, dto.notes, { total: t.totalAmount })],
    });
    this.audit.record(actor, 'invoice.created', 'invoice', inv._id, { total: inv.totalAmount });
    return inv;
  }

  async update(eid: string, actor: AuthUser, id: string, dto: any) {
    const inv = await this.invoices.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!inv) throw new NotFoundException('Invoice not found');
    if (inv.status !== 'draft') throw new BadRequestException('Only a draft invoice can be edited');
    const lines = dto.lines ?? inv.lines.map((l) => ({ description: l.description, hsn: l.hsn, qty: l.qty, unitPrice: l.unitPrice, taxPercent: l.taxPercent, deliverableId: l.deliverableId ? String(l.deliverableId) : null }));
    await this.validateLines(eid, inv.projectId, lines);
    const treatment = dto.taxTreatment ?? inv.taxTreatment;
    const rate = dto.taxRatePercent ?? inv.taxRatePercent;
    const t = computeTotals(lines, treatment, rate);
    Object.assign(inv, { taxTreatment: treatment, taxRatePercent: rate, customerName: dto.customerName ?? inv.customerName, customerContact: dto.customerContact ?? inv.customerContact, customerGstin: dto.customerGstin ?? inv.customerGstin, customerAddress: dto.customerAddress ?? inv.customerAddress, notes: dto.notes ?? inv.notes, dueDate: dto.dueDate ?? inv.dueDate, ...t, lines: t.lines.map((l) => ({ ...l, deliverableId: l.deliverableId ? oid(l.deliverableId) : null })) });
    inv.history.push(historyEntry(actor, 'edited', `Edited the draft (total now ${inv.totalAmount})`, undefined, { total: inv.totalAmount }));
    await inv.save();
    this.audit.record(actor, 'invoice.updated', 'invoice', inv._id, { total: inv.totalAmount });
    return inv;
  }

  async issue(eid: string, actor: AuthUser, id: string) {
    const inv = await this.invoices.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!inv) throw new NotFoundException('Invoice not found');
    if (inv.status !== 'draft') throw new BadRequestException('Only a draft invoice can be issued');
    if (!inv.lines.length) throw new BadRequestException('Add at least one line');
    const ent = await this.enterprises.findById(oid(eid)).lean();
    const n = await this.counters.next(oid(eid), 'INVOICE');
    const tz = ent?.settings?.timezone || 'Asia/Kolkata';
    inv.invoiceNumber = `${ent?.settings?.invoicePrefix || 'INV'}-${String(n).padStart(5, '0')}`;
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
  async receivables(eid: string) {
    const ent = await this.enterprises.findById(oid(eid)).lean();
    const today = todayIn(ent?.settings?.timezone || 'Asia/Kolkata');
    const open = await this.invoices.find({ enterpriseId: oid(eid), status: { $in: ['issued', 'partially_paid'] } }).lean();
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

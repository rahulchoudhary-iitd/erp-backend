import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import ExcelJS from 'exceljs';
import { Model } from 'mongoose';
import { oid } from '../common/db/objectid';
import { toCsv } from '../common/utils/csv';
import { r2, r4 } from '../common/utils/num';
import { InventoryGroup, InventoryItem, LedgerEntry, Movement, StockAdjustment, StockBalance, StockLocation } from '../inventory/inventory.schemas';
import { PurchaseOrder } from '../procurement/procurement.schemas';
import { Deliverable, Project } from '../projects/projects.schemas';
import { LabourLog } from '../timetracking/time.schemas';

export interface Table {
  title: string;
  columns: string[];
  rows: Array<Array<string | number | null>>;
}

export async function tableFile(t: Table, format: 'csv' | 'xlsx') {
  const name = t.title.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  if (format === 'csv') return { filename: `${name}.csv`, contentType: 'text/csv', buffer: Buffer.from(toCsv([t.columns, ...t.rows])) };
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(t.title.slice(0, 30));
  ws.addRow(t.columns).font = { bold: true };
  t.rows.forEach((r) => ws.addRow(r));
  ws.columns.forEach((c) => (c.width = 18));
  return { filename: `${name}.xlsx`, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: Buffer.from(await wb.xlsx.writeBuffer()) };
}

@Injectable()
export class ReportsService {
  constructor(
    @InjectModel(LedgerEntry.name) private readonly ledger: Model<LedgerEntry>,
    @InjectModel(Deliverable.name) private readonly deliverables: Model<Deliverable>,
    @InjectModel(Project.name) private readonly projects: Model<Project>,
    @InjectModel(LabourLog.name) private readonly labour: Model<LabourLog>,
    @InjectModel(StockAdjustment.name) private readonly adjustments: Model<StockAdjustment>,
    @InjectModel(PurchaseOrder.name) private readonly pos: Model<PurchaseOrder>,
    @InjectModel(Movement.name) private readonly movements: Model<Movement>,
    @InjectModel(StockBalance.name) private readonly balances: Model<StockBalance>,
    @InjectModel(InventoryItem.name) private readonly items: Model<InventoryItem>,
    @InjectModel(InventoryGroup.name) private readonly groups: Model<InventoryGroup>,
    @InjectModel(StockLocation.name) private readonly locations: Model<StockLocation>,
  ) {}

  /** Net material per item for a deliverable: issued, returned, wasted and the resulting cost. */
  async deliverableCost(eid: string, id: string) {
    const d = await this.deliverables.findOne({ _id: oid(id), enterpriseId: oid(eid) }).lean();
    if (!d) throw new NotFoundException('Deliverable not found');
    const rows = await this.ledger.aggregate([
      { $match: { enterpriseId: oid(eid), deliverableId: d._id, type: { $in: ['issue', 'consume', 'return_in'] } } },
      { $group: { _id: { item: '$itemId', type: '$type' }, qty: { $sum: { $abs: '$qtyDelta' } }, value: { $sum: { $multiply: [{ $abs: '$qtyDelta' }, '$unitCost'] } } } },
    ]);
    const waste = await this.adjustments.aggregate([{ $match: { enterpriseId: oid(eid), deliverableId: d._id, kind: 'wastage', status: 'approved' } }, { $group: { _id: '$itemId', qty: { $sum: '$qty' }, value: { $sum: { $abs: '$valueImpact' } } } }]);
    const items = new Map((await this.items.find({ _id: { $in: [...new Set([...rows.map((r) => r._id.item), ...waste.map((w) => w._id)])] } }).select('name unit').lean()).map((i) => [String(i._id), i]));
    const by = new Map<string, any>();
    for (const r of rows) {
      const k = String(r._id.item);
      const cur = by.get(k) ?? { itemId: k, name: items.get(k)?.name, unit: items.get(k)?.unit, issuedQty: 0, issuedValue: 0, returnedQty: 0, returnedValue: 0, wastedQty: 0, wastedValue: 0 };
      if (r._id.type === 'return_in') { cur.returnedQty += r.qty; cur.returnedValue += r.value; }
      else { cur.issuedQty += r.qty; cur.issuedValue += r.value; }
      by.set(k, cur);
    }
    for (const w of waste) {
      const k = String(w._id);
      const cur = by.get(k) ?? { itemId: k, name: items.get(k)?.name, unit: items.get(k)?.unit, issuedQty: 0, issuedValue: 0, returnedQty: 0, returnedValue: 0, wastedQty: 0, wastedValue: 0 };
      cur.wastedQty += w.qty; cur.wastedValue += w.value;
      by.set(k, cur);
    }
    const materials = [...by.values()].map((m) => ({ ...m, netQty: r4(m.issuedQty - m.returnedQty), netValue: r2(m.issuedValue - m.returnedValue), issuedQty: r4(m.issuedQty), returnedQty: r4(m.returnedQty), wastedQty: r4(m.wastedQty), issuedValue: r2(m.issuedValue), returnedValue: r2(m.returnedValue), wastedValue: r2(m.wastedValue), wastePct: m.issuedQty ? r2((m.wastedQty / m.issuedQty) * 100) : 0 })).sort((a, b) => b.netValue - a.netValue);
    const stages = await this.labour.aggregate([{ $match: { enterpriseId: oid(eid), deliverableId: d._id } }, { $group: { _id: '$stage', hours: { $sum: { $ifNull: ['$hours', 0] } }, cost: { $sum: '$cost' } } }, { $sort: { cost: -1 } }]);
    return {
      deliverable: { id: String(d._id), name: d.name, materialCost: d.materialCost, laborCost: d.laborCost, totalCost: d.totalCost, trackedMinutes: d.trackedMinutes },
      materials,
      labourByStage: stages.map((s) => ({ stage: s._id ?? 'unknown', hours: r4(s.hours), cost: r2(s.cost) })),
    };
  }

  async projectCost(eid: string, id: string) {
    const p = await this.projects.findOne({ _id: oid(id), enterpriseId: oid(eid) }).lean();
    if (!p) throw new NotFoundException('Project not found');
    const ds = await this.deliverables.find({ enterpriseId: oid(eid), projectId: p._id, isHidden: { $ne: true } }).sort({ order: 1 }).lean();
    const rows = ds.map((d) => ({ id: String(d._id), name: d.name, status: d.status, materialCost: r2(d.materialCost), laborCost: r2(d.laborCost), totalCost: r2(d.totalCost), minutes: d.trackedMinutes }));
    const sum = (k: 'materialCost' | 'laborCost' | 'totalCost') => r2(rows.reduce((a, r) => a + r[k], 0));
    const direct = r2(p.directMaterialCost ?? 0);
    const total = r2(sum('totalCost') + direct);
    return { project: { id: String(p._id), name: p.name, code: p.code, budget: p.budget }, deliverables: rows, totals: { materialCost: sum('materialCost'), laborCost: sum('laborCost'), directMaterialCost: direct, totalCost: total }, budgetUsedPct: p.budget ? r2((total / p.budget) * 100) : null };
  }

  /** What is still due from vendors, and what has been dispatched but not yet received. */
  async pendingReceipts(eid: string) {
    const pos = await this.pos.find({ enterpriseId: oid(eid), status: { $in: ['approved', 'partially_received'] } }).lean();
    const dueOf = (l: { qty: number; receivedQty: number; closedQty?: number }) => l.qty - l.receivedQty - (l.closedQty ?? 0);
    const vendorDue = pos.flatMap((po) => po.lines.filter((l) => dueOf(l) > 1e-9).map((l) => ({ poNumber: po.poNumber, vendor: po.vendorSnapshot?.name, item: l.itemName, unit: l.unit, ordered: l.qty, received: l.receivedQty, due: r4(dueOf(l)), value: r2(dueOf(l) * l.unitPrice), expectedDate: po.expectedDate ?? null, deliverTo: po.deliverToName })));
    const mvs = await this.movements.find({ enterpriseId: oid(eid), status: 'dispatched' }).lean();
    const items = new Map((await this.items.find({ _id: { $in: mvs.map((m) => m.itemId) } }).select('name unit').lean()).map((i) => [String(i._id), i]));
    const locs = new Map((await this.locations.find({ enterpriseId: oid(eid) }).select('name').lean()).map((l) => [String(l._id), l.name]));
    const inTransit = mvs.map((m) => ({ id: String(m._id), type: m.type, item: items.get(String(m.itemId))?.name, unit: items.get(String(m.itemId))?.unit, qty: m.qty, value: r2(m.qty * m.unitCost), from: m.fromLocationId ? locs.get(String(m.fromLocationId)) : null, to: m.toLocationId ? locs.get(String(m.toLocationId)) : null, since: m.dispatchedAt }));
    return { vendorDue, inTransit, totals: { vendorDueValue: r2(vendorDue.reduce((a, r) => a + r.value, 0)), inTransitValue: r2(inTransit.reduce((a, r) => a + r.value, 0)) } };
  }

  async purchases(eid: string, from?: string, to?: string): Promise<Table & { totals: { amount: number } }> {
    const match: any = { enterpriseId: oid(eid), type: 'purchase_receipt' };
    if (from || to) match.createdAt = { ...(from ? { $gte: new Date(from) } : {}), ...(to ? { $lte: new Date(`${to}T23:59:59.999Z`) } : {}) };
    const rows = await this.ledger.find(match).sort({ createdAt: 1 }).lean();
    const items = new Map((await this.items.find({ _id: { $in: rows.map((r) => r.itemId) } }).select('name unit').lean()).map((i) => [String(i._id), i]));
    const out = rows.map((r) => [(r as any).createdAt ? new Date((r as any).createdAt).toISOString().slice(0, 10) : '', items.get(String(r.itemId))?.name ?? '', items.get(String(r.itemId))?.unit ?? '', r.qtyDelta, r.unitCost, r2(r.qtyDelta * r.unitCost), r.note ?? ''] as Array<string | number | null>);
    return { title: 'Purchases', columns: ['Date', 'Item', 'Unit', 'Qty', 'Unit cost', 'Amount', 'Reference'], rows: out, totals: { amount: r2(out.reduce((a, r) => a + (r[5] as number), 0)) } };
  }

  async stockValuation(eid: string): Promise<Table & { totals: { value: number } }> {
    const bal = await this.balances.find({ enterpriseId: oid(eid), qty: { $ne: 0 } }).lean();
    const items = new Map((await this.items.find({ _id: { $in: bal.map((b) => b.itemId) } }).lean()).map((i) => [String(i._id), i]));
    const groups = new Map((await this.groups.find({ enterpriseId: oid(eid) }).lean()).map((g) => [String(g._id), g.name]));
    const locs = new Map((await this.locations.find({ enterpriseId: oid(eid) }).lean()).map((l) => [String(l._id), l.name]));
    const rows = bal.map((b) => {
      const i: any = items.get(String(b.itemId));
      return [groups.get(String(i?.groupId)) ?? '', i?.name ?? '', locs.get(String(b.locationId)) ?? '', i?.unit ?? '', b.qty, b.avgCost, r2(b.qty * b.avgCost)] as Array<string | number | null>;
    }).sort((a, b) => String(a[0]).localeCompare(String(b[0])) || String(a[1]).localeCompare(String(b[1])));
    return { title: 'Stock valuation', columns: ['Group', 'Item', 'Location', 'Unit', 'Qty', 'Avg cost', 'Value'], rows, totals: { value: r2(rows.reduce((a, r) => a + (r[6] as number), 0)) } };
  }

  async wastage(eid: string, from?: string, to?: string) {
    const match: any = { enterpriseId: oid(eid), kind: 'wastage', status: 'approved' };
    if (from || to) match.decidedAt = { ...(from ? { $gte: new Date(from) } : {}), ...(to ? { $lte: new Date(`${to}T23:59:59.999Z`) } : {}) };
    const rows = await this.adjustments.find(match).sort({ decidedAt: -1 }).lean();
    const ds = new Map((await this.deliverables.find({ _id: { $in: rows.map((r) => r.deliverableId).filter(Boolean) } }).select('name').lean()).map((d) => [String(d._id), d.name]));
    return { items: rows.map((r: any) => ({ id: String(r._id), number: r.number, item: r.itemName, qty: r.qty, reason: r.reason, deliverable: r.deliverableId ? ds.get(String(r.deliverableId)) : null, value: r2(Math.abs(r.valueImpact)), date: r.decidedAt })), totalValue: r2(rows.reduce((a, r) => a + Math.abs(r.valueImpact), 0)) };
  }
}

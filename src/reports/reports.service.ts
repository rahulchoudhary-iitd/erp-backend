import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import ExcelJS from 'exceljs';
import { Model, Types } from 'mongoose';
import { oid } from '../common/db/objectid';
import { toCsv } from '../common/utils/csv';
import { escapeRegex } from '../common/utils/pagination';
import { r2, r4 } from '../common/utils/num';
import { InventoryCategory, InventoryGroup, InventoryItem, LedgerEntry, Movement, StockAdjustment, StockBalance, StockLocation } from '../inventory/inventory.schemas';
import { ToolsService } from '../inventory/tools.service';
import { PurchaseOrder } from '../procurement/procurement.schemas';
import { AuthUser } from '../common/decorators';
import { ExecCostEntry } from '../execution/execution.schemas';
import { canViewLine, enabledLines, LineKey, lineLabel, viewableLines } from '../projects/lines';
import { Deliverable, Project } from '../projects/projects.schemas';
import { LabourLog } from '../timetracking/time.schemas';
import { WorkCalendarService } from '../hr/attendance/calendar.service';
import { Comment } from '../projects/projects.schemas';
import { deliverablePct } from '../projects/progress';
import { zonedToInstant } from '../common/utils/dates';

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
    @InjectModel(ExecCostEntry.name) private readonly execCost: Model<ExecCostEntry>,
    @InjectModel(StockBalance.name) private readonly balances: Model<StockBalance>,
    @InjectModel(InventoryItem.name) private readonly items: Model<InventoryItem>,
    @InjectModel(InventoryGroup.name) private readonly groups: Model<InventoryGroup>,
    @InjectModel(InventoryCategory.name) private readonly categoriesModel: Model<InventoryCategory>,
    @InjectModel(StockLocation.name) private readonly locations: Model<StockLocation>,
    @InjectModel(Comment.name) private readonly comments: Model<Comment>,
    private readonly toolsSvc: ToolsService,
    private readonly cal: WorkCalendarService,
  ) {}

  /** Tools used on a project or deliverable: shown on their own and never part of its cost (they come back to the store). */
  private async toolsOf(eid: string, scope: { projectId?: Types.ObjectId; deliverableId?: Types.ObjectId }) {
    return (await this.toolsSvc.holdings(eid, null, { projectId: scope.projectId ? String(scope.projectId) : undefined, deliverableId: scope.deliverableId ? String(scope.deliverableId) : undefined, status: 'all' })).items;
  }

  /**
   * Every inventory item issued to / returned from / wasted on each deliverable (key = deliverable id), plus, with `siteProjectId`,
   * material consumed straight on the project and not tied to a deliverable (key = 'site').
   */
  private async materialsOf(eid: string, deliverableIds: Types.ObjectId[], siteProjectId?: Types.ObjectId) {
    const types = { $in: ['issue', 'consume', 'return_in'] };
    const scopes: any[] = [{ deliverableId: { $in: deliverableIds } }];
    if (siteProjectId) scopes.push({ projectId: siteProjectId, deliverableId: null });
    const [rows, waste] = await Promise.all([
      this.ledger.aggregate([
        { $match: { enterpriseId: oid(eid), type: types, $or: scopes } },
        { $group: { _id: { d: { $ifNull: ['$deliverableId', 'site'] }, item: '$itemId', type: '$type' }, qty: { $sum: { $abs: '$qtyDelta' } }, value: { $sum: { $multiply: [{ $abs: '$qtyDelta' }, '$unitCost'] } } } },
      ]),
      this.adjustments.aggregate([{ $match: { enterpriseId: oid(eid), deliverableId: { $in: deliverableIds }, kind: 'wastage', status: 'approved' } }, { $group: { _id: { d: '$deliverableId', item: '$itemId' }, qty: { $sum: '$qty' }, value: { $sum: { $abs: '$valueImpact' } } } }]),
    ]);
    const items = new Map((await this.items.find({ _id: { $in: [...new Set([...rows.map((r) => String(r._id.item)), ...waste.map((w) => String(w._id.item))])].map(oid) } }).select('name unit sku groupId categoryId').lean()).map((i: any) => [String(i._id), i]));
    const cats = new Map((await this.categoriesModel.find({ _id: { $in: [...items.values()].map((i: any) => i.categoryId) } }).select('name').lean()).map((c: any) => [String(c._id), c.name]));
    const by = new Map<string, any>();
    const row = (d: string, k: string) => {
      const key = `${d}|${k}`;
      if (!by.has(key)) { const i: any = items.get(k); by.set(key, { d, itemId: k, name: i?.name, unit: i?.unit, sku: i?.sku, category: cats.get(String(i?.categoryId)) ?? null, issuedQty: 0, issuedValue: 0, returnedQty: 0, returnedValue: 0, wastedQty: 0, wastedValue: 0 }); }
      return by.get(key);
    };
    for (const r of rows) {
      const cur = row(String(r._id.d), String(r._id.item));
      if (r._id.type === 'return_in') { cur.returnedQty += r.qty; cur.returnedValue += r.value; } else { cur.issuedQty += r.qty; cur.issuedValue += r.value; }
    }
    for (const w of waste) { const cur = row(String(w._id.d), String(w._id.item)); cur.wastedQty += w.qty; cur.wastedValue += w.value; }
    const out = new Map<string, any[]>();
    for (const { d, ...m } of by.values()) {
      const line = { ...m, netQty: r4(m.issuedQty - m.returnedQty), netValue: r2(m.issuedValue - m.returnedValue), issuedQty: r4(m.issuedQty), returnedQty: r4(m.returnedQty), wastedQty: r4(m.wastedQty), issuedValue: r2(m.issuedValue), returnedValue: r2(m.returnedValue), wastedValue: r2(m.wastedValue), wastePct: m.issuedQty ? r2((m.wastedQty / m.issuedQty) * 100) : 0 };
      out.set(d, [...(out.get(d) ?? []), line]);
    }
    for (const list of out.values()) list.sort((a, b) => b.netValue - a.netValue);
    return out;
  }

  /** Net material per item for a deliverable: issued, returned, wasted and the resulting cost. */
  async deliverableCost(eid: string, actor: AuthUser, id: string) {
    const d = await this.deliverables.findOne({ _id: oid(id), enterpriseId: oid(eid) }).lean();
    if (!d) throw new NotFoundException('Deliverable not found');
    if (!canViewLine(actor, (d.kind ?? 'studio') as LineKey)) throw new ForbiddenException(`You cannot see ${lineLabel(d.kind ?? 'studio').toLowerCase()} costs`);
    const materials = (await this.materialsOf(eid, [d._id])).get(String(d._id)) ?? [];
    const stages = await this.labour.aggregate([{ $match: { enterpriseId: oid(eid), deliverableId: d._id } }, { $group: { _id: '$stage', hours: { $sum: { $ifNull: ['$hours', 0] } }, cost: { $sum: '$cost' } } }, { $sort: { cost: -1 } }]);
    return {
      deliverable: { id: String(d._id), name: d.name, materialCost: d.materialCost, laborCost: d.laborCost, totalCost: d.totalCost, trackedMinutes: d.trackedMinutes },
      materials,
      /** not part of the cost */
      tools: await this.toolsOf(eid, { deliverableId: d._id }),
      labourByStage: stages.map((s) => ({ stage: s._id ?? 'unknown', hours: r4(s.hours), cost: r2(s.cost) })),
    };
  }

  /**
   * Cost of a project by business line, only for the lines this person may see. Studio and furniture cost is booked on
   * their deliverables (furniture also has material consumed straight on the project); execution cost is the execution
   * cost ledger (material received at site, work done on work orders).
   */
  async projectCost(eid: string, actor: AuthUser, id: string, only?: string) {
    const p = await this.projects.findOne({ _id: oid(id), enterpriseId: oid(eid) }).lean();
    if (!p) throw new NotFoundException('Project not found');
    let lines = viewableLines(actor);
    if (only) {
      if (!lines.includes(only as LineKey)) throw new ForbiddenException(`You cannot see ${lineLabel(only).toLowerCase()} costs`);
      lines = [only as LineKey];
    }
    const ds = await this.deliverables.find({ enterpriseId: oid(eid), projectId: p._id, isHidden: { $ne: true }, kind: { $in: lines } }).sort({ order: 1 }).lean();
    const mats = await this.materialsOf(eid, ds.map((d) => d._id), lines.includes('furniture') ? p._id : undefined);
    const rows = ds.map((d) => ({ id: String(d._id), name: d.name, kind: d.kind ?? 'studio', status: d.status, dueDate: d.dueDate ?? null, materialCost: r2(d.materialCost), laborCost: r2(d.laborCost), totalCost: r2(d.totalCost), minutes: d.trackedMinutes, materials: mats.get(String(d._id)) ?? [] }));
    const siteMaterials = mats.get('site') ?? [];
    // the same item across deliverables (and on site), so purchasing can see what the project really consumes
    const rollup = new Map<string, any>();
    for (const [where, list] of [...rows.map((r) => [r.name, r.materials] as const), ['On site', siteMaterials] as const]) {
      for (const m of list as any[]) {
        const cur = rollup.get(m.itemId) ?? { itemId: m.itemId, name: m.name, unit: m.unit, sku: m.sku, category: m.category, issuedQty: 0, returnedQty: 0, wastedQty: 0, netQty: 0, netValue: 0, wastedValue: 0, usedIn: [] as string[] };
        cur.issuedQty = r4(cur.issuedQty + m.issuedQty); cur.returnedQty = r4(cur.returnedQty + m.returnedQty); cur.wastedQty = r4(cur.wastedQty + m.wastedQty);
        cur.netQty = r4(cur.netQty + m.netQty); cur.netValue = r2(cur.netValue + m.netValue); cur.wastedValue = r2(cur.wastedValue + m.wastedValue);
        cur.usedIn.push(where);
        rollup.set(m.itemId, cur);
      }
    }
    const items = [...rollup.values()].sort((a, b) => b.netValue - a.netValue);
    const exec = lines.includes('execution')
      ? await this.execCost.aggregate([{ $match: { enterpriseId: oid(eid), projectId: p._id } }, { $group: { _id: { $cond: [{ $eq: ['$category', 'material'] }, 'material', 'other'] }, amount: { $sum: '$amount' } } }])
      : [];
    const execOf = (k: string) => r2(exec.find((e) => e._id === k)?.amount ?? 0);
    const budgets: any = (p as any).budgets;
    const byLine = lines.map((k) => {
      const mine = rows.filter((r) => r.kind === k);
      const sum = (f: 'materialCost' | 'laborCost' | 'totalCost') => r2(mine.reduce((a, r) => a + r[f], 0));
      const direct = k === 'furniture' ? r2(p.directMaterialCost ?? 0) : 0;
      // execution deliverables carry no booked cost of their own - the execution ledger is the real cost
      const execMaterial = k === 'execution' ? execOf('material') : 0, execOther = k === 'execution' ? execOf('other') : 0;
      const materialCost = r2(sum('materialCost') + direct + execMaterial), laborCost = r2(sum('laborCost') + execOther);
      return { key: k, label: lineLabel(k), deliverables: mine.length, materialCost, laborCost, directMaterialCost: direct, totalCost: r2(sum('totalCost') + direct + execMaterial + execOther), budget: r2(budgets?.[k] ?? 0) };
    });
    const total = (f: 'materialCost' | 'laborCost' | 'directMaterialCost' | 'totalCost') => r2(byLine.reduce((a, l) => a + l[f], 0));
    // budget: the visible lines' own budgets; a single (pre-line) budget only when every line is visible
    const lineBudget = r2(byLine.reduce((a, l) => a + l.budget, 0));
    const seesAll = !only && lines.length === enabledLines(actor).length;
    const budget = lineBudget || (seesAll ? p.budget ?? 0 : 0);
    const totalCost = total('totalCost');
    return {
      project: { id: String(p._id), name: p.name, code: p.code, budget },
      lines: byLine,
      deliverables: rows,
      siteMaterials,
      items,
      /** tools issued for the project (any deliverable or none): listed separately, never part of the cost */
      tools: await this.toolsOf(eid, { projectId: p._id }),
      totals: { materialCost: total('materialCost'), laborCost: total('laborCost'), directMaterialCost: total('directMaterialCost'), totalCost },
      budgetUsedPct: budget ? r2((totalCost / budget) * 100) : null,
    };
  }

  /** What is still due from vendors, and what has been dispatched but not yet received. */
  async pendingReceipts(eid: string) {
    const pos = await this.pos.find({ enterpriseId: oid(eid), status: { $in: ['approved', 'partially_received'] } }).lean();
    const dueOf = (l: { qty: number; receivedQty: number; returnedQty?: number; closedQty?: number }) => l.qty - l.receivedQty + (l.returnedQty ?? 0) - (l.closedQty ?? 0);
    const vendorDue = pos.flatMap((po) => po.lines.filter((l) => dueOf(l) > 1e-9).map((l) => ({ poNumber: po.poNumber, vendor: po.vendorSnapshot?.name, item: l.itemName, unit: l.unit, ordered: l.qty, received: r4(l.receivedQty - (l.returnedQty ?? 0)), due: r4(dueOf(l)), value: r2(dueOf(l) * l.unitPrice), expectedDate: po.expectedDate ?? null, deliverTo: po.deliverToName })));
    const mvs = await this.movements.find({ enterpriseId: oid(eid), status: 'dispatched' }).lean();
    const items = new Map((await this.items.find({ _id: { $in: mvs.map((m) => m.itemId) } }).select('name unit').lean()).map((i) => [String(i._id), i]));
    const locs = new Map((await this.locations.find({ enterpriseId: oid(eid) }).select('name').lean()).map((l) => [String(l._id), l.name]));
    const inTransit = mvs.map((m) => ({ id: String(m._id), type: m.type, item: items.get(String(m.itemId))?.name, unit: items.get(String(m.itemId))?.unit, qty: m.qty, value: r2(m.qty * m.unitCost), from: m.fromLocationId ? locs.get(String(m.fromLocationId)) : null, to: m.toLocationId ? locs.get(String(m.toLocationId)) : null, since: m.dispatchedAt }));
    return { vendorDue, inTransit, totals: { vendorDueValue: r2(vendorDue.reduce((a, r) => a + r.value, 0)), inTransitValue: r2(inTransit.reduce((a, r) => a + r.value, 0)) } };
  }

  async purchases(eid: string, from?: string, to?: string): Promise<Table & { totals: { amount: number } }> {
    const match: any = { enterpriseId: oid(eid), type: { $in: ['purchase_receipt', 'purchase_return'] } };
    if (from || to) match.createdAt = { ...(from ? { $gte: new Date(from) } : {}), ...(to ? { $lte: new Date(`${to}T23:59:59.999Z`) } : {}) };
    const rows = await this.ledger.find(match).sort({ createdAt: 1 }).lean();
    const items = new Map((await this.items.find({ _id: { $in: rows.map((r) => r.itemId) } }).select('name unit').lean()).map((i) => [String(i._id), i]));
    const out = rows.map((r) => [(r as any).createdAt ? new Date((r as any).createdAt).toISOString().slice(0, 10) : '', items.get(String(r.itemId))?.name ?? '', items.get(String(r.itemId))?.unit ?? '', r.qtyDelta, r.unitCost, r2(r.qtyDelta * r.unitCost), r.note ?? ''] as Array<string | number | null>);
    return { title: 'Purchases', columns: ['Date', 'Item', 'Unit', 'Qty', 'Unit cost', 'Amount', 'Reference'], rows: out, totals: { amount: r2(out.reduce((a, r) => a + (r[5] as number), 0)) } };
  }

  /**
   * What happened on each factory deliverable on one day: progress moved, stage changes, hours and units logged by workers,
   * material issued, and the notes people left. Progress and stage changes come from the system entries on the deliverable's thread.
   */
  async dailyProgress(eid: string, date: string, projectId?: string) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new BadRequestException('Give the day as YYYY-MM-DD');
    const tz = await this.cal.timezone(eid);
    const from = zonedToInstant(`${date} 00:00:00`, tz);
    const next = new Date(Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10) + 1));
    const to = zonedToInstant(`${next.toISOString().slice(0, 10)} 00:00:00`, tz);
    const E = oid(eid);
    const scope: any = { enterpriseId: E, kind: 'furniture', isHidden: { $ne: true } };
    if (projectId) scope.projectId = oid(projectId);
    const dels = await this.deliverables.find(scope).select('name projectId status statusCategory progressDone progressTotal progressUnit ownerId').lean();
    const ids = dels.map((d) => d._id);
    const [notes, logs, issues] = await Promise.all([
      this.comments.find({ enterpriseId: E, entityType: 'deliverable', entityId: { $in: ids }, createdAt: { $gte: from, $lt: to } } as any).sort({ createdAt: 1 }).lean(),
      this.labour.find({ enterpriseId: E, deliverableId: { $in: ids }, date }).lean(),
      this.ledger.aggregate([{ $match: { enterpriseId: E, deliverableId: { $in: ids }, type: 'issue', createdAt: { $gte: from, $lt: to } } }, { $group: { _id: '$deliverableId', value: { $sum: { $multiply: [{ $abs: '$qtyDelta' }, '$unitCost'] } }, lines: { $sum: 1 } } }]),
    ]);
    const pm = new Map((await this.projects.find({ _id: { $in: dels.map((d) => d.projectId) } }).select('name').lean()).map((p: any) => [String(p._id), p.name as string]));
    const pctOf = (txt: string) => { const m = /^([\d.]+) of ([\d.]+)/.exec(txt.trim()); return m && +m[2] > 0 ? Math.round((+m[1] / +m[2]) * 1000) / 10 : 0; };
    const rows = [];
    for (const d of dels as any[]) {
      const mine = notes.filter((c: any) => String(c.entityId) === String(d._id));
      const prog = mine.filter((c: any) => c.system && c.body.startsWith('Progress: '));
      const stage = mine.filter((c: any) => c.system && c.body.startsWith('Status changed: '));
      const said = mine.filter((c: any) => !c.system && c.body?.trim());
      const work = logs.filter((l: any) => String(l.deliverableId) === String(d._id));
      const iss = issues.find((x: any) => String(x._id) === String(d._id));
      if (!prog.length && !stage.length && !said.length && !work.length && !iss) continue;
      let moved: string | null = null, points = 0;
      if (prog.length) {
        const first = (prog[0] as any).body.slice(10).split(' → ')[0], last = (prog[prog.length - 1] as any).body.split(' → ').slice(1).join(' → ');
        moved = `${first} → ${last}`;
        points = Math.round((pctOf(last) - pctOf(first)) * 10) / 10;
      }
      const workers = [...new Set(work.map((l: any) => l.workerName).filter(Boolean))];
      rows.push({
        deliverableId: String(d._id), projectId: String(d.projectId), project: pm.get(String(d.projectId)) ?? '', deliverable: d.name, stage: d.status,
        stageChanges: stage.map((c: any) => c.body.replace('Status changed: ', '')),
        progressMoved: moved, progressPoints: points, progressNow: deliverablePct(d),
        workers, hours: r2(work.reduce((a: number, l: any) => a + (l.hours ?? 0), 0)), unitsDone: r2(work.reduce((a: number, l: any) => a + (l.unitsCompleted ?? 0), 0)),
        materialIssued: r2(iss?.value ?? 0),
        notes: said.map((c: any) => `${c.authorName ?? ''}: ${c.body.trim()}`),
      });
    }
    rows.sort((a, b) => a.project.localeCompare(b.project) || a.deliverable.localeCompare(b.deliverable));
    return {
      date, rows,
      summary: { projects: new Set(rows.map((r) => r.projectId)).size, deliverables: rows.length, progressed: rows.filter((r) => r.progressMoved).length, hours: r2(rows.reduce((a, r) => a + r.hours, 0)), workers: new Set(rows.flatMap((r) => r.workers)).size, materialIssued: r2(rows.reduce((a, r) => a + r.materialIssued, 0)) },
    };
  }

  /** The daily report as a downloadable sheet. */
  async dailyProgressTable(eid: string, date: string, projectId?: string): Promise<Table> {
    const r = await this.dailyProgress(eid, date, projectId);
    return {
      title: `Daily progress ${date}`,
      columns: ['Project', 'Deliverable', 'Stage', 'Stage changes', 'Progress today', 'Progress points', 'Progress now %', 'Workers', 'Hours', 'Units done', 'Material issued value', 'Notes'],
      rows: r.rows.map((x) => [x.project, x.deliverable, x.stage, x.stageChanges.join('; '), x.progressMoved, x.progressPoints, x.progressNow, x.workers.join(', '), x.hours, x.unitsDone, x.materialIssued, x.notes.join(' | ')] as Array<string | number | null>),
    };
  }

  /** Purchase orders added up per vendor: what was ordered, credited back, and what is still to arrive. */
  async vendorOrders(eid: string, from?: string, to?: string): Promise<Table & { totals: { netAmount: number } }> {
    const match: any = { enterpriseId: oid(eid), status: { $in: ['approved', 'partially_received', 'fully_received', 'closed'] } };
    if (from || to) match.createdAt = { ...(from ? { $gte: new Date(from) } : {}), ...(to ? { $lte: new Date(`${to}T23:59:59.999Z`) } : {}) };
    const pos = await this.pos.find(match).select('vendorId vendorSnapshot totalAmount creditTotal status lines').lean();
    const by = new Map<string, { name: string; count: number; open: number; amount: number; credit: number; pending: number }>();
    for (const po of pos as any[]) {
      const k = String(po.vendorId);
      const v = by.get(k) ?? { name: po.vendorSnapshot?.name ?? '', count: 0, open: 0, amount: 0, credit: 0, pending: 0 };
      v.count += 1;
      if (['approved', 'partially_received'].includes(po.status)) v.open += 1;
      v.amount += po.totalAmount ?? 0;
      v.credit += po.creditTotal ?? 0;
      v.pending += po.lines.reduce((a: number, l: any) => a + Math.max(0, l.qty - l.receivedQty + (l.returnedQty ?? 0) - (l.closedQty ?? 0)) * l.unitPrice, 0);
      by.set(k, v);
    }
    const rows = [...by.values()].sort((a, b) => b.amount - a.amount).map((v) => [v.name, v.count, v.open, r2(v.amount), r2(v.credit), r2(v.amount - v.credit), r2(v.pending)] as Array<string | number | null>);
    return { title: 'Vendor-wise purchase orders', columns: ['Vendor', 'POs', 'Open POs', 'Order amount', 'Credits', 'Net amount', 'Pending value'], rows, totals: { netAmount: r2(rows.reduce((a, r) => a + (r[5] as number), 0)) } };
  }

  /** Stock valuation; takes the same filters as the Stock page so the file matches what is on screen. */
  async stockValuation(eid: string, f: { q?: string; groupId?: string; categoryId?: string; plantId?: string; locationId?: string; kind?: string; lowOnly?: boolean; activeOnly?: boolean } = {}): Promise<Table & { totals: { value: number } }> {
    const E = oid(eid);
    const itemFilter: any = { enterpriseId: E };
    // as on the Stock page: finished products only when asked for
    itemFilter.isProduct = f.kind === 'products' ? true : { $ne: true };
    if (f.kind === 'tools') itemFilter.isTool = true;
    else if (f.kind === 'materials') itemFilter.isTool = { $ne: true };
    if (f.activeOnly) itemFilter.active = true;
    if (f.groupId) itemFilter.groupId = oid(f.groupId);
    if (f.categoryId) itemFilter.categoryId = oid(f.categoryId);
    const term = f.q?.trim();
    if (term) { const rx = new RegExp(escapeRegex(term), 'i'); itemFilter.$or = [{ name: rx }, { sku: rx }]; }
    const filtered = true; // the product / material split always narrows the items
    const itemDocs = filtered ? await this.items.find(itemFilter).lean() : null;
    // a plant means the stock in that plant's stores; a store narrows it further
    const plantStores = f.plantId && !f.locationId ? (await this.locations.find({ enterpriseId: E, plantId: oid(f.plantId) }).select('_id').lean()).map((l) => l._id) : null;
    const match: any = { enterpriseId: E, qty: { $ne: 0 } };
    if (itemDocs) match.itemId = { $in: itemDocs.map((i) => i._id) };
    if (f.locationId) match.locationId = oid(f.locationId);
    else if (plantStores) match.locationId = { $in: plantStores };
    let bal = await this.balances.find(match).lean();
    const items = new Map((itemDocs ?? (await this.items.find({ _id: { $in: bal.map((b) => b.itemId) } }).lean())).map((i) => [String(i._id), i]));
    if (f.lowOnly) {
      // low = what the filtered stock holds of an item is at or under its reorder level (as on the Stock page)
      const qty = new Map<string, number>();
      for (const b of bal) qty.set(String(b.itemId), (qty.get(String(b.itemId)) ?? 0) + b.qty);
      bal = bal.filter((b) => { const lvl = (items.get(String(b.itemId)) as any)?.reorderLevel; return lvl !== null && lvl !== undefined && (qty.get(String(b.itemId)) ?? 0) <= lvl; });
    }
    const groups = new Map((await this.groups.find({ enterpriseId: E }).lean()).map((g) => [String(g._id), g.name]));
    const locs = new Map((await this.locations.find({ enterpriseId: E }).lean()).map((l) => [String(l._id), l.name]));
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

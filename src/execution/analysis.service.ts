import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { oid } from '../common/db/objectid';
import { r2, r4 } from '../common/utils/num';
import { Enterprise } from '../platform/enterprise.schema';
import { Project } from '../projects/projects.schemas';
import { ExecBoqService } from './boq.service';
import { BOQ_KINDS, ExecBoq, ExecBoqChange, ExecCostEntry, ExecItem, ExecPo, ExecWorkOrder } from './execution.schemas';
import { poLineDue } from './po.service';

/** Ledger sources through which material arrives at a site (what it cost to get it there). */
const IN_SOURCES = ['store_issue', 'site_transfer_in', 'loan_in', 'local_purchase', 'vendor_purchase'];

const safeDiv = (a: number, b: number) => (Math.abs(b) > 1e-9 ? a / b : 0);

/**
 * BOQ against what actually happened on a project, from several angles: per line (quantity, rate and amount; original vs
 * current BOQ; how it arrived and at what rate), per category, per source of supply, month by month, and an estimate at
 * completion. Cost viewers only.
 */
@Injectable()
export class ExecAnalysisService {
  constructor(
    @InjectModel(Project.name) private readonly projects: Model<Project>,
    @InjectModel(Enterprise.name) private readonly enterprises: Model<Enterprise>,
    @InjectModel(ExecCostEntry.name) private readonly entries: Model<ExecCostEntry>,
    @InjectModel(ExecPo.name) private readonly pos: Model<ExecPo>,
    @InjectModel(ExecWorkOrder.name) private readonly wos: Model<ExecWorkOrder>,
    @InjectModel(ExecBoqChange.name) private readonly changes: Model<ExecBoqChange>,
    @InjectModel(ExecItem.name) private readonly items: Model<ExecItem>,
    @InjectModel(ExecBoq.name) private readonly boqs: Model<ExecBoq>,
    private readonly boq: ExecBoqService,
  ) {}

  async analysis(eid: string, projectId: string) {
    const p = await this.projects.findOne({ _id: oid(projectId), enterpriseId: oid(eid) }).select('name budget budgets').lean();
    if (!p) throw new NotFoundException('Project not found');
    const tz = (await this.enterprises.findById(oid(eid)).select('settings.timezone').lean())?.settings?.timezone ?? 'Asia/Kolkata';
    const match = { enterpriseId: oid(eid), projectId: p._id };
    const [b, usage, byItemSource, bySource, byCategory, monthly, pos, wos, changes] = await Promise.all([
      this.boq.approved(eid, projectId),
      this.boq.usage(eid, projectId),
      this.entries.aggregate([
        { $match: { ...match, itemId: { $ne: null } } },
        { $group: { _id: { item: '$itemId', source: '$source' }, qty: { $sum: '$qty' }, amount: { $sum: '$amount' }, min: { $min: '$unitCost' }, max: { $max: '$unitCost' } } },
      ]),
      this.entries.aggregate([{ $match: match }, { $group: { _id: '$source', amount: { $sum: '$amount' }, entries: { $sum: 1 } } }]),
      this.entries.aggregate([{ $match: match }, { $group: { _id: '$category', amount: { $sum: '$amount' } } }]),
      this.entries.aggregate([
        { $match: match },
        { $group: { _id: { month: { $dateToString: { format: '%Y-%m', date: '$createdAt', timezone: tz } }, category: '$category' }, amount: { $sum: '$amount' } } },
      ]),
      this.pos.find({ ...match, status: { $in: ['approved', 'partially_received'] } }).lean(),
      this.wos.find({ ...match, status: { $in: ['pending_approval', 'approved', 'completed'] } }).lean(),
      this.changes.find({ ...match, status: 'approved' }).sort({ decidedAt: 1 }).lean(),
    ]);

    // ---- original BOQ (version 1), rebuilt from the approved changes
    const original = new Map<string, { qty: number; amount: number }>();
    for (const c of changes) for (const o of c.ops) if (o.op !== 'add' && o.lineId && o.before && !original.has(String(o.lineId))) original.set(String(o.lineId), { qty: o.before.qty, amount: o.before.amount });
    const added = new Set<string>();
    for (const c of changes) for (const o of c.ops) if (o.op === 'add') added.add(o.itemId ? `i:${o.itemId}` : `d:${o.description}`);
    const removedAmount = r2(changes.flatMap((c) => c.ops).filter((o) => o.op === 'remove').reduce((a, o) => a + (o.before?.amount ?? 0), 0));

    // ---- material: what arrived, by source; what is still on order
    const src = new Map<string, Array<{ source: string; qty: number; amount: number; min: number; max: number }>>();
    for (const r of byItemSource) {
      const k = String(r._id.item);
      (src.get(k) ?? src.set(k, []).get(k)!).push({ source: r._id.source, qty: r4(r.qty), amount: r2(r.amount), min: r4(r.min), max: r4(r.max) });
    }
    const ordered = new Map<string, { qty: number; amount: number; lastRate: number }>();
    for (const po of pos) for (const l of po.lines) {
      const due = poLineDue(l);
      const cur = ordered.get(String(l.itemId)) ?? { qty: 0, amount: 0, lastRate: l.rate };
      ordered.set(String(l.itemId), { qty: r4(cur.qty + due), amount: r2(cur.amount + due * l.rate), lastRate: l.rate });
    }
    // ---- work: contracted / executed per BOQ line
    const work = new Map<string, { contractedQty: number; contractedAmount: number; executedQty: number; executedAmount: number; committed: number; orders: number }>();
    const unlinked = { contracted: 0, executed: 0, committed: 0 };
    const woCommittedByKind: Record<string, number> = {};
    for (const w of wos) for (const l of w.lines) {
      const open = w.status === 'approved' ? r2((l.qty - l.executedQty) * l.rate) : 0;
      const counted = w.status !== 'pending_approval';
      if (!l.boqLineId) {
        if (counted) Object.assign(unlinked, { contracted: r2(unlinked.contracted + l.amount), executed: r2(unlinked.executed + l.executedQty * l.rate), committed: r2(unlinked.committed + open) });
        woCommittedByKind[w.type === 'labour' ? 'labour' : 'work'] = r2((woCommittedByKind[w.type === 'labour' ? 'labour' : 'work'] ?? 0) + open);
        continue;
      }
      const k = String(l.boqLineId);
      const cur = work.get(k) ?? { contractedQty: 0, contractedAmount: 0, executedQty: 0, executedAmount: 0, committed: 0, orders: 0 };
      if (counted) Object.assign(cur, { contractedQty: r4(cur.contractedQty + l.qty), contractedAmount: r2(cur.contractedAmount + l.amount), executedQty: r4(cur.executedQty + l.executedQty), executedAmount: r2(cur.executedAmount + l.executedQty * l.rate), committed: r2(cur.committed + open), orders: cur.orders + 1 });
      work.set(k, cur);
    }

    const lines = (b?.lines ?? []).map((l) => {
      const id = String(l._id);
      const orig = original.get(id) ?? (added.has(l.kind === 'material' && l.itemId ? `i:${l.itemId}` : `d:${l.description}`) ? { qty: 0, amount: 0 } : { qty: l.qty, amount: l.amount });
      const base = { id, kind: l.kind, description: l.description, unit: l.unit, itemId: l.itemId ? String(l.itemId) : null, boqQty: l.qty, boqRate: l.rate, boqAmount: l.amount, originalQty: orig.qty, originalAmount: orig.amount };
      if (l.kind === 'material') {
        const sources = src.get(String(l.itemId)) ?? [];
        const actualQty = r4(sources.reduce((a, s) => a + s.qty, 0));
        const actualAmount = r2(sources.reduce((a, s) => a + s.amount, 0));
        const arrived = sources.filter((s) => IN_SOURCES.includes(s.source));
        const inQty = arrived.reduce((a, s) => a + s.qty, 0), inAmount = arrived.reduce((a, s) => a + s.amount, 0);
        const avgRate = r4(safeDiv(inAmount, inQty));
        const u = usage.get(String(l.itemId)) ?? { held: 0, pending: 0, used: 0 };
        const po = ordered.get(String(l.itemId)) ?? { qty: 0, amount: 0, lastRate: 0 };
        // what is still to be bought after what arrived and what is on order, priced at the rate actually paid so far
        const toBuy = Math.max(0, l.qty - actualQty - po.qty);
        const eac = r2(actualAmount + po.amount + toBuy * (avgRate || l.rate));
        return {
          ...base, actualQty, actualAmount, avgRate, minRate: arrived.length ? Math.min(...arrived.map((s) => s.min)) : 0, maxRate: arrived.length ? Math.max(...arrived.map((s) => s.max)) : 0,
          heldQty: u.held, pendingQty: u.pending, committedQty: po.qty, committedAmount: po.amount, lastPoRate: po.lastRate || null,
          sources: sources.map((s) => ({ ...s, avgRate: r4(safeDiv(s.amount, s.qty)) })),
          qtyPct: r2(safeDiv(actualQty, l.qty) * 100), costPct: r2(safeDiv(actualAmount, l.amount) * 100),
          rateVariance: r2((l.rate - avgRate) * inQty), // + = paid less than the BOQ rate
          eac, eacVariance: r2(l.amount - eac),
        };
      }
      const w = work.get(id) ?? { contractedQty: 0, contractedAmount: 0, executedQty: 0, executedAmount: 0, committed: 0, orders: 0 };
      const avgRate = r4(safeDiv(w.contractedAmount, w.contractedQty));
      const eac = r2(w.contractedAmount + Math.max(0, l.qty - w.contractedQty) * l.rate);
      return {
        ...base, actualQty: w.executedQty, actualAmount: w.executedAmount, avgRate, minRate: 0, maxRate: 0, contractedQty: w.contractedQty, contractedAmount: w.contractedAmount, workOrders: w.orders,
        heldQty: 0, pendingQty: 0, committedQty: r4(w.contractedQty - w.executedQty), committedAmount: w.committed, lastPoRate: null, sources: [],
        qtyPct: r2(safeDiv(w.executedQty, l.qty) * 100), costPct: r2(safeDiv(w.executedAmount, l.amount) * 100),
        rateVariance: r2((l.rate - avgRate) * w.contractedQty), eac, eacVariance: r2(l.amount - eac),
      };
    });

    // ---- material that arrived but is not in the BOQ
    const inBoq = new Set((b?.lines ?? []).filter((l) => l.kind === 'material').map((l) => String(l.itemId)));
    const outsideIds = [...src.keys()].filter((k) => !inBoq.has(k));
    const names = new Map((await this.items.find({ _id: { $in: outsideIds.map(oid) } }).select('name unit').lean()).map((i) => [String(i._id), i]));
    const outsideMaterials = outsideIds.map((k) => {
      const s = src.get(k)!;
      return { itemId: k, name: names.get(k)?.name ?? 'Item', unit: names.get(k)?.unit ?? '', qty: r4(s.reduce((a, x) => a + x.qty, 0)), amount: r2(s.reduce((a, x) => a + x.amount, 0)), committedAmount: ordered.get(k)?.amount ?? 0 };
    }).filter((m) => Math.abs(m.amount) > 0.005 || m.committedAmount > 0);

    // ---- categories: BOQ, real (ledger), committed, estimate at completion
    const actualBy = Object.fromEntries(byCategory.map((c) => [c._id, r2(c.amount)]));
    const categories = BOQ_KINDS.map((k) => {
      const ls = lines.filter((l) => l.kind === k);
      const outsideMat = k === 'material' ? outsideMaterials : [];
      const committed = r2(ls.reduce((a, l) => a + l.committedAmount, 0) + outsideMat.reduce((a, m) => a + m.committedAmount, 0) + (woCommittedByKind[k] ?? 0));
      const actual = actualBy[k] ?? 0;
      const lineEac = ls.reduce((a, l) => a + l.eac, 0);
      // what the lines don't cover (outside BOQ) is added at its real + committed value
      const lineActual = ls.reduce((a, l) => a + l.actualAmount, 0);
      const lineCommitted = ls.reduce((a, l) => a + l.committedAmount, 0);
      const eac = r2(lineEac + Math.max(0, actual - lineActual) + Math.max(0, committed - lineCommitted));
      return { key: k, boqAmount: r2(ls.reduce((a, l) => a + l.boqAmount, 0)), originalAmount: r2(ls.reduce((a, l) => a + l.originalAmount, 0)), actual, committed, eac, lines: ls.length };
    }).filter((c) => c.lines || c.actual || c.committed);

    // ---- month by month (with running total)
    const months = [...new Set(monthly.map((m) => m._id.month))].sort();
    let running = 0;
    const timeline = months.map((month) => {
      const row: any = { month };
      for (const k of BOQ_KINDS) row[k] = r2(monthly.filter((m) => m._id.month === month && m._id.category === k).reduce((a, m) => a + m.amount, 0));
      row.total = r2(BOQ_KINDS.reduce((a, k) => a + row[k], 0));
      running += row.total;
      row.cumulative = r2(running);
      return row;
    });

    const sum = (f: (c: any) => number) => r2(categories.reduce((a, c) => a + f(c), 0));
    const boqAmount = r2(b?.totalAmount ?? 0);
    const actual = sum((c) => c.actual), committed = sum((c) => c.committed), eac = sum((c) => c.eac);
    return {
      project: { id: String(p._id), name: p.name },
      boq: b ? { version: b.version, approvedAt: b.approvedAt, changes: changes.length, removedAmount } : null,
      totals: {
        boqAmount, originalBoqAmount: r2(lines.reduce((a, l) => a + l.originalAmount, 0) + removedAmount), budget: r2(p.budgets?.execution || 0),
        actual, committed, forecast: r2(actual + committed), eac, eacVariance: r2(boqAmount - eac),
        rateVariance: r2(lines.reduce((a, l) => a + l.rateVariance, 0)), spentPct: r2(safeDiv(actual, boqAmount) * 100),
      },
      categories,
      sources: bySource.map((s) => ({ source: s._id, amount: r2(s.amount), entries: s.entries })).sort((a, z) => z.amount - a.amount),
      timeline,
      lines,
      outside: { materials: outsideMaterials, workOrders: unlinked },
    };
  }

  /** Every project with an approved BOQ, side by side: BOQ, real, committed, at completion. */
  async portfolio(eid: string) {
    const boqs = await this.boqs.find({ enterpriseId: oid(eid), version: { $gt: 0 } }).select('projectId').lean();
    const out = [];
    for (const b of boqs) {
      const a = await this.analysis(eid, String(b.projectId)).catch(() => null);
      if (!a) continue;
      const lines = a.lines;
      out.push({
        ...a.project, ...a.totals, version: a.boq?.version ?? 0, changes: a.boq?.changes ?? 0,
        linesOver: lines.filter((l) => l.eacVariance < -0.5).length, linesBeyondQty: lines.filter((l) => l.qtyPct > 100).length, lines: lines.length,
        outside: r2(a.outside.materials.reduce((x, m) => x + m.amount, 0) + a.outside.workOrders.executed),
        categories: a.categories.map((c) => ({ key: c.key, boqAmount: c.boqAmount, actual: c.actual, eac: c.eac })),
      });
    }
    return out.sort((x, y) => x.eacVariance - y.eacVariance);
  }
}

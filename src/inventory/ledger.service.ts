import { ForbiddenException, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { AuthUser } from '../common/decorators';
import { eq, oid } from '../common/db/objectid';
import { r2 } from '../common/utils/num';
import { UsersService } from '../org/users.service';
import { Deliverable, Project } from '../projects/projects.schemas';
import { InventoryItem, LedgerEntry, MaterialRequest, StockAdjustment, StockLocation, StockReturn } from './inventory.schemas';

const TYPE_LABEL: Record<string, string> = {
  opening: 'Opening stock', purchase_receipt: 'Purchase received', local_purchase: 'Local purchase', issue: 'Issued to work', consume: 'Consumed', return_in: 'Returned to store',
  return_out: 'Returned out', transfer_out: 'Transfer out', transfer_in: 'Transfer in', adjustment: 'Adjustment',
};

/** The stock transaction trail - every unit that came in or went out, with who, when, why and what it was for. */
@Injectable()
export class LedgerService {
  constructor(
    @InjectModel(LedgerEntry.name) private readonly ledger: Model<LedgerEntry>,
    @InjectModel(InventoryItem.name) private readonly items: Model<InventoryItem>,
    @InjectModel(StockLocation.name) private readonly locations: Model<StockLocation>,
    @InjectModel(MaterialRequest.name) private readonly requests: Model<MaterialRequest>,
    @InjectModel(StockReturn.name) private readonly returns: Model<StockReturn>,
    @InjectModel(StockAdjustment.name) private readonly adjustments: Model<StockAdjustment>,
    @InjectModel(Deliverable.name) private readonly deliverables: Model<Deliverable>,
    @InjectModel(Project.name) private readonly projects: Model<Project>,
    private readonly users: UsersService,
  ) {}

  private filter(eid: string, q: { itemId?: string; locationId?: string; deliverableId?: string; projectId?: string; type?: string; from?: string; to?: string; q?: string }) {
    const f: any = { enterpriseId: oid(eid) };
    if (q.itemId) f.itemId = oid(q.itemId);
    if (q.locationId) f.locationId = oid(q.locationId);
    if (q.deliverableId) f.deliverableId = oid(q.deliverableId);
    if (q.projectId) f.projectId = oid(q.projectId);
    if (q.type) f.type = { $in: q.type.split(',') };
    if (q.from || q.to) f.createdAt = { ...(q.from ? { $gte: new Date(q.from) } : {}), ...(q.to ? { $lte: new Date(`${q.to}T23:59:59.999Z`) } : {}) };
    return f;
  }

  async list(eid: string, q: { itemId?: string; locationId?: string; deliverableId?: string; projectId?: string; type?: string; from?: string; to?: string; q?: string; page?: number; limit?: number }, actor?: AuthUser) {
    // people who can request material but do not run the store may only look at the deliverables they own
    if (actor && !actor.permissions.has('inventory.view')) {
      const d = q.deliverableId ? await this.deliverables.findOne({ _id: oid(q.deliverableId), enterpriseId: oid(eid) }).select('ownerId').lean() : null;
      if (!d || !eq(d.ownerId, actor.sub)) throw new ForbiddenException('You can only see the transactions of deliverables you own');
    }
    const filter = this.filter(eid, q);
    if (q.q?.trim()) {
      const ids = await this.items.find({ enterpriseId: oid(eid), name: new RegExp(q.q.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') }).select('_id').lean();
      filter.itemId = { $in: ids.map((i) => i._id) };
    }
    const page = q.page ?? 1;
    const limit = Math.min(q.limit ?? 50, 200);
    const [rows, total, agg] = await Promise.all([
      this.ledger.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      this.ledger.countDocuments(filter),
      this.ledger.aggregate([
        { $match: filter },
        { $group: { _id: null, inQty: { $sum: { $cond: [{ $gt: ['$qtyDelta', 0] }, '$qtyDelta', 0] } }, outQty: { $sum: { $cond: [{ $lt: ['$qtyDelta', 0] }, { $abs: '$qtyDelta' }, 0] } }, inValue: { $sum: { $cond: [{ $gt: ['$qtyDelta', 0] }, { $multiply: ['$qtyDelta', '$unitCost'] }, 0] } }, outValue: { $sum: { $cond: [{ $lt: ['$qtyDelta', 0] }, { $multiply: [{ $abs: '$qtyDelta' }, '$unitCost'] }, 0] } } } },
      ]),
    ]);
    const ids = (k: string) => [...new Set(rows.map((r: any) => r[k]).filter(Boolean).map(String))];
    const [items, locs, dels, projs, people] = await Promise.all([
      this.items.find({ _id: { $in: ids('itemId') } }).select('name unit sku').lean(),
      this.locations.find({ enterpriseId: oid(eid) }).select('name kind').lean(),
      this.deliverables.find({ _id: { $in: ids('deliverableId') } }).select('name').lean(),
      this.projects.find({ _id: { $in: ids('projectId') } }).select('name').lean(),
      this.users.refs(rows.map((r: any) => r.createdBy)),
    ]);
    const im = new Map(items.map((i: any) => [String(i._id), i]));
    const lm = new Map(locs.map((l: any) => [String(l._id), l]));
    const dm = new Map(dels.map((d: any) => [String(d._id), d.name]));
    const pm = new Map(projs.map((p: any) => [String(p._id), p.name]));

    // the document behind each row, so the screen can link to it
    const lineIds = rows.filter((r: any) => r.refType === 'request_line').map((r: any) => r.refId);
    const reqs = lineIds.length ? await this.requests.find({ enterpriseId: oid(eid), 'lines._id': { $in: lineIds } }).select('number lines._id').lean() : [];
    const reqByLine = new Map<string, any>();
    for (const rq of reqs as any[]) for (const l of rq.lines) reqByLine.set(String(l._id), rq);
    const retIds = rows.filter((r: any) => r.refType === 'return').map((r: any) => r.refId);
    const adjIds = rows.filter((r: any) => r.refType === 'adjustment').map((r: any) => r.refId);
    const [rets, adjs] = await Promise.all([
      retIds.length ? this.returns.find({ _id: { $in: retIds } }).select('number').lean() : [],
      adjIds.length ? this.adjustments.find({ _id: { $in: adjIds } }).select('number reason kind').lean() : [],
    ]);
    const retM = new Map((rets as any[]).map((x) => [String(x._id), x]));
    const adjM = new Map((adjs as any[]).map((x) => [String(x._id), x]));
    const doc = (r: any) => {
      if (r.refType === 'request_line') { const rq = reqByLine.get(String(r.refId)); return rq ? { kind: 'request', number: rq.number, id: String(rq._id), label: `Request #${rq.number}` } : null; }
      if (r.refType === 'return') { const x = retM.get(String(r.refId)); return x ? { kind: 'return', number: x.number, id: String(x._id), label: `Return #${x.number}` } : null; }
      if (r.refType === 'adjustment') { const x = adjM.get(String(r.refId)); return x ? { kind: 'adjustment', number: x.number, id: String(x._id), label: `Adjustment #${x.number}` } : null; }
      if (r.refType === 'po_line') return { kind: 'purchase_order', label: (r.note ?? '').split(' · ')[0] || 'Purchase order' };
      return null;
    };
    const a = agg[0] ?? {};
    return {
      items: rows.map((r: any) => ({
        id: String(r._id), createdAt: r.createdAt, type: r.type, typeLabel: TYPE_LABEL[r.type] ?? r.type, qtyDelta: r.qtyDelta, unitCost: r.unitCost, value: r2(r.qtyDelta * r.unitCost), runningQty: r.runningQty, runningAvg: r.runningAvg, note: r.note,
        itemId: String(r.itemId), itemName: im.get(String(r.itemId))?.name, unit: im.get(String(r.itemId))?.unit, sku: im.get(String(r.itemId))?.sku,
        locationId: String(r.locationId), locationName: lm.get(String(r.locationId))?.name, locationKind: lm.get(String(r.locationId))?.kind,
        deliverableId: r.deliverableId ? String(r.deliverableId) : null, deliverableName: r.deliverableId ? dm.get(String(r.deliverableId)) ?? null : null,
        projectId: r.projectId ? String(r.projectId) : null, projectName: r.projectId ? pm.get(String(r.projectId)) ?? null : null,
        byName: r.createdBy ? people.get(String(r.createdBy))?.name ?? null : null, doc: doc(r),
      })),
      totals: { inQty: a.inQty ?? 0, outQty: a.outQty ?? 0, inValue: r2(a.inValue ?? 0), outValue: r2(a.outValue ?? 0) },
      total, page, limit,
    };
  }
}

import { ForbiddenException, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { AuthUser } from '../common/decorators';
import { eq, oid } from '../common/db/objectid';
import { r2 } from '../common/utils/num';
import { UsersService } from '../org/users.service';
import { Deliverable, Project } from '../projects/projects.schemas';
import { InventoryItem, LedgerEntry, MaterialRequest, StockAdjustment, StockLocation, StockReturn } from './inventory.schemas';

const TYPE_LABEL: Record<string, string> = {
  opening: 'Opening stock', purchase_receipt: 'Purchase received', purchase_return: 'Returned to vendor', tool_issue: 'Tool issued', tool_return: 'Tool returned', local_purchase: 'Local purchase', issue: 'Issued to work', consume: 'Consumed', return_in: 'Returned to store',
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

  private filter(eid: string, q: { itemId?: string; locationId?: string; deliverableId?: string; projectId?: string; plantId?: string; type?: string; from?: string; to?: string; q?: string }) {
    const f: any = { enterpriseId: oid(eid) };
    if (q.plantId) f.plantId = oid(q.plantId);
    if (q.itemId) f.itemId = oid(q.itemId);
    if (q.locationId) f.locationId = oid(q.locationId);
    if (q.deliverableId) f.deliverableId = oid(q.deliverableId);
    if (q.projectId) f.projectId = oid(q.projectId);
    if (q.type) f.type = { $in: q.type.split(',') };
    if (q.from || q.to) f.createdAt = { ...(q.from ? { $gte: new Date(q.from) } : {}), ...(q.to ? { $lte: new Date(`${q.to}T23:59:59.999Z`) } : {}) };
    return f;
  }

  async list(eid: string, q: { itemId?: string; locationId?: string; deliverableId?: string; projectId?: string; plantId?: string; type?: string; from?: string; to?: string; q?: string; page?: number; limit?: number }, actor?: AuthUser) {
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
    const toolIds = rows.filter((r: any) => r.refType === 'tool_issue').map((r: any) => r.refId);
    const toolM = new Map((toolIds.length ? await this.ledger.db.collection('tool_issues').find({ _id: { $in: toolIds } }).project({ number: 1 }).toArray() : []).map((x: any) => [String(x._id), x]));
    const adjM = new Map((adjs as any[]).map((x) => [String(x._id), x]));
    const doc = (r: any) => {
      if (r.refType === 'request_line') { const rq = reqByLine.get(String(r.refId)); return rq ? { kind: 'request', number: rq.number, id: String(rq._id), label: `Request #${rq.number}` } : null; }
      if (r.refType === 'return') { const x = retM.get(String(r.refId)); return x ? { kind: 'return', number: x.number, id: String(x._id), label: `Return #${x.number}` } : null; }
      if (r.refType === 'adjustment') { const x = adjM.get(String(r.refId)); return x ? { kind: 'adjustment', number: x.number, id: String(x._id), label: `Adjustment #${x.number}` } : null; }
      if (r.refType === 'tool_issue') { const x = toolM.get(String(r.refId)); return x ? { kind: 'tool_issue', number: x.number, id: String(x._id), label: `Tool issue #${x.number}` } : null; }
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

  /**
   * What each store sent to each plant: issues to deliverables less what came back (returns), by store and plant, by
   * item and by deliverable, at the cost booked at the time. Limited to the person's plants unless they see all.
   */
  async storeToPlant(eid: string, q: { from?: string; to?: string; storeId?: string; plantId?: string; groupId?: string; categoryId?: string; itemId?: string }, visiblePlants: Types.ObjectId[] | null) {
    const match: any = { enterpriseId: oid(eid), type: { $in: ['issue', 'return_in'] }, plantId: { $ne: null } };
    if (q.storeId) match.locationId = oid(q.storeId);
    if (q.plantId) match.plantId = oid(q.plantId);
    else if (visiblePlants) match.plantId = { $in: visiblePlants };
    if (q.itemId) match.itemId = oid(q.itemId);
    else if (q.groupId || q.categoryId) match.itemId = { $in: (await this.items.find({ enterpriseId: oid(eid), ...(q.categoryId ? { categoryId: oid(q.categoryId) } : { groupId: oid(q.groupId!) }) }).select('_id').lean()).map((i) => i._id) };
    if (q.from || q.to) match.createdAt = { ...(q.from ? { $gte: new Date(q.from) } : {}), ...(q.to ? { $lte: new Date(`${q.to}T23:59:59.999Z`) } : {}) };
    const sums = {
      issuedQty: { $sum: { $cond: [{ $eq: ['$type', 'issue'] }, { $abs: '$qtyDelta' }, 0] } },
      returnedQty: { $sum: { $cond: [{ $eq: ['$type', 'return_in'] }, '$qtyDelta', 0] } },
      issuedValue: { $sum: { $cond: [{ $eq: ['$type', 'issue'] }, { $multiply: [{ $abs: '$qtyDelta' }, '$unitCost'] }, 0] } },
      returnedValue: { $sum: { $cond: [{ $eq: ['$type', 'return_in'] }, { $multiply: ['$qtyDelta', '$unitCost'] }, 0] } },
    };
    const [byItem, byDeliverable] = await Promise.all([
      this.ledger.aggregate([{ $match: match }, { $group: { _id: { store: '$locationId', plant: '$plantId', item: '$itemId' }, ...sums } }]),
      this.ledger.aggregate([{ $match: match }, { $group: { _id: { store: '$locationId', plant: '$plantId', deliverable: '$deliverableId', project: '$projectId' }, ...sums } }]),
    ]);
    const [locs, plants, items, dels, projs] = await Promise.all([
      this.locations.find({ enterpriseId: oid(eid) }).select('name').lean(),
      this.locations.db.collection('plants').find({ enterpriseId: oid(eid) }).project({ name: 1 }).toArray(),
      this.items.find({ _id: { $in: byItem.map((r) => r._id.item) } }).select('name unit').lean(),
      this.deliverables.find({ _id: { $in: byDeliverable.map((r) => r._id.deliverable).filter(Boolean) } }).select('name').lean(),
      this.projects.find({ _id: { $in: byDeliverable.map((r) => r._id.project).filter(Boolean) } }).select('name').lean(),
    ]);
    const nm = <T extends { _id: any; name?: string }>(xs: T[]) => new Map(xs.map((x) => [String(x._id), x.name ?? '']));
    const sn = nm(locs), pn = nm(plants as any), dn = nm(dels), prn = nm(projs);
    const im = new Map(items.map((i) => [String(i._id), i]));
    const money = (r: any) => ({ issuedValue: r2(r.issuedValue), returnedValue: r2(r.returnedValue), netValue: r2(r.issuedValue - r.returnedValue) });
    const itemRows = byItem.map((r) => ({
      storeId: String(r._id.store), store: sn.get(String(r._id.store)) ?? 'Store', plantId: String(r._id.plant), plant: pn.get(String(r._id.plant)) ?? 'Plant',
      itemId: String(r._id.item), item: im.get(String(r._id.item))?.name ?? 'Item', unit: im.get(String(r._id.item))?.unit ?? '',
      issuedQty: r2(r.issuedQty), returnedQty: r2(r.returnedQty), netQty: r2(r.issuedQty - r.returnedQty), ...money(r),
    })).sort((a, b) => a.store.localeCompare(b.store) || a.plant.localeCompare(b.plant) || b.netValue - a.netValue);
    const pairs = new Map<string, any>();
    for (const r of itemRows) {
      const k = `${r.storeId}|${r.plantId}`;
      const p = pairs.get(k) ?? { storeId: r.storeId, store: r.store, plantId: r.plantId, plant: r.plant, items: 0, issuedValue: 0, returnedValue: 0, netValue: 0 };
      Object.assign(p, { items: p.items + 1, issuedValue: r2(p.issuedValue + r.issuedValue), returnedValue: r2(p.returnedValue + r.returnedValue), netValue: r2(p.netValue + r.netValue) });
      pairs.set(k, p);
    }
    return {
      pairs: [...pairs.values()].sort((a, b) => b.netValue - a.netValue),
      items: itemRows,
      deliverables: byDeliverable.map((r) => ({
        storeId: String(r._id.store), store: sn.get(String(r._id.store)) ?? 'Store', plantId: String(r._id.plant), plant: pn.get(String(r._id.plant)) ?? 'Plant',
        deliverableId: r._id.deliverable ? String(r._id.deliverable) : null, deliverable: r._id.deliverable ? dn.get(String(r._id.deliverable)) ?? 'Deliverable' : '-', project: r._id.project ? prn.get(String(r._id.project)) ?? '' : '', ...money(r),
      })).sort((a, b) => b.netValue - a.netValue),
      totals: { issuedValue: r2(itemRows.reduce((a, r) => a + r.issuedValue, 0)), returnedValue: r2(itemRows.reduce((a, r) => a + r.returnedValue, 0)), netValue: r2(itemRows.reduce((a, r) => a + r.netValue, 0)) },
    };
  }

  storeToPlantTable(d: Awaited<ReturnType<LedgerService['storeToPlant']>>) {
    return {
      title: 'Store to plant',
      columns: ['From store', 'To plant', 'Item', 'Unit', 'Issued qty', 'Returned qty', 'Net qty', 'Issued value', 'Returned value', 'Net value'],
      rows: d.items.map((r) => [r.store, r.plant, r.item, r.unit, r.issuedQty, r.returnedQty, r.netQty, r.issuedValue, r.returnedValue, r.netValue] as Array<string | number | null>),
    };
  }
}

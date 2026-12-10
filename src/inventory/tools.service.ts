import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import { AuthUser } from '../common/decorators';
import { oid } from '../common/db/objectid';
import { r2, r4 } from '../common/utils/num';
import { UsersService } from '../org/users.service';
import { Deliverable, Project } from '../projects/projects.schemas';
import { InventoryItem, LedgerEntry, Movement, StockReturn } from './inventory.schemas';

export const TOOL_LEDGER_TYPES = ['tool_issue', 'tool_return'];

type Scope = { projectId?: Types.ObjectId | string; deliverableId?: Types.ObjectId | string; itemId?: Types.ObjectId | string; itemIds?: Types.ObjectId[]; deliverableIds?: Types.ObjectId[] };

/**
 * Returnable tools go through the same documents as material - requested on a material request by the deliverable's
 * production in-charge, issued by the store, accepted by the requester, returned through a stock return - but their stock
 * moves as "tool_issue" / "tool_return", never at a cost to the deliverable. This service answers where every tool is:
 * per deliverable and tool, how many were issued, are waiting to be accepted, came back, were lost and are still out.
 */
@Injectable()
export class ToolsService {
  constructor(
    @InjectModel(LedgerEntry.name) private readonly ledger: Model<LedgerEntry>,
    @InjectModel(StockReturn.name) private readonly returns: Model<StockReturn>,
    @InjectModel(Movement.name) private readonly movements: Model<Movement>,
    @InjectModel(InventoryItem.name) private readonly items: Model<InventoryItem>,
    @InjectModel(Deliverable.name) private readonly deliverables: Model<Deliverable>,
    @InjectModel(Project.name) private readonly projects: Model<Project>,
    private readonly users: UsersService,
  ) {}

  private match(eid: string, s: Scope) {
    const m: any = { enterpriseId: oid(eid) };
    if (s.projectId) m.projectId = oid(s.projectId);
    if (s.deliverableId) m.deliverableId = oid(s.deliverableId);
    else if (s.deliverableIds) m.deliverableId = { $in: s.deliverableIds };
    if (s.itemId) m.itemId = oid(s.itemId);
    else if (s.itemIds) m.itemId = { $in: s.itemIds };
    return m;
  }

  /** Tool lines of returns, per deliverable and item: the return's own filters, with the item filter applied to its lines. */
  private returnLines(match: any, header: any, line: any) {
    const { itemId, ...rest } = match;
    return [
      { $match: { ...rest, ...header } },
      { $unwind: '$lines' },
      { $match: { 'lines.isTool': true, ...(itemId ? { 'lines.itemId': itemId } : {}), ...line } },
      { $group: { _id: { d: '$deliverableId', i: '$lines.itemId' }, qty: { $sum: '$lines.qty' } } },
    ];
  }

  /** Per deliverable and tool: issued (and at what cost), back in the store, lost. */
  private async counts(eid: string, s: Scope, session?: ClientSession) {
    const [led, lost] = await Promise.all([
      this.ledger.aggregate([
        { $match: { ...this.match(eid, s), type: { $in: TOOL_LEDGER_TYPES }, deliverableId: s.deliverableId ? oid(s.deliverableId) : s.deliverableIds ? { $in: s.deliverableIds } : { $ne: null } } },
        { $group: { _id: { d: '$deliverableId', p: '$projectId', i: '$itemId' }, issued: { $sum: { $cond: [{ $eq: ['$type', 'tool_issue'] }, { $abs: '$qtyDelta' }, 0] } }, issuedValue: { $sum: { $cond: [{ $eq: ['$type', 'tool_issue'] }, { $multiply: [{ $abs: '$qtyDelta' }, '$unitCost'] }, 0] } }, returned: { $sum: { $cond: [{ $eq: ['$type', 'tool_return'] }, '$qtyDelta', 0] } }, last: { $max: '$createdAt' } } },
      ]).session(session ?? null),
      // lost tools are written off line by line when their return is approved
      this.returns.aggregate(this.returnLines(this.match(eid, s), {}, { 'lines.writtenOff': true })).session(session ?? null),
    ]);
    const lostBy = new Map(lost.map((x) => [`${x._id.d}|${x._id.i}`, x.qty as number]));
    return led.map((x) => {
      const lostQty = lostBy.get(`${x._id.d}|${x._id.i}`) ?? 0;
      const avg = x.issued ? x.issuedValue / x.issued : 0;
      return { deliverableId: x._id.d as Types.ObjectId, projectId: x._id.p as Types.ObjectId | null, itemId: x._id.i as Types.ObjectId, issued: r4(x.issued), returned: r4(x.returned), lost: r4(lostQty), out: r4(x.issued - x.returned - lostQty), avgCost: r4(avg), last: x.last as Date };
    });
  }

  /** What a deliverable still holds of a tool (issued, less back and lost) - the most a return may ask for. */
  async held(eid: string, deliverableId: string | Types.ObjectId, itemId: string | Types.ObjectId, session?: ClientSession) {
    const [row] = await this.counts(eid, { deliverableId, itemId }, session);
    return row ? row.out : 0;
  }

  /** The deliverable's average issue cost of a tool: what comes back goes back into the store at this cost. */
  async avgIssueCost(eid: string, deliverableId: string | Types.ObjectId, itemId: string | Types.ObjectId, session?: ClientSession) {
    const [row] = await this.counts(eid, { deliverableId, itemId }, session);
    return row?.avgCost ?? 0;
  }

  /** Per tool across all deliverables: out with people (still ours) and lost - for the stock list. */
  async outByItem(eid: string, itemIds: Types.ObjectId[]) {
    if (!itemIds.length) return new Map<string, { out: number; outValue: number; lost: number }>();
    const by = new Map<string, { out: number; outValue: number; lost: number }>();
    for (const r of await this.counts(eid, { itemIds })) {
      const cur = by.get(String(r.itemId)) ?? { out: 0, outValue: 0, lost: 0 };
      by.set(String(r.itemId), { out: r4(cur.out + r.out), outValue: r2(cur.outValue + r.out * r.avgCost), lost: r4(cur.lost + r.lost) });
    }
    return by;
  }

  /**
   * Which tool is with whom, for which project and deliverable. Store, approver and blanket viewers see everything;
   * production in-charges see the deliverables they own.
   */
  async holdings(eid: string, actor: AuthUser | null, q: { projectId?: string; deliverableId?: string; itemId?: string; status?: string; q?: string } = {}) {
    const scope: Scope = { projectId: q.projectId, deliverableId: q.deliverableId, itemId: q.itemId };
    const sees = !actor || ['inventory.view', 'inventory.issue', 'inventory.approve', 'inventory.approve_return', 'inventory.receive_return', 'inventory.plant_head', 'inventory.store_manager'].some((p) => actor.permissions.has(p));
    if (!sees) scope.deliverableIds = (await this.deliverables.find({ enterpriseId: oid(eid), ownerId: oid(actor!.sub) }).select('_id').lean()).map((d) => d._id);
    const toolIds = (await this.items.find({ enterpriseId: oid(eid), isTool: true }).select('_id').lean()).map((i) => i._id);
    const base = this.match(eid, scope);
    const [rows, waiting, returning, accepted] = await Promise.all([
      this.counts(eid, scope),
      // issued by the store, not yet accepted by the requester
      this.movements.aggregate([{ $match: { ...base, itemId: q.itemId ? oid(q.itemId) : { $in: toolIds }, type: 'issue', status: 'dispatched' } }, { $group: { _id: { d: '$deliverableId', i: '$itemId' }, qty: { $sum: '$qty' } } }]),
      // on their way back (asked, approved or sent)
      this.returns.aggregate(this.returnLines(base, { status: { $in: ['pending', 'approved', 'dispatched'] } }, { 'lines.writtenOff': { $ne: true } })),
      // who accepted them
      this.movements.aggregate([{ $match: { ...base, itemId: q.itemId ? oid(q.itemId) : { $in: toolIds }, type: 'issue', status: 'received' } }, { $group: { _id: { d: '$deliverableId', i: '$itemId' }, by: { $addToSet: '$receivedBy' } } }]),
    ]);
    const k = (d: any, i: any) => `${d}|${i}`;
    const wait = new Map(waiting.map((x) => [k(x._id.d, x._id.i), r4(x.qty)]));
    const back = new Map(returning.map((x) => [k(x._id.d, x._id.i), r4(x.qty)]));
    const acc = new Map(accepted.map((x) => [k(x._id.d, x._id.i), x.by as Types.ObjectId[]]));
    const [items, dels] = await Promise.all([
      this.items.find({ _id: { $in: [...new Set(rows.map((r) => String(r.itemId)))].map(oid) } }).select('name unit sku').lean(),
      this.deliverables.find({ _id: { $in: rows.map((r) => r.deliverableId) } }).select('name projectId ownerId').lean(),
    ]);
    const pm = new Map((await this.projects.find({ _id: { $in: [...dels.map((d: any) => d.projectId), ...rows.map((r) => r.projectId)].filter(Boolean) } }).select('name').lean()).map((p: any) => [String(p._id), p.name as string]));
    const im = new Map(items.map((i) => [String(i._id), i]));
    const dm = new Map(dels.map((d: any) => [String(d._id), d]));
    const people = await this.users.refs([...dels.map((d: any) => d.ownerId), ...accepted.flatMap((a) => a.by)]);
    const nm = (x: any) => (x ? people.get(String(x))?.name ?? null : null);
    let out = rows.map((r) => {
      const d: any = dm.get(String(r.deliverableId));
      const i: any = im.get(String(r.itemId));
      const key = k(r.deliverableId, r.itemId);
      const awaiting = wait.get(key) ?? 0;
      return {
        itemId: String(r.itemId), name: i?.name ?? 'Tool', unit: i?.unit ?? '', sku: i?.sku ?? null,
        projectId: d?.projectId ? String(d.projectId) : r.projectId ? String(r.projectId) : null, projectName: pm.get(String(d?.projectId ?? r.projectId)) ?? null,
        deliverableId: String(r.deliverableId), deliverableName: d?.name ?? null,
        inChargeId: d?.ownerId ? String(d.ownerId) : null, inCharge: nm(d?.ownerId), acceptedBy: (acc.get(key) ?? []).map(nm).filter(Boolean),
        issuedQty: r.issued, awaitingQty: awaiting, withPeopleQty: r4(r.out - awaiting), returningQty: back.get(key) ?? 0, returnedQty: r.returned, lostQty: r.lost, outQty: r.out,
        unitCost: r.avgCost, outValue: r2(r.out * r.avgCost), lostValue: r2(r.lost * r.avgCost), lastMoved: r.last,
      };
    });
    if (q.status !== 'all') out = out.filter((r) => r.outQty > 1e-9);
    if (q.q?.trim()) { const s = q.q.trim().toLowerCase(); out = out.filter((r) => [r.name, r.projectName, r.deliverableName, r.inCharge, ...r.acceptedBy].some((v) => v?.toLowerCase().includes(s))); }
    out.sort((a, b) => (a.projectName ?? '').localeCompare(b.projectName ?? '') || (a.deliverableName ?? '').localeCompare(b.deliverableName ?? '') || a.name.localeCompare(b.name));
    return { items: out, totals: { outQty: r4(out.reduce((a, r) => a + r.outQty, 0)), outValue: r2(out.reduce((a, r) => a + r.outValue, 0)), awaitingQty: r4(out.reduce((a, r) => a + r.awaitingQty, 0)), lostValue: r2(out.reduce((a, r) => a + r.lostValue, 0)) } };
  }
}

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { AuthUser } from '../common/decorators';
import { eq, oid } from '../common/db/objectid';
import { CounterService } from '../common/counter.service';
import { TxService } from '../common/tx.service';
import { r2, r4 } from '../common/utils/num';
import { historyEntry } from '../common/history';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { UsersService } from '../org/users.service';
import { ProjectsService } from '../projects/projects.service';
import { PlantsService } from './plants.service';
import { InventoryItem, ToolCondition, ToolIssue } from './inventory.schemas';
import { StockEngine } from './stock.engine';

/** Still with the person: issued less what came back and what was lost. */
export const toolOut = (t: { qty: number; returnedQty: number; lostQty: number }) => r4(t.qty - t.returnedQty - t.lostQty);

function toolStatus(t: { qty: number; returnedQty: number; lostQty: number }) {
  if (toolOut(t) > 1e-9) return t.returnedQty + t.lostQty > 1e-9 ? 'partially_returned' : 'out';
  return t.lostQty > 1e-9 ? 'closed' : 'returned';
}

const today = () => new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);

/**
 * Returnable tools: issued from a store to a person (optionally for a project / deliverable) and returned. Kept apart
 * from material: no material request, no cost booked to the project or deliverable, and their own ledger types.
 */
@Injectable()
export class ToolsService {
  constructor(
    @InjectModel(ToolIssue.name) private readonly issues: Model<ToolIssue>,
    @InjectModel(InventoryItem.name) private readonly items: Model<InventoryItem>,
    private readonly engine: StockEngine,
    private readonly plants: PlantsService,
    private readonly projectsSvc: ProjectsService,
    private readonly counters: CounterService,
    private readonly tx: TxService,
    private readonly users: UsersService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
  ) {}

  async issue(eid: string, actor: AuthUser, dto: { itemId: string; qty: number; issuedToId: string; storeId?: string; projectId?: string; deliverableId?: string; expectedReturn?: string; note?: string }) {
    const item = await this.items.findOne({ _id: oid(dto.itemId), enterpriseId: oid(eid), active: true }).lean();
    if (!item) throw new NotFoundException('Item not found');
    if (!item.isTool) throw new BadRequestException(`${item.name} is not a tool - issue it through a material request`);
    const person = await this.users.get(eid, dto.issuedToId);
    const t = await this.projectsSvc.resolveTarget(eid, dto.deliverableId, dto.projectId);
    const plantId = (t.deliverable as any)?.plantId ?? (await this.plants.onlyPlant(eid));
    const store = dto.storeId ? await this.plants.storeOrFail(eid, dto.storeId) : await this.plants.defaultStoreFor(eid, plantId);
    await this.plants.assertStoreHand(eid, actor, 'inventory.issue', store._id, 'issue tools from this store');
    const doc = await this.tx.run(async (session) => {
      const _id = new Types.ObjectId();
      const number = await this.counters.next(oid(eid), 'TOOL_ISSUE', session);
      const what = `${dto.qty} ${item.unit} ${item.name}`;
      // the tool leaves the shelf at the store's average; not tied to the project in the ledger, so it never reaches its cost
      const { unitCost } = await this.engine.decrease(eid, { itemId: item._id, locationId: store._id, qty: dto.qty, type: 'tool_issue', refType: 'tool_issue', refId: _id, userId: actor.sub, note: `Tool issue #${number} · ${person.name}` }, session);
      const [d] = await this.issues.create([{
        _id, enterpriseId: oid(eid), number, itemId: item._id, itemName: item.name, unit: item.unit, storeId: store._id, storeName: store.name, plantId: store.plantId ?? null,
        qty: dto.qty, unitCost: r4(unitCost), issuedTo: person._id, issuedToName: person.name, projectId: t.projectId ?? null, projectName: t.project?.name, deliverableId: t.deliverableId ?? null, deliverableName: t.deliverable?.name,
        expectedReturn: dto.expectedReturn, note: dto.note?.trim() || undefined, issuedBy: oid(actor.sub), status: 'out',
        history: [historyEntry(actor, 'issued', `Issued ${what} to ${person.name} from ${store.name}${t.deliverable ? ` for ${t.deliverable.name}` : t.project ? ` for ${t.project.name}` : ''}`, dto.note, { item: item.name, qty: dto.qty, unitCost: r4(unitCost), to: person.name, expectedReturn: dto.expectedReturn })],
      }], { session });
      return d;
    });
    if (!eq(person._id, actor.sub)) await this.notifications.notify(eid, [person._id], { type: 'inventory.tool_issued', title: `${dto.qty} ${item.unit} ${item.name} issued to you`, body: `Tool issue #${doc.number}${dto.expectedReturn ? ` · return by ${dto.expectedReturn}` : ''}`, link: `/inventory/tools?issue=${doc._id}` });
    this.audit.record(actor, 'inventory.tool_issued', 'tool_issue', doc._id, { number: doc.number, item: item.name, qty: dto.qty, to: person.name });
    return this.out(doc.toObject());
  }

  /** The store takes tools back (good or damaged: into stock at the issue cost) or records them lost. Any part, any number of times. */
  async return(eid: string, actor: AuthUser, id: string, dto: { qty: number; condition: ToolCondition; note?: string }) {
    const done = await this.tx.run(async (session) => {
      const t = await this.issues.findOne({ _id: oid(id), enterpriseId: oid(eid) }).session(session ?? null);
      if (!t) throw new NotFoundException('Tool issue not found');
      await this.plants.assertStoreHand(eid, actor, 'inventory.issue', t.storeId, 'take tools back at this store');
      const out = toolOut(t);
      if (dto.qty > out + 1e-9) throw new BadRequestException(out > 1e-9 ? `Only ${out} ${t.unit} of ${t.itemName} is still out` : 'Nothing is out on this issue');
      if (dto.condition === 'lost' && !dto.note?.trim()) throw new BadRequestException('Say what happened to the lost tool');
      if (dto.condition !== 'lost') {
        await this.engine.increase(eid, { itemId: t.itemId, locationId: t.storeId, qty: dto.qty, type: 'tool_return', refType: 'tool_issue', refId: t._id, userId: actor.sub, note: `Tool issue #${t.number} · ${t.issuedToName ?? ''}${dto.condition === 'damaged' ? ' · damaged' : ''}` }, t.unitCost, session);
        t.returnedQty = r4(t.returnedQty + dto.qty);
      } else t.lostQty = r4(t.lostQty + dto.qty);
      t.returns.push({ qty: dto.qty, condition: dto.condition, note: dto.note?.trim() || undefined, receivedBy: oid(actor.sub), at: new Date() } as any);
      t.status = toolStatus(t);
      const what = `${dto.qty} ${t.unit} ${t.itemName}`;
      t.history.push(historyEntry(actor, dto.condition === 'lost' ? 'lost' : 'returned', dto.condition === 'lost' ? `${what} lost (${r2(dto.qty * t.unitCost)})` : `${what} returned${dto.condition === 'damaged' ? ' damaged' : ''} to ${t.storeName ?? 'the store'}`, dto.note, { qty: dto.qty, condition: dto.condition }));
      await t.save({ session: session ?? undefined });
      return t;
    });
    this.audit.record(actor, `inventory.tool_${dto.condition === 'lost' ? 'lost' : 'returned'}`, 'tool_issue', done._id, { number: done.number, qty: dto.qty, condition: dto.condition });
    return this.out(done.toObject());
  }

  /** Those running stores see their stores' tools (blanket viewers: all); everyone sees the tools issued to them. */
  private async visibility(eid: string, actor: AuthUser) {
    if (['inventory.view', 'inventory.issue'].some((p) => actor.permissions.has(p))) return {};
    const or: any[] = [{ issuedTo: oid(actor.sub) }];
    const stores = await this.plants.managedStoreIds(eid, actor);
    if (stores.length) or.push({ storeId: { $in: stores } });
    return { $or: or };
  }

  async list(eid: string, actor: AuthUser, q: { status?: string; itemId?: string; issuedToId?: string; projectId?: string; deliverableId?: string; storeId?: string; mine?: string; q?: string; page?: number; limit?: number }) {
    const filter: any = { enterpriseId: oid(eid), ...(await this.visibility(eid, actor)) };
    // "out" = anything still with someone; "done" = nothing out any more
    if (q.status === 'out') filter.status = { $in: ['out', 'partially_returned'] };
    else if (q.status === 'done') filter.status = { $in: ['returned', 'closed'] };
    else if (q.status && q.status !== 'all') filter.status = q.status;
    if (q.itemId) filter.itemId = oid(q.itemId);
    if (q.issuedToId) filter.issuedTo = oid(q.issuedToId);
    if (q.mine === 'true') filter.issuedTo = oid(actor.sub);
    if (q.projectId) filter.projectId = oid(q.projectId);
    if (q.deliverableId) filter.deliverableId = oid(q.deliverableId);
    if (q.storeId) filter.storeId = oid(q.storeId);
    if (q.q?.trim()) { const re = new RegExp(q.q.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'); filter.$and = [{ $or: [{ itemName: re }, { issuedToName: re }, { projectName: re }, { deliverableName: re }] }]; }
    const page = q.page ?? 1;
    const limit = Math.min(q.limit ?? 50, 200);
    const [rows, total, sums] = await Promise.all([
      this.issues.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      this.issues.countDocuments(filter),
      this.issues.aggregate([{ $match: filter }, { $group: { _id: null, outQty: { $sum: { $subtract: ['$qty', { $add: ['$returnedQty', '$lostQty'] }] } }, outValue: { $sum: { $multiply: [{ $subtract: ['$qty', { $add: ['$returnedQty', '$lostQty'] }] }, '$unitCost'] } }, lostValue: { $sum: { $multiply: ['$lostQty', '$unitCost'] } } } }]),
    ]);
    const people = await this.users.refs(rows.map((r) => r.issuedBy));
    const s = sums[0] ?? {};
    return { items: rows.map((r) => this.out(r, people)), total, page, limit, totals: { outQty: r4(s.outQty ?? 0), outValue: r2(s.outValue ?? 0), lostValue: r2(s.lostValue ?? 0) } };
  }

  async get(eid: string, actor: AuthUser, id: string) {
    const t = await this.issues.findOne({ _id: oid(id), enterpriseId: oid(eid), ...(await this.visibility(eid, actor)) }).lean();
    if (!t) throw new NotFoundException('Tool issue not found');
    const people = await this.users.refs([t.issuedBy, ...t.returns.map((r) => r.receivedBy)]);
    return { ...this.out(t, people), returns: t.returns.map((r: any) => ({ ...r, id: String(r._id), _id: undefined, receivedByName: r.receivedBy ? people.get(String(r.receivedBy))?.name ?? null : null })), history: t.history };
  }

  /** Per tool: on the shelf, out with people, lost - so the catalog can show where every tool is. */
  async outByItem(eid: string, itemIds: Types.ObjectId[]) {
    const rows = await this.issues.aggregate([{ $match: { enterpriseId: oid(eid), itemId: { $in: itemIds } } }, { $group: { _id: '$itemId', out: { $sum: { $subtract: ['$qty', { $add: ['$returnedQty', '$lostQty'] }] } }, outValue: { $sum: { $multiply: [{ $subtract: ['$qty', { $add: ['$returnedQty', '$lostQty'] }] }, '$unitCost'] } }, lost: { $sum: '$lostQty' } } }]);
    return new Map(rows.map((r) => [String(r._id), { out: r4(r.out), outValue: r2(r.outValue), lost: r4(r.lost) }]));
  }

  private out(t: any, people?: Map<string, { name: string }>) {
    const outQty = toolOut(t);
    return {
      ...t, id: String(t._id), _id: undefined, history: undefined, returns: undefined,
      itemId: String(t.itemId), storeId: String(t.storeId), issuedTo: String(t.issuedTo), projectId: t.projectId ? String(t.projectId) : null, deliverableId: t.deliverableId ? String(t.deliverableId) : null,
      outQty, outValue: r2(outQty * t.unitCost), issuedByName: people?.get(String(t.issuedBy))?.name ?? null,
      overdue: outQty > 1e-9 && !!t.expectedReturn && t.expectedReturn < today(),
    };
  }
}

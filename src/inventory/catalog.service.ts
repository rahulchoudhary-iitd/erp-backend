import { BadRequestException, ForbiddenException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { AuthUser } from '../common/decorators';
import { oid, oidOrNull } from '../common/db/objectid';
import { TxService } from '../common/tx.service';
import { escapeRegex } from '../common/utils/pagination';
import { r2, r4 } from '../common/utils/num';
import { AuditService } from '../audit/audit.service';
import { Bom, InventoryCategory, InventoryGroup, InventoryItem, LedgerEntry, StockBalance, StockLocation, Movement } from './inventory.schemas';
import { stockChangeDenied } from './plants.service';
import { StockEngine } from './stock.engine';
import { ToolsService } from './tools.service';

/** "  Teak   wood " and "teak wood" are the same item: names are compared trimmed, with single spaces, ignoring case */
export const itemKey = (name: string) => name.trim().replace(/\s+/g, ' ').toLowerCase();
const tidy = (name: string) => name.trim().replace(/\s+/g, ' ');
type ImportRowIn = { stores?: Array<{ store?: unknown; qty?: unknown; unitCost?: unknown }>; group?: unknown; category?: unknown; name?: unknown; unit?: unknown; sku?: unknown; reorderLevel?: unknown; isTool?: unknown; openingQty?: unknown; unitCost?: unknown; location?: unknown };
const sameName = (name: string) => new RegExp(`^\\s*${tidy(name).split(' ').map(escapeRegex).join('\\s+')}\\s*$`, 'i');

@Injectable()
export class CatalogService {
  constructor(
    @InjectModel(InventoryGroup.name) private readonly groups: Model<InventoryGroup>,
    @InjectModel(InventoryCategory.name) private readonly categories: Model<InventoryCategory>,
    @InjectModel(InventoryItem.name) private readonly items: Model<InventoryItem>,
    @InjectModel(StockLocation.name) private readonly locations: Model<StockLocation>,
    @InjectModel(StockBalance.name) private readonly balances: Model<StockBalance>,
    @InjectModel(LedgerEntry.name) private readonly ledger: Model<LedgerEntry>,
    @InjectModel(Bom.name) private readonly boms: Model<Bom>,
    @InjectModel(Movement.name) private readonly movements: Model<Movement>,
    private readonly engine: StockEngine,
    private readonly tx: TxService,
    private readonly audit: AuditService,
    private readonly tools: ToolsService,
  ) {}

  // ---------------------------------------------------------------- locations

  listLocations(eid: string, includeInactive = false) {
    return this.locations.find({ enterpriseId: oid(eid), ...(includeInactive ? {} : { active: true }) }).sort({ isDefault: -1, name: 1 });
  }

  async defaultLocation(eid: string | Types.ObjectId) {
    const l = (await this.locations.findOne({ enterpriseId: oid(eid), isDefault: true, active: true })) ?? (await this.locations.findOne({ enterpriseId: oid(eid), active: true }));
    if (l) return l;
    return this.locations.create({ enterpriseId: oid(eid), name: 'Main store', code: 'MAIN', kind: 'store', isDefault: true });
  }

  async saveLocation(eid: string, id: string | null, dto: Partial<StockLocation>, actor: AuthUser) {
    if (dto.isDefault) await this.locations.updateMany({ enterpriseId: oid(eid) }, { isDefault: false });
    if (id) {
      const l = await this.locations.findOneAndUpdate({ _id: oid(id), enterpriseId: oid(eid) }, { ...dto, projectId: oidOrNull(dto.projectId as any) }, { new: true });
      if (!l) throw new NotFoundException('Location not found');
      if (dto.active === false && (await this.balances.exists({ locationId: l._id, qty: { $gt: 0 } }))) throw new BadRequestException('Move the remaining stock out before deactivating this location');
      return l;
    }
    const first = !(await this.locations.exists({ enterpriseId: oid(eid) }));
    const l = await this.locations.create({ ...dto, projectId: oidOrNull(dto.projectId as any), enterpriseId: oid(eid), isDefault: dto.isDefault || first });
    this.audit.record(actor, 'location.created', 'location', l._id, { name: l.name });
    return l;
  }

  // ---------------------------------------------------------------- groups / categories / items

  async tree(eid: string) {
    const [g, c] = await Promise.all([this.groups.find({ enterpriseId: oid(eid) }).sort({ name: 1 }).lean(), this.categories.find({ enterpriseId: oid(eid) }).sort({ name: 1 }).lean()]);
    return g.map((x: any) => ({ id: String(x._id), name: x.name, code: x.code, categories: c.filter((y) => String(y.groupId) === String(x._id)).map((y: any) => ({ id: String(y._id), name: y.name, code: y.code })) }));
  }

  async createGroup(eid: string, dto: { name: string; code?: string }) {
    return this.groups.create({ ...dto, enterpriseId: oid(eid) });
  }
  async updateGroup(eid: string, id: string, dto: { name: string; code?: string }) {
    const g = await this.groups.findOneAndUpdate({ _id: oid(id), enterpriseId: oid(eid) }, dto, { new: true });
    if (!g) throw new NotFoundException();
    return g;
  }
  async createCategory(eid: string, dto: { groupId: string; name: string; code?: string }) {
    if (!(await this.groups.exists({ _id: oid(dto.groupId), enterpriseId: oid(eid) }))) throw new BadRequestException('Unknown group');
    return this.categories.create({ ...dto, groupId: oid(dto.groupId), enterpriseId: oid(eid) });
  }
  async updateCategory(eid: string, actor: AuthUser, id: string, dto: { name: string; code?: string; groupId?: string }) {
    const cur = await this.categories.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!cur) throw new NotFoundException();
    const { groupId, ...rest } = dto;
    const moving = !!groupId && String(cur.groupId) !== groupId;
    if (moving && !(await this.groups.exists({ _id: oid(groupId!), enterpriseId: oid(eid) }))) throw new BadRequestException('Unknown group');
    try {
      const c = await this.categories.findOneAndUpdate({ _id: cur._id }, { ...rest, ...(moving ? { groupId: oid(groupId!) } : {}) }, { new: true });
      if (moving) {
        // the items carry their group too: keep them with their category
        const r = await this.items.updateMany({ enterpriseId: oid(eid), categoryId: cur._id }, { groupId: oid(groupId!) });
        this.audit.record(actor, 'inventory.category_moved', 'category', cur._id, { toGroup: groupId, items: r.modifiedCount });
      }
      return c;
    } catch (e: any) {
      if (e.code === 11000) throw new ConflictException('That group already has a category with this name');
      throw e;
    }
  }
  /** Re-files items under another category. Only the classification changes: stock, costs and ledger point at the item. */
  async moveItems(eid: string, actor: AuthUser, itemIds: string[], categoryId: string) {
    const cat = await this.categories.findOne({ _id: oid(categoryId), enterpriseId: oid(eid) });
    if (!cat) throw new BadRequestException('Unknown category');
    const ids = [...new Set(itemIds)].map(oid);
    const found = await this.items.countDocuments({ enterpriseId: oid(eid), _id: { $in: ids } });
    if (found !== ids.length) throw new BadRequestException('Some items were not found');
    const r = await this.items.updateMany({ enterpriseId: oid(eid), _id: { $in: ids } }, { groupId: cat.groupId, categoryId: cat._id });
    this.audit.record(actor, 'inventory.items_moved', 'category', cat._id, { count: ids.length });
    return { moved: r.modifiedCount };
  }
  async deleteCategory(eid: string, id: string) {
    if (await this.items.exists({ enterpriseId: oid(eid), categoryId: oid(id) })) throw new BadRequestException('This category still has items');
    await this.categories.deleteOne({ _id: oid(id), enterpriseId: oid(eid) });
    return { ok: true };
  }
  async deleteGroup(eid: string, id: string) {
    if (await this.categories.exists({ enterpriseId: oid(eid), groupId: oid(id) })) throw new BadRequestException('This group still has categories');
    await this.groups.deleteOne({ _id: oid(id), enterpriseId: oid(eid) });
    return { ok: true };
  }

  /** An item is registered once per enterprise: the same name (any category) or the same SKU is refused. */
  private async assertUnique(eid: string, name: string | undefined, sku: string | undefined, exceptId?: string) {
    const not = exceptId ? { _id: { $ne: oid(exceptId) } } : {};
    if (name !== undefined) {
      const clash = await this.items.findOne({ enterpriseId: oid(eid), name: sameName(name), ...not }).select('name categoryId').lean();
      if (clash) {
        const cat = await this.categories.findById(clash.categoryId).select('name').lean();
        throw new ConflictException(`"${clash.name}" is already in the catalog${cat ? ` (${cat.name})` : ''} - an item can be registered only once. Change its stock with a stock adjustment.`);
      }
    }
    if (sku?.trim() && (await this.items.exists({ enterpriseId: oid(eid), sku: sku.trim(), ...not }))) throw new ConflictException(`SKU ${sku.trim()} is already used by another item`);
  }

  async createItem(eid: string, actor: AuthUser, dto: any) {
    const cat = await this.categories.findOne({ _id: oid(dto.categoryId), enterpriseId: oid(eid) });
    if (!cat) throw new BadRequestException('Unknown category');
    await this.assertUnique(eid, dto.name, dto.sku);
    const lines = await this.openingLines(eid, actor, dto);
    const item = await this.items.create({ ...dto, name: tidy(dto.name), enterpriseId: oid(eid), groupId: cat.groupId, categoryId: cat._id, createdBy: oid(actor.sub) });
    if (lines.length) await this.tx.run(async (session) => { for (const l of lines) await this.engine.increase(eid, { itemId: item._id, locationId: l.locationId, qty: l.qty, type: 'opening', refType: 'opening', userId: actor.sub, note: 'Opening balance' }, l.unitCost, session); });
    this.audit.record(actor, 'inventory.item_created', 'item', item._id, { name: item.name });
    return item;
  }

  /** The opening balances of a new item, checked before anything is saved: one line per store, a quantity above zero and a cost for each. */
  private async openingLines(eid: string, actor: AuthUser, dto: any) {
    const asked: Array<{ locationId?: string; qty: number; unitCost?: number }> = dto.openings?.length ? dto.openings : dto.openingQty > 0 ? [{ locationId: dto.openingLocationId, qty: dto.openingQty, unitCost: dto.openingUnitCost ?? 0 }] : [];
    const seen = new Set<string>();
    const out: Array<{ locationId: Types.ObjectId; qty: number; unitCost: number }> = [];
    for (const a of asked) {
      if (!(a.qty > 0)) throw new BadRequestException('Each opening quantity must be above zero');
      if (a.unitCost === undefined || a.unitCost === null || !(a.unitCost >= 0)) throw new BadRequestException('Give the unit cost of each opening quantity');
      const loc = a.locationId ? await this.locations.findOne({ _id: oid(a.locationId), enterpriseId: oid(eid) }) : await this.defaultLocation(eid);
      if (!loc) throw new BadRequestException('Unknown store');
      if (loc.active === false) throw new BadRequestException(`${loc.name} is closed`);
      // opening stock is a quantity change: only that store's manager may enter it
      const denied = await stockChangeDenied(this.locations, eid, actor, loc._id);
      if (denied) throw new ForbiddenException(`${denied} - you cannot enter an opening balance for ${loc.name}`);
      if (seen.has(String(loc._id))) throw new BadRequestException(`${loc.name} appears twice in the opening balances`);
      seen.add(String(loc._id));
      out.push({ locationId: loc._id, qty: a.qty, unitCost: a.unitCost });
    }
    return out;
  }

  async updateItem(eid: string, actor: AuthUser, id: string, dto: any) {
    if (await this.items.exists({ _id: oid(id), enterpriseId: oid(eid), isProduct: true })) throw new BadRequestException('This is a finished product\'s stock - edit it from Products');
    const patch: any = { ...dto };
    await this.assertUnique(eid, dto.name, dto.sku, id);
    if (dto.name !== undefined) patch.name = tidy(dto.name);
    if (dto.categoryId) {
      const cat = await this.categories.findOne({ _id: oid(dto.categoryId), enterpriseId: oid(eid) });
      if (!cat) throw new BadRequestException('Unknown category');
      patch.groupId = cat.groupId;
      patch.categoryId = cat._id;
    }
    // switching between tool and material while some is out would leave it impossible to return the right way
    if (dto.isTool === false) {
      const out = (await this.tools.outByItem(eid, [oid(id)])).get(id)?.out ?? 0;
      if (out > 1e-9) throw new BadRequestException(`${out} of this tool is still out on deliverables - get it returned before making it a material`);
    } else if (dto.isTool === true) {
      const [held] = await this.ledger.aggregate([{ $match: { enterpriseId: oid(eid), itemId: oid(id), deliverableId: { $ne: null }, type: { $in: ['issue', 'return_in'] } } }, { $group: { _id: null, q: { $sum: { $multiply: ['$qtyDelta', -1] } } } }]);
      if ((held?.q ?? 0) > 1e-9) throw new BadRequestException(`${r4(held.q)} of this item is held by deliverables as material - it can become a tool once that is returned`);
    }
    const item = await this.items.findOneAndUpdate({ _id: oid(id), enterpriseId: oid(eid) }, patch, { new: true });
    if (!item) throw new NotFoundException('Item not found');
    this.audit.record(actor, 'inventory.item_updated', 'item', item._id);
    return item;
  }

  async opening(eid: string, actor: AuthUser, itemId: Types.ObjectId | string, locationId: string | undefined, qty: number, unitCost: number) {
    const loc = locationId ? await this.locations.findOne({ _id: oid(locationId), enterpriseId: oid(eid) }) : await this.defaultLocation(eid);
    if (!loc) throw new BadRequestException('Unknown location');
    return this.tx.run((session) => this.engine.increase(eid, { itemId, locationId: loc._id, qty, type: 'opening', refType: 'opening', userId: actor.sub, note: 'Opening balance' }, unitCost, session));
  }

  /** Items with stock per location, total value and a low-stock flag. */
  async stock(eid: string, q: { q?: string; categoryId?: string; groupId?: string; locationId?: string; plantId?: string; lowOnly?: boolean; page?: number; limit?: number; includeInactive?: boolean; kind?: string }) {
    const filter: any = { enterpriseId: oid(eid) };
    // finished products' stock is listed only when asked for: material lists and pickers never offer it
    if (q.kind === 'products') filter.isProduct = true;
    else filter.isProduct = { $ne: true };
    if (q.kind === 'tools') filter.isTool = true;
    else if (q.kind === 'materials') filter.isTool = { $ne: true };
    if (!q.includeInactive) filter.active = true;
    if (q.categoryId) filter.categoryId = oid(q.categoryId);
    if (q.groupId) filter.groupId = oid(q.groupId);
    if (q.q) filter.$or = [{ name: new RegExp(escapeRegex(q.q), 'i') }, { sku: new RegExp(escapeRegex(q.q), 'i') }];
    const page = q.page ?? 1;
    const limit = q.limit ?? 50;
    // low-stock needs balances, so compute over the filtered set then page
    const all = await this.items.find(filter).sort({ name: 1 }).lean();
    // a plant filter means "the stock in that plant's stores"
    const plantStores = q.plantId && !q.locationId ? (await this.locations.find({ enterpriseId: oid(eid), plantId: oid(q.plantId) }).select('_id').lean()).map((l) => l._id) : null;
    const bal = await this.balances.find({ enterpriseId: oid(eid), itemId: { $in: all.map((i) => i._id) }, ...(q.locationId ? { locationId: oid(q.locationId) } : plantStores ? { locationId: { $in: plantStores } } : {}) }).lean();
    const locDocs = await this.locations.find({ enterpriseId: oid(eid) }).lean();
    const locs = new Map(locDocs.map((l) => [String(l._id), l.name]));
    const locPlant = new Map(locDocs.map((l) => [String(l._id), l.plantId ? String(l.plantId) : null]));
    const cats = new Map((await this.categories.find({ enterpriseId: oid(eid) }).lean()).map((c) => [String(c._id), c.name]));
    const grps = new Map((await this.groups.find({ enterpriseId: oid(eid) }).lean()).map((g) => [String(g._id), g.name]));
    const transit = new Map<string, number>((await this.movements.aggregate([{ $match: { enterpriseId: oid(eid), type: 'issue', status: 'dispatched' } }, { $group: { _id: '$itemId', qty: { $sum: '$qty' } } }])).map((t) => [String(t._id), r4(t.qty)]));
    const by = new Map<string, typeof bal>();
    for (const b of bal) by.set(String(b.itemId), [...(by.get(String(b.itemId)) ?? []), b]);
    // tools: how many are out with people (not on the shelf, still ours) and lost
    const toolOut = await this.tools.outByItem(eid, all.filter((i: any) => i.isTool).map((i) => i._id));

    let rows = all.map((i: any) => {
      const bs = (by.get(String(i._id)) ?? []).filter((b) => b.qty !== 0);
      const qty = r4(bs.reduce((a, b) => a + b.qty, 0));
      const value = r2(bs.reduce((a, b) => a + b.qty * b.avgCost, 0));
      return {
        id: String(i._id), name: i.name, sku: i.sku, unit: i.unit, active: i.active, reorderLevel: i.reorderLevel, isTool: !!i.isTool,
        ...(i.isTool ? { toolsOut: toolOut.get(String(i._id))?.out ?? 0, toolsOutValue: toolOut.get(String(i._id))?.outValue ?? 0, toolsLost: toolOut.get(String(i._id))?.lost ?? 0 } : {}),
        categoryId: String(i.categoryId), category: cats.get(String(i.categoryId)), groupId: String(i.groupId), group: grps.get(String(i.groupId)),
        qty, dispatchedNotReceived: transit.get(String(i._id)) ?? 0, value, avgCost: qty > 0 ? r4(value / qty) : 0, low: i.reorderLevel !== null && i.reorderLevel !== undefined && qty <= i.reorderLevel,
        locations: bs.map((b) => ({ locationId: String(b.locationId), name: locs.get(String(b.locationId)), plantId: locPlant.get(String(b.locationId)) ?? null, qty: b.qty, avgCost: b.avgCost, value: r2(b.qty * b.avgCost) })),
      };
    });
    if (q.locationId || plantStores) rows = rows.filter((r) => r.qty > 0 || !q.lowOnly);
    if (q.lowOnly) rows = rows.filter((r) => r.low);
    const total = rows.length;
    const totals = { value: r2(rows.reduce((a, r) => a + r.value, 0)), lowCount: rows.filter((r) => r.low).length };
    return { items: rows.slice((page - 1) * limit, page * limit), total, page, limit, totals };
  }

  /** Furniture-style summary: what the store holds, what is on its way to requesters and what is running low. */
  async valueSummary(eid: string) {
    // finished products are valued on the Products screens
    const productItems = await this.items.find({ enterpriseId: oid(eid), isProduct: true }).distinct('_id');
    const bal = await this.balances.find({ enterpriseId: oid(eid), qty: { $ne: 0 }, ...(productItems.length ? { itemId: { $nin: productItems } } : {}) }).lean();
    const storeValue = r2(bal.reduce((a, b) => a + b.qty * b.avgCost, 0));
    const transit = await this.movements.aggregate([{ $match: { enterpriseId: oid(eid), type: 'issue', status: 'dispatched' } }, { $group: { _id: null, qty: { $sum: 1 }, value: { $sum: { $multiply: ['$qty', '$unitCost'] } } } }]);
    const stock = await this.stock(eid, { limit: 1 });
    return { storeValue, dispatchedNotReceivedValue: r2(transit[0]?.value ?? 0), dispatchedNotReceivedCount: transit[0]?.qty ?? 0, itemCount: stock.total, lowStockCount: stock.totals.lowCount };
  }

  async itemDetail(eid: string, id: string) {
    const item = await this.items.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!item) throw new NotFoundException('Item not found');
    const bal = await this.balances.find({ itemId: item._id }).lean();
    const locs = new Map((await this.locations.find({ enterpriseId: oid(eid) }).lean()).map((l) => [String(l._id), l]));
    return { item, locations: bal.map((b: any) => ({ locationId: String(b.locationId), name: locs.get(String(b.locationId))?.name, kind: locs.get(String(b.locationId))?.kind, plantId: locs.get(String(b.locationId))?.plantId ? String(locs.get(String(b.locationId))!.plantId) : null, qty: b.qty, avgCost: b.avgCost, value: r2(b.qty * b.avgCost) })) };
  }

  async ledgerFor(eid: string, q: { itemId?: string; locationId?: string; deliverableId?: string; projectId?: string; type?: string; page?: number; limit?: number }) {
    const filter: any = { enterpriseId: oid(eid) };
    if (q.itemId) filter.itemId = oid(q.itemId);
    if (q.locationId) filter.locationId = oid(q.locationId);
    if (q.deliverableId) filter.deliverableId = oid(q.deliverableId);
    if (q.projectId) filter.projectId = oid(q.projectId);
    if (q.type) filter.type = q.type;
    const page = q.page ?? 1;
    const limit = Math.min(q.limit ?? 50, 200);
    const [rows, total] = await Promise.all([this.ledger.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(), this.ledger.countDocuments(filter)]);
    const items = new Map((await this.items.find({ _id: { $in: rows.map((r) => r.itemId) } }).select('name unit').lean()).map((i) => [String(i._id), i]));
    const locs = new Map((await this.locations.find({ enterpriseId: oid(eid) }).select('name').lean()).map((l) => [String(l._id), l.name]));
    return { items: rows.map((r: any) => ({ ...r, id: String(r._id), _id: undefined, itemName: items.get(String(r.itemId))?.name, unit: items.get(String(r.itemId))?.unit, locationName: locs.get(String(r.locationId)) })), total, page, limit };
  }

  // ---------------------------------------------------------------- bulk import

  /**
   * Checks every row of a catalog sheet without writing anything: required columns, numbers, the store (by name or
   * code), items already in the catalog, rows repeated in the sheet and reused SKUs. Returns each row as it would be
   * imported, with its problems, so the sheet can be previewed - and fixed - before anything is saved.
   */
  async planImport(eid: string, actor: AuthUser, rows: ImportRowIn[], ignoredColumns: string[] = []) {
    if (rows.length > 5000) throw new BadRequestException('Import at most 5,000 rows at a time');
    const [groups, categories, items, locations] = await Promise.all([
      this.groups.find({ enterpriseId: oid(eid) }).lean(),
      this.categories.find({ enterpriseId: oid(eid) }).lean(),
      this.items.find({ enterpriseId: oid(eid) }).select('name sku').lean(),
      this.locations.find({ enterpriseId: oid(eid), active: { $ne: false } }).lean(),
    ]);
    const def = locations.find((l) => l.isDefault) ?? locations[0] ?? null;
    const gKey = new Map(groups.map((g) => [itemKey(g.name), g]));
    const cKey = new Map(categories.map((c) => [`${String(c.groupId)}|${itemKey(c.name)}`, c]));
    const known = new Map(items.map((i) => [itemKey(i.name), i.name]));
    const skus = new Set(items.filter((i) => i.sku).map((i) => i.sku!.trim()));
    const storeOf = (s: string) => locations.find((l) => itemKey(l.name) === itemKey(s) || (l.code && itemKey(l.code) === itemKey(s)));
    const storeNames = locations.map((l) => `"${l.name}"`).join(', ') || 'none';
    const authority = new Map<string, string | null>();
    const denied = async (storeId: Types.ObjectId | string) => { const k = String(storeId); if (!authority.has(k)) authority.set(k, await stockChangeDenied(this.locations, eid, actor, k)); return authority.get(k) ?? null; };
    const inFile = new Map<string, number>(), skuInFile = new Map<string, number>();
    const newGroups = new Set<string>(), newCats = new Set<string>();
    const num = (v: unknown, label: string, errors: string[]) => {
      if (v === undefined || v === null || v === '') return undefined;
      const n = typeof v === 'number' ? v : Number(String(v).replace(/,/g, '').trim());
      if (!Number.isFinite(n)) { errors.push(`${label} "${v}" is not a number`); return undefined; }
      if (n < 0) { errors.push(`${label} cannot be negative`); return undefined; }
      return n;
    };
    const planRow = async (r: ImportRowIn, idx: number) => {
      const sheetRow = idx + 2; // 1-based, after the header row
      const errors: string[] = [];
      const group = tidy(String(r.group ?? '')), category = tidy(String(r.category ?? '')), name = tidy(String(r.name ?? '')), unit = tidy(String(r.unit ?? ''));
      for (const [v, label] of [[group, 'Group'], [category, 'Category'], [name, 'Name'], [unit, 'Unit']] as const) if (!v) errors.push(`${label} is missing`);
      const reorderLevel = num(r.reorderLevel, 'Reorder level', errors);
      // Tool column: yes / no (blank = no) - a returnable tool is issued to people, never requested as material
      const toolText = itemKey(String(r.isTool ?? ''));
      const isTool = ['yes', 'y', 'true', '1', 'tool', 'returnable'].includes(toolText);
      if (toolText && !isTool && !['no', 'n', 'false', '0', 'material'].includes(toolText)) errors.push(`Tool "${r.isTool}" should be Yes or No`);
      // opening stock: the single Qty / Unit cost / Store columns, plus any "Qty (Store)" / "Unit cost (Store)" columns
      const blank = (v: unknown) => v === undefined || v === null || String(v).trim() === '';
      const entries = [
        ...(blank(r.openingQty) && blank(r.unitCost) && blank(r.location) ? [] : [{ tag: '', store: String(r.location ?? ''), qty: r.openingQty, cost: r.unitCost, single: true }]),
        ...(r.stores ?? []).map((x) => ({ tag: ` (${tidy(String(x.store ?? ''))})`, store: String(x.store ?? ''), qty: x.qty, cost: x.unitCost, single: false })),
      ];
      const openings: Array<{ storeId: string; store: string; qty: number; unitCost: number; value: number }> = [];
      const usedStores = new Set<string>();
      for (const en of entries) {
        const qty = num(en.qty, `Qty${en.tag}`, errors);
        const cost = num(en.cost, `Unit cost${en.tag}`, errors);
        if (qty && cost === undefined) errors.push(`Unit cost${en.tag} is missing for the opening quantity`);
        // a price or store only exists as part of opening stock: refuse rather than quietly drop it
        const noQty = !qty && (blank(en.qty) || qty === 0);
        if (cost !== undefined && noQty) errors.push(`Unit cost${en.tag} is given but Qty${en.tag} is missing or zero - the cost is kept only with an opening quantity`);
        // the store must exist; a blank single Store column means the default store
        const storeText = tidy(en.store);
        if (!en.single && !storeText) { errors.push('A Qty / Unit cost column names no store'); continue; }
        const store = storeText ? storeOf(storeText) : def;
        if (storeText && !store) errors.push(`Store "${storeText}" does not exist (stores: ${storeNames})`);
        if (!storeText && qty && !store) errors.push('There is no store to put the opening quantity in');
        if (en.single && storeText && noQty) errors.push('Store is given but Qty is missing or zero - the store is used only for an opening quantity');
        if (qty && store && cost !== undefined) {
          const sid = String(store._id);
          const why = await denied(store._id);
          if (why) errors.push(`${why} - you cannot enter an opening balance for ${store.name}`);
          if (usedStores.has(sid)) errors.push(`${store.name} has an opening quantity twice on this row`);
          else { usedStores.add(sid); openings.push({ storeId: sid, store: store.name, qty, unitCost: cost, value: r2(qty * cost) }); }
        }
      }
      const openingQty = r4(openings.reduce((x, o) => x + o.qty, 0));
      const value = r2(openings.reduce((x, o) => x + o.value, 0));
      if (name) {
        const key = itemKey(name);
        if (inFile.has(key)) errors.push(`Same item as row ${inFile.get(key)} of the sheet`);
        else if (known.has(key)) errors.push(`"${known.get(key)}" is already in the catalog - change its stock with a stock adjustment`);
        else inFile.set(key, sheetRow);
      }
      const sku = String(r.sku ?? '').trim() || undefined;
      if (sku) {
        if (skuInFile.has(sku)) errors.push(`SKU ${sku} is also on row ${skuInFile.get(sku)} of the sheet`);
        else if (skus.has(sku)) errors.push(`SKU ${sku} is already used by another item`);
        else skuInFile.set(sku, sheetRow);
      }
      const g = group ? gKey.get(itemKey(group)) : undefined;
      const c = g && category ? cKey.get(`${String(g._id)}|${itemKey(category)}`) : undefined;
      if (group && !g) newGroups.add(itemKey(group));
      if (category && !c) newCats.add(`${itemKey(group)}|${itemKey(category)}`);
      return {
        row: sheetRow, group: g?.name ?? group, category: c?.name ?? category, name, unit, sku, reorderLevel, isTool, openingQty, unitCost: openingQty ? r4(value / openingQty) : 0,
        value, openings, store: openings.length ? openings.map((x) => x.store).join(', ') : null,
        newGroup: !!group && !g, newCategory: !!category && !c, errors,
      };
    };
    // one row at a time: duplicates are reported against the first row that used the name
    const out: Array<Awaited<ReturnType<typeof planRow>>> = [];
    for (const [i, r] of rows.entries()) out.push(await planRow(r, i));
    const bad = out.filter((r) => r.errors.length);
    // columns of the sheet that carry data but were not understood: importing would silently drop them
    const sheetErrors = ignoredColumns.map((c) => `${c} has data but is not a column the import understands (it would be ignored). Give it a proper header (Group, Category, Name, Unit, SKU, Reorder level, Tool, Qty, Unit cost, Store) or remove it`);
    return {
      ok: !bad.length && !sheetErrors.length && out.length > 0,
      sheetErrors,
      summary: {
        rows: out.length, valid: out.length - bad.length, invalid: bad.length, newGroups: newGroups.size, newCategories: newCats.size,
        withStock: out.filter((r) => r.openingQty > 0).length, tools: out.filter((r) => r.isTool).length, stockValue: r2(out.reduce((a, r) => a + r.value, 0)),
      },
      rows: out,
    };
  }

  /**
   * Imports a catalog sheet - all rows or none. `preview` only checks (nothing is written). Otherwise the sheet is
   * checked again and, if every row is clean, groups, categories, items and opening stock are written in one
   * transaction; any problem imports nothing.
   */
  async importRows(eid: string, actor: AuthUser, rows: ImportRowIn[], preview = false, ignoredColumns: string[] = []) {
    const plan = await this.planImport(eid, actor, rows, ignoredColumns);
    if (preview) return plan;
    if (!plan.ok) throw new BadRequestException({ message: !plan.rows.length ? 'The sheet has no rows' : plan.sheetErrors.length && !plan.summary.invalid ? `Nothing was imported: ${plan.sheetErrors[0]}.` : `Nothing was imported: ${plan.summary.invalid} row${plan.summary.invalid === 1 ? ' has' : 's have'} problems. Fix the sheet and try again.`, preview: plan });
    const result = await this.tx.run(async (session) => {
      const gIds = new Map<string, Types.ObjectId>(), cIds = new Map<string, { _id: Types.ObjectId; groupId: Types.ObjectId }>();
      for (const g of await this.groups.find({ enterpriseId: oid(eid) }).session(session ?? null).lean()) gIds.set(itemKey(g.name), g._id);
      for (const c of await this.categories.find({ enterpriseId: oid(eid) }).session(session ?? null).lean()) cIds.set(`${String(c.groupId)}|${itemKey(c.name)}`, c);
      let groupsMade = 0, categoriesMade = 0, openings = 0;
      const docs = [];
      for (const r of plan.rows) {
        let g = gIds.get(itemKey(r.group));
        if (!g) { [{ _id: g }] = await this.groups.create([{ enterpriseId: oid(eid), name: r.group }], { session }); gIds.set(itemKey(r.group), g!); groupsMade++; }
        const ck = `${String(g)}|${itemKey(r.category)}`;
        let c = cIds.get(ck);
        if (!c) { const [made] = await this.categories.create([{ enterpriseId: oid(eid), groupId: g, name: r.category }], { session }); c = { _id: made._id, groupId: g! }; cIds.set(ck, c); categoriesMade++; }
        docs.push({ enterpriseId: oid(eid), groupId: g, categoryId: c._id, name: r.name, unit: r.unit, sku: r.sku, reorderLevel: r.reorderLevel ?? null, isTool: r.isTool, createdBy: oid(actor.sub) });
      }
      const made = await this.items.insertMany(docs, { session });
      for (const [i, r] of plan.rows.entries()) {
        if (!r.openings.length) continue;
        for (const o of r.openings) await this.engine.increase(eid, { itemId: made[i]._id, locationId: oid(o.storeId), qty: o.qty, type: 'opening', refType: 'import', userId: actor.sub, note: 'Opening balance (import)' }, o.unitCost, session);
        openings++;
      }
      return { created: made.length, openings, groups: groupsMade, categories: categoriesMade, stockValue: plan.summary.stockValue };
    });
    this.audit.record(actor, 'inventory.imported', 'inventory', undefined, result);
    return { ok: true, ...result };
  }

  // ---------------------------------------------------------------- BOM

  async listBoms(eid: string) {
    const list = await this.boms.find({ enterpriseId: oid(eid) }).sort({ name: 1 }).lean();
    const items = new Map((await this.items.find({ _id: { $in: list.flatMap((b) => b.lines.map((l) => l.itemId)) } }).select('name unit').lean()).map((i) => [String(i._id), i]));
    return list.map((b: any) => ({ ...b, id: String(b._id), _id: undefined, lines: b.lines.map((l: any) => ({ itemId: String(l.itemId), qtyPerUnit: l.qtyPerUnit, itemName: items.get(String(l.itemId))?.name, unit: items.get(String(l.itemId))?.unit })) }));
  }

  async saveBom(eid: string, id: string | null, dto: { name: string; description?: string; lines: Array<{ itemId: string; qtyPerUnit: number }>; active?: boolean }) {
    const ids = dto.lines.map((l) => l.itemId);
    if (new Set(ids).size !== ids.length) throw new BadRequestException('An item can appear only once in a BOM');
    if (ids.length && (await this.items.countDocuments({ enterpriseId: oid(eid), _id: { $in: ids.map(oid) } })) !== ids.length) throw new BadRequestException('Unknown item in BOM');
    const data = { ...dto, lines: dto.lines.map((l) => ({ itemId: oid(l.itemId), qtyPerUnit: l.qtyPerUnit })) };
    if (id) {
      const b = await this.boms.findOneAndUpdate({ _id: oid(id), enterpriseId: oid(eid) }, data, { new: true });
      if (!b) throw new NotFoundException();
      return b;
    }
    try {
      return await this.boms.create({ ...data, enterpriseId: oid(eid) });
    } catch (e: any) {
      if (e.code === 11000) throw new ConflictException('A BOM with this name already exists');
      throw e;
    }
  }
}

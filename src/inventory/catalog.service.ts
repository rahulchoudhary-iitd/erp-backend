import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { AuthUser } from '../common/decorators';
import { oid, oidOrNull } from '../common/db/objectid';
import { TxService } from '../common/tx.service';
import { escapeRegex } from '../common/utils/pagination';
import { r2, r4 } from '../common/utils/num';
import { AuditService } from '../audit/audit.service';
import { Bom, InventoryCategory, InventoryGroup, InventoryItem, LedgerEntry, StockBalance, StockLocation, Movement } from './inventory.schemas';
import { StockEngine } from './stock.engine';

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
  async updateCategory(eid: string, id: string, dto: { name: string; code?: string }) {
    const c = await this.categories.findOneAndUpdate({ _id: oid(id), enterpriseId: oid(eid) }, dto, { new: true });
    if (!c) throw new NotFoundException();
    return c;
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

  async createItem(eid: string, actor: AuthUser, dto: any) {
    const cat = await this.categories.findOne({ _id: oid(dto.categoryId), enterpriseId: oid(eid) });
    if (!cat) throw new BadRequestException('Unknown category');
    const item = await this.items.create({ ...dto, enterpriseId: oid(eid), groupId: cat.groupId, categoryId: cat._id, createdBy: oid(actor.sub) });
    if (dto.openingQty > 0) await this.opening(eid, actor, item._id, dto.openingLocationId, dto.openingQty, dto.openingUnitCost ?? 0);
    this.audit.record(actor, 'inventory.item_created', 'item', item._id, { name: item.name });
    return item;
  }

  async updateItem(eid: string, actor: AuthUser, id: string, dto: any) {
    const patch: any = { ...dto };
    if (dto.categoryId) {
      const cat = await this.categories.findOne({ _id: oid(dto.categoryId), enterpriseId: oid(eid) });
      if (!cat) throw new BadRequestException('Unknown category');
      patch.groupId = cat.groupId;
      patch.categoryId = cat._id;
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
  async stock(eid: string, q: { q?: string; categoryId?: string; groupId?: string; locationId?: string; lowOnly?: boolean; page?: number; limit?: number; includeInactive?: boolean }) {
    const filter: any = { enterpriseId: oid(eid) };
    if (!q.includeInactive) filter.active = true;
    if (q.categoryId) filter.categoryId = oid(q.categoryId);
    if (q.groupId) filter.groupId = oid(q.groupId);
    if (q.q) filter.$or = [{ name: new RegExp(escapeRegex(q.q), 'i') }, { sku: new RegExp(escapeRegex(q.q), 'i') }];
    const page = q.page ?? 1;
    const limit = q.limit ?? 50;
    // low-stock needs balances, so compute over the filtered set then page
    const all = await this.items.find(filter).sort({ name: 1 }).lean();
    const bal = await this.balances.find({ enterpriseId: oid(eid), itemId: { $in: all.map((i) => i._id) }, ...(q.locationId ? { locationId: oid(q.locationId) } : {}) }).lean();
    const locs = new Map((await this.locations.find({ enterpriseId: oid(eid) }).lean()).map((l) => [String(l._id), l.name]));
    const cats = new Map((await this.categories.find({ enterpriseId: oid(eid) }).lean()).map((c) => [String(c._id), c.name]));
    const grps = new Map((await this.groups.find({ enterpriseId: oid(eid) }).lean()).map((g) => [String(g._id), g.name]));
    const transit = new Map<string, number>((await this.movements.aggregate([{ $match: { enterpriseId: oid(eid), type: 'issue', status: 'dispatched' } }, { $group: { _id: '$itemId', qty: { $sum: '$qty' } } }])).map((t) => [String(t._id), r4(t.qty)]));
    const by = new Map<string, typeof bal>();
    for (const b of bal) by.set(String(b.itemId), [...(by.get(String(b.itemId)) ?? []), b]);

    let rows = all.map((i: any) => {
      const bs = (by.get(String(i._id)) ?? []).filter((b) => b.qty !== 0);
      const qty = r4(bs.reduce((a, b) => a + b.qty, 0));
      const value = r2(bs.reduce((a, b) => a + b.qty * b.avgCost, 0));
      return {
        id: String(i._id), name: i.name, sku: i.sku, unit: i.unit, active: i.active, reorderLevel: i.reorderLevel,
        categoryId: String(i.categoryId), category: cats.get(String(i.categoryId)), groupId: String(i.groupId), group: grps.get(String(i.groupId)),
        qty, dispatchedNotReceived: transit.get(String(i._id)) ?? 0, value, avgCost: qty > 0 ? r4(value / qty) : 0, low: i.reorderLevel !== null && i.reorderLevel !== undefined && qty <= i.reorderLevel,
        locations: bs.map((b) => ({ locationId: String(b.locationId), name: locs.get(String(b.locationId)), qty: b.qty, avgCost: b.avgCost })),
      };
    });
    if (q.locationId) rows = rows.filter((r) => r.qty > 0 || !q.lowOnly);
    if (q.lowOnly) rows = rows.filter((r) => r.low);
    const total = rows.length;
    const totals = { value: r2(rows.reduce((a, r) => a + r.value, 0)), lowCount: rows.filter((r) => r.low).length };
    return { items: rows.slice((page - 1) * limit, page * limit), total, page, limit, totals };
  }

  /** Furniture-style summary: what the store holds, what is on its way to requesters and what is running low. */
  async valueSummary(eid: string) {
    const bal = await this.balances.find({ enterpriseId: oid(eid), qty: { $ne: 0 } }).lean();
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
    return { item, locations: bal.map((b: any) => ({ locationId: String(b.locationId), name: locs.get(String(b.locationId))?.name, kind: locs.get(String(b.locationId))?.kind, qty: b.qty, avgCost: b.avgCost, value: r2(b.qty * b.avgCost) })) };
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

  /** Creates missing groups / categories / items and optional opening balances from tabular rows (parsed client-side from CSV / Excel). */
  async importRows(eid: string, actor: AuthUser, rows: Array<{ group: string; category: string; name: string; unit: string; sku?: string; reorderLevel?: number; openingQty?: number; unitCost?: number; location?: string }>) {
    if (rows.length > 5000) throw new BadRequestException('Import at most 5,000 rows at a time');
    const errors: Array<{ row: number; error: string }> = [];
    let created = 0;
    let updated = 0;
    let openings = 0;
    const locCache = new Map<string, Types.ObjectId>();
    const def = await this.defaultLocation(eid);
    for (const [idx, r] of rows.entries()) {
      try {
        if (!r.group?.trim() || !r.category?.trim() || !r.name?.trim() || !r.unit?.trim()) throw new Error('group, category, name and unit are required');
        const g = await this.groups.findOneAndUpdate({ enterpriseId: oid(eid), name: r.group.trim() }, { $setOnInsert: { enterpriseId: oid(eid), name: r.group.trim() } }, { upsert: true, new: true });
        const c = await this.categories.findOneAndUpdate({ enterpriseId: oid(eid), groupId: g._id, name: r.category.trim() }, { $setOnInsert: { enterpriseId: oid(eid), groupId: g._id, name: r.category.trim() } }, { upsert: true, new: true });
        const existing = await this.items.findOne({ enterpriseId: oid(eid), categoryId: c._id, name: r.name.trim() });
        let item: any = existing;
        if (existing) {
          existing.unit = r.unit.trim();
          if (r.sku) existing.sku = r.sku.trim();
          if (r.reorderLevel !== undefined && r.reorderLevel !== null && !isNaN(Number(r.reorderLevel))) existing.reorderLevel = Number(r.reorderLevel);
          await existing.save();
          updated++;
        } else {
          item = await this.items.create({ enterpriseId: oid(eid), groupId: g._id, categoryId: c._id, name: r.name.trim(), unit: r.unit.trim(), sku: r.sku?.trim() || undefined, reorderLevel: r.reorderLevel ?? null, createdBy: oid(actor.sub) });
          created++;
        }
        if (r.openingQty && Number(r.openingQty) > 0) {
          let locId = def._id;
          if (r.location?.trim()) {
            const key = r.location.trim().toLowerCase();
            if (!locCache.has(key)) {
              const l = await this.locations.findOne({ enterpriseId: oid(eid), name: new RegExp(`^${escapeRegex(r.location.trim())}$`, 'i') });
              if (!l) throw new Error(`Unknown location "${r.location}"`);
              locCache.set(key, l._id);
            }
            locId = locCache.get(key)!;
          }
          await this.tx.run((s) => this.engine.increase(eid, { itemId: item._id, locationId: locId, qty: Number(r.openingQty), type: 'opening', refType: 'import', userId: actor.sub, note: 'Opening balance (import)' }, Number(r.unitCost ?? 0), s));
          openings++;
        }
      } catch (e: any) {
        errors.push({ row: idx + 1, error: e.code === 11000 ? 'Duplicate item or SKU' : e.message });
      }
    }
    this.audit.record(actor, 'inventory.imported', 'inventory', undefined, { created, updated, openings, errors: errors.length });
    return { created, updated, openings, rejected: errors.length, errors: errors.slice(0, 100) };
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

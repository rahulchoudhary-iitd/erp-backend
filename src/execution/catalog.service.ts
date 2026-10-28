import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import { AuthUser } from '../common/decorators';
import { oid } from '../common/db/objectid';
import { TxService } from '../common/tx.service';
import { escapeRegex } from '../common/utils/pagination';
import { r2, r4 } from '../common/utils/num';
import { AuditService } from '../audit/audit.service';
import { UsersService } from '../org/users.service';
import { Project } from '../projects/projects.schemas';
import { itemKey } from '../inventory/catalog.service';
import { ExecItem, ExecSite, ExecSiteStock, ExecStockTxn, ExecVendor } from './execution.schemas';

const tidy = (name: string) => name.trim().replace(/\s+/g, ' ');

/** What a stock change is for - written to the transaction trail next to the change itself. */
export interface TxnCtx {
  type: string;
  actor?: Pick<AuthUser, 'sub' | 'name'> | null;
  refType?: string;
  refId?: Types.ObjectId | string;
  refNumber?: number;
  counterparty?: string;
  note?: string;
}

/** Items, vendors, sites and the two kinds of stock (central store, per-site). */
@Injectable()
export class ExecCatalogService {
  constructor(
    @InjectModel(ExecItem.name) readonly items: Model<ExecItem>,
    @InjectModel(ExecVendor.name) readonly vendors: Model<ExecVendor>,
    @InjectModel(ExecSite.name) readonly sites: Model<ExecSite>,
    @InjectModel(ExecSiteStock.name) readonly siteStock: Model<ExecSiteStock>,
    @InjectModel(Project.name) private readonly projects: Model<Project>,
    @InjectModel(ExecStockTxn.name) readonly txns: Model<ExecStockTxn>,
    private readonly users: UsersService,
    private readonly tx: TxService,
    private readonly audit: AuditService,
  ) {}

  // ---------------------------------------------------------------- stock primitives

  private async trail(eid: string | Types.ObjectId, scope: 'store' | 'site', itemId: Types.ObjectId, projectId: Types.ObjectId | null, delta: number, running: number, ctx: TxnCtx | undefined, session?: ClientSession, cost?: { unitCost: number; valueDelta: number }) {
    if (!ctx) return;
    await this.txns.create([{
      enterpriseId: oid(eid), scope, projectId, itemId, type: ctx.type, qtyDelta: r4(delta), runningQty: r4(running), unitCost: r4(cost?.unitCost ?? 0), valueDelta: r2(cost?.valueDelta ?? 0), refType: ctx.refType, refId: ctx.refId ? oid(ctx.refId) : undefined, refNumber: ctx.refNumber,
      counterparty: ctx.counterparty, by: ctx.actor?.sub ? oid(ctx.actor.sub) : undefined, byName: ctx.actor?.name, note: ctx.note,
    }], { session });
  }

  /**
   * Value of a stock change: a decrease leaves at the current average cost (or at `unitCost` when given - a loan going
   * back at its loan cost), an increase arrives at `unitCost` (default: the current average). Taking the last unit takes
   * the remaining value with it, so no rounding residue is left behind.
   */
  private valueOf(curQty: number, curValue: number, delta: number, unitCost?: number) {
    const avg = curQty > 1e-9 ? curValue / curQty : 0;
    const uc = unitCost ?? avg;
    let valueDelta = r2(delta * uc);
    if (delta < 0 && (curQty + delta <= 1e-9 || curValue + valueDelta < 0)) valueDelta = -curValue;
    return { unitCost: r4(uc), valueDelta: r2(valueDelta) };
  }

  /** Atomically changes the central store quantity and value; a decrease never takes it below zero. */
  async addStoreStock(eid: string | Types.ObjectId, itemId: Types.ObjectId, delta: number, session?: ClientSession, ctx?: TxnCtx, unitCost?: number) {
    const cur = await this.items.findOne({ _id: itemId, enterpriseId: oid(eid) }).session(session ?? null);
    if (!cur) throw new NotFoundException('Item not found');
    if (delta < 0 && cur.storeQty < -delta - 1e-9) throw new BadRequestException(`Not enough in the store: ${r4(cur.storeQty)} ${cur.unit} of ${cur.name} available`);
    const cost = this.valueOf(cur.storeQty, cur.storeValue ?? 0, delta, unitCost);
    const filter: any = { _id: itemId, enterpriseId: oid(eid) };
    if (delta < 0) filter.storeQty = { $gte: -delta - 1e-9 };
    const r = await this.items.findOneAndUpdate(filter, { $inc: { storeQty: r4(delta), storeValue: cost.valueDelta } }, { new: true, session });
    if (!r) throw new BadRequestException(`Not enough in the store: ${r4(cur.storeQty)} ${cur.unit} of ${cur.name} available`);
    await this.trail(eid, 'store', itemId, null, delta, r.storeQty, ctx, session, cost);
    return Object.assign(r, { movedAt: cost });
  }

  /** Atomically changes what a site holds and its value; a decrease never takes it below zero. */
  async addSiteStock(eid: string | Types.ObjectId, projectId: Types.ObjectId, itemId: Types.ObjectId, delta: number, session?: ClientSession, ctx?: TxnCtx, unitCost?: number) {
    const cur = await this.siteStock.findOne({ enterpriseId: oid(eid), projectId, itemId }).session(session ?? null);
    if (delta < 0 && (cur?.qty ?? 0) < -delta - 1e-9) throw new BadRequestException(`The site only holds ${r4(cur?.qty ?? 0)} of this item`);
    const cost = this.valueOf(cur?.qty ?? 0, cur?.value ?? 0, delta, unitCost);
    let r;
    if (delta < 0) {
      r = await this.siteStock.findOneAndUpdate({ enterpriseId: oid(eid), projectId, itemId, qty: { $gte: -delta - 1e-9 } }, { $inc: { qty: r4(delta), value: cost.valueDelta } }, { new: true, session });
      if (!r) throw new BadRequestException('The site does not hold that much of this item');
    } else {
      r = await this.siteStock.findOneAndUpdate({ enterpriseId: oid(eid), projectId, itemId }, { $inc: { qty: r4(delta), value: cost.valueDelta } }, { upsert: true, new: true, session });
    }
    await this.trail(eid, 'site', itemId, projectId, delta, r!.qty, ctx, session, cost);
    return Object.assign(r!, { movedAt: cost });
  }

  /** Average cost of an item at the store / at a site right now. */
  async storeAvg(eid: string | Types.ObjectId, itemId: Types.ObjectId, session?: ClientSession) {
    const it = await this.items.findOne({ _id: itemId, enterpriseId: oid(eid) }).select('storeQty storeValue').session(session ?? null).lean();
    return it && it.storeQty > 1e-9 ? r4((it.storeValue ?? 0) / it.storeQty) : 0;
  }
  async siteAvg(eid: string | Types.ObjectId, projectId: Types.ObjectId, itemId: Types.ObjectId, session?: ClientSession) {
    const s = await this.siteStock.findOne({ enterpriseId: oid(eid), projectId, itemId }).session(session ?? null).lean();
    return s && s.qty > 1e-9 ? r4((s.value ?? 0) / s.qty) : 0;
  }

  async siteHolds(eid: string, projectId: Types.ObjectId | string, itemId: Types.ObjectId | string): Promise<number> {
    return (await this.siteStock.findOne({ enterpriseId: oid(eid), projectId: oid(projectId), itemId: oid(itemId) }).lean())?.qty ?? 0;
  }

  // ---------------------------------------------------------------- items

  async listItems(eid: string, q: { q?: string; lowOnly?: boolean; includeInactive?: boolean }) {
    const filter: any = { enterpriseId: oid(eid) };
    if (!q.includeInactive) filter.active = true;
    if (q.q) filter.name = new RegExp(escapeRegex(q.q), 'i');
    const list = await this.items.find(filter).sort({ group: 1, name: 1 }).limit(2000).lean();
    const out = list.map((i: any) => ({ ...i, id: String(i._id), _id: undefined, low: i.reorderLevel != null && i.storeQty <= i.reorderLevel }));
    return q.lowOnly ? out.filter((i) => i.low) : out;
  }

  /** An item is registered once: the same name, ignoring capitals and spaces, is refused. */
  private async assertNewName(eid: string, name: string, exceptId?: string) {
    const clash = (await this.items.find({ enterpriseId: oid(eid), ...(exceptId ? { _id: { $ne: oid(exceptId) } } : {}) }).select('name').lean()).find((i) => itemKey(i.name) === itemKey(name));
    if (clash) throw new ConflictException(`"${clash.name}" is already an item - an item can be registered only once`);
  }

  async createItem(eid: string, actor: AuthUser, dto: { name: string; unit: string; group?: string; storeQty?: number; openingRate?: number; reorderLevel?: number }) {
    await this.assertNewName(eid, dto.name);
    dto = { ...dto, name: tidy(dto.name) };
    try {
      const qty = dto.storeQty ?? 0, rate = dto.openingRate ?? 0;
      const it = await this.items.create({ enterpriseId: oid(eid), name: dto.name, unit: dto.unit, group: dto.group, storeQty: qty, storeValue: r2(qty * rate), reorderLevel: dto.reorderLevel ?? null });
      if (it.storeQty > 0) await this.trail(eid, 'store', it._id, null, it.storeQty, it.storeQty, { type: 'opening', actor, note: 'Opening stock' }, undefined, { unitCost: rate, valueDelta: r2(qty * rate) });
      this.audit.record(actor, 'execution.item_created', 'exec_item', it._id, { name: it.name });
      return it;
    } catch (e: any) {
      if (e.code === 11000) throw new ConflictException('An item with this name already exists');
      throw e;
    }
  }

  async updateItem(eid: string, actor: AuthUser, id: string, dto: { name?: string; unit?: string; group?: string; reorderLevel?: number | null; active?: boolean }) {
    const patch: any = Object.fromEntries(Object.entries(dto).filter(([, v]) => v !== undefined));
    if (patch.name !== undefined) { await this.assertNewName(eid, patch.name, id); patch.name = tidy(patch.name); }
    const it = await this.items.findOneAndUpdate({ _id: oid(id), enterpriseId: oid(eid) }, patch, { new: true });
    if (!it) throw new NotFoundException('Item not found');
    this.audit.record(actor, 'execution.item_updated', 'exec_item', it._id);
    return it;
  }

  /** Bulk create from a spreadsheet; existing names are skipped. */
  async importItems(eid: string, actor: AuthUser, rows: Array<{ name: string; unit: string; group?: string; qty?: number; rate?: number }>) {
    let created = 0;
    let skipped = 0;
    // items already registered and rows seen earlier in the sheet are skipped (and never get stock added)
    const known = new Set((await this.items.find({ enterpriseId: oid(eid) }).select('name').lean()).map((i) => itemKey(i.name)));
    for (const r of rows) {
      const key = r.name ? itemKey(r.name) : '';
      if (!key || !r.unit?.trim() || known.has(key)) { skipped++; continue; }
      known.add(key);
      const qty = Math.max(0, r.qty ?? 0), rate = Math.max(0, r.rate ?? 0);
      const it = await this.items.create({ enterpriseId: oid(eid), name: tidy(r.name), unit: r.unit.trim(), group: r.group?.trim(), storeQty: qty, storeValue: r2(qty * rate) });
      if (it.storeQty > 0) await this.trail(eid, 'store', it._id, null, it.storeQty, it.storeQty, { type: 'opening', actor, note: 'Opening stock (import)' }, undefined, { unitCost: rate, valueDelta: r2(qty * rate) });
      created++;
    }
    this.audit.record(actor, 'execution.items_imported', 'exec_item', undefined, { created, skipped });
    return { created, skipped };
  }

  /** Counting the store: add or remove stock with a reason (damage, found, correction). Added stock comes in at `rate` (default: the current average). */
  async adjustStore(eid: string, actor: AuthUser, id: string, delta: number, reason: string, rate?: number) {
    if (!delta) throw new BadRequestException('Enter a non-zero quantity');
    const it = await this.addStoreStock(eid, oid(id), delta, undefined, { type: 'adjustment', actor, refType: 'exec_item', refId: id, note: reason }, delta > 0 ? rate : undefined);
    this.audit.record(actor, 'execution.store_adjusted', 'exec_item', it._id, { delta, reason });
    return it;
  }

  // ---------------------------------------------------------------- vendors

  listVendors(eid: string) {
    return this.vendors.find({ enterpriseId: oid(eid) }).sort({ name: 1 });
  }
  async createVendor(eid: string, dto: { name: string; phone?: string; gstin?: string; pan?: string; address?: string; email?: string; contractor?: boolean }) {
    try {
      return await this.vendors.create({ enterpriseId: oid(eid), name: dto.name, phone: dto.phone, gstin: dto.gstin, pan: dto.pan, address: dto.address, email: dto.email, contractor: !!dto.contractor });
    } catch (e: any) {
      if (e.code === 11000) throw new ConflictException('A vendor with this name already exists');
      throw e;
    }
  }
  async updateVendor(eid: string, id: string, dto: { name?: string; phone?: string; gstin?: string; pan?: string; address?: string; email?: string; contractor?: boolean; active?: boolean }) {
    const v = await this.vendors.findOneAndUpdate({ _id: oid(id), enterpriseId: oid(eid) }, Object.fromEntries(Object.entries(dto).filter(([, x]) => x !== undefined)), { new: true });
    if (!v) throw new NotFoundException('Vendor not found');
    return v;
  }

  // ---------------------------------------------------------------- sites

  /** Every project with its (optional) site assignment and a stock summary. */
  async listSites(eid: string, actor: AuthUser, mineOnly: boolean) {
    const sites = await this.sites.find({ enterpriseId: oid(eid) }).lean();
    const byProject = new Map(sites.map((s) => [String(s.projectId), s]));
    const projects = await this.projects.find({ enterpriseId: oid(eid), status: { $ne: 'cancelled' } }).select('name code').sort({ name: 1 }).lean();
    const stock = await this.siteStock.aggregate([{ $match: { enterpriseId: oid(eid), qty: { $gt: 0 } } }, { $group: { _id: '$projectId', items: { $sum: 1 } } }]);
    const items = new Map(stock.map((s) => [String(s._id), s.items]));
    const people = await this.users.refs(sites.flatMap((s) => [s.supervisorId, s.managerId]));
    let rows = projects.map((p: any) => {
      const s = byProject.get(String(p._id));
      return { projectId: String(p._id), name: p.name, code: p.code, supervisor: s?.supervisorId ? people.get(String(s.supervisorId)) ?? null : null, manager: s?.managerId ? people.get(String(s.managerId)) ?? null : null, supervisorId: s?.supervisorId ? String(s.supervisorId) : null, managerId: s?.managerId ? String(s.managerId) : null, stockedItems: items.get(String(p._id)) ?? 0 };
    });
    if (mineOnly) rows = rows.filter((r) => r.supervisorId === actor.sub || r.managerId === actor.sub);
    return rows;
  }

  async assignSite(eid: string, actor: AuthUser, projectId: string, supervisorId: string | null, managerId: string | null) {
    if (!(await this.projects.exists({ _id: oid(projectId), enterpriseId: oid(eid) }))) throw new NotFoundException('Project not found');
    const s = await this.sites.findOneAndUpdate({ enterpriseId: oid(eid), projectId: oid(projectId) }, { supervisorId: supervisorId ? oid(supervisorId) : null, managerId: managerId ? oid(managerId) : null }, { upsert: true, new: true });
    this.audit.record(actor, 'execution.site_assigned', 'exec_site', s._id, { projectId, supervisorId, managerId });
    return s;
  }

  async siteFor(eid: string, projectId: string | Types.ObjectId) {
    return this.sites.findOne({ enterpriseId: oid(eid), projectId: oid(projectId) });
  }

  /** What a site holds right now. */
  async stockAtSite(eid: string, projectId: string) {
    const rows = await this.siteStock.find({ enterpriseId: oid(eid), projectId: oid(projectId), qty: { $gt: 0 } }).lean();
    const items = new Map((await this.items.find({ _id: { $in: rows.map((r) => r.itemId) } }).select('name unit').lean()).map((i) => [String(i._id), i]));
    return rows.map((r: any) => ({ itemId: String(r.itemId), name: items.get(String(r.itemId))?.name, unit: items.get(String(r.itemId))?.unit, qty: r.qty, value: r.value ?? 0 })).sort((a, b) => String(a.name).localeCompare(String(b.name)));
  }

  /** Sites that hold an item, for choosing where to borrow from. */
  async whoHolds(eid: string, itemId: string, exceptProjectId?: string) {
    const rows = await this.siteStock.find({ enterpriseId: oid(eid), itemId: oid(itemId), qty: { $gt: 0 }, ...(exceptProjectId ? { projectId: { $ne: oid(exceptProjectId) } } : {}) }).lean();
    const ps = new Map((await this.projects.find({ _id: { $in: rows.map((r) => r.projectId) } }).select('name').lean()).map((p) => [String(p._id), p.name]));
    return rows.map((r: any) => ({ siteId: String(r.projectId), name: ps.get(String(r.projectId)), qty: r.qty }));
  }

  // ---------------------------------------------------------------- transactions

  /**
   * The stock trail of the central store (scope=store) or of sites (scope=site, optionally one project).
   * People who are not store / procurement / admin only see the sites they supervise or manage.
   */
  async transactions(eid: string, actor: AuthUser, q: { scope?: 'store' | 'site'; projectId?: string; itemId?: string; type?: string; from?: string; to?: string; q?: string; page?: number; limit?: number }) {
    const filter: any = { enterpriseId: oid(eid) };
    const seesAll = ['execution.view_all', 'execution.allocate', 'execution.store', 'execution.procure', 'execution.catalog'].some((p) => actor.permissions.has(p));
    if (q.scope) filter.scope = q.scope;
    if (q.projectId) filter.projectId = oid(q.projectId);
    if (!seesAll) {
      const mine = await this.sites.find({ enterpriseId: oid(eid), $or: [{ supervisorId: oid(actor.sub) }, { managerId: oid(actor.sub) }] }).select('projectId').lean();
      const ids = mine.map((m) => m.projectId);
      filter.scope = 'site';
      filter.projectId = q.projectId ? (ids.some((i) => String(i) === q.projectId) ? oid(q.projectId) : { $in: [] }) : { $in: ids };
    }
    if (q.itemId) filter.itemId = oid(q.itemId);
    if (q.type) filter.type = q.type;
    if (q.from || q.to) filter.createdAt = { ...(q.from ? { $gte: new Date(`${q.from}T00:00:00.000Z`) } : {}), ...(q.to ? { $lte: new Date(`${q.to}T23:59:59.999Z`) } : {}) };
    if (q.q) {
      const ids = await this.items.find({ enterpriseId: oid(eid), name: new RegExp(escapeRegex(q.q), 'i') }).select('_id').limit(500).lean();
      filter.itemId = { $in: ids.map((i) => i._id) };
    }
    const page = q.page ?? 1, limit = Math.min(q.limit ?? 40, 200);
    const [rows, total] = await Promise.all([this.txns.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(), this.txns.countDocuments(filter)]);
    const items = new Map((await this.items.find({ _id: { $in: rows.map((r) => r.itemId) } }).select('name unit').lean()).map((i) => [String(i._id), i]));
    const projects = new Map((await this.projects.find({ _id: { $in: rows.map((r) => r.projectId).filter(Boolean) } }).select('name').lean()).map((p) => [String(p._id), p.name]));
    return {
      items: rows.map((r: any) => ({ ...r, id: String(r._id), _id: undefined, itemName: items.get(String(r.itemId))?.name, unit: items.get(String(r.itemId))?.unit, siteName: r.projectId ? projects.get(String(r.projectId)) : null })),
      total, page, limit,
    };
  }
}

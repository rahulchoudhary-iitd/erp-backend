import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import { AuthUser } from '../common/decorators';
import { eq, oid } from '../common/db/objectid';
import { TxService } from '../common/tx.service';
import { escapeRegex } from '../common/utils/pagination';
import { r2, r4 } from '../common/utils/num';
import { AuditService } from '../audit/audit.service';
import { UsersService } from '../org/users.service';
import { Project } from '../projects/projects.schemas';
import { itemKey } from '../inventory/catalog.service';
import { ExecItem, ExecSite, ExecSiteStock, ExecStockTxn, ExecStore, ExecStoreStock, ExecVendor, supervises } from './execution.schemas';
import { ExecScopeService } from './scope.service';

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

/** Items, vendors, sites, stores and the two kinds of stock (per store, per site). */
type AdjustRowIn = { item?: unknown; store?: unknown; kind?: unknown; qty?: unknown; price?: unknown; reason?: unknown };
type ImportExecRow = { name?: unknown; unit?: unknown; group?: unknown; qty?: unknown; rate?: unknown; store?: unknown; stores?: Array<{ store?: unknown; qty?: unknown; rate?: unknown }> };

@Injectable()
export class ExecCatalogService {
  constructor(
    @InjectModel(ExecItem.name) readonly items: Model<ExecItem>,
    @InjectModel(ExecVendor.name) readonly vendors: Model<ExecVendor>,
    @InjectModel(ExecSite.name) readonly sites: Model<ExecSite>,
    @InjectModel(ExecSiteStock.name) readonly siteStock: Model<ExecSiteStock>,
    @InjectModel(Project.name) private readonly projects: Model<Project>,
    @InjectModel(ExecStockTxn.name) readonly txns: Model<ExecStockTxn>,
    @InjectModel(ExecStore.name) readonly stores: Model<ExecStore>,
    @InjectModel(ExecStoreStock.name) readonly storeStock: Model<ExecStoreStock>,
    private readonly scope: ExecScopeService,
    private readonly users: UsersService,
    private readonly tx: TxService,
    private readonly audit: AuditService,
  ) {}

  // ---------------------------------------------------------------- stock primitives

  private async trail(eid: string | Types.ObjectId, scope: 'store' | 'site', itemId: Types.ObjectId, projectId: Types.ObjectId | null, delta: number, running: number, ctx: TxnCtx | undefined, session?: ClientSession, cost?: { unitCost: number; valueDelta: number }, storeId?: Types.ObjectId | null) {
    if (!ctx) return;
    await this.txns.create([{
      enterpriseId: oid(eid), scope, projectId, storeId: storeId ?? null, itemId, type: ctx.type, qtyDelta: r4(delta), runningQty: r4(running), unitCost: r4(cost?.unitCost ?? 0), valueDelta: r2(cost?.valueDelta ?? 0), refType: ctx.refType, refId: ctx.refId ? oid(ctx.refId) : undefined, refNumber: ctx.refNumber,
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

  /**
   * Atomically changes what one store holds of an item (and its value); a decrease never takes it below zero. The item's
   * own storeQty / storeValue stay the totals across every store. Without a store the default store is used.
   */
  async addStoreStock(eid: string | Types.ObjectId, itemId: Types.ObjectId, delta: number, session?: ClientSession, ctx?: TxnCtx, unitCost?: number, storeId?: Types.ObjectId | string | null) {
    const item = await this.items.findOne({ _id: itemId, enterpriseId: oid(eid) }).session(session ?? null);
    if (!item) throw new NotFoundException('Item not found');
    const store = storeId ? await this.scope.storeOrFail(String(eid), storeId, delta > 0) : await this.scope.defaultStore(String(eid));
    const cur = await this.storeStock.findOne({ enterpriseId: oid(eid), storeId: store._id, itemId }).session(session ?? null);
    const have = cur?.qty ?? 0;
    const short = () => new BadRequestException(`Not enough in ${store.name}: ${r4(have)} ${item.unit} of ${item.name} available`);
    if (delta < 0 && have < -delta - 1e-9) throw short();
    const cost = this.valueOf(have, cur?.value ?? 0, delta, unitCost);
    const key = { enterpriseId: oid(eid), storeId: store._id, itemId };
    const bal = delta < 0
      ? await this.storeStock.findOneAndUpdate({ ...key, qty: { $gte: -delta - 1e-9 } }, { $inc: { qty: r4(delta), value: cost.valueDelta } }, { new: true, session })
      : await this.storeStock.findOneAndUpdate(key, { $inc: { qty: r4(delta), value: cost.valueDelta } }, { upsert: true, new: true, session });
    if (!bal) throw short();
    const r = await this.items.findOneAndUpdate({ _id: itemId, enterpriseId: oid(eid) }, { $inc: { storeQty: r4(delta), storeValue: cost.valueDelta } }, { new: true, session });
    await this.trail(eid, 'store', itemId, null, delta, bal.qty, ctx, session, cost, store._id);
    return Object.assign(r!, { movedAt: cost, storeId: store._id, storeName: store.name });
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

  /** Average cost of an item in one store (default store when none is named). */
  async storeAvg(eid: string | Types.ObjectId, itemId: Types.ObjectId, session?: ClientSession, storeId?: Types.ObjectId | string | null) {
    const sid = storeId ? oid(storeId) : (await this.scope.defaultStore(String(eid)))._id;
    const b = await this.storeStock.findOne({ enterpriseId: oid(eid), storeId: sid, itemId }).session(session ?? null).lean();
    return b && b.qty > 1e-9 ? r4((b.value ?? 0) / b.qty) : 0;
  }
  async storeHolds(eid: string, storeId: Types.ObjectId | string, itemId: Types.ObjectId | string): Promise<number> {
    return (await this.storeStock.findOne({ enterpriseId: oid(eid), storeId: oid(storeId), itemId: oid(itemId) }).lean())?.qty ?? 0;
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
    const bal = await this.storeStock.find({ enterpriseId: oid(eid), itemId: { $in: list.map((i) => i._id) }, qty: { $gt: 1e-9 } }).lean();
    const names = new Map((await this.stores.find({ enterpriseId: oid(eid) }).select('name').lean()).map((x) => [String(x._id), x.name]));
    const by = new Map<string, any[]>();
    for (const b of bal) by.set(String(b.itemId), [...(by.get(String(b.itemId)) ?? []), { storeId: String(b.storeId), name: names.get(String(b.storeId)) ?? 'Store', qty: r4(b.qty), value: r2(b.value ?? 0) }]);
    const out = list.map((i: any) => ({ ...i, id: String(i._id), _id: undefined, low: i.reorderLevel != null && i.storeQty <= i.reorderLevel, stores: (by.get(String(i._id)) ?? []).sort((a, b) => a.name.localeCompare(b.name)) }));
    return q.lowOnly ? out.filter((i) => i.low) : out;
  }

  /** An item is registered once: the same name, ignoring capitals and spaces, is refused. */
  private async assertNewName(eid: string, name: string, exceptId?: string) {
    const clash = (await this.items.find({ enterpriseId: oid(eid), ...(exceptId ? { _id: { $ne: oid(exceptId) } } : {}) }).select('name').lean()).find((i) => itemKey(i.name) === itemKey(name));
    if (clash) throw new ConflictException(`"${clash.name}" is already an item - an item can be registered only once`);
  }

  async createItem(eid: string, actor: AuthUser, dto: { name: string; unit: string; group?: string; storeQty?: number; openingRate?: number; reorderLevel?: number; storeId?: string; openings?: Array<{ storeId?: string; qty: number; rate?: number }> }) {
    await this.assertNewName(eid, dto.name);
    dto = { ...dto, name: tidy(dto.name) };
    try {
      // opening stock in one or several stores, all checked before the item is saved
      const asked = dto.openings?.length ? dto.openings : (dto.storeQty ?? 0) > 0 ? [{ storeId: dto.storeId, qty: dto.storeQty!, rate: dto.openingRate ?? 0 }] : [];
      const lines: Array<{ storeId: Types.ObjectId; qty: number; rate: number }> = [];
      for (const a of asked) {
        if (!(a.qty > 0)) throw new BadRequestException('Each opening quantity must be above zero');
        if (a.rate === undefined || a.rate === null || !(a.rate >= 0)) throw new BadRequestException('Give the rate of each opening quantity');
        const store = await this.scope.storeFor(eid, a.storeId);
        const denied = await this.scope.stockChangeDenied(eid, actor, store._id);
        if (denied) throw new ForbiddenException(`${denied} - you cannot enter opening stock for ${store.name}`);
        if (lines.some((l) => String(l.storeId) === String(store._id))) throw new BadRequestException(`${store.name} appears twice in the opening stock`);
        lines.push({ storeId: store._id, qty: a.qty, rate: a.rate });
      }
      let it = await this.items.create({ enterpriseId: oid(eid), name: dto.name, unit: dto.unit, group: dto.group, reorderLevel: dto.reorderLevel ?? null });
      for (const l of lines) it = (await this.addStoreStock(eid, it._id, l.qty, undefined, { type: 'opening', actor, note: 'Opening stock' }, l.rate, l.storeId)) as any;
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

  /**
   * Checks a catalog sheet without writing anything: every row as it would be imported, with its problems. Opening stock
   * comes from the Qty / Rate columns (into `storeId` or the default store, or the row's Store) and from any
   * "Qty (Store)" / "Rate (Store)" columns, one store each.
   */
  async planImport(eid: string, actor: AuthUser, rows: ImportExecRow[], storeId?: string, ignoredColumns: string[] = []) {
    if (rows.length > 3000) throw new BadRequestException('Import at most 3,000 rows at a time');
    const [stores, existing] = await Promise.all([
      this.stores.find({ enterpriseId: oid(eid), active: true }).lean(),
      this.items.find({ enterpriseId: oid(eid) }).select('name').lean(),
    ]);
    const storeOf = (name: string) => stores.find((x) => itemKey(x.name) === itemKey(name) || (x.code && itemKey(x.code) === itemKey(name)));
    const storeNames = stores.map((x) => `"${x.name}"`).join(', ') || 'none';
    const dflt = storeId ? stores.find((x) => String(x._id) === String(storeId)) : await this.scope.defaultStore(eid);
    if (storeId && !dflt) throw new BadRequestException('Unknown or closed store');
    const known = new Map(existing.map((i) => [itemKey(i.name), i.name]));
    const authority = new Map<string, string | null>();
    const denied = async (id: Types.ObjectId | string) => { const k = String(id); if (!authority.has(k)) authority.set(k, await this.scope.stockChangeDenied(eid, actor, k)); return authority.get(k) ?? null; };
    const inFile = new Map<string, number>();
    const blank = (v: unknown) => v === undefined || v === null || String(v).trim() === '';
    const num = (v: unknown, label: string, errors: string[]) => {
      if (blank(v)) return undefined;
      const n = typeof v === 'number' ? v : Number(String(v).replace(/,/g, '').trim());
      if (!Number.isFinite(n)) { errors.push(`${label} "${v}" is not a number`); return undefined; }
      if (n < 0) { errors.push(`${label} cannot be negative`); return undefined; }
      return n;
    };
    const planRow = async (r: ImportExecRow, idx: number) => {
      const sheetRow = idx + 2;
      const errors: string[] = [];
      const name = tidy(String(r.name ?? '')), unit = tidy(String(r.unit ?? '')), group = tidy(String(r.group ?? ''));
      if (!name) errors.push('Name is missing');
      if (!unit) errors.push('Unit is missing');
      if (name) {
        const key = itemKey(name);
        if (inFile.has(key)) errors.push(`Same item as row ${inFile.get(key)} of the sheet`);
        else if (known.has(key)) errors.push(`"${known.get(key)}" is already in the catalog - change its stock with a store adjustment`);
        else inFile.set(key, sheetRow);
      }
      const entries = [
        ...(blank(r.qty) && blank(r.rate) && blank(r.store) ? [] : [{ tag: '', store: String(r.store ?? ''), qty: r.qty, rate: r.rate, single: true }]),
        ...(r.stores ?? []).map((x) => ({ tag: ` (${tidy(String(x.store ?? ''))})`, store: String(x.store ?? ''), qty: x.qty, rate: x.rate, single: false })),
      ];
      const openings: Array<{ storeId: string; store: string; qty: number; rate: number; value: number }> = [];
      const used = new Set<string>();
      for (const en of entries) {
        const qty = num(en.qty, `Qty${en.tag}`, errors);
        const rate = num(en.rate, `Rate${en.tag}`, errors);
        if (qty && rate === undefined) errors.push(`Rate${en.tag} is missing for the opening quantity`);
        const noQty = !qty && (blank(en.qty) || qty === 0);
        if (rate !== undefined && noQty) errors.push(`Rate${en.tag} is given but Qty${en.tag} is missing or zero - the rate is kept only with an opening quantity`);
        const text = tidy(en.store);
        if (!en.single && !text) { errors.push('A Qty / Rate column names no store'); continue; }
        const store = text ? storeOf(text) : dflt;
        if (text && !store) errors.push(`Store "${text}" does not exist or is closed (stores: ${storeNames})`);
        if (en.single && text && noQty) errors.push('Store is given but Qty is missing or zero - the store is used only for an opening quantity');
        if (qty && store && rate !== undefined) {
          const why = await denied(store._id);
          if (why) errors.push(`${why} - you cannot enter opening stock for ${store.name}`);
          if (used.has(String(store._id))) errors.push(`${store.name} has an opening quantity twice on this row`);
          else { used.add(String(store._id)); openings.push({ storeId: String(store._id), store: store.name, qty, rate, value: r2(qty * rate) }); }
        }
      }
      const totalQty = r4(openings.reduce((a, o) => a + o.qty, 0));
      const value = r2(openings.reduce((a, o) => a + o.value, 0));
      return { row: sheetRow, name, unit, group, openings, totalQty, value, store: openings.length ? openings.map((o) => o.store).join(', ') : null, errors };
    };
    // one row at a time: duplicates are reported against the first row that used the name
    const out: Array<Awaited<ReturnType<typeof planRow>>> = [];
    for (const [i, r] of rows.entries()) out.push(await planRow(r, i));
    const bad = out.filter((r) => r.errors.length);
    const sheetErrors = ignoredColumns.map((c) => `${c} has data but is not a column the import understands (it would be ignored). Give it a proper header (Name, Unit, Group, Qty, Rate, Store, or "Qty (Store name)" / "Rate (Store name)") or remove it`);
    return {
      ok: !bad.length && !sheetErrors.length && out.length > 0,
      sheetErrors,
      summary: { rows: out.length, valid: out.length - bad.length, invalid: bad.length, withStock: out.filter((r) => r.totalQty > 0).length, stockValue: r2(out.reduce((a, r) => a + r.value, 0)) },
      rows: out,
    };
  }

  /** Bulk create from a spreadsheet - all rows or none. `preview` only checks. */
  async importItems(eid: string, actor: AuthUser, rows: ImportExecRow[], storeId?: string, preview = false, ignoredColumns: string[] = []) {
    const plan = await this.planImport(eid, actor, rows, storeId, ignoredColumns);
    if (preview) return plan;
    if (!plan.ok) throw new BadRequestException({ message: !plan.rows.length ? 'The sheet has no rows' : plan.sheetErrors.length && !plan.summary.invalid ? `Nothing was imported: ${plan.sheetErrors[0]}.` : `Nothing was imported: ${plan.summary.invalid} row${plan.summary.invalid === 1 ? ' has' : 's have'} problems. Fix the sheet and try again.`, preview: plan });
    await this.tx.run(async (session) => {
      for (const r of plan.rows) {
        const [it] = await this.items.create([{ enterpriseId: oid(eid), name: r.name, unit: r.unit, group: r.group || undefined }], { session });
        for (const o of r.openings) await this.addStoreStock(eid, it._id, o.qty, session, { type: 'opening', actor, note: 'Opening stock (import)' }, o.rate, o.storeId);
      }
    });
    this.audit.record(actor, 'execution.items_imported', 'exec_item', undefined, { created: plan.rows.length });
    return { ok: true, created: plan.rows.length, openings: plan.summary.withStock, stockValue: plan.summary.stockValue };
  }

  /**
   * Checks a stock adjustment sheet (item, store, increase / decrease, qty, price, reason) without writing anything.
   * Only a store's manager may change its stock, so a row for another store is an error.
   */
  async planAdjustImport(eid: string, actor: AuthUser, rows: AdjustRowIn[], ignoredColumns: string[] = []) {
    if (rows.length > 2000) throw new BadRequestException('Upload at most 2,000 rows at a time');
    const [items, stores, held] = await Promise.all([
      this.items.find({ enterpriseId: oid(eid) }).select('name unit active').lean(),
      this.stores.find({ enterpriseId: oid(eid), active: true }).select('name code managerId').lean(),
      this.storeStock.find({ enterpriseId: oid(eid) }).select('storeId itemId qty').lean(),
    ]);
    const byName = new Map(items.map((i) => [itemKey(i.name), i]));
    const have = new Map(held.map((h) => [`${h.itemId}|${h.storeId}`, h.qty]));
    const mine = stores.filter((s) => s.managerId && eq(s.managerId, actor.sub));
    const storeNames = stores.map((s) => `"${s.name}"`).join(', ') || 'none';
    const storeOf = (t: string) => stores.find((s) => itemKey(s.name) === itemKey(t) || (s.code && itemKey(s.code) === itemKey(t)));
    const blank = (v: unknown) => v === undefined || v === null || String(v).trim() === '';
    const num = (v: unknown, label: string, errors: string[]) => {
      if (blank(v)) return undefined;
      const n = typeof v === 'number' ? v : Number(String(v).replace(/,/g, '').trim());
      if (!Number.isFinite(n)) { errors.push(`${label} "${v}" is not a number`); return undefined; }
      if (n < 0) { errors.push(`${label} cannot be negative`); return undefined; }
      return n;
    };
    const authority = new Map<string, string | null>();
    const seen = new Map<string, number>();
    const out: any[] = [];
    for (const [idx, r] of rows.entries()) {
      const errors: string[] = [];
      const itemText = tidy(String(r.item ?? ''));
      const item = itemText ? byName.get(itemKey(itemText)) : undefined;
      if (!itemText) errors.push('Item is missing');
      else if (!item) errors.push(`"${itemText}" is not in the catalog`);
      else if (item.active === false) errors.push(`${item.name} is switched off`);
      const storeText = tidy(String(r.store ?? ''));
      const store = storeText ? storeOf(storeText) : mine.length === 1 ? mine[0] : undefined;
      if (!storeText && mine.length !== 1) errors.push('Store is missing');
      else if (storeText && !store) errors.push(`Store "${storeText}" does not exist or is closed (stores: ${storeNames})`);
      const k = String(r.kind ?? '').trim().toLowerCase();
      const kind = /^(inc|add|in\b|\+)/.test(k) ? 'increase' : /^(dec|red|rem|out\b|-)/.test(k) ? 'decrease' : null;
      if (!k) errors.push('Increase / decrease is missing');
      else if (!kind) errors.push(`"${r.kind}" is not increase or decrease`);
      const qty = num(r.qty, 'Qty', errors);
      if (blank(r.qty)) errors.push('Qty is missing'); else if (qty !== undefined && !(qty > 0)) errors.push('Qty must be above zero');
      const price = num(r.price, 'Price', errors);
      if (kind === 'increase' && blank(r.price)) errors.push('Price is missing - an increase comes in at the price you give');
      if (kind === 'decrease' && !blank(r.price)) errors.push('Price is given for a decrease - leave it empty (stock goes out at the store\'s average cost)');
      if (store) {
        const sid = String(store._id);
        if (!authority.has(sid)) authority.set(sid, await this.scope.stockChangeDenied(eid, actor, sid));
        const why = authority.get(sid);
        if (why) errors.push(`${why} - you cannot adjust it`);
      }
      if (item && store) {
        const key = `${item._id}|${store._id}`;
        if (seen.has(key)) errors.push(`Same item and store as row ${seen.get(key)} of the sheet - use one row per item and store`);
        else seen.set(key, idx + 2);
        if (kind === 'decrease' && qty && qty > 0) {
          const avail = r4(have.get(key) ?? 0);
          if (qty > avail + 1e-9) errors.push(`Only ${avail} ${item.unit} of ${item.name} in ${store.name}`);
        }
      }
      out.push({
        row: idx + 2, item: item?.name ?? itemText, itemId: item ? String(item._id) : null, unit: item?.unit ?? '', store: store?.name ?? storeText, storeId: store ? String(store._id) : null,
        kind, qty: qty ?? 0, price: kind === 'increase' ? price ?? null : null, value: kind === 'increase' ? r2((qty ?? 0) * (price ?? 0)) : 0,
        reason: String(r.reason ?? '').trim() || 'Stock adjustment upload', errors,
      });
    }
    const bad = out.filter((x) => x.errors.length);
    const sheetErrors = ignoredColumns.map((c) => `${c} has data but is not a column the upload understands (it would be ignored). Give it a proper header (Item, Store, Increase/Decrease, Qty, Price, Reason) or remove it`);
    return {
      ok: !bad.length && !sheetErrors.length && out.length > 0,
      sheetErrors,
      summary: { rows: out.length, valid: out.length - bad.length, invalid: bad.length, increases: out.filter((x) => x.kind === 'increase').length, decreases: out.filter((x) => x.kind === 'decrease').length, increaseValue: r2(out.reduce((a, x) => a + x.value, 0)) },
      rows: out,
    };
  }

  /** Applies a stock adjustment sheet - all rows or none. */
  async adjustImport(eid: string, actor: AuthUser, rows: AdjustRowIn[], preview = false, ignoredColumns: string[] = []) {
    const plan = await this.planAdjustImport(eid, actor, rows, ignoredColumns);
    if (preview) return plan;
    if (!plan.ok) throw new BadRequestException({ message: !plan.rows.length ? 'The sheet has no rows' : plan.sheetErrors.length && !plan.summary.invalid ? `Nothing was adjusted: ${plan.sheetErrors[0]}.` : `Nothing was adjusted: ${plan.summary.invalid} row${plan.summary.invalid === 1 ? ' has' : 's have'} problems. Fix the sheet and try again.`, preview: plan });
    await this.tx.run(async (session) => {
      for (const r of plan.rows) {
        await this.addStoreStock(eid, oid(r.itemId!), r.kind === 'increase' ? r.qty : -r.qty, session, { type: 'adjustment', actor, refType: 'exec_item', refId: r.itemId!, note: r.reason }, r.kind === 'increase' ? r.price ?? undefined : undefined, r.storeId!);
      }
    });
    this.audit.record(actor, 'execution.stock_adjust_uploaded', 'exec_item', undefined, { rows: plan.rows.length });
    return { ok: true, adjusted: plan.rows.length, increaseValue: plan.summary.increaseValue };
  }

  /** Counting a store: add or remove stock with a reason (damage, found, correction). Added stock comes in at `rate` (default: the current average). Only that store's manager. */
  async adjustStore(eid: string, actor: AuthUser, id: string, delta: number, reason: string, rate?: number, storeId?: string) {
    if (!delta) throw new BadRequestException('Enter a non-zero quantity');
    const store = await this.scope.storeFor(eid, storeId);
    const denied = await this.scope.stockChangeDenied(eid, actor, store._id);
    if (denied) throw new ForbiddenException(`${denied} (count or adjust its stock)`);
    const it = await this.addStoreStock(eid, oid(id), delta, undefined, { type: 'adjustment', actor, refType: 'exec_item', refId: id, note: reason }, delta > 0 ? rate : undefined, store._id);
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

  /**
   * Every project with its (optional) site assignment and a stock summary. People whose job is tied to particular sites
   * (supervisor, project manager, procurement manager) see their own sites; jobs that span sites see them all.
   */
  async listSites(eid: string, actor: AuthUser, mineOnly: boolean) {
    const sites = await this.sites.find({ enterpriseId: oid(eid) }).lean();
    const byProject = new Map(sites.map((s) => [String(s.projectId), s]));
    const projects = await this.projects.find({ enterpriseId: oid(eid), status: { $ne: 'cancelled' } }).select('name code').sort({ name: 1 }).lean();
    const stock = await this.siteStock.aggregate([{ $match: { enterpriseId: oid(eid), qty: { $gt: 0 } } }, { $group: { _id: '$projectId', items: { $sum: 1 } } }]);
    const items = new Map(stock.map((s) => [String(s._id), s.items]));
    const people = await this.users.refs(sites.flatMap((s) => [...(s.supervisorIds ?? []), s.managerId, s.procurementManagerId]));
    const person = (id?: Types.ObjectId | null) => (id ? people.get(String(id)) ?? null : null);
    let rows = projects.map((p: any) => {
      const s = byProject.get(String(p._id));
      return {
        projectId: String(p._id), name: p.name, code: p.code,
        supervisors: (s?.supervisorIds ?? []).map((id) => person(id)).filter(Boolean), supervisorIds: (s?.supervisorIds ?? []).map(String),
        // the first supervisor, for screens that show one
        supervisor: person(s?.supervisorIds?.[0]), supervisorId: s?.supervisorIds?.[0] ? String(s.supervisorIds[0]) : null,
        manager: person(s?.managerId), procurementManager: person(s?.procurementManagerId), managerId: s?.managerId ? String(s.managerId) : null, procurementManagerId: s?.procurementManagerId ? String(s.procurementManagerId) : null,
        stockedItems: items.get(String(p._id)) ?? 0,
      };
    });
    if (mineOnly || !this.scope.seesAllSites(actor)) {
      const mine = new Set((await this.scope.scope(eid, actor)).projects.map(String));
      rows = rows.filter((r) => mine.has(r.projectId));
    }
    return rows;
  }

  /**
   * Sets who supervises, manages (level 1) and procures for (level 2) a site. Fields left out are unchanged; null clears one.
   * supervisorIds replaces the list of supervisors (the older supervisorId sets a list of one, or clears it with null).
   */
  async assignSite(eid: string, actor: AuthUser, projectId: string, a: { supervisorIds?: string[]; supervisorId?: string | null; managerId?: string | null; procurementManagerId?: string | null }) {
    if (!(await this.projects.exists({ _id: oid(projectId), enterpriseId: oid(eid) }))) throw new NotFoundException('Project not found');
    const cur = await this.sites.findOne({ enterpriseId: oid(eid), projectId: oid(projectId) }).lean();
    const patch: any = {};
    const sups = a.supervisorIds ?? (a.supervisorId === undefined ? undefined : a.supervisorId ? [a.supervisorId] : []);
    if (sups) {
      const unique = [...new Set(sups.map(String))];
      // people already on the site stay even if they have since lost the role; anyone new must be eligible
      for (const v of unique) if (!supervises(cur, v)) await this.scope.assertEligible(eid, v, 'supervisor');
      patch.supervisorIds = unique.map((v) => oid(v));
    }
    for (const [key, role] of [['managerId', 'project_manager'], ['procurementManagerId', 'procurement_manager']] as const) {
      const v = (a as any)[key];
      if (v === undefined) continue;
      if (v && !eq((cur as any)?.[key] ?? '', v)) await this.scope.assertEligible(eid, v, role);
      patch[key] = v ? oid(v) : null;
    }
    const s = await this.sites.findOneAndUpdate({ enterpriseId: oid(eid), projectId: oid(projectId) }, { $set: patch }, { upsert: true, new: true });
    this.audit.record(actor, 'execution.site_assigned', 'exec_site', s._id, { projectId, ...a });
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

  // ---------------------------------------------------------------- stores

  /** Stores with their manager and what they hold. Everyone in execution sees what each store holds (it decides where a request is served from). */
  async listStores(eid: string, actor: AuthUser, seeCosts: boolean) {
    await this.scope.defaultStore(eid);
    const [stores, bal] = await Promise.all([
      this.stores.find({ enterpriseId: oid(eid) }).sort({ active: -1, name: 1 }).lean(),
      this.storeStock.aggregate([{ $match: { enterpriseId: oid(eid), qty: { $gt: 1e-9 } } }, { $group: { _id: '$storeId', items: { $sum: 1 }, value: { $sum: '$value' } } }]),
    ]);
    const by = new Map(bal.map((b) => [String(b._id), b]));
    const people = await this.users.refs(stores.map((s) => s.managerId));
    const mine = (await this.scope.scope(eid, actor)).stores.map(String);
    return stores.map((s: any) => ({
      id: String(s._id), name: s.name, code: s.code ?? null, address: s.address ?? null, active: s.active !== false, isDefault: !!s.isDefault,
      managerId: s.managerId ? String(s.managerId) : null, manager: s.managerId ? people.get(String(s.managerId)) ?? null : null,
      items: by.get(String(s._id))?.items ?? 0, ...(seeCosts ? { value: r2(by.get(String(s._id))?.value ?? 0) } : {}),
      mine: mine.includes(String(s._id)) || actor.permissions.has('execution.store'),
      // may this person change the store's quantities (opening stock, adjustments)? its manager; a store nobody manages: the blanket permissions
      canChangeStock: !!actor.admin || (!!s.managerId && eq(s.managerId, actor.sub) && ['execution.store_manager', 'execution.store'].some((x) => actor.permissions.has(x))),
    }));
  }

  /** Adds or changes a store. Details need "Manage stores"; the store manager needs "Assign" - two separate permissions, like for sites. */
  async saveStore(eid: string, actor: AuthUser, id: string | null, dto: { name?: string; code?: string; address?: string; active?: boolean; managerId?: string | null }) {
    const manage = actor.permissions.has('execution.stores_manage');
    const assign = actor.permissions.has('execution.assign');
    const changesDetails = ['name', 'code', 'address', 'active'].some((k) => (dto as any)[k] !== undefined);
    if ((changesDetails || !id) && !manage) throw new ForbiddenException('You need "Manage stores" to add or edit stores');
    if (dto.managerId !== undefined && !assign) throw new ForbiddenException('You need "Assign" to change a store manager');
    const st = id ? await this.stores.findOne({ _id: oid(id), enterpriseId: oid(eid) }) : new this.stores({ enterpriseId: oid(eid), name: dto.name });
    if (!st) throw new NotFoundException('Store not found');
    if (!id) {
      if (!dto.name?.trim()) throw new BadRequestException('Give the store a name');
      st.isDefault = !(await this.stores.exists({ enterpriseId: oid(eid) }));
    }
    if (dto.name !== undefined) st.name = tidy(dto.name);
    if (dto.code !== undefined) st.code = dto.code.trim() || undefined;
    if (dto.address !== undefined) st.address = dto.address.trim() || undefined;
    if (dto.active === false && st.active !== false) {
      if (await this.storeStock.exists({ storeId: st._id, qty: { $gt: 1e-9 } })) throw new BadRequestException(`${st.name} still holds stock - issue, return or adjust it out before closing the store`);
      if (st.isDefault) {
        const next = await this.stores.findOne({ enterpriseId: oid(eid), _id: { $ne: st._id }, active: true }).sort({ createdAt: 1 });
        if (next) { await this.stores.updateOne({ _id: next._id }, { $set: { isDefault: true } }); st.isDefault = false; }
      }
    }
    if (dto.active !== undefined) st.active = dto.active;
    if (dto.managerId !== undefined) {
      if (dto.managerId) await this.scope.assertEligible(eid, dto.managerId, 'store_manager');
      st.managerId = dto.managerId ? oid(dto.managerId) : null;
    }
    if ((await this.stores.find({ enterpriseId: oid(eid), _id: { $ne: st._id } }).select('name').lean()).some((x) => itemKey(x.name) === itemKey(st.name))) throw new ConflictException(`There is already a store called "${st.name}"`);
    try {
      await st.save();
    } catch (e: any) {
      if (e?.code === 11000) throw new ConflictException(`There is already a store called "${st.name}"`);
      throw e;
    }
    this.audit.record(actor, id ? 'execution.store_updated' : 'execution.store_created', 'exec_store', st._id, { name: st.name, ...dto });
    return st;
  }

  /** One store's stock, item by item. */
  async stockInStore(eid: string, storeId: string, seeCosts: boolean) {
    await this.scope.storeOrFail(eid, storeId, false);
    const rows = await this.storeStock.find({ enterpriseId: oid(eid), storeId: oid(storeId), qty: { $gt: 1e-9 } }).lean();
    const items = new Map((await this.items.find({ _id: { $in: rows.map((r) => r.itemId) } }).select('name unit group reorderLevel').lean()).map((i) => [String(i._id), i]));
    return rows
      .map((r: any) => { const i = items.get(String(r.itemId)); return { itemId: String(r.itemId), name: i?.name, unit: i?.unit, group: i?.group ?? null, qty: r4(r.qty), ...(seeCosts ? { value: r2(r.value ?? 0), avgCost: r.qty > 1e-9 ? r4((r.value ?? 0) / r.qty) : 0 } : {}) }; })
      .sort((a, b) => String(a.name).localeCompare(String(b.name)));
  }

  // ---------------------------------------------------------------- transactions

  /**
   * The stock trail of the stores (scope=store, optionally one store) or of sites (scope=site, optionally one project).
   * Store and site managers see the trail of the stores they run and the sites they have a part in; the blanket jobs see all.
   */
  async transactions(eid: string, actor: AuthUser, q: { scope?: 'store' | 'site'; projectId?: string; storeId?: string; itemId?: string; type?: string; from?: string; to?: string; q?: string; page?: number; limit?: number }) {
    const filter: any = { enterpriseId: oid(eid) };
    const seesAll = ['execution.view_all', 'execution.allocate', 'execution.store', 'execution.catalog', 'execution.approve_procurement'].some((p) => actor.permissions.has(p));
    if (q.scope) filter.scope = q.scope;
    if (q.projectId) filter.projectId = oid(q.projectId);
    if (q.storeId) filter.storeId = oid(q.storeId);
    if (!seesAll) {
      const sc = await this.scope.scope(eid, actor);
      const inSites = (id?: string) => (id ? (sc.projects.some((p) => String(p) === id) ? [oid(id)] : []) : sc.projects);
      const inStores = (id?: string) => (id ? (sc.stores.some((p) => String(p) === id) ? [oid(id)] : []) : sc.stores);
      const sites = { scope: 'site', projectId: { $in: inSites(q.projectId) } };
      const stores = { scope: 'store', storeId: { $in: inStores(q.storeId) } };
      delete filter.scope; delete filter.projectId; delete filter.storeId;
      const wants = q.scope === 'site' ? [sites] : q.scope === 'store' ? [stores] : [sites, stores];
      filter.$or = wants;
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
    const storeNames = new Map((await this.stores.find({ enterpriseId: oid(eid) }).select('name').lean()).map((x) => [String(x._id), x.name]));
    return {
      items: rows.map((r: any) => ({ ...r, id: String(r._id), _id: undefined, itemName: items.get(String(r.itemId))?.name, unit: items.get(String(r.itemId))?.unit, siteName: r.projectId ? projects.get(String(r.projectId)) : null, storeName: r.storeId ? storeNames.get(String(r.storeId)) ?? 'Store' : r.scope === 'store' ? 'Central store' : null })),
      total, page, limit,
    };
  }
}

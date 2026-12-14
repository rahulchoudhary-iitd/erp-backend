import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../common/decorators';
import { oid, oidOrNull } from '../common/db/objectid';
import { CounterService } from '../common/counter.service';
import { r2, r4 } from '../common/utils/num';
import { escapeRegex } from '../common/utils/pagination';
import { Bom, InventoryCategory, InventoryGroup, InventoryItem, LedgerEntry, StockBalance, StockLocation } from '../inventory/inventory.schemas';
import { Product, ProductionOrder, ProductVariant, SalesOrder } from './products.schemas';
import { seesCost } from './perms';

/** The inventory group that holds every product variant's stock item; categories under it follow the product categories. */
export const PRODUCT_GROUP = 'Finished products';
const DEFAULT_VARIANT = 'Standard';

type VariantIn = { name: string; sku?: string; attributes?: Array<{ label: string; value?: string }>; sellingPrice?: number | null; bomId?: string | null; minStock?: number | null; labourEstimate?: number | null; images?: any[]; active?: boolean };

const tidy = (s?: string) => (s ?? '').replace(/\s+/g, ' ').trim();
const pairs = (xs?: Array<{ label: string; value?: string }>) => (xs ?? []).map((x) => ({ label: tidy(x.label), value: tidy(x.value) })).filter((x) => x.label);

@Injectable()
export class ProductsService {
  constructor(
    @InjectModel(Product.name) private readonly products: Model<Product>,
    @InjectModel(ProductVariant.name) private readonly variants: Model<ProductVariant>,
    @InjectModel(ProductionOrder.name) private readonly orders: Model<ProductionOrder>,
    @InjectModel(SalesOrder.name) private readonly sales: Model<SalesOrder>,
    @InjectModel(InventoryItem.name) private readonly items: Model<InventoryItem>,
    @InjectModel(InventoryGroup.name) private readonly groups: Model<InventoryGroup>,
    @InjectModel(InventoryCategory.name) private readonly categories: Model<InventoryCategory>,
    @InjectModel(StockBalance.name) private readonly balances: Model<StockBalance>,
    @InjectModel(StockLocation.name) private readonly locations: Model<StockLocation>,
    @InjectModel(LedgerEntry.name) private readonly ledger: Model<LedgerEntry>,
    @InjectModel(Bom.name) private readonly boms: Model<Bom>,
    private readonly counters: CounterService,
    private readonly audit: AuditService,
  ) {}

  // ---------------------------------------------------------------- the stock items behind variants

  /** The inventory category a product's variants are filed under (created on first use). */
  private async categoryFor(eid: string, category?: string) {
    const E = oid(eid);
    const g = (await this.groups.findOne({ enterpriseId: E, name: PRODUCT_GROUP })) ?? (await this.groups.create({ enterpriseId: E, name: PRODUCT_GROUP, code: 'FG' }).catch(() => this.groups.findOne({ enterpriseId: E, name: PRODUCT_GROUP })));
    const name = tidy(category) || 'Products';
    const c = (await this.categories.findOne({ enterpriseId: E, groupId: g!._id, name })) ?? (await this.categories.create({ enterpriseId: E, groupId: g!._id, name }).catch(() => this.categories.findOne({ enterpriseId: E, groupId: g!._id, name })));
    return c!;
  }

  private itemName = (p: { name: string }, v: { name: string; isDefault?: boolean }) => (v.isDefault ? p.name : `${p.name} · ${v.name}`);

  private async assertSkuFree(eid: string, sku: string | undefined, exceptItemId?: Types.ObjectId) {
    if (!sku) return;
    const clash = await this.items.findOne({ enterpriseId: oid(eid), sku, ...(exceptItemId ? { _id: { $ne: exceptItemId } } : {}) }).select('name').lean();
    if (clash) throw new ConflictException(`SKU ${sku} is already used by ${clash.name}`);
  }

  private async assertBom(eid: string, bomId?: string | null) {
    if (bomId && !(await this.boms.exists({ _id: oid(bomId), enterpriseId: oid(eid) }))) throw new BadRequestException('Unknown bill of materials');
  }

  private async makeVariant(eid: string, p: any, v: VariantIn & { isDefault?: boolean }, session?: ClientSession) {
    const name = tidy(v.name);
    if (!name) throw new BadRequestException('Give the variant a name');
    const sku = tidy(v.sku) || undefined;
    await this.assertSkuFree(eid, sku);
    await this.assertBom(eid, v.bomId);
    if (await this.variants.exists({ enterpriseId: oid(eid), productId: p._id, name })) throw new ConflictException(`${p.name} already has a variant called ${name}`);
    const cat = await this.categoryFor(eid, p.category);
    const [item] = await this.items.create([{ enterpriseId: oid(eid), groupId: cat.groupId, categoryId: cat._id, name: this.itemName(p, { name, isDefault: v.isDefault }), sku, unit: p.unit, reorderLevel: v.minStock ?? p.minStock ?? null, isProduct: true, active: v.active !== false }], { session });
    const [variant] = await this.variants.create([{
      enterpriseId: oid(eid), productId: p._id, name, sku, attributes: pairs(v.attributes), sellingPrice: v.sellingPrice ?? null, bomId: oidOrNull(v.bomId), minStock: v.minStock ?? null,
      labourEstimate: v.labourEstimate ?? null, images: v.images ?? [], itemId: item._id, isDefault: !!v.isDefault, active: v.active !== false,
    }], { session });
    return variant;
  }

  // ---------------------------------------------------------------- products

  async create(eid: string, actor: AuthUser, dto: any) {
    const name = tidy(dto.name);
    if (!name) throw new BadRequestException('Give the product a name');
    if (await this.products.exists({ enterpriseId: oid(eid), name })) throw new ConflictException(`A product called ${name} already exists`);
    const code = tidy(dto.code) || `P-${String(await this.counters.next(oid(eid), 'PRODUCT')).padStart(4, '0')}`;
    if (await this.products.exists({ enterpriseId: oid(eid), code })) throw new ConflictException(`Product code ${code} is already used`);
    await this.assertBom(eid, dto.bomId);
    const p = await this.products.create({
      enterpriseId: oid(eid), code, name, category: tidy(dto.category) || undefined, description: dto.description, specs: pairs(dto.specs), images: dto.images ?? [], unit: tidy(dto.unit) || 'pcs',
      hsn: tidy(dto.hsn) || undefined, taxPercent: dto.taxPercent ?? null, sellingPrice: dto.sellingPrice ?? 0, minStock: dto.minStock ?? null, bomId: oidOrNull(dto.bomId), labourEstimate: dto.labourEstimate ?? 0,
      active: dto.active !== false, createdBy: oid(actor.sub),
    });
    try {
      const list: VariantIn[] = dto.variants?.length ? dto.variants : [{ name: DEFAULT_VARIANT, sku: dto.sku, isDefault: true } as any];
      const names = list.map((v) => tidy(v.name).toLowerCase());
      if (new Set(names).size !== names.length) throw new BadRequestException('Two variants have the same name');
      for (const v of list) await this.makeVariant(eid, p, v);
    } catch (e) {
      // all or nothing: a product never exists without its variants
      const vs = await this.variants.find({ productId: p._id }).lean();
      await this.items.deleteMany({ _id: { $in: vs.map((v) => v.itemId) } });
      await this.variants.deleteMany({ productId: p._id });
      await p.deleteOne();
      throw e;
    }
    this.audit.record(actor, 'product.created', 'product', p._id, { name, code });
    return this.detail(eid, actor, String(p._id));
  }

  async update(eid: string, actor: AuthUser, id: string, dto: any) {
    const p = await this.products.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!p) throw new NotFoundException('Product not found');
    const was = { name: p.name, category: p.category, unit: p.unit, minStock: p.minStock };
    if (dto.name !== undefined) {
      const name = tidy(dto.name);
      if (!name) throw new BadRequestException('Give the product a name');
      if (name !== p.name && (await this.products.exists({ enterpriseId: oid(eid), name, _id: { $ne: p._id } }))) throw new ConflictException(`A product called ${name} already exists`);
      p.name = name;
    }
    if (dto.code !== undefined) {
      const code = tidy(dto.code);
      if (!code) throw new BadRequestException('A product needs a code');
      if (code !== p.code && (await this.products.exists({ enterpriseId: oid(eid), code, _id: { $ne: p._id } }))) throw new ConflictException(`Product code ${code} is already used`);
      p.code = code;
    }
    if (dto.bomId !== undefined) await this.assertBom(eid, dto.bomId);
    if (dto.category !== undefined) p.category = tidy(dto.category) || undefined;
    if (dto.description !== undefined) p.description = dto.description;
    if (dto.specs !== undefined) p.specs = pairs(dto.specs) as any;
    if (dto.images !== undefined) p.images = dto.images;
    if (dto.unit !== undefined) p.unit = tidy(dto.unit) || 'pcs';
    if (dto.hsn !== undefined) p.hsn = tidy(dto.hsn) || undefined;
    if (dto.taxPercent !== undefined) p.taxPercent = dto.taxPercent;
    if (dto.sellingPrice !== undefined) p.sellingPrice = dto.sellingPrice ?? 0;
    if (dto.minStock !== undefined) p.minStock = dto.minStock;
    if (dto.bomId !== undefined) p.bomId = oidOrNull(dto.bomId);
    if (dto.labourEstimate !== undefined) p.labourEstimate = dto.labourEstimate ?? 0;
    if (dto.active !== undefined) p.active = dto.active;
    await p.save();
    // keep the stock items in step: name, category, unit, low-stock level, on / off
    if (p.name !== was.name || p.category !== was.category || p.unit !== was.unit || p.minStock !== was.minStock || dto.active !== undefined) {
      const cat = p.category !== was.category ? await this.categoryFor(eid, p.category) : null;
      for (const v of await this.variants.find({ productId: p._id }).lean()) {
        await this.items.updateOne({ _id: v.itemId }, { $set: { name: this.itemName(p, v), unit: p.unit, reorderLevel: v.minStock ?? p.minStock ?? null, ...(cat ? { categoryId: cat._id, groupId: cat.groupId } : {}), ...(dto.active !== undefined ? { active: p.active && v.active } : {}) } });
      }
    }
    this.audit.record(actor, 'product.updated', 'product', p._id, { name: p.name });
    return this.detail(eid, actor, id);
  }

  async addVariant(eid: string, actor: AuthUser, productId: string, dto: VariantIn) {
    const p = await this.products.findOne({ _id: oid(productId), enterpriseId: oid(eid) }).lean();
    if (!p) throw new NotFoundException('Product not found');
    const v = await this.makeVariant(eid, p, dto);
    // the stand-in "Standard" variant goes away once real variants exist, unless it has already been used
    const def = await this.variants.findOne({ productId: p._id, isDefault: true });
    if (def && !(await this.used(eid, def))) {
      await this.items.deleteOne({ _id: def.itemId });
      await def.deleteOne();
    }
    this.audit.record(actor, 'product.variant_added', 'product', p._id, { variant: v.name });
    return v;
  }

  /** Has this variant any history (stock, production or sales)? Then it can be switched off but not removed. */
  private async used(eid: string, v: { _id: Types.ObjectId; itemId: Types.ObjectId }) {
    const E = oid(eid);
    return !!((await this.ledger.exists({ enterpriseId: E, itemId: v.itemId })) || (await this.orders.exists({ enterpriseId: E, variantId: v._id })) || (await this.sales.exists({ enterpriseId: E, 'lines.variantId': v._id })));
  }

  async updateVariant(eid: string, actor: AuthUser, productId: string, variantId: string, dto: Partial<VariantIn>) {
    const p = await this.products.findOne({ _id: oid(productId), enterpriseId: oid(eid) }).lean();
    if (!p) throw new NotFoundException('Product not found');
    const v = await this.variants.findOne({ _id: oid(variantId), productId: p._id });
    if (!v) throw new NotFoundException('Variant not found');
    if (dto.name !== undefined) {
      const name = tidy(dto.name);
      if (!name) throw new BadRequestException('Give the variant a name');
      if (name !== v.name && (await this.variants.exists({ productId: p._id, name, _id: { $ne: v._id } }))) throw new ConflictException(`${p.name} already has a variant called ${name}`);
      v.name = name;
      v.isDefault = false; // named on purpose: it is a real variant now
    }
    if (dto.sku !== undefined) {
      const sku = tidy(dto.sku) || undefined;
      await this.assertSkuFree(eid, sku, v.itemId);
      v.sku = sku;
    }
    if (dto.bomId !== undefined) await this.assertBom(eid, dto.bomId);
    if (dto.attributes !== undefined) v.attributes = pairs(dto.attributes) as any;
    if (dto.sellingPrice !== undefined) v.sellingPrice = dto.sellingPrice;
    if (dto.bomId !== undefined) v.bomId = oidOrNull(dto.bomId);
    if (dto.minStock !== undefined) v.minStock = dto.minStock;
    if (dto.labourEstimate !== undefined) v.labourEstimate = dto.labourEstimate;
    if (dto.images !== undefined) v.images = dto.images;
    if (dto.active !== undefined) v.active = dto.active;
    await v.save();
    await this.items.updateOne({ _id: v.itemId }, { $set: { name: this.itemName(p, v), sku: v.sku ?? null, reorderLevel: v.minStock ?? p.minStock ?? null, active: p.active && v.active } });
    this.audit.record(actor, 'product.variant_updated', 'product', p._id, { variant: v.name });
    return v;
  }

  /** Product categories in use (for filters and the picker). */
  async categoriesInUse(eid: string) {
    return ((await this.products.distinct('category', { enterpriseId: oid(eid) })) as string[]).filter(Boolean).sort();
  }

  // ---------------------------------------------------------------- stock and cost

  /** Per item: quantity and value by store. */
  async stockOf(eid: string, itemIds: Types.ObjectId[]) {
    const bal = itemIds.length ? await this.balances.find({ enterpriseId: oid(eid), itemId: { $in: itemIds }, qty: { $ne: 0 } }).lean() : [];
    const out = new Map<string, { qty: number; value: number; stores: Array<{ storeId: string; qty: number; value: number; avgCost: number }> }>();
    for (const b of bal) {
      const k = String(b.itemId);
      const row = out.get(k) ?? { qty: 0, value: 0, stores: [] };
      row.qty = r4(row.qty + b.qty);
      row.value = r2(row.value + b.qty * b.avgCost);
      row.stores.push({ storeId: String(b.locationId), qty: b.qty, value: r2(b.qty * b.avgCost), avgCost: b.avgCost });
      out.set(k, row);
    }
    return out;
  }

  /** Average cost of each item across every store (the price material would go out at, roughly). */
  private async avgCosts(eid: string, itemIds: Types.ObjectId[]) {
    const rows = itemIds.length ? await this.balances.aggregate([{ $match: { enterpriseId: oid(eid), itemId: { $in: itemIds } } }, { $group: { _id: '$itemId', qty: { $sum: { $max: ['$qty', 0] } }, value: { $sum: { $multiply: [{ $max: ['$qty', 0] }, '$avgCost'] } }, last: { $max: '$avgCost' } } }]) : [];
    return new Map(rows.map((r) => [String(r._id), r.qty > 0 ? r.value / r.qty : r.last ?? 0]));
  }

  /**
   * The estimated cost of one piece of each variant: its bill of materials at today's average material cost, plus the
   * expected labour. Used for pieces going into stock before the order's real cost is known, and to compare against it.
   */
  async estimates(eid: string, vs: Array<{ _id: Types.ObjectId; bomId?: Types.ObjectId | null; labourEstimate?: number | null; productId: Types.ObjectId }>) {
    const ps = new Map((await this.products.find({ _id: { $in: vs.map((v) => v.productId) } }).select('bomId labourEstimate').lean()).map((p) => [String(p._id), p]));
    const bomIds = [...new Set(vs.map((v) => String(v.bomId ?? ps.get(String(v.productId))?.bomId ?? '')).filter(Boolean))];
    const boms = new Map((bomIds.length ? await this.boms.find({ _id: { $in: bomIds.map(oid) } }).lean() : []).map((b) => [String(b._id), b]));
    const costs = await this.avgCosts(eid, [...boms.values()].flatMap((b) => b.lines.map((l) => l.itemId)));
    const out = new Map<string, { material: number; labour: number; total: number; bomId: string | null; bomName: string | null }>();
    for (const v of vs) {
      const p = ps.get(String(v.productId));
      const bom = boms.get(String(v.bomId ?? p?.bomId ?? ''));
      const material = r2((bom?.lines ?? []).reduce((a, l) => a + l.qtyPerUnit * (costs.get(String(l.itemId)) ?? 0), 0));
      const labour = r2(v.labourEstimate ?? p?.labourEstimate ?? 0);
      out.set(String(v._id), { material, labour, total: r2(material + labour), bomId: bom ? String(bom._id) : null, bomName: bom?.name ?? null });
    }
    return out;
  }

  // ---------------------------------------------------------------- reading

  async list(eid: string, actor: AuthUser, q: { q?: string; category?: string; active?: string; lowOnly?: string }) {
    const filter: any = { enterpriseId: oid(eid) };
    if (q.active !== 'all') filter.active = q.active === 'false' ? false : true;
    if (q.category) filter.category = q.category;
    if (q.q?.trim()) {
      const rx = new RegExp(escapeRegex(q.q.trim()), 'i');
      const bySku = await this.variants.find({ enterpriseId: oid(eid), $or: [{ sku: rx }, { name: rx }] }).distinct('productId');
      filter.$or = [{ name: rx }, { code: rx }, { category: rx }, { _id: { $in: bySku } }];
    }
    const ps = await this.products.find(filter).sort({ name: 1 }).limit(500).lean();
    const vs = await this.variants.find({ productId: { $in: ps.map((p) => p._id) } }).lean();
    const stock = await this.stockOf(eid, vs.map((v) => v.itemId));
    const cost = seesCost(actor);
    let rows = ps.map((p) => {
      const mine = vs.filter((v) => String(v.productId) === String(p._id));
      const live = mine.filter((v) => v.active);
      const prices = live.map((v) => v.sellingPrice ?? p.sellingPrice);
      const qty = r4(mine.reduce((a, v) => a + (stock.get(String(v.itemId))?.qty ?? 0), 0));
      const low = live.filter((v) => { const lvl = v.minStock ?? p.minStock; return lvl !== null && lvl !== undefined && (stock.get(String(v.itemId))?.qty ?? 0) <= lvl; }).length;
      return {
        id: String(p._id), code: p.code, name: p.name, category: p.category ?? null, unit: p.unit, active: p.active, image: p.images[0] ?? mine.find((v) => v.images.length)?.images[0] ?? null,
        variants: live.length, hasVariants: !mine.every((v) => v.isDefault), priceFrom: prices.length ? Math.min(...prices) : p.sellingPrice, priceTo: prices.length ? Math.max(...prices) : p.sellingPrice,
        qty, lowVariants: low, ...(cost ? { value: r2(mine.reduce((a, v) => a + (stock.get(String(v.itemId))?.value ?? 0), 0)) } : {}),
      };
    });
    if (q.lowOnly === 'true') rows = rows.filter((r) => r.lowVariants > 0);
    return { items: rows, categories: await this.categoriesInUse(eid) };
  }

  async detail(eid: string, actor: AuthUser, id: string) {
    const p = await this.products.findOne({ _id: oid(id), enterpriseId: oid(eid) }).lean();
    if (!p) throw new NotFoundException('Product not found');
    const vs = await this.variants.find({ productId: p._id }).sort({ isDefault: -1, name: 1 }).lean();
    const [stock, est, stores] = await Promise.all([this.stockOf(eid, vs.map((v) => v.itemId)), this.estimates(eid, vs), this.locations.find({ enterpriseId: oid(eid) }).select('name').lean()]);
    const storeName = new Map(stores.map((s) => [String(s._id), s.name]));
    const cost = seesCost(actor);
    const bom = p.bomId ? await this.boms.findById(p.bomId).select('name').lean() : null;
    const open = await this.orders.find({ enterpriseId: oid(eid), productId: p._id }).sort({ createdAt: -1 }).limit(20).select('number label variantName qty producedQty status dueDate createdAt').lean();
    return {
      ...p, id: String(p._id), _id: undefined, bomName: bom?.name ?? null,
      variants: vs.map((v) => {
        const s = stock.get(String(v.itemId));
        const e = est.get(String(v._id))!;
        const lvl = v.minStock ?? p.minStock;
        return {
          ...v, id: String(v._id), _id: undefined, itemId: String(v.itemId), price: v.sellingPrice ?? p.sellingPrice, bomName: e.bomName, effectiveBomId: e.bomId,
          qty: s?.qty ?? 0, low: lvl !== null && lvl !== undefined && (s?.qty ?? 0) <= lvl,
          stores: (s?.stores ?? []).map((x) => ({ storeId: x.storeId, storeName: storeName.get(x.storeId) ?? null, qty: x.qty, ...(cost ? { value: x.value, avgCost: x.avgCost } : {}) })),
          ...(cost ? { value: s?.value ?? 0, avgCost: s && s.qty > 0 ? r4(s.value / s.qty) : null, estimate: e } : {}),
        };
      }),
      productionOrders: open.map((o) => ({ ...o, id: String(o._id), _id: undefined })),
      canSeeCost: cost,
    };
  }

  /** Variants for pickers (production, sales, stock): name, price, stock - searchable. */
  async variantOptions(eid: string, q: { q?: string; productId?: string; includeInactive?: string }) {
    const pFilter: any = { enterpriseId: oid(eid) };
    if (q.includeInactive !== 'true') pFilter.active = true;
    if (q.productId) pFilter._id = oid(q.productId);
    const ps = await this.products.find(pFilter).select('name code unit sellingPrice taxPercent hsn bomId images category minStock').lean();
    const vFilter: any = { productId: { $in: ps.map((p) => p._id) } };
    if (q.includeInactive !== 'true') vFilter.active = true;
    let vs = await this.variants.find(vFilter).lean();
    const pm = new Map(ps.map((p) => [String(p._id), p]));
    const term = q.q?.trim().toLowerCase();
    if (term) vs = vs.filter((v) => { const p = pm.get(String(v.productId))!; return [p.name, p.code, v.name, v.sku ?? ''].some((x) => x.toLowerCase().includes(term)); });
    const stock = await this.stockOf(eid, vs.map((v) => v.itemId));
    return vs.slice(0, 200).map((v) => {
      const p = pm.get(String(v.productId))!;
      return {
        id: String(v._id), productId: String(p._id), itemId: String(v.itemId), productName: p.name, productCode: p.code, name: v.name, label: v.isDefault ? p.name : `${p.name} · ${v.name}`, sku: v.sku ?? null, unit: p.unit,
        price: v.sellingPrice ?? p.sellingPrice, taxPercent: p.taxPercent ?? null, hsn: p.hsn ?? null, minStock: v.minStock ?? p.minStock ?? null, hasBom: !!(v.bomId ?? p.bomId), image: v.images[0] ?? p.images[0] ?? null,
        qty: stock.get(String(v.itemId))?.qty ?? 0, stores: (stock.get(String(v.itemId))?.stores ?? []).map((s) => ({ storeId: s.storeId, qty: s.qty })),
      };
    }).sort((a, b) => a.label.localeCompare(b.label));
  }

  /** One variant with its product, for the other services. */
  async variantOrFail(eid: string, variantId: string) {
    const v = await this.variants.findOne({ _id: oid(variantId), enterpriseId: oid(eid) }).lean();
    if (!v) throw new NotFoundException('Product variant not found');
    const p = await this.products.findById(v.productId).lean();
    if (!p) throw new NotFoundException('Product not found');
    return { v, p, label: v.isDefault ? p.name : `${p.name} (${v.name})` };
  }
}

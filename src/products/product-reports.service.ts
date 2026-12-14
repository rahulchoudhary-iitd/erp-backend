import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { AuthUser } from '../common/decorators';
import { oid } from '../common/db/objectid';
import { r2, r4 } from '../common/utils/num';
import { PlantsService } from '../inventory/plants.service';
import { UsersService } from '../org/users.service';
import { Table } from '../reports/reports.service';
import { mvNo, prdNo, Product, ProductionOrder, ProductStockMove, ProductVariant, SalesOrder, soNo } from './products.schemas';
import { ProductsService } from './products.service';
import { PERM, seesCost } from './perms';

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const range = (from?: string, to?: string) => {
  if ((from && !YMD.test(from)) || (to && !YMD.test(to))) throw new BadRequestException('Give dates as YYYY-MM-DD');
  return from || to ? { ...(from ? { $gte: new Date(`${from}T00:00:00.000Z`) } : {}), ...(to ? { $lte: new Date(`${to}T23:59:59.999Z`) } : {}) } : undefined;
};
const needCost = (u: AuthUser) => {
  if (!seesCost(u)) throw new ForbiddenException('This report shows costs - it needs "See product costs"');
};

/** Reports of the Factory products module. Each one is a table, downloadable as CSV or Excel. */
@Injectable()
export class ProductReportsService {
  constructor(
    @InjectModel(Product.name) private readonly products: Model<Product>,
    @InjectModel(ProductVariant.name) private readonly variants: Model<ProductVariant>,
    @InjectModel(ProductionOrder.name) private readonly orders: Model<ProductionOrder>,
    @InjectModel(ProductStockMove.name) private readonly moves: Model<ProductStockMove>,
    @InjectModel(SalesOrder.name) private readonly sales: Model<SalesOrder>,
    private readonly productsSvc: ProductsService,
    private readonly plants: PlantsService,
    private readonly users: UsersService,
  ) {}

  /** Finished stock by variant and store. */
  async stock(eid: string, actor: AuthUser, q: { storeId?: string; category?: string }): Promise<Table & { totals?: { value: number; qty: number } }> {
    const cost = seesCost(actor);
    const ps = await this.products.find({ enterpriseId: oid(eid), ...(q.category ? { category: q.category } : {}) }).lean();
    const vs = await this.variants.find({ productId: { $in: ps.map((p) => p._id) } }).lean();
    const pm = new Map(ps.map((p) => [String(p._id), p]));
    const stock = await this.productsSvc.stockOf(eid, vs.map((v) => v.itemId));
    const { storeName } = await this.plants.names(eid);
    const rows: Array<Array<string | number | null>> = [];
    let value = 0, qty = 0;
    for (const v of vs) {
      const p = pm.get(String(v.productId))!;
      for (const s of stock.get(String(v.itemId))?.stores ?? []) {
        if (q.storeId && s.storeId !== q.storeId) continue;
        value += s.value;
        qty += s.qty;
        rows.push([p.category ?? '', p.code, p.name, v.isDefault ? '' : v.name, v.sku ?? '', storeName.get(s.storeId) ?? '', s.qty, p.unit, ...(cost ? [r2(s.avgCost), s.value] : [])]);
      }
    }
    rows.sort((a, b) => String(a[2]).localeCompare(String(b[2])) || String(a[3]).localeCompare(String(b[3])));
    return { title: 'Product stock', columns: ['Category', 'Code', 'Product', 'Variant', 'SKU', 'Store', 'Qty', 'Unit', ...(cost ? ['Avg cost', 'Value'] : [])], rows, totals: { qty: r4(qty), ...(cost ? { value: r2(value) } : {}) } as any };
  }

  /** Production orders: planned against made, and (with costs) the real cost per piece against the estimate. */
  async production(eid: string, actor: AuthUser, q: { from?: string; to?: string; status?: string }): Promise<Table> {
    const cost = seesCost(actor);
    const filter: any = { enterpriseId: oid(eid) };
    const r = range(q.from, q.to);
    if (r) filter.createdAt = r;
    if (q.status === 'open') filter.status = { $in: ['planned', 'in_progress'] };
    else if (q.status) filter.status = q.status;
    const os = await this.orders.find(filter).sort({ number: 1 }).lean();
    const people = await this.users.refs(os.map((o) => o.inchargeId));
    const est = cost ? await this.productsSvc.estimates(eid, await this.variants.find({ _id: { $in: os.map((o) => o.variantId) } }).lean()) : new Map();
    const rows = os.map((o) => {
      const e = est.get(String(o.variantId));
      const perPiece = o.producedQty > 0 ? r2(o.totalCost / o.producedQty) : null;
      return [prdNo(o.number), o.productName, o.variantName || '', o.qty, o.producedQty, o.unit, o.status.replace('_', ' '), o.inchargeId ? people.get(String(o.inchargeId))?.name ?? '' : '', o.dueDate ?? '', o.completedAt ? new Date(o.completedAt).toISOString().slice(0, 10) : '',
        ...(cost ? [r2(o.materialCost), r2(o.laborCost), r2(o.totalCost), perPiece, e?.total ?? null, perPiece !== null && e ? r2(perPiece - e.total) : null, o.costDifference || null] : [])] as Array<string | number | null>;
    });
    return { title: 'Production', columns: ['Order', 'Product', 'Variant', 'Planned', 'Made', 'Unit', 'Status', 'Floor in-charge', 'Due', 'Completed', ...(cost ? ['Material', 'Labour', 'Total cost', 'Cost per piece', 'Estimate per piece', 'Difference per piece', 'Not absorbed by stock'] : [])], rows };
  }

  /** Work in progress: cost spent on open orders beyond what their finished pieces already carry into stock. */
  async wip(eid: string, actor: AuthUser): Promise<Table & { totals: { wip: number } }> {
    needCost(actor);
    const os = await this.orders.find({ enterpriseId: oid(eid), status: { $in: ['planned', 'in_progress'] } }).sort({ number: 1 }).lean();
    const people = await this.users.refs(os.map((o) => o.inchargeId));
    const rows = os.map((o) => [prdNo(o.number), o.label, o.qty, o.producedQty, o.inchargeId ? people.get(String(o.inchargeId))?.name ?? '' : '', r2(o.materialCost), r2(o.laborCost), r2(o.totalCost), r2(o.provisionalValue), r2(o.totalCost - o.provisionalValue)] as Array<string | number | null>);
    return { title: 'Work in progress', columns: ['Order', 'Making', 'Planned', 'In stock', 'Floor in-charge', 'Material', 'Labour', 'Cost so far', 'Already in stock at', 'Work in progress'], rows, totals: { wip: r2(rows.reduce((a, r) => a + (r[9] as number), 0)) } };
  }

  /** Approved dispatches line by line: what was sold to whom, for how much (and, with costs, at what profit). */
  async salesRegister(eid: string, actor: AuthUser, q: { from?: string; to?: string; customerId?: string }): Promise<Table & { totals: Record<string, number> }> {
    const cost = seesCost(actor);
    const filter: any = { enterpriseId: oid(eid), kind: 'dispatch', status: 'approved' };
    const r = range(q.from, q.to);
    if (r) filter.decidedAt = r;
    const ms = await this.moves.find(filter).sort({ decidedAt: 1 }).lean();
    const sos = new Map((await this.sales.find({ _id: { $in: ms.map((m) => m.salesOrderId) } }).lean()).map((s) => [String(s._id), s]));
    const { storeName } = await this.plants.names(eid);
    const rows: Array<Array<string | number | null>> = [];
    let value = 0, cogs = 0;
    for (const m of ms) {
      const so = sos.get(String(m.salesOrderId));
      if (!so || (q.customerId && String(so.customerId) !== q.customerId)) continue;
      for (const l of m.lines) {
        const sl = so.lines.find((x) => String(x._id) === String(l.salesLineId));
        const price = sl?.unitPrice ?? 0;
        const v = r2(l.qty * price), c = r2(l.qty * (l.unitCost ?? 0));
        value += v;
        cogs += c;
        rows.push([m.decidedAt ? new Date(m.decidedAt).toISOString().slice(0, 10) : '', mvNo(m.number), m.challanNo ?? '', soNo(so.number), so.customerName, l.name, storeName.get(String(m.storeId)) ?? '', l.qty, price, v, ...(cost ? [c, r2(v - c)] : [])]);
      }
    }
    return { title: 'Sales register', columns: ['Date', 'Dispatch', 'Challan', 'Order', 'Customer', 'Product', 'Store', 'Qty', 'Price', 'Value', ...(cost ? ['Cost', 'Profit'] : [])], rows, totals: { value: r2(value), ...(cost ? { cost: r2(cogs), profit: r2(value - cogs) } : {}) } };
  }

  /** Profit per product (and variant) over a period, from approved dispatches. */
  async margin(eid: string, actor: AuthUser, q: { from?: string; to?: string }): Promise<Table & { totals: Record<string, number> }> {
    needCost(actor);
    const reg = await this.salesRegister(eid, actor, q);
    const by = new Map<string, { qty: number; value: number; cost: number }>();
    for (const r of reg.rows) {
      const k = String(r[5]);
      const x = by.get(k) ?? { qty: 0, value: 0, cost: 0 };
      x.qty += r[7] as number;
      x.value += r[9] as number;
      x.cost += r[10] as number;
      by.set(k, x);
    }
    const rows = [...by].map(([name, x]) => [name, r4(x.qty), r2(x.value), r2(x.cost), r2(x.value - x.cost), x.value ? r2(((x.value - x.cost) / x.value) * 100) : null] as Array<string | number | null>).sort((a, b) => (b[4] as number) - (a[4] as number));
    return { title: 'Product margin', columns: ['Product', 'Qty sold', 'Sales value', 'Cost of goods sold', 'Profit', 'Margin %'], rows, totals: reg.totals };
  }

  /** Confirmed orders with products still to go out, against what is in stock. */
  async pendingDispatch(eid: string, actor: AuthUser): Promise<Table> {
    void actor;
    const sos = await this.sales.find({ enterpriseId: oid(eid), status: { $in: ['confirmed', 'partly_dispatched'] } }).sort({ expectedDate: 1, number: 1 }).lean();
    const stock = await this.productsSvc.stockOf(eid, sos.flatMap((s) => s.lines.map((l) => l.itemId)));
    const waiting = await this.moves.aggregate([{ $match: { enterpriseId: oid(eid), kind: 'dispatch', status: 'pending', salesOrderId: { $in: sos.map((s) => s._id) } } }, { $unwind: '$lines' }, { $group: { _id: '$lines.salesLineId', q: { $sum: '$lines.qty' } } }]);
    const wait = new Map(waiting.map((w) => [String(w._id), w.q as number]));
    const rows: Array<Array<string | number | null>> = [];
    for (const so of sos) for (const l of so.lines) {
      const left = r4(l.qty - l.dispatchedQty);
      if (left <= 1e-9) continue;
      rows.push([soNo(so.number), so.customerName, so.orderDate, so.expectedDate ?? '', l.description, l.qty, l.dispatchedQty, wait.get(String(l._id)) ?? 0, left, stock.get(String(l.itemId))?.qty ?? 0, (stock.get(String(l.itemId))?.qty ?? 0) >= left ? 'Yes' : 'Short']);
    }
    return { title: 'Pending dispatch', columns: ['Order', 'Customer', 'Ordered on', 'Expected', 'Product', 'Ordered', 'Dispatched', 'Awaiting approval', 'Still to send', 'In stock', 'Enough stock'], rows };
  }

  /** Headline numbers for the Products pages and the dashboard. */
  async summary(eid: string, actor: AuthUser) {
    const E = oid(eid);
    const cost = seesCost(actor);
    const vs = await this.variants.find({ enterpriseId: E, active: true }).lean();
    const ps = new Map((await this.products.find({ enterpriseId: E }).select('minStock active').lean()).map((p) => [String(p._id), p]));
    const stock = await this.productsSvc.stockOf(eid, vs.map((v) => v.itemId));
    const low = vs.filter((v) => { const p = ps.get(String(v.productId)); const lvl = v.minStock ?? p?.minStock; return p?.active && lvl !== null && lvl !== undefined && (stock.get(String(v.itemId))?.qty ?? 0) <= lvl; }).length;
    const open = await this.orders.find({ enterpriseId: E, status: { $in: ['planned', 'in_progress'] } }).select('qty producedQty totalCost provisionalValue inchargeId').lean();
    const monthStart = new Date(); monthStart.setUTCDate(1); monthStart.setUTCHours(0, 0, 0, 0);
    const monthSales = await this.salesRegister(eid, actor, { from: monthStart.toISOString().slice(0, 10) });
    const pendingSales = await this.sales.countDocuments({ enterpriseId: E, status: { $in: ['confirmed', 'partly_dispatched'] } });
    const approvals = await this.moves.countDocuments({ enterpriseId: E, status: 'pending', ...(actor.permissions.has(PERM.stockApprove) ? { requestedBy: { $ne: oid(actor.sub) } } : { requestedBy: oid(actor.sub) }) });
    return {
      products: ps.size, variants: vs.length, piecesInStock: r4([...stock.values()].reduce((a, s) => a + s.qty, 0)), lowVariants: low,
      openOrders: open.length, piecesToMake: r4(open.reduce((a, o) => a + Math.max(0, o.qty - o.producedQty), 0)), myOrders: open.filter((o) => String(o.inchargeId) === actor.sub).length,
      openSalesOrders: pendingSales, pendingApprovals: approvals, salesThisMonth: monthSales.totals.value,
      ...(cost ? { stockValue: r2([...stock.values()].reduce((a, s) => a + s.value, 0)), wip: r2(open.reduce((a, o) => a + o.totalCost - o.provisionalValue, 0)), profitThisMonth: monthSales.totals.profit } : {}),
    };
  }
}

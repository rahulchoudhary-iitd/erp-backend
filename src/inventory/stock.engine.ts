import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import { oid } from '../common/db/objectid';
import { r4 } from '../common/utils/num';
import { InventoryItem, LedgerEntry, LedgerType, StockBalance, StockLocation } from './inventory.schemas';

/** The work material is issued to: a project deliverable, or a production order (products). */
export type WorkRef = { deliverableId?: Types.ObjectId | string | null; productionOrderId?: Types.ObjectId | string | null };
/** Ledger / movement filter for that work. */
export const workMatch = (w: WorkRef): Record<string, Types.ObjectId> => (w.productionOrderId ? { productionOrderId: oid(w.productionOrderId) } : { deliverableId: oid(w.deliverableId!) });

export interface StockOp {
  itemId: Types.ObjectId | string;
  locationId: Types.ObjectId | string;
  qty: number;
  type: LedgerType;
  refType?: string;
  refId?: Types.ObjectId | string;
  projectId?: Types.ObjectId | string | null;
  deliverableId?: Types.ObjectId | string | null;
  /** material for a production order (products) */
  productionOrderId?: Types.ObjectId | string | null;
  /** issues / returns: the receiving plant; defaults to the store's plant */
  plantId?: Types.ObjectId | string | null;
  note?: string;
  userId?: Types.ObjectId | string;
}

/**
 * The single weighted-average costing engine. EVERY change to stock in the system (opening balances, purchase
 * receipts, issues, transfers, returns, adjustments, site consumption) goes through `increase` / `decrease`, so
 * balances and the append-only ledger can never drift apart.
 *
 * Concurrency: a balance row carries a `version`; each update is "compare-and-set" and retried, which is correct
 * with or without multi-document transactions. Inside a transaction a lost race surfaces as a transient write
 * conflict and the whole unit of work is retried by TxService.
 */
@Injectable()
export class StockEngine {
  constructor(
    @InjectModel(StockBalance.name) private readonly balances: Model<StockBalance>,
    @InjectModel(LedgerEntry.name) private readonly ledger: Model<LedgerEntry>,
    @InjectModel(InventoryItem.name) private readonly items: Model<InventoryItem>,
    @InjectModel(StockLocation.name) private readonly locations: Model<StockLocation>,
  ) {}

  /** a store's plant (cached per container: stores rarely move between plants) */
  private storePlant = new Map<string, Types.ObjectId | undefined>();
  private async plantOfStore(locationId: Types.ObjectId, session?: ClientSession) {
    const k = String(locationId);
    if (!this.storePlant.has(k)) {
      const l = await this.locations.findById(locationId).select('plantId').session(session ?? null).lean();
      if (!l) return undefined;
      this.storePlant.set(k, l.plantId ?? undefined);
    }
    return this.storePlant.get(k);
  }
  forgetStore(locationId: Types.ObjectId | string) {
    this.storePlant.delete(String(locationId));
  }

  private async mutate<T>(eid: Types.ObjectId, itemId: Types.ObjectId, locationId: Types.ObjectId, session: ClientSession | undefined, fn: (qty: number, avg: number) => { qty: number; avg: number; out: T }): Promise<T> {
    for (let attempt = 0; attempt < 10; attempt++) {
      let bal = await this.balances.findOne({ itemId, locationId }).session(session ?? null);
      if (!bal) {
        try {
          [bal] = await this.balances.create([{ enterpriseId: eid, itemId, locationId, qty: 0, avgCost: 0, version: 0 }], { session });
        } catch (e: any) {
          if (e.code === 11000) continue;
          throw e;
        }
      }
      const r = fn(bal!.qty, bal!.avgCost);
      const res = await this.balances.updateOne({ _id: bal!._id, version: bal!.version }, { $set: { qty: r4(r.qty), avgCost: r4(r.avg) }, $inc: { version: 1 } }, { session });
      if (res.modifiedCount === 1) return r.out;
    }
    throw new ConflictException('This stock record is being updated by someone else - please retry');
  }

  async increase(eid: string | Types.ObjectId, op: StockOp, unitCost: number, session?: ClientSession) {
    if (!(op.qty > 0)) throw new BadRequestException('Quantity must be positive');
    if (unitCost < 0) throw new BadRequestException('Unit cost cannot be negative');
    const e = oid(eid);
    const itemId = oid(op.itemId);
    const locationId = oid(op.locationId);
    const out = await this.mutate(e, itemId, locationId, session, (oldQty, oldAvg) => {
      const newQty = r4(oldQty + op.qty);
      const avg = oldQty <= 0 ? unitCost : (oldQty * oldAvg + op.qty * unitCost) / newQty;
      return { qty: newQty, avg, out: { runningQty: newQty, runningAvg: r4(avg) } };
    });
    await this.append(e, op, op.qty, unitCost, out, session);
    return { unitCost, ...out };
  }

  /**
   * Removes stock at the location's current average cost; returns that cost basis. With `atCost` (a purchase going
   * back to the vendor) it comes out at that cost instead and what remains is re-averaged, so the store keeps the
   * value of what it still holds rather than the value of what left.
   */
  async decrease(eid: string | Types.ObjectId, op: StockOp, session?: ClientSession, atCost?: number) {
    if (!(op.qty > 0)) throw new BadRequestException('Quantity must be positive');
    const e = oid(eid);
    const itemId = oid(op.itemId);
    const locationId = oid(op.locationId);
    const out = await this.mutate(e, itemId, locationId, session, (oldQty, oldAvg) => {
      if (op.qty > oldQty + 1e-9) throw new BadRequestException(`Not enough stock: ${r4(oldQty)} available, ${op.qty} needed`);
      const newQty = r4(oldQty - op.qty);
      const cost = atCost ?? oldAvg;
      const avg = atCost === undefined || newQty <= 1e-9 ? oldAvg : Math.max(0, (oldQty * oldAvg - op.qty * cost) / newQty);
      return { qty: newQty, avg, out: { runningQty: newQty, runningAvg: r4(avg), unitCost: cost } };
    });
    await this.append(e, op, -op.qty, out.unitCost, out, session);
    return { unitCost: out.unitCost, runningQty: out.runningQty, runningAvg: out.runningAvg };
  }

  /**
   * Changes the value of what a store holds of an item without changing the quantity: the average moves so that
   * qty × avg grows (or shrinks) by `amount`. Used when a production order's real cost replaces the estimate its pieces
   * went into stock at. Nothing on the shelf = nothing to revalue; returns the amount actually applied.
   */
  async revalue(eid: string | Types.ObjectId, op: Omit<StockOp, 'qty'>, amount: number, session?: ClientSession) {
    const e = oid(eid);
    const itemId = oid(op.itemId);
    const locationId = oid(op.locationId);
    const out = await this.mutate(e, itemId, locationId, session, (qty, avg) => {
      if (qty <= 1e-9 || Math.abs(amount) < 1e-9) return { qty, avg, out: { applied: 0, runningQty: qty, runningAvg: r4(avg) } };
      // the value cannot go below zero
      const applied = Math.max(amount, -qty * avg);
      const next = (qty * avg + applied) / qty;
      return { qty, avg: next, out: { applied: r4(applied), runningQty: qty, runningAvg: r4(next) } };
    });
    if (out.applied) await this.append(e, { ...op, qty: 0 }, 0, 0, out, session, out.applied);
    return out;
  }

  private async append(e: Types.ObjectId, op: StockOp, delta: number, unitCost: number, run: { runningQty: number; runningAvg: number }, session?: ClientSession, valueDelta?: number) {
    const [entry] = await this.ledger.create(
      [{
        enterpriseId: e, itemId: oid(op.itemId), locationId: oid(op.locationId), type: op.type, qtyDelta: delta, unitCost: r4(unitCost),
        runningQty: run.runningQty, runningAvg: run.runningAvg, refType: op.refType, refId: op.refId ? oid(op.refId) : undefined,
        projectId: op.projectId ? oid(op.projectId) : undefined, deliverableId: op.deliverableId ? oid(op.deliverableId) : undefined, productionOrderId: op.productionOrderId ? oid(op.productionOrderId) : undefined,
        plantId: op.plantId ? oid(op.plantId) : await this.plantOfStore(oid(op.locationId), session),
        valueDelta: valueDelta === undefined ? undefined : r4(valueDelta),
        note: op.note, createdBy: op.userId ? oid(op.userId) : undefined,
      }],
      { session },
    );
    return entry;
  }

  async available(itemId: string | Types.ObjectId, locationId: string | Types.ObjectId): Promise<number> {
    const b = await this.balances.findOne({ itemId: oid(itemId), locationId: oid(locationId) }).lean();
    return b?.qty ?? 0;
  }

  /** What a deliverable has paid on average per unit for an item (issues minus cost-reversing returns). */
  async deliverableAvgIssueCost(eid: Types.ObjectId, deliverableId: Types.ObjectId, itemId: Types.ObjectId, session?: ClientSession): Promise<number> {
    return this.workAvgIssueCost(eid, { deliverableId }, itemId, session);
  }

  /** The same for any piece of work: a deliverable, or a production order. */
  async workAvgIssueCost(eid: Types.ObjectId, work: WorkRef, itemId: Types.ObjectId, session?: ClientSession): Promise<number> {
    const rows = await this.ledger.aggregate([
      { $match: { enterpriseId: eid, ...workMatch(work), itemId, type: 'issue' } },
      { $group: { _id: null, qty: { $sum: { $abs: '$qtyDelta' } }, value: { $sum: { $multiply: [{ $abs: '$qtyDelta' }, '$unitCost'] } } } },
    ]).session(session ?? null);
    return rows[0]?.qty ? rows[0].value / rows[0].qty : 0;
  }
}

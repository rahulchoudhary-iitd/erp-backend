import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Types } from 'mongoose';
import { HistoryEntrySchema } from '../common/history';
import { baseOptions } from '../common/db/schema-utils';

@Schema({ collection: 'inventory_groups', ...baseOptions })
export class InventoryGroup {
  @Prop({ type: Types.ObjectId, required: true, index: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true, trim: true }) name: string;
  @Prop() code?: string;
}
export const InventoryGroupSchema = SchemaFactory.createForClass(InventoryGroup);
InventoryGroupSchema.index({ enterpriseId: 1, name: 1 }, { unique: true });

@Schema({ collection: 'inventory_categories', ...baseOptions })
export class InventoryCategory {
  @Prop({ type: Types.ObjectId, required: true, index: true }) enterpriseId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) groupId: Types.ObjectId;
  @Prop({ required: true, trim: true }) name: string;
  @Prop() code?: string;
}
export const InventoryCategorySchema = SchemaFactory.createForClass(InventoryCategory);
InventoryCategorySchema.index({ enterpriseId: 1, groupId: 1, name: 1 }, { unique: true });

@Schema({ collection: 'inventory_items', ...baseOptions })
export class InventoryItem {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) groupId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) categoryId: Types.ObjectId;
  @Prop({ required: true, trim: true }) name: string;
  @Prop() sku?: string;
  @Prop({ required: true }) unit: string;
  @Prop() description?: string;
  /** Alert when the total across all locations falls to or below this */
  @Prop({ type: Number, default: null }) reorderLevel?: number | null;
  /**
   * A returnable tool (drill, clamp, ladder...): bought and stocked like any item, but issued to a person and returned
   * rather than consumed - never through material requests and never part of a project's or deliverable's cost.
   */
  @Prop({ default: false }) isTool: boolean;
  /**
   * A finished product variant's stock (see products): kept in the stores and costed like any item, but managed from the
   * Products screens - never requested as material, never adjusted from the material screens.
   */
  @Prop({ default: false }) isProduct: boolean;
  @Prop({ default: true }) active: boolean;
  @Prop({ type: Types.ObjectId }) createdBy?: Types.ObjectId;
}
export const InventoryItemSchema = SchemaFactory.createForClass(InventoryItem);
InventoryItemSchema.index({ enterpriseId: 1, categoryId: 1, name: 1 }, { unique: true });
InventoryItemSchema.index({ enterpriseId: 1, name: 'text', sku: 'text' });
InventoryItemSchema.index({ enterpriseId: 1, sku: 1 }, { unique: true, partialFilterExpression: { sku: { $type: 'string' } } });

/**
 * A furniture plant (factory / workshop): who heads it, who buys for it and the store it uses by default. Deliverables
 * are produced at a plant; people work at one or more plants.
 */
@Schema({ collection: 'plants', ...baseOptions })
export class Plant {
  @Prop({ type: Types.ObjectId, required: true, index: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true, trim: true }) name: string;
  @Prop({ trim: true }) code?: string;
  @Prop() address?: string;
  /** approves material requests, returns and stock adjustments of the plant */
  @Prop({ type: Types.ObjectId, default: null }) headId?: Types.ObjectId | null;
  /** gets the plant's purchase requests and handles its purchase orders */
  @Prop({ type: Types.ObjectId, default: null }) purchaseManagerId?: Types.ObjectId | null;
  /** default store for the plant's requests and purchases */
  @Prop({ type: Types.ObjectId, default: null }) primaryStoreId?: Types.ObjectId | null;
  @Prop({ default: true }) active: boolean;
}
export const PlantSchema = SchemaFactory.createForClass(Plant);
PlantSchema.index({ enterpriseId: 1, name: 1 }, { unique: true });

/** A store (warehouse): belongs to one plant and is run by its store manager. */
@Schema({ collection: 'stock_locations', ...baseOptions })
export class StockLocation {
  @Prop({ type: Types.ObjectId, required: true, index: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true, trim: true }) name: string;
  @Prop() code?: string;
  @Prop({ type: Types.ObjectId, default: null, index: true }) plantId?: Types.ObjectId | null;
  /** issues, receives purchases and returns, and counts stock for this store */
  @Prop({ type: Types.ObjectId, default: null }) managerId?: Types.ObjectId | null;
  @Prop() address?: string;
  /** free classification used for filtering only - the engine treats all kinds identically */
  @Prop({ enum: ['store', 'site', 'floor', 'other'], default: 'store' }) kind: 'store' | 'site' | 'floor' | 'other';
  /** For site locations: the project this stock belongs to */
  @Prop({ type: Types.ObjectId, default: null }) projectId?: Types.ObjectId | null;
  /** The default store: where purchases land and stock is issued from unless told otherwise */
  @Prop({ default: false }) isDefault: boolean;
  @Prop({ default: true }) active: boolean;
}
export const StockLocationSchema = SchemaFactory.createForClass(StockLocation);
StockLocationSchema.index({ enterpriseId: 1, name: 1 }, { unique: true });

@Schema({ collection: 'stock_balances', ...baseOptions })
export class StockBalance {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) itemId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) locationId: Types.ObjectId;
  @Prop({ default: 0 }) qty: number;
  @Prop({ default: 0 }) avgCost: number;
  /** optimistic-concurrency token for the weighted-average update */
  @Prop({ default: 0 }) version: number;
}
export const StockBalanceSchema = SchemaFactory.createForClass(StockBalance);
StockBalanceSchema.index({ itemId: 1, locationId: 1 }, { unique: true });
StockBalanceSchema.index({ enterpriseId: 1, locationId: 1 });

export const TOOL_CONDITIONS = ['good', 'damaged', 'lost'] as const;
export type ToolCondition = (typeof TOOL_CONDITIONS)[number];

export type LedgerType =
  | 'opening' | 'purchase_receipt' | 'purchase_return' | 'tool_issue' | 'tool_return' | 'local_purchase' | 'issue' | 'consume' | 'return_in' | 'return_out' | 'transfer_out' | 'transfer_in' | 'adjustment'
  // finished products
  | 'production_receipt' | 'revaluation' | 'sale_dispatch';

/** Append-only. Balances can always be re-derived from this. */
@Schema({ collection: 'stock_ledger', ...baseOptions, timestamps: { createdAt: true, updatedAt: false } })
export class LedgerEntry {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) itemId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) locationId: Types.ObjectId;
  @Prop({ required: true }) type: string;
  @Prop({ required: true }) qtyDelta: number;
  @Prop({ required: true }) unitCost: number;
  @Prop({ required: true }) runningQty: number;
  @Prop({ required: true }) runningAvg: number;
  @Prop() refType?: string;
  @Prop({ type: Types.ObjectId }) refId?: Types.ObjectId;
  @Prop({ type: Types.ObjectId }) projectId?: Types.ObjectId;
  @Prop({ type: Types.ObjectId }) deliverableId?: Types.ObjectId;
  /** material issued to / returned from a production order (products), the way deliverableId works for project work */
  @Prop({ type: Types.ObjectId }) productionOrderId?: Types.ObjectId;
  /** a revaluation: the value added to (or taken from) the stock without a quantity change */
  @Prop({ type: Number }) valueDelta?: number;
  /** issues / returns: the plant the material went to or came back from; otherwise the store's plant */
  @Prop({ type: Types.ObjectId }) plantId?: Types.ObjectId;
  @Prop() note?: string;
  @Prop({ type: Types.ObjectId }) createdBy?: Types.ObjectId;
}
export const LedgerEntrySchema = SchemaFactory.createForClass(LedgerEntry);
LedgerEntrySchema.index({ enterpriseId: 1, itemId: 1, createdAt: -1 });
LedgerEntrySchema.index({ enterpriseId: 1, locationId: 1, createdAt: -1 });
LedgerEntrySchema.index({ enterpriseId: 1, deliverableId: 1, itemId: 1 });
LedgerEntrySchema.index({ enterpriseId: 1, productionOrderId: 1, itemId: 1 }, { partialFilterExpression: { productionOrderId: { $exists: true } } });
LedgerEntrySchema.index({ enterpriseId: 1, type: 1, locationId: 1, plantId: 1, createdAt: -1 });

/** Physical hand-offs that have a "sent" and a "received" moment. */
@Schema({ collection: 'stock_movements', ...baseOptions })
export class Movement {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  /** issue = store -> work (cost booked to a deliverable/project); transfer = location -> location; receipt = vendor/local -> location; return = work/location -> store */
  @Prop({ enum: ['issue', 'transfer', 'receipt', 'return'], required: true }) type: 'issue' | 'transfer' | 'receipt' | 'return';
  @Prop({ type: Types.ObjectId, required: true }) itemId: Types.ObjectId;
  @Prop({ required: true }) qty: number;
  @Prop({ required: true }) unitCost: number;
  @Prop({ type: Types.ObjectId, default: null }) fromLocationId?: Types.ObjectId | null;
  @Prop({ type: Types.ObjectId, default: null }) toLocationId?: Types.ObjectId | null;
  @Prop({ type: Types.ObjectId, default: null }) projectId?: Types.ObjectId | null;
  @Prop({ type: Types.ObjectId, default: null }) deliverableId?: Types.ObjectId | null;
  @Prop({ type: Types.ObjectId, default: null }) productionOrderId?: Types.ObjectId | null;
  @Prop({ type: Types.ObjectId, default: null }) plantId?: Types.ObjectId | null;
  @Prop() sourceType?: string;
  @Prop({ type: Types.ObjectId }) requestId?: Types.ObjectId;
  @Prop({ type: Types.ObjectId }) lineId?: Types.ObjectId;
  @Prop({ type: Types.ObjectId }) sourceId?: Types.ObjectId;
  @Prop({ enum: ['dispatched', 'received'], default: 'dispatched' }) status: 'dispatched' | 'received';
  @Prop({ type: Types.ObjectId }) dispatchedBy?: Types.ObjectId;
  @Prop() dispatchedAt?: Date;
  @Prop({ type: Types.ObjectId }) receivedBy?: Types.ObjectId;
  @Prop() receivedAt?: Date;
  /** the sender's comment (for a direct tool allocation: why / what for) */
  @Prop() note?: string;
  /** a direct tool allocation (no material request): the person it was handed to, who alone may accept it */
  @Prop({ type: Types.ObjectId }) toUserId?: Types.ObjectId;
  /** the receiver's comment when accepting */
  @Prop() receiveComment?: string;
}
export const MovementSchema = SchemaFactory.createForClass(Movement);
MovementSchema.index({ enterpriseId: 1, status: 1, type: 1 });
MovementSchema.index({ enterpriseId: 1, requestId: 1 });
MovementSchema.index({ enterpriseId: 1, deliverableId: 1, itemId: 1 });

@Schema({ _id: true, toJSON: baseOptions.toJSON })
export class RequestLine {
  _id: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) itemId: Types.ObjectId;
  @Prop() itemName: string;
  @Prop() unit: string;
  /** a returnable tool: issued without cost to the deliverable, to come back through a return */
  @Prop({ default: false }) isTool: boolean;
  @Prop({ required: true }) requestedQty: number;
  /** the store this line is issued from - chosen by the requester, the approver may change it */
  @Prop({ type: Types.ObjectId, default: null }) storeId?: Types.ObjectId | null;
  @Prop({ type: Number, default: null }) approvedQty: number | null;
  @Prop({ default: 0 }) providedQty: number;
  @Prop({ default: 0 }) purchaseRequestedQty: number;
  /** fulfilled by buying straight into the destination location (site purchase / PO delivered to site) */
  @Prop({ default: 0 }) directQty: number;
  @Prop({ default: 0 }) receivedQty: number;
  @Prop({ default: 0 }) returnedQty: number;
  /** approved balance the requester no longer needs ("short-closed"); approvedQty is kept as decided */
  @Prop({ default: 0 }) closedQty: number;
  @Prop({ type: Types.ObjectId, default: null }) closedBy?: Types.ObjectId | null;
  @Prop() closedAt?: Date;
  @Prop() closedReason?: string;
  @Prop({ default: 'pending' }) status: string;
  @Prop() note?: string;
}
const RequestLineSchema = SchemaFactory.createForClass(RequestLine);

@Schema({ _id: false })
export class Destination {
  /** work: stock is consumed by the deliverable on dispatch. location: stock is moved into a stock location (e.g. a site). */
  @Prop({ enum: ['work', 'location'], required: true }) kind: 'work' | 'location';
  @Prop({ type: Types.ObjectId, default: null }) locationId?: Types.ObjectId | null;
}

@Schema({ collection: 'material_requests', ...baseOptions })
export class MaterialRequest {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true }) number: number;
  @Prop({ type: Types.ObjectId, default: null }) projectId?: Types.ObjectId | null;
  @Prop({ type: Types.ObjectId, default: null }) deliverableId?: Types.ObjectId | null;
  /** the plant producing the deliverable: its head approves */
  @Prop({ type: Types.ObjectId, default: null, index: true }) plantId?: Types.ObjectId | null;
  @Prop() projectName?: string;
  @Prop() deliverableName?: string;
  /** material for a production order (products) instead of a deliverable */
  @Prop({ type: Types.ObjectId, default: null }) productionOrderId?: Types.ObjectId | null;
  @Prop() productionLabel?: string;
  @Prop({ type: Destination, required: true }) destination: Destination;
  @Prop({ type: Types.ObjectId, required: true }) requestedBy: Types.ObjectId;
  @Prop({ enum: ['pending', 'approved', 'rejected', 'cancelled'], default: 'pending' }) status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  @Prop({ type: [RequestLineSchema], default: [] }) lines: RequestLine[];
  @Prop() notes?: string;
  @Prop({ type: Types.ObjectId }) decidedBy?: Types.ObjectId;
  @Prop() decidedAt?: Date;
  @Prop() rejectionReason?: string;
  @Prop() neededBy?: string;
  @Prop({ type: Types.ObjectId }) cancelledBy?: Types.ObjectId;
  @Prop() cancelledAt?: Date;
  @Prop({ type: [HistoryEntrySchema], default: [] }) history: any[];
}
export const MaterialRequestSchema = SchemaFactory.createForClass(MaterialRequest);
MaterialRequestSchema.index({ enterpriseId: 1, number: 1 }, { unique: true });
MaterialRequestSchema.index({ enterpriseId: 1, status: 1, createdAt: -1 });
MaterialRequestSchema.index({ enterpriseId: 1, requestedBy: 1 });
MaterialRequestSchema.index({ enterpriseId: 1, deliverableId: 1 });
MaterialRequestSchema.index({ enterpriseId: 1, projectId: 1 });
MaterialRequestSchema.index({ enterpriseId: 1, productionOrderId: 1 }, { partialFilterExpression: { productionOrderId: { $type: 'objectId' } } });

/** One item coming back on a return. */
@Schema({ _id: true, timestamps: false })
export class ReturnLine {
  _id?: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) itemId: Types.ObjectId;
  @Prop() itemName?: string;
  @Prop() unit?: string;
  @Prop({ required: true }) qty: number;
  /** a returnable tool coming back: never part of the deliverable's cost */
  @Prop({ default: false }) isTool: boolean;
  /** tools: the state it comes back in; lost = it does not come back */
  @Prop({ type: String, enum: TOOL_CONDITIONS }) condition?: ToolCondition;
  /** a lost tool, written off when the return was approved: nothing of this line comes back */
  @Prop({ default: false }) writtenOff: boolean;
  /** cost per unit: set when received (or, for a written-off tool, when approved) */
  @Prop({ type: Number, default: null }) unitCost?: number | null;
}
export const ReturnLineSchema = SchemaFactory.createForClass(ReturnLine);

/** Items coming back from one deliverable to one store: approved, sent and received together. */
@Schema({ collection: 'stock_returns', ...baseOptions })
export class StockReturn {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true }) number: number;
  @Prop({ type: [ReturnLineSchema], default: [] }) lines: ReturnLine[];
  /** work-origin (consumed by a deliverable) or location-origin (stock sitting at a location) */
  @Prop() deliverableName?: string;
  @Prop() projectName?: string;
  @Prop({ type: Types.ObjectId, default: null }) deliverableId?: Types.ObjectId | null;
  @Prop({ type: Types.ObjectId, default: null }) projectId?: Types.ObjectId | null;
  /** coming back from a production order (products) instead of a deliverable */
  @Prop({ type: Types.ObjectId, default: null }) productionOrderId?: Types.ObjectId | null;
  @Prop() productionLabel?: string;
  /** the deliverable's plant: its head approves the return */
  @Prop({ type: Types.ObjectId, default: null, index: true }) plantId?: Types.ObjectId | null;
  @Prop({ type: Types.ObjectId, default: null }) fromLocationId?: Types.ObjectId | null;
  @Prop({ enum: ['store', 'vendor'], default: 'store' }) returnTo: 'store' | 'vendor';
  @Prop({ type: Types.ObjectId, default: null }) toLocationId?: Types.ObjectId | null;
  @Prop({ type: Types.ObjectId, default: null }) vendorId?: Types.ObjectId | null;
  @Prop() reason?: string;
  /** lost: every line was a tool reported lost - approved as a write-off, nothing comes back */
  @Prop({ enum: ['pending', 'approved', 'dispatched', 'received', 'rejected', 'cancelled', 'lost'], default: 'pending' }) status: 'pending' | 'approved' | 'dispatched' | 'received' | 'rejected' | 'cancelled' | 'lost';
  @Prop({ type: Types.ObjectId, required: true }) requestedBy: Types.ObjectId;
  @Prop({ type: Types.ObjectId }) decidedBy?: Types.ObjectId;
  @Prop() decidedAt?: Date;
  @Prop() rejectionReason?: string;
  @Prop() dispatchedAt?: Date;
  @Prop({ type: Types.ObjectId }) receivedBy?: Types.ObjectId;
  @Prop() receivedAt?: Date;
  @Prop({ type: Types.ObjectId }) dispatchedBy?: Types.ObjectId;
  @Prop({ type: Types.ObjectId }) cancelledBy?: Types.ObjectId;
  @Prop() cancelledAt?: Date;
  @Prop({ type: [HistoryEntrySchema], default: [] }) history: any[];
}
export const StockReturnSchema = SchemaFactory.createForClass(StockReturn);
StockReturnSchema.index({ enterpriseId: 1, number: 1 }, { unique: true });
StockReturnSchema.index({ enterpriseId: 1, status: 1 });
StockReturnSchema.index({ enterpriseId: 1, deliverableId: 1, 'lines.itemId': 1 });

@Schema({ collection: 'stock_adjustments', ...baseOptions })
export class StockAdjustment {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true }) number: number;
  @Prop({ type: Types.ObjectId, required: true }) itemId: Types.ObjectId;
  @Prop() itemName?: string;
  @Prop({ type: Types.ObjectId, required: true }) locationId: Types.ObjectId;
  /** the store's plant: its head approves */
  @Prop({ type: Types.ObjectId, default: null, index: true }) plantId?: Types.ObjectId | null;
  /** wastage with a deliverable only records the loss (the material was already costed to the deliverable) */
  @Prop({ enum: ['increase', 'decrease', 'wastage'], required: true }) kind: 'increase' | 'decrease' | 'wastage';
  @Prop({ required: true }) qty: number;
  @Prop({ type: Number, default: null }) unitCost?: number | null;
  @Prop({ required: true }) reason: string;
  @Prop({ type: Types.ObjectId, default: null }) deliverableId?: Types.ObjectId | null;
  /** wastage on a production order (products) */
  @Prop({ type: Types.ObjectId, default: null }) productionOrderId?: Types.ObjectId | null;
  @Prop({ enum: ['pending', 'approved', 'rejected', 'cancelled'], default: 'pending' }) status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  @Prop({ type: Types.ObjectId, required: true }) requestedBy: Types.ObjectId;
  @Prop({ type: Types.ObjectId }) decidedBy?: Types.ObjectId;
  @Prop() decidedAt?: Date;
  @Prop() rejectionReason?: string;
  @Prop({ default: 0 }) valueImpact: number;
  @Prop({ type: Types.ObjectId }) cancelledBy?: Types.ObjectId;
  @Prop() cancelledAt?: Date;
  @Prop({ type: [HistoryEntrySchema], default: [] }) history: any[];
}
export const StockAdjustmentSchema = SchemaFactory.createForClass(StockAdjustment);
StockAdjustmentSchema.index({ enterpriseId: 1, number: 1 }, { unique: true });
StockAdjustmentSchema.index({ enterpriseId: 1, status: 1 });
StockAdjustmentSchema.index({ enterpriseId: 1, deliverableId: 1 });

@Schema({ _id: false })
export class BomLine {
  @Prop({ type: Types.ObjectId, required: true }) itemId: Types.ObjectId;
  @Prop({ required: true }) qtyPerUnit: number;
}

/** Reusable material recipe for a deliverable (per 1 unit of the product). */
@Schema({ collection: 'boms', ...baseOptions })
export class Bom {
  @Prop({ type: Types.ObjectId, required: true, index: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true, trim: true }) name: string;
  @Prop() description?: string;
  @Prop({ type: [BomLine], default: [] }) lines: BomLine[];
  @Prop({ default: true }) active: boolean;
}
export const BomSchema = SchemaFactory.createForClass(Bom);
BomSchema.index({ enterpriseId: 1, name: 1 }, { unique: true });

import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Types } from 'mongoose';
import { HistoryEntrySchema } from '../common/history';
import { baseOptions } from '../common/db/schema-utils';

/**
 * Factory products: furniture made for stock, before any customer asks for it, and sold from stock. Entirely separate
 * from projects - a product never belongs to a project and its production is never a project deliverable.
 */

@Schema({ _id: false })
export class ProductImage {
  @Prop({ required: true }) key: string;
  @Prop({ required: true }) name: string;
  @Prop() size?: number;
  @Prop() contentType?: string;
}
export const ProductImageSchema = SchemaFactory.createForClass(ProductImage);

@Schema({ _id: false })
export class LabelValue {
  @Prop({ required: true }) label: string;
  @Prop({ default: '' }) value: string;
}
export const LabelValueSchema = SchemaFactory.createForClass(LabelValue);

@Schema({ collection: 'products', ...baseOptions })
export class Product {
  @Prop({ type: Types.ObjectId, required: true, index: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true, trim: true }) code: string;
  @Prop({ required: true, trim: true }) name: string;
  /** free grouping for the catalog, e.g. "Tables", "Sofas" */
  @Prop({ trim: true }) category?: string;
  @Prop() description?: string;
  /** dimensions, material, finish, weight, warranty ... as label / value pairs */
  @Prop({ type: [LabelValueSchema], default: [] }) specs: LabelValue[];
  /** the first image is the primary one */
  @Prop({ type: [ProductImageSchema], default: [] }) images: ProductImage[];
  @Prop({ default: 'pcs' }) unit: string;
  @Prop() hsn?: string;
  @Prop({ type: Number, default: null }) taxPercent?: number | null;
  @Prop({ default: 0 }) sellingPrice: number;
  /** alert when a variant's stock across all stores falls to or below this (a variant may set its own) */
  @Prop({ type: Number, default: null }) minStock?: number | null;
  /** material for one piece - a variant may use its own */
  @Prop({ type: Types.ObjectId, default: null }) bomId?: Types.ObjectId | null;
  /** expected labour cost of one piece, used for the estimate until real cost is known */
  @Prop({ default: 0 }) labourEstimate: number;
  @Prop({ default: true }) active: boolean;
  @Prop({ type: Types.ObjectId }) createdBy?: Types.ObjectId;
}
export const ProductSchema = SchemaFactory.createForClass(Product);
ProductSchema.index({ enterpriseId: 1, code: 1 }, { unique: true });
ProductSchema.index({ enterpriseId: 1, name: 1 }, { unique: true });

/**
 * One sellable form of a product (size, finish, colour ...). Stock is kept per variant: each variant is backed by an
 * inventory item (`isProduct`), so stores, the ledger and weighted-average cost work exactly as for material.
 */
@Schema({ collection: 'product_variants', ...baseOptions })
export class ProductVariant {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true, index: true }) productId: Types.ObjectId;
  @Prop({ required: true, trim: true }) name: string;
  @Prop({ trim: true }) sku?: string;
  @Prop({ type: [LabelValueSchema], default: [] }) attributes: LabelValue[];
  /** null = the product's */
  @Prop({ type: Number, default: null }) sellingPrice?: number | null;
  @Prop({ type: Types.ObjectId, default: null }) bomId?: Types.ObjectId | null;
  @Prop({ type: Number, default: null }) minStock?: number | null;
  @Prop({ type: Number, default: null }) labourEstimate?: number | null;
  @Prop({ type: [ProductImageSchema], default: [] }) images: ProductImage[];
  /** the inventory item that holds this variant's stock */
  @Prop({ type: Types.ObjectId, required: true }) itemId: Types.ObjectId;
  /** made for a product with no variants of its own */
  @Prop({ default: false }) isDefault: boolean;
  @Prop({ default: true }) active: boolean;
}
export const ProductVariantSchema = SchemaFactory.createForClass(ProductVariant);
ProductVariantSchema.index({ enterpriseId: 1, productId: 1, name: 1 }, { unique: true });
ProductVariantSchema.index({ enterpriseId: 1, itemId: 1 }, { unique: true });

export const PRODUCTION_STATUSES = ['planned', 'in_progress', 'completed', 'cancelled'] as const;
export type ProductionStatus = (typeof PRODUCTION_STATUSES)[number];

/**
 * "Make 5 × Dining table (6-seater · Walnut) at Plant X into Store Z", run by a floor in-charge. Material, returns,
 * wastage and labour are booked to the order exactly as they are to a factory deliverable. Finished pieces go into stock
 * at the estimate when approved; the order's real cost fixes their value when it is completed.
 */
@Schema({ collection: 'production_orders', ...baseOptions })
export class ProductionOrder {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true }) number: number;
  @Prop({ type: Types.ObjectId, required: true }) productId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) variantId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) itemId: Types.ObjectId;
  @Prop() productName: string;
  @Prop() variantName: string;
  @Prop() unit: string;
  /** "PRD-0012 · 5 × Dining table (6-seater · Walnut)" - shown wherever the order is referred to */
  @Prop() label: string;
  @Prop({ required: true }) qty: number;
  @Prop({ type: Types.ObjectId, required: true }) plantId: Types.ObjectId;
  /** where finished pieces go */
  @Prop({ type: Types.ObjectId, required: true }) storeId: Types.ObjectId;
  /** the floor in-charge: requests the material and reports finished pieces */
  @Prop({ type: Types.ObjectId, default: null }) inchargeId?: Types.ObjectId | null;
  @Prop({ type: Types.ObjectId, default: null }) bomId?: Types.ObjectId | null;
  @Prop() dueDate?: string;
  @Prop() notes?: string;
  @Prop({ enum: PRODUCTION_STATUSES, default: 'planned' }) status: ProductionStatus;
  /** pieces approved into stock */
  @Prop({ default: 0 }) producedQty: number;
  @Prop({ default: 0 }) materialCost: number;
  @Prop({ default: 0 }) laborCost: number;
  @Prop({ default: 0 }) totalCost: number;
  @Prop({ default: 0 }) trackedMinutes: number;
  /** what the pieces went into stock at (the estimate) */
  @Prop({ default: 0 }) provisionalValue: number;
  /** set on completion: real cost per piece, how much of the difference reached the stock and what could not */
  @Prop({ type: Number, default: null }) finalUnitCost?: number | null;
  @Prop({ default: 0 }) revaluedAmount: number;
  @Prop({ default: 0 }) costDifference: number;
  @Prop() completedAt?: Date;
  @Prop({ type: Types.ObjectId }) completedBy?: Types.ObjectId;
  @Prop({ type: Types.ObjectId }) createdBy?: Types.ObjectId;
  @Prop({ type: [HistoryEntrySchema], default: [] }) history: any[];
}
export const ProductionOrderSchema = SchemaFactory.createForClass(ProductionOrder);
ProductionOrderSchema.index({ enterpriseId: 1, number: 1 }, { unique: true });
ProductionOrderSchema.index({ enterpriseId: 1, status: 1, createdAt: -1 });
ProductionOrderSchema.index({ enterpriseId: 1, inchargeId: 1 });
ProductionOrderSchema.index({ enterpriseId: 1, variantId: 1 });

export const MOVE_KINDS = ['production_in', 'adjust_in', 'adjust_out', 'transfer', 'dispatch'] as const;
export type MoveKind = (typeof MOVE_KINDS)[number];

@Schema({ _id: true, toJSON: baseOptions.toJSON })
export class MoveLine {
  _id: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) variantId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) productId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) itemId: Types.ObjectId;
  @Prop() name: string;
  @Prop() unit: string;
  @Prop({ required: true }) qty: number;
  /** dispatches: the sales order line */
  @Prop({ type: Types.ObjectId, default: null }) salesLineId?: Types.ObjectId | null;
  /** adjust_in: the price it comes in at (null = the store's average) */
  @Prop({ type: Number, default: null }) price?: number | null;
  /** set on approval: the cost per piece it moved at */
  @Prop({ type: Number, default: null }) unitCost?: number | null;
}
export const MoveLineSchema = SchemaFactory.createForClass(MoveLine);

/**
 * Every change to product stock is one of these, and only changes stock once someone other than the requester approves:
 * finished pieces in from production, corrections in or out, moves between stores, and dispatches to customers.
 */
@Schema({ collection: 'product_stock_moves', ...baseOptions })
export class ProductStockMove {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true }) number: number;
  @Prop({ enum: MOVE_KINDS, required: true }) kind: MoveKind;
  @Prop({ type: [MoveLineSchema], default: [] }) lines: MoveLine[];
  /** the store the stock changes in (for a transfer: where it leaves) */
  @Prop({ type: Types.ObjectId, required: true }) storeId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, default: null }) toStoreId?: Types.ObjectId | null;
  @Prop({ type: Types.ObjectId, default: null }) plantId?: Types.ObjectId | null;
  @Prop({ type: Types.ObjectId, default: null, index: true }) productionOrderId?: Types.ObjectId | null;
  @Prop({ type: Types.ObjectId, default: null, index: true }) salesOrderId?: Types.ObjectId | null;
  /** production order label / sales order number + customer, for lists */
  @Prop() refLabel?: string;
  @Prop() reason?: string;
  /** dispatches */
  @Prop() vehicle?: string;
  @Prop() challanNo?: string;
  @Prop({ enum: ['pending', 'approved', 'rejected', 'cancelled'], default: 'pending' }) status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  @Prop({ type: Types.ObjectId, required: true }) requestedBy: Types.ObjectId;
  @Prop({ type: Types.ObjectId }) decidedBy?: Types.ObjectId;
  @Prop() decidedAt?: Date;
  @Prop() rejectionReason?: string;
  /** stock value change when approved (+ in, - out; 0 for a transfer) */
  @Prop({ default: 0 }) valueImpact: number;
  @Prop({ type: Types.ObjectId }) cancelledBy?: Types.ObjectId;
  @Prop() cancelledAt?: Date;
  @Prop({ type: [HistoryEntrySchema], default: [] }) history: any[];
}
export const ProductStockMoveSchema = SchemaFactory.createForClass(ProductStockMove);
ProductStockMoveSchema.index({ enterpriseId: 1, number: 1 }, { unique: true });
ProductStockMoveSchema.index({ enterpriseId: 1, status: 1, createdAt: -1 });

@Schema({ collection: 'customers', ...baseOptions })
export class Customer {
  @Prop({ type: Types.ObjectId, required: true, index: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true, trim: true }) name: string;
  @Prop({ trim: true }) contactName?: string;
  @Prop({ trim: true }) phone?: string;
  @Prop({ trim: true }) email?: string;
  @Prop({ trim: true }) gstin?: string;
  @Prop() billingAddress?: string;
  @Prop() shippingAddress?: string;
  /** decides intra- or inter-state GST against the company's own state */
  @Prop({ trim: true }) state?: string;
  @Prop() notes?: string;
  @Prop({ default: true }) active: boolean;
}
export const CustomerSchema = SchemaFactory.createForClass(Customer);
CustomerSchema.index({ enterpriseId: 1, name: 1 }, { unique: true });

@Schema({ _id: true, toJSON: baseOptions.toJSON })
export class SalesLine {
  _id: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) variantId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) productId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) itemId: Types.ObjectId;
  @Prop({ required: true }) description: string;
  @Prop() unit?: string;
  @Prop() hsn?: string;
  @Prop({ required: true }) qty: number;
  @Prop({ required: true }) unitPrice: number;
  @Prop({ required: true }) taxPercent: number;
  @Prop({ default: 0 }) lineTotal: number;
  @Prop({ default: 0 }) taxAmount: number;
  /** approved dispatches */
  @Prop({ default: 0 }) dispatchedQty: number;
  /** cost of the pieces dispatched (cost of goods sold) */
  @Prop({ default: 0 }) dispatchedCost: number;
}
export const SalesLineSchema = SchemaFactory.createForClass(SalesLine);

export const SALES_STATUSES = ['draft', 'confirmed', 'partly_dispatched', 'dispatched', 'closed', 'cancelled'] as const;
export type SalesStatus = (typeof SALES_STATUSES)[number];

@Schema({ collection: 'sales_orders', ...baseOptions })
export class SalesOrder {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true }) number: number;
  @Prop({ type: Types.ObjectId, required: true }) customerId: Types.ObjectId;
  @Prop({ required: true }) customerName: string;
  @Prop() customerGstin?: string;
  @Prop() billingAddress?: string;
  @Prop() shippingAddress?: string;
  @Prop() customerContact?: string;
  @Prop({ required: true }) orderDate: string;
  @Prop() expectedDate?: string;
  @Prop() customerRef?: string;
  @Prop({ enum: ['intra_state', 'inter_state'], default: 'intra_state' }) taxTreatment: 'intra_state' | 'inter_state';
  @Prop({ type: [SalesLineSchema], default: [] }) lines: SalesLine[];
  @Prop({ default: 0 }) subtotal: number;
  @Prop({ default: 0 }) totalTax: number;
  @Prop({ default: 0 }) totalAmount: number;
  @Prop({ enum: SALES_STATUSES, default: 'draft' }) status: SalesStatus;
  @Prop() notes?: string;
  @Prop({ type: Types.ObjectId }) createdBy?: Types.ObjectId;
  @Prop({ type: Types.ObjectId }) confirmedBy?: Types.ObjectId;
  @Prop() confirmedAt?: Date;
  @Prop({ type: [HistoryEntrySchema], default: [] }) history: any[];
}
export const SalesOrderSchema = SchemaFactory.createForClass(SalesOrder);
SalesOrderSchema.index({ enterpriseId: 1, number: 1 }, { unique: true });
SalesOrderSchema.index({ enterpriseId: 1, status: 1, createdAt: -1 });
SalesOrderSchema.index({ enterpriseId: 1, customerId: 1 });

export const prdNo = (n: number) => `PRD-${String(n).padStart(4, '0')}`;
export const soNo = (n: number) => `SO-${String(n).padStart(4, '0')}`;
export const mvNo = (n: number) => `PSM-${String(n).padStart(4, '0')}`;

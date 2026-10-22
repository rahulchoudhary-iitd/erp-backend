import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Types } from 'mongoose';
import { baseOptions } from '../common/db/schema-utils';
import { HistoryEntry, HistoryEntrySchema } from '../common/history';

/**
 * Execution (construction-site) inventory. Deliberately separate from the costed furniture inventory:
 * quantities only, one central store plus a stock balance per site (project), and every request line is
 * fulfilled through up to four channels - the store, other sites, a local purchase, or a vendor purchase.
 */

@Schema({ collection: 'exec_items', ...baseOptions })
export class ExecItem {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true, trim: true }) name: string;
  @Prop({ required: true, trim: true }) unit: string;
  @Prop({ trim: true }) group?: string;
  @Prop({ default: 0 }) storeQty: number;
  @Prop({ type: Number, default: null }) reorderLevel?: number | null;
  @Prop({ default: true }) active: boolean;
}
export const ExecItemSchema = SchemaFactory.createForClass(ExecItem);
ExecItemSchema.index({ enterpriseId: 1, name: 1 }, { unique: true });

@Schema({ collection: 'exec_vendors', ...baseOptions })
export class ExecVendor {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true, trim: true }) name: string;
  @Prop() phone?: string;
  @Prop({ default: true }) active: boolean;
}
export const ExecVendorSchema = SchemaFactory.createForClass(ExecVendor);
ExecVendorSchema.index({ enterpriseId: 1, name: 1 }, { unique: true });

/** A project that is run as a site: who supervises it and who manages it. */
@Schema({ collection: 'exec_sites', ...baseOptions })
export class ExecSite {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) projectId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, default: null }) supervisorId?: Types.ObjectId | null;
  @Prop({ type: Types.ObjectId, default: null }) managerId?: Types.ObjectId | null;
}
export const ExecSiteSchema = SchemaFactory.createForClass(ExecSite);
ExecSiteSchema.index({ enterpriseId: 1, projectId: 1 }, { unique: true });

/** Material currently held at a site. */
@Schema({ collection: 'exec_site_stock', ...baseOptions })
export class ExecSiteStock {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) projectId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) itemId: Types.ObjectId;
  @Prop({ default: 0 }) qty: number;
}
export const ExecSiteStockSchema = SchemaFactory.createForClass(ExecSiteStock);
ExecSiteStockSchema.index({ enterpriseId: 1, projectId: 1, itemId: 1 }, { unique: true });

@Schema({ _id: false })
export class SiteSource {
  @Prop({ type: Types.ObjectId, required: true }) siteId: Types.ObjectId;
  @Prop() siteName?: string;
  @Prop({ required: true }) qty: number;
}
@Schema({ _id: false })
export class Allocation {
  @Prop({ default: 0 }) fromStore: number;
  @Prop({ default: 0 }) localPurchase: number;
  @Prop({ default: 0 }) purchase: number;
  @Prop({ type: Types.ObjectId, default: null }) vendorId?: Types.ObjectId | null;
  @Prop() vendorName?: string;
  @Prop({ type: [SiteSource], default: [] }) siteToSite: SiteSource[];
}
@Schema({ _id: false })
export class Attachment {
  @Prop({ required: true }) key: string;
  @Prop({ required: true }) name: string;
}

@Schema({ _id: true, toJSON: baseOptions.toJSON })
export class ExecRequestLine {
  _id: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) itemId: Types.ObjectId;
  @Prop({ required: true }) itemName: string;
  @Prop({ required: true }) unit: string;
  @Prop({ required: true }) qty: number;
  @Prop() notes?: string;
  @Prop({ type: Attachment, default: null }) image?: Attachment | null;
  @Prop({ enum: ['created', 'approved', 'rejected', 'cancelled', 'received'], default: 'created' }) status: 'created' | 'approved' | 'rejected' | 'cancelled' | 'received';
  @Prop({ type: Allocation, default: null }) allocation?: Allocation | null;
  @Prop({ type: Types.ObjectId }) processedBy?: Types.ObjectId;
  @Prop() processedAt?: Date;
  @Prop() rejectionReason?: string;
  @Prop({ type: Types.ObjectId }) cancelledBy?: Types.ObjectId;
  @Prop() cancelledAt?: Date;
}
const ExecRequestLineSchema = SchemaFactory.createForClass(ExecRequestLine);

@Schema({ collection: 'exec_requests', ...baseOptions })
export class ExecRequest {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true }) number: number;
  @Prop({ type: Types.ObjectId, required: true }) projectId: Types.ObjectId;
  @Prop() projectName?: string;
  @Prop({ type: Types.ObjectId, required: true }) requestedBy: Types.ObjectId;
  @Prop({ type: [ExecRequestLineSchema], default: [] }) lines: ExecRequestLine[];
  /** every step of the request's life, oldest first */
  @Prop({ type: [HistoryEntrySchema], default: [] }) history: HistoryEntry[];
}
export const ExecRequestSchema = SchemaFactory.createForClass(ExecRequest);
ExecRequestSchema.index({ enterpriseId: 1, number: 1 }, { unique: true });
ExecRequestSchema.index({ enterpriseId: 1, projectId: 1 });

@Schema({ _id: false })
export class ReceiptEntry {
  @Prop({ default: () => new Date() }) at: Date;
  @Prop({ required: true }) qty: number;
  @Prop({ type: Types.ObjectId }) by?: Types.ObjectId;
  @Prop() byName?: string;
}

/** One channel through which part of a request line is fulfilled. */
@Schema({ collection: 'exec_fulfilments', ...baseOptions })
export class ExecFulfilment {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) requestId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) lineId: Types.ObjectId;
  @Prop({ required: true }) requestNumber: number;
  @Prop({ type: Types.ObjectId, required: true }) projectId: Types.ObjectId;
  @Prop() projectName?: string;
  @Prop({ type: Types.ObjectId, required: true }) itemId: Types.ObjectId;
  @Prop({ required: true }) itemName: string;
  @Prop({ required: true }) unit: string;
  @Prop({ enum: ['store', 'site', 'local', 'purchase'], required: true }) kind: 'store' | 'site' | 'local' | 'purchase';
  @Prop({ type: Types.ObjectId, default: null }) fromSiteId?: Types.ObjectId | null;
  @Prop() fromSiteName?: string;
  @Prop({ required: true }) qty: number;
  @Prop({ default: 0 }) received: number;
  @Prop({ type: [ReceiptEntry], default: [] }) receipts: ReceiptEntry[];
  @Prop({ enum: ['created', 'dispatched', 'received', 'cancelled'], default: 'created' }) status: 'created' | 'dispatched' | 'received' | 'cancelled';
  @Prop({ type: Types.ObjectId, default: null }) purchaseId?: Types.ObjectId | null;
  @Prop({ type: Types.ObjectId }) dispatchedBy?: Types.ObjectId;
  @Prop() dispatchedAt?: Date;
  @Prop({ type: Types.ObjectId }) receivedBy?: Types.ObjectId;
  @Prop() receivedAt?: Date;
  @Prop({ type: [HistoryEntrySchema], default: [] }) history: HistoryEntry[];
}
export const ExecFulfilmentSchema = SchemaFactory.createForClass(ExecFulfilment);
ExecFulfilmentSchema.index({ enterpriseId: 1, requestId: 1, lineId: 1 });

@Schema({ _id: true, toJSON: baseOptions.toJSON })
export class PriceQuote {
  _id: Types.ObjectId;
  @Prop({ type: Types.ObjectId }) userId?: Types.ObjectId;
  @Prop() userName?: string;
  @Prop({ required: true }) vendorName: string;
  @Prop({ required: true }) price: number;
  @Prop({ default: () => new Date() }) at: Date;
}
const PriceQuoteSchema = SchemaFactory.createForClass(PriceQuote);

@Schema({ collection: 'exec_purchases', ...baseOptions })
export class ExecPurchase {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true }) number: number;
  /** store: restocks the central store; site: bought for a specific request and delivered to that site */
  @Prop({ enum: ['store', 'site'], required: true }) type: 'store' | 'site';
  @Prop({ type: Types.ObjectId, required: true }) itemId: Types.ObjectId;
  @Prop({ required: true }) itemName: string;
  @Prop({ required: true }) unit: string;
  @Prop({ required: true }) qty: number;
  @Prop({ type: Types.ObjectId, required: true }) requestedBy: Types.ObjectId;
  @Prop({ type: Types.ObjectId, default: null }) projectId?: Types.ObjectId | null;
  @Prop() projectName?: string;
  @Prop({ type: Types.ObjectId, default: null }) requestId?: Types.ObjectId | null;
  @Prop() requestNumber?: number;
  @Prop({ type: Types.ObjectId, default: null }) vendorId?: Types.ObjectId | null;
  @Prop() vendorName?: string;
  @Prop({ type: [PriceQuoteSchema], default: [] }) quotes: PriceQuote[];
  @Prop({ enum: ['created', 'quoted', 'approved', 'declined', 'received'], default: 'created' }) status: 'created' | 'quoted' | 'approved' | 'declined' | 'received';
  @Prop({ type: Types.ObjectId }) decidedBy?: Types.ObjectId;
  @Prop() decidedAt?: Date;
  @Prop({ type: Types.ObjectId }) receivedBy?: Types.ObjectId;
  @Prop() receivedAt?: Date;
  @Prop({ type: [{ key: String, name: String, uploadedBy: Types.ObjectId, at: Date, _id: false }], default: [] }) invoices: Array<{ key: string; name: string; uploadedBy?: Types.ObjectId; at?: Date }>;
  @Prop({ type: [HistoryEntrySchema], default: [] }) history: HistoryEntry[];
}
export const ExecPurchaseSchema = SchemaFactory.createForClass(ExecPurchase);
ExecPurchaseSchema.index({ enterpriseId: 1, number: 1 }, { unique: true });

@Schema({ collection: 'exec_returns', ...baseOptions })
export class ExecReturn {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true }) number: number;
  @Prop({ type: Types.ObjectId, required: true }) projectId: Types.ObjectId;
  @Prop() projectName?: string;
  @Prop({ type: Types.ObjectId, required: true }) itemId: Types.ObjectId;
  @Prop({ required: true }) itemName: string;
  @Prop({ required: true }) unit: string;
  @Prop({ required: true }) qty: number;
  @Prop() reason?: string;
  @Prop({ type: Types.ObjectId, required: true }) requestedBy: Types.ObjectId;
  /** approved_store goes back to the central store, approved_vendor goes back to the vendor */
  @Prop({ enum: ['created', 'approved_store', 'approved_vendor', 'received', 'rejected', 'cancelled'], default: 'created' }) status: 'created' | 'approved_store' | 'approved_vendor' | 'received' | 'rejected' | 'cancelled';
  @Prop() finalQty?: number;
  @Prop({ enum: ['store', 'vendor'] }) returnedTo?: 'store' | 'vendor';
  @Prop({ type: Types.ObjectId }) processedBy?: Types.ObjectId;
  @Prop() processedAt?: Date;
  /** who decided (approved / rejected) and when, kept apart from who finally received it */
  @Prop({ type: Types.ObjectId }) decidedBy?: Types.ObjectId;
  @Prop() decidedAt?: Date;
  @Prop({ type: Types.ObjectId }) receivedBy?: Types.ObjectId;
  @Prop() receivedAt?: Date;
  @Prop({ type: Types.ObjectId }) cancelledBy?: Types.ObjectId;
  @Prop() cancelledAt?: Date;
  @Prop({ type: [HistoryEntrySchema], default: [] }) history: HistoryEntry[];
}
export const ExecReturnSchema = SchemaFactory.createForClass(ExecReturn);
ExecReturnSchema.index({ enterpriseId: 1, number: 1 }, { unique: true });


/**
 * Append-only trail of every change to execution stock - the central store and each site - so the Transactions
 * screens can answer "where did it come from / where did it go". Quantities only, like the rest of execution.
 */
@Schema({ collection: 'exec_stock_txns', ...baseOptions, timestamps: { createdAt: true, updatedAt: false } })
export class ExecStockTxn {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ enum: ['store', 'site'], required: true }) scope: 'store' | 'site';
  @Prop({ type: Types.ObjectId, default: null }) projectId?: Types.ObjectId | null;
  @Prop({ type: Types.ObjectId, required: true }) itemId: Types.ObjectId;
  /** opening, adjustment, purchase_receipt, issued_to_site, receipt_from_store, lent_to_site, borrowed_from_site, local_purchase, vendor_purchase, return_out, return_in */
  @Prop({ required: true }) type: string;
  @Prop({ required: true }) qtyDelta: number;
  /** what the store / site held right after this entry */
  @Prop({ required: true }) runningQty: number;
  @Prop() refType?: string;
  @Prop({ type: Types.ObjectId }) refId?: Types.ObjectId;
  /** human number of the source document (request #12, purchase #3 ...) */
  @Prop() refNumber?: number;
  /** the other end of the movement: "Main store", a site or vendor name */
  @Prop() counterparty?: string;
  @Prop({ type: Types.ObjectId }) by?: Types.ObjectId;
  @Prop() byName?: string;
  @Prop() note?: string;
}
export const ExecStockTxnSchema = SchemaFactory.createForClass(ExecStockTxn);
ExecStockTxnSchema.index({ enterpriseId: 1, scope: 1, projectId: 1, createdAt: -1 });
ExecStockTxnSchema.index({ enterpriseId: 1, itemId: 1, createdAt: -1 });

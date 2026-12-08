import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Types } from 'mongoose';
import { eq } from '../common/db/objectid';
import { baseOptions } from '../common/db/schema-utils';
import { HistoryEntry, HistoryEntrySchema } from '../common/history';

/**
 * Execution (construction-site) inventory, separate from the furniture inventory: one central store plus a stock
 * balance per site (project). Every request line is fulfilled through up to four channels - the store, other sites,
 * a local purchase, or a vendor purchase order. Stock carries a value (weighted average cost) at the store and at each
 * site, and every movement into or out of a site writes the project's cost ledger (ExecCostEntry).
 */

@Schema({ collection: 'exec_items', ...baseOptions })
export class ExecItem {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true, trim: true }) name: string;
  @Prop({ required: true, trim: true }) unit: string;
  @Prop({ trim: true }) group?: string;
  @Prop({ default: 0 }) storeQty: number;
  /** total value of the store quantity; average cost = storeValue / storeQty */
  @Prop({ default: 0 }) storeValue: number;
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
  @Prop() gstin?: string;
  @Prop() pan?: string;
  @Prop() address?: string;
  @Prop() email?: string;
  /** contractor = can be given work orders */
  @Prop({ default: false }) contractor: boolean;
  @Prop({ default: true }) active: boolean;
}
export const ExecVendorSchema = SchemaFactory.createForClass(ExecVendor);
ExecVendorSchema.index({ enterpriseId: 1, name: 1 }, { unique: true });

/** A store: holds stock, has one store manager. The procurement manager of a request decides which store provides it. */
@Schema({ collection: 'exec_stores', ...baseOptions })
export class ExecStore {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true, trim: true }) name: string;
  @Prop({ trim: true }) code?: string;
  @Prop({ trim: true }) address?: string;
  @Prop({ type: Types.ObjectId, default: null }) managerId?: Types.ObjectId | null;
  @Prop({ default: true }) active: boolean;
  /** receives opening stock and anything that arrives without a store named (the first store) */
  @Prop({ default: false }) isDefault: boolean;
}
export const ExecStoreSchema = SchemaFactory.createForClass(ExecStore);
ExecStoreSchema.index({ enterpriseId: 1, name: 1 }, { unique: true });

/** What one store holds of one item. ExecItem.storeQty / storeValue stay the totals across all stores. */
@Schema({ collection: 'exec_store_stock', ...baseOptions })
export class ExecStoreStock {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) storeId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) itemId: Types.ObjectId;
  @Prop({ default: 0 }) qty: number;
  @Prop({ default: 0 }) value: number;
}
export const ExecStoreStockSchema = SchemaFactory.createForClass(ExecStoreStock);
ExecStoreStockSchema.index({ enterpriseId: 1, storeId: 1, itemId: 1 }, { unique: true });
ExecStoreStockSchema.index({ enterpriseId: 1, itemId: 1 });

/** A project that is run as a site: who supervises it (one or more people), who manages it (level 1) and who procures for it (level 2). */
@Schema({ collection: 'exec_sites', ...baseOptions })
export class ExecSite {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) projectId: Types.ObjectId;
  /** the site supervisors: any of them raises the site's requests and returns, dispatches from it and receives what arrives */
  @Prop({ type: [Types.ObjectId], default: [] }) supervisorIds: Types.ObjectId[];
  @Prop({ type: Types.ObjectId, default: null }) managerId?: Types.ObjectId | null;
  /** level 2: approves the site's requests and decides how, and from which store, they are provided */
  @Prop({ type: Types.ObjectId, default: null }) procurementManagerId?: Types.ObjectId | null;
}
export const ExecSiteSchema = SchemaFactory.createForClass(ExecSite);
ExecSiteSchema.index({ enterpriseId: 1, projectId: 1 }, { unique: true });

/** Is this person one of the site's supervisors? */
export const supervises = (site: { supervisorIds?: unknown[] | null } | null | undefined, userId: unknown) => (site?.supervisorIds ?? []).some((x) => eq(x, userId));

/** Material currently held at a site. */
@Schema({ collection: 'exec_site_stock', ...baseOptions })
export class ExecSiteStock {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) projectId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) itemId: Types.ObjectId;
  @Prop({ default: 0 }) qty: number;
  /** total value of what the site holds (loaned-in items included at their loan cost); average = value / qty */
  @Prop({ default: 0 }) value: number;
}
export const ExecSiteStockSchema = SchemaFactory.createForClass(ExecSiteStock);
ExecSiteStockSchema.index({ enterpriseId: 1, projectId: 1, itemId: 1 }, { unique: true });

@Schema({ _id: false })
export class SiteSource {
  @Prop({ type: Types.ObjectId, required: true }) siteId: Types.ObjectId;
  @Prop() siteName?: string;
  @Prop({ required: true }) qty: number;
  @Prop({ enum: ['permanent', 'loan'], default: 'permanent' }) transferType?: 'permanent' | 'loan';
}
@Schema({ _id: false })
export class Allocation {
  @Prop({ default: 0 }) fromStore: number;
  @Prop({ default: 0 }) localPurchase: number;
  @Prop({ default: 0 }) purchase: number;
  @Prop({ type: Types.ObjectId, default: null }) vendorId?: Types.ObjectId | null;
  @Prop() vendorName?: string;
  @Prop({ type: Types.ObjectId, default: null }) poId?: Types.ObjectId | null;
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
  /**
   * created = awaiting the site's project manager (level 1); pm_approved = awaiting procurement (level 2), who also
   * decides how it is provided; approved = allocated to its channels; received = every channel delivered.
   */
  @Prop({ enum: ['created', 'pm_approved', 'approved', 'rejected', 'cancelled', 'received'], default: 'created' }) status: 'created' | 'pm_approved' | 'approved' | 'rejected' | 'cancelled' | 'received';
  /** BOQ position when the line was raised: shown to both approvers, flagged above the settings' percentage */
  @Prop({ type: Object, default: null }) boq?: { boqQty: number; usedBefore: number; usagePercent: number; flagged: boolean } | null;
  @Prop({ type: Number, default: null }) pmQty?: number | null;
  @Prop({ type: Types.ObjectId }) pmApprovedBy?: Types.ObjectId;
  @Prop() pmApprovedAt?: Date;
  @Prop() pmNote?: string;
  @Prop() lastReminderAt?: Date;
  /** approved quantity procurement decided not to provide after all (e.g. a vendor never delivered) */
  @Prop({ default: 0 }) shortClosedQty: number;
  @Prop() shortClosedReason?: string;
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

/** A comment on a site request. Replies hang off the top-level comment they answer (one level of threading). */
@Schema({ collection: 'exec_request_comments', ...baseOptions })
export class ExecRequestComment {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true, index: true }) requestId: Types.ObjectId;
  /** the top-level comment this is a reply to; empty for a top-level comment */
  @Prop({ type: Types.ObjectId, default: null }) parentId?: Types.ObjectId | null;
  /** who the reply is aimed at (the author of the comment or reply it answers) */
  @Prop() replyToName?: string;
  @Prop({ type: Types.ObjectId, required: true }) authorId: Types.ObjectId;
  @Prop() authorName?: string;
  @Prop({ required: true }) body: string;
}
export const ExecRequestCommentSchema = SchemaFactory.createForClass(ExecRequestComment);
ExecRequestCommentSchema.index({ enterpriseId: 1, requestId: 1, createdAt: 1 });

/** The procurement manager asking a store's manager whether an item of a request is available in that store. */
@Schema({ collection: 'exec_store_queries', ...baseOptions })
export class ExecStoreQuery {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true, index: true }) requestId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) lineId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) itemId: Types.ObjectId;
  @Prop() itemName?: string;
  @Prop() unit?: string;
  /** the quantity the request line needs, as it stood when asked */
  @Prop() qtyNeeded?: number;
  @Prop({ type: Types.ObjectId, required: true }) storeId: Types.ObjectId;
  @Prop() storeName?: string;
  @Prop({ type: Types.ObjectId, required: true }) askedBy: Types.ObjectId;
  @Prop() askedByName?: string;
  @Prop() note?: string;
  @Prop({ enum: ['open', 'answered'], default: 'open' }) status: 'open' | 'answered';
  @Prop({ enum: ['available', 'partial', 'unavailable'] }) answer?: 'available' | 'partial' | 'unavailable';
  @Prop() answerQty?: number;
  @Prop() answerNote?: string;
  @Prop({ type: Types.ObjectId }) answeredBy?: Types.ObjectId;
  @Prop() answeredByName?: string;
  @Prop() answeredAt?: Date;
}
export const ExecStoreQuerySchema = SchemaFactory.createForClass(ExecStoreQuery);
ExecStoreQuerySchema.index({ enterpriseId: 1, requestId: 1, createdAt: 1 });
ExecStoreQuerySchema.index({ enterpriseId: 1, storeId: 1, status: 1 });

@Schema({ _id: false })
export class ReceiptEntry {
  @Prop({ default: () => new Date() }) at: Date;
  @Prop({ required: true }) qty: number;
  @Prop({ type: Types.ObjectId }) by?: Types.ObjectId;
  @Prop() byName?: string;
  /** cost booked to the receiving project for this receipt */
  @Prop({ default: 0 }) unitCost: number;
  @Prop({ default: 0 }) amount: number;
  /** local purchase bill / delivery challan (GRN) */
  @Prop({ type: Attachment, default: null }) bill?: Attachment | null;
  @Prop() challanNo?: string;
  @Prop({ type: Attachment, default: null }) challan?: Attachment | null;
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
  /** store channel: the store procurement chose to provide it */
  @Prop({ type: Types.ObjectId, default: null }) storeId?: Types.ObjectId | null;
  @Prop() storeName?: string;
  @Prop({ required: true }) qty: number;
  @Prop({ default: 0 }) received: number;
  @Prop({ type: [ReceiptEntry], default: [] }) receipts: ReceiptEntry[];
  /** awaiting_provider = a site-to-site transfer waiting for the providing site's project manager */
  @Prop({ enum: ['awaiting_provider', 'created', 'dispatched', 'received', 'cancelled'], default: 'created' }) status: 'awaiting_provider' | 'created' | 'dispatched' | 'received' | 'cancelled';
  @Prop({ type: String, enum: ['permanent', 'loan', null], default: null }) transferType?: 'permanent' | 'loan' | null;
  @Prop({ type: Types.ObjectId }) providerDecidedBy?: Types.ObjectId;
  @Prop() providerDecidedAt?: Date;
  @Prop() providerNote?: string;
  @Prop({ type: Types.ObjectId, default: null }) purchaseId?: Types.ObjectId | null;
  @Prop({ type: Types.ObjectId, default: null }) poId?: Types.ObjectId | null;
  @Prop({ type: Types.ObjectId, default: null }) poLineId?: Types.ObjectId | null;
  /** quantity closed as never going to arrive (e.g. its PO line was closed) */
  @Prop({ default: 0 }) closedQty: number;
  @Prop() lastReminderAt?: Date;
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
  /** type=store: the store that receives it */
  @Prop({ type: Types.ObjectId, default: null }) storeId?: Types.ObjectId | null;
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
  /** returnedTo=store: the store procurement chose to take it back */
  @Prop({ type: Types.ObjectId, default: null }) storeId?: Types.ObjectId | null;
  @Prop() storeName?: string;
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
  /** scope=store: which store */
  @Prop({ type: Types.ObjectId, default: null }) storeId?: Types.ObjectId | null;
  @Prop({ type: Types.ObjectId, required: true }) itemId: Types.ObjectId;
  /** opening, adjustment, purchase_receipt, issued_to_site, receipt_from_store, lent_to_site, borrowed_from_site, local_purchase, vendor_purchase, return_out, return_in */
  @Prop({ required: true }) type: string;
  @Prop({ required: true }) qtyDelta: number;
  /** what the store / site held right after this entry */
  @Prop({ required: true }) runningQty: number;
  /** cost per unit this movement was valued at, and the change in stock value it made */
  @Prop({ default: 0 }) unitCost: number;
  @Prop({ default: 0 }) valueDelta: number;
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


// ======================================================================== settings, BOQ, cost, loans, POs, WOs

@Schema({ collection: 'exec_settings', ...baseOptions })
export class ExecSettings {
  @Prop({ type: Types.ObjectId, required: true, unique: true }) enterpriseId: Types.ObjectId;
  /** flag a request line to its approvers when it takes the item's BOQ usage to this percentage or more */
  @Prop({ default: 90 }) flagPercent: number;
  /** remind approvers about requests / POs / work orders waiting longer than this many days (0 = off) */
  @Prop({ default: 2 }) reminderDays: number;
  /** let supervisors raise material requests for a site whose BOQ is not approved yet (then nothing is checked against a BOQ) */
  @Prop({ default: false }) allowRequestsWithoutBoq: boolean;
}
export const ExecSettingsSchema = SchemaFactory.createForClass(ExecSettings);

export type BoqKind = 'material' | 'labour' | 'work' | 'equipment' | 'other';
export const BOQ_KINDS: BoqKind[] = ['material', 'labour', 'work', 'equipment', 'other'];

/** One BOQ line: a catalog item (material - this limits requests) or another cost (labour, work... - limits work orders). */
@Schema({ _id: true, toJSON: baseOptions.toJSON })
export class BoqLine {
  _id: Types.ObjectId;
  @Prop({ enum: BOQ_KINDS, required: true }) kind: BoqKind;
  @Prop({ type: Types.ObjectId, default: null }) itemId?: Types.ObjectId | null;
  @Prop({ required: true, trim: true }) description: string;
  @Prop({ required: true }) unit: string;
  @Prop({ required: true }) qty: number;
  @Prop({ required: true }) rate: number;
  @Prop({ required: true }) amount: number;
}
export const BoqLineSchema = SchemaFactory.createForClass(BoqLine);

/** Bill of quantities of an execution project: prepared, approved, then changed only through approved change requests. */
@Schema({ collection: 'exec_boqs', ...baseOptions })
export class ExecBoq {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) projectId: Types.ObjectId;
  @Prop() projectName?: string;
  /** draft and rejected are editable; submitted waits for approval; approved is live and locked */
  @Prop({ enum: ['draft', 'submitted', 'approved', 'rejected'], default: 'draft' }) status: 'draft' | 'submitted' | 'approved' | 'rejected';
  /** number of approved versions (1 = first approval, +1 per approved change) */
  @Prop({ default: 0 }) version: number;
  @Prop({ type: [BoqLineSchema], default: [] }) lines: BoqLine[];
  @Prop({ default: 0 }) totalAmount: number;
  /** overrides the enterprise's flag percentage for this project */
  @Prop({ type: Number, default: null }) flagPercent?: number | null;
  @Prop({ type: Types.ObjectId }) preparedBy?: Types.ObjectId;
  @Prop() submittedAt?: Date;
  @Prop({ type: Types.ObjectId }) approvedBy?: Types.ObjectId;
  @Prop() approvedAt?: Date;
  @Prop() rejectionReason?: string;
  @Prop() lastReminderAt?: Date;
  @Prop({ type: [HistoryEntrySchema], default: [] }) history: HistoryEntry[];
}
export const ExecBoqSchema = SchemaFactory.createForClass(ExecBoq);
ExecBoqSchema.index({ enterpriseId: 1, projectId: 1 }, { unique: true });

/** A reusable list of BOQ lines ("2BHK interior"), applied to a site's BOQ draft; quantities can be scaled when applying. */
@Schema({ collection: 'exec_boq_templates', ...baseOptions })
export class ExecBoqTemplate {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true, trim: true }) name: string;
  @Prop({ trim: true }) description?: string;
  @Prop({ type: [BoqLineSchema], default: [] }) lines: BoqLine[];
  @Prop({ default: 0 }) totalAmount: number;
  @Prop() sourceProjectName?: string;
  @Prop({ type: Types.ObjectId }) createdBy?: Types.ObjectId;
  @Prop({ type: Types.ObjectId }) updatedBy?: Types.ObjectId;
}
export const ExecBoqTemplateSchema = SchemaFactory.createForClass(ExecBoqTemplate);
ExecBoqTemplateSchema.index({ enterpriseId: 1, name: 1 }, { unique: true, collation: { locale: 'en', strength: 2 } });

@Schema({ _id: false })
export class BoqChangeOp {
  @Prop({ enum: ['add', 'update', 'remove'], required: true }) op: 'add' | 'update' | 'remove';
  @Prop({ type: Types.ObjectId, default: null }) lineId?: Types.ObjectId | null;
  @Prop({ enum: BOQ_KINDS }) kind?: BoqKind;
  @Prop({ type: Types.ObjectId, default: null }) itemId?: Types.ObjectId | null;
  @Prop() description?: string;
  @Prop() unit?: string;
  @Prop() qty?: number;
  @Prop() rate?: number;
  /** the line as it was, for the change's record */
  @Prop({ type: Object, default: null }) before?: Record<string, any> | null;
}

@Schema({ collection: 'exec_boq_changes', ...baseOptions })
export class ExecBoqChange {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true }) number: number;
  @Prop({ type: Types.ObjectId, required: true }) boqId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) projectId: Types.ObjectId;
  @Prop() projectName?: string;
  @Prop({ type: [SchemaFactory.createForClass(BoqChangeOp)], default: [] }) ops: BoqChangeOp[];
  @Prop({ required: true }) reason: string;
  @Prop({ enum: ['pending', 'approved', 'rejected', 'cancelled'], default: 'pending' }) status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  @Prop({ type: Types.ObjectId, required: true }) requestedBy: Types.ObjectId;
  @Prop({ type: Types.ObjectId }) decidedBy?: Types.ObjectId;
  @Prop() decidedAt?: Date;
  @Prop() decisionNote?: string;
  /** change in the BOQ total this request makes */
  @Prop({ default: 0 }) amountDelta: number;
  @Prop() lastReminderAt?: Date;
  @Prop({ type: [HistoryEntrySchema], default: [] }) history: HistoryEntry[];
}
export const ExecBoqChangeSchema = SchemaFactory.createForClass(ExecBoqChange);
ExecBoqChangeSchema.index({ enterpriseId: 1, number: 1 }, { unique: true });
ExecBoqChangeSchema.index({ enterpriseId: 1, projectId: 1, status: 1 });

/**
 * The project's real cost, one row per movement (positive = cost to the project, negative = credit). Material is
 * booked when it is received at the site; work orders as their quantity is executed.
 */
@Schema({ collection: 'exec_cost_entries', ...baseOptions, timestamps: { createdAt: true, updatedAt: false } })
export class ExecCostEntry {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) projectId: Types.ObjectId;
  @Prop({ enum: BOQ_KINDS, required: true }) category: BoqKind;
  /** store_issue, site_transfer_in/out, loan_in/out, loan_return_in/out, local_purchase, vendor_purchase, return_to_store, return_to_vendor, work_order, adjustment */
  @Prop({ required: true }) source: string;
  @Prop({ type: Types.ObjectId, default: null }) itemId?: Types.ObjectId | null;
  @Prop() description?: string;
  @Prop({ default: 0 }) qty: number;
  @Prop({ default: 0 }) unitCost: number;
  @Prop({ required: true }) amount: number;
  @Prop() refType?: string;
  @Prop({ type: Types.ObjectId }) refId?: Types.ObjectId;
  @Prop() refNumber?: number;
  @Prop() counterparty?: string;
  @Prop({ type: Types.ObjectId }) by?: Types.ObjectId;
  @Prop() byName?: string;
  @Prop() note?: string;
}
export const ExecCostEntrySchema = SchemaFactory.createForClass(ExecCostEntry);
ExecCostEntrySchema.index({ enterpriseId: 1, projectId: 1, createdAt: -1 });

/**
 * Material lent from one site to another. Quantity and cost move to the borrower at the lender's average cost on the
 * day it is delivered and stay there while it is out; returns move both back at that same unit cost; whatever is
 * made permanent simply stays (no cost moves again).
 */
@Schema({ collection: 'exec_loans', ...baseOptions })
export class ExecLoan {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true }) number: number;
  @Prop({ type: Types.ObjectId, required: true }) fromProjectId: Types.ObjectId;
  @Prop() fromName?: string;
  @Prop({ type: Types.ObjectId, required: true }) toProjectId: Types.ObjectId;
  @Prop() toName?: string;
  @Prop({ type: Types.ObjectId, required: true }) itemId: Types.ObjectId;
  @Prop() itemName?: string;
  @Prop() unit?: string;
  @Prop({ required: true }) qty: number;
  @Prop({ required: true }) unitCost: number;
  @Prop({ default: 0 }) returnedQty: number;
  @Prop({ default: 0 }) permanentQty: number;
  /** a return on its way back to the lender (raised by the borrower, not yet received) */
  @Prop({ default: 0 }) returningQty: number;
  @Prop({ type: Object, default: null }) permanentRequest?: { qty: number; requestedBy: Types.ObjectId; requestedAt: Date; reason?: string; providerApprovedBy?: Types.ObjectId; providerApprovedAt?: Date; procurementApprovedBy?: Types.ObjectId; procurementApprovedAt?: Date } | null;
  @Prop({ enum: ['open', 'closed'], default: 'open' }) status: 'open' | 'closed';
  @Prop({ type: Types.ObjectId }) requestId?: Types.ObjectId;
  @Prop() requestNumber?: number;
  @Prop({ type: Types.ObjectId }) fulfilmentId?: Types.ObjectId;
  @Prop({ type: [HistoryEntrySchema], default: [] }) history: HistoryEntry[];
}
export const ExecLoanSchema = SchemaFactory.createForClass(ExecLoan);
ExecLoanSchema.index({ enterpriseId: 1, number: 1 }, { unique: true });
ExecLoanSchema.index({ enterpriseId: 1, fromProjectId: 1, status: 1 });
ExecLoanSchema.index({ enterpriseId: 1, toProjectId: 1, status: 1 });

@Schema({ _id: true, toJSON: baseOptions.toJSON })
export class PoLine {
  _id: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) itemId: Types.ObjectId;
  @Prop({ required: true }) itemName: string;
  @Prop({ required: true }) unit: string;
  @Prop({ required: true }) qty: number;
  @Prop({ required: true }) rate: number;
  @Prop({ default: 0 }) gstPercent: number;
  /** qty x rate, before GST - this is what becomes project cost */
  @Prop({ required: true }) amount: number;
  @Prop({ default: 0 }) receivedQty: number;
  @Prop({ default: 0 }) closedQty: number;
  @Prop() closedReason?: string;
  @Prop({ type: Types.ObjectId, default: null }) requestId?: Types.ObjectId | null;
  @Prop({ type: Types.ObjectId, default: null }) requestLineId?: Types.ObjectId | null;
  @Prop() requestNumber?: number;
  @Prop({ type: Types.ObjectId, default: null }) fulfilmentId?: Types.ObjectId | null;
}
export const PoLineSchema = SchemaFactory.createForClass(PoLine);

@Schema({ _id: true, toJSON: baseOptions.toJSON })
export class Grn {
  _id: Types.ObjectId;
  @Prop({ required: true }) number: number;
  @Prop({ default: () => new Date() }) at: Date;
  @Prop({ type: [{ lineId: Types.ObjectId, qty: Number, _id: false }], default: [] }) lines: Array<{ lineId: Types.ObjectId; qty: number }>;
  @Prop() challanNo?: string;
  @Prop({ type: Attachment, default: null }) challan?: Attachment | null;
  @Prop() note?: string;
  @Prop({ type: Types.ObjectId }) by?: Types.ObjectId;
  @Prop() byName?: string;
}
export const GrnSchema = SchemaFactory.createForClass(Grn);

/** Purchase order to a vendor, delivered to the central store or straight to a site. */
@Schema({ collection: 'exec_pos', ...baseOptions })
export class ExecPo {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true }) number: number;
  @Prop({ type: Types.ObjectId, required: true }) vendorId: Types.ObjectId;
  @Prop() vendorName?: string;
  @Prop({ enum: ['store', 'site'], required: true }) deliverTo: 'store' | 'site';
  /** deliverTo=store: the store that receives it */
  @Prop({ type: Types.ObjectId, default: null }) storeId?: Types.ObjectId | null;
  @Prop() storeName?: string;
  @Prop({ type: Types.ObjectId, default: null }) projectId?: Types.ObjectId | null;
  @Prop() projectName?: string;
  @Prop({ type: [PoLineSchema], default: [] }) lines: PoLine[];
  @Prop({ default: 0 }) subtotal: number;
  @Prop({ default: 0 }) gstAmount: number;
  @Prop({ default: 0 }) totalAmount: number;
  @Prop() expectedDate?: string;
  @Prop() terms?: string;
  @Prop() notes?: string;
  /** pending_approval -> approved -> partially_received -> received; closed = done with something closed short */
  @Prop({ enum: ['pending_approval', 'approved', 'partially_received', 'received', 'closed', 'rejected', 'cancelled'], default: 'pending_approval' }) status: string;
  @Prop({ type: Types.ObjectId, required: true }) createdBy: Types.ObjectId;
  @Prop({ type: Types.ObjectId }) approvedBy?: Types.ObjectId;
  @Prop() approvedAt?: Date;
  @Prop() rejectionReason?: string;
  @Prop({ type: [GrnSchema], default: [] }) grns: Grn[];
  @Prop({ type: [Attachment], default: [] }) attachments: Attachment[];
  @Prop() lastReminderAt?: Date;
  @Prop({ type: [HistoryEntrySchema], default: [] }) history: HistoryEntry[];
}
export const ExecPoSchema = SchemaFactory.createForClass(ExecPo);
ExecPoSchema.index({ enterpriseId: 1, number: 1 }, { unique: true });
ExecPoSchema.index({ enterpriseId: 1, status: 1 });

@Schema({ _id: true, toJSON: baseOptions.toJSON })
export class WoLine {
  _id: Types.ObjectId;
  @Prop({ type: Types.ObjectId, default: null }) boqLineId?: Types.ObjectId | null;
  @Prop({ required: true }) description: string;
  @Prop({ required: true }) unit: string;
  @Prop({ required: true }) qty: number;
  @Prop({ required: true }) rate: number;
  @Prop({ required: true }) amount: number;
  /** work done so far - booked to the project's real cost as it is recorded */
  @Prop({ default: 0 }) executedQty: number;
}
export const WoLineSchema = SchemaFactory.createForClass(WoLine);

/** Contract with a contractor for construction work or labour: scope, prices, terms; must be approved. */
@Schema({ collection: 'exec_work_orders', ...baseOptions })
export class ExecWorkOrder {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true }) number: number;
  @Prop({ type: Types.ObjectId, required: true }) projectId: Types.ObjectId;
  @Prop() projectName?: string;
  @Prop({ enum: ['work', 'labour'], default: 'work' }) type: 'work' | 'labour';
  @Prop({ type: Types.ObjectId, required: true }) contractorId: Types.ObjectId;
  @Prop() contractorName?: string;
  @Prop({ required: true, trim: true }) title: string;
  @Prop() scope?: string;
  @Prop({ type: [WoLineSchema], default: [] }) lines: WoLine[];
  @Prop({ default: 0 }) gstPercent: number;
  @Prop({ default: 0 }) subtotal: number;
  @Prop({ default: 0 }) gstAmount: number;
  @Prop({ default: 0 }) totalAmount: number;
  @Prop() startDate?: string;
  @Prop() endDate?: string;
  /** payment terms, retention, advance, penalty / LD, defect liability, safety, termination ... as agreed */
  @Prop({ type: Object, default: {} }) terms: { payment?: string; retentionPercent?: number; advance?: string; penalty?: string; defectLiability?: string; materials?: string; safety?: string; termination?: string; other?: string };
  @Prop({ enum: ['pending_approval', 'approved', 'completed', 'rejected', 'cancelled'], default: 'pending_approval' }) status: string;
  @Prop({ type: Types.ObjectId, required: true }) createdBy: Types.ObjectId;
  @Prop({ type: Types.ObjectId }) approvedBy?: Types.ObjectId;
  @Prop() approvedAt?: Date;
  @Prop() rejectionReason?: string;
  @Prop({ type: [Attachment], default: [] }) attachments: Attachment[];
  @Prop() lastReminderAt?: Date;
  @Prop({ type: [HistoryEntrySchema], default: [] }) history: HistoryEntry[];
}
export const ExecWorkOrderSchema = SchemaFactory.createForClass(ExecWorkOrder);
ExecWorkOrderSchema.index({ enterpriseId: 1, number: 1 }, { unique: true });
ExecWorkOrderSchema.index({ enterpriseId: 1, projectId: 1 });

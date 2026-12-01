import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Types } from 'mongoose';
import { HistoryEntrySchema } from '../common/history';
import { baseOptions } from '../common/db/schema-utils';
import { Attachment } from '../projects/projects.schemas';

@Schema({ collection: 'vendors', ...baseOptions })
export class Vendor {
  @Prop({ type: Types.ObjectId, required: true, index: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true, trim: true }) name: string;
  @Prop() gstNumber?: string;
  @Prop() panNumber?: string;
  @Prop() address?: string;
  @Prop() contactName?: string;
  @Prop() contactPhone?: string;
  @Prop() contactEmail?: string;
  @Prop() bankAccountName?: string;
  @Prop() bankAccountNumber?: string;
  @Prop() bankIfsc?: string;
  @Prop() paymentTerms?: string;
  @Prop({ type: [String], default: [] }) categories: string[];
  @Prop({ default: true }) active: boolean;
  @Prop({ type: Types.ObjectId }) createdBy?: Types.ObjectId;
}
export const VendorSchema = SchemaFactory.createForClass(Vendor);
VendorSchema.index({ enterpriseId: 1, name: 1 }, { unique: true });

@Schema({ _id: false })
export class Allocation {
  @Prop({ required: true }) qty: number;
  /** approved: chosen, can still be changed. locked: already on a purchase order. unapproved: withdrawn. */
  @Prop({ enum: ['approved', 'locked', 'unapproved'], required: true }) status: 'approved' | 'locked' | 'unapproved';
  @Prop({ type: Types.ObjectId }) approvedBy?: Types.ObjectId;
  @Prop() approvedAt?: Date;
  @Prop({ type: Types.ObjectId }) poId?: Types.ObjectId;
}

@Schema({ _id: true, toJSON: baseOptions.toJSON })
export class Quote {
  _id: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) vendorId: Types.ObjectId;
  @Prop() vendorName: string;
  /** GST-inclusive price per unit - what the PO, costing and receipts use */
  @Prop({ required: true }) unitPrice: number;
  /** price before GST and the GST rate, when the quote was entered with GST added on top */
  @Prop() basePrice?: number;
  @Prop() gstPercent?: number;
  @Prop({ required: true }) quantityOffered: number;
  @Prop({ type: Types.ObjectId }) quotedBy?: Types.ObjectId;
  @Prop({ default: () => new Date() }) quotedAt: Date;
  @Prop() validUntil?: string;
  @Prop() leadTimeDays?: number;
  @Prop() notes?: string;
  @Prop({ type: Allocation, default: null }) allocation?: Allocation | null;
  @Prop({ default: false }) cancelled: boolean;
}
const QuoteSchema = SchemaFactory.createForClass(Quote);

@Schema({ _id: true, toJSON: baseOptions.toJSON })
export class PrLine {
  _id: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) itemId: Types.ObjectId;
  @Prop() itemName: string;
  @Prop() unit: string;
  @Prop({ required: true }) quantity: number;
  /** where the goods should be delivered when ordered */
  @Prop({ type: Types.ObjectId }) deliverToLocationId?: Types.ObjectId;
  @Prop({ type: Types.ObjectId }) originRequestId?: Types.ObjectId;
  @Prop({ type: Types.ObjectId }) originLineId?: Types.ObjectId;
  @Prop() originNumber?: number;
  @Prop({ type: [QuoteSchema], default: [] }) quotes: Quote[];
  @Prop({ default: 'open' }) status: string;
  @Prop({ default: 0 }) allocatedQty: number;
  @Prop({ default: 0 }) receivedQty: number;
  /** no longer needed: closed short on a purchase order ("not needed") - the line only has to buy quantity - closedQty */
  @Prop({ default: 0 }) closedQty: number;
}
const PrLineSchema = SchemaFactory.createForClass(PrLine);

@Schema({ collection: 'purchase_requests', ...baseOptions })
export class PurchaseRequest {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true }) number: number;
  @Prop({ enum: ['material_request', 'standalone'], required: true }) initiation: 'material_request' | 'standalone';
  /** the plant buying: its purchase manager handles the request */
  @Prop({ type: Types.ObjectId, default: null, index: true }) plantId?: Types.ObjectId | null;
  @Prop({ type: Types.ObjectId, required: true }) createdBy: Types.ObjectId;
  @Prop({ enum: ['open', 'partially_approved', 'fully_approved', 'closed', 'cancelled'], default: 'open' }) status: string;
  @Prop() notes?: string;
  @Prop({ type: [PrLineSchema], default: [] }) lines: PrLine[];
  @Prop({ type: Types.ObjectId }) cancelledBy?: Types.ObjectId;
  @Prop({ type: [HistoryEntrySchema], default: [] }) history: any[];
}
export const PurchaseRequestSchema = SchemaFactory.createForClass(PurchaseRequest);
PurchaseRequestSchema.index({ enterpriseId: 1, number: 1 }, { unique: true });
PurchaseRequestSchema.index({ enterpriseId: 1, status: 1, createdAt: -1 });

@Schema({ _id: true, toJSON: baseOptions.toJSON })
export class PoLine {
  _id: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) prId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) prLineId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) quoteId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) itemId: Types.ObjectId;
  @Prop() itemName: string;
  @Prop() unit: string;
  @Prop({ required: true }) qty: number;
  /** GST-inclusive, as quoted */
  @Prop({ required: true }) unitPrice: number;
  /** price before GST and the GST rate, when the quote had GST added on top */
  @Prop() basePrice?: number;
  @Prop() gstPercent?: number;
  @Prop({ required: true }) lineTotal: number;
  /** everything that ever arrived on this line (gross: returns are counted separately in returnedQty) */
  @Prop({ default: 0 }) receivedQty: number;
  /** sent back to the vendor after receipt; what is kept is receivedQty - returnedQty */
  @Prop({ default: 0 }) returnedQty: number;
  /** ordered but will not be received: closed short while the rest of the order carries on (also returns the vendor credits instead of replacing) */
  @Prop({ default: 0 }) closedQty: number;
  @Prop({ enum: ['reorder', 'not_needed'] }) closedMode?: 'reorder' | 'not_needed';
  @Prop() closedReason?: string;
  @Prop({ type: Types.ObjectId }) closedBy?: Types.ObjectId;
  @Prop() closedAt?: Date;
  /** this line's share of the order's flat charges booked into stock cost so far (on top of qty x unitPrice) */
  @Prop({ default: 0 }) chargeBooked: number;
  @Prop({ default: 'pending' }) status: string;
  @Prop({ type: Types.ObjectId }) originRequestId?: Types.ObjectId;
  @Prop({ type: Types.ObjectId }) originLineId?: Types.ObjectId;
}
const PoLineSchema = SchemaFactory.createForClass(PoLine);

export const CHARGE_TYPES = ['delivery', 'insurance', 'loading', 'other'] as const;

/** A flat charge on a purchase order (delivery, insurance...): spread over the lines by value into the received cost. */
@Schema({ _id: true, toJSON: baseOptions.toJSON })
export class PoCharge {
  _id: Types.ObjectId;
  @Prop({ type: String, enum: CHARGE_TYPES, required: true }) type: (typeof CHARGE_TYPES)[number];
  @Prop({ required: true, min: 0 }) amount: number;
  @Prop() note?: string;
}
const PoChargeSchema = SchemaFactory.createForClass(PoCharge);

export const RETURN_MODES = ['replace', 'reorder', 'not_needed'] as const;
export type ReturnMode = (typeof RETURN_MODES)[number];

@Schema({ _id: false })
export class PoReturnLine {
  @Prop({ type: Types.ObjectId, required: true }) lineId: Types.ObjectId;
  @Prop() itemName: string;
  @Prop() unit: string;
  @Prop({ required: true }) qty: number;
  @Prop({ required: true }) unitPrice: number;
  /** qty x unitPrice: what the vendor owes back when the return is credited */
  @Prop({ required: true }) value: number;
  /** the flat charges that had gone into the cost of these units and came out of stock with them */
  @Prop({ default: 0 }) charge: number;
}
const PoReturnLineSchema = SchemaFactory.createForClass(PoReturnLine);

/**
 * Goods sent back to the vendor after they were received (damaged, wrong, excess...). Any part of any line, any
 * number of times, up to what is still held from the order. The vendor either
 *   replace    - sends them again: the quantity is due on this order again, the goods are not credited, or
 *   reorder / not_needed - credits them: the quantity is closed on this order and goes back to the purchase request
 *                to be ordered again, or is dropped as not needed.
 * Like an order, a return carries its own flat charges (return freight, loading...) and round off. The charges are
 * borne by us, the returner: the vendor deducts them from what it credits (bought at 100 + 5, refunded 100 - 6). On a
 * replacement nothing is credited, so they add to what is payable. They never touch stock cost, and the order's own
 * charges are never credited.
 * A return is first asked for (pending) and only takes effect - stock, purchase request, credit - once someone allowed
 * to approve returns to vendor approves it.
 */
@Schema({ _id: true, toJSON: baseOptions.toJSON })
export class PoReturn {
  _id: Types.ObjectId;
  @Prop({ required: true }) number: number;
  /** returns made before approvals existed read as approved */
  /** reversed: an approved return undone - the goods are back in stock and everything it changed is restored */
  @Prop({ type: String, enum: ['pending', 'approved', 'rejected', 'cancelled', 'reversed'], default: 'approved' }) status: 'pending' | 'approved' | 'rejected' | 'cancelled' | 'reversed';
  @Prop({ type: String, enum: RETURN_MODES, required: true }) mode: ReturnMode;
  @Prop({ type: [PoReturnLineSchema], default: [] }) lines: PoReturnLine[];
  /** goods value: qty x unit price over the lines */
  @Prop({ required: true }) value: number;
  /** what sending the goods back costs us, the returner: deducted from the vendor's credit */
  @Prop({ type: [PoChargeSchema], default: [] }) charges: PoCharge[];
  @Prop({ default: 0 }) chargesTotal: number;
  /** signed adjustment of the credit to a whole amount, as on the debit note */
  @Prop({ default: 0 }) roundOff: number;
  /** owed back by the vendor: goods (credited modes only) - charges + round off; negative when we owe the vendor */
  @Prop({ default: 0 }) credit: number;
  @Prop({ required: true }) reason: string;
  @Prop() note?: string;
  /** who asked for the return, and when */
  @Prop({ type: Types.ObjectId }) returnedBy?: Types.ObjectId;
  @Prop({ default: () => new Date() }) returnedAt: Date;
  @Prop({ type: Types.ObjectId }) decidedBy?: Types.ObjectId;
  @Prop() decidedAt?: Date;
  @Prop() rejectionReason?: string;
  @Prop({ type: Types.ObjectId }) reversedBy?: Types.ObjectId;
  @Prop() reversedAt?: Date;
  @Prop() reversalReason?: string;
}
const PoReturnSchema = SchemaFactory.createForClass(PoReturn);

@Schema({ collection: 'purchase_orders', ...baseOptions })
export class PurchaseOrder {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true }) number: number;
  @Prop({ required: true }) poNumber: string;
  @Prop({ type: Types.ObjectId, required: true }) vendorId: Types.ObjectId;
  @Prop({ type: Object }) vendorSnapshot: Record<string, any>;
  @Prop({ type: Object }) enterpriseSnapshot: Record<string, any>;
  /** closed = nothing more is due and at least one line was closed short (so not "fully received") */
  @Prop({ enum: ['pending_approval', 'approved', 'partially_received', 'fully_received', 'closed', 'cancelled'], default: 'pending_approval' }) status: string;
  @Prop({ type: Types.ObjectId, required: true }) deliverToLocationId: Types.ObjectId;
  @Prop() deliverToName?: string;
  /** the plant buying (the delivery store's plant): its purchase manager handles the order */
  @Prop({ type: Types.ObjectId, default: null, index: true }) plantId?: Types.ObjectId | null;
  @Prop() expectedDate?: string;
  @Prop() notes?: string;
  @Prop() terms?: string;
  /** goods + flat charges + round off (prices are GST-inclusive; GST is not tracked separately) */
  @Prop({ required: true }) totalAmount: number;
  @Prop({ default: 0 }) goodsTotal: number;
  @Prop({ type: [PoChargeSchema], default: [] }) charges: PoCharge[];
  @Prop({ default: 0 }) chargesTotal: number;
  /** signed adjustment to a whole amount, as on the vendor's invoice; payable only, not part of stock cost */
  @Prop({ default: 0 }) roundOff: number;
  /** how much of chargesTotal has gone into stock cost through receipts */
  @Prop({ default: 0 }) chargesBooked: number;
  @Prop({ type: [PoReturnSchema], default: [] }) returns: PoReturn[];
  /** owed back by the vendor over all returns: totalAmount - creditTotal is payable */
  @Prop({ default: 0 }) creditTotal: number;
  @Prop({ type: [PoLineSchema], default: [] }) lines: PoLine[];
  @Prop({ type: Types.ObjectId }) createdBy?: Types.ObjectId;
  @Prop({ type: Types.ObjectId }) approvedBy?: Types.ObjectId;
  @Prop() approvedAt?: Date;
  @Prop() cancelReason?: string;
  @Prop({ type: [Attachment], default: [] }) attachments: Attachment[];
  @Prop({ type: Types.ObjectId }) cancelledBy?: Types.ObjectId;
  @Prop() cancelledAt?: Date;
  @Prop({ type: [HistoryEntrySchema], default: [] }) history: any[];
}
export const PurchaseOrderSchema = SchemaFactory.createForClass(PurchaseOrder);
PurchaseOrderSchema.index({ enterpriseId: 1, number: 1 }, { unique: true });
PurchaseOrderSchema.index({ enterpriseId: 1, poNumber: 1 }, { unique: true });
PurchaseOrderSchema.index({ enterpriseId: 1, status: 1, createdAt: -1 });
PurchaseOrderSchema.index({ enterpriseId: 1, vendorId: 1 });

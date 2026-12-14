import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Types } from 'mongoose';
import { HistoryEntrySchema } from '../common/history';
import { baseOptions } from '../common/db/schema-utils';

@Schema({ _id: true, toJSON: baseOptions.toJSON })
export class InvoiceLine {
  _id: Types.ObjectId;
  @Prop({ type: Types.ObjectId, default: null }) deliverableId?: Types.ObjectId | null;
  /** a sales order line (products) this line bills */
  @Prop({ type: Types.ObjectId, default: null }) salesLineId?: Types.ObjectId | null;
  @Prop({ type: Types.ObjectId, default: null }) variantId?: Types.ObjectId | null;
  @Prop({ required: true }) description: string;
  @Prop() hsn?: string;
  @Prop({ required: true }) qty: number;
  @Prop({ required: true }) unitPrice: number;
  /** overrides the invoice's tax rate for this line (e.g. 5% goods vs 18% services) */
  @Prop({ type: Number, default: null }) taxPercent?: number | null;
  @Prop({ required: true }) lineTotal: number;
  @Prop({ default: 0 }) taxAmount: number;
  /** priced from the deliverable's booked cost: the cost per unit and what wastage, overhead and profit added on top of it */
  @Prop({ default: false }) fromCost?: boolean;
  /** execution: priced from the project's real cost (its cost ledger) instead of a deliverable's */
  @Prop({ default: false }) projectCost?: boolean;
  /** the cost the price was built on when someone changed it from the real cost (null = the real cost was used) */
  @Prop({ type: Number, default: null }) costOverride?: number | null;
  /** the real cost at the time of pricing, kept next to an override so the change stays visible */
  @Prop({ type: Number, default: null }) realCost?: number | null;
  @Prop({ type: Number, default: null }) costBase?: number | null;
  @Prop({ type: Number, default: null }) wastageAmount?: number | null;
  @Prop({ type: Number, default: null }) overheadAmount?: number | null;
  @Prop({ type: Number, default: null }) profitAmount?: number | null;
}
const InvoiceLineSchema = SchemaFactory.createForClass(InvoiceLine);

@Schema({ _id: true, toJSON: baseOptions.toJSON })
export class Payment {
  _id: Types.ObjectId;
  @Prop({ required: true }) amount: number;
  @Prop({ enum: ['cash', 'bank_transfer', 'upi', 'cheque', 'card', 'other'], required: true }) method: string;
  @Prop() reference?: string;
  @Prop() notes?: string;
  @Prop({ required: true }) paidOn: string;
  @Prop({ type: Types.ObjectId }) recordedBy?: Types.ObjectId;
  @Prop({ default: () => new Date() }) recordedAt: Date;
}
const PaymentSchema = SchemaFactory.createForClass(Payment);

@Schema({ collection: 'invoices', ...baseOptions })
export class Invoice {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  /** the project billed - absent for a product sale, which bills a sales order instead */
  @Prop({ type: Types.ObjectId, default: null }) projectId?: Types.ObjectId | null;
  @Prop() projectName?: string;
  @Prop({ type: Types.ObjectId, default: null }) salesOrderId?: Types.ObjectId | null;
  @Prop() salesOrderNumber?: string;
  /** the business line this invoice belongs to - each line has its own numbering, people and receivables */
  @Prop({ enum: ['studio', 'furniture', 'execution'], default: 'studio', index: true }) kind: 'studio' | 'furniture' | 'execution';
  @Prop() invoiceNumber?: string;
  @Prop({ enum: ['draft', 'issued', 'partially_paid', 'paid', 'cancelled'], default: 'draft' }) status: 'draft' | 'issued' | 'partially_paid' | 'paid' | 'cancelled';
  @Prop({ required: true }) customerName: string;
  @Prop() customerContact?: string;
  @Prop() customerGstin?: string;
  @Prop() customerAddress?: string;
  @Prop({ enum: ['intra_state', 'inter_state'], default: 'intra_state' }) taxTreatment: 'intra_state' | 'inter_state';
  @Prop({ default: 18 }) taxRatePercent: number;
  /** markups applied to deliverable cost to arrive at the selling price (wastage and overhead on cost, profit on all three) */
  @Prop({ default: 0 }) wastagePercent: number;
  @Prop({ default: 0 }) overheadPercent: number;
  @Prop({ default: 0 }) profitPercent: number;
  @Prop({ type: [InvoiceLineSchema], default: [] }) lines: InvoiceLine[];
  @Prop({ default: 0 }) subtotal: number;
  @Prop({ default: 0 }) cgst: number;
  @Prop({ default: 0 }) sgst: number;
  @Prop({ default: 0 }) igst: number;
  @Prop({ default: 0 }) totalTax: number;
  @Prop({ default: 0 }) totalAmount: number;
  @Prop({ default: 0 }) paidAmount: number;
  @Prop({ type: [PaymentSchema], default: [] }) payments: Payment[];
  @Prop() issueDate?: string;
  @Prop() dueDate?: string;
  @Prop() notes?: string;
  @Prop({ type: Types.ObjectId }) createdBy?: Types.ObjectId;
  @Prop() issuedAt?: Date;
  @Prop() cancelledAt?: Date;
  @Prop({ type: Types.ObjectId }) issuedBy?: Types.ObjectId;
  @Prop({ type: Types.ObjectId }) cancelledBy?: Types.ObjectId;
  @Prop({ type: [HistoryEntrySchema], default: [] }) history: any[];
}
export const InvoiceSchema = SchemaFactory.createForClass(Invoice);
InvoiceSchema.index({ enterpriseId: 1, status: 1, createdAt: -1 });
InvoiceSchema.index({ enterpriseId: 1, projectId: 1 });
InvoiceSchema.index({ enterpriseId: 1, salesOrderId: 1 }, { partialFilterExpression: { salesOrderId: { $type: 'objectId' } } });
InvoiceSchema.index({ enterpriseId: 1, invoiceNumber: 1 }, { unique: true, partialFilterExpression: { invoiceNumber: { $type: 'string' } } });

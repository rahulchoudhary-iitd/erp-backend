import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Types } from 'mongoose';
import { HistoryEntrySchema } from '../../common/history';
import { baseOptions } from '../../common/db/schema-utils';

@Schema({ collection: 'leave_types', ...baseOptions })
export class LeaveType {
  @Prop({ type: Types.ObjectId, required: true, index: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true }) name: string;
  @Prop({ required: true, uppercase: true, trim: true }) code: string;
  @Prop({ default: true }) paid: boolean;
  /** Days granted per leave year. 0 with `unlimited` for loss-of-pay style types. */
  @Prop({ default: 0 }) annualQuota: number;
  @Prop({ default: false }) unlimited: boolean;
  /** Days that may roll into next year (0 = none) */
  @Prop({ default: 0 }) carryForwardMax: number;
  @Prop({ default: true }) allowHalfDay: boolean;
  @Prop({ default: true }) requiresApproval: boolean;
  /** Days of notice required (0 = none) */
  @Prop({ default: 0 }) minNoticeDays: number;
  @Prop({ default: '#6366f1' }) color: string;
  @Prop({ default: true }) active: boolean;
}
export const LeaveTypeSchema = SchemaFactory.createForClass(LeaveType);
LeaveTypeSchema.index({ enterpriseId: 1, code: 1 }, { unique: true });

/** One row per person / leave type / leave year. Created lazily with the type's quota; adjustable by HR. */
@Schema({ collection: 'leave_balances', ...baseOptions })
export class LeaveBalance {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) userId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) leaveTypeId: Types.ObjectId;
  @Prop({ required: true }) year: number;
  @Prop({ default: 0 }) allocated: number;
  @Prop({ default: 0 }) carriedForward: number;
  @Prop({ default: 0 }) adjustment: number;
  @Prop({ default: 0 }) used: number;
  @Prop({ default: 0 }) pending: number;
}
export const LeaveBalanceSchema = SchemaFactory.createForClass(LeaveBalance);
LeaveBalanceSchema.index({ enterpriseId: 1, userId: 1, leaveTypeId: 1, year: 1 }, { unique: true });

@Schema({ collection: 'leave_requests', ...baseOptions })
export class LeaveRequest {
  @Prop({ type: Types.ObjectId, required: true, index: true }) enterpriseId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true, index: true }) userId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) leaveTypeId: Types.ObjectId;
  /** snapshot so history survives later edits to the type */
  @Prop() leaveTypeName?: string;
  @Prop() paid?: boolean;
  @Prop({ required: true }) startDate: string;
  @Prop({ required: true }) endDate: string;
  /** Set when a single day is split: which half is taken */
  @Prop({ type: String, enum: ['first', 'second'], default: null }) halfDay?: 'first' | 'second' | null;
  /** Working days actually consumed (excludes weekly offs & holidays) */
  @Prop({ required: true }) days: number;
  @Prop({ required: true }) reason: string;
  @Prop({ enum: ['pending', 'approved', 'rejected', 'cancelled'], default: 'pending' }) status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  @Prop({ type: Types.ObjectId, default: null }) approverId?: Types.ObjectId | null;
  @Prop({ type: Types.ObjectId }) decidedBy?: Types.ObjectId;
  @Prop() decidedAt?: Date;
  @Prop() decisionNote?: string;
  /** Per-day breakdown so attendance can grade each date precisely: { "2026-10-21": 1 | 0.5 } */
  @Prop({ type: Object, default: {} }) breakdown: Record<string, number>;
  @Prop({ type: Types.ObjectId }) cancelledBy?: Types.ObjectId;
  @Prop() cancelledAt?: Date;
  @Prop({ type: [HistoryEntrySchema], default: [] }) history: any[];
}
export const LeaveRequestSchema = SchemaFactory.createForClass(LeaveRequest);
LeaveRequestSchema.index({ enterpriseId: 1, userId: 1, startDate: 1, endDate: 1 });
LeaveRequestSchema.index({ enterpriseId: 1, status: 1, approverId: 1 });

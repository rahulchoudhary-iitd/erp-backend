import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Types } from 'mongoose';
import { baseOptions } from '../common/db/schema-utils';

@Schema({ collection: 'audit_logs', ...baseOptions, timestamps: { createdAt: true, updatedAt: false } })
export class AuditLog {
  @Prop({ type: Types.ObjectId, index: true }) enterpriseId?: Types.ObjectId;
  @Prop({ type: Types.ObjectId }) actorId?: Types.ObjectId;
  @Prop() actorName?: string;
  @Prop({ required: true }) action: string;
  @Prop({ required: true }) entityType: string;
  @Prop() entityId?: string;
  @Prop({ type: Object }) meta?: Record<string, unknown>;
  @Prop() ip?: string;
}
export const AuditLogSchema = SchemaFactory.createForClass(AuditLog);
AuditLogSchema.index({ enterpriseId: 1, createdAt: -1 });
AuditLogSchema.index({ enterpriseId: 1, entityType: 1, entityId: 1 });

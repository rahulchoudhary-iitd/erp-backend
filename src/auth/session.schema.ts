import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Types } from 'mongoose';

@Schema({ collection: 'sessions', timestamps: true })
export class Session {
  @Prop({ required: true, unique: true }) tokenHash: string;
  @Prop({ required: true, index: true }) family: string;
  @Prop({ type: Types.ObjectId, required: true, index: true }) subjectId: Types.ObjectId;
  @Prop({ enum: ['superadmin', 'user'], required: true }) kind: 'superadmin' | 'user';
  @Prop() userAgent?: string;
  @Prop() ip?: string;
  @Prop() usedAt?: Date;
  @Prop({ required: true }) expiresAt: Date;
}
export const SessionSchema = SchemaFactory.createForClass(Session);
SessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

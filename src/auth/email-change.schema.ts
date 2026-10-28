import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Types } from 'mongoose';

/** A pending change of a person's sign-in e-mail: confirmed with a code sent to the NEW address only. One per person. */
@Schema({ collection: 'email_changes', timestamps: true })
export class EmailChange {
  @Prop({ type: Types.ObjectId, required: true, unique: true }) userId: Types.ObjectId;
  @Prop({ required: true }) newEmail: string;
  @Prop({ required: true, select: false }) codeHash: string;
  @Prop({ default: 0 }) attempts: number;
  @Prop({ required: true }) lastSentAt: Date;
  @Prop({ required: true }) expiresAt: Date;
}
export const EmailChangeSchema = SchemaFactory.createForClass(EmailChange);
EmailChangeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

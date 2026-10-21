import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Types } from 'mongoose';
import { baseOptions } from '../common/db/schema-utils';

@Schema({ collection: 'notifications', ...baseOptions })
export class Notification {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) userId: Types.ObjectId;
  /** machine-readable kind, e.g. "leave.requested" - lets the UI pick an icon */
  @Prop({ required: true }) type: string;
  @Prop({ required: true }) title: string;
  @Prop() body?: string;
  /** In-app route the notification opens */
  @Prop() link?: string;
  @Prop({ type: Date, default: null }) readAt?: Date | null;
}
export const NotificationSchema = SchemaFactory.createForClass(Notification);
NotificationSchema.index({ userId: 1, readAt: 1, createdAt: -1 });
NotificationSchema.index({ createdAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 180 });

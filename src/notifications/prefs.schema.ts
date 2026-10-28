import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Types } from 'mongoose';
import { baseOptions } from '../common/db/schema-utils';

/**
 * Per person, per notification area: desktop / phone alerts and e-mail. Everything stays in the bell regardless.
 * Missing entries mean the default (alerts on, e-mail where the system sends it).
 */
@Schema({ collection: 'notification_prefs', ...baseOptions })
export class NotificationPrefs {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true, unique: true }) userId: Types.ObjectId;
  @Prop({ type: Object, default: {} }) channels: Record<string, { push?: boolean; email?: boolean }>;
}
export const NotificationPrefsSchema = SchemaFactory.createForClass(NotificationPrefs);

/** A browser that agreed to Web Push (one person can have several: laptop, phone...). */
@Schema({ collection: 'push_subscriptions', ...baseOptions })
export class PushSubscription {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true, index: true }) userId: Types.ObjectId;
  @Prop({ required: true, unique: true }) endpoint: string;
  @Prop({ type: Object, required: true }) keys: { p256dh: string; auth: string };
  @Prop() userAgent?: string;
  @Prop() lastSentAt?: Date;
}
export const PushSubscriptionSchema = SchemaFactory.createForClass(PushSubscription);

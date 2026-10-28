import { Global, Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';
import { NotificationPrefs, NotificationPrefsSchema, PushSubscription, PushSubscriptionSchema } from './prefs.schema';
import { WebPushService } from './push.service';

@Global()
@Module({
  imports: [MongooseModule.forFeature([{ name: NotificationPrefs.name, schema: NotificationPrefsSchema }, { name: PushSubscription.name, schema: PushSubscriptionSchema }])],
  controllers: [NotificationsController],
  providers: [NotificationsService, WebPushService],
  exports: [NotificationsService, WebPushService],
})
export class NotificationsModule {}

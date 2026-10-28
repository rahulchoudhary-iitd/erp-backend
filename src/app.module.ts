import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { MongooseModule } from '@nestjs/mongoose';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { Env, ENV } from './config/env';
import { AuditModule } from './audit/audit.module';
import { AuthModule } from './auth/auth.module';
import { CommonModule } from './common/common.module';
import { AuthGuard } from './common/guards/auth.guard';
import { HealthController } from './health.controller';
import { NotificationsModule } from './notifications/notifications.module';
import { OrgModule } from './org/org.module';
import { PlatformModule } from './platform/platform.module';
import { RealtimeModule } from './realtime/realtime.module';
import { FEATURE_MODULES } from './features';

@Module({
  imports: [
    EventEmitterModule.forRoot(),
    CommonModule,
    MongooseModule.forRootAsync({ inject: [ENV], useFactory: (env: Env) => ({ uri: env.mongoUri, autoIndex: true }) }),
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: 600 }]),
    AuthModule,
    AuditModule,
    RealtimeModule,
    NotificationsModule,
    OrgModule,
    PlatformModule,
    ...FEATURE_MODULES,
  ],
  controllers: [HealthController],
  providers: [
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: AuthGuard },
  ],
})
export class AppModule {}

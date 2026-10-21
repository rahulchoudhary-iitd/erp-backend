import { Global, Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { loadEnv, ENV } from '../config/env';
import { AuditLog, AuditLogSchema } from '../audit/audit.schema';
import { Notification, NotificationSchema } from '../notifications/notification.schema';
import { Department, DepartmentSchema, Role, RoleSchema, User, UserSchema } from '../org/org.schemas';
import { Enterprise, EnterpriseSchema, SuperAdmin, SuperAdminSchema } from '../platform/enterprise.schema';
import { Session, SessionSchema } from '../auth/session.schema';
import { CacheService } from './cache.service';
import { Counter, CounterSchema } from './counter.schema';
import { CounterService } from './counter.service';
import { MailService } from './mail.service';
import { ProvisioningRegistry } from './provisioning.registry';
import { TxService } from './tx.service';

const models = MongooseModule.forFeature([
  { name: Enterprise.name, schema: EnterpriseSchema },
  { name: SuperAdmin.name, schema: SuperAdminSchema },
  { name: User.name, schema: UserSchema },
  { name: Role.name, schema: RoleSchema },
  { name: Department.name, schema: DepartmentSchema },
  { name: Session.name, schema: SessionSchema },
  { name: AuditLog.name, schema: AuditLogSchema },
  { name: Notification.name, schema: NotificationSchema },
  { name: Counter.name, schema: CounterSchema },
]);

/** Cross-cutting infrastructure + the core models every feature module needs. */
@Global()
@Module({
  imports: [models],
  providers: [{ provide: ENV, useFactory: () => loadEnv() }, CacheService, TxService, CounterService, MailService, ProvisioningRegistry],
  exports: [models, ENV, CacheService, TxService, CounterService, MailService, ProvisioningRegistry],
})
export class CommonModule {}

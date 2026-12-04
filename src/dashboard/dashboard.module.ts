import { Module } from '@nestjs/common';
import { BillingModule } from '../billing/billing.module';
import { ExecutionModule } from '../execution/execution.module';
import { HrModule } from '../hr/hr.module';
import { ProcurementModule } from '../procurement/procurement.module';
import { ReportsModule } from '../reports/reports.module';
import { TimeModule } from '../timetracking/time.module';
import { DashboardController } from './dashboard.controller';
import { DashboardService } from './dashboard.service';

@Module({ imports: [ReportsModule, ExecutionModule, HrModule, TimeModule, ProcurementModule, BillingModule], controllers: [DashboardController], providers: [DashboardService] })
export class DashboardModule {}

import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { ExecCostEntry, ExecCostEntrySchema } from '../execution/execution.schemas';
import { HrModule } from '../hr/hr.module';
import { ProcurementModule } from '../procurement/procurement.module';
import { TimeModule } from '../timetracking/time.module';
import { ReportsController } from './reports.controller';
import { ReportsService } from './reports.service';

@Module({ imports: [HrModule, ProcurementModule, TimeModule, MongooseModule.forFeature([{ name: ExecCostEntry.name, schema: ExecCostEntrySchema }])], controllers: [ReportsController], providers: [ReportsService], exports: [ReportsService] })
export class ReportsModule {}

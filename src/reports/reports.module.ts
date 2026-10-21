import { Module } from '@nestjs/common';
import { ProcurementModule } from '../procurement/procurement.module';
import { TimeModule } from '../timetracking/time.module';
import { ReportsController } from './reports.controller';
import { ReportsService } from './reports.service';

@Module({ imports: [ProcurementModule, TimeModule], controllers: [ReportsController], providers: [ReportsService] })
export class ReportsModule {}

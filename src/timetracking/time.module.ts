import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { HrModule } from '../hr/hr.module';
import { LabourService } from './labour.service';
import { LabourController, TimeController } from './time.controller';
import { LabourLog, LabourLogSchema, TimeEntry, TimeEntrySchema, Worker, WorkerSchema } from './time.schemas';
import { TimeService } from './time.service';

@Module({
  imports: [HrModule, MongooseModule.forFeature([{ name: TimeEntry.name, schema: TimeEntrySchema }, { name: Worker.name, schema: WorkerSchema }, { name: LabourLog.name, schema: LabourLogSchema }])],
  controllers: [TimeController, LabourController],
  providers: [TimeService, LabourService],
  exports: [MongooseModule],
})
export class TimeModule {}

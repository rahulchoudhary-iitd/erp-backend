import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Types } from 'mongoose';
import { baseOptions } from '../common/db/schema-utils';

@Schema({ _id: false })
export class TimerEvent {
  @Prop({ enum: ['start', 'hold', 'resume', 'complete'], required: true }) type: 'start' | 'hold' | 'resume' | 'complete';
  @Prop({ required: true }) time: Date;
  /** a hold the system made at the person's last out of the day (not a click) */
  @Prop() auto?: boolean;
}

/** A person's self-tracked timer: on a task, or free-form. Older timers may point at a deliverable directly. */
@Schema({ collection: 'time_entries', ...baseOptions })
export class TimeEntry {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) userId: Types.ObjectId;
  @Prop({ required: true, trim: true }) title: string;
  @Prop({ type: Types.ObjectId, default: null }) projectId?: Types.ObjectId | null;
  @Prop({ type: Types.ObjectId, default: null }) deliverableId?: Types.ObjectId | null;
  @Prop() projectName?: string;
  @Prop() deliverableName?: string;
  /** the task the time is spent on; its project / deliverable are copied above so cost keeps booking to them */
  @Prop({ type: Types.ObjectId, default: null }) taskId?: Types.ObjectId | null;
  @Prop() taskKey?: string;
  @Prop() taskTitle?: string;
  @Prop({ enum: ['active', 'held', 'completed'], default: 'active' }) status: 'active' | 'held' | 'completed';
  @Prop({ type: [TimerEvent], default: [] }) events: TimerEvent[];
  /** local calendar date of the start (enterprise timezone) */
  @Prop({ required: true }) date: string;
  /** minutes already booked to the deliverable / cost (so each pause books only the delta) */
  @Prop({ default: 0 }) bookedMinutes: number;
  @Prop({ default: 0 }) hourlyRate: number;
}
export const TimeEntrySchema = SchemaFactory.createForClass(TimeEntry);
TimeEntrySchema.index({ enterpriseId: 1, userId: 1, date: -1 });
TimeEntrySchema.index({ enterpriseId: 1, userId: 1, status: 1 });
TimeEntrySchema.index({ enterpriseId: 1, deliverableId: 1 });
TimeEntrySchema.index({ enterpriseId: 1, taskId: 1 });

@Schema({ collection: 'workers', ...baseOptions })
export class Worker {
  /** Serializes log writes for this worker so concurrent overlap checks cannot both succeed. */
  @Prop({ default: 0 }) logRevision: number;
  @Prop({ type: Types.ObjectId, required: true, index: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true }) code: string;
  @Prop({ required: true, trim: true }) name: string;
  @Prop() designation?: string;
  @Prop() phone?: string;
  @Prop({ type: Types.ObjectId, default: null }) departmentId?: Types.ObjectId | null;
  @Prop() joiningDate?: string;
  @Prop({ enum: ['hourly', 'daily', 'monthly'], required: true }) salaryType: 'hourly' | 'daily' | 'monthly';
  @Prop({ required: true }) rate: number;
  @Prop({ enum: ['active', 'inactive'], default: 'active' }) status: 'active' | 'inactive';
  @Prop({ type: Types.ObjectId, default: null }) supervisorId?: Types.ObjectId | null;
}
export const WorkerSchema = SchemaFactory.createForClass(Worker);
WorkerSchema.index({ enterpriseId: 1, code: 1 }, { unique: true });

/**
 * Time or piece-rate work by a (login-less) worker, on a deliverable. Rate and stage are snapshotted at log time. The project
 * and deliverable may be filled in later: the cost is booked to the deliverable only once the log has one.
 */
@Schema({ collection: 'labour_logs', ...baseOptions })
export class LabourLog {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) workerId: Types.ObjectId;
  @Prop() workerName?: string;
  @Prop({ type: Types.ObjectId, default: null }) deliverableId?: Types.ObjectId | null;
  @Prop({ type: Types.ObjectId, default: null }) projectId?: Types.ObjectId | null;
  /** work on a production order (products) instead of a deliverable */
  @Prop({ type: Types.ObjectId, default: null }) productionOrderId?: Types.ObjectId | null;
  @Prop({ required: true }) date: string;
  @Prop({ type: Date, required: true }) startTime: Date;
  @Prop({ type: Date, default: null }) endTime?: Date | null;
  @Prop({ type: Number, default: null }) hours?: number | null;
  @Prop({ type: Number, default: null }) unitsCompleted?: number | null;
  @Prop({ type: Number, default: null }) pieceRate?: number | null;
  @Prop({ required: true }) rateSnapshot: number;
  @Prop({ required: true }) salaryTypeSnapshot: string;
  @Prop({ default: 0 }) cost: number;
  /** deliverable status (production stage) when the work was logged */
  @Prop() stage?: string;
  @Prop() stageName?: string;
  @Prop() note?: string;
  @Prop({ type: Types.ObjectId }) loggedBy?: Types.ObjectId;
}
export const LabourLogSchema = SchemaFactory.createForClass(LabourLog);
LabourLogSchema.index({ enterpriseId: 1, deliverableId: 1, startTime: -1 });
LabourLogSchema.index({ enterpriseId: 1, workerId: 1, startTime: -1 });
LabourLogSchema.index({ enterpriseId: 1, date: 1 });
LabourLogSchema.index({ enterpriseId: 1, productionOrderId: 1 }, { partialFilterExpression: { productionOrderId: { $type: 'objectId' } } });

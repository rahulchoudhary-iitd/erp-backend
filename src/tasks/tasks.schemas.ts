import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Types } from 'mongoose';
import { baseOptions } from '../common/db/schema-utils';
import { Attachment, StatusCategory, WorkflowStatus } from '../projects/projects.schemas';

export const PRIORITIES = ['lowest', 'low', 'medium', 'high', 'highest'] as const;
export type Priority = (typeof PRIORITIES)[number];

/** Per-enterprise task setup: the status workflow every task follows, the work types offered and the key prefix. */
@Schema({ collection: 'task_settings', ...baseOptions })
export class TaskSettings {
  @Prop({ type: Types.ObjectId, required: true, unique: true }) enterpriseId: Types.ObjectId;
  @Prop({ type: [WorkflowStatus], default: [] }) statuses: WorkflowStatus[];
  @Prop({ type: [String], default: [] }) types: string[];
  /** tasks are numbered TSK-1, TSK-2... */
  @Prop({ default: 'TSK' }) keyPrefix: string;
}
export const TaskSettingsSchema = SchemaFactory.createForClass(TaskSettings);

/** A unit of work, like a Jira issue: on its own, or linked to a project (and one of its deliverables). */
@Schema({ collection: 'tasks', ...baseOptions })
export class Task {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true }) number: number;
  @Prop({ required: true }) key: string;
  @Prop({ required: true, trim: true }) title: string;
  @Prop({ default: '' }) description: string;
  @Prop({ default: 'Task' }) type: string;
  @Prop({ enum: PRIORITIES, default: 'medium' }) priority: Priority;
  /** index of `priority` in PRIORITIES, so lists can sort by it */
  @Prop({ default: 2 }) priorityRank: number;
  @Prop({ required: true }) status: string;
  @Prop({ enum: ['todo', 'active', 'blocked', 'done', 'cancelled'], default: 'todo' }) statusCategory: StatusCategory;
  @Prop({ type: Types.ObjectId, default: null }) assigneeId?: Types.ObjectId | null;
  @Prop({ type: Types.ObjectId, required: true }) reporterId: Types.ObjectId;
  @Prop({ type: [Types.ObjectId], default: [] }) watcherIds: Types.ObjectId[];
  @Prop({ type: Types.ObjectId, default: null }) projectId?: Types.ObjectId | null;
  @Prop({ type: Types.ObjectId, default: null }) deliverableId?: Types.ObjectId | null;
  /** subtasks are one level deep, as in Jira */
  @Prop({ type: Types.ObjectId, default: null }) parentId?: Types.ObjectId | null;
  @Prop({ type: [String], default: [] }) labels: string[];
  @Prop() startDate?: string;
  @Prop() dueDate?: string;
  /** projected time; null = not estimated */
  @Prop({ type: Number, default: null }) estimateMinutes?: number | null;
  /** manual work logs plus timer time, kept in step with task_worklogs */
  @Prop({ default: 0 }) loggedMinutes: number;
  @Prop({ type: [Attachment], default: [] }) attachments: Attachment[];
  @Prop() completedAt?: Date;
  @Prop({ type: Date }) lastCommentAt?: Date;
}
export const TaskSchema = SchemaFactory.createForClass(Task);
TaskSchema.index({ enterpriseId: 1, number: 1 }, { unique: true });
TaskSchema.index({ enterpriseId: 1, assigneeId: 1, statusCategory: 1 });
TaskSchema.index({ enterpriseId: 1, reporterId: 1 });
TaskSchema.index({ enterpriseId: 1, watcherIds: 1 });
TaskSchema.index({ enterpriseId: 1, projectId: 1 });
TaskSchema.index({ enterpriseId: 1, parentId: 1 });

/** Time spent on a task: typed in by hand, or the counted time of a time-tracker timer (one row per timer, updated as it books). */
@Schema({ collection: 'task_worklogs', ...baseOptions })
export class TaskWorklog {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) taskId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) userId: Types.ObjectId;
  @Prop() userName?: string;
  @Prop({ required: true }) minutes: number;
  @Prop({ required: true }) date: string;
  @Prop() note?: string;
  @Prop({ enum: ['manual', 'timer'], default: 'manual' }) source: 'manual' | 'timer';
  @Prop({ type: Types.ObjectId, default: null }) timeEntryId?: Types.ObjectId | null;
  /** labour cost booked to the task's deliverable for a manual log, so deleting the log can reverse it */
  @Prop({ default: 0 }) cost: number;
}
export const TaskWorklogSchema = SchemaFactory.createForClass(TaskWorklog);
TaskWorklogSchema.index({ enterpriseId: 1, taskId: 1, date: -1 });
TaskWorklogSchema.index({ enterpriseId: 1, userId: 1, date: -1 });
TaskWorklogSchema.index({ timeEntryId: 1 }, { unique: true, partialFilterExpression: { timeEntryId: { $type: 'objectId' } } });

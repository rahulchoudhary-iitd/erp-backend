import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Types } from 'mongoose';
import { baseOptions } from '../common/db/schema-utils';

export type StatusCategory = 'todo' | 'active' | 'blocked' | 'done' | 'cancelled';

@Schema({ _id: false })
export class WorkflowStatus {
  /** stable machine key stored on deliverables */
  @Prop({ required: true }) key: string;
  @Prop({ required: true }) name: string;
  @Prop({ default: '#64748b' }) color: string;
  /** How the engine treats this status: `done`/`cancelled` satisfy dependants; `active` means work has started */
  @Prop({ enum: ['todo', 'active', 'blocked', 'done', 'cancelled'], required: true }) category: StatusCategory;
}

@Schema({ collection: 'workflows', ...baseOptions })
export class Workflow {
  @Prop({ type: Types.ObjectId, required: true, index: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true }) name: string;
  @Prop({ type: [WorkflowStatus], default: [] }) statuses: WorkflowStatus[];
  @Prop({ default: false }) isDefault: boolean;
}
export const WorkflowSchema = SchemaFactory.createForClass(Workflow);
WorkflowSchema.index({ enterpriseId: 1, name: 1 }, { unique: true });

/** Budget of each business line of a project; `budget` on the project is their sum. */
@Schema({ _id: false })
export class Budgets {
  @Prop({ default: 0 }) studio: number;
  @Prop({ default: 0 }) furniture: number;
  @Prop({ default: 0 }) execution: number;
}

@Schema({ _id: false })
export class Customer {
  @Prop() name?: string;
  @Prop() contact?: string;
  @Prop() email?: string;
  @Prop() address?: string;
}

@Schema({ collection: 'projects', ...baseOptions })
export class Project {
  @Prop({ type: Types.ObjectId, required: true, index: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true }) code: string;
  @Prop({ required: true, trim: true }) name: string;
  @Prop({ type: Customer, default: () => ({}) }) customer: Customer;
  @Prop() description?: string;
  @Prop({ enum: ['planning', 'active', 'on_hold', 'completed', 'cancelled'], default: 'active' }) status: 'planning' | 'active' | 'on_hold' | 'completed' | 'cancelled';
  @Prop() startDate?: string;
  @Prop() dueDate?: string;
  @Prop({ type: Types.ObjectId, default: null }) ownerId?: Types.ObjectId | null;
  @Prop({ type: [Types.ObjectId], default: [] }) memberIds: Types.ObjectId[];
  @Prop({ type: Types.ObjectId, default: null }) departmentId?: Types.ObjectId | null;
  @Prop({ type: Types.ObjectId, default: null }) workflowId?: Types.ObjectId | null;
  @Prop({ type: [String], default: [] }) tags: string[];
  @Prop({ default: 0 }) budget: number;
  @Prop({ type: Budgets, default: () => ({}) }) budgets: Budgets;
  @Prop({ default: false }) isHidden: boolean;
  @Prop({ type: Types.ObjectId }) createdBy?: Types.ObjectId;
  /** cost roll-ups of costs that are booked on the project itself rather than a deliverable (e.g. site consumption) */
  @Prop({ default: 0 }) directMaterialCost: number;
}
export const ProjectSchema = SchemaFactory.createForClass(Project);
ProjectSchema.index({ enterpriseId: 1, code: 1 }, { unique: true });
ProjectSchema.index({ enterpriseId: 1, status: 1 });
ProjectSchema.index({ enterpriseId: 1, ownerId: 1 });
ProjectSchema.index({ enterpriseId: 1, memberIds: 1 });

@Schema({ _id: false })
export class Attachment {
  @Prop({ required: true }) key: string;
  @Prop({ required: true }) name: string;
  @Prop() size?: number;
  @Prop() contentType?: string;
}

@Schema({ collection: 'deliverables', ...baseOptions })
export class Deliverable {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) projectId: Types.ObjectId;
  @Prop() code?: string;
  @Prop({ required: true, trim: true }) name: string;
  @Prop() description?: string;
  /** business line: who manages it, and which features apply (material requests / BOM / labour are furniture-only) */
  @Prop({ enum: ['studio', 'furniture', 'execution'], default: 'studio', index: true }) kind: 'studio' | 'furniture' | 'execution';
  @Prop({ required: true }) status: string;
  @Prop({ enum: ['todo', 'active', 'blocked', 'done', 'cancelled'], default: 'todo' }) statusCategory: StatusCategory;
  @Prop({ type: Types.ObjectId, default: null }) ownerId?: Types.ObjectId | null;
  @Prop({ type: [Types.ObjectId], default: [] }) collaboratorIds: Types.ObjectId[];
  /** furniture: the plant that produces it (its owner is the production in-charge there) */
  @Prop({ type: Types.ObjectId, default: null, index: true }) plantId?: Types.ObjectId | null;
  /** Hard dependencies: this cannot start until all of these are done / cancelled. Never mutated by status changes. */
  @Prop({ type: [Types.ObjectId], default: [] }) dependsOn: Types.ObjectId[];
  @Prop() startDate?: string;
  @Prop() dueDate?: string;
  @Prop({ default: 0 }) order: number;
  @Prop({ type: [String], default: [] }) tags: string[];
  @Prop({ type: Types.ObjectId, default: null }) bomId?: Types.ObjectId | null;
  @Prop({ type: Number, default: null }) bomQuantity?: number | null;
  @Prop({ default: 0 }) materialCost: number;
  @Prop({ default: 0 }) laborCost: number;
  @Prop({ default: 0 }) totalCost: number;
  @Prop({ default: 0 }) trackedMinutes: number;
  @Prop({ type: [Attachment], default: [] }) attachments: Attachment[];
  @Prop({ default: false }) isHidden: boolean;
  /** manual progress "m of n <unit>" (e.g. 12 of 40 panels), kept up by the owner / collaborators; none = by status only */
  @Prop({ type: Number, default: null }) progressDone?: number | null;
  @Prop({ type: Number, default: null }) progressTotal?: number | null;
  @Prop() progressUnit?: string;
  /** relative weight in the project's progress (1 = default); set by whoever manages the project */
  @Prop({ default: 1 }) weight: number;
  @Prop() completedAt?: Date;
  @Prop({ type: Date }) lastCommentAt?: Date;
  @Prop({ type: Types.ObjectId }) createdBy?: Types.ObjectId;
}
export const DeliverableSchema = SchemaFactory.createForClass(Deliverable);
DeliverableSchema.index({ enterpriseId: 1, projectId: 1, order: 1 });
DeliverableSchema.index({ enterpriseId: 1, ownerId: 1, statusCategory: 1 });
DeliverableSchema.index({ enterpriseId: 1, collaboratorIds: 1 });

@Schema({ collection: 'comments', ...baseOptions })
export class Comment {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ enum: ['deliverable', 'project', 'task'], required: true }) entityType: 'deliverable' | 'project' | 'task';
  @Prop({ type: Types.ObjectId, required: true }) entityId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) authorId: Types.ObjectId;
  @Prop() authorName?: string;
  @Prop({ default: '' }) body: string;
  @Prop({ type: [Attachment], default: [] }) attachments: Attachment[];
  /** system entries (status changes, collaborator changes) shown inline in the thread */
  @Prop({ default: false }) system: boolean;
}
export const CommentSchema = SchemaFactory.createForClass(Comment);
CommentSchema.index({ enterpriseId: 1, entityType: 1, entityId: 1, createdAt: 1 });

@Schema({ collection: 'read_markers', ...baseOptions })
export class ReadMarker {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) userId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) entityId: Types.ObjectId;
  @Prop({ required: true }) lastReadAt: Date;
}
export const ReadMarkerSchema = SchemaFactory.createForClass(ReadMarker);
ReadMarkerSchema.index({ userId: 1, entityId: 1 }, { unique: true });

@Schema({ _id: false })
export class TemplateItem {
  @Prop({ required: true }) key: string;
  @Prop({ required: true }) name: string;
  @Prop() description?: string;
  @Prop({ type: [String], default: [] }) dependsOn: string[];
  /** due date = project start + offsetDays */
  @Prop({ type: Number }) offsetDays?: number;
  @Prop({ type: [String], default: [] }) tags: string[];
}

@Schema({ collection: 'project_templates', ...baseOptions })
export class ProjectTemplate {
  @Prop({ type: Types.ObjectId, required: true, index: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true }) name: string;
  @Prop() description?: string;
  /** the business line its deliverables belong to */
  @Prop({ enum: ['studio', 'furniture', 'execution'], default: 'studio' }) kind: 'studio' | 'furniture' | 'execution';
  @Prop({ type: Types.ObjectId, default: null }) workflowId?: Types.ObjectId | null;
  @Prop({ type: [TemplateItem], default: [] }) items: TemplateItem[];
  @Prop({ type: Types.ObjectId, default: null }) trackerTemplateId?: Types.ObjectId | null;
}
export const ProjectTemplateSchema = SchemaFactory.createForClass(ProjectTemplate);
ProjectTemplateSchema.index({ enterpriseId: 1, name: 1 }, { unique: true });

/** A hierarchical, free-form checklist tracker (stages -> sections -> items) with configurable phase options. */
@Schema({ collection: 'tracker_templates', ...baseOptions })
export class TrackerTemplate {
  @Prop({ type: Types.ObjectId, required: true, index: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true }) name: string;
  /** the business line this tracker is for - studio, furniture and execution each keep their own */
  @Prop({ enum: ['studio', 'furniture', 'execution'], default: 'studio', index: true }) kind: 'studio' | 'furniture' | 'execution';
  @Prop({ type: [String], default: [] }) statusOptions: string[];
  @Prop({ type: Object, default: [] }) stages: any[];
}
export const TrackerTemplateSchema = SchemaFactory.createForClass(TrackerTemplate);
TrackerTemplateSchema.index({ enterpriseId: 1, kind: 1, name: 1 }, { unique: true });

@Schema({ collection: 'project_trackers', ...baseOptions })
export class ProjectTracker {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) projectId: Types.ObjectId;
  /** a project keeps one tracker per business line */
  @Prop({ enum: ['studio', 'furniture', 'execution'], default: 'studio' }) kind: 'studio' | 'furniture' | 'execution';
  @Prop({ type: [String], default: [] }) statusOptions: string[];
  @Prop({ type: Object, default: [] }) stages: any[];
  @Prop({ type: Types.ObjectId }) updatedBy?: Types.ObjectId;
}
export const ProjectTrackerSchema = SchemaFactory.createForClass(ProjectTracker);
ProjectTrackerSchema.index({ projectId: 1, kind: 1 }, { unique: true });

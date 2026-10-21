import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Types } from 'mongoose';
import { baseOptions } from '../common/db/schema-utils';
import { Attachment } from '../projects/projects.schemas';

@Schema({ _id: false })
export class PipelineStage {
  @Prop({ required: true }) key: string;
  @Prop({ required: true }) label: string;
  /** only people with content.approve may complete / reopen this stage */
  @Prop({ default: false }) approvalRequired: boolean;
  /** stages that must be complete before this one can be */
  @Prop({ type: [String], default: [] }) requires: string[];
  /** raise an overdue alert when this stage is still open this many days before publishing (0 = off) */
  @Prop({ default: 0 }) slaDaysBeforePublish: number;
}

@Schema({ collection: 'content_settings', ...baseOptions })
export class ContentSettings {
  @Prop({ type: Types.ObjectId, required: true, unique: true }) enterpriseId: Types.ObjectId;
  @Prop({ type: [PipelineStage], default: [] }) pipeline: PipelineStage[];
  @Prop({ type: [String], default: ['Instagram', 'Facebook', 'LinkedIn', 'YouTube', 'X'] }) channels: string[];
  @Prop({ type: [String], default: ['Post', 'Reel', 'Story', 'Carousel', 'Video', 'Blog'] }) postTypes: string[];
  /** remind when next month's calendar is still empty this many days before month end (0 = off) */
  @Prop({ default: 7 }) calendarReminderDays: number;
  @Prop() lastReminderKey?: string;
}
export const ContentSettingsSchema = SchemaFactory.createForClass(ContentSettings);

@Schema({ _id: false })
export class StageState {
  @Prop({ default: false }) done: boolean;
  @Prop({ type: Types.ObjectId }) by?: Types.ObjectId;
  @Prop() byName?: string;
  @Prop() at?: Date;
}

@Schema({ collection: 'content_posts', ...baseOptions })
export class ContentPost {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true }) code: string;
  @Prop({ required: true }) year: number;
  @Prop({ required: true }) month: number;
  /** publish moment */
  @Prop({ type: Date, required: true }) scheduledAt: Date;
  @Prop({ required: true }) date: string;
  @Prop({ required: true, trim: true }) topic: string;
  @Prop() postType?: string;
  @Prop({ type: [String], default: [] }) channels: string[];
  @Prop({ default: '' }) copy: string;
  @Prop({ type: [Attachment], default: [] }) assets: Attachment[];
  @Prop({ type: Object, default: {} }) stages: Record<string, StageState>;
  @Prop({ type: Types.ObjectId, default: null }) assigneeId?: Types.ObjectId | null;
  @Prop({ type: Map, of: Date, default: {} }) slaAlertSent: Map<string, Date>;
  @Prop({ type: Types.ObjectId }) createdBy?: Types.ObjectId;
  @Prop({ type: Types.ObjectId }) updatedBy?: Types.ObjectId;
}
export const ContentPostSchema = SchemaFactory.createForClass(ContentPost);
ContentPostSchema.index({ enterpriseId: 1, year: 1, month: 1, scheduledAt: 1 });
ContentPostSchema.index({ enterpriseId: 1, code: 1 }, { unique: true });

import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsIn, IsInt, IsMongoId, IsNotEmpty, IsOptional, IsString, Matches, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import { AttachmentDto, WorkflowStatusDto } from '../projects/projects.dto';
import { PRIORITIES, Priority } from './tasks.schemas';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

export class TaskDto {
  @IsString() @IsNotEmpty() @MaxLength(300) title: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsString() type?: string;
  @IsOptional() @IsIn(PRIORITIES) priority?: Priority;
  @IsOptional() @IsString() status?: string;
  @IsOptional() @IsMongoId() assigneeId?: string | null;
  @IsOptional() @IsArray() @IsMongoId({ each: true }) watcherIds?: string[];
  @IsOptional() @IsMongoId() projectId?: string | null;
  @IsOptional() @IsMongoId() deliverableId?: string | null;
  @IsOptional() @IsMongoId() parentId?: string | null;
  @IsOptional() @IsArray() @ArrayMaxSize(20) @IsString({ each: true }) labels?: string[];
  @IsOptional() @Matches(DATE) startDate?: string;
  @IsOptional() @Matches(DATE) dueDate?: string;
  @IsOptional() @IsInt() @Min(0) @Max(100000) estimateMinutes?: number | null;
}

export class UpdateTaskDto {
  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(300) title?: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsString() type?: string;
  @IsOptional() @IsIn(PRIORITIES) priority?: Priority;
  @IsOptional() @IsMongoId() assigneeId?: string | null;
  @IsOptional() @IsArray() @IsMongoId({ each: true }) watcherIds?: string[];
  @IsOptional() @IsMongoId() projectId?: string | null;
  @IsOptional() @IsMongoId() deliverableId?: string | null;
  @IsOptional() @IsMongoId() parentId?: string | null;
  @IsOptional() @IsArray() @ArrayMaxSize(20) @IsString({ each: true }) labels?: string[];
  // '' clears a date
  @IsOptional() @Matches(/^(\d{4}-\d{2}-\d{2})?$/) startDate?: string;
  @IsOptional() @Matches(/^(\d{4}-\d{2}-\d{2})?$/) dueDate?: string;
  @IsOptional() @IsInt() @Min(0) @Max(100000) estimateMinutes?: number | null;
  @IsOptional() @IsArray() @ArrayMaxSize(20) @ValidateNested({ each: true }) @Type(() => AttachmentDto) attachments?: AttachmentDto[];
}

export class TaskStatusDto {
  @IsString() @IsNotEmpty() status: string;
}

export class WorklogDto {
  @IsInt() @Min(1) @Max(24 * 60) minutes: number;
  @Matches(DATE) date: string;
  @IsOptional() @IsString() @MaxLength(500) note?: string;
}

export class TaskQuery {
  @IsOptional() @IsString() q?: string;
  /** mine = assigned to me, reported = I reported, watching, all = everything I can see */
  @IsOptional() @IsIn(['mine', 'reported', 'watching', 'all']) view?: string;
  /** open = not done / cancelled */
  @IsOptional() @IsString() statusCategory?: string;
  @IsOptional() @IsString() status?: string;
  /** a person's id, or "none" for unassigned */
  @IsOptional() @IsString() assigneeId?: string;
  @IsOptional() @IsMongoId() projectId?: string;
  @IsOptional() @IsIn(PRIORITIES) priority?: string;
  @IsOptional() @IsString() type?: string;
  @IsOptional() @IsString() label?: string;
  @IsOptional() @IsIn(['true']) overdue?: string;
  /** include subtasks in the list (they are hidden by default and shown under their parent) */
  @IsOptional() @IsIn(['true']) subtasks?: string;
  @IsOptional() @IsIn(['updated', 'created', 'due', 'priority']) sort?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(500) limit?: number;
}

export class WorkloadQuery {
  @Matches(DATE) from: string;
  @Matches(DATE) to: string;
}

export class TaskSettingsDto {
  @IsOptional() @IsArray() @ArrayMaxSize(15) @ValidateNested({ each: true }) @Type(() => WorkflowStatusDto) statuses?: WorkflowStatusDto[];
  @IsOptional() @IsArray() @ArrayMaxSize(20) @IsString({ each: true }) types?: string[];
  @IsOptional() @IsString() @Matches(/^[A-Z][A-Z0-9]{1,9}$/) keyPrefix?: string;
}

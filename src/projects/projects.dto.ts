import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsEmail, IsIn, IsInt, IsMongoId, IsNotEmpty, IsNumber, IsObject, IsOptional, IsString, Matches, Max, Min, ValidateNested } from 'class-validator';

const YMD = /^\d{4}-\d{2}-\d{2}$/;

export class CustomerDto {
  @IsOptional() @IsString() name?: string;
  @IsOptional() @IsString() contact?: string;
  @IsOptional() @IsEmail() email?: string;
  @IsOptional() @IsString() address?: string;
}

export class BudgetsDto {
  @IsOptional() @IsNumber() @Min(0) studio?: number;
  @IsOptional() @IsNumber() @Min(0) furniture?: number;
  @IsOptional() @IsNumber() @Min(0) execution?: number;
}

export class ProjectDto {
  @IsString() @IsNotEmpty() name: string;
  @IsOptional() @IsString() code?: string;
  @IsOptional() @ValidateNested() @Type(() => CustomerDto) customer?: CustomerDto;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsIn(['planning', 'active', 'on_hold', 'completed', 'cancelled']) status?: string;
  @IsOptional() @Matches(YMD) startDate?: string;
  @IsOptional() @Matches(YMD) dueDate?: string;
  @IsOptional() @IsMongoId() ownerId?: string;
  @IsOptional() @IsArray() @IsMongoId({ each: true }) memberIds?: string[];
  @IsOptional() @IsMongoId() departmentId?: string;
  @IsOptional() @IsMongoId() workflowId?: string;
  @IsOptional() @IsArray() @IsString({ each: true }) tags?: string[];
  @IsOptional() @IsNumber() @Min(0) budget?: number;
  /** budget per business line; when given, `budget` becomes their sum */
  @IsOptional() @ValidateNested() @Type(() => BudgetsDto) budgets?: BudgetsDto;
}

export class UpdateProjectDto {
  @IsOptional() @IsString() @IsNotEmpty() name?: string;
  @IsOptional() @ValidateNested() @Type(() => CustomerDto) customer?: CustomerDto;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsIn(['planning', 'active', 'on_hold', 'completed', 'cancelled']) status?: string;
  @IsOptional() @Matches(YMD) startDate?: string;
  @IsOptional() @Matches(YMD) dueDate?: string;
  @IsOptional() @IsMongoId() ownerId?: string | null;
  @IsOptional() @IsArray() @IsMongoId({ each: true }) memberIds?: string[];
  @IsOptional() @IsMongoId() departmentId?: string | null;
  @IsOptional() @IsMongoId() workflowId?: string;
  @IsOptional() @IsArray() @IsString({ each: true }) tags?: string[];
  @IsOptional() @IsNumber() @Min(0) budget?: number;
  /** budget per business line; when given, `budget` becomes their sum */
  @IsOptional() @ValidateNested() @Type(() => BudgetsDto) budgets?: BudgetsDto;
  @IsOptional() @IsBoolean() isHidden?: boolean;
}

export class DeliverableDto {
  @IsOptional() @IsIn(['studio', 'furniture', 'execution']) kind?: 'studio' | 'furniture' | 'execution';
  @IsString() @IsNotEmpty() name: string;
  @IsOptional() @IsString() code?: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsMongoId() ownerId?: string;
  @IsOptional() @IsArray() @IsMongoId({ each: true }) collaboratorIds?: string[];
  @IsOptional() @IsArray() @IsMongoId({ each: true }) dependsOn?: string[];
  @IsOptional() @Matches(YMD) startDate?: string;
  @IsOptional() @Matches(YMD) dueDate?: string;
  @IsOptional() @IsArray() @IsString({ each: true }) tags?: string[];
  @IsOptional() @IsMongoId() bomId?: string;
  /** furniture: the plant producing it */
  @IsOptional() @IsMongoId() plantId?: string;
  @IsOptional() @IsNumber() @Min(0) bomQuantity?: number;
}

export class UpdateDeliverableDto {
  @IsOptional() @IsString() @IsNotEmpty() name?: string;
  @IsOptional() @IsString() code?: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsMongoId() ownerId?: string | null;
  @IsOptional() @IsArray() @IsMongoId({ each: true }) collaboratorIds?: string[];
  @IsOptional() @IsArray() @IsMongoId({ each: true }) dependsOn?: string[];
  @IsOptional() @Matches(YMD) startDate?: string;
  @IsOptional() @Matches(YMD) dueDate?: string;
  @IsOptional() @IsArray() @IsString({ each: true }) tags?: string[];
  @IsOptional() @IsMongoId() bomId?: string | null;
  /** furniture: the plant producing it */
  @IsOptional() @IsMongoId() plantId?: string;
  @IsOptional() @IsNumber() @Min(0) bomQuantity?: number | null;
}

export class SetStatusDto {
  @IsString() @IsNotEmpty() status: string;
  @IsOptional() @IsBoolean() force?: boolean;
}

export class ReorderDto {
  @IsArray() @IsMongoId({ each: true }) ids: string[];
}

export class AttachmentDto {
  @IsString() key: string;
  @IsString() name: string;
  @IsOptional() @IsNumber() size?: number;
  @IsOptional() @IsString() contentType?: string;
}

export class CommentDto {
  @IsOptional() @IsString() body?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(10) @ValidateNested({ each: true }) @Type(() => AttachmentDto) attachments?: AttachmentDto[];
}

export class WorkflowStatusDto {
  @IsString() @Matches(/^[a-z0-9_]{1,40}$/) key: string;
  @IsString() @IsNotEmpty() name: string;
  @IsOptional() @Matches(/^#[0-9a-fA-F]{6}$/) color?: string;
  @IsIn(['todo', 'active', 'blocked', 'done', 'cancelled']) category: string;
}

export class WorkflowDto {
  @IsString() @IsNotEmpty() name: string;
  @IsArray() @ArrayMaxSize(30) @ValidateNested({ each: true }) @Type(() => WorkflowStatusDto) statuses: WorkflowStatusDto[];
  @IsOptional() @IsBoolean() isDefault?: boolean;
}

export class TemplateItemDto {
  @IsString() @Matches(/^[A-Za-z0-9_-]{1,40}$/) key: string;
  @IsString() @IsNotEmpty() name: string;
  @IsOptional() @IsString() description?: string;
  @IsArray() @IsString({ each: true }) dependsOn: string[];
  @IsOptional() @IsNumber() offsetDays?: number;
  @IsOptional() @IsArray() @IsString({ each: true }) tags?: string[];
}

export class TemplateDto {
  @IsOptional() @IsIn(['studio', 'furniture', 'execution']) kind?: 'studio' | 'furniture' | 'execution';
  @IsString() @IsNotEmpty() name: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsMongoId() workflowId?: string;
  @IsOptional() @IsMongoId() trackerTemplateId?: string;
  @IsArray() @ArrayMaxSize(500) @ValidateNested({ each: true }) @Type(() => TemplateItemDto) items: TemplateItemDto[];
}

export class TrackerDto {
  @IsOptional() @IsIn(['studio', 'furniture', 'execution']) kind?: 'studio' | 'furniture' | 'execution';
  @IsArray() @IsString({ each: true }) statusOptions: string[];
  @IsArray() @IsObject({ each: true }) stages: any[];
}

export class TrackerTemplateDto extends TrackerDto {
  @IsString() @IsNotEmpty() name: string;
}

export class AllDeliverablesQuery {
  @IsOptional() @IsIn(['studio', 'furniture', 'execution']) kind?: 'studio' | 'furniture' | 'execution';
  @IsOptional() @IsMongoId() projectId?: string;
  @IsOptional() @IsMongoId() ownerId?: string;
  @IsOptional() @IsIn(['todo', 'active', 'blocked', 'done', 'cancelled', 'open']) statusCategory?: string;
  @IsOptional() @IsString() overdue?: string;
  @IsOptional() @IsString() blocked?: string;
  @IsOptional() @IsString() mine?: string;
  @IsOptional() @IsString() q?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(200) limit?: number;
}

export class DeliverableProgressDto {
  /** m - leave both out (null) to go back to progress by status only */
  @IsOptional() @IsNumber() @Min(0) done?: number | null;
  /** n */
  @IsOptional() @IsNumber() @Min(0.0001) total?: number | null;
  @IsOptional() @IsString() unit?: string;
}
export class WeightDto {
  @IsMongoId() deliverableId: string;
  @IsNumber() @Min(0.01) @Max(10000) weight: number;
}
export class ProjectWeightsDto {
  @IsArray() @ArrayMinSize(1) @ValidateNested({ each: true }) @Type(() => WeightDto) weights: WeightDto[];
}

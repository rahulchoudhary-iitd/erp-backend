import { IsIn, IsMongoId, IsNotEmpty, IsNumber, IsOptional, IsString, Matches, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';

export class StartTimerDto {
  /** what you are working on; with a task the task's title is used and this is ignored */
  @IsOptional() @IsString() title?: string;
  @IsOptional() @IsMongoId() taskId?: string;
  @IsOptional() @IsMongoId() projectId?: string;
}

export class TimeMonthQuery {
  @Type(() => Number) @IsNumber() @Min(2000) @Max(2100) year: number;
  @Type(() => Number) @IsNumber() @Min(1) @Max(12) month: number;
  @IsOptional() @IsMongoId() userId?: string;
}

export class WorkerDto {
  @IsString() @IsNotEmpty() name: string;
  @IsOptional() @IsString() code?: string;
  @IsOptional() @IsString() designation?: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsMongoId() departmentId?: string;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) joiningDate?: string;
  @IsIn(['hourly', 'daily', 'monthly']) salaryType: 'hourly' | 'daily' | 'monthly';
  @IsNumber() @Min(0) rate: number;
  @IsOptional() @IsIn(['active', 'inactive']) status?: 'active' | 'inactive';
  @IsOptional() @IsMongoId() supervisorId?: string;
}

export class UpdateWorkerDto {
  @IsOptional() @IsString() @IsNotEmpty() name?: string;
  @IsOptional() @IsString() designation?: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsMongoId() departmentId?: string | null;
  @IsOptional() @IsIn(['hourly', 'daily', 'monthly']) salaryType?: 'hourly' | 'daily' | 'monthly';
  @IsOptional() @IsNumber() @Min(0) rate?: number;
  @IsOptional() @IsIn(['active', 'inactive']) status?: 'active' | 'inactive';
  @IsOptional() @IsMongoId() supervisorId?: string | null;
}

export class LogDto {
  @IsMongoId() workerId: string;
  /** optional: a log can be made first and given its project / deliverable later */
  @IsOptional() @IsMongoId() projectId?: string | null;
  @IsOptional() @IsMongoId() deliverableId?: string | null;
  /** work on a production order (products) instead of a project / deliverable */
  @IsOptional() @IsMongoId() productionOrderId?: string | null;
  @IsString() startTime: string;
  @IsOptional() @IsString() endTime?: string;
  @IsOptional() @IsNumber() @Min(0) unitsCompleted?: number;
  @IsOptional() @IsNumber() @Min(0) pieceRate?: number;
  @IsOptional() @IsString() note?: string;
}

export class UpdateLogDto {
  /** when either is sent, the two together are the log's new target (null clears); a deliverable implies its project */
  @IsOptional() @IsMongoId() projectId?: string | null;
  @IsOptional() @IsMongoId() deliverableId?: string | null;
  @IsOptional() @IsMongoId() productionOrderId?: string | null;
  @IsOptional() @IsString() startTime?: string;
  @IsOptional() @IsString() endTime?: string;
  @IsOptional() @IsNumber() @Min(0) unitsCompleted?: number;
  @IsOptional() @IsNumber() @Min(0) pieceRate?: number;
  @IsOptional() @IsString() note?: string;
}

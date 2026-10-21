import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsInt, IsMongoId, IsNotEmpty, IsObject, IsOptional, IsString, Matches, Max, Min, ValidateNested } from 'class-validator';
import { AttachmentDto } from '../projects/projects.dto';

export class PostDto {
  @IsString() @IsNotEmpty() scheduledAt: string;
  @IsString() @IsNotEmpty() topic: string;
  @IsOptional() @IsString() postType?: string;
  @IsOptional() @IsArray() @IsString({ each: true }) channels?: string[];
  @IsOptional() @IsString() copy?: string;
  @IsOptional() @IsMongoId() assigneeId?: string;
}

export class UpdatePostDto {
  @IsOptional() @IsString() scheduledAt?: string;
  @IsOptional() @IsString() @IsNotEmpty() topic?: string;
  @IsOptional() @IsString() postType?: string;
  @IsOptional() @IsArray() @IsString({ each: true }) channels?: string[];
  @IsOptional() @IsString() copy?: string;
  @IsOptional() @IsMongoId() assigneeId?: string | null;
  @IsOptional() @IsObject() stages?: Record<string, boolean>;
  @IsOptional() @IsArray() @ArrayMaxSize(20) @ValidateNested({ each: true }) @Type(() => AttachmentDto) assets?: AttachmentDto[];
}

export class BulkPostsDto {
  @IsArray() @ArrayMaxSize(500) @ValidateNested({ each: true }) @Type(() => PostDto) rows: PostDto[];
}

export class StageDto {
  @IsString() @Matches(/^[a-z0-9_]{1,30}$/) key: string;
  @IsString() @IsNotEmpty() label: string;
  @IsBoolean() approvalRequired: boolean;
  @IsArray() @IsString({ each: true }) requires: string[];
  @IsInt() @Min(0) @Max(60) slaDaysBeforePublish: number;
}

export class ContentSettingsDto {
  @IsOptional() @IsArray() @ArrayMaxSize(15) @ValidateNested({ each: true }) @Type(() => StageDto) pipeline?: StageDto[];
  @IsOptional() @IsArray() @IsString({ each: true }) channels?: string[];
  @IsOptional() @IsArray() @IsString({ each: true }) postTypes?: string[];
  @IsOptional() @IsInt() @Min(0) @Max(28) calendarReminderDays?: number;
}

export class CalQuery {
  @Type(() => Number) @IsInt() @Min(2000) @Max(2100) year: number;
  @Type(() => Number) @IsInt() @Min(1) @Max(12) month: number;
}

import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsInt, IsISO8601, IsMongoId, IsNotEmpty, IsNumber, IsOptional, IsString, MaxLength, Min, ValidateNested } from 'class-validator';

export class ChatFileDto {
  @IsString() @IsNotEmpty() key: string;
  @IsString() @IsNotEmpty() name: string;
  @IsOptional() @IsNumber() size?: number;
  @IsOptional() @IsString() contentType?: string;
}
export class DirectDto {
  @IsMongoId() userId: string;
}
export class GroupDto {
  @IsString() @IsNotEmpty() @MaxLength(80) name: string;
  @IsOptional() @IsString() @MaxLength(500) description?: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(500) @IsMongoId({ each: true }) memberIds: string[];
}
export class UpdateGroupDto {
  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(80) name?: string;
  @IsOptional() @IsString() @MaxLength(500) description?: string;
}
export class MembersDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(500) @IsMongoId({ each: true }) userIds: string[];
}
export class RoleDto {
  @IsIn(['admin', 'member']) role: 'admin' | 'member';
}
export class MuteDto {
  @IsBoolean() muted: boolean;
}
export class SendDto {
  @IsOptional() @IsString() @MaxLength(4000) text?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(10) @ValidateNested({ each: true }) @Type(() => ChatFileDto) attachments?: ChatFileDto[];
  @IsOptional() @IsMongoId() replyToId?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(50) @IsMongoId({ each: true }) mentions?: string[];
}
export class EditDto {
  @IsString() @IsNotEmpty() @MaxLength(4000) text: string;
}
export class ReactDto {
  @IsString() @IsNotEmpty() @MaxLength(16) emoji: string;
}
export class MessagesQuery {
  /** older page: messages before this message id */
  @IsOptional() @IsMongoId() before?: string;
  /** poll: messages created or changed (edited, reacted, deleted) after this server time */
  @IsOptional() @IsISO8601() since?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) limit?: number;
}

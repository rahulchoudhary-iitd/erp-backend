import { Type } from 'class-transformer';
import { IsInt, IsNotEmpty, IsObject, IsOptional, IsString, IsUrl, Max, Min, ValidateNested } from 'class-validator';

export class PrefsDto {
  /** { chat: { push: true, email: false }, execution: {...} } */
  @IsObject() channels: Record<string, { push?: boolean; email?: boolean }>;
}
export class PushKeysDto {
  @IsString() @IsNotEmpty() p256dh: string;
  @IsString() @IsNotEmpty() auth: string;
}
export class PushSubscriptionDto {
  @IsUrl({ protocols: ['https'], require_protocol: true, require_tld: true }) endpoint: string;
  @ValidateNested() @Type(() => PushKeysDto) keys: PushKeysDto;
  /** the endpoint this browser had before (its registration changed): removed so pushes stop going nowhere */
  @IsOptional() @IsString() replaces?: string;
}
export class PushTestDto {
  @IsString() @IsNotEmpty() endpoint: string;
  /** wait this long first, so there is time to switch to another window */
  @IsOptional() @IsInt() @Min(0) @Max(15) delaySeconds?: number;
}

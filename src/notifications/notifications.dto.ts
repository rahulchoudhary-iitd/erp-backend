import { Type } from 'class-transformer';
import { IsNotEmpty, IsObject, IsString, IsUrl, ValidateNested } from 'class-validator';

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
}

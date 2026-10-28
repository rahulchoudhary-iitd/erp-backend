import { IsEmail, IsNotEmpty, IsString, Matches, MinLength } from 'class-validator';

export class LoginDto {
  @IsEmail() email: string;
  @IsString() @IsNotEmpty() password: string;
}

export class RefreshDto {
  @IsString() @IsNotEmpty() refreshToken: string;
}

export class SetPasswordDto {
  @IsString() @IsNotEmpty() token: string;
  @IsString() @MinLength(8) password: string;
}

export class ForgotPasswordDto {
  @IsEmail() email: string;
}

export class ChangePasswordDto {
  @IsString() @IsNotEmpty() currentPassword: string;
  @IsString() @MinLength(8) newPassword: string;
}

export class RequestEmailChangeDto {
  @IsEmail() email: string;
}

export class VerifyEmailChangeDto {
  @Matches(/^\d{6}$/, { message: 'Enter the 6-digit code' }) code: string;
}

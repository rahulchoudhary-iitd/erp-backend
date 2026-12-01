import { Type } from 'class-transformer';
import { ArrayUnique, IsArray, IsEmail, IsIn, IsNotEmpty, IsNumber, IsObject, IsOptional, IsString, Matches, MaxLength, MinLength, ValidateIf, ValidateNested } from 'class-validator';

export class AdminSeedDto {
  @IsString() @IsNotEmpty() name: string;
  @IsEmail() email: string;
  @IsOptional() @IsString() phone?: string;
}

export class EnterpriseSettingsDto {
  @IsOptional() @IsString() timezone?: string;
  @IsOptional() @IsString() currency?: string;
  @IsOptional() @IsString() locale?: string;
  @IsOptional() @IsString() poPrefix?: string;
  @IsOptional() @IsString() invoicePrefix?: string;
  @IsOptional() @IsNumber() standardHoursPerDay?: number;
  @IsOptional() @IsNumber() standardDaysPerMonth?: number;
  @IsOptional() @IsNumber() defaultTaxPercent?: number;
  @IsOptional() @IsNumber() poApprovalThreshold?: number;
  @IsOptional() @IsString() gstStateCode?: string;
  @IsOptional() @IsString() @MaxLength(5000) poTerms?: string;
}

export class CreateEnterpriseDto {
  @IsString() @IsNotEmpty() name: string;
  @IsOptional() @Matches(/^[a-z0-9][a-z0-9-]{1,40}$/) slug?: string;
  @IsOptional() @IsString() legalName?: string;
  @IsOptional() @IsString() addressLine1?: string;
  @IsOptional() @IsString() addressLine2?: string;
  @IsOptional() @IsString() city?: string;
  @IsOptional() @IsString() state?: string;
  @IsOptional() @IsString() pincode?: string;
  @IsOptional() @IsString() country?: string;
  @IsOptional() @IsString() gstNumber?: string;
  @IsOptional() @IsString() registrationNumber?: string;
  @IsOptional() @IsEmail() contactEmail?: string;
  @IsOptional() @IsString() contactPhone?: string;
  /** Feature modules to switch on. Core is always included; dependencies are added automatically. */
  @IsArray() @ArrayUnique() @IsString({ each: true }) modules: string[];
  @IsOptional() @ValidateNested() @Type(() => EnterpriseSettingsDto) settings?: EnterpriseSettingsDto;
  @ValidateNested() @Type(() => AdminSeedDto) admin: AdminSeedDto;
}

export class UpdateEnterpriseDto {
  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(120) name?: string;
  // the rest may be sent empty to clear them
  @IsOptional() @IsString() @MaxLength(200) legalName?: string;
  @IsOptional() @IsString() @MaxLength(200) addressLine1?: string;
  @IsOptional() @IsString() @MaxLength(200) addressLine2?: string;
  @IsOptional() @IsString() @MaxLength(80) city?: string;
  @IsOptional() @IsString() @MaxLength(80) state?: string;
  @IsOptional() @IsString() @MaxLength(12) pincode?: string;
  @IsOptional() @IsString() @MaxLength(80) country?: string;
  @IsOptional() @IsString() @MaxLength(20) gstNumber?: string;
  @IsOptional() @IsString() @MaxLength(60) registrationNumber?: string;
  @ValidateIf((o) => o.contactEmail != null && String(o.contactEmail).trim() !== '') @IsEmail() contactEmail?: string;
  @IsOptional() @IsString() @MaxLength(30) contactPhone?: string;
}

export class SetModulesDto {
  @IsArray() @ArrayUnique() @IsString({ each: true }) modules: string[];
}

export class UpdateAdminDto {
  @IsOptional() @IsString() @IsNotEmpty() name?: string;
  @IsOptional() @IsEmail() email?: string;
}

export class SetStatusDto {
  @IsIn(['active', 'suspended']) status: 'active' | 'suspended';
}

export class SetupSuperAdminDto {
  @IsString() @IsNotEmpty() name: string;
  @IsEmail() email: string;
  @IsString() @MinLength(10) password: string;
  @IsOptional() @IsString() setupToken?: string;
}

export class UpdateBrandingDto {
  @IsOptional() @IsString() logoUrl?: string;
  @IsOptional() @Matches(/^#[0-9a-fA-F]{6}$/) primaryColor?: string;
}

export class UpdateOwnSettingsDto {
  @IsOptional() @IsObject() @ValidateNested() @Type(() => EnterpriseSettingsDto) settings?: EnterpriseSettingsDto;
  @IsOptional() @ValidateNested() @Type(() => UpdateBrandingDto) branding?: UpdateBrandingDto;
  @IsOptional() @IsString() @IsNotEmpty() name?: string;
  /** the company's official name, printed on purchase orders (empty clears it) */
  @IsOptional() @IsString() @MaxLength(200) legalName?: string;
  @IsOptional() @IsString() addressLine1?: string;
  @IsOptional() @IsString() city?: string;
  @IsOptional() @IsString() state?: string;
  @IsOptional() @IsString() pincode?: string;
  @IsOptional() @IsString() gstNumber?: string;
  @IsOptional() @IsEmail() contactEmail?: string;
  @IsOptional() @IsString() contactPhone?: string;
}

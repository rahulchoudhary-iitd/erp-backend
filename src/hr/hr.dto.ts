import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsMongoId, IsNotEmpty, IsNumber, IsOptional, IsString, Matches, Max, Min, ValidateNested } from 'class-validator';

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const HM = /^([01]\d|2[0-3]):[0-5]\d$/;

export class MonthQuery {
  @Type(() => Number) @IsInt() @Min(2000) @Max(2100) year: number;
  @Type(() => Number) @IsInt() @Min(1) @Max(12) month: number;
  @IsOptional() @IsMongoId() departmentId?: string;
  @IsOptional() @IsString() q?: string;
  @IsOptional() @IsIn(['xlsx', 'csv']) format?: 'xlsx' | 'csv';
}

export class WeeklyOffDto {
  @IsInt() @Min(0) @Max(6) weekday: number;
  @IsArray() @IsInt({ each: true }) @Min(1, { each: true }) @Max(5, { each: true }) weeks: number[];
}

export class SlabDto {
  @IsOptional() @IsNumber() @Min(1) upToMinutes: number | null;
  @IsNumber() @Min(0) @Max(1) fraction: number;
  @IsBoolean() graceEligible: boolean;
}

export class ShiftDto {
  @IsString() @IsNotEmpty() name: string;
  @Matches(HM) startTime: string;
  @Matches(HM) endTime: string;
  @IsArray() @ValidateNested({ each: true }) @Type(() => WeeklyOffDto) weeklyOffs: WeeklyOffDto[];
  @IsOptional() @IsInt() @Min(0) @Max(120) lateToleranceMinutes?: number;
  @IsOptional() @IsInt() @Min(0) @Max(120) earlyExitToleranceMinutes?: number;
  @IsOptional() @IsInt() @Min(0) @Max(31) graceBudgetPerMonth?: number;
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => SlabDto) slabs?: SlabDto[];
  @IsOptional() @IsIn(['absent', 'half', 'present']) singlePunch?: 'absent' | 'half' | 'present';
  @IsOptional() @IsInt() @Min(1) @Max(120) minPunchGapMinutes?: number;
  @IsOptional() @IsBoolean() isDefault?: boolean;
}

export class DeviceDto {
  @IsString() @IsNotEmpty() serial: string;
  @IsString() @IsNotEmpty() name: string;
  @IsOptional() @IsString() location?: string;
  @IsOptional() @IsString() timezone?: string;
}

export class UpdateDeviceDto {
  @IsOptional() @IsString() @IsNotEmpty() name?: string;
  @IsOptional() @IsString() location?: string;
  @IsOptional() @IsString() timezone?: string;
  @IsOptional() @IsIn(['active', 'disabled']) status?: 'active' | 'disabled';
}

export class SiteDto {
  @IsString() @IsNotEmpty() name: string;
  @IsNumber() @Min(-90) @Max(90) lat: number;
  @IsNumber() @Min(-180) @Max(180) lng: number;
  @IsOptional() @IsNumber() @Min(10) @Max(50000) radiusMeters?: number;
  @IsOptional() @IsBoolean() active?: boolean;
}

export class AttendanceSettingsDto {
  @IsOptional() @IsInt() @Min(0) lockAfterDays?: number;
}

export class CheckInDto {
  @IsOptional() @IsNumber() @Min(-90) @Max(90) lat?: number;
  @IsOptional() @IsNumber() @Min(-180) @Max(180) lng?: number;
  @IsOptional() @IsNumber() accuracy?: number;
}

export class ManualPunchDto {
  @IsMongoId() userId: string;
  @Matches(YMD) date: string;
  @Matches(HM) time: string;
  @IsOptional() @IsString() note?: string;
}

export class ImportRowDto {
  @IsString() @IsNotEmpty() identifier: string;
  @IsString() @IsNotEmpty() datetime: string;
}
export class ImportPunchesDto {
  @IsArray() @ArrayMaxSize(20000) @ValidateNested({ each: true }) @Type(() => ImportRowDto) rows: ImportRowDto[];
}

export class MapPinDto {
  @IsString() @IsNotEmpty() pin: string;
  @IsMongoId() userId: string;
}

export class DeductionDto {
  @IsMongoId() userId: string;
  @Matches(YMD) date: string;
  @IsNumber() @Min(0.05) @Max(1) fraction: number;
  @IsString() @IsNotEmpty() reason: string;
}

export class RegularisationDto {
  @Matches(YMD) date: string;
  @IsIn(['in', 'out', 'both']) type: 'in' | 'out' | 'both';
  @IsOptional() @Matches(HM) inTime?: string;
  @IsOptional() @Matches(HM) outTime?: string;
  @IsString() @IsNotEmpty() reason: string;
}

export class ExtraWorkDto {
  @Matches(YMD) date: string;
  @Matches(HM) startTime: string;
  @Matches(HM) endTime: string;
  @IsString() @IsNotEmpty() reason: string;
}

export class DecisionDto {
  @IsOptional() @IsString() note?: string;
}

export class HolidayDto {
  @Matches(YMD) date: string;
  @IsString() @IsNotEmpty() name: string;
  @IsOptional() @IsIn(['public', 'company', 'optional']) kind?: 'public' | 'company' | 'optional';
  @IsOptional() @IsArray() @IsMongoId({ each: true }) departmentIds?: string[];
}
export class HolidaysDto {
  @IsArray() @ArrayMaxSize(400) @ValidateNested({ each: true }) @Type(() => HolidayDto) items: HolidayDto[];
}

// ---- leave
export class LeaveTypeDto {
  @IsString() @IsNotEmpty() name: string;
  @IsString() @IsNotEmpty() code: string;
  @IsOptional() @IsBoolean() paid?: boolean;
  @IsOptional() @IsNumber() @Min(0) annualQuota?: number;
  @IsOptional() @IsBoolean() unlimited?: boolean;
  @IsOptional() @IsNumber() @Min(0) carryForwardMax?: number;
  @IsOptional() @IsBoolean() allowHalfDay?: boolean;
  @IsOptional() @IsBoolean() requiresApproval?: boolean;
  @IsOptional() @IsInt() @Min(0) minNoticeDays?: number;
  @IsOptional() @Matches(/^#[0-9a-fA-F]{6}$/) color?: string;
  @IsOptional() @IsBoolean() active?: boolean;
}

export class LeaveRequestDto {
  @IsMongoId() leaveTypeId: string;
  @Matches(YMD) startDate: string;
  @Matches(YMD) endDate: string;
  @IsOptional() @IsIn(['first', 'second']) halfDay?: 'first' | 'second';
  @IsString() @IsNotEmpty() reason: string;
}

export class AdjustBalanceDto {
  @IsMongoId() userId: string;
  @IsMongoId() leaveTypeId: string;
  @IsInt() year: number;
  @IsNumber() delta: number;
  @IsString() @IsNotEmpty() note: string;
}

export class PolicyDto {
  @IsString() @IsNotEmpty() name: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsBoolean() biometric?: boolean;
  @IsOptional() @IsArray() @IsString({ each: true }) deviceSerials?: string[];
  @IsOptional() @IsBoolean() siteCheckIn?: boolean;
  @IsOptional() @IsArray() @IsMongoId({ each: true }) siteIds?: string[];
  @IsOptional() @IsBoolean() remoteCheckIn?: boolean;
  @IsOptional() @IsBoolean() requireLocation?: boolean;
}

export class PolicyPeopleDto {
  @IsArray() @IsMongoId({ each: true }) userIds: string[];
}

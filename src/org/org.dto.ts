import { IsArray, IsBoolean, IsEmail, IsIn, IsMongoId, IsNotEmpty, IsNumber, IsOptional, IsString, Matches, Min } from 'class-validator';
import { PageQuery } from '../common/utils/pagination';

const YMD = /^\d{4}-\d{2}-\d{2}$/;

export class CreateUserDto {
  @IsString() @IsNotEmpty() name: string;
  @IsEmail() email: string;
  @IsMongoId() roleId: string;
  @IsOptional() @IsMongoId() departmentId?: string;
  @IsOptional() @IsMongoId() managerId?: string;
  @IsOptional() @IsString() employeeCode?: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsString() designation?: string;
  @IsOptional() @Matches(YMD) joiningDate?: string;
  @IsOptional() @IsString() biometricId?: string;
  @IsOptional() @IsMongoId() shiftId?: string;
  @IsOptional() @IsNumber() @Min(0) hourlyRate?: number;
  @IsOptional() @IsBoolean() attendanceTracked?: boolean;
  /** send the invitation e-mail (default true) */
  @IsOptional() @IsBoolean() sendInvite?: boolean;
  /** furniture plants the person works at; allPlants = every plant, also future ones (the default) */
  @IsOptional() @IsArray() @IsMongoId({ each: true }) plantIds?: string[];
  @IsOptional() @IsBoolean() allPlants?: boolean;
}

export class UpdateUserDto {
  @IsOptional() @IsString() @IsNotEmpty() name?: string;
  @IsOptional() @IsMongoId() roleId?: string;
  @IsOptional() @IsMongoId() departmentId?: string | null;
  @IsOptional() @IsMongoId() managerId?: string | null;
  @IsOptional() @IsString() employeeCode?: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsString() designation?: string;
  @IsOptional() @Matches(YMD) joiningDate?: string;
  @IsOptional() @Matches(YMD) exitDate?: string | null;
  @IsOptional() @IsString() biometricId?: string | null;
  @IsOptional() @IsMongoId() shiftId?: string | null;
  @IsOptional() @IsNumber() @Min(0) hourlyRate?: number;
  @IsOptional() @IsBoolean() attendanceTracked?: boolean;
  @IsOptional() @IsIn(['active', 'disabled']) status?: 'active' | 'disabled';
  @IsOptional() @IsArray() @IsMongoId({ each: true }) plantIds?: string[];
  @IsOptional() @IsBoolean() allPlants?: boolean;
}

export class UserQuery extends PageQuery {
  @IsOptional() @IsMongoId() departmentId?: string;
  @IsOptional() @IsMongoId() roleId?: string;
  @IsOptional() @IsMongoId() managerId?: string;
  @IsOptional() @IsIn(['invited', 'active', 'disabled']) status?: string;
}

export class RoleDto {
  @IsString() @IsNotEmpty() name: string;
  @IsOptional() @IsString() description?: string;
  @IsArray() @IsString({ each: true }) permissions: string[];
}

export class DepartmentDto {
  @IsString() @IsNotEmpty() name: string;
  @IsOptional() @IsString() code?: string;
  @IsOptional() @IsMongoId() headId?: string | null;
  @IsOptional() @IsMongoId() parentId?: string | null;
}

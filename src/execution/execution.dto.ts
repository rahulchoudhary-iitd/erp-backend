import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsInt, IsMongoId, IsNotEmpty, IsNumber, IsOptional, IsString, Matches, Min, ValidateNested } from 'class-validator';

const pos = () => Min(0.0001);

export class ExecItemDto {
  @IsString() @IsNotEmpty() name: string;
  @IsString() @IsNotEmpty() unit: string;
  @IsOptional() @IsString() group?: string;
  @IsOptional() @IsNumber() @Min(0) storeQty?: number;
  @IsOptional() @IsNumber() @Min(0) reorderLevel?: number;
}
export class UpdateExecItemDto {
  @IsOptional() @IsString() @IsNotEmpty() name?: string;
  @IsOptional() @IsString() @IsNotEmpty() unit?: string;
  @IsOptional() @IsString() group?: string;
  @IsOptional() @IsNumber() @Min(0) reorderLevel?: number | null;
  @IsOptional() @IsBoolean() active?: boolean;
}
export class ImportRowDto {
  @IsString() name: string;
  @IsString() unit: string;
  @IsOptional() @IsString() group?: string;
  @IsOptional() @IsNumber() @Min(0) qty?: number;
}
export class ImportExecItemsDto {
  @IsArray() @ArrayMaxSize(3000) @ValidateNested({ each: true }) @Type(() => ImportRowDto) rows: ImportRowDto[];
}
export class AdjustStoreDto {
  @IsNumber() delta: number;
  @IsString() @IsNotEmpty() reason: string;
}
export class ExecVendorDto {
  @IsString() @IsNotEmpty() name: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsBoolean() active?: boolean;
}
export class AssignSiteDto {
  @IsOptional() @IsMongoId() supervisorId?: string | null;
  @IsOptional() @IsMongoId() managerId?: string | null;
}

export class FileRefDto {
  @IsString() key: string;
  @IsString() name: string;
}
export class ExecLineDto {
  @IsMongoId() itemId: string;
  @IsNumber() @pos() qty: number;
  @IsOptional() @IsString() notes?: string;
  @IsOptional() @ValidateNested() @Type(() => FileRefDto) image?: FileRefDto;
}
export class CreateExecRequestDto {
  @IsMongoId() projectId: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(100) @ValidateNested({ each: true }) @Type(() => ExecLineDto) lines: ExecLineDto[];
}
export class SiteQtyDto {
  @IsMongoId() siteId: string;
  @IsNumber() @pos() qty: number;
}
export class AllocateDto {
  @IsOptional() @IsNumber() @Min(0) fromStore?: number;
  @IsOptional() @IsNumber() @Min(0) localPurchase?: number;
  @IsOptional() @IsNumber() @Min(0) purchase?: number;
  @IsOptional() @IsMongoId() vendorId?: string;
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => SiteQtyDto) siteToSite?: SiteQtyDto[];
}
export class ReceiveDto {
  @IsOptional() @IsNumber() @Min(0) fromStore?: number;
  @IsOptional() @IsNumber() @Min(0) localPurchase?: number;
  @IsOptional() @IsNumber() @Min(0) purchase?: number;
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => SiteQtyDto) siteToSite?: SiteQtyDto[];
}
export class ReasonDto {
  @IsOptional() @IsString() reason?: string;
}
export class ReqQuery {
  @IsOptional() @IsMongoId() projectId?: string;
  @IsOptional() @IsString() status?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) limit?: number;
}

export class TxnQuery {
  @IsOptional() @IsIn(['store', 'site']) scope?: 'store' | 'site';
  @IsOptional() @IsMongoId() projectId?: string;
  @IsOptional() @IsMongoId() itemId?: string;
  @IsOptional() @IsString() type?: string;
  @IsOptional() @IsString() q?: string;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) from?: string;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) to?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) limit?: number;
}

export class StorePurchaseDto {
  @IsMongoId() itemId: string;
  @IsNumber() @pos() qty: number;
  @IsOptional() @IsMongoId() vendorId?: string;
}
export class QuoteDto {
  @IsString() @IsNotEmpty() vendorName: string;
  @IsNumber() @Min(0) price: number;
}
export class SetVendorDto {
  @IsMongoId() vendorId: string;
}
export class DecideDto {
  @IsBoolean() approve: boolean;
}
export class InvoiceDto {
  @IsString() key: string;
  @IsString() name: string;
}
export class PurchaseQuery {
  @IsOptional() @IsString() status?: string;
  @IsOptional() @IsString() type?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) limit?: number;
}

export class CreateReturnDto {
  @IsMongoId() projectId: string;
  @IsMongoId() itemId: string;
  @IsNumber() @pos() qty: number;
  @IsOptional() @IsString() reason?: string;
}
export class ApproveReturnDto {
  @IsBoolean() toVendor: boolean;
}
export class ReceiveReturnDto {
  @IsOptional() @IsNumber() @pos() qty?: number;
}
export class RangeQuery {
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) from?: string;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) to?: string;
  @IsOptional() @IsString() format?: 'json' | 'csv' | 'xlsx';
}

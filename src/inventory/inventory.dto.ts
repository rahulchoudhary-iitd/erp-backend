import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsMongoId, IsNotEmpty, IsNumber, IsOptional, IsString, Matches, Min, ValidateNested } from 'class-validator';
import { PageQuery } from '../common/utils/pagination';

const pos = () => Min(0.0001);

export class NameCodeDto {
  @IsString() @IsNotEmpty() name: string;
  @IsOptional() @IsString() code?: string;
}
export class CategoryDto extends NameCodeDto {
  @IsMongoId() groupId: string;
}

export class ItemDto {
  @IsMongoId() categoryId: string;
  @IsString() @IsNotEmpty() name: string;
  @IsOptional() @IsString() sku?: string;
  @IsString() @IsNotEmpty() unit: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsNumber() @Min(0) reorderLevel?: number;
  @IsOptional() @IsNumber() @Min(0) openingQty?: number;
  @IsOptional() @IsNumber() @Min(0) openingUnitCost?: number;
  @IsOptional() @IsMongoId() openingLocationId?: string;
}
export class UpdateItemDto {
  @IsOptional() @IsMongoId() categoryId?: string;
  @IsOptional() @IsString() @IsNotEmpty() name?: string;
  @IsOptional() @IsString() sku?: string;
  @IsOptional() @IsString() @IsNotEmpty() unit?: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsNumber() @Min(0) reorderLevel?: number | null;
  @IsOptional() @IsBoolean() active?: boolean;
}

export class LocationDto {
  @IsString() @IsNotEmpty() name: string;
  @IsOptional() @IsString() code?: string;
  @IsOptional() @IsIn(['store', 'site', 'floor', 'other']) kind?: 'store' | 'site' | 'floor' | 'other';
  @IsOptional() @IsMongoId() projectId?: string | null;
  @IsOptional() @IsBoolean() isDefault?: boolean;
  @IsOptional() @IsBoolean() active?: boolean;
}

export class StockQuery extends PageQuery {
  @IsOptional() @IsMongoId() categoryId?: string;
  @IsOptional() @IsMongoId() groupId?: string;
  @IsOptional() @IsMongoId() locationId?: string;
  @IsOptional() @IsString() lowOnly?: string;
  @IsOptional() @IsString() includeInactive?: string;
}

export class LedgerQuery extends PageQuery {
  @IsOptional() @IsMongoId() itemId?: string;
  @IsOptional() @IsMongoId() locationId?: string;
  @IsOptional() @IsMongoId() deliverableId?: string;
  @IsOptional() @IsMongoId() projectId?: string;
  @IsOptional() @IsString() type?: string;
}

export class ImportRowDto {
  @IsString() group: string;
  @IsString() category: string;
  @IsString() name: string;
  @IsString() unit: string;
  @IsOptional() @IsString() sku?: string;
  @IsOptional() reorderLevel?: number;
  @IsOptional() openingQty?: number;
  @IsOptional() unitCost?: number;
  @IsOptional() @IsString() location?: string;
}
export class ImportItemsDto {
  @IsArray() @ArrayMaxSize(5000) @ValidateNested({ each: true }) @Type(() => ImportRowDto) rows: ImportRowDto[];
}

export class BomLineDto {
  @IsMongoId() itemId: string;
  @IsNumber() @pos() qtyPerUnit: number;
}
export class BomDto {
  @IsString() @IsNotEmpty() name: string;
  @IsOptional() @IsString() description?: string;
  @IsArray() @ValidateNested({ each: true }) @Type(() => BomLineDto) lines: BomLineDto[];
  @IsOptional() @IsBoolean() active?: boolean;
}

export class DestinationDto {
  @IsIn(['work', 'location']) kind: 'work' | 'location';
  @IsOptional() @IsMongoId() locationId?: string;
}
export class RequestLineDto {
  @IsMongoId() itemId: string;
  @IsNumber() @pos() qty: number;
  @IsOptional() @IsString() note?: string;
}
export class CreateRequestDto {
  @IsOptional() @IsMongoId() projectId?: string;
  @IsOptional() @IsMongoId() deliverableId?: string;
  @IsOptional() @ValidateNested() @Type(() => DestinationDto) destination?: DestinationDto;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => RequestLineDto) lines: RequestLineDto[];
  @IsOptional() @IsString() notes?: string;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) neededBy?: string;
}
export class FromBomDto {
  @IsMongoId() deliverableId: string;
  @IsOptional() @ValidateNested() @Type(() => DestinationDto) destination?: DestinationDto;
}
export class ApproveLineDto {
  @IsMongoId() lineId: string;
  @IsNumber() @Min(0) approvedQty: number;
}
export class ApproveRequestDto {
  @IsArray() @ValidateNested({ each: true }) @Type(() => ApproveLineDto) lines: ApproveLineDto[];
}
export class ReasonDto {
  @IsOptional() @IsString() reason?: string;
}
export class ProvideDto {
  @IsNumber() @pos() qty: number;
  @IsOptional() @IsMongoId() fromLocationId?: string;
}
export class LocalPurchaseDto {
  @IsNumber() @pos() qty: number;
  @IsNumber() @Min(0) unitCost: number;
  @IsOptional() @IsString() vendorName?: string;
  @IsOptional() @IsString() billNo?: string;
}
export class TransferDto {
  @IsMongoId() fromLocationId: string;
  @IsMongoId() toLocationId: string;
  @IsMongoId() itemId: string;
  @IsNumber() @pos() qty: number;
  @IsOptional() @IsString() note?: string;
}
export class ConsumeDto {
  @IsMongoId() locationId: string;
  @IsMongoId() itemId: string;
  @IsNumber() @pos() qty: number;
  @IsOptional() @IsMongoId() projectId?: string;
  @IsOptional() @IsMongoId() deliverableId?: string;
  @IsOptional() @IsString() note?: string;
}

export class RequestQuery extends PageQuery {
  @IsOptional() @IsString() status?: string;
  @IsOptional() @IsString() mine?: string;
  @IsOptional() @IsMongoId() projectId?: string;
  @IsOptional() @IsMongoId() deliverableId?: string;
  @IsOptional() @IsString() actionable?: string;
}

export class CreateReturnDto {
  @IsMongoId() itemId: string;
  @IsNumber() @pos() qty: number;
  @IsOptional() @IsMongoId() deliverableId?: string;
  @IsOptional() @IsMongoId() projectId?: string;
  @IsOptional() @IsMongoId() fromLocationId?: string;
  @IsOptional() @IsIn(['store', 'vendor']) returnTo?: 'store' | 'vendor';
  @IsOptional() @IsMongoId() toLocationId?: string;
  @IsOptional() @IsMongoId() vendorId?: string;
  @IsOptional() @IsString() reason?: string;
}

export class CreateAdjustmentDto {
  @IsMongoId() itemId: string;
  @IsOptional() @IsMongoId() locationId?: string;
  @IsIn(['increase', 'decrease', 'wastage']) kind: 'increase' | 'decrease' | 'wastage';
  @IsNumber() @pos() qty: number;
  @IsOptional() @IsNumber() @Min(0) unitCost?: number;
  @IsString() @IsNotEmpty() reason: string;
  @IsOptional() @IsMongoId() deliverableId?: string;
}

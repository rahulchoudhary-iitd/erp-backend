import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsMongoId, IsNotEmpty, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import { PageQuery } from '../common/utils/pagination';
import { MOVE_KINDS } from './products.schemas';

const YMD = /^\d{4}-\d{2}-\d{2}$/;

export class ImageDto {
  @IsString() @IsNotEmpty() key: string;
  @IsString() @IsNotEmpty() name: string;
  @IsOptional() @IsNumber() size?: number;
  @IsOptional() @IsString() contentType?: string;
}
export class LabelValueDto {
  @IsString() @MaxLength(80) label: string;
  @IsOptional() @IsString() @MaxLength(500) value?: string;
}

export class VariantDto {
  @IsString() @IsNotEmpty() @MaxLength(120) name: string;
  @IsOptional() @IsString() @MaxLength(60) sku?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(30) @ValidateNested({ each: true }) @Type(() => LabelValueDto) attributes?: LabelValueDto[];
  @IsOptional() @IsNumber() @Min(0) sellingPrice?: number | null;
  @IsOptional() @IsMongoId() bomId?: string | null;
  @IsOptional() @IsNumber() @Min(0) minStock?: number | null;
  @IsOptional() @IsNumber() @Min(0) labourEstimate?: number | null;
  @IsOptional() @IsArray() @ArrayMaxSize(20) @ValidateNested({ each: true }) @Type(() => ImageDto) images?: ImageDto[];
  @IsOptional() @IsBoolean() active?: boolean;
}
export class UpdateVariantDto {
  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(120) name?: string;
  @IsOptional() @IsString() @MaxLength(60) sku?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(30) @ValidateNested({ each: true }) @Type(() => LabelValueDto) attributes?: LabelValueDto[];
  @IsOptional() @IsNumber() @Min(0) sellingPrice?: number | null;
  @IsOptional() @IsMongoId() bomId?: string | null;
  @IsOptional() @IsNumber() @Min(0) minStock?: number | null;
  @IsOptional() @IsNumber() @Min(0) labourEstimate?: number | null;
  @IsOptional() @IsArray() @ArrayMaxSize(20) @ValidateNested({ each: true }) @Type(() => ImageDto) images?: ImageDto[];
  @IsOptional() @IsBoolean() active?: boolean;
}

export class ProductDto {
  @IsString() @IsNotEmpty() @MaxLength(160) name: string;
  @IsOptional() @IsString() @MaxLength(40) code?: string;
  @IsOptional() @IsString() @MaxLength(80) category?: string;
  @IsOptional() @IsString() @MaxLength(5000) description?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(50) @ValidateNested({ each: true }) @Type(() => LabelValueDto) specs?: LabelValueDto[];
  @IsOptional() @IsArray() @ArrayMaxSize(20) @ValidateNested({ each: true }) @Type(() => ImageDto) images?: ImageDto[];
  @IsOptional() @IsString() @MaxLength(20) unit?: string;
  @IsOptional() @IsString() @MaxLength(20) hsn?: string;
  @IsOptional() @IsNumber() @Min(0) @Max(100) taxPercent?: number | null;
  @IsOptional() @IsNumber() @Min(0) sellingPrice?: number;
  @IsOptional() @IsNumber() @Min(0) minStock?: number | null;
  @IsOptional() @IsMongoId() bomId?: string | null;
  @IsOptional() @IsNumber() @Min(0) labourEstimate?: number;
  /** SKU of the single (default) variant when no variants are given */
  @IsOptional() @IsString() @MaxLength(60) sku?: string;
  @IsOptional() @IsBoolean() active?: boolean;
  /** the product's variants; none = one "Standard" variant */
  @IsOptional() @IsArray() @ArrayMaxSize(100) @ValidateNested({ each: true }) @Type(() => VariantDto) variants?: VariantDto[];
}
export class UpdateProductDto {
  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(160) name?: string;
  @IsOptional() @IsString() @MaxLength(40) code?: string;
  @IsOptional() @IsString() @MaxLength(80) category?: string;
  @IsOptional() @IsString() @MaxLength(5000) description?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(50) @ValidateNested({ each: true }) @Type(() => LabelValueDto) specs?: LabelValueDto[];
  @IsOptional() @IsArray() @ArrayMaxSize(20) @ValidateNested({ each: true }) @Type(() => ImageDto) images?: ImageDto[];
  @IsOptional() @IsString() @MaxLength(20) unit?: string;
  @IsOptional() @IsString() @MaxLength(20) hsn?: string;
  @IsOptional() @IsNumber() @Min(0) @Max(100) taxPercent?: number | null;
  @IsOptional() @IsNumber() @Min(0) sellingPrice?: number;
  @IsOptional() @IsNumber() @Min(0) minStock?: number | null;
  @IsOptional() @IsMongoId() bomId?: string | null;
  @IsOptional() @IsNumber() @Min(0) labourEstimate?: number;
  @IsOptional() @IsBoolean() active?: boolean;
}
export class ProductQuery {
  @IsOptional() @IsString() q?: string;
  @IsOptional() @IsString() category?: string;
  /** true (default) | false | all */
  @IsOptional() @IsIn(['true', 'false', 'all']) active?: string;
  @IsOptional() @IsIn(['true', 'false']) lowOnly?: string;
}
export class VariantQuery {
  @IsOptional() @IsString() q?: string;
  @IsOptional() @IsMongoId() productId?: string;
  @IsOptional() @IsIn(['true', 'false']) includeInactive?: string;
}

// ---------------------------------------------------------------- production
export class CreateProductionDto {
  @IsMongoId() variantId: string;
  @IsNumber() @Min(0.0001) qty: number;
  @IsOptional() @IsMongoId() plantId?: string;
  /** where finished pieces go (default: the plant's primary store) */
  @IsOptional() @IsMongoId() storeId?: string;
  @IsOptional() @IsMongoId() inchargeId?: string;
  @IsOptional() @Matches(YMD) dueDate?: string;
  @IsOptional() @IsString() @MaxLength(2000) notes?: string;
}
export class UpdateProductionDto {
  @IsOptional() @IsNumber() @Min(0.0001) qty?: number;
  @IsOptional() @IsMongoId() storeId?: string;
  @IsOptional() @IsMongoId() inchargeId?: string | null;
  @IsOptional() @Matches(YMD) dueDate?: string | null;
  @IsOptional() @IsString() @MaxLength(2000) notes?: string;
}
export class StockInDto {
  @IsNumber() @Min(0.0001) qty: number;
  @IsOptional() @IsString() @MaxLength(1000) note?: string;
}
export class NoteDto {
  @IsOptional() @IsString() @MaxLength(1000) note?: string;
  @IsOptional() @IsString() @MaxLength(1000) reason?: string;
}
export class ProductionQuery extends PageQuery {
  /** open = planned or in progress */
  @IsOptional() @IsIn(['open', 'planned', 'in_progress', 'completed', 'cancelled']) status?: string;
  @IsOptional() @IsIn(['true', 'false']) mine?: string;
  @IsOptional() @IsMongoId() productId?: string;
  @IsOptional() @IsMongoId() variantId?: string;
  @IsOptional() @IsMongoId() plantId?: string;
}

// ---------------------------------------------------------------- product stock
export class MoveLineDto {
  @IsMongoId() variantId: string;
  @IsNumber() @Min(0.0001) qty: number;
  /** increases: the price per piece it comes in at (default: the store's average) */
  @IsOptional() @IsNumber() @Min(0) price?: number;
}
export class CreateMoveDto {
  @IsIn(['adjust_in', 'adjust_out', 'transfer']) kind: 'adjust_in' | 'adjust_out' | 'transfer';
  @IsMongoId() storeId: string;
  @IsOptional() @IsMongoId() toStoreId?: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(100) @ValidateNested({ each: true }) @Type(() => MoveLineDto) lines: MoveLineDto[];
  @IsString() @IsNotEmpty() @MaxLength(1000) reason: string;
}
export class MoveQuery extends PageQuery {
  @IsOptional() @IsIn(['pending', 'approved', 'rejected', 'cancelled']) status?: string;
  @IsOptional() @IsIn(MOVE_KINDS as unknown as string[]) kind?: string;
  @IsOptional() @IsMongoId() productionOrderId?: string;
  @IsOptional() @IsMongoId() salesOrderId?: string;
  @IsOptional() @IsMongoId() storeId?: string;
  @IsOptional() @IsIn(['true', 'false']) mine?: string;
}
export class StockOverviewQuery {
  @IsOptional() @IsString() q?: string;
  @IsOptional() @IsMongoId() storeId?: string;
  @IsOptional() @IsIn(['true', 'false']) lowOnly?: string;
}

// ---------------------------------------------------------------- customers & sales
export class CustomerDto {
  @IsOptional() @IsString() @MaxLength(160) name?: string;
  @IsOptional() @IsString() @MaxLength(120) contactName?: string;
  @IsOptional() @IsString() @MaxLength(40) phone?: string;
  @IsOptional() @IsString() @MaxLength(120) email?: string;
  @IsOptional() @IsString() @MaxLength(20) gstin?: string;
  @IsOptional() @IsString() @MaxLength(1000) billingAddress?: string;
  @IsOptional() @IsString() @MaxLength(1000) shippingAddress?: string;
  @IsOptional() @IsString() @MaxLength(60) state?: string;
  @IsOptional() @IsString() @MaxLength(2000) notes?: string;
  @IsOptional() @IsBoolean() active?: boolean;
}
export class CustomerQuery {
  @IsOptional() @IsString() q?: string;
  @IsOptional() @IsIn(['true', 'false', 'all']) active?: string;
}
export class SalesLineDto {
  @IsMongoId() variantId: string;
  @IsNumber() @Min(0.0001) qty: number;
  /** default: the variant's (or product's) selling price */
  @IsOptional() @IsNumber() @Min(0) unitPrice?: number;
  @IsOptional() @IsNumber() @Min(0) @Max(100) taxPercent?: number;
  @IsOptional() @IsString() @MaxLength(300) description?: string;
}
export class CreateSalesOrderDto {
  @IsMongoId() customerId: string;
  @IsOptional() @Matches(YMD) orderDate?: string;
  @IsOptional() @Matches(YMD) expectedDate?: string;
  @IsOptional() @IsString() @MaxLength(80) customerRef?: string;
  @IsOptional() @IsIn(['intra_state', 'inter_state']) taxTreatment?: 'intra_state' | 'inter_state';
  @IsOptional() @IsString() @MaxLength(1000) shippingAddress?: string;
  @IsOptional() @IsString() @MaxLength(2000) notes?: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => SalesLineDto) lines: SalesLineDto[];
  /** confirm straight away */
  @IsOptional() @IsBoolean() confirm?: boolean;
}
export class UpdateSalesOrderDto {
  @IsOptional() @Matches(YMD) orderDate?: string;
  @IsOptional() @Matches(YMD) expectedDate?: string | null;
  @IsOptional() @IsString() @MaxLength(80) customerRef?: string;
  @IsOptional() @IsIn(['intra_state', 'inter_state']) taxTreatment?: 'intra_state' | 'inter_state';
  @IsOptional() @IsString() @MaxLength(1000) shippingAddress?: string;
  @IsOptional() @IsString() @MaxLength(2000) notes?: string;
  @IsOptional() @IsArray() @ArrayMinSize(1) @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => SalesLineDto) lines?: SalesLineDto[];
}
export class DispatchLineDto {
  @IsMongoId() lineId: string;
  @IsNumber() @Min(0) qty: number;
}
export class DispatchDto {
  @IsMongoId() storeId: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => DispatchLineDto) lines: DispatchLineDto[];
  @IsOptional() @IsString() @MaxLength(60) vehicle?: string;
  @IsOptional() @IsString() @MaxLength(60) challanNo?: string;
  @IsOptional() @IsString() @MaxLength(1000) note?: string;
}
export class SalesQuery extends PageQuery {
  /** open = confirmed or partly dispatched */
  @IsOptional() @IsIn(['open', 'draft', 'confirmed', 'partly_dispatched', 'dispatched', 'closed', 'cancelled']) status?: string;
  @IsOptional() @IsMongoId() customerId?: string;
  @IsOptional() @Matches(YMD) from?: string;
  @IsOptional() @Matches(YMD) to?: string;
}

export class ReportQuery {
  @IsOptional() @Matches(YMD) from?: string;
  @IsOptional() @Matches(YMD) to?: string;
  @IsOptional() @IsString() status?: string;
  @IsOptional() @IsMongoId() storeId?: string;
  @IsOptional() @IsMongoId() customerId?: string;
  @IsOptional() @IsString() category?: string;
  @IsOptional() @IsIn(['json', 'csv', 'xlsx']) format?: 'json' | 'csv' | 'xlsx';
}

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
export class UpdateCategoryDto extends NameCodeDto {
  /** moves the category, with all its items, to another group */
  @IsOptional() @IsMongoId() groupId?: string;
}
export class MoveItemsDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(500) @IsMongoId({ each: true }) itemIds: string[];
  @IsMongoId() categoryId: string;
}

export class OpeningDto {
  @IsMongoId() locationId: string;
  @IsNumber() @Min(0) qty: number;
  @IsNumber() @Min(0) unitCost: number;
}
export class ItemDto {
  @IsMongoId() categoryId: string;
  @IsString() @IsNotEmpty() name: string;
  @IsOptional() @IsString() sku?: string;
  @IsString() @IsNotEmpty() unit: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsNumber() @Min(0) reorderLevel?: number;
  /** a returnable tool: issued to people and returned, never part of project cost */
  @IsOptional() @IsBoolean() isTool?: boolean;
  @IsOptional() @IsNumber() @Min(0) openingQty?: number;
  @IsOptional() @IsNumber() @Min(0) openingUnitCost?: number;
  @IsOptional() @IsMongoId() openingLocationId?: string;
  /** opening balance in several stores at once (a quantity and its unit cost for each) */
  @IsOptional() @IsArray() @ArrayMaxSize(50) @ValidateNested({ each: true }) @Type(() => OpeningDto) openings?: OpeningDto[];
}
export class UpdateItemDto {
  @IsOptional() @IsMongoId() categoryId?: string;
  @IsOptional() @IsString() @IsNotEmpty() name?: string;
  @IsOptional() @IsString() sku?: string;
  @IsOptional() @IsString() @IsNotEmpty() unit?: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsNumber() @Min(0) reorderLevel?: number | null;
  @IsOptional() @IsBoolean() isTool?: boolean;
  @IsOptional() @IsBoolean() active?: boolean;
}


export class StockQuery extends PageQuery {
  @IsOptional() @IsMongoId() categoryId?: string;
  @IsOptional() @IsMongoId() groupId?: string;
  @IsOptional() @IsMongoId() locationId?: string;
  @IsOptional() @IsMongoId() plantId?: string;
  @IsOptional() @IsString() lowOnly?: string;
  /** tools | materials (default both) */
  @IsOptional() @IsIn(['tools', 'materials']) kind?: string;
  @IsOptional() @IsString() includeInactive?: string;
}

export class LedgerQuery extends PageQuery {
  @IsOptional() @IsMongoId() itemId?: string;
  @IsOptional() @IsMongoId() locationId?: string;
  @IsOptional() @IsMongoId() deliverableId?: string;
  @IsOptional() @IsMongoId() projectId?: string;
  @IsOptional() @IsMongoId() plantId?: string;
  @IsOptional() @IsString() type?: string;
  @IsOptional() @IsString() from?: string;
  @IsOptional() @IsString() to?: string;
}

/** Rows as read from the sheet: checked (and reported per row) by the import itself, not rejected wholesale here. */
export class ImportStoreDto {
  @IsString() store: string;
  @IsOptional() qty?: number;
  @IsOptional() unitCost?: number;
}
export class ImportRowDto {
  @IsOptional() group?: string;
  @IsOptional() category?: string;
  @IsOptional() name?: string;
  @IsOptional() unit?: string;
  @IsOptional() sku?: string;
  @IsOptional() reorderLevel?: number;
  @IsOptional() openingQty?: number;
  @IsOptional() unitCost?: number;
  @IsOptional() @IsString() location?: string;
  /** "Qty (Store)" / "Unit cost (Store)" columns: the opening balance in each named store */
  @IsOptional() @IsArray() @ArrayMaxSize(50) @ValidateNested({ each: true }) @Type(() => ImportStoreDto) stores?: ImportStoreDto[];
}
export class ImportItemsDto {
  @IsArray() @ArrayMaxSize(5000) @ValidateNested({ each: true }) @Type(() => ImportRowDto) rows: ImportRowDto[];
  /** only check the sheet and return the preview - nothing is written */
  @IsOptional() @IsBoolean() preview?: boolean;
  /** sheet columns that hold data but were not recognised (named by the client); any makes the sheet invalid */
  @IsOptional() @IsArray() @ArrayMaxSize(50) @IsString({ each: true }) ignoredColumns?: string[];
}

export class AdjustmentRowDto {
  @IsOptional() item?: string;
  @IsOptional() store?: string;
  @IsOptional() kind?: string;
  @IsOptional() qty?: number | string;
  @IsOptional() price?: number | string;
  @IsOptional() reason?: string;
}
export class AdjustmentImportDto {
  @IsArray() @ArrayMaxSize(2000) @ValidateNested({ each: true }) @Type(() => AdjustmentRowDto) rows: AdjustmentRowDto[];
  /** only check the sheet and return the preview - nothing is raised */
  @IsOptional() @IsBoolean() preview?: boolean;
  @IsOptional() @IsArray() @ArrayMaxSize(50) @IsString({ each: true }) ignoredColumns?: string[];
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

export class RequestLineDto {
  @IsMongoId() itemId: string;
  @IsNumber() @pos() qty: number;
  /** store to issue from (default: the plant's primary store) */
  @IsOptional() @IsMongoId() storeId?: string;
  @IsOptional() @IsString() note?: string;
}
export class CreateRequestDto {
  @IsOptional() @IsMongoId() projectId?: string;
  @IsOptional() @IsMongoId() deliverableId?: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => RequestLineDto) lines: RequestLineDto[];
  @IsOptional() @IsString() notes?: string;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) neededBy?: string;
}
export class FromBomDto {
  @IsMongoId() deliverableId: string;
}
export class ApproveLineDto {
  @IsMongoId() lineId: string;
  @IsNumber() @Min(0) approvedQty: number;
  /** the approver may send the line to another store */
  @IsOptional() @IsMongoId() storeId?: string;
}
export class ApproveRequestDto {
  @IsArray() @ValidateNested({ each: true }) @Type(() => ApproveLineDto) lines: ApproveLineDto[];
}
export class ReasonDto {
  @IsOptional() @IsString() reason?: string;
}
export class ProvideDto {
  @IsNumber() @pos() qty: number;
}

export class RequestQuery extends PageQuery {
  @IsOptional() @IsString() status?: string;
  @IsOptional() @IsString() mine?: string;
  @IsOptional() @IsMongoId() projectId?: string;
  @IsOptional() @IsMongoId() deliverableId?: string;
  @IsOptional() @IsString() actionable?: string;
  @IsOptional() @IsMongoId() plantId?: string;
  @IsOptional() @IsMongoId() storeId?: string;
}

export class CreateReturnDto {
  @IsMongoId() itemId: string;
  @IsNumber() @pos() qty: number;
  @IsOptional() @IsMongoId() deliverableId?: string;
  @IsOptional() @IsMongoId() projectId?: string;
  @IsOptional() @IsString() reason?: string;
  /** store it goes back to (default: the store it was issued from) */
  @IsOptional() @IsMongoId() storeId?: string;
}
export class ApproveReturnDto {
  /** the approver may send it to another store */
  @IsOptional() @IsMongoId() storeId?: string;
}

export class CreateAdjustmentDto {
  @IsMongoId() itemId: string;
  @IsIn(['increase', 'decrease', 'wastage']) kind: 'increase' | 'decrease' | 'wastage';
  @IsNumber() @pos() qty: number;
  @IsString() @IsNotEmpty() reason: string;
  @IsOptional() @IsMongoId() deliverableId?: string;
  /** the store whose stock changes (default: the main store) */
  @IsOptional() @IsMongoId() storeId?: string;
}

// ---------------------------------------------------------------- plants & stores
export class PlantDto {
  @IsOptional() @IsString() @IsNotEmpty() name?: string;
  @IsOptional() @IsString() code?: string;
  @IsOptional() @IsString() address?: string;
  @IsOptional() @IsBoolean() active?: boolean;
  @IsOptional() @IsMongoId() primaryStoreId?: string | null;
  @IsOptional() @IsMongoId() headId?: string | null;
  @IsOptional() @IsMongoId() purchaseManagerId?: string | null;
}
export class StoreDto {
  @IsOptional() @IsString() @IsNotEmpty() name?: string;
  @IsOptional() @IsString() code?: string;
  @IsOptional() @IsString() address?: string;
  @IsOptional() @IsBoolean() active?: boolean;
  @IsOptional() @IsMongoId() plantId?: string;
  @IsOptional() @IsMongoId() managerId?: string | null;
}
export class EligibleQuery {
  @IsIn(['plant_head', 'purchase_manager', 'store_manager', 'production_incharge']) role: 'plant_head' | 'purchase_manager' | 'store_manager' | 'production_incharge';
  @IsOptional() @IsMongoId() plantId?: string;
}
export class StoreToPlantQuery {
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) from?: string;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) to?: string;
  @IsOptional() @IsMongoId() storeId?: string;
  @IsOptional() @IsMongoId() plantId?: string;
  @IsOptional() @IsMongoId() groupId?: string;
  @IsOptional() @IsMongoId() categoryId?: string;
  @IsOptional() @IsMongoId() itemId?: string;
  @IsOptional() @IsIn(['json', 'csv', 'xlsx']) format?: 'json' | 'csv' | 'xlsx';
}

export class IssueToolDto {
  @IsMongoId() itemId: string;
  @IsNumber() @Min(0.0001) qty: number;
  /** the person who takes the tool */
  @IsMongoId() issuedToId: string;
  @IsOptional() @IsMongoId() storeId?: string;
  /** what it is used for (only to see where tools are; never costed) */
  @IsOptional() @IsMongoId() projectId?: string;
  @IsOptional() @IsMongoId() deliverableId?: string;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) expectedReturn?: string;
  @IsOptional() @IsString() note?: string;
}
export class ReturnToolDto {
  @IsNumber() @Min(0.0001) qty: number;
  @IsIn(['good', 'damaged', 'lost']) condition: 'good' | 'damaged' | 'lost';
  @IsOptional() @IsString() note?: string;
}
export class ToolQuery extends PageQuery {
  /** out (still with someone, the default view), done, all, or an exact status */
  @IsOptional() @IsString() status?: string;
  @IsOptional() @IsMongoId() itemId?: string;
  @IsOptional() @IsMongoId() issuedToId?: string;
  @IsOptional() @IsMongoId() projectId?: string;
  @IsOptional() @IsMongoId() deliverableId?: string;
  @IsOptional() @IsMongoId() storeId?: string;
  @IsOptional() @IsString() mine?: string;
}

import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsInt, IsMongoId, IsNotEmpty, IsNumber, IsObject, IsOptional, IsString, Matches, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import { BOQ_KINDS, BoqKind } from './execution.schemas';

const YMD = /^\d{4}-\d{2}-\d{2}$/;

const pos = () => Min(0.0001);

export class ExecOpeningDto {
  @IsMongoId() storeId: string;
  @IsNumber() @Min(0) qty: number;
  @IsNumber() @Min(0) rate: number;
}
export class ExecItemDto {
  @IsString() @IsNotEmpty() name: string;
  @IsString() @IsNotEmpty() unit: string;
  @IsOptional() @IsString() group?: string;
  @IsOptional() @IsNumber() @Min(0) storeQty?: number;
  /** cost per unit of the opening store quantity */
  @IsOptional() @IsNumber() @Min(0) openingRate?: number;
  @IsOptional() @IsNumber() @Min(0) reorderLevel?: number;
  /** store that receives the opening quantity (default: the default store) */
  @IsOptional() @IsMongoId() storeId?: string;
  /** opening stock in several stores at once (a quantity and its rate for each) */
  @IsOptional() @IsArray() @ArrayMaxSize(50) @ValidateNested({ each: true }) @Type(() => ExecOpeningDto) openings?: ExecOpeningDto[];
}
export class UpdateExecItemDto {
  @IsOptional() @IsString() @IsNotEmpty() name?: string;
  @IsOptional() @IsString() @IsNotEmpty() unit?: string;
  @IsOptional() @IsString() group?: string;
  @IsOptional() @IsNumber() @Min(0) reorderLevel?: number | null;
  @IsOptional() @IsBoolean() active?: boolean;
}
export class ImportStoreDto {
  @IsString() store: string;
  @IsOptional() qty?: number | string;
  @IsOptional() rate?: number | string;
}
export class ImportRowDto {
  @IsOptional() name?: string;
  @IsOptional() unit?: string;
  @IsOptional() group?: string;
  @IsOptional() qty?: number | string;
  @IsOptional() rate?: number | string;
  @IsOptional() @IsString() store?: string;
  /** "Qty (Store)" / "Rate (Store)" columns: the opening stock in each named store */
  @IsOptional() @IsArray() @ArrayMaxSize(50) @ValidateNested({ each: true }) @Type(() => ImportStoreDto) stores?: ImportStoreDto[];
}
export class ImportExecItemsDto {
  @IsArray() @ArrayMaxSize(3000) @ValidateNested({ each: true }) @Type(() => ImportRowDto) rows: ImportRowDto[];
  @IsOptional() @IsMongoId() storeId?: string;
  /** only check the sheet and return the preview - nothing is written */
  @IsOptional() @IsBoolean() preview?: boolean;
  /** sheet columns that hold data but were not recognised (named by the client); any makes the sheet invalid */
  @IsOptional() @IsArray() @ArrayMaxSize(50) @IsString({ each: true }) ignoredColumns?: string[];
}
export class AdjustRowDto {
  @IsOptional() item?: string;
  @IsOptional() store?: string;
  @IsOptional() kind?: string;
  @IsOptional() qty?: number | string;
  @IsOptional() price?: number | string;
  @IsOptional() reason?: string;
}
export class AdjustImportDto {
  @IsArray() @ArrayMaxSize(2000) @ValidateNested({ each: true }) @Type(() => AdjustRowDto) rows: AdjustRowDto[];
  /** only check the sheet and return the preview - nothing is changed */
  @IsOptional() @IsBoolean() preview?: boolean;
  @IsOptional() @IsArray() @ArrayMaxSize(50) @IsString({ each: true }) ignoredColumns?: string[];
}
export class AdjustStoreDto {
  @IsNumber() delta: number;
  @IsString() @IsNotEmpty() reason: string;
  /** cost per unit of stock added (default: the current average) */
  @IsOptional() @IsNumber() @Min(0) rate?: number;
  /** the store being counted (default: the default store) */
  @IsOptional() @IsMongoId() storeId?: string;
}
export class ExecVendorDto {
  @IsString() @IsNotEmpty() name: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsString() gstin?: string;
  @IsOptional() @IsString() pan?: string;
  @IsOptional() @IsString() address?: string;
  @IsOptional() @IsString() email?: string;
  @IsOptional() @IsBoolean() contractor?: boolean;
  @IsOptional() @IsBoolean() active?: boolean;
}
export class AssignSiteDto {
  /** the site supervisors; replaces the list */
  @IsOptional() @IsArray() @ArrayMaxSize(50) @IsMongoId({ each: true }) supervisorIds?: string[];
  /** older form: one supervisor (null clears them); ignored when supervisorIds is given */
  @IsOptional() @IsMongoId() supervisorId?: string | null;
  /** level 1 approver */
  @IsOptional() @IsMongoId() managerId?: string | null;
  /** level 2: decides how requests are provided, and from which store */
  @IsOptional() @IsMongoId() procurementManagerId?: string | null;
}
export class StoreDto {
  @IsOptional() @IsString() @IsNotEmpty() name?: string;
  @IsOptional() @IsString() code?: string;
  @IsOptional() @IsString() address?: string;
  @IsOptional() @IsBoolean() active?: boolean;
  @IsOptional() @IsMongoId() managerId?: string | null;
}
export class EligibleQuery {
  @IsIn(['supervisor', 'project_manager', 'procurement_manager', 'store_manager']) role: 'supervisor' | 'project_manager' | 'procurement_manager' | 'store_manager';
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
export class SiteSourceDto extends SiteQtyDto {
  @IsOptional() @IsIn(['permanent', 'loan']) transferType?: 'permanent' | 'loan';
}
export class StoreQtyDto {
  @IsMongoId() storeId: string;
  @IsNumber() @Min(0) qty: number;
}
export class AllocateDto {
  /** which store(s) provide how much - procurement's decision */
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => StoreQtyDto) stores?: StoreQtyDto[];
  /** legacy: from the default store (only when there is a single open store) */
  @IsOptional() @IsNumber() @Min(0) fromStore?: number;
  @IsOptional() @IsNumber() @Min(0) localPurchase?: number;
  @IsOptional() @IsNumber() @Min(0) purchase?: number;
  @IsOptional() @IsMongoId() vendorId?: string;
  /** price per unit of the vendor purchase (the PO is raised with it) */
  @IsOptional() @IsNumber() @Min(0) rate?: number;
  @IsOptional() @IsNumber() @Min(0) @Max(100) gstPercent?: number;
  @IsOptional() @Matches(YMD) expectedDate?: string;
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => SiteSourceDto) siteToSite?: SiteSourceDto[];
}
export class ReceiveDto {
  /** what arrived from each store */
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => StoreQtyDto) stores?: StoreQtyDto[];
  @IsOptional() @IsNumber() @Min(0) fromStore?: number;
  @IsOptional() @IsNumber() @Min(0) localPurchase?: number;
  @IsOptional() @IsNumber() @Min(0) localAmount?: number;
  @IsOptional() @ValidateNested() @Type(() => FileRefDto) localBill?: FileRefDto;
  @IsOptional() @IsNumber() @Min(0) purchase?: number;
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => SiteQtyDto) siteToSite?: SiteQtyDto[];
  @IsOptional() @IsString() challanNo?: string;
  @IsOptional() @ValidateNested() @Type(() => FileRefDto) challan?: FileRefDto;
}
export class PmDecisionLineDto {
  @IsMongoId() lineId: string;
  @IsBoolean() approve: boolean;
  @IsOptional() @IsNumber() @pos() qty?: number;
  @IsOptional() @IsString() note?: string;
}
export class PmDecisionDto {
  @IsArray() @ArrayMinSize(1) @ValidateNested({ each: true }) @Type(() => PmDecisionLineDto) decisions: PmDecisionLineDto[];
}
export class DecisionDto {
  @IsBoolean() approve: boolean;
  @IsOptional() @IsString() note?: string;
}
export class ReasonDto {
  @IsOptional() @IsString() reason?: string;
}
export class ReqQuery {
  @IsOptional() @IsMongoId() projectId?: string;
  @IsOptional() @IsString() status?: string;
  /** pm = waiting for me as a site's project manager; procurement = waiting for procurement */
  @IsOptional() @IsIn(['pm', 'procurement']) awaiting?: 'pm' | 'procurement';
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) limit?: number;
}

export class TxnQuery {
  @IsOptional() @IsIn(['store', 'site']) scope?: 'store' | 'site';
  @IsOptional() @IsMongoId() projectId?: string;
  @IsOptional() @IsMongoId() storeId?: string;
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
  @IsOptional() @IsMongoId() storeId?: string;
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
  /** the store it goes back to - procurement chooses (default store when there is only one) */
  @IsOptional() @IsMongoId() storeId?: string;
}
export class ReceiveReturnDto {
  @IsOptional() @IsNumber() @pos() qty?: number;
}
export class RangeQuery {
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) from?: string;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) to?: string;
  @IsOptional() @IsString() format?: 'json' | 'csv' | 'xlsx';
}

// ---------------------------------------------------------------- settings, BOQ
export class ExecSettingsDto {
  @IsOptional() @IsNumber() @Min(1) @Max(1000) flagPercent?: number;
  @IsOptional() @IsInt() @Min(0) @Max(60) reminderDays?: number;
  @IsOptional() @IsBoolean() allowRequestsWithoutBoq?: boolean;
}
export class BoqLineDto {
  @IsIn(BOQ_KINDS) kind: BoqKind;
  @IsOptional() @IsMongoId() itemId?: string | null;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsString() unit?: string;
  @IsNumber() @pos() qty: number;
  @IsNumber() @Min(0) rate: number;
}
export class SaveBoqDto {
  @IsArray() @ArrayMaxSize(2000) @ValidateNested({ each: true }) @Type(() => BoqLineDto) lines: BoqLineDto[];
  @IsOptional() @IsNumber() @Min(1) @Max(1000) flagPercent?: number | null;
}
export class BoqTemplateDto {
  @IsString() @IsNotEmpty() name: string;
  @IsOptional() @IsString() description?: string;
  /** copy the lines from this site's BOQ (whatever its status) */
  @IsOptional() @IsMongoId() projectId?: string;
  /** or give the lines directly */
  @IsOptional() @IsArray() @ArrayMaxSize(2000) @ValidateNested({ each: true }) @Type(() => BoqLineDto) lines?: BoqLineDto[];
}
export class BoqDecisionDto {
  @IsBoolean() approve: boolean;
  @IsOptional() @IsString() reason?: string;
}
export class BoqOpDto {
  @IsIn(['add', 'update', 'remove']) op: 'add' | 'update' | 'remove';
  @IsOptional() @IsMongoId() lineId?: string;
  @IsOptional() @IsIn(BOQ_KINDS) kind?: BoqKind;
  @IsOptional() @IsMongoId() itemId?: string | null;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsString() unit?: string;
  @IsOptional() @IsNumber() @pos() qty?: number;
  @IsOptional() @IsNumber() @Min(0) rate?: number;
}
export class BoqChangeDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(500) @ValidateNested({ each: true }) @Type(() => BoqOpDto) ops: BoqOpDto[];
  @IsString() @IsNotEmpty() reason: string;
}

// ---------------------------------------------------------------- POs
export class PoLineDto {
  @IsMongoId() itemId: string;
  @IsNumber() @pos() qty: number;
  @IsNumber() @Min(0) rate: number;
  @IsOptional() @IsNumber() @Min(0) @Max(100) gstPercent?: number;
}
export class CreatePoDto {
  @IsMongoId() vendorId: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => PoLineDto) lines: PoLineDto[];
  @IsOptional() @Matches(YMD) expectedDate?: string;
  @IsOptional() @IsString() terms?: string;
  @IsOptional() @IsString() notes?: string;
  /** the store that receives it (default: the default store) */
  @IsOptional() @IsMongoId() storeId?: string;
}
export class GrnLineDto {
  @IsMongoId() lineId: string;
  @IsNumber() @Min(0) qty: number;
}
export class GrnDto {
  @IsArray() @ArrayMinSize(1) @ValidateNested({ each: true }) @Type(() => GrnLineDto) lines: GrnLineDto[];
  @IsOptional() @IsString() challanNo?: string;
  @IsOptional() @ValidateNested() @Type(() => FileRefDto) challan?: FileRefDto;
  @IsOptional() @IsString() note?: string;
}
export class PoQuery {
  @IsOptional() @IsString() status?: string;
  @IsOptional() @IsIn(['store', 'site']) deliverTo?: 'store' | 'site';
  @IsOptional() @IsMongoId() projectId?: string;
  @IsOptional() @IsMongoId() vendorId?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) limit?: number;
}

// ---------------------------------------------------------------- work orders
export class WoLineDto {
  @IsOptional() @IsMongoId() boqLineId?: string | null;
  @IsString() @IsNotEmpty() description: string;
  @IsString() @IsNotEmpty() unit: string;
  @IsNumber() @pos() qty: number;
  @IsNumber() @Min(0) rate: number;
}
export class WoTermsDto {
  @IsOptional() @IsString() payment?: string;
  @IsOptional() @IsNumber() @Min(0) @Max(100) retentionPercent?: number;
  @IsOptional() @IsString() advance?: string;
  @IsOptional() @IsString() penalty?: string;
  @IsOptional() @IsString() defectLiability?: string;
  @IsOptional() @IsString() materials?: string;
  @IsOptional() @IsString() safety?: string;
  @IsOptional() @IsString() termination?: string;
  @IsOptional() @IsString() other?: string;
}
export class WoDto {
  @IsMongoId() projectId: string;
  @IsOptional() @IsIn(['work', 'labour']) type?: 'work' | 'labour';
  @IsMongoId() contractorId: string;
  @IsString() @IsNotEmpty() title: string;
  @IsOptional() @IsString() scope?: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(300) @ValidateNested({ each: true }) @Type(() => WoLineDto) lines: WoLineDto[];
  @IsOptional() @IsNumber() @Min(0) @Max(100) gstPercent?: number;
  @IsOptional() @Matches(YMD) startDate?: string;
  @IsOptional() @Matches(YMD) endDate?: string;
  @IsOptional() @ValidateNested() @Type(() => WoTermsDto) terms?: WoTermsDto;
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => FileRefDto) attachments?: FileRefDto[];
}
export class UpdateWoDto {
  @IsOptional() @IsIn(['work', 'labour']) type?: 'work' | 'labour';
  @IsOptional() @IsString() @IsNotEmpty() title?: string;
  @IsOptional() @IsString() scope?: string;
  @IsOptional() @IsArray() @ArrayMinSize(1) @ValidateNested({ each: true }) @Type(() => WoLineDto) lines?: WoLineDto[];
  @IsOptional() @IsNumber() @Min(0) @Max(100) gstPercent?: number;
  @IsOptional() @Matches(YMD) startDate?: string;
  @IsOptional() @Matches(YMD) endDate?: string;
  @IsOptional() @ValidateNested() @Type(() => WoTermsDto) terms?: WoTermsDto;
}
export class WoProgressDto {
  @IsArray() @ArrayMinSize(1) @ValidateNested({ each: true }) @Type(() => GrnLineDto) lines: GrnLineDto[];
  @IsOptional() @IsString() note?: string;
}
export class BoqChangesQuery {
  @IsOptional() @IsMongoId() projectId?: string;
  @IsOptional() @IsIn(['pending', 'approved', 'rejected', 'cancelled']) status?: string;
  @IsOptional() @IsString() q?: string;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) from?: string;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) to?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) limit?: number;
}
export class WoQuery {
  @IsOptional() @IsMongoId() projectId?: string;
  @IsOptional() @IsString() status?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) limit?: number;
}

// ---------------------------------------------------------------- loans, reports
export class LoanQtyDto {
  @IsNumber() @pos() qty: number;
  @IsOptional() @IsString() note?: string;
}
export class LoanDecisionDto {
  @IsIn(['provider', 'procurement']) as: 'provider' | 'procurement';
  @IsBoolean() approve: boolean;
  @IsOptional() @IsString() note?: string;
}
export class LoanQuery {
  @IsOptional() @IsMongoId() projectId?: string;
  @IsOptional() @IsIn(['open', 'closed']) status?: 'open' | 'closed';
}
export class ProjectReportQuery {
  @IsOptional() @IsMongoId() projectId?: string;
  @IsOptional() @IsIn(['json', 'csv', 'xlsx']) format?: 'json' | 'csv' | 'xlsx';
}
export class CostQuery {
  @IsOptional() @IsString() category?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) limit?: number;
}

export class ExecCommentDto {
  @IsString() @IsNotEmpty() @MaxLength(2000) body: string;
  /** reply to this comment (a reply to a reply stays in the same thread) */
  @IsOptional() @IsMongoId() parentId?: string;
}

export class AskStoreDto {
  @IsMongoId() storeId: string;
  @IsOptional() @IsString() @MaxLength(500) note?: string;
}
export class AnswerStoreDto {
  @IsIn(['available', 'partial', 'unavailable']) answer: 'available' | 'partial' | 'unavailable';
  /** how much the store can give: needed for "partial", optional for "available" */
  @IsOptional() @IsNumber() @Min(0) qty?: number;
  @IsOptional() @IsString() @MaxLength(500) note?: string;
}

import { Type } from 'class-transformer';
import { ArrayMinSize, IsArray, IsBoolean, IsEmail, IsIn, IsMongoId, IsNotEmpty, IsNumber, Max, IsOptional, IsString, Matches, MaxLength, Min, ValidateNested } from 'class-validator';
import { CHARGE_TYPES, RETURN_MODES } from './procurement.schemas';
import { PageQuery } from '../common/utils/pagination';

export class VendorDto {
  @IsString() @IsNotEmpty() name: string;
  @IsOptional() @IsString() gstNumber?: string;
  @IsOptional() @IsString() panNumber?: string;
  @IsOptional() @IsString() address?: string;
  @IsOptional() @IsString() contactName?: string;
  @IsOptional() @IsString() contactPhone?: string;
  @IsOptional() @IsEmail() contactEmail?: string;
  @IsOptional() @IsString() bankAccountName?: string;
  @IsOptional() @IsString() bankAccountNumber?: string;
  @IsOptional() @IsString() bankIfsc?: string;
  @IsOptional() @IsString() paymentTerms?: string;
  @IsOptional() @IsArray() @IsString({ each: true }) categories?: string[];
  @IsOptional() @IsBoolean() active?: boolean;
}

export class PrLineDto {
  @IsMongoId() itemId: string;
  @IsNumber() @Min(0.0001) qty: number;
}
export class StandalonePrDto {
  @IsArray() @ArrayMinSize(1) @ValidateNested({ each: true }) @Type(() => PrLineDto) lines: PrLineDto[];
  @IsOptional() @IsString() notes?: string;
  /** the store to buy into (default: the plant's primary store) */
  @IsOptional() @IsMongoId() storeId?: string;
  @IsOptional() @IsMongoId() plantId?: string;
}
export class FromRequestDto {
  @IsMongoId() requestId: string;
  @IsMongoId() lineId: string;
  @IsNumber() @Min(0.0001) qty: number;
}

export class QuoteDto {
  @IsMongoId() vendorId: string;
  /** price per unit; before GST when gstPercent is given */
  @IsNumber() @Min(0) unitPrice: number;
  /** GST % added on top of unitPrice */
  @IsOptional() @IsNumber() @Min(0) @Max(100) gstPercent?: number;
  @IsNumber() @Min(0.0001) quantityOffered: number;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) validUntil?: string;
  @IsOptional() @IsNumber() @Min(0) leadTimeDays?: number;
  @IsOptional() @IsString() notes?: string;
}
export class EditQuoteDto {
  @IsOptional() @IsNumber() @Min(0) unitPrice?: number;
  @IsOptional() @IsNumber() @Min(0) @Max(100) gstPercent?: number;
  @IsOptional() @IsNumber() @Min(0.0001) quantityOffered?: number;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) validUntil?: string;
  @IsOptional() @IsNumber() @Min(0) leadTimeDays?: number;
  @IsOptional() @IsString() notes?: string;
}
export class AllocateDto {
  @IsNumber() @Min(0.0001) qty: number;
}

export class PoAllocationDto {
  @IsMongoId() prId: string;
  @IsMongoId() lineId: string;
  @IsMongoId() quoteId: string;
}
export class PoChargeDto {
  @IsIn([...CHARGE_TYPES]) type: (typeof CHARGE_TYPES)[number];
  @IsNumber() @Min(0.01) amount: number;
  @IsOptional() @IsString() note?: string;
}
export class SetTermsDto {
  /** empty clears the terms */
  @IsString() @MaxLength(5000) terms: string;
}
export class SetChargesDto {
  @IsArray() @ValidateNested({ each: true }) @Type(() => PoChargeDto) charges: PoChargeDto[];
  /** signed, e.g. -0.40; left out keeps the current one */
  @IsOptional() @IsNumber() @Min(-0.99) @Max(0.99) roundOff?: number;
  /** required once the order is approved */
  @IsOptional() @IsString() reason?: string;
}
export class CreatePoDto {
  @IsMongoId() vendorId: string;
  @IsArray() @ArrayMinSize(1) @ValidateNested({ each: true }) @Type(() => PoAllocationDto) allocations: PoAllocationDto[];
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) expectedDate?: string;
  @IsOptional() @IsString() notes?: string;
  /** terms and conditions printed on the order; defaults to the company's standard terms when not sent */
  @IsOptional() @IsString() @MaxLength(5000) terms?: string;
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => PoChargeDto) charges?: PoChargeDto[];
  @IsOptional() @IsNumber() @Min(-0.99) @Max(0.99) roundOff?: number;
}
export class ReceiveLineDto {
  @IsMongoId() lineId: string;
  @IsNumber() @Min(0.0001) qty: number;
}
export class ReceivePoDto {
  @IsArray() @ArrayMinSize(1) @ValidateNested({ each: true }) @Type(() => ReceiveLineDto) lines: ReceiveLineDto[];
  @IsOptional() @IsString() invoiceNo?: string;
  @IsOptional() @IsString() note?: string;
}
export class ClosePoLineDto {
  /** reorder: the shortfall goes back to the purchase request to be bought again; not_needed: it is dropped there too */
  @IsIn(['reorder', 'not_needed']) mode: 'reorder' | 'not_needed';
  @IsOptional() @IsString() reason?: string;
}
export class ReturnPoDto {
  /** any part of any received line; fractions allowed */
  @IsArray() @ArrayMinSize(1) @ValidateNested({ each: true }) @Type(() => ReceiveLineDto) lines: ReceiveLineDto[];
  /** replace: the vendor sends them again on this order; reorder / not_needed: the vendor credits them (see closing a line) */
  @IsIn([...RETURN_MODES]) mode: (typeof RETURN_MODES)[number];
  @IsString() @IsNotEmpty() reason: string;
  @IsOptional() @IsString() note?: string;
  /** what sending them back costs us (return freight...): borne by the returner, deducted from the vendor's credit */
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => PoChargeDto) charges?: PoChargeDto[];
  @IsOptional() @IsNumber() @Min(-0.99) @Max(0.99) roundOff?: number;
}
export class SetReturnReasonDto {
  @IsString() @IsNotEmpty() reason: string;
}
export class RejectReturnDto {
  @IsOptional() @IsString() reason?: string;
}
export class SetReturnChargesDto {
  @IsArray() @ValidateNested({ each: true }) @Type(() => PoChargeDto) charges: PoChargeDto[];
  /** left out keeps the current one */
  @IsOptional() @IsNumber() @Min(-0.99) @Max(0.99) roundOff?: number;
  /** required once the return is approved */
  @IsOptional() @IsString() reason?: string;
}
export class CancelPoDto {
  @IsOptional() @IsString() reason?: string;
}
export class AttachDto {
  @IsString() key: string;
  @IsString() name: string;
  @IsOptional() @IsNumber() size?: number;
  @IsOptional() @IsString() contentType?: string;
}

export class ProcQuery extends PageQuery {
  @IsOptional() @IsString() status?: string;
  @IsOptional() @IsMongoId() vendorId?: string;
  @IsOptional() @IsString() open?: string;
  @IsOptional() @IsString() includeInactive?: string;
  @IsOptional() @IsMongoId() plantId?: string;
  @IsOptional() @IsMongoId() storeId?: string;
  /** created on or after / before (inclusive), yyyy-mm-dd */
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) from?: string;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) to?: string;
}

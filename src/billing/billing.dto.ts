import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsMongoId, IsNotEmpty, IsNumber, IsOptional, IsString, Matches, Max, Min, ValidateNested } from 'class-validator';
import { PageQuery } from '../common/utils/pagination';

export class InvoiceLineDto {
  @IsString() @IsNotEmpty() description: string;
  @IsOptional() @IsString() hsn?: string;
  @IsNumber() @Min(0.0001) qty: number;
  @IsNumber() @Min(0) unitPrice: number;
  @IsOptional() @IsNumber() @Min(0) @Max(100) taxPercent?: number;
  @IsOptional() @IsMongoId() deliverableId?: string;
  /** product sales: the sales order line this line bills (kept when a sales invoice is edited) */
  @IsOptional() @IsMongoId() salesLineId?: string;
  @IsOptional() @IsMongoId() variantId?: string;
  /** price this line from the deliverable's cost plus the invoice's wastage / overhead / profit percentages */
  @IsOptional() @IsBoolean() fromCost?: boolean;
  /** execution invoices: price from the project's real cost (with fromCost) */
  @IsOptional() @IsBoolean() projectCost?: boolean;
  /** use this cost instead of the real one (the real cost is the default and is kept on the line) */
  @IsOptional() @IsNumber() @Min(0) costOverride?: number;
}

export class CreateInvoiceDto {
  @IsMongoId() projectId: string;
  @IsOptional() @IsIn(['studio', 'furniture', 'execution']) kind?: 'studio' | 'furniture' | 'execution';
  @IsOptional() @IsString() customerName?: string;
  @IsOptional() @IsString() customerContact?: string;
  @IsOptional() @IsString() customerGstin?: string;
  @IsOptional() @IsString() customerAddress?: string;
  @IsOptional() @IsIn(['intra_state', 'inter_state']) taxTreatment?: 'intra_state' | 'inter_state';
  @IsOptional() @IsNumber() @Min(0) @Max(100) taxRatePercent?: number;
  @IsOptional() @IsNumber() @Min(0) @Max(1000) wastagePercent?: number;
  @IsOptional() @IsNumber() @Min(0) @Max(1000) overheadPercent?: number;
  @IsOptional() @IsNumber() @Min(0) @Max(1000) profitPercent?: number;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) dueDate?: string;
  @IsOptional() @IsString() notes?: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => InvoiceLineDto) lines: InvoiceLineDto[];
}

export class UpdateInvoiceDto {
  @IsOptional() @IsString() customerName?: string;
  @IsOptional() @IsString() customerContact?: string;
  @IsOptional() @IsString() customerGstin?: string;
  @IsOptional() @IsString() customerAddress?: string;
  @IsOptional() @IsIn(['intra_state', 'inter_state']) taxTreatment?: 'intra_state' | 'inter_state';
  @IsOptional() @IsNumber() @Min(0) @Max(100) taxRatePercent?: number;
  @IsOptional() @IsNumber() @Min(0) @Max(1000) wastagePercent?: number;
  @IsOptional() @IsNumber() @Min(0) @Max(1000) overheadPercent?: number;
  @IsOptional() @IsNumber() @Min(0) @Max(1000) profitPercent?: number;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) dueDate?: string;
  @IsOptional() @IsString() notes?: string;
  @IsOptional() @IsArray() @ArrayMinSize(1) @ValidateNested({ each: true }) @Type(() => InvoiceLineDto) lines?: InvoiceLineDto[];
}

export class PaymentDto {
  @IsNumber() @Min(0.01) amount: number;
  @IsIn(['cash', 'bank_transfer', 'upi', 'cheque', 'card', 'other']) method: string;
  @IsOptional() @IsString() reference?: string;
  @IsOptional() @IsString() notes?: string;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) paidOn?: string;
}

export class InvoiceQuery extends PageQuery {
  @IsOptional() @IsIn(['studio', 'furniture', 'execution']) kind?: 'studio' | 'furniture' | 'execution';
  @IsOptional() @IsString() status?: string;
  @IsOptional() @IsMongoId() projectId?: string;
}

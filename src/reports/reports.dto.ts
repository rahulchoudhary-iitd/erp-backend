import { IsIn, IsMongoId, IsOptional, IsString } from 'class-validator';

/** The Stock page's filters, so the valuation file matches what is on screen. */
export class ValuationQuery {
  @IsOptional() @IsIn(['json', 'csv', 'xlsx']) format?: 'json' | 'csv' | 'xlsx';
  @IsOptional() @IsString() q?: string;
  @IsOptional() @IsMongoId() groupId?: string;
  @IsOptional() @IsMongoId() categoryId?: string;
  @IsOptional() @IsMongoId() plantId?: string;
  @IsOptional() @IsMongoId() locationId?: string;
  @IsOptional() @IsIn(['tools', 'materials', 'products']) kind?: string;
  @IsOptional() @IsString() lowOnly?: string;
  @IsOptional() @IsString() activeOnly?: string;
}

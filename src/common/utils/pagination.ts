import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Max, Min } from 'class-validator';

export class PageQuery {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number = 1;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(200) limit?: number = 25;
  @IsOptional() @IsString() q?: string;
  @IsOptional() @IsString() sort?: string; // e.g. "-createdAt"
}

export interface Page<T> {
  items: T[];
  total: number;
  page: number;
  limit: number;
}

export function sortSpec(sort: string | undefined, allowed: string[], fallback: Record<string, 1 | -1>) {
  if (!sort) return fallback;
  const dir = sort.startsWith('-') ? -1 : 1;
  const key = sort.replace(/^-/, '');
  return allowed.includes(key) ? ({ [key]: dir } as Record<string, 1 | -1>) : fallback;
}

export const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Drops keys that were not sent (class-transformed DTOs carry them as `undefined`, which would otherwise wipe stored values). */
export const defined = <T extends object>(o: T): Partial<T> => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;

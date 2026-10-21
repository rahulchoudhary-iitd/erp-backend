import { BadRequestException } from '@nestjs/common';
import { Types } from 'mongoose';

export type Oid = Types.ObjectId;

export function oid(v: string | Types.ObjectId): Types.ObjectId {
  if (v instanceof Types.ObjectId) return v;
  if (typeof v === 'string' && /^[a-f\d]{24}$/i.test(v)) return new Types.ObjectId(v);
  throw new BadRequestException(`Invalid id "${String(v)}"`);
}

export function oidOrNull(v?: string | Types.ObjectId | null): Types.ObjectId | null {
  return v ? oid(v) : null;
}

export const oids = (vs: Array<string | Types.ObjectId> = []) => vs.map(oid);

export const eq = (a: any, b: any) => !!a && !!b && String(a) === String(b);

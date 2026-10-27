import { ForbiddenException } from '@nestjs/common';
import { Types } from 'mongoose';
import { AuthUser } from '../common/decorators';
import { eq } from '../common/db/objectid';

/** Execution permissions - everything is permission based; roles are just bundles of these. */
export const P = {
  request: 'execution.request',
  approvePm: 'execution.approve_pm',
  approveProcurement: 'execution.approve_procurement',
  boqPrepare: 'execution.boq_prepare',
  boqApprove: 'execution.boq_approve',
  viewCosts: 'execution.view_costs',
  procure: 'execution.procure',
  store: 'execution.store',
  woCreate: 'execution.wo_create',
  woApprove: 'execution.wo_approve',
  woProgress: 'execution.wo_progress',
  configure: 'execution.configure',
  viewAll: 'execution.view_all',
} as const;

const has = (a: AuthUser, ...ps: string[]) => ps.some((p) => a.permissions.has(p));

/** BOQ rates / amounts: whoever may see costs, or prepares / approves the BOQ (they need the prices to do it). */
export const seesBoqPrices = (a: AuthUser) => has(a, P.viewCosts, P.boqPrepare, P.boqApprove);
/** PO prices: cost viewers and the people who buy and approve buying. */
export const seesPoPrices = (a: AuthUser) => has(a, P.viewCosts, P.procure, P.approveProcurement);
/** Work order prices: cost viewers and the people who write and approve work orders. */
export const seesWoPrices = (a: AuthUser) => has(a, P.viewCosts, P.woCreate, P.woApprove);
/** Project cost, ledger, stock values, valued reports. */
export const seesCosts = (a: AuthUser) => has(a, P.viewCosts);

/** Maker-checker: the person who raised something cannot approve it. */
export function notSelf(actor: AuthUser, maker: Types.ObjectId | string | null | undefined, what: string) {
  if (maker && eq(maker, actor.sub)) throw new ForbiddenException(`You raised this ${what}, so someone else has to approve it`);
}

/** Drops the given keys from an object (and from every element of the given array fields). */
export function strip<T extends Record<string, any>>(o: T, keys: string[], arrays: Record<string, string[]> = {}): T {
  const out: any = { ...o };
  for (const k of keys) delete out[k];
  for (const [field, ks] of Object.entries(arrays)) if (Array.isArray(out[field])) out[field] = out[field].map((x: any) => strip(x, ks));
  return out;
}

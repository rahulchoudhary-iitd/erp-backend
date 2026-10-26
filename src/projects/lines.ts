import { BadRequestException } from '@nestjs/common';
import { AuthUser } from '../common/decorators';

/**
 * Business lines. Every deliverable belongs to exactly one, and each line is run by its own people: studio people create
 * and manage studio deliverables, execution people execution ones, furniture people furniture ones.
 * A line only exists in an enterprise that has the module behind it switched on.
 */
export type LineKey = 'studio' | 'furniture' | 'execution';

export const LINES: Array<{ key: LineKey; label: string; module: string; perm: string; view: string }> = [
  { key: 'studio', label: 'Studio', module: 'studio', perm: 'deliverables.manage_studio', view: 'deliverables.view_studio' },
  { key: 'furniture', label: 'Furniture', module: 'inventory', perm: 'deliverables.manage_furniture', view: 'deliverables.view_furniture' },
  { key: 'execution', label: 'Execution', module: 'execution', perm: 'deliverables.manage_execution', view: 'deliverables.view_execution' },
];

/** short code used in invoice numbers, e.g. INV-FUR-00001 */
export const LINE_CODE: Record<LineKey, string> = { studio: 'STU', furniture: 'FUR', execution: 'EXE' };

export const LINE_KEYS = LINES.map((l) => l.key) as LineKey[];
export const MANAGE_ALL = 'deliverables.manage';
export const VIEW_ALL_LINES = 'deliverables.view_all_lines';
export const ANY_MANAGE = [MANAGE_ALL, ...LINES.map((l) => l.perm)];

const lineOf = (k: LineKey) => LINES.find((l) => l.key === k)!;

export function lineEnabled(actor: AuthUser, k: LineKey) {
  return actor.modules.has(lineOf(k).module);
}

/** May this person create, edit, reorder, delete or re-status-any deliverable of that line? */
export function canManageLine(actor: AuthUser, k: LineKey) {
  return lineEnabled(actor, k) && (actor.permissions.has(MANAGE_ALL) || actor.permissions.has(lineOf(k).perm));
}

/**
 * May this person see the deliverables of that line? Needs the line to exist here and one of: the view-everything permission,
 * the manage-everything permission, or the line's own view / manage permission. (Deliverables a person owns or collaborates on
 * are always visible to them, whatever line they are in - that is handled where lists and details are built.)
 */
export function canViewLine(actor: AuthUser, k: LineKey) {
  const p = actor.permissions;
  return lineEnabled(actor, k) && (p.has(VIEW_ALL_LINES) || p.has(MANAGE_ALL) || p.has(lineOf(k).view) || p.has(lineOf(k).perm));
}

/** The business lines switched on for this person's enterprise (may be none: projects can run without any). */
export const enabledLines = (actor: AuthUser): LineKey[] => LINE_KEYS.filter((k) => lineEnabled(actor, k));

/** The line to use when none was chosen: the first of `candidates` (default: every enabled line), or a clear error. */
export function defaultLine(actor: AuthUser, candidates: LineKey[] = enabledLines(actor)): LineKey {
  if (candidates.length) return candidates[0];
  throw new BadRequestException(enabledLines(actor).length ? 'You do not manage any business line' : 'No business line (Studio, Furniture or Execution) is switched on for your enterprise');
}

export function viewableLines(actor: AuthUser): LineKey[] {
  return LINE_KEYS.filter((k) => canViewLine(actor, k));
}

/** Invoices are kept separately per business line: can this person see / create invoices of that line? */
export function canBillView(actor: AuthUser, k: LineKey) {
  const p = actor.permissions;
  return lineEnabled(actor, k) && (p.has('billing.view') || p.has('billing.manage') || p.has(`billing.view_${k}`) || p.has(`billing.manage_${k}`));
}
export function canBillManage(actor: AuthUser, k: LineKey) {
  const p = actor.permissions;
  return lineEnabled(actor, k) && (p.has('billing.manage') || p.has(`billing.manage_${k}`));
}
export const billViewableLines = (actor: AuthUser) => LINE_KEYS.filter((k) => canBillView(actor, k));
export const billManageableLines = (actor: AuthUser) => LINE_KEYS.filter((k) => canBillManage(actor, k));

export function manageableLines(actor: AuthUser): LineKey[] {
  return LINE_KEYS.filter((k) => canManageLine(actor, k));
}

export const lineLabel = (k: string) => LINES.find((l) => l.key === k)?.label ?? k;

export const ANY_BILL_VIEW = ['billing.view', 'billing.manage', ...LINE_KEYS.flatMap((k) => [`billing.view_${k}`, `billing.manage_${k}`])];
export const ANY_BILL_MANAGE = ['billing.manage', ...LINE_KEYS.map((k) => `billing.manage_${k}`)];

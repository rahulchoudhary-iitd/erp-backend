import { AuthUser } from '../common/decorators';

/**
 * Business lines. Every deliverable belongs to exactly one, and each line is run by its own people: studio people create
 * and manage studio deliverables, execution people execution ones, furniture people furniture ones.
 * A line only exists in an enterprise that has the module behind it switched on.
 */
export type LineKey = 'studio' | 'furniture' | 'execution';

export const LINES: Array<{ key: LineKey; label: string; module: string; perm: string }> = [
  { key: 'studio', label: 'Studio', module: 'projects', perm: 'deliverables.manage_studio' },
  { key: 'furniture', label: 'Furniture', module: 'inventory', perm: 'deliverables.manage_furniture' },
  { key: 'execution', label: 'Execution', module: 'execution', perm: 'deliverables.manage_execution' },
];

export const LINE_KEYS = LINES.map((l) => l.key) as LineKey[];
export const MANAGE_ALL = 'deliverables.manage';
export const ANY_MANAGE = [MANAGE_ALL, ...LINES.map((l) => l.perm)];

const lineOf = (k: LineKey) => LINES.find((l) => l.key === k)!;

export function lineEnabled(actor: AuthUser, k: LineKey) {
  return actor.modules.has(lineOf(k).module);
}

/** May this person create, edit, reorder, delete or re-status-any deliverable of that line? */
export function canManageLine(actor: AuthUser, k: LineKey) {
  return lineEnabled(actor, k) && (actor.permissions.has(MANAGE_ALL) || actor.permissions.has(lineOf(k).perm));
}

export function manageableLines(actor: AuthUser): LineKey[] {
  return LINE_KEYS.filter((k) => canManageLine(actor, k));
}

export const lineLabel = (k: string) => LINES.find((l) => l.key === k)?.label ?? k;

import { AuthUser } from '../common/decorators';

/**
 * Business lines. Every deliverable belongs to exactly one, and each line is run by its own people: studio people create
 * and manage studio deliverables, execution people execution ones, furniture people furniture ones.
 * A line only exists in an enterprise that has the module behind it switched on.
 */
export type LineKey = 'studio' | 'furniture' | 'execution';

export const LINES: Array<{ key: LineKey; label: string; module: string; perm: string; view: string }> = [
  { key: 'studio', label: 'Studio', module: 'projects', perm: 'deliverables.manage_studio', view: 'deliverables.view_studio' },
  { key: 'furniture', label: 'Furniture', module: 'inventory', perm: 'deliverables.manage_furniture', view: 'deliverables.view_furniture' },
  { key: 'execution', label: 'Execution', module: 'execution', perm: 'deliverables.manage_execution', view: 'deliverables.view_execution' },
];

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

export function viewableLines(actor: AuthUser): LineKey[] {
  return LINE_KEYS.filter((k) => canViewLine(actor, k));
}

export function manageableLines(actor: AuthUser): LineKey[] {
  return LINE_KEYS.filter((k) => canManageLine(actor, k));
}

export const lineLabel = (k: string) => LINES.find((l) => l.key === k)?.label ?? k;

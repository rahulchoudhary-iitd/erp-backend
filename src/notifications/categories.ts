/**
 * Notification areas a person can tune: the part of a notification type before the dot ("execution.po_approved" ->
 * execution). Each area belongs to a module, so people only see the areas their enterprise uses.
 */
export const CATEGORIES: Array<{ key: string; label: string; module: string | null; description: string }> = [
  { key: 'chat', label: 'Chat', module: 'chat', description: 'New messages and @mentions' },
  { key: 'execution', label: 'Site execution', module: 'execution', description: 'Requests, approvals, transfers, POs, work orders, BOQs and reminders' },
  { key: 'inventory', label: 'Factory inventory', module: 'inventory', description: 'Material requests, issues, returns and stock adjustments' },
  { key: 'products', label: 'Products & sales', module: 'products', description: 'Production orders, product stock approvals and dispatches' },
  { key: 'procurement', label: 'Procurement', module: 'procurement', description: 'Purchase requests and orders' },
  { key: 'deliverable', label: 'Projects & deliverables', module: 'projects', description: 'Assignments, status changes and comments' },
  { key: 'task', label: 'Tasks', module: 'tasks', description: 'Tasks assigned to you and their updates' },
  { key: 'leave', label: 'Leave', module: 'leave', description: 'Leave requests, approvals and balance changes' },
  { key: 'attendance', label: 'Attendance', module: 'attendance', description: 'Regularisation requests and decisions' },
  { key: 'content', label: 'Content calendar', module: 'content', description: 'Approvals and deadlines of posts' },
  { key: 'other', label: 'Other', module: null, description: 'Everything else' },
];
const KEYS = new Set(CATEGORIES.map((c) => c.key));
export const categoryOf = (type: string) => { const k = type.split('.')[0]; return KEYS.has(k) ? k : 'other'; };
export const categoryLabel = (key: string) => CATEGORIES.find((c) => c.key === key)?.label ?? 'Other';

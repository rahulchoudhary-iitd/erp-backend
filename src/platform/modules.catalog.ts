/**
 * Single source of truth for WHAT the platform can do.
 *
 * A module is a switchable feature bundle: the permissions it introduces and the navigation entries it
 * contributes. Super admins enable modules per enterprise; enterprise admins compose roles from the permissions
 * of the enabled modules; the web app builds its sidebar from `/me/bootstrap`, so nothing about roles, menus or
 * features is hard-coded in either codebase.
 */
export interface PermissionDef {
  key: string;
  label: string;
  /** only offered (and effective) when this other module is enabled too - e.g. "studio invoices" needs Studio */
  needs?: string;
}

export interface NavDef {
  key: string;
  label: string;
  path: string;
  icon: string;
  /** visible if the user holds ANY of these (empty = any signed-in user) */
  perms?: string[];
  section?: string;
}

export interface ModuleManifest {
  key: string;
  name: string;
  description: string;
  group: 'Platform' | 'People' | 'Operations' | 'Finance' | 'Growth';
  /** core modules cannot be disabled */
  core?: boolean;
  dependsOn?: string[];
  permissions: PermissionDef[];
  nav: NavDef[];
}

const P = (key: string, label: string, needs?: string): PermissionDef => (needs ? { key, label, needs } : { key, label });

export const MODULES: ModuleManifest[] = [
  {
    key: 'core',
    name: 'Core',
    description: 'Users, roles, departments, notifications and settings.',
    group: 'Platform',
    core: true,
    permissions: [
      P('users.view', 'View users'),
      P('users.manage', 'Create & edit users'),
      P('roles.view', 'View roles'),
      P('roles.manage', 'Create & edit roles'),
      P('departments.manage', 'Manage departments'),
      P('settings.manage', 'Manage enterprise settings'),
      P('audit.view', 'View audit log'),
    ],
    nav: [
      { key: 'home', label: 'Dashboard', path: '/', icon: 'LayoutDashboard' },
      { key: 'users', label: 'People', path: '/people', icon: 'Users', perms: ['users.view', 'users.manage'], section: 'Administration' },
      { key: 'roles', label: 'Roles & access', path: '/roles', icon: 'ShieldCheck', perms: ['roles.view', 'roles.manage'], section: 'Administration' },
      { key: 'departments', label: 'Departments', path: '/departments', icon: 'Network', perms: ['departments.manage', 'users.view'], section: 'Administration' },
      { key: 'settings', label: 'Settings', path: '/settings', icon: 'Settings', perms: ['settings.manage'], section: 'Administration' },
      { key: 'audit', label: 'Audit log', path: '/audit', icon: 'ScrollText', perms: ['audit.view'], section: 'Administration' },
    ],
  },
  {
    key: 'attendance',
    name: 'Attendance',
    description: 'Shifts, biometric (eSSL) devices, mobile check-in, regularisation, deductions and monthly reports.',
    group: 'People',
    permissions: [
      P('attendance.self', 'View own attendance & request regularisation'),
      P('attendance.team', 'View attendance of direct & indirect reports'),
      P('attendance.view_all', 'View everyone\'s attendance'),
      P('attendance.approve', 'Approve regularisation requests'),
      P('attendance.adjust', 'Add manual punches & deductions, import punches'),
      P('attendance.checkin', 'Check in from mobile / browser with location'),
      P('attendance.configure', 'Manage shifts, policies, geofences and devices'),
      P('attendance.export', 'Export attendance reports'),
      P('holidays.manage', 'Manage holidays'),
    ],
    nav: [
      { key: 'attendance', label: 'My attendance', path: '/attendance', icon: 'CalendarCheck', perms: ['attendance.self'], section: 'People' },
      { key: 'attendance-team', label: 'Team attendance', path: '/attendance/team', icon: 'CalendarRange', perms: ['attendance.team', 'attendance.view_all'], section: 'People' },
      { key: 'regularisation', label: 'Regularisation', path: '/attendance/regularisation', icon: 'FileClock', perms: ['attendance.self', 'attendance.approve'], section: 'People' },
      { key: 'attendance-setup', label: 'Attendance setup', path: '/attendance/setup', icon: 'Fingerprint', perms: ['attendance.configure'], section: 'People' },
      { key: 'holidays', label: 'Holidays', path: '/holidays', icon: 'PartyPopper', perms: ['attendance.self', 'holidays.manage'], section: 'People' },
    ],
  },
  {
    key: 'leave',
    name: 'Leave',
    description: 'Configurable leave types, balances, requests and approvals.',
    group: 'People',
    dependsOn: ['attendance'],
    permissions: [
      P('leave.self', 'Request leave & view own balances'),
      P('leave.approve', 'Approve leave requests'),
      P('leave.view_all', 'View all leave requests'),
      P('leave.configure', 'Manage leave types'),
      P('leave.adjust', 'Adjust leave balances'),
    ],
    nav: [
      { key: 'leave', label: 'Leave', path: '/leave', icon: 'Plane', perms: ['leave.self', 'leave.approve', 'leave.view_all'], section: 'People' },
      { key: 'leave-setup', label: 'Leave setup', path: '/leave/setup', icon: 'SlidersHorizontal', perms: ['leave.configure'], section: 'People' },
    ],
  },
  {
    key: 'projects',
    name: 'Projects & deliverables',
    description: 'Projects, deliverables with dependencies, custom workflows, templates and discussion threads. The shared base of the Studio, Furniture and Execution business lines.',
    group: 'Operations',
    permissions: [
      P('projects.view_all', 'View all projects'),
      P('projects.view_assigned', 'View projects I own or am a member of'),
      P('projects.manage', 'Create & edit projects'),
      P('deliverables.manage', 'Manage deliverables of every business line'),
      P('deliverables.view_all_lines', 'See the deliverables, trackers and templates of every business line'),
      P('deliverables.update', 'Update status of deliverables assigned to me'),
      P('projects.comment', 'Comment on deliverables'),
      P('projects.templates', 'Manage workflows and project templates'),
    ],
    nav: [
      { key: 'projects', label: 'Projects', path: '/projects', icon: 'FolderKanban', perms: ['projects.view_all', 'projects.view_assigned'], section: 'Work' },
      { key: 'all-deliverables', label: 'All deliverables', path: '/deliverables', icon: 'ListChecks', perms: ['projects.view_all', 'projects.view_assigned'], section: 'Work' },
      { key: 'project-setup', label: 'Workflows & templates', path: '/projects/setup', icon: 'Workflow', perms: ['projects.templates'], section: 'Work' },
    ],
  },
  {
    // a business line like Furniture (inventory) and Execution: switch it off and projects run without studio work
    key: 'studio',
    name: 'Studio',
    description: 'The design studio business line: studio deliverables, trackers and templates (including the design checklist library) and studio invoices.',
    group: 'Operations',
    dependsOn: ['projects'],
    permissions: [
      P('deliverables.view_studio', 'See studio deliverables, trackers and templates'),
      P('deliverables.manage_studio', 'Create & manage studio deliverables'),
    ],
    nav: [],
  },
  {
    key: 'timetracking',
    name: 'Time tracking',
    description: 'Start / hold / resume timers on deliverables, calendars and team timesheets.',
    group: 'Operations',
    dependsOn: ['projects'],
    permissions: [
      P('time.self', 'Track my own time'),
      P('time.team', 'View timesheets of my reports'),
      P('time.view_all', 'View all timesheets'),
    ],
    nav: [
      { key: 'time', label: 'Time tracker', path: '/time', icon: 'Timer', perms: ['time.self'], section: 'Work' },
      { key: 'time-team', label: 'Team timesheets', path: '/time/team', icon: 'Users2', perms: ['time.team', 'time.view_all'], section: 'Work' },
    ],
  },
  {
    key: 'inventory',
    name: 'Furniture inventory',
    description: 'Central store with weighted-average costing: material requests by deliverable owners, issue, returns, wastage and adjustments, bills of material, stock ledger.',
    group: 'Operations',
    dependsOn: ['projects'],
    permissions: [
      P('deliverables.manage_furniture', 'Create & manage furniture deliverables'),
      P('deliverables.view_furniture', 'See furniture deliverables, trackers and templates'),
      P('inventory.view', 'View stock & ledger'),
      P('inventory.catalog', 'Manage item catalog & bills of material'),
      P('inventory.request', 'Raise material requests (for deliverables you own) & confirm receipt'),
      P('inventory.approve', 'Approve material request lines'),
      P('inventory.approve_return', 'Approve or reject material returns'),
      P('inventory.issue', 'Issue / dispatch stock'),
      P('inventory.receive_return', 'Receive returned material at the store'),
      P('inventory.adjust', 'Raise stock adjustments & wastage'),
      P('inventory.adjust_approve', 'Approve stock adjustments & wastage'),
    ],
    nav: [
      { key: 'stock', label: 'Stock', path: '/inventory', icon: 'Boxes', perms: ['inventory.view'], section: 'Operations' },
      { key: 'requests', label: 'Material requests', path: '/inventory/requests', icon: 'ClipboardList', perms: ['inventory.request', 'inventory.approve', 'inventory.approve_return', 'inventory.issue', 'inventory.receive_return'], section: 'Operations' },
      { key: 'catalog', label: 'Catalog', path: '/inventory/catalog', icon: 'Library', perms: ['inventory.catalog'], section: 'Operations' },
    ],
  },
  {
    key: 'procurement',
    name: 'Furniture procurement',
    description: 'Vendors, purchase requests, competitive quotes with split allocation, purchase orders (always approved) and goods receipt into the store.',
    group: 'Operations',
    dependsOn: ['inventory'],
    permissions: [
      P('procurement.view', 'View purchase requests & orders'),
      P('procurement.vendors', 'Manage vendors'),
      P('procurement.request', 'Create purchase requests'),
      P('procurement.quote', 'Add vendor quotes'),
      P('procurement.allocate', 'Review quotes & allocate to vendors'),
      P('procurement.order', 'Create purchase orders'),
      P('procurement.approve', 'Approve purchase orders'),
      P('procurement.receive', 'Receive purchase order lines'),
      P('procurement.attach', 'Attach vendor invoices to purchase orders'),
    ],
    nav: [
      { key: 'purchase', label: 'Purchasing', path: '/procurement', icon: 'ShoppingCart', perms: ['procurement.view'], section: 'Operations' },
      { key: 'vendors', label: 'Vendors', path: '/procurement/vendors', icon: 'Store', perms: ['procurement.view', 'procurement.vendors'], section: 'Operations' },
    ],
  },
  {
    key: 'execution',
    name: 'Site execution',
    description: 'Construction-site inventory: sites with a supervisor and manager, requests fulfilled from the store, other sites, local buying or vendors, partial receipts, returns and store purchasing. Quantities only - no costing.',
    group: 'Operations',
    dependsOn: ['projects'],
    permissions: [
      P('deliverables.manage_execution', 'Create & manage execution deliverables'),
      P('deliverables.view_execution', 'See execution deliverables, trackers and templates'),
      P('execution.view_all', 'See every site, request, purchase and return'),
      P('execution.request', 'Raise requests, receive material and return stock (as the site supervisor)'),
      P('execution.allocate', 'Decide requests: allocate to store / sites / local / vendor; approve returns & purchases'),
      P('execution.store', 'Run the central store: dispatch, receive returns & purchases, count stock'),
      P('execution.procure', 'Raise store purchases, add quotes, handle vendor returns & invoices'),
      P('execution.catalog', 'Manage execution items & vendors'),
      P('execution.assign', 'Assign site supervisors & project managers'),
      P('execution.reports', 'Download purchase & pending-inventory reports'),
    ],
    nav: [
      { key: 'exec-sites', label: 'Sites & stock', path: '/execution', icon: 'HardHat', perms: ['execution.view_all', 'execution.request', 'execution.allocate', 'execution.store', 'execution.procure', 'execution.assign'], section: 'Site execution' },
      { key: 'exec-requests', label: 'Site requests', path: '/execution/requests', icon: 'ClipboardList', perms: ['execution.view_all', 'execution.request', 'execution.allocate', 'execution.store', 'execution.procure'], section: 'Site execution' },
      { key: 'exec-dispatches', label: 'Dispatches', path: '/execution/dispatches', icon: 'Truck', perms: ['execution.request', 'execution.store'], section: 'Site execution' },
      { key: 'exec-store', label: 'Central store', path: '/execution/store', icon: 'Warehouse', perms: ['execution.view_all', 'execution.store', 'execution.catalog', 'execution.procure', 'execution.allocate'], section: 'Site execution' },
      { key: 'exec-purchases', label: 'Store purchases', path: '/execution/purchases', icon: 'ShoppingCart', perms: ['execution.view_all', 'execution.procure', 'execution.allocate', 'execution.store'], section: 'Site execution' },
      { key: 'exec-returns', label: 'Site returns', path: '/execution/returns', icon: 'Undo2', perms: ['execution.view_all', 'execution.request', 'execution.allocate', 'execution.store', 'execution.procure'], section: 'Site execution' },
    ],
  },
  {
    key: 'labour',
    name: 'Production labour',
    description: 'Workers without logins, hourly / daily / monthly / piece-rate time logs and labour costing.',
    group: 'Operations',
    dependsOn: ['projects'],
    permissions: [
      P('labour.view', 'View workers & labour logs'),
      P('labour.manage', 'Manage workers'),
      P('labour.log', 'Log worker hours on deliverables'),
    ],
    nav: [{ key: 'labour', label: 'Workers', path: '/labour', icon: 'HardHat', perms: ['labour.view', 'labour.log'], section: 'Operations' }],
  },
  {
    key: 'billing',
    name: 'Billing',
    description: 'Customer invoices with GST treatment, payments and receivables.',
    group: 'Finance',
    dependsOn: ['projects'],
    permissions: [
      P('billing.view', 'View invoices & payments of every business line'),
      P('billing.manage', 'Create & issue invoices of every business line'),
      P('billing.payments', 'Record payments (on the invoices you can see)'),
      P('billing.view_studio', 'View studio invoices', 'studio'),
      P('billing.manage_studio', 'Create & issue studio invoices', 'studio'),
      P('billing.view_furniture', 'View furniture invoices', 'inventory'),
      P('billing.manage_furniture', 'Create & issue furniture invoices', 'inventory'),
      P('billing.view_execution', 'View execution invoices', 'execution'),
      P('billing.manage_execution', 'Create & issue execution invoices', 'execution'),
    ],
    nav: [{ key: 'billing', label: 'Invoices', path: '/billing', icon: 'ReceiptIndianRupee', perms: ['billing.view', 'billing.manage', 'billing.view_studio', 'billing.view_furniture', 'billing.view_execution', 'billing.manage_studio', 'billing.manage_furniture', 'billing.manage_execution'], section: 'Finance' }],
  },
  {
    key: 'costing',
    name: 'Cost reports',
    description: 'Deliverable and project cost roll-ups (material + labour), pending receipts and wastage.',
    group: 'Finance',
    dependsOn: ['inventory'],
    permissions: [P('reports.cost', 'View cost & operations reports')],
    nav: [{ key: 'reports', label: 'Reports', path: '/reports', icon: 'BarChart3', perms: ['reports.cost'], section: 'Finance' }],
  },
  {
    key: 'content',
    name: 'Content calendar',
    description: 'Plan posts on a monthly calendar with a configurable approval pipeline, SLA alerts and asset uploads.',
    group: 'Growth',
    permissions: [
      P('content.view', 'View content calendar'),
      P('content.manage', 'Create & edit posts'),
      P('content.approve', 'Approve pipeline stages'),
      P('content.configure', 'Configure pipeline & channels'),
    ],
    nav: [{ key: 'content', label: 'Content calendar', path: '/content', icon: 'Megaphone', perms: ['content.view'], section: 'Growth' }],
  },
];

export const MODULE_MAP = new Map(MODULES.map((m) => [m.key, m]));
export const ALL_MODULE_KEYS = MODULES.map((m) => m.key);
export const CORE_MODULE_KEYS = MODULES.filter((m) => m.core).map((m) => m.key);

/** Expands a requested module list with core modules and transitive dependencies. Unknown keys are dropped. */
export function resolveModules(requested: string[]): string[] {
  const out = new Set<string>();
  const stack = [...CORE_MODULE_KEYS, ...requested];
  while (stack.length) {
    const k = stack.pop()!;
    const m = MODULE_MAP.get(k);
    if (!m || out.has(k)) continue;
    out.add(k);
    stack.push(...(m.dependsOn ?? []));
  }
  return [...out];
}

/**
 * The permissions the given modules introduce. `enabled` is everything the enterprise has switched on (defaults to the
 * given modules): a permission that `needs` another module is left out unless that module is enabled too.
 */
export function permissionsOfModules(moduleKeys: Iterable<string>, enabled?: Iterable<string>): PermissionDef[] {
  const keys = [...moduleKeys];
  const on = new Set(enabled ?? keys);
  const seen = new Set<string>();
  const out: Array<PermissionDef & { module: string }> = [];
  for (const k of keys) {
    for (const p of MODULE_MAP.get(k)?.permissions ?? []) {
      if (p.needs && !on.has(p.needs)) continue;
      if (!seen.has(p.key)) {
        seen.add(p.key);
        out.push({ ...p, module: k });
      }
    }
  }
  return out;
}

export const ALL_PERMISSION_KEYS = new Set(MODULES.flatMap((m) => m.permissions.map((p) => p.key)));

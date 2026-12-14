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
    key: 'chat',
    name: 'Chat',
    description: 'Direct messages and group chats between everyone in the organisation, with files, replies, reactions and mentions.',
    group: 'People',
    permissions: [],
    nav: [{ key: 'chat', label: 'Chat', path: '/chat', icon: 'MessagesSquare' }],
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
    description: 'Projects, deliverables with dependencies, custom workflows, templates and discussion threads. The shared base of the Studio, Factory and Execution business lines.',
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
    key: 'tasks',
    name: 'Tasks',
    description: 'Jira-style tasks for any kind of work: assign them, estimate the time they need, move them through statuses on a list or board, log time (by hand or with the time tracker), discuss them and see each person\'s workload. A task can stand alone or link to a project and deliverable.',
    group: 'Operations',
    permissions: [
      P('tasks.use', 'See tasks I am involved in (and my team\'s), update the ones assigned to me, comment and log time'),
      P('tasks.create', 'Create tasks and assign them'),
      P('tasks.manage', 'Edit, reassign and delete any task I can see'),
      P('tasks.view_all', 'See every task and everyone\'s workload'),
      P('tasks.configure', 'Configure task statuses and types'),
    ],
    nav: [
      { key: 'tasks', label: 'Tasks', path: '/tasks', icon: 'SquareCheckBig', perms: ['tasks.use', 'tasks.view_all', 'tasks.manage'], section: 'Work' },
      { key: 'tasks-settings', label: 'Task settings', path: '/tasks/settings', icon: 'SlidersHorizontal', perms: ['tasks.configure'], section: 'Work' },
    ],
  },
  {
    key: 'timetracking',
    name: 'Time tracking',
    description: 'Start / hold / resume timers (on tasks, when Tasks is on), calendars and team timesheets.',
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
    name: 'Factory inventory',
    description: 'Central store with weighted-average costing: material requests by deliverable owners, issue, returns, wastage and adjustments, bills of material, stock ledger.',
    group: 'Operations',
    dependsOn: ['projects'],
    permissions: [
      P('deliverables.manage_furniture', 'Create & manage factory deliverables'),
      P('deliverables.view_furniture', 'See factory deliverables, trackers and templates'),
      P('inventory.view', 'View stock & ledger'),
      P('inventory.catalog', 'Manage item catalog & bills of material'),
      P('inventory.request', 'Raise material requests (for deliverables you own) & confirm receipt'),
      P('inventory.approve', 'Approve material request lines'),
      P('inventory.approve_return', 'Approve or reject material returns'),
      P('inventory.issue', 'Issue / dispatch stock'),
      P('inventory.receive_return', 'Receive returned material at the store'),
      P('inventory.adjust', 'Raise stock adjustments & wastage'),
      P('inventory.adjust_approve', 'Approve stock adjustments & wastage'),
      P('inventory.plants_manage', 'Manage plants & stores (add, edit, close; set a plant\'s primary store)'),
      P('inventory.assign_plant_roles', 'Assign plant heads & purchase managers'),
      P('inventory.assign_store_managers', 'Assign store managers'),
      P('inventory.plant_head', 'Can be a plant head (approves the plant\'s material requests, returns & adjustments)'),
      P('inventory.store_manager', 'Can be a store manager (issues, receives & counts stock for their store)'),
      P('inventory.production_incharge', 'Can be a production in-charge (assigned factory deliverables - and production orders of products - to produce; requests their material)'),
    ],
    nav: [
      { key: 'stock', label: 'Stock', path: '/inventory', icon: 'Boxes', perms: ['inventory.view'], section: 'Operations' },
      { key: 'requests', label: 'Material requests', path: '/inventory/requests', icon: 'ClipboardList', perms: ['inventory.request', 'inventory.approve', 'inventory.approve_return', 'inventory.issue', 'inventory.receive_return', 'inventory.plant_head', 'inventory.store_manager'], section: 'Operations' },
      { key: 'tools', label: 'Tools', path: '/inventory/tools', icon: 'Wrench', perms: ['inventory.view', 'inventory.issue', 'inventory.store_manager', 'inventory.request', 'inventory.production_incharge'], section: 'Operations' },
      { key: 'catalog', label: 'Catalog', path: '/inventory/catalog', icon: 'Library', perms: ['inventory.catalog'], section: 'Operations' },
      { key: 'plants', label: 'Plants & stores', path: '/inventory/plants', icon: 'Factory', perms: ['inventory.view', 'inventory.plants_manage', 'inventory.assign_plant_roles', 'inventory.assign_store_managers', 'inventory.plant_head', 'inventory.store_manager'], section: 'Operations' },
    ],
  },
  {
    // furniture made for stock, before a customer asks, and sold from stock - separate from projects
    key: 'products',
    name: 'Factory products & sales',
    description: 'A product catalog with variants, images and details; production orders for stock run by a floor in-charge (material requests, labour and cost as for factory deliverables, with no project); finished stock changed only by approved moves; customers, sales orders, dispatches and invoices; product reports.',
    group: 'Operations',
    dependsOn: ['inventory'],
    permissions: [
      P('products.view', 'View products, variants and their stock'),
      P('products.manage', 'Add & edit products: details, images, variants, prices, bills of material'),
      P('products.view_cost', 'See product costs: estimates, production cost, stock value and profit'),
      P('production.create', 'Start production orders, assign the floor in-charge, complete or cancel them'),
      P('production.view_all', 'See every production order (otherwise only the ones assigned to me)'),
      P('product_stock.request', 'Ask for product stock increases, decreases and transfers between stores'),
      P('product_stock.approve', 'Approve product stock changes raised by others (production stock-in, corrections, transfers, dispatches)'),
      P('customers.manage', 'Add & edit customers'),
      P('sales.view', 'View sales orders and dispatches'),
      P('sales.manage', 'Create, confirm, close and cancel sales orders'),
      P('sales.dispatch', 'Dispatch products against sales orders'),
    ],
    nav: [
      { key: 'products', label: 'Products', path: '/products', icon: 'Armchair', perms: ['products.view', 'products.manage', 'products.view_cost', 'production.create', 'sales.manage'], section: 'Products & sales' },
      { key: 'production', label: 'Production', path: '/production', icon: 'Hammer', perms: ['production.create', 'production.view_all', 'inventory.production_incharge'], section: 'Products & sales' },
      { key: 'product-stock', label: 'Product stock', path: '/products/stock', icon: 'PackageCheck', perms: ['products.view', 'product_stock.request', 'product_stock.approve', 'sales.dispatch'], section: 'Products & sales' },
      { key: 'sales', label: 'Sales orders', path: '/sales', icon: 'HandCoins', perms: ['sales.view', 'sales.manage', 'sales.dispatch'], section: 'Products & sales' },
      { key: 'customers', label: 'Customers', path: '/sales/customers', icon: 'Contact', perms: ['customers.manage', 'sales.view', 'sales.manage'], section: 'Products & sales' },
      { key: 'product-reports', label: 'Product reports', path: '/products/reports', icon: 'BarChart3', perms: ['products.view_cost', 'production.view_all', 'sales.view', 'sales.manage'], section: 'Products & sales' },
    ],
  },
  {
    key: 'procurement',
    name: 'Factory procurement',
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
      P('procurement.approve_return', 'Approve returns to vendor'),
      P('procurement.receive', 'Receive purchase order lines'),
      P('procurement.attach', 'Attach vendor invoices to purchase orders'),
      P('procurement.purchase_manager', 'Can be a purchase manager (handles the plant\'s purchase requests & orders)'),
    ],
    nav: [
      { key: 'purchase', label: 'Purchasing', path: '/procurement', icon: 'ShoppingCart', perms: ['procurement.view', 'procurement.purchase_manager'], section: 'Operations' },
      { key: 'vendors', label: 'Vendors', path: '/procurement/vendors', icon: 'Store', perms: ['procurement.view', 'procurement.vendors'], section: 'Operations' },
    ],
  },
  {
    key: 'execution',
    name: 'Site execution',
    description: 'Construction sites: BOQ with approvals and changes, requests within the BOQ approved by the site\'s project manager then procurement, fulfilled from the store, other sites (permanent or on loan), local buying or vendor POs, GRNs, returns, work orders, and the real / committed cost of every project.',
    group: 'Operations',
    dependsOn: ['projects'],
    permissions: [
      P('deliverables.manage_execution', 'Create & manage execution deliverables'),
      P('deliverables.view_execution', 'See execution deliverables, trackers and templates'),
      P('execution.view_all', 'See every site, request, purchase and return'),
      P('execution.site_supervisor', 'Can be a site supervisor (raises requests, receives material, lends and returns stock for the sites they are assigned to)'),
      P('execution.project_manager', 'Can be a project manager (level 1: approves the requests of the sites they are assigned to, and transfers / loans made permanent from them)'),
      P('execution.procurement_manager', 'Can be a procurement manager (level 2: for the sites they are assigned to, approves requests and decides how and from which store they are provided, and can ask a store manager whether an item is available; approves returns and store POs)'),
      P('execution.store_manager', 'Can be a store manager (sees every site request, answers procurement questions about what the store holds, dispatches, receives POs & returns, and counts stock for the stores they are assigned to)'),
      P('execution.stores_manage', 'Manage stores (add, edit, close)'),
      P('execution.request', 'Raise requests, receive material, send loans back and return stock for ANY site that has a supervisor (legacy: use "Can be a site supervisor")'),
      P('execution.approve_pm', 'Level 1 for the sites I manage (legacy: use "Can be a project manager")'),
      P('execution.approve_procurement', 'Level 2 for EVERY site and every store PO, without being its procurement manager (legacy: use "Can be a procurement manager")'),
      P('execution.allocate', 'Approve returns from every site (to the store or the vendor)'),
      P('execution.boq_prepare', 'Prepare BOQs and request BOQ changes'),
      P('execution.boq_approve', 'Approve BOQs and BOQ changes'),
      P('execution.view_costs', 'See prices and costs: BOQ rates, PO / work order prices, stock values, project real & committed cost'),
      P('execution.store', 'Run EVERY store: dispatch, receive returns & POs (GRN), count stock (legacy: use "Can be a store manager")'),
      P('execution.procure', 'Raise store POs, close undelivered PO lines, handle vendor returns & invoices'),
      P('execution.wo_create', 'Write work orders'),
      P('execution.wo_approve', 'Approve work orders'),
      P('execution.wo_progress', 'Record work done on work orders'),
      P('execution.catalog', 'Manage execution items & vendors'),
      P('execution.assign', 'Assign site supervisors, project managers, procurement managers and store managers'),
      P('execution.configure', 'Execution settings: BOQ usage flag %, approval reminders'),
      P('execution.reports', 'Download purchase & pending-inventory reports'),
    ],
    nav: [
      { key: 'exec-sites', label: 'Sites & stock', path: '/execution', icon: 'HardHat', perms: ['execution.view_all', 'execution.request', 'execution.allocate', 'execution.store', 'execution.procure', 'execution.assign', 'execution.approve_pm', 'execution.approve_procurement', 'execution.site_supervisor', 'execution.project_manager', 'execution.procurement_manager', 'execution.store_manager'], section: 'Site execution' },
      { key: 'exec-requests', label: 'Site requests', path: '/execution/requests', icon: 'ClipboardList', perms: ['execution.view_all', 'execution.request', 'execution.allocate', 'execution.store', 'execution.procure', 'execution.approve_pm', 'execution.approve_procurement', 'execution.site_supervisor', 'execution.project_manager', 'execution.procurement_manager', 'execution.store_manager'], section: 'Site execution' },
      { key: 'exec-dispatches', label: 'Dispatches', path: '/execution/dispatches', icon: 'Truck', perms: ['execution.request', 'execution.store', 'execution.site_supervisor', 'execution.store_manager'], section: 'Site execution' },
      { key: 'exec-store', label: 'Stores', path: '/execution/store', icon: 'Warehouse', perms: ['execution.view_all', 'execution.store', 'execution.catalog', 'execution.procure', 'execution.allocate', 'execution.approve_procurement', 'execution.stores_manage', 'execution.assign', 'execution.procurement_manager', 'execution.store_manager'], section: 'Site execution' },
      { key: 'exec-transfers', label: 'Transfers to approve', path: '/execution/transfers', icon: 'ArrowLeftRight', perms: ['execution.approve_pm', 'execution.project_manager'], section: 'Site execution' },
      { key: 'exec-loans', label: 'Loans between sites', path: '/execution/loans', icon: 'Repeat', perms: ['execution.view_all', 'execution.request', 'execution.approve_pm', 'execution.approve_procurement', 'execution.store', 'execution.site_supervisor', 'execution.project_manager', 'execution.procurement_manager', 'execution.store_manager'], section: 'Site execution' },
      { key: 'exec-pos', label: 'Purchase orders', path: '/execution/pos', icon: 'ShoppingCart', perms: ['execution.view_all', 'execution.procure', 'execution.approve_procurement', 'execution.store', 'execution.view_costs', 'execution.procurement_manager', 'execution.store_manager'], section: 'Site execution' },
      { key: 'exec-wos', label: 'Work orders', path: '/execution/work-orders', icon: 'FileSignature', perms: ['execution.view_all', 'execution.wo_create', 'execution.wo_approve', 'execution.wo_progress', 'execution.view_costs'], section: 'Site execution' },
      { key: 'exec-returns', label: 'Site returns', path: '/execution/returns', icon: 'Undo2', perms: ['execution.view_all', 'execution.request', 'execution.allocate', 'execution.store', 'execution.procure', 'execution.approve_procurement', 'execution.site_supervisor', 'execution.project_manager', 'execution.procurement_manager', 'execution.store_manager'], section: 'Site execution' },
      { key: 'exec-boq-changes', label: 'BOQ changes', path: '/execution/boq-changes', icon: 'History', perms: ['execution.view_all', 'execution.boq_prepare', 'execution.boq_approve', 'execution.view_costs'], section: 'Site execution' },
      { key: 'exec-analysis', label: 'BOQ vs actual', path: '/execution/analysis', icon: 'BarChart3', perms: ['execution.view_costs'], section: 'Site execution' },
      { key: 'exec-undelivered', label: 'Undelivered', path: '/execution/undelivered', icon: 'PackageSearch', perms: ['execution.view_all', 'execution.request', 'execution.approve_pm', 'execution.approve_procurement', 'execution.store', 'execution.procure', 'execution.site_supervisor', 'execution.project_manager', 'execution.procurement_manager', 'execution.store_manager'], section: 'Site execution' },
      { key: 'exec-settings', label: 'Execution settings', path: '/execution/settings', icon: 'SlidersHorizontal', perms: ['execution.configure'], section: 'Site execution' },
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
      P('billing.view_furniture', 'View factory invoices', 'inventory'),
      P('billing.manage_furniture', 'Create & issue factory invoices', 'inventory'),
      P('billing.view_execution', 'View execution invoices', 'execution'),
      P('billing.manage_execution', 'Create & issue execution invoices', 'execution'),
    ],
    nav: [{ key: 'billing', label: 'Invoices', path: '/billing', icon: 'ReceiptIndianRupee', perms: ['billing.view', 'billing.manage', 'billing.view_studio', 'billing.view_furniture', 'billing.view_execution', 'billing.manage_studio', 'billing.manage_furniture', 'billing.manage_execution'], section: 'Finance' }],
  },
  {
    key: 'costing',
    name: 'Cost reports',
    description: 'Project and deliverable cost by business line (studio, factory, execution); with factory inventory also purchases, stock valuation, pending receipts and wastage.',
    group: 'Finance',
    dependsOn: ['projects'],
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

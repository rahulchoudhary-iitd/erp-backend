import { permissionsOfModules } from '../platform/modules.catalog';

/**
 * Starter roles seeded for every enterprise: the roles the business has always worked with, as ordinary, fully
 * editable roles. Permissions that belong to a module the enterprise has not enabled are left out, and are added
 * automatically if the module is switched on later (see `starterRolePlan`).
 */
export interface RoleTemplate {
  name: string;
  description: string;
  permissions: string[];
  /** the module this role is built around: the role is only created (and kept up to date) when that module is enabled */
  needs?: string;
  /** general-purpose role that exists in every enterprise */
  always?: boolean;
}

const SELF = ['attendance.self', 'attendance.checkin', 'leave.self', 'time.self'];

const RAW_TEMPLATES: RoleTemplate[] = [
  // ------------------------------------------------------------------ everyone
  { name: 'Employee', always: true, description: 'Everyday self-service access.', permissions: [...SELF, 'projects.view_assigned', 'projects.comment', 'deliverables.update', 'content.view'] },
  {
    name: 'HR', always: true, description: 'People, attendance, leave and holidays.',
    permissions: ['users.view', 'users.manage', 'departments.manage', 'attendance.self', 'attendance.view_all', 'attendance.adjust', 'attendance.approve', 'attendance.configure', 'attendance.export', 'holidays.manage', 'leave.self', 'leave.approve', 'leave.view_all', 'leave.configure', 'leave.adjust', 'time.view_all'],
  },
  { name: 'Accountant', needs: 'billing', description: 'Customer invoices, payments and costing.', permissions: ['billing.view', 'billing.manage', 'billing.payments', 'reports.cost', 'projects.view_all', 'attendance.self', 'leave.self'] },

  // ------------------------------------------------------------------ studio
  {
    name: 'Studio head', needs: 'studio', description: 'Oversees every studio project and its tracker.',
    permissions: ['projects.view_all', 'projects.manage', 'projects.templates', 'deliverables.update', 'projects.comment', 'time.view_all', 'time.team', 'attendance.team', 'reports.cost', 'billing.view', 'users.view', ...SELF, 'deliverables.manage_studio'],
  },
  {
    name: 'Studio lead', needs: 'studio', description: 'Leads the design team: plans projects, assigns deliverables, edits the tracker.',
    permissions: ['projects.view_all', 'projects.manage', 'projects.templates', 'deliverables.update', 'projects.comment', 'time.team', 'attendance.team', 'attendance.approve', 'leave.approve', 'users.view', ...SELF, 'deliverables.manage_studio'],
  },
  { name: 'Studio', needs: 'studio', description: 'Designer: works on the deliverables assigned to them.', permissions: ['projects.view_assigned', 'deliverables.update', 'projects.comment', ...SELF] },

  // ------------------------------------------------------------------ factory (internally the 'furniture' line)
  {
    name: 'Factory head', needs: 'inventory', description: 'Oversees the factory business: stock, purchasing, labour, costs and project trackers.',
    permissions: ['inventory.view', 'procurement.view', 'labour.view', 'reports.cost', 'billing.view', 'projects.view_all', 'projects.manage', 'projects.templates', 'deliverables.update', 'projects.comment', 'time.view_all', 'users.view', 'attendance.self', 'leave.self', 'deliverables.manage_furniture', 'inventory.plants_manage', 'inventory.assign_plant_roles', 'inventory.assign_store_managers'],
  },
  {
    name: 'Plant head', needs: 'inventory', description: 'Heads a plant: approves its material requests, returns and wastage; vendor quotes and purchase orders.',
    permissions: ['inventory.view', 'inventory.plant_head', 'inventory.assign_store_managers', 'procurement.view', 'procurement.allocate', 'procurement.approve', 'labour.view', 'reports.cost', 'projects.view_all', 'projects.comment', 'attendance.self', 'leave.self', 'deliverables.manage_furniture'],
  },
  {
    name: 'Factory purchase manager', needs: 'procurement', description: 'Buys for a plant: vendors, quotes and purchase orders.',
    permissions: ['inventory.view', 'procurement.view', 'procurement.vendors', 'procurement.purchase_manager', 'attendance.self', 'leave.self'],
  },
  {
    name: 'Factory store manager', needs: 'inventory', description: 'Runs a store: catalog, issuing, goods receipt, returns, stock counts and labour logging.',
    permissions: ['inventory.view', 'inventory.catalog', 'inventory.store_manager', 'procurement.view', 'procurement.request', 'labour.view', 'labour.log', 'projects.view_assigned', 'attendance.self', 'leave.self'],
  },
  {
    name: 'Floor in-charge', needs: 'inventory', description: 'Production in-charge on the shop floor: produces deliverables, requests their material, returns what is unused.',
    permissions: ['inventory.view', 'inventory.request', 'inventory.production_incharge', 'projects.view_assigned', 'deliverables.update', 'projects.comment', 'attendance.self', 'attendance.checkin', 'leave.self', 'time.self'],
  },
  {
    name: 'Factory accounts', needs: 'procurement', description: 'Vendor invoices on purchase orders, customer invoices and payments.',
    permissions: ['procurement.view', 'procurement.attach', 'inventory.view', 'billing.view', 'billing.manage', 'billing.payments', 'reports.cost', 'attendance.self', 'leave.self'],
  },

  // ------------------------------------------------------------------ site execution
  {
    name: 'Execution head', needs: 'execution', description: 'Oversees every site: decides requests, assigns people, edits trackers, sees reports.',
    permissions: ['execution.view_all', 'execution.allocate', 'execution.assign', 'execution.stores_manage', 'execution.catalog', 'execution.reports', 'execution.boq_approve', 'execution.wo_approve', 'execution.view_costs', 'execution.configure', 'projects.view_all', 'projects.manage', 'projects.templates', 'deliverables.update', 'projects.comment', 'users.view', ...SELF, 'deliverables.manage_execution'],
  },
  {
    name: 'Execution site supervisor', needs: 'execution', description: 'Runs the sites they are assigned to: raises material requests, receives deliveries, lends to other sites, returns surplus.',
    permissions: ['execution.site_supervisor', 'execution.wo_progress', 'projects.view_assigned', 'deliverables.update', 'projects.comment', 'attendance.self', 'attendance.checkin', 'leave.self'],
  },
  {
    name: 'Execution project manager', needs: 'execution', description: 'Level 1 approval of the requests of the sites they are assigned to; prepares BOQs and work orders.',
    permissions: ['execution.project_manager', 'execution.boq_prepare', 'execution.wo_create', 'execution.view_costs', 'projects.view_all', 'deliverables.update', 'projects.comment', 'attendance.self', 'leave.self', 'deliverables.manage_execution'],
  },
  {
    name: 'Execution procurement manager', needs: 'execution', description: 'Level 2 for the sites they are assigned to: approves their requests and decides how, and from which store, they are provided; returns, store POs, vendor returns and invoices.',
    permissions: ['execution.procurement_manager', 'execution.procure', 'execution.view_costs', 'execution.catalog', 'execution.reports', 'projects.view_all', 'deliverables.update', 'attendance.self', 'leave.self'],
  },
  {
    name: 'Execution store manager', needs: 'execution', description: 'Runs the stores they are assigned to: dispatches, receives POs and returns, counts stock.',
    permissions: ['execution.store_manager', 'execution.catalog', 'attendance.self', 'leave.self'],
  },

  // ------------------------------------------------------------------ social media
  { name: 'Social media team member', needs: 'content', description: 'Creates and edits posts and moves them through the pipeline.', permissions: ['content.view', 'content.manage', 'attendance.self', 'leave.self'] },
  { name: 'Social media team lead', needs: 'content', description: 'Plans the calendar and approves stages that need an approver.', permissions: ['content.view', 'content.manage', 'content.approve', 'attendance.self', 'leave.self'] },
  { name: 'Social media head', needs: 'content', description: 'Owns the content calendar, its pipeline and settings.', permissions: ['content.view', 'content.manage', 'content.approve', 'content.configure', 'attendance.self', 'leave.self'] },
];

/**
 * Which starter roles an enterprise still needs, given what already exists and what is enabled.
 * - a template whose name is not taken becomes a new role (limited to enabled modules);
 * - an existing role of that name gets the permissions of `justEnabled` modules added (never removed), so switching
 *   a module on later does not leave the starter roles without it. Roles the admin renamed or deleted are not recreated
 *   unless `all` is set (the explicit "add starter roles" action).
 */
/**
 * Each starter role also gets the right "see this line's deliverables" permission: studio roles see studio, furniture roles
 * furniture, execution roles execution, and roles that look across the business (accountant) see every line. A plain employee
 * keeps seeing only what is assigned to them.
 */
/** The factory line's starter roles (the line is called 'furniture' inside; people see "Factory"). */
const FACTORY_ROLES = new Set(['Factory head', 'Plant head', 'Factory purchase manager', 'Factory store manager', 'Floor in-charge', 'Factory accounts']);
/** Old starter-role names -> new ones; existing roles are renamed once at start-up. */
export const RENAMED_ROLES: Record<string, string> = { 'Furniture head': 'Factory head', 'Furniture plant head': 'Plant head', 'Furniture purchase manager': 'Factory purchase manager', 'Furniture store manager': 'Factory store manager', 'Furniture floor in-charge': 'Floor in-charge', 'Furniture accounts': 'Factory accounts' };
const lineOfRole = (name: string) => (name.startsWith('Studio') ? 'studio' : FACTORY_ROLES.has(name) ? 'furniture' : name.startsWith('Execution') ? 'execution' : null);

/** Everyone creates and works on tasks; heads see every task and manage them, leads and project managers manage them. */
const taskPermsOf = (name: string) => ['tasks.use', 'tasks.create', ...(/head$/i.test(name) ? ['tasks.manage', 'tasks.view_all'] : /(lead|project manager)$/i.test(name) ? ['tasks.manage'] : [])];

export const ROLE_TEMPLATES: RoleTemplate[] = RAW_TEMPLATES.map((r) => ({ ...r, permissions: [...r.permissions, ...taskPermsOf(r.name)] })).map((raw) => {
  // a line's own roles bill only that line (billing.view -> billing.view_furniture, ...); company-wide roles keep all lines
  const ln = lineOfRole(raw.name);
  const t = ln ? { ...raw, permissions: raw.permissions.map((p) => (p === 'billing.view' || p === 'billing.manage' ? `${p}_${ln}` : p)) } : raw;
  if (!t.permissions.some((p) => p === 'projects.view_all' || p === 'projects.view_assigned') || t.name === 'Employee') return t;
  const view = ln ? `deliverables.view_${ln}` : 'deliverables.view_all_lines';
  return { ...t, permissions: t.permissions.includes(view) ? t.permissions : [...t.permissions, view] };
});

export function starterRolePlan(existingNames: string[], enabledModules: string[], opts: { all?: boolean; justEnabled?: string[] } = {}) {
  const allowed = new Set(permissionsOfModules(enabledModules).map((p) => p.key));
  // newly available = allowed now but not without the just-enabled modules (this also catches permissions that `need`
  // one of them, like studio invoices living in Billing)
  const before = new Set(permissionsOfModules(enabledModules.filter((m) => !(opts.justEnabled ?? []).includes(m))).map((p) => p.key));
  const fresh = new Set([...allowed].filter((p) => opts.justEnabled?.length && !before.has(p)));
  const have = new Set(existingNames);
  const create: RoleTemplate[] = [];
  const extend: Array<{ name: string; add: string[] }> = [];
  for (const t of ROLE_TEMPLATES) {
    const perms = t.permissions.filter((p) => allowed.has(p));
    // a role built around a module that is not enabled would be an empty shell - leave it out
    if (t.needs && !enabledModules.includes(t.needs)) continue;
    if (!have.has(t.name)) {
      if (opts.all || (opts.justEnabled && perms.some((p) => fresh.has(p)))) create.push({ ...t, permissions: perms });
    } else if (opts.justEnabled) {
      const add = perms.filter((p) => fresh.has(p));
      if (add.length) extend.push({ name: t.name, add });
    }
  }
  return { create, extend };
}

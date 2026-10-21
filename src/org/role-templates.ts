/**
 * Starter roles seeded for every new enterprise. They are ordinary, fully editable roles - just a convenient
 * starting point so an admin does not face a blank permission matrix. Permissions not belonging to an enabled
 * module are dropped at seeding time.
 */
export interface RoleTemplate {
  name: string;
  description: string;
  permissions: string[];
}

export const ROLE_TEMPLATES: RoleTemplate[] = [
  {
    name: 'Employee',
    description: 'Everyday self-service access.',
    permissions: ['attendance.self', 'attendance.checkin', 'leave.self', 'time.self', 'projects.view_assigned', 'projects.comment', 'deliverables.update', 'content.view', 'inventory.request', 'inventory.receive', 'inventory.view'],
  },
  {
    name: 'Manager',
    description: 'Approves leave & regularisation, sees the team.',
    permissions: [
      'users.view', 'attendance.self', 'attendance.team', 'attendance.approve', 'attendance.checkin', 'leave.self', 'leave.approve', 'time.self', 'time.team',
      'projects.view_assigned', 'projects.manage', 'deliverables.manage', 'deliverables.update', 'projects.comment', 'inventory.view', 'inventory.request', 'inventory.approve', 'inventory.receive', 'inventory.consume', 'reports.cost',
    ],
  },
  {
    name: 'HR',
    description: 'People, attendance, leave and holidays.',
    permissions: [
      'users.view', 'users.manage', 'departments.manage', 'attendance.self', 'attendance.view_all', 'attendance.adjust', 'attendance.approve', 'attendance.configure', 'attendance.export', 'holidays.manage',
      'leave.self', 'leave.approve', 'leave.view_all', 'leave.configure', 'leave.adjust', 'time.view_all',
    ],
  },
  {
    name: 'Store keeper',
    description: 'Issues stock, receives goods, raises adjustments.',
    permissions: ['inventory.view', 'inventory.issue', 'inventory.receive', 'inventory.adjust', 'inventory.transfer', 'inventory.request', 'procurement.view', 'procurement.receive', 'procurement.request'],
  },
  {
    name: 'Purchase manager',
    description: 'Vendors, quotes, purchase orders.',
    permissions: ['inventory.view', 'procurement.view', 'procurement.vendors', 'procurement.request', 'procurement.quote', 'procurement.allocate', 'procurement.order', 'procurement.receive'],
  },
  {
    name: 'Production supervisor',
    description: 'Runs the shop floor: deliverables, labour logs, material requests.',
    permissions: [
      'projects.view_all', 'deliverables.manage', 'deliverables.update', 'projects.comment', 'labour.view', 'labour.log', 'inventory.view', 'inventory.request', 'inventory.receive', 'inventory.adjust', 'time.self',
      'attendance.self', 'attendance.checkin', 'leave.self',
    ],
  },
  {
    name: 'Accountant',
    description: 'Invoices, payments, costing and PO approvals.',
    permissions: ['billing.view', 'billing.manage', 'billing.payments', 'reports.cost', 'procurement.view', 'procurement.approve', 'inventory.view', 'inventory.adjust_approve', 'labour.view', 'projects.view_all'],
  },
  {
    name: 'Content manager',
    description: 'Plans and approves the content calendar.',
    permissions: ['content.view', 'content.manage', 'content.approve', 'content.configure', 'attendance.self', 'leave.self'],
  },
];

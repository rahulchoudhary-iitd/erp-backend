/**
 * Optional demo data: one enterprise with every module on, a small team, a store, vendors, holidays,
 * a project template and a sample project. Safe to run once on an empty database.
 *   npm run seed:demo
 * Sign in afterwards with  demo.admin@example.com / Demo@12345  (also manager@, store@, employee@ same password).
 */
import 'reflect-metadata';
import * as bcrypt from 'bcryptjs';
import { NestFactory } from '@nestjs/core';
import { getModelToken } from '@nestjs/mongoose';
import { AppModule } from '../src/app.module';
import { AuthUser } from '../src/common/decorators';
import { ALL_MODULE_KEYS } from '../src/platform/modules.catalog';
import { PlatformService } from '../src/platform/platform.service';
import { CatalogService } from '../src/inventory/catalog.service';
import { ProcurementService } from '../src/procurement/procurement.service';
import { ProjectsService } from '../src/projects/projects.service';
import { TemplatesService } from '../src/projects/templates.service';
import { WorkCalendarService } from '../src/hr/attendance/calendar.service';
import { UsersService } from '../src/org/users.service';
import { RolesService } from '../src/org/roles.service';
import { User } from '../src/org/org.schemas';

const PASSWORD = 'Demo@12345';

async function main() {
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  const platform = app.get(PlatformService);
  const sa: AuthUser = { sub: '000000000000000000000000', kind: 'superadmin', name: 'seed', permissions: new Set(), modules: new Set() };

  const created = await platform.createEnterprise(
    { name: 'Demo Interiors', modules: ALL_MODULE_KEYS, admin: { name: 'Demo Admin', email: 'demo.admin@example.com' }, settings: { poApprovalThreshold: 10000 }, city: 'Bengaluru', state: 'Karnataka', gstNumber: '29ABCDE1234F1Z5' } as any,
    sa,
  );
  const eid = String(created.enterprise._id);
  const admin: AuthUser = { sub: created.admin.id, kind: 'user', eid, name: 'Demo Admin', permissions: new Set(['*', 'deliverables.manage', 'billing.manage', 'projects.view_all', 'inventory.view', 'deliverables.view_all_lines']), modules: new Set(ALL_MODULE_KEYS) };
  const users = app.get(UsersService);
  const roles = await app.get(RolesService).list(eid);
  const role = (n: string) => roles.find((r: any) => r.name === n)!.id;

  const mk = async (name: string, email: string, roleName: string, extra: any = {}) => {
    const r = await users.create(eid, { name, email, roleId: role(roleName), sendInvite: false, joiningDate: '2024-04-01', ...extra }, admin);
    await app.get(getModelToken(User.name)).updateOne({ _id: r.user._id }, { passwordHash: await bcrypt.hash(PASSWORD, 10), status: 'active' });
    return r.user;
  };
  await app.get(getModelToken(User.name)).updateOne({ _id: created.admin.id }, { passwordHash: await bcrypt.hash(PASSWORD, 10), status: 'active' });
  const manager = await mk('Meera Manager', 'manager@example.com', 'Furniture head', { designation: 'Operations Manager', biometricId: '2' });
  await mk('Ravi Employee', 'employee@example.com', 'Employee', { designation: 'Designer', managerId: String(manager._id), biometricId: '3' });
  await mk('Sana Store', 'store@example.com', 'Furniture store manager', { designation: 'Store keeper', managerId: String(manager._id) });
  await mk('Pooja Purchase', 'purchase@example.com', 'Furniture purchase manager', { designation: 'Purchase manager' });

  const cal = app.get(WorkCalendarService);
  const year = new Date().getFullYear();
  await cal.upsertHolidays(eid, [{ date: `${year}-01-26`, name: 'Republic Day' }, { date: `${year}-08-15`, name: 'Independence Day' }, { date: `${year}-10-02`, name: 'Gandhi Jayanti' }, { date: `${year}-12-25`, name: 'Christmas' }], admin);

  const catalog = app.get(CatalogService);
  await catalog.importRows(eid, admin, [
    { group: 'Raw material', category: 'Boards', name: 'Plywood 18mm', unit: 'sheet', reorderLevel: 20, openingQty: 80, unitCost: 1850 },
    { group: 'Raw material', category: 'Boards', name: 'MDF 12mm', unit: 'sheet', reorderLevel: 10, openingQty: 40, unitCost: 980 },
    { group: 'Raw material', category: 'Hardware', name: 'Soft-close hinge', unit: 'pcs', reorderLevel: 100, openingQty: 400, unitCost: 85 },
    { group: 'Consumables', category: 'Finishing', name: 'PU lacquer 20L', unit: 'can', reorderLevel: 3, openingQty: 8, unitCost: 6400 },
  ]);
  await app.get(ProcurementService).saveVendor(eid, null, { name: 'Greenply Distributors', gstNumber: '29AAACG1234A1Z2', contactName: 'Anil', contactPhone: '9000000001' } as any, admin);

  const tpl = await app.get(TemplatesService).save(eid, null, {
    name: 'Modular kitchen',
    description: 'Standard steps from site measurement to handover',
    items: [
      { key: 'measure', name: 'Site measurement', dependsOn: [], offsetDays: 0 },
      { key: 'design', name: 'Layout & 3D design', dependsOn: ['measure'], offsetDays: 5 },
      { key: 'approval', name: 'Client approval', dependsOn: ['design'], offsetDays: 8 },
      { key: 'cutting', name: 'Panel cutting', dependsOn: ['approval'], offsetDays: 12 },
      { key: 'assembly', name: 'Assembly & finishing', dependsOn: ['cutting'], offsetDays: 22 },
      { key: 'install', name: 'Installation', dependsOn: ['assembly'], offsetDays: 28 },
    ],
  }, admin);
  await app.get(TemplatesService).instantiate(eid, admin, String((tpl as any)._id), { name: 'Kitchen - Villa 14', customer: { name: 'Mr. Kapoor' }, startDate: `${year}-${String(new Date().getMonth() + 1).padStart(2, '0')}-01` });
  void ProjectsService;

  console.log(`\nDemo enterprise ready. Sign in with demo.admin@example.com / ${PASSWORD}\n`);
  await app.close();
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});

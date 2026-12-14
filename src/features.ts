/** Feature modules are appended here as they are built; each one is switchable per enterprise via modules.catalog. */
import { HrModule } from './hr/hr.module';
import { ProjectsModule } from './projects/projects.module';
import { FilesModule } from './files/files.module';
import { InventoryModule } from './inventory/inventory.module';
import { ExecutionModule } from './execution/execution.module';
import { ProcurementModule } from './procurement/procurement.module';
import { TimeModule } from './timetracking/time.module';
import { BillingModule } from './billing/billing.module';
import { ReportsModule } from './reports/reports.module';
import { ContentModule } from './content/content.module';
import { DashboardModule } from './dashboard/dashboard.module';
import { TasksModule } from './tasks/tasks.module';
import { ChatModule } from './chat/chat.module';
import { ProductsModule } from './products/products.module';

export const FEATURE_MODULES: any[] = [HrModule, ProjectsModule, FilesModule, InventoryModule, ProcurementModule, ExecutionModule, TimeModule, BillingModule, ReportsModule, ContentModule, DashboardModule, TasksModule, ChatModule, ProductsModule];

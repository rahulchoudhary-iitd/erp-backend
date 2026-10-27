import { Module, OnModuleInit } from '@nestjs/common';
import { InjectConnection, MongooseModule } from '@nestjs/mongoose';
import { Connection } from 'mongoose';
import { Project, ProjectSchema } from '../projects/projects.schemas';
import { ExecCatalogService } from './catalog.service';
import { ExecutionController } from './execution.controller';
import { ExecBoqService } from './boq.service';
import { ExecCostService } from './cost.service';
import {
  ExecBoq, ExecBoqChange, ExecBoqChangeSchema, ExecBoqSchema, ExecCostEntry, ExecCostEntrySchema, ExecFulfilment, ExecFulfilmentSchema, ExecItem, ExecItemSchema, ExecLoan, ExecLoanSchema, ExecPo, ExecPoSchema,
  ExecPurchase, ExecPurchaseSchema, ExecRequest, ExecRequestSchema, ExecReturn, ExecReturnSchema, ExecSettings, ExecSettingsSchema, ExecSite, ExecSiteSchema, ExecSiteStock, ExecSiteStockSchema,
  ExecStockTxn, ExecStockTxnSchema, ExecVendor, ExecVendorSchema, ExecWorkOrder, ExecWorkOrderSchema,
} from './execution.schemas';
import { ExecAnalysisService } from './analysis.service';
import { ExecInsightsService } from './insights.service';
import { ExecLoansService } from './loans.service';
import { ExecPoService } from './po.service';
import { ExecWorkOrdersService } from './work-orders.service';
import { ExecPurchasingService, ExecReturnsService } from './purchasing.service';
import { ExecReportsService } from './reports.service';
import { ExecRequestsService } from './requests.service';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: ExecItem.name, schema: ExecItemSchema },
      { name: ExecVendor.name, schema: ExecVendorSchema },
      { name: ExecSite.name, schema: ExecSiteSchema },
      { name: ExecSiteStock.name, schema: ExecSiteStockSchema },
      { name: ExecRequest.name, schema: ExecRequestSchema },
      { name: ExecFulfilment.name, schema: ExecFulfilmentSchema },
      { name: ExecPurchase.name, schema: ExecPurchaseSchema },
      { name: ExecReturn.name, schema: ExecReturnSchema },
      { name: ExecStockTxn.name, schema: ExecStockTxnSchema },
      { name: ExecSettings.name, schema: ExecSettingsSchema },
      { name: ExecBoq.name, schema: ExecBoqSchema },
      { name: ExecBoqChange.name, schema: ExecBoqChangeSchema },
      { name: ExecCostEntry.name, schema: ExecCostEntrySchema },
      { name: ExecLoan.name, schema: ExecLoanSchema },
      { name: ExecPo.name, schema: ExecPoSchema },
      { name: ExecWorkOrder.name, schema: ExecWorkOrderSchema },
      { name: Project.name, schema: ProjectSchema },
    ]),
  ],
  controllers: [ExecutionController],
  providers: [ExecAnalysisService, ExecCatalogService, ExecCostService, ExecBoqService, ExecPoService, ExecLoansService, ExecRequestsService, ExecPurchasingService, ExecReturnsService, ExecWorkOrdersService, ExecReportsService, ExecInsightsService],
  exports: [MongooseModule, ExecCostService, ExecInsightsService],
})
export class ExecutionModule implements OnModuleInit {
  constructor(@InjectConnection() private readonly conn: Connection) {}

  /**
   * Once: requests now go through two approval levels with their own permissions. Existing roles keep working - whoever
   * decided requests (execution.allocate) becomes the procurement level; the starter roles get their new permissions.
   */
  async onModuleInit() {
    const db = this.conn.db!;
    if (await db.collection('_migrations').findOne({ key: 'exec-approvals-v1' }).catch(() => ({ skip: true }))) return;
    try {
      const roles = db.collection('roles');
      const add = (filter: any, perms: string[]) => roles.updateMany({ isSystem: { $ne: true }, ...filter }, { $addToSet: { permissions: { $each: perms } } });
      await add({ name: /^execution project manager$/i }, ['execution.approve_pm', 'execution.boq_prepare', 'execution.wo_create', 'execution.view_costs']);
      await add({ name: /^execution procurement manager$/i }, ['execution.approve_procurement', 'execution.view_costs']);
      await add({ name: /^execution head$/i }, ['execution.boq_approve', 'execution.wo_approve', 'execution.view_costs', 'execution.configure']);
      await add({ name: /^execution site supervisor$/i }, ['execution.wo_progress']);
      await add({ name: { $not: /^execution project manager$/i }, permissions: 'execution.allocate' }, ['execution.approve_procurement']);
      await db.collection('_migrations').insertOne({ key: 'exec-approvals-v1', at: new Date() });
    } catch { /* retried on the next start */ }
  }
}

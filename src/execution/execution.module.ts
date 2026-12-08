import { Module, OnModuleInit } from '@nestjs/common';
import { InjectConnection, MongooseModule } from '@nestjs/mongoose';
import { Connection } from 'mongoose';
import { Project, ProjectSchema } from '../projects/projects.schemas';
import { ExecCatalogService } from './catalog.service';
import { ExecScopeService } from './scope.service';
import { ExecutionController } from './execution.controller';
import { ExecBoqService } from './boq.service';
import { ExecCostService } from './cost.service';
import {
  ExecBoq, ExecBoqChange, ExecBoqChangeSchema, ExecBoqSchema, ExecBoqTemplate, ExecBoqTemplateSchema, ExecCostEntry, ExecCostEntrySchema, ExecFulfilment, ExecFulfilmentSchema, ExecItem, ExecItemSchema, ExecLoan, ExecLoanSchema, ExecPo, ExecPoSchema,
  ExecPurchase, ExecPurchaseSchema, ExecRequest, ExecRequestComment, ExecRequestCommentSchema, ExecStoreQuery, ExecStoreQuerySchema, ExecRequestSchema, ExecReturn, ExecReturnSchema, ExecSettings, ExecSettingsSchema, ExecSite, ExecSiteSchema, ExecSiteStock, ExecSiteStockSchema, ExecStore, ExecStoreSchema, ExecStoreStock, ExecStoreStockSchema,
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
      { name: ExecStore.name, schema: ExecStoreSchema },
      { name: ExecStoreStock.name, schema: ExecStoreStockSchema },
      { name: ExecRequest.name, schema: ExecRequestSchema },
      { name: ExecRequestComment.name, schema: ExecRequestCommentSchema },
      { name: ExecStoreQuery.name, schema: ExecStoreQuerySchema },
      { name: ExecFulfilment.name, schema: ExecFulfilmentSchema },
      { name: ExecPurchase.name, schema: ExecPurchaseSchema },
      { name: ExecReturn.name, schema: ExecReturnSchema },
      { name: ExecStockTxn.name, schema: ExecStockTxnSchema },
      { name: ExecSettings.name, schema: ExecSettingsSchema },
      { name: ExecBoq.name, schema: ExecBoqSchema },
      { name: ExecBoqChange.name, schema: ExecBoqChangeSchema },
      { name: ExecBoqTemplate.name, schema: ExecBoqTemplateSchema },
      { name: ExecCostEntry.name, schema: ExecCostEntrySchema },
      { name: ExecLoan.name, schema: ExecLoanSchema },
      { name: ExecPo.name, schema: ExecPoSchema },
      { name: ExecWorkOrder.name, schema: ExecWorkOrderSchema },
      { name: Project.name, schema: ProjectSchema },
    ]),
  ],
  controllers: [ExecutionController],
  providers: [ExecScopeService, ExecAnalysisService, ExecCatalogService, ExecCostService, ExecBoqService, ExecPoService, ExecLoansService, ExecRequestsService, ExecPurchasingService, ExecReturnsService, ExecWorkOrdersService, ExecReportsService, ExecInsightsService],
  exports: [MongooseModule, ExecCostService, ExecInsightsService, ExecScopeService],
})
export class ExecutionModule implements OnModuleInit {
  constructor(@InjectConnection() private readonly conn: Connection) {}

  async onModuleInit() {
    await this.once('exec-approvals-v1', () => this.approvalLevels());
    await this.once('exec-stores-roles-v1', () => this.storesAndRoles());
    await this.once('exec-site-supervisors-v1', () => this.manySupervisors());
  }

  private async once(key: string, run: () => Promise<void>) {
    const db = this.conn.db!;
    if (await db.collection('_migrations').findOne({ key }).catch(() => ({ skip: true }))) return;
    try {
      await run();
      await db.collection('_migrations').insertOne({ key, at: new Date() });
    } catch { /* retried on the next start */ }
  }

  /**
   * Requests go through two approval levels with their own permissions. Existing roles keep working - whoever decided
   * requests (execution.allocate) becomes the procurement level; the starter roles get their new permissions.
   */
  private async approvalLevels() {
    const roles = this.conn.db!.collection('roles');
    const add = (filter: any, perms: string[]) => roles.updateMany({ isSystem: { $ne: true }, ...filter }, { $addToSet: { permissions: { $each: perms } } });
    await add({ name: /^execution project manager$/i }, ['execution.approve_pm', 'execution.boq_prepare', 'execution.wo_create', 'execution.view_costs']);
    await add({ name: /^execution procurement manager$/i }, ['execution.approve_procurement', 'execution.view_costs']);
    await add({ name: /^execution head$/i }, ['execution.boq_approve', 'execution.wo_approve', 'execution.view_costs', 'execution.configure']);
    await add({ name: /^execution site supervisor$/i }, ['execution.wo_progress']);
    await add({ name: { $not: /^execution project manager$/i }, permissions: 'execution.allocate' }, ['execution.approve_procurement']);
  }

  /** A site can have several supervisors: the one supervisor each site had becomes the first of its list. */
  private async manySupervisors() {
    await this.conn.db!.collection('exec_sites').updateMany({ supervisorId: { $exists: true } }, [
      { $set: { supervisorIds: { $cond: [{ $ifNull: ['$supervisorId', false] }, ['$supervisorId'], []] } } },
      { $unset: 'supervisorId' },
    ]);
  }

  /**
   * Execution now has several stores and per-site procurement managers. Everything the single central store held moves
   * into a first store ("Central store"), documents that named no store get it, and roles that already did a job get the
   * matching "Can be a ..." permission so they show up as eligible when people are assigned.
   */
  private async storesAndRoles() {
    const db = this.conn.db!;
    const ids = new Map<string, any>();
    for (const c of ['exec_items', 'exec_sites', 'exec_stock_txns', 'exec_pos', 'exec_fulfilments']) for (const e of await db.collection(c).distinct('enterpriseId')) ids.set(String(e), e);
    for (const [, enterpriseId] of ids) {
      const stores = db.collection('exec_stores');
      let store = await stores.findOne({ enterpriseId });
      if (!store) {
        const made = await stores.insertOne({ enterpriseId, name: 'Central store', code: 'MAIN', isDefault: true, active: true, managerId: null, createdAt: new Date(), updatedAt: new Date() });
        store = { _id: made.insertedId, name: 'Central store' } as any;
      }
      const sid = store!._id;
      const stock = db.collection('exec_store_stock');
      for (const it of await db.collection('exec_items').find({ enterpriseId, storeQty: { $gt: 0 } }).toArray()) {
        if (await stock.findOne({ enterpriseId, itemId: it._id })) continue;
        await stock.insertOne({ enterpriseId, storeId: sid, itemId: it._id, qty: it.storeQty, value: it.storeValue ?? 0, createdAt: new Date(), updatedAt: new Date() });
      }
      await db.collection('exec_fulfilments').updateMany({ enterpriseId, kind: 'store', storeId: null }, { $set: { storeId: sid, storeName: store!.name } });
      await db.collection('exec_stock_txns').updateMany({ enterpriseId, scope: 'store', storeId: null }, { $set: { storeId: sid } });
      await db.collection('exec_pos').updateMany({ enterpriseId, deliverTo: 'store', storeId: null }, { $set: { storeId: sid, storeName: store!.name } });
      await db.collection('exec_purchases').updateMany({ enterpriseId, type: 'store', storeId: null }, { $set: { storeId: sid } });
      await db.collection('exec_returns').updateMany({ enterpriseId, status: { $in: ['approved_store'] }, storeId: null }, { $set: { storeId: sid, storeName: store!.name } });
    }
    const roles = db.collection('roles');
    const give = (has: string, grant: string[]) => roles.updateMany({ isSystem: { $ne: true }, permissions: has }, { $addToSet: { permissions: { $each: grant } } });
    await give('execution.request', ['execution.site_supervisor']);
    await give('execution.approve_pm', ['execution.project_manager']);
    await give('execution.approve_procurement', ['execution.procurement_manager']);
    await give('execution.store', ['execution.store_manager']);
    await give('execution.assign', ['execution.stores_manage']);
    // buying no longer shows every site and request by itself: existing buyers keep the overview they had
    await give('execution.procure', ['execution.view_all']);
  }
}

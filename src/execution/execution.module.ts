import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { Project, ProjectSchema } from '../projects/projects.schemas';
import { ExecCatalogService } from './catalog.service';
import { ExecutionController } from './execution.controller';
import {
  ExecFulfilment, ExecFulfilmentSchema, ExecItem, ExecItemSchema, ExecPurchase, ExecPurchaseSchema, ExecRequest, ExecRequestSchema, ExecReturn, ExecReturnSchema, ExecSite, ExecSiteSchema, ExecSiteStock, ExecSiteStockSchema,
  ExecStockTxn, ExecStockTxnSchema, ExecVendor, ExecVendorSchema,
} from './execution.schemas';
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
      { name: Project.name, schema: ProjectSchema },
    ]),
  ],
  controllers: [ExecutionController],
  providers: [ExecCatalogService, ExecRequestsService, ExecPurchasingService, ExecReturnsService, ExecReportsService],
  exports: [MongooseModule],
})
export class ExecutionModule {}

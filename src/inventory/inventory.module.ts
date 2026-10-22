import { Global, Module, OnModuleInit } from '@nestjs/common';
import { InjectModel, MongooseModule } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Deliverable, DeliverableSchema, Project, ProjectSchema } from '../projects/projects.schemas';
import { ProvisioningRegistry } from '../common/provisioning.registry';
import { CatalogService } from './catalog.service';
import { InventoryController } from './inventory.controller';
import {
  Bom, BomSchema, InventoryCategory, InventoryCategorySchema, InventoryGroup, InventoryGroupSchema, InventoryItem, InventoryItemSchema, LedgerEntry, LedgerEntrySchema, MaterialRequest, MaterialRequestSchema,
  Movement, MovementSchema, StockAdjustment, StockAdjustmentSchema, StockBalance, StockBalanceSchema, StockLocation, StockLocationSchema, StockReturn, StockReturnSchema,
} from './inventory.schemas';
import { LedgerService } from './ledger.service';
import { RequestsService } from './requests.service';
import { AdjustmentsService, ReturnsService } from './returns.service';
import { StockEngine } from './stock.engine';

@Global()
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Deliverable.name, schema: DeliverableSchema },
      { name: Project.name, schema: ProjectSchema },
      { name: InventoryGroup.name, schema: InventoryGroupSchema },
      { name: InventoryCategory.name, schema: InventoryCategorySchema },
      { name: InventoryItem.name, schema: InventoryItemSchema },
      { name: StockLocation.name, schema: StockLocationSchema },
      { name: StockBalance.name, schema: StockBalanceSchema },
      { name: LedgerEntry.name, schema: LedgerEntrySchema },
      { name: Movement.name, schema: MovementSchema },
      { name: MaterialRequest.name, schema: MaterialRequestSchema },
      { name: StockReturn.name, schema: StockReturnSchema },
      { name: StockAdjustment.name, schema: StockAdjustmentSchema },
      { name: Bom.name, schema: BomSchema },
    ]),
  ],
  controllers: [InventoryController],
  providers: [StockEngine, LedgerService, CatalogService, RequestsService, ReturnsService, AdjustmentsService],
  exports: [StockEngine, CatalogService, RequestsService, MongooseModule],
})
export class InventoryModule implements OnModuleInit {
  constructor(
    private readonly provisioning: ProvisioningRegistry,
    @InjectModel(StockLocation.name) private readonly locations: Model<StockLocation>,
  ) {}

  onModuleInit() {
    this.provisioning.register('inventory', async (eid: Types.ObjectId) => {
      if (await this.locations.exists({ enterpriseId: eid })) return;
      await this.locations.create({ enterpriseId: eid, name: 'Main store', code: 'MAIN', kind: 'store', isDefault: true });
    });
  }
}

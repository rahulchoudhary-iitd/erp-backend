import { Global, Module, OnModuleInit } from '@nestjs/common';
import { InjectModel, MongooseModule } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Deliverable, DeliverableSchema, Project, ProjectSchema } from '../projects/projects.schemas';
import { ProvisioningRegistry } from '../common/provisioning.registry';
import { CatalogService } from './catalog.service';
import { InventoryController } from './inventory.controller';
import {
  Bom, BomSchema, InventoryCategory, InventoryCategorySchema, InventoryGroup, InventoryGroupSchema, InventoryItem, InventoryItemSchema, LedgerEntry, LedgerEntrySchema, MaterialRequest, MaterialRequestSchema,
  Movement, MovementSchema, Plant, PlantSchema, StockAdjustment, StockAdjustmentSchema, StockBalance, StockBalanceSchema, StockLocation, StockLocationSchema, StockReturn, StockReturnSchema,
} from './inventory.schemas';
import { LedgerService } from './ledger.service';
import { PlantsService } from './plants.service';
import { RequestsService } from './requests.service';
import { AdjustmentsService, ReturnsService } from './returns.service';
import { StockEngine } from './stock.engine';
import { ToolsService } from './tools.service';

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
      { name: Plant.name, schema: PlantSchema },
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
  providers: [StockEngine, LedgerService, CatalogService, PlantsService, RequestsService, ReturnsService, AdjustmentsService, ToolsService],
  exports: [StockEngine, CatalogService, PlantsService, RequestsService, ToolsService, MongooseModule],
})
export class InventoryModule implements OnModuleInit {
  constructor(
    private readonly provisioning: ProvisioningRegistry,
    @InjectModel(StockLocation.name) private readonly locations: Model<StockLocation>,
    @InjectModel(Plant.name) private readonly plants: Model<Plant>,
  ) {}

  async onModuleInit() {
    this.provisioning.register('inventory', async (eid: Types.ObjectId) => {
      if (await this.plants.exists({ enterpriseId: eid })) return;
      const store = (await this.locations.findOne({ enterpriseId: eid }).sort({ isDefault: -1 })) ?? (await this.locations.create({ enterpriseId: eid, name: 'Main store', code: 'MAIN', kind: 'store', isDefault: true }));
      const plant = await this.plants.create({ enterpriseId: eid, name: 'Main plant', code: 'MAIN', primaryStoreId: store._id });
      await this.locations.updateMany({ enterpriseId: eid, plantId: null }, { $set: { plantId: plant._id } });
    });
    await this.plantsV1().catch(() => undefined); // retried on the next start
    await this.returnLinesV1().catch(() => undefined); // retried on the next start
  }

  /** A return can carry several items: each existing return becomes a return of one line. */
  private async returnLinesV1() {
    const db = this.locations.db;
    if (await db.collection('_migrations').findOne({ key: 'return-lines-v1' })) return;
    const col = db.collection('stock_returns');
    const ops: any[] = [];
    for await (const r of col.find({ lines: { $exists: false } })) {
      const line = { _id: new Types.ObjectId(), itemId: r.itemId, itemName: r.itemName, unit: r.unit, qty: r.qty, isTool: !!r.isTool, condition: r.condition, writtenOff: r.status === 'lost', unitCost: r.unitCost ?? null };
      ops.push({ updateOne: { filter: { _id: r._id }, update: { $set: { lines: [line] }, $unset: { itemId: '', itemName: '', unit: '', qty: '', isTool: '', condition: '', unitCost: '' } } } });
      if (ops.length >= 500) await col.bulkWrite(ops.splice(0));
    }
    if (ops.length) await col.bulkWrite(ops);
    await col.dropIndex('enterpriseId_1_deliverableId_1_itemId_1').catch(() => undefined);
    await db.collection('_migrations').insertOne({ key: 'return-lines-v1', at: new Date() });
  }

  /**
   * Multiple plants and stores arrived after furniture was in use: once, give every enterprise with furniture stock a
   * "Main plant" holding its existing store(s), and tie existing documents to them, so everything works as before. The
   * starter roles that did the work gain the new "can be ..." permissions so people can be put in the roles.
   */
  private async plantsV1() {
    const db = this.locations.db;
    if (await db.collection('_migrations').findOne({ key: 'plants-v1' })) return;
    const ents = await db.collection('enterprises').find({ $or: [{ enabledModules: 'inventory' }, { _id: { $in: await this.locations.distinct('enterpriseId') } }] }).project({ _id: 1 }).toArray();
    for (const { _id: eid } of ents) {
      let plant = await this.plants.findOne({ enterpriseId: eid });
      const store = (await this.locations.findOne({ enterpriseId: eid, isDefault: true })) ?? (await this.locations.findOne({ enterpriseId: eid })) ?? (await this.locations.create({ enterpriseId: eid, name: 'Main store', code: 'MAIN', kind: 'store', isDefault: true }));
      if (!plant) plant = await this.plants.create({ enterpriseId: eid, name: 'Main plant', code: 'MAIN', primaryStoreId: store._id });
      const pid = plant._id;
      const set = (col: string, filter: any = {}) => db.collection(col).updateMany({ enterpriseId: eid, plantId: null, ...filter }, { $set: { plantId: pid } });
      await this.locations.updateMany({ enterpriseId: eid, plantId: null }, { $set: { plantId: pid } });
      await set('deliverables', { kind: 'furniture' });
      for (const col of ['material_requests', 'stock_returns', 'stock_adjustments', 'purchase_requests', 'purchase_orders', 'stock_ledger', 'stock_movements']) await set(col);
      // request lines were always issued from the default store
      await db.collection('material_requests').updateMany({ enterpriseId: eid, 'lines.storeId': null }, { $set: { 'lines.$[l].storeId': store._id } }, { arrayFilters: [{ 'l.storeId': null }] });
      // roles that do the work can be put in the new roles
      const roles = db.collection('roles');
      const grant = (has: string[], add: string[]) => roles.updateMany({ enterpriseId: eid, isSystem: { $ne: true }, permissions: { $in: has } }, { $addToSet: { permissions: { $each: add } } });
      await grant(['inventory.request'], ['inventory.production_incharge']);
      await grant(['inventory.issue', 'inventory.receive_return'], ['inventory.store_manager']);
      await grant(['inventory.approve'], ['inventory.plant_head', 'inventory.plants_manage', 'inventory.assign_plant_roles', 'inventory.assign_store_managers']);
      await grant(['procurement.order', 'procurement.quote'], ['procurement.purchase_manager']);
      await roles.updateMany({ enterpriseId: eid, isSystem: { $ne: true }, permissions: { $all: ['deliverables.manage_furniture', 'projects.manage'] } }, { $addToSet: { permissions: { $each: ['inventory.plants_manage', 'inventory.assign_plant_roles', 'inventory.assign_store_managers'] } } });
    }
    await db.collection('_migrations').insertOne({ key: 'plants-v1', at: new Date() });
  }
}

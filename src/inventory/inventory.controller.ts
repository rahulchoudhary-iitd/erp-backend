import { BadRequestException, Body, Controller, Delete, Get, Param, Patch, Post, Put, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { tableFile } from '../reports/reports.service';
import { ApiTags } from '@nestjs/swagger';
import { AuthUser, CurrentUser, Eid, Perm, RequireModule } from '../common/decorators';
import { LedgerService } from './ledger.service';
import { PlantsService } from './plants.service';
import { CatalogService } from './catalog.service';
import {
  AdjustmentImportDto, AllocateToolDto, ReceiveDto, ApproveRequestDto, ApproveReturnDto, BomDto, StoreToPlantQuery, EligibleQuery, PlantDto, StoreDto, CategoryDto, UpdateCategoryDto, MoveItemsDto, CreateAdjustmentDto, CreateRequestDto, CreateReturnDto, FromBomDto, ImportItemsDto, ItemDto, LedgerQuery, NameCodeDto, ProvideDto, ReasonDto, RequestQuery, StockQuery, UpdateItemDto, ToolQuery,
} from './inventory.dto';
import { RequestsService } from './requests.service';
import { AdjustmentsService, ReturnsService } from './returns.service';
import { ToolsService } from './tools.service';

/** everyone who takes part in furniture inventory */
const ANY_FURNITURE = [
  'inventory.view', 'inventory.catalog', 'inventory.request', 'inventory.approve', 'inventory.approve_return', 'inventory.issue', 'inventory.receive_return', 'inventory.adjust', 'inventory.adjust_approve',
  'inventory.plants_manage', 'inventory.assign_plant_roles', 'inventory.assign_store_managers', 'inventory.plant_head', 'inventory.store_manager', 'inventory.production_incharge', 'procurement.view', 'procurement.purchase_manager',
];

@ApiTags('inventory')
@RequireModule('inventory')
@Controller('inventory')
export class InventoryController {
  constructor(
    private readonly catalog: CatalogService,
    private readonly requests: RequestsService,
    private readonly returns: ReturnsService,
    private readonly adjustments: AdjustmentsService,
    private readonly ledgerSvc: LedgerService,
    private readonly plants: PlantsService,
    private readonly tools: ToolsService,
  ) {}

  // ---------------------------------------------------------------- plants & stores
  @Get('plants') @Perm(...ANY_FURNITURE, 'deliverables.manage', 'deliverables.manage_furniture')
  plantList(@Eid() eid: string, @CurrentUser() u: AuthUser) {
    return this.plants.list(eid, u);
  }
  @Post('plants') @Perm('inventory.plants_manage')
  plantCreate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: PlantDto) {
    return this.plants.savePlant(eid, u, null, b);
  }
  @Patch('plants/:id') @Perm('inventory.plants_manage', 'inventory.assign_plant_roles')
  plantUpdate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: PlantDto) {
    return this.plants.savePlant(eid, u, id, b);
  }
  @Post('stores') @Perm('inventory.plants_manage')
  storeCreate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: StoreDto) {
    return this.plants.saveStore(eid, u, null, b);
  }
  @Patch('stores/:id') @Perm('inventory.plants_manage', 'inventory.assign_store_managers')
  storeUpdate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: StoreDto) {
    return this.plants.saveStore(eid, u, id, b);
  }
  /** people who can be put in a plant / store role (or be a production in-charge) at a plant */
  @Get('eligible') @Perm('inventory.plants_manage', 'inventory.assign_plant_roles', 'inventory.assign_store_managers', 'deliverables.manage', 'deliverables.manage_furniture')
  eligible(@Eid() eid: string, @Query() q: EligibleQuery) {
    return this.plants.eligible(eid, q.role, q.plantId);
  }
  /** stock of the given items in every open store (choosing a store for a request line) */
  @Get('availability') @Perm(...ANY_FURNITURE)
  availability(@Eid() eid: string, @Query('itemIds') ids?: string) {
    return this.plants.availability(eid, (ids ?? '').split(',').filter((x) => /^[0-9a-f]{24}$/i.test(x)).slice(0, 200));
  }

  // ---------------------------------------------------------------- stock & catalog
  @Get('stock') @Perm('inventory.view', 'inventory.catalog', 'inventory.request', 'inventory.plant_head', 'inventory.store_manager')
  stock(@Eid() eid: string, @Query() q: StockQuery) {
    return this.catalog.stock(eid, { ...q, lowOnly: q.lowOnly === 'true', includeInactive: q.includeInactive === 'true' });
  }

  @Get('items/:id') @Perm('inventory.view', 'inventory.catalog', 'inventory.plant_head', 'inventory.store_manager')
  item(@Eid() eid: string, @Param('id') id: string) {
    return this.catalog.itemDetail(eid, id);
  }

  @Get('value') @Perm('inventory.view')
  value(@Eid() eid: string) {
    return this.catalog.valueSummary(eid);
  }

  @Get('ledger') @Perm('inventory.view', 'inventory.request', 'inventory.plant_head', 'inventory.store_manager')
  ledger(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query() q: LedgerQuery) {
    return this.ledgerSvc.list(eid, q, u);
  }

  @Get('tree') @Perm('inventory.view', 'inventory.catalog', 'inventory.request', 'inventory.adjust')
  tree(@Eid() eid: string) {
    return this.catalog.tree(eid);
  }

  @Post('groups') @Perm('inventory.catalog')
  groupCreate(@Eid() eid: string, @Body() b: NameCodeDto) {
    return this.catalog.createGroup(eid, b);
  }
  @Put('groups/:id') @Perm('inventory.catalog')
  groupUpdate(@Eid() eid: string, @Param('id') id: string, @Body() b: NameCodeDto) {
    return this.catalog.updateGroup(eid, id, b);
  }
  @Delete('groups/:id') @Perm('inventory.catalog')
  groupDelete(@Eid() eid: string, @Param('id') id: string) {
    return this.catalog.deleteGroup(eid, id);
  }
  @Post('categories') @Perm('inventory.catalog')
  categoryCreate(@Eid() eid: string, @Body() b: CategoryDto) {
    return this.catalog.createCategory(eid, b);
  }
  @Put('categories/:id') @Perm('inventory.catalog')
  categoryUpdate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: UpdateCategoryDto) {
    return this.catalog.updateCategory(eid, u, id, b);
  }
  @Delete('categories/:id') @Perm('inventory.catalog')
  categoryDelete(@Eid() eid: string, @Param('id') id: string) {
    return this.catalog.deleteCategory(eid, id);
  }

  @Post('items') @Perm('inventory.catalog')
  itemCreate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: ItemDto) {
    return this.catalog.createItem(eid, u, b);
  }
  /** Re-files items under another category (and its group); quantities, costs and transactions are untouched. */
  @Post('items/move') @Perm('inventory.catalog')
  itemsMove(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: MoveItemsDto) {
    return this.catalog.moveItems(eid, u, b.itemIds, b.categoryId);
  }
  @Patch('items/:id') @Perm('inventory.catalog')
  itemUpdate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: UpdateItemDto) {
    return this.catalog.updateItem(eid, u, id, b);
  }
  @Post('import') @Perm('inventory.catalog')
  import(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: ImportItemsDto) {
    return this.catalog.importRows(eid, u, b.rows as any, !!b.preview, b.ignoredColumns ?? []);
  }

  @Get('boms') @Perm('inventory.view', 'inventory.catalog', 'deliverables.manage', 'inventory.request')
  boms(@Eid() eid: string) {
    return this.catalog.listBoms(eid);
  }
  @Post('boms') @Perm('inventory.catalog')
  bomCreate(@Eid() eid: string, @Body() b: BomDto) {
    return this.catalog.saveBom(eid, null, b);
  }
  @Put('boms/:id') @Perm('inventory.catalog')
  bomUpdate(@Eid() eid: string, @Param('id') id: string, @Body() b: BomDto) {
    return this.catalog.saveBom(eid, id, b);
  }

  /** what each store sent to each plant (issues less returns), filterable; ?format=xlsx|csv downloads it */
  @Get('reports/store-to-plant') @Perm('inventory.view', 'inventory.plant_head', 'inventory.store_manager', 'reports.cost')
  async storeToPlant(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query() q: StoreToPlantQuery, @Res() res: Response) {
    const data = await this.ledgerSvc.storeToPlant(eid, q, await this.plants.visiblePlantIds(eid, u));
    if (!q.format || q.format === 'json') return res.json(data);
    const f = await tableFile(this.ledgerSvc.storeToPlantTable(data), q.format);
    res.setHeader('Content-Type', f.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${f.filename}"`);
    return res.send(f.buffer);
  }

  // ---------------------------------------------------------------- material requests
  @Get('requests') @Perm('inventory.request', 'inventory.approve', 'inventory.issue', 'inventory.plant_head', 'inventory.store_manager')
  requestList(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query() q: RequestQuery) {
    return this.requests.list(eid, u, { ...q, mine: q.mine === 'true', actionable: q.actionable === 'true' });
  }
  @Post('requests') @Perm('inventory.request')
  requestCreate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: CreateRequestDto) {
    return this.requests.create(eid, u, b as any);
  }
  @Post('requests/from-bom') @Perm('inventory.request')
  requestFromBom(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: FromBomDto) {
    if (b.productionOrderId) return this.requests.createFromBomForOrder(eid, u, b.productionOrderId);
    if (!b.deliverableId) throw new BadRequestException('Choose the deliverable or production order');
    return this.requests.createFromBom(eid, u, b.deliverableId);
  }
  @Get('requests/:id') @Perm('inventory.request', 'inventory.approve', 'inventory.issue', 'inventory.plant_head', 'inventory.store_manager')
  requestOne(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.requests.detail(eid, u, id);
  }
  @Post('requests/:id/cancel') @Perm('inventory.request')
  requestCancel(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.requests.cancel(eid, u, id);
  }
  @Post('requests/:id/approve') @Perm('inventory.approve', 'inventory.plant_head')
  requestApprove(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: ApproveRequestDto) {
    return this.requests.approve(eid, u, id, b.lines);
  }
  @Post('requests/:id/reject') @Perm('inventory.approve', 'inventory.plant_head')
  requestReject(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: ReasonDto) {
    return this.requests.reject(eid, u, id, b.reason);
  }
  @Post('requests/:id/lines/:lineId/provide') @Perm('inventory.issue', 'inventory.store_manager')
  provide(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Param('lineId') lineId: string, @Body() b: ProvideDto) {
    return this.requests.provide(eid, u, id, lineId, b);
  }
  // the requester (own requests) or the store: the approved balance that was never issued is no longer needed
  @Post('requests/:id/lines/:lineId/close-balance') @Perm('inventory.request', 'inventory.issue', 'inventory.store_manager')
  closeLineBalance(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Param('lineId') lineId: string, @Body() b: ReasonDto) {
    return this.requests.closeBalance(eid, u, id, lineId, b.reason);
  }
  @Post('requests/:id/close-balance') @Perm('inventory.request', 'inventory.issue', 'inventory.store_manager')
  closeBalance(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: ReasonDto) {
    return this.requests.closeBalance(eid, u, id, null, b.reason);
  }

  // ---------------------------------------------------------------- movements
  @Get('movements/pending') @Perm(...ANY_FURNITURE)
  pending(@Eid() eid: string, @CurrentUser() u: AuthUser) {
    return this.requests.pendingReceipts(eid, u);
  }
  @Post('movements/:id/receive') @Perm(...ANY_FURNITURE)
  receive(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: ReceiveDto) {
    return this.requests.receive(eid, u, id, b?.comment);
  }

  // ---------------------------------------------------------------- returns
  @Get('returns') @Perm('inventory.request', 'inventory.approve_return', 'inventory.issue', 'inventory.receive_return', 'inventory.plant_head', 'inventory.store_manager')
  returnList(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query() q: RequestQuery) {
    return this.returns.list(eid, u, { ...q, mine: q.mine === 'true' });
  }
  @Get('held') @Perm('inventory.request', 'inventory.view')
  held(@Eid() eid: string, @Query('deliverableId') d: string, @Query('itemId') i: string, @Query('productionOrderId') po?: string) {
    return this.returns.heldForReturn(eid, po ? { productionOrderId: po } : { deliverableId: d }, i);
  }
  @Post('returns') @Perm('inventory.request')
  returnCreate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: CreateReturnDto) {
    return this.returns.create(eid, u, b);
  }
  @Post('returns/:id/approve') @Perm('inventory.approve_return', 'inventory.plant_head')
  returnApprove(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: ApproveReturnDto) {
    return this.returns.approve(eid, u, id, b?.storeId);
  }
  @Post('returns/:id/reject') @Perm('inventory.approve_return', 'inventory.plant_head')
  returnReject(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: ReasonDto) {
    return this.returns.reject(eid, u, id, b.reason);
  }
  @Post('returns/:id/cancel') @Perm('inventory.request')
  returnCancel(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.returns.cancel(eid, u, id);
  }
  @Post('returns/:id/dispatch') @Perm('inventory.request', 'inventory.issue')
  returnDispatch(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.returns.dispatch(eid, u, id);
  }
  @Post('returns/:id/receive') @Perm('inventory.receive_return', 'inventory.store_manager')
  returnReceive(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.returns.receive(eid, u, id);
  }

  // ---------------------------------------------------------------- adjustments & wastage
  @Get('adjustments') @Perm('inventory.adjust', 'inventory.adjust_approve', 'inventory.plant_head', 'inventory.store_manager')
  adjustmentList(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query() q: RequestQuery) {
    return this.adjustments.list(eid, u, q);
  }
  @Post('adjustments') @Perm('inventory.adjust', 'inventory.store_manager')
  adjustmentCreate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: CreateAdjustmentDto) {
    return this.adjustments.create(eid, u, b);
  }
  @Post('adjustments/import') @Perm('inventory.adjust', 'inventory.store_manager')
  adjustmentImport(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: AdjustmentImportDto) {
    return this.adjustments.createUpload(eid, u, b.rows as any, !!b.preview, b.ignoredColumns ?? []);
  }
  @Post('adjustments/:id/approve') @Perm('inventory.adjust_approve', 'inventory.plant_head')
  adjustmentApprove(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.adjustments.decide(eid, u, id, true);
  }
  @Post('adjustments/:id/reject') @Perm('inventory.adjust_approve', 'inventory.plant_head')
  adjustmentReject(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: ReasonDto) {
    return this.adjustments.decide(eid, u, id, false, b.reason);
  }
  @Post('adjustments/:id/cancel') @Perm('inventory.adjust', 'inventory.store_manager')
  adjustmentCancel(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.adjustments.cancel(eid, u, id);
  }

  // ---------------------------------------------------------------- returnable tools
  /** which tool is with whom, for which project and deliverable (in-charges: their own deliverables) */
  /** hand a tool straight to a person for a deliverable (store keeper / store manager) - they accept it, with a comment if they like */
  @Post('tools/allocate') @Perm('inventory.issue', 'inventory.store_manager')
  allocateTool(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: AllocateToolDto) {
    return this.requests.allocateTool(eid, u, b);
  }
  @Get('tools/allocations') @Perm(...ANY_FURNITURE)
  toolAllocations(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query() q: ToolQuery) {
    return this.requests.allocations(eid, u, q);
  }
  @Get('tools') @Perm(...ANY_FURNITURE)
  toolHoldings(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query() q: ToolQuery) {
    return this.tools.holdings(eid, u, q);
  }
}

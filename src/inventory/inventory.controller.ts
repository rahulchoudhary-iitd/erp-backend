import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { AuthUser, CurrentUser, Eid, Perm, RequireModule } from '../common/decorators';
import { LedgerService } from './ledger.service';
import { CatalogService } from './catalog.service';
import {
  ApproveRequestDto, BomDto, CategoryDto, CreateAdjustmentDto, CreateRequestDto, CreateReturnDto, FromBomDto, ImportItemsDto, ItemDto, LedgerQuery, NameCodeDto, ProvideDto, ReasonDto, RequestQuery, StockQuery, UpdateItemDto,
} from './inventory.dto';
import { RequestsService } from './requests.service';
import { AdjustmentsService, ReturnsService } from './returns.service';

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
  ) {}

  // ---------------------------------------------------------------- stock & catalog
  @Get('stock') @Perm('inventory.view', 'inventory.catalog', 'inventory.request')
  stock(@Eid() eid: string, @Query() q: StockQuery) {
    return this.catalog.stock(eid, { ...q, lowOnly: q.lowOnly === 'true', includeInactive: q.includeInactive === 'true' });
  }

  @Get('items/:id') @Perm('inventory.view', 'inventory.catalog')
  item(@Eid() eid: string, @Param('id') id: string) {
    return this.catalog.itemDetail(eid, id);
  }

  @Get('value') @Perm('inventory.view')
  value(@Eid() eid: string) {
    return this.catalog.valueSummary(eid);
  }

  @Get('ledger') @Perm('inventory.view', 'inventory.request')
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
  categoryUpdate(@Eid() eid: string, @Param('id') id: string, @Body() b: NameCodeDto) {
    return this.catalog.updateCategory(eid, id, b);
  }
  @Delete('categories/:id') @Perm('inventory.catalog')
  categoryDelete(@Eid() eid: string, @Param('id') id: string) {
    return this.catalog.deleteCategory(eid, id);
  }

  @Post('items') @Perm('inventory.catalog')
  itemCreate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: ItemDto) {
    return this.catalog.createItem(eid, u, b);
  }
  @Patch('items/:id') @Perm('inventory.catalog')
  itemUpdate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: UpdateItemDto) {
    return this.catalog.updateItem(eid, u, id, b);
  }
  @Post('import') @Perm('inventory.catalog')
  import(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: ImportItemsDto) {
    return this.catalog.importRows(eid, u, b.rows as any, !!b.preview);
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

  // ---------------------------------------------------------------- material requests
  @Get('requests') @Perm('inventory.request', 'inventory.approve', 'inventory.issue')
  requestList(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query() q: RequestQuery) {
    return this.requests.list(eid, u, { ...q, mine: q.mine === 'true', actionable: q.actionable === 'true' });
  }
  @Post('requests') @Perm('inventory.request')
  requestCreate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: CreateRequestDto) {
    return this.requests.create(eid, u, b as any);
  }
  @Post('requests/from-bom') @Perm('inventory.request')
  requestFromBom(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: FromBomDto) {
    return this.requests.createFromBom(eid, u, b.deliverableId);
  }
  @Get('requests/:id') @Perm('inventory.request', 'inventory.approve', 'inventory.issue')
  requestOne(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.requests.detail(eid, u, id);
  }
  @Post('requests/:id/cancel') @Perm('inventory.request')
  requestCancel(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.requests.cancel(eid, u, id);
  }
  @Post('requests/:id/approve') @Perm('inventory.approve')
  requestApprove(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: ApproveRequestDto) {
    return this.requests.approve(eid, u, id, b.lines);
  }
  @Post('requests/:id/reject') @Perm('inventory.approve')
  requestReject(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: ReasonDto) {
    return this.requests.reject(eid, u, id, b.reason);
  }
  @Post('requests/:id/lines/:lineId/provide') @Perm('inventory.issue')
  provide(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Param('lineId') lineId: string, @Body() b: ProvideDto) {
    return this.requests.provide(eid, u, id, lineId, b);
  }
  // the requester (own requests) or the store: the approved balance that was never issued is no longer needed
  @Post('requests/:id/lines/:lineId/close-balance') @Perm('inventory.request', 'inventory.issue')
  closeLineBalance(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Param('lineId') lineId: string, @Body() b: ReasonDto) {
    return this.requests.closeBalance(eid, u, id, lineId, b.reason);
  }
  @Post('requests/:id/close-balance') @Perm('inventory.request', 'inventory.issue')
  closeBalance(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: ReasonDto) {
    return this.requests.closeBalance(eid, u, id, null, b.reason);
  }

  // ---------------------------------------------------------------- movements
  @Get('movements/pending') @Perm('inventory.request')
  pending(@Eid() eid: string, @CurrentUser() u: AuthUser) {
    return this.requests.pendingReceipts(eid, u);
  }
  @Post('movements/:id/receive') @Perm('inventory.request')
  receive(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.requests.receive(eid, u, id);
  }

  // ---------------------------------------------------------------- returns
  @Get('returns') @Perm('inventory.request', 'inventory.approve_return', 'inventory.issue', 'inventory.receive_return')
  returnList(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query() q: RequestQuery) {
    return this.returns.list(eid, u, { ...q, mine: q.mine === 'true' });
  }
  @Get('held') @Perm('inventory.request', 'inventory.view')
  held(@Eid() eid: string, @Query('deliverableId') d: string, @Query('itemId') i: string) {
    return this.returns.heldByDeliverable(eid, d, i).then((qty) => ({ qty }));
  }
  @Post('returns') @Perm('inventory.request')
  returnCreate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: CreateReturnDto) {
    return this.returns.create(eid, u, b);
  }
  @Post('returns/:id/approve') @Perm('inventory.approve_return')
  returnApprove(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.returns.approve(eid, u, id);
  }
  @Post('returns/:id/reject') @Perm('inventory.approve_return')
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
  @Post('returns/:id/receive') @Perm('inventory.receive_return')
  returnReceive(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.returns.receive(eid, u, id);
  }

  // ---------------------------------------------------------------- adjustments & wastage
  @Get('adjustments') @Perm('inventory.adjust', 'inventory.adjust_approve')
  adjustmentList(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query() q: RequestQuery) {
    return this.adjustments.list(eid, u, q);
  }
  @Post('adjustments') @Perm('inventory.adjust')
  adjustmentCreate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: CreateAdjustmentDto) {
    return this.adjustments.create(eid, u, b);
  }
  @Post('adjustments/:id/approve') @Perm('inventory.adjust_approve')
  adjustmentApprove(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.adjustments.decide(eid, u, id, true);
  }
  @Post('adjustments/:id/reject') @Perm('inventory.adjust_approve')
  adjustmentReject(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: ReasonDto) {
    return this.adjustments.decide(eid, u, id, false, b.reason);
  }
  @Post('adjustments/:id/cancel') @Perm('inventory.adjust')
  adjustmentCancel(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.adjustments.cancel(eid, u, id);
  }
}

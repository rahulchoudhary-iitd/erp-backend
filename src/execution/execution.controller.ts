import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { AuthUser, CurrentUser, Eid, Perm, RequireModule } from '../common/decorators';
import { tableFile } from '../reports/reports.service';
import { ExecCatalogService } from './catalog.service';
import {
  AdjustStoreDto, AllocateDto, ApproveReturnDto, AssignSiteDto, CreateExecRequestDto, CreateReturnDto, DecideDto, ExecItemDto, ExecVendorDto, ImportExecItemsDto, InvoiceDto, PurchaseQuery, QuoteDto,
  RangeQuery, ReasonDto, ReceiveDto, ReceiveReturnDto, ReqQuery, SetVendorDto, StorePurchaseDto, TxnQuery, UpdateExecItemDto,
} from './execution.dto';
import { ExecPurchasingService, ExecReturnsService } from './purchasing.service';
import { ExecReportsService } from './reports.service';
import { ExecRequestsService } from './requests.service';

const VIEW = ['execution.view_all', 'execution.request', 'execution.allocate', 'execution.store', 'execution.procure', 'execution.catalog', 'execution.assign'];

@ApiTags('execution')
@RequireModule('execution')
@Controller('execution')
export class ExecutionController {
  constructor(
    private readonly catalog: ExecCatalogService,
    private readonly requests: ExecRequestsService,
    private readonly purchasing: ExecPurchasingService,
    private readonly returns: ExecReturnsService,
    private readonly reports: ExecReportsService,
  ) {}

  // ---- items, store, vendors
  @Get('items') @Perm(...VIEW)
  items(@Eid() eid: string, @Query('q') q?: string, @Query('lowOnly') low?: string, @Query('includeInactive') inactive?: string) {
    return this.catalog.listItems(eid, { q, lowOnly: low === 'true', includeInactive: inactive === 'true' });
  }
  @Post('items') @Perm('execution.catalog')
  itemCreate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: ExecItemDto) {
    return this.catalog.createItem(eid, u, b);
  }
  @Patch('items/:id') @Perm('execution.catalog')
  itemUpdate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: UpdateExecItemDto) {
    return this.catalog.updateItem(eid, u, id, b);
  }
  @Post('items/import') @Perm('execution.catalog')
  itemImport(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: ImportExecItemsDto) {
    return this.catalog.importItems(eid, u, b.rows);
  }
  @Post('items/:id/adjust') @Perm('execution.store')
  itemAdjust(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: AdjustStoreDto) {
    return this.catalog.adjustStore(eid, u, id, b.delta, b.reason);
  }
  @Get('items/:id/holders') @Perm(...VIEW)
  holders(@Eid() eid: string, @Param('id') id: string, @Query('except') except?: string) {
    return this.catalog.whoHolds(eid, id, except);
  }
  @Get('vendors') @Perm(...VIEW)
  vendors(@Eid() eid: string) {
    return this.catalog.listVendors(eid);
  }
  @Post('vendors') @Perm('execution.catalog', 'execution.procure')
  vendorCreate(@Eid() eid: string, @Body() b: ExecVendorDto) {
    return this.catalog.createVendor(eid, b);
  }
  @Put('vendors/:id') @Perm('execution.catalog', 'execution.procure')
  vendorUpdate(@Eid() eid: string, @Param('id') id: string, @Body() b: ExecVendorDto) {
    return this.catalog.updateVendor(eid, id, b);
  }

  // ---- sites
  @Get('sites') @Perm(...VIEW)
  sites(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query('mine') mine?: string) {
    return this.catalog.listSites(eid, u, mine === 'true');
  }
  @Put('sites/:projectId/assignment') @Perm('execution.assign')
  assign(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('projectId') projectId: string, @Body() b: AssignSiteDto) {
    return this.catalog.assignSite(eid, u, projectId, b.supervisorId ?? null, b.managerId ?? null);
  }
  @Get('sites/:projectId/stock') @Perm(...VIEW)
  siteStock(@Eid() eid: string, @Param('projectId') projectId: string) {
    return this.catalog.stockAtSite(eid, projectId);
  }

  // ---- requests
  @Get('requests') @Perm(...VIEW)
  requestList(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query() q: ReqQuery) {
    return this.requests.list(eid, u, q);
  }
  @Post('requests') @Perm('execution.request')
  requestCreate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: CreateExecRequestDto) {
    return this.requests.create(eid, u, b as any);
  }
  @Get('requests/:id') @Perm(...VIEW)
  requestOne(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.requests.detail(eid, u, id);
  }
  @Post('requests/:id/lines/:lineId/cancel') @Perm('execution.request')
  lineCancel(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Param('lineId') lineId: string) {
    return this.requests.cancelLine(eid, u, id, lineId);
  }
  @Post('requests/:id/lines/:lineId/reject') @Perm('execution.allocate')
  lineReject(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Param('lineId') lineId: string, @Body() b: ReasonDto) {
    return this.requests.rejectLine(eid, u, id, lineId, b.reason);
  }
  @Post('requests/:id/lines/:lineId/allocate') @Perm('execution.allocate')
  lineAllocate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Param('lineId') lineId: string, @Body() b: AllocateDto) {
    return this.requests.allocate(eid, u, id, lineId, b);
  }
  @Post('requests/:id/lines/:lineId/receive') @Perm('execution.request')
  lineReceive(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Param('lineId') lineId: string, @Body() b: ReceiveDto) {
    return this.requests.receive(eid, u, id, lineId, b);
  }

  // ---- stock transactions (central store and sites)
  @Get('transactions') @Perm(...VIEW)
  transactions(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query() q: TxnQuery) {
    return this.catalog.transactions(eid, u, q);
  }

  // ---- dispatch queues
  @Get('dispatches') @Perm('execution.request', 'execution.store')
  dispatches(@Eid() eid: string, @CurrentUser() u: AuthUser) {
    return this.requests.dispatchQueue(eid, u);
  }
  @Get('incoming') @Perm('execution.request')
  incoming(@Eid() eid: string, @CurrentUser() u: AuthUser) {
    return this.requests.incoming(eid, u);
  }
  @Post('dispatches/:id/dispatch') @Perm('execution.request', 'execution.store')
  dispatch(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.requests.dispatch(eid, u, id);
  }

  // ---- purchases
  @Get('purchases') @Perm('execution.procure', 'execution.allocate', 'execution.store', 'execution.view_all')
  purchaseList(@Eid() eid: string, @Query() q: PurchaseQuery) {
    return this.purchasing.list(eid, q);
  }
  @Post('purchases') @Perm('execution.procure')
  purchaseCreate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: StorePurchaseDto) {
    return this.purchasing.createForStore(eid, u, b);
  }
  @Post('purchases/:id/quotes') @Perm('execution.procure')
  purchaseQuote(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: QuoteDto) {
    return this.purchasing.addQuote(eid, u, id, b);
  }
  @Get('purchases/:id') @Perm('execution.procure', 'execution.allocate', 'execution.store', 'execution.view_all')
  purchaseOne(@Eid() eid: string, @Param('id') id: string) {
    return this.purchasing.detail(eid, id);
  }
  @Put('purchases/:id/vendor') @Perm('execution.procure', 'execution.allocate')
  purchaseVendor(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: SetVendorDto) {
    return this.purchasing.setVendor(eid, u, id, b.vendorId);
  }
  @Post('purchases/:id/decision') @Perm('execution.allocate')
  purchaseDecide(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: DecideDto) {
    return this.purchasing.decide(eid, u, id, b.approve);
  }
  @Post('purchases/:id/receive') @Perm('execution.store')
  purchaseReceive(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.purchasing.markReceived(eid, u, id);
  }
  @Post('purchases/:id/invoices') @Perm('execution.procure', 'execution.store')
  purchaseInvoice(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: InvoiceDto) {
    return this.purchasing.attachInvoice(eid, u, id, b);
  }

  // ---- returns
  @Get('returns') @Perm(...VIEW)
  returnList(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query('status') status?: string, @Query('projectId') projectId?: string) {
    return this.returns.list(eid, u, { status, projectId });
  }
  @Get('returns/:id') @Perm(...VIEW)
  returnOne(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.returns.detail(eid, u, id);
  }
  @Post('returns') @Perm('execution.request')
  returnCreate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: CreateReturnDto) {
    return this.returns.create(eid, u, b);
  }
  @Post('returns/:id/cancel') @Perm('execution.request')
  returnCancel(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.returns.cancel(eid, u, id);
  }
  @Post('returns/:id/approve') @Perm('execution.allocate')
  returnApprove(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: ApproveReturnDto) {
    return this.returns.approve(eid, u, id, b.toVendor);
  }
  @Post('returns/:id/reject') @Perm('execution.allocate')
  returnReject(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.returns.reject(eid, u, id);
  }
  @Post('returns/:id/receive') @Perm('execution.store', 'execution.procure')
  returnReceive(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: ReceiveReturnDto) {
    return this.returns.receive(eid, u, id, b.qty);
  }

  // ---- reports
  @Get('reports/purchases') @Perm('execution.reports')
  async purchaseReport(@Eid() eid: string, @Query() q: RangeQuery, @Res() res: Response) {
    return this.send(res, await this.reports.purchaseReport(eid, q.from, q.to), q.format);
  }
  @Get('reports/pending') @Perm('execution.reports')
  async pendingReport(@Eid() eid: string, @Query() q: RangeQuery, @Res() res: Response) {
    return this.send(res, await this.reports.pendingReport(eid), q.format);
  }

  private async send(res: Response, t: any, format: 'json' | 'csv' | 'xlsx' = 'json') {
    if (format === 'json') return res.json(t);
    const f = await tableFile(t, format);
    res.setHeader('Content-Type', f.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${f.filename}"`);
    return res.send(f.buffer);
  }
}

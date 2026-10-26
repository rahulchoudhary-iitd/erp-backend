import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { AuthUser, CurrentUser, Eid, Perm, RequireModule } from '../common/decorators';
import { AllocateDto, AttachDto, CancelPoDto, ClosePoLineDto, CreatePoDto, EditQuoteDto, FromRequestDto, ProcQuery, QuoteDto, ReceivePoDto, StandalonePrDto, VendorDto } from './procurement.dto';
import { ProcurementService } from './procurement.service';

@ApiTags('procurement')
@RequireModule('procurement')
@Controller('procurement')
export class ProcurementController {
  constructor(private readonly svc: ProcurementService) {}

  // ---- vendors
  @Get('vendors') @Perm('procurement.view', 'procurement.vendors', 'procurement.quote')
  vendors(@Eid() eid: string, @Query() q: ProcQuery) {
    return this.svc.listVendors(eid, q.q, q.includeInactive === 'true');
  }
  @Post('vendors') @Perm('procurement.vendors')
  vendorCreate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: VendorDto) {
    return this.svc.saveVendor(eid, null, b as any, u);
  }
  @Put('vendors/:id') @Perm('procurement.vendors')
  vendorUpdate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: VendorDto) {
    return this.svc.saveVendor(eid, id, b as any, u);
  }

  // ---- purchase requests
  @Get('requests') @Perm('procurement.view')
  prList(@Eid() eid: string, @Query() q: ProcQuery) {
    return this.svc.listPrs(eid, q);
  }
  @Post('requests') @Perm('procurement.request')
  prCreate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: StandalonePrDto) {
    return this.svc.createStandalone(eid, u, b);
  }
  @Post('requests/from-material-request') @Perm('procurement.request')
  prFromRequest(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: FromRequestDto) {
    return this.svc.createFromRequestLine(eid, u, b);
  }
  @Get('requests/:id') @Perm('procurement.view')
  prGet(@Eid() eid: string, @Param('id') id: string) {
    return this.svc.getPr(eid, id);
  }
  @Delete('requests/:id/lines/:lineId') @Perm('procurement.request', 'procurement.allocate')
  prCancelLine(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Param('lineId') lineId: string) {
    return this.svc.cancelLine(eid, u, id, lineId);
  }

  // ---- quotes & allocation
  @Post('requests/:id/lines/:lineId/quotes') @Perm('procurement.quote')
  quoteAdd(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Param('lineId') lineId: string, @Body() b: QuoteDto) {
    return this.svc.addQuote(eid, u, id, lineId, b);
  }
  @Patch('requests/:id/lines/:lineId/quotes/:quoteId') @Perm('procurement.quote')
  quoteEdit(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Param('lineId') lineId: string, @Param('quoteId') quoteId: string, @Body() b: EditQuoteDto) {
    return this.svc.editQuote(eid, u, id, lineId, quoteId, b);
  }
  @Delete('requests/:id/lines/:lineId/quotes/:quoteId') @Perm('procurement.quote')
  quoteCancel(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Param('lineId') lineId: string, @Param('quoteId') quoteId: string) {
    return this.svc.cancelQuote(eid, u, id, lineId, quoteId);
  }
  @Post('requests/:id/lines/:lineId/quotes/:quoteId/allocate') @Perm('procurement.allocate')
  allocate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Param('lineId') lineId: string, @Param('quoteId') quoteId: string, @Body() b: AllocateDto) {
    return this.svc.allocate(eid, u, id, lineId, quoteId, b.qty);
  }
  @Delete('requests/:id/lines/:lineId/quotes/:quoteId/allocation') @Perm('procurement.allocate')
  unallocate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Param('lineId') lineId: string, @Param('quoteId') quoteId: string) {
    return this.svc.unallocate(eid, u, id, lineId, quoteId);
  }
  @Get('allocations') @Perm('procurement.order', 'procurement.allocate')
  allocations(@Eid() eid: string, @Query('vendorId') vendorId?: string) {
    return this.svc.openAllocations(eid, vendorId);
  }

  // ---- purchase orders
  @Get('orders') @Perm('procurement.view')
  poList(@Eid() eid: string, @Query() q: ProcQuery) {
    return this.svc.listPos(eid, { ...q, open: q.open === 'true' });
  }
  @Post('orders') @Perm('procurement.order')
  poCreate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: CreatePoDto) {
    return this.svc.createPo(eid, u, b);
  }
  @Get('orders/:id') @Perm('procurement.view')
  poGet(@Eid() eid: string, @Param('id') id: string) {
    return this.svc.getPo(eid, id);
  }
  @Post('orders/:id/approve') @Perm('procurement.approve')
  poApprove(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.approvePo(eid, u, id);
  }
  @Post('orders/:id/cancel') @Perm('procurement.approve', 'procurement.order')
  poCancel(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: CancelPoDto) {
    return this.svc.cancelPo(eid, u, id, b.reason);
  }
  @Post('orders/:id/lines/:lineId/close') @Perm('procurement.approve', 'procurement.order')
  poCloseLine(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Param('lineId') lineId: string, @Body() b: ClosePoLineDto) {
    return this.svc.closePoLine(eid, u, id, lineId, b);
  }
  @Post('orders/:id/receive') @Perm('procurement.receive')
  poReceive(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: ReceivePoDto) {
    return this.svc.receivePo(eid, u, id, b);
  }
  @Post('orders/:id/attachments') @Perm('procurement.attach', 'procurement.order', 'procurement.receive')
  poAttach(@Eid() eid: string, @Param('id') id: string, @Body() b: AttachDto) {
    return this.svc.attach(eid, id, b);
  }
}

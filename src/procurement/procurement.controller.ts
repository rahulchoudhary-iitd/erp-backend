import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { AuthUser, CurrentUser, Eid, Perm, RequireModule } from '../common/decorators';
import { AllocateDto, AttachDto, CancelPoDto, ClosePoLineDto, CreatePoDto, EditQuoteDto, FromRequestDto, ProcQuery, QuoteDto, ReceivePoDto, ReturnPoDto, RejectReturnDto, SetReturnReasonDto, SetChargesDto, SetTermsDto, SetReturnChargesDto, StandalonePrDto, VendorDto } from './procurement.dto';
import { ProcurementService } from './procurement.service';

@ApiTags('procurement')
@RequireModule('procurement')
@Controller('procurement')
export class ProcurementController {
  constructor(private readonly svc: ProcurementService) {}

  // ---- vendors
  @Get('vendors') @Perm('procurement.view', 'procurement.vendors', 'procurement.quote', 'procurement.purchase_manager')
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
  @Get('requests') @Perm('procurement.view', 'procurement.purchase_manager', 'inventory.store_manager')
  prList(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query() q: ProcQuery) {
    return this.svc.listPrs(eid, u, q);
  }
  @Post('requests') @Perm('procurement.request', 'procurement.purchase_manager')
  prCreate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: StandalonePrDto) {
    return this.svc.createStandalone(eid, u, b);
  }
  @Post('requests/from-material-request') @Perm('procurement.request', 'procurement.purchase_manager', 'inventory.store_manager')
  prFromRequest(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: FromRequestDto) {
    return this.svc.createFromRequestLine(eid, u, b);
  }
  @Get('requests/:id') @Perm('procurement.view', 'procurement.purchase_manager', 'inventory.store_manager')
  prGet(@Eid() eid: string, @Param('id') id: string) {
    return this.svc.getPr(eid, id);
  }
  @Delete('requests/:id/lines/:lineId') @Perm('procurement.request', 'procurement.allocate', 'procurement.purchase_manager')
  prCancelLine(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Param('lineId') lineId: string) {
    return this.svc.cancelLine(eid, u, id, lineId);
  }

  // ---- quotes & allocation
  @Post('requests/:id/lines/:lineId/quotes') @Perm('procurement.quote', 'procurement.purchase_manager')
  quoteAdd(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Param('lineId') lineId: string, @Body() b: QuoteDto) {
    return this.svc.addQuote(eid, u, id, lineId, b);
  }
  @Patch('requests/:id/lines/:lineId/quotes/:quoteId') @Perm('procurement.quote', 'procurement.purchase_manager')
  quoteEdit(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Param('lineId') lineId: string, @Param('quoteId') quoteId: string, @Body() b: EditQuoteDto) {
    return this.svc.editQuote(eid, u, id, lineId, quoteId, b);
  }
  @Delete('requests/:id/lines/:lineId/quotes/:quoteId') @Perm('procurement.quote', 'procurement.purchase_manager')
  quoteCancel(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Param('lineId') lineId: string, @Param('quoteId') quoteId: string) {
    return this.svc.cancelQuote(eid, u, id, lineId, quoteId);
  }
  @Post('requests/:id/lines/:lineId/quotes/:quoteId/allocate') @Perm('procurement.allocate', 'procurement.purchase_manager')
  allocate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Param('lineId') lineId: string, @Param('quoteId') quoteId: string, @Body() b: AllocateDto) {
    return this.svc.allocate(eid, u, id, lineId, quoteId, b.qty);
  }
  @Delete('requests/:id/lines/:lineId/quotes/:quoteId/allocation') @Perm('procurement.allocate', 'procurement.purchase_manager')
  unallocate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Param('lineId') lineId: string, @Param('quoteId') quoteId: string) {
    return this.svc.unallocate(eid, u, id, lineId, quoteId);
  }
  @Get('allocations') @Perm('procurement.order', 'procurement.allocate', 'procurement.purchase_manager')
  allocations(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query('vendorId') vendorId?: string) {
    return this.svc.openAllocations(eid, vendorId, u);
  }

  // ---- purchase orders
  @Get('orders') @Perm('procurement.view', 'procurement.purchase_manager', 'inventory.store_manager')
  poList(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query() q: ProcQuery) {
    return this.svc.listPos(eid, u, { ...q, open: q.open === 'true' });
  }
  @Post('orders') @Perm('procurement.order', 'procurement.purchase_manager')
  poCreate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: CreatePoDto) {
    return this.svc.createPo(eid, u, b);
  }
  @Get('orders/:id') @Perm('procurement.view', 'procurement.purchase_manager', 'inventory.store_manager')
  poGet(@Eid() eid: string, @Param('id') id: string) {
    return this.svc.getPo(eid, id);
  }
  @Post('orders/:id/approve') @Perm('procurement.approve')
  poApprove(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.approvePo(eid, u, id);
  }
  @Put('orders/:id/terms') @Perm('procurement.approve', 'procurement.order', 'procurement.purchase_manager')
  poTerms(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: SetTermsDto) {
    return this.svc.setTerms(eid, u, id, b.terms);
  }
  @Put('orders/:id/charges') @Perm('procurement.approve', 'procurement.order', 'procurement.purchase_manager')
  poCharges(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: SetChargesDto) {
    return this.svc.setCharges(eid, u, id, b.charges, b.reason, b.roundOff);
  }
  @Post('orders/:id/cancel') @Perm('procurement.approve', 'procurement.order', 'procurement.purchase_manager')
  poCancel(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: CancelPoDto) {
    return this.svc.cancelPo(eid, u, id, b.reason);
  }
  @Post('orders/:id/lines/:lineId/close') @Perm('procurement.approve', 'procurement.order', 'procurement.purchase_manager')
  poCloseLine(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Param('lineId') lineId: string, @Body() b: ClosePoLineDto) {
    return this.svc.closePoLine(eid, u, id, lineId, b);
  }
  @Post('orders/:id/receive') @Perm('procurement.receive', 'inventory.store_manager')
  poReceive(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: ReceivePoDto) {
    return this.svc.receivePo(eid, u, id, b);
  }
  @Post('orders/:id/return') @Perm('procurement.receive', 'inventory.store_manager', 'procurement.approve', 'procurement.order', 'procurement.purchase_manager')
  poReturn(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: ReturnPoDto) {
    return this.svc.returnPo(eid, u, id, b);
  }
  @Post('orders/:id/returns/:returnId/approve') @Perm('procurement.approve_return', 'procurement.approve')
  poReturnApprove(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Param('returnId') returnId: string) {
    return this.svc.decideReturn(eid, u, id, returnId, 'approve');
  }
  @Post('orders/:id/returns/:returnId/reject') @Perm('procurement.approve_return', 'procurement.approve')
  poReturnReject(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Param('returnId') returnId: string, @Body() b: RejectReturnDto) {
    return this.svc.decideReturn(eid, u, id, returnId, 'reject', b.reason);
  }
  @Post('orders/:id/returns/:returnId/cancel') @Perm('procurement.receive', 'inventory.store_manager', 'procurement.approve', 'procurement.order', 'procurement.purchase_manager')
  poReturnCancel(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Param('returnId') returnId: string) {
    return this.svc.decideReturn(eid, u, id, returnId, 'cancel');
  }
  @Post('orders/:id/returns/:returnId/reverse') @Perm('procurement.approve_return', 'procurement.approve')
  poReturnReverse(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Param('returnId') returnId: string, @Body() b: SetReturnReasonDto) {
    return this.svc.reverseReturn(eid, u, id, returnId, b.reason);
  }
  @Put('orders/:id/returns/:returnId/charges') @Perm('procurement.approve', 'procurement.order', 'procurement.purchase_manager')
  poReturnCharges(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Param('returnId') returnId: string, @Body() b: SetReturnChargesDto) {
    return this.svc.setReturnCharges(eid, u, id, returnId, b.charges, b.reason, b.roundOff);
  }
  @Post('orders/:id/attachments') @Perm('procurement.attach', 'procurement.order', 'procurement.receive', 'procurement.purchase_manager', 'inventory.store_manager')
  poAttach(@Eid() eid: string, @Param('id') id: string, @Body() b: AttachDto) {
    return this.svc.attach(eid, id, b);
  }
}

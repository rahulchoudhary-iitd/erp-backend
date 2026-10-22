import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { AuthUser, CurrentUser, Eid, Perm, RequireModule } from '../common/decorators';
import { BillingService } from './billing.service';
import { ANY_BILL_MANAGE, ANY_BILL_VIEW, LINE_KEYS, LineKey } from '../projects/lines';
import { CreateInvoiceDto, InvoiceQuery, PaymentDto, UpdateInvoiceDto } from './billing.dto';

@ApiTags('billing')
@RequireModule('billing')
@Controller('billing')
export class BillingController {
  constructor(private readonly svc: BillingService) {}

  @Get('invoices') @Perm(...ANY_BILL_VIEW)
  list(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query() q: InvoiceQuery) {
    return this.svc.list(eid, u, q);
  }
  @Get('receivables') @Perm(...ANY_BILL_VIEW)
  receivables(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query('kind') kind?: string) {
    return this.svc.receivables(eid, u, kind);
  }
  @Get('billable/:projectId') @Perm(...ANY_BILL_VIEW)
  billable(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('projectId') projectId: string, @Query('kind') kind?: LineKey) {
    return this.svc.billable(eid, u, projectId, LINE_KEYS.includes(kind as LineKey) ? kind : undefined);
  }
  @Post('invoices') @Perm(...ANY_BILL_MANAGE)
  create(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: CreateInvoiceDto) {
    return this.svc.create(eid, u, b);
  }
  @Get('invoices/:id') @Perm(...ANY_BILL_VIEW)
  get(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.get(eid, u, id);
  }
  @Patch('invoices/:id') @Perm(...ANY_BILL_MANAGE)
  update(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: UpdateInvoiceDto) {
    return this.svc.update(eid, u, id, b);
  }
  @Post('invoices/:id/issue') @Perm(...ANY_BILL_MANAGE)
  issue(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.issue(eid, u, id);
  }
  @Post('invoices/:id/cancel') @Perm(...ANY_BILL_MANAGE)
  cancel(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.cancel(eid, u, id);
  }
  @Post('invoices/:id/payments') @Perm('billing.payments')
  pay(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: PaymentDto) {
    return this.svc.pay(eid, u, id, b);
  }
}

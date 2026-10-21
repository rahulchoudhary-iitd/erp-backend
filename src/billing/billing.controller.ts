import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { AuthUser, CurrentUser, Eid, Perm, RequireModule } from '../common/decorators';
import { BillingService } from './billing.service';
import { CreateInvoiceDto, InvoiceQuery, PaymentDto, UpdateInvoiceDto } from './billing.dto';

@ApiTags('billing')
@RequireModule('billing')
@Controller('billing')
export class BillingController {
  constructor(private readonly svc: BillingService) {}

  @Get('invoices') @Perm('billing.view')
  list(@Eid() eid: string, @Query() q: InvoiceQuery) {
    return this.svc.list(eid, q);
  }
  @Get('receivables') @Perm('billing.view')
  receivables(@Eid() eid: string) {
    return this.svc.receivables(eid);
  }
  @Get('billable/:projectId') @Perm('billing.view', 'billing.manage')
  billable(@Eid() eid: string, @Param('projectId') projectId: string) {
    return this.svc.billable(eid, projectId);
  }
  @Post('invoices') @Perm('billing.manage')
  create(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: CreateInvoiceDto) {
    return this.svc.create(eid, u, b);
  }
  @Get('invoices/:id') @Perm('billing.view')
  get(@Eid() eid: string, @Param('id') id: string) {
    return this.svc.get(eid, id);
  }
  @Patch('invoices/:id') @Perm('billing.manage')
  update(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: UpdateInvoiceDto) {
    return this.svc.update(eid, u, id, b);
  }
  @Post('invoices/:id/issue') @Perm('billing.manage')
  issue(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.issue(eid, u, id);
  }
  @Post('invoices/:id/cancel') @Perm('billing.manage')
  cancel(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.cancel(eid, u, id);
  }
  @Post('invoices/:id/payments') @Perm('billing.payments')
  pay(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: PaymentDto) {
    return this.svc.pay(eid, u, id, b);
  }
}

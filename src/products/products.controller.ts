import { Body, Controller, Get, Param, Patch, Post, Query, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { AuthUser, CurrentUser, Eid, Perm, RequireModule } from '../common/decorators';
import { Table, tableFile } from '../reports/reports.service';
import {
  CreateMoveDto, CreateProductionDto, CreateSalesOrderDto, CustomerDto, CustomerQuery, DispatchDto, MoveQuery, NoteDto, ProductDto, ProductionQuery, ProductQuery, ReportQuery, SalesQuery, StockInDto, StockOverviewQuery,
  UpdateProductDto, UpdateProductionDto, UpdateSalesOrderDto, UpdateVariantDto, VariantDto, VariantQuery,
} from './products.dto';
import { ANY_PRODUCT_STOCK, ANY_PRODUCTION, ANY_PRODUCTS, ANY_SALES, PERM } from './perms';
import { ProductReportsService } from './product-reports.service';
import { ProductStockService } from './product-stock.service';
import { ProductionService } from './production.service';
import { ProductsService } from './products.service';
import { SalesService } from './sales.service';

@ApiTags('products')
@RequireModule('products')
@Controller('products')
export class ProductsController {
  constructor(private readonly svc: ProductsService, private readonly reports: ProductReportsService) {}

  @Get() @Perm(...ANY_PRODUCTS)
  list(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query() q: ProductQuery) {
    return this.svc.list(eid, u, q);
  }
  /** variants with price and stock, for pickers */
  @Get('variants') @Perm(...ANY_PRODUCTS)
  variants(@Eid() eid: string, @Query() q: VariantQuery) {
    return this.svc.variantOptions(eid, q);
  }
  @Get('summary') @Perm(...ANY_PRODUCTS)
  summary(@Eid() eid: string, @CurrentUser() u: AuthUser) {
    return this.reports.summary(eid, u);
  }
  @Get(':id') @Perm(...ANY_PRODUCTS)
  one(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.detail(eid, u, id);
  }
  @Post() @Perm(PERM.manage)
  create(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: ProductDto) {
    return this.svc.create(eid, u, b);
  }
  @Patch(':id') @Perm(PERM.manage)
  update(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: UpdateProductDto) {
    return this.svc.update(eid, u, id, b);
  }
  @Post(':id/variants') @Perm(PERM.manage)
  addVariant(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: VariantDto) {
    return this.svc.addVariant(eid, u, id, b);
  }
  @Patch(':id/variants/:variantId') @Perm(PERM.manage)
  updateVariant(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Param('variantId') vid: string, @Body() b: UpdateVariantDto) {
    return this.svc.updateVariant(eid, u, id, vid, b);
  }
}

@ApiTags('products')
@RequireModule('products')
@Controller('production')
export class ProductionController {
  constructor(private readonly svc: ProductionService) {}

  @Get('orders') @Perm(...ANY_PRODUCTION)
  list(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query() q: ProductionQuery) {
    return this.svc.list(eid, u, q);
  }
  /** people who can be the floor in-charge at a plant */
  @Get('incharges') @Perm(PERM.prodCreate)
  incharges(@Eid() eid: string, @Query('plantId') plantId?: string) {
    return this.svc.eligibleIncharges(eid, plantId || undefined);
  }
  @Get('orders/:id') @Perm(...ANY_PRODUCTION)
  one(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.detail(eid, u, id);
  }
  @Post('orders') @Perm(PERM.prodCreate)
  create(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: CreateProductionDto) {
    return this.svc.create(eid, u, b);
  }
  @Patch('orders/:id') @Perm(PERM.prodCreate)
  update(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: UpdateProductionDto) {
    return this.svc.update(eid, u, id, b);
  }
  /** finished pieces: a stock-in for a second person to approve */
  @Post('orders/:id/stock-in') @Perm(PERM.prodCreate, PERM.incharge)
  stockIn(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: StockInDto) {
    return this.svc.stockIn(eid, u, id, b);
  }
  @Post('orders/:id/complete') @Perm(PERM.prodCreate)
  complete(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: NoteDto) {
    return this.svc.complete(eid, u, id, b?.note);
  }
  @Post('orders/:id/cancel') @Perm(PERM.prodCreate)
  cancel(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: NoteDto) {
    return this.svc.cancel(eid, u, id, b?.reason ?? b?.note);
  }
}

@ApiTags('products')
@RequireModule('products')
@Controller('product-stock')
export class ProductStockController {
  constructor(private readonly svc: ProductStockService) {}

  @Get() @Perm(...ANY_PRODUCT_STOCK)
  overview(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query() q: StockOverviewQuery) {
    return this.svc.overview(eid, u, q);
  }
  @Get('moves') @Perm(...ANY_PRODUCT_STOCK, ...ANY_SALES)
  moves(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query() q: MoveQuery) {
    return this.svc.list(eid, u, q);
  }
  @Post('moves') @Perm(PERM.stockRequest)
  create(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: CreateMoveDto) {
    return this.svc.raise(eid, u, b);
  }
  @Post('moves/:id/approve') @Perm(PERM.stockApprove)
  approve(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.approve(eid, u, id);
  }
  @Post('moves/:id/reject') @Perm(PERM.stockApprove)
  reject(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: NoteDto) {
    return this.svc.reject(eid, u, id, b?.reason ?? b?.note);
  }
  @Post('moves/:id/cancel') @Perm(...ANY_PRODUCT_STOCK, ...ANY_SALES)
  cancel(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.cancel(eid, u, id);
  }
}

@ApiTags('products')
@RequireModule('products')
@Controller('sales')
export class SalesController {
  constructor(private readonly svc: SalesService) {}

  @Get('customers') @Perm(PERM.customers, ...ANY_SALES)
  customers(@Eid() eid: string, @Query() q: CustomerQuery) {
    return this.svc.customerList(eid, q);
  }
  @Post('customers') @Perm(PERM.customers)
  customerCreate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: CustomerDto) {
    return this.svc.saveCustomer(eid, u, null, b);
  }
  @Patch('customers/:id') @Perm(PERM.customers)
  customerUpdate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: CustomerDto) {
    return this.svc.saveCustomer(eid, u, id, b);
  }

  @Get('orders') @Perm(...ANY_SALES)
  list(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query() q: SalesQuery) {
    return this.svc.list(eid, u, q);
  }
  @Get('orders/:id') @Perm(...ANY_SALES)
  one(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.detail(eid, u, id);
  }
  @Post('orders') @Perm(PERM.salesManage)
  create(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: CreateSalesOrderDto) {
    return this.svc.create(eid, u, b);
  }
  @Patch('orders/:id') @Perm(PERM.salesManage)
  update(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: UpdateSalesOrderDto) {
    return this.svc.update(eid, u, id, b);
  }
  @Post('orders/:id/confirm') @Perm(PERM.salesManage)
  confirm(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.confirm(eid, u, id);
  }
  @Post('orders/:id/cancel') @Perm(PERM.salesManage)
  cancel(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: NoteDto) {
    return this.svc.cancel(eid, u, id, b?.reason ?? b?.note);
  }
  @Post('orders/:id/close') @Perm(PERM.salesManage)
  close(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: NoteDto) {
    return this.svc.close(eid, u, id, b?.reason ?? b?.note);
  }
  @Post('orders/:id/dispatch') @Perm(PERM.dispatch)
  dispatch(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: DispatchDto) {
    return this.svc.dispatch(eid, u, id, b);
  }
  /** a draft Factory invoice for what was dispatched and not yet invoiced (needs Billing) */
  @Post('orders/:id/invoice') @Perm('billing.manage', 'billing.manage_furniture')
  invoice(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.invoice(eid, u, id);
  }
}

async function send(res: Response, t: Table, format?: 'json' | 'csv' | 'xlsx') {
  if (!format || format === 'json') return res.json(t);
  const f = await tableFile(t, format);
  res.setHeader('Content-Type', f.contentType);
  res.setHeader('Content-Disposition', `attachment; filename="${f.filename}"`);
  return res.send(f.buffer);
}

@ApiTags('products')
@RequireModule('products')
@Controller('product-reports')
export class ProductReportsController {
  constructor(private readonly svc: ProductReportsService) {}

  @Get('stock') @Perm(PERM.view, PERM.cost, PERM.stockApprove)
  async stock(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query() q: ReportQuery, @Res() res: Response) {
    return send(res, await this.svc.stock(eid, u, q), q.format);
  }
  @Get('production') @Perm(PERM.prodViewAll, PERM.prodCreate, PERM.cost)
  async production(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query() q: ReportQuery, @Res() res: Response) {
    return send(res, await this.svc.production(eid, u, q), q.format);
  }
  @Get('wip') @Perm(PERM.cost)
  async wip(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query() q: ReportQuery, @Res() res: Response) {
    return send(res, await this.svc.wip(eid, u), q.format);
  }
  @Get('sales') @Perm(PERM.salesView, PERM.salesManage, PERM.cost)
  async sales(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query() q: ReportQuery, @Res() res: Response) {
    return send(res, await this.svc.salesRegister(eid, u, q), q.format);
  }
  @Get('margin') @Perm(PERM.cost)
  async margin(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query() q: ReportQuery, @Res() res: Response) {
    return send(res, await this.svc.margin(eid, u, q), q.format);
  }
  @Get('pending-dispatch') @Perm(...ANY_SALES)
  async pending(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query() q: ReportQuery, @Res() res: Response) {
    return send(res, await this.svc.pendingDispatch(eid, u), q.format);
  }
}

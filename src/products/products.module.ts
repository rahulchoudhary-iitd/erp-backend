import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { Invoice, InvoiceSchema } from '../billing/billing.schemas';
import { LabourLog, LabourLogSchema } from '../timetracking/time.schemas';
import { ProductionController, ProductReportsController, ProductsController, ProductStockController, SalesController } from './products.controller';
import { Customer, CustomerSchema, ProductionOrder, ProductionOrderSchema, Product, ProductSchema, ProductStockMove, ProductStockMoveSchema, ProductVariant, ProductVariantSchema, SalesOrder, SalesOrderSchema } from './products.schemas';
import { ProductReportsService } from './product-reports.service';
import { ProductStockService } from './product-stock.service';
import { ProductionService } from './production.service';
import { ProductsService } from './products.service';
import { SalesService } from './sales.service';

/**
 * Factory products: a product catalog with variants, production for stock (run like factory deliverables but with no
 * project), product stock changed only by approved moves, customers and sales orders with dispatch and invoicing.
 * Material, returns, wastage and labour of production orders go through the Factory inventory and labour flows.
 */
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Product.name, schema: ProductSchema },
      { name: ProductVariant.name, schema: ProductVariantSchema },
      { name: ProductionOrder.name, schema: ProductionOrderSchema },
      { name: ProductStockMove.name, schema: ProductStockMoveSchema },
      { name: Customer.name, schema: CustomerSchema },
      { name: SalesOrder.name, schema: SalesOrderSchema },
      { name: Invoice.name, schema: InvoiceSchema },
      { name: LabourLog.name, schema: LabourLogSchema },
    ]),
  ],
  controllers: [ProductsController, ProductionController, ProductStockController, SalesController, ProductReportsController],
  providers: [ProductsService, ProductStockService, ProductionService, SalesService, ProductReportsService],
  exports: [ProductsService, ProductReportsService],
})
export class ProductsModule {}

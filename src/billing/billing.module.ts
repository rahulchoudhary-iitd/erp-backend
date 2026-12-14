import { Module, OnModuleInit } from '@nestjs/common';
import { InjectModel, MongooseModule } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { BillingController } from './billing.controller';
import { ExecCostEntry, ExecCostEntrySchema } from '../execution/execution.schemas';
import { Invoice, InvoiceSchema } from './billing.schemas';
import { BillingService } from './billing.service';
import { SalesOrder, SalesOrderSchema } from '../products/products.schemas';

@Module({ imports: [MongooseModule.forFeature([{ name: Invoice.name, schema: InvoiceSchema }, { name: ExecCostEntry.name, schema: ExecCostEntrySchema }, { name: SalesOrder.name, schema: SalesOrderSchema }])], controllers: [BillingController], providers: [BillingService], exports: [MongooseModule] })
export class BillingModule implements OnModuleInit {
  constructor(@InjectModel(Invoice.name) private readonly invoices: Model<Invoice>) {}

  async onModuleInit() {
    // invoices made before business lines existed belong to studio, whose numbering carries on
    await this.invoices.updateMany({ kind: { $exists: false } }, { $set: { kind: 'studio' } }).catch(() => undefined);
  }
}

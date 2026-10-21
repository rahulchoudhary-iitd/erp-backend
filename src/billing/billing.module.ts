import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { BillingController } from './billing.controller';
import { Invoice, InvoiceSchema } from './billing.schemas';
import { BillingService } from './billing.service';

@Module({ imports: [MongooseModule.forFeature([{ name: Invoice.name, schema: InvoiceSchema }])], controllers: [BillingController], providers: [BillingService], exports: [MongooseModule] })
export class BillingModule {}

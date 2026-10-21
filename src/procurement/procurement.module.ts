import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { ProcurementController } from './procurement.controller';
import { PurchaseOrder, PurchaseOrderSchema, PurchaseRequest, PurchaseRequestSchema, Vendor, VendorSchema } from './procurement.schemas';
import { ProcurementService } from './procurement.service';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Vendor.name, schema: VendorSchema },
      { name: PurchaseRequest.name, schema: PurchaseRequestSchema },
      { name: PurchaseOrder.name, schema: PurchaseOrderSchema },
    ]),
  ],
  controllers: [ProcurementController],
  providers: [ProcurementService],
  exports: [ProcurementService, MongooseModule],
})
export class ProcurementModule {}

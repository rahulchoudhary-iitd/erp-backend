import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import { Counter } from './counter.schema';

/** Gap-tolerant, concurrency-safe per-enterprise sequences (PO numbers, request numbers, invoice numbers...). */
@Injectable()
export class CounterService {
  constructor(@InjectModel(Counter.name) private readonly model: Model<Counter>) {}

  async next(enterpriseId: Types.ObjectId, name: string, session?: ClientSession): Promise<number> {
    const doc = await this.model.findOneAndUpdate(
      { enterpriseId, name },
      { $inc: { value: 1 } },
      { upsert: true, new: true, session },
    );
    return doc!.value;
  }
}

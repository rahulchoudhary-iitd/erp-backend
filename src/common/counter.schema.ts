import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Types } from 'mongoose';

@Schema({ collection: 'counters' })
export class Counter {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true }) name: string;
  @Prop({ default: 0 }) value: number;
}
export const CounterSchema = SchemaFactory.createForClass(Counter);
CounterSchema.index({ enterpriseId: 1, name: 1 }, { unique: true });

import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Types } from 'mongoose';

/** One open browser WebSocket (a person can have several: tabs, devices). */
@Schema({ collection: 'ws_connections', timestamps: false, versionKey: false })
export class WsConnection {
  @Prop({ required: true, unique: true }) connectionId: string;
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) userId: Types.ObjectId;
  @Prop() name?: string;
  @Prop() connectedAt: Date;
  @Prop() lastSeenAt: Date;
  /** removed by Mongo after the 2-hour API Gateway limit, in case the $disconnect never arrived */
  @Prop() expireAt: Date;
}
export const WsConnectionSchema = SchemaFactory.createForClass(WsConnection);
WsConnectionSchema.index({ enterpriseId: 1, userId: 1 });
WsConnectionSchema.index({ expireAt: 1 }, { expireAfterSeconds: 0 });

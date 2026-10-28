import { Global, Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { WsConnection, WsConnectionSchema } from './realtime.schemas';
import { RealtimeService } from './realtime.service';

@Global()
@Module({
  imports: [MongooseModule.forFeature([{ name: WsConnection.name, schema: WsConnectionSchema }])],
  providers: [RealtimeService],
  exports: [RealtimeService],
})
export class RealtimeModule {}

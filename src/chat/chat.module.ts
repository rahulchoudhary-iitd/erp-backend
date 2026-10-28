import { Module, OnModuleInit } from '@nestjs/common';
import { InjectModel, MongooseModule } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { ChatController } from './chat.controller';
import { ChatConversation, ChatConversationSchema, ChatMessage, ChatMessageSchema } from './chat.schemas';
import { ChatService } from './chat.service';

@Module({
  imports: [MongooseModule.forFeature([{ name: ChatConversation.name, schema: ChatConversationSchema }, { name: ChatMessage.name, schema: ChatMessageSchema }])],
  controllers: [ChatController],
  providers: [ChatService],
})
export class ChatModule implements OnModuleInit {
  constructor(@InjectModel(ChatConversation.name) private readonly convs: Model<ChatConversation>) {}

  async onModuleInit() {
    // chat arrived after the enterprises: once, switch it on everywhere (it needs no permission - everyone can chat).
    // A super admin can switch it off per enterprise.
    const db = this.convs.db;
    if (await db.collection('_migrations').findOne({ key: 'chat-module-v1' }).catch(() => ({ skip: true }))) return;
    try {
      await db.collection('enterprises').updateMany({ enabledModules: { $ne: 'chat' } }, { $addToSet: { enabledModules: 'chat' } });
      await db.collection('_migrations').insertOne({ key: 'chat-module-v1', at: new Date() });
    } catch { /* retried on the next start */ }
  }
}

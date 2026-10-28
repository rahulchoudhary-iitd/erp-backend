import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Types } from 'mongoose';
import { baseOptions } from '../common/db/schema-utils';

@Schema({ _id: false })
export class ChatMember {
  @Prop({ type: Types.ObjectId, required: true }) userId: Types.ObjectId;
  /** group admins rename the group and add / remove people; a direct chat has no admins */
  @Prop({ enum: ['admin', 'member'], default: 'member' }) role: 'admin' | 'member';
  @Prop({ default: () => new Date() }) joinedAt: Date;
  /** everything sent before this has been seen by the member */
  @Prop({ default: () => new Date() }) lastReadAt: Date;
  /** messages from others not yet read - kept up to date on send / read so the inbox is a single query */
  @Prop({ default: 0 }) unread: number;
  @Prop({ default: false }) muted: boolean;
}
export const ChatMemberSchema = SchemaFactory.createForClass(ChatMember);

@Schema({ _id: false })
export class ChatPreview {
  @Prop({ type: Types.ObjectId }) id: Types.ObjectId;
  @Prop() text: string;
  @Prop({ type: Types.ObjectId, default: null }) senderId?: Types.ObjectId | null;
  @Prop() senderName?: string;
  @Prop() at: Date;
}

/** A direct chat between two people, or a named group. */
@Schema({ collection: 'chat_conversations', ...baseOptions })
export class ChatConversation {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ enum: ['direct', 'group'], required: true }) kind: 'direct' | 'group';
  @Prop({ trim: true }) name?: string;
  @Prop({ trim: true }) description?: string;
  /** "<smaller id>:<larger id>" for direct chats, so each pair has exactly one */
  @Prop() directKey?: string;
  @Prop({ type: [ChatMemberSchema], default: [] }) members: ChatMember[];
  /** current members, for indexed "my conversations" queries */
  @Prop({ type: [Types.ObjectId], default: [] }) memberIds: Types.ObjectId[];
  @Prop({ type: Types.ObjectId, required: true }) createdBy: Types.ObjectId;
  @Prop({ type: SchemaFactory.createForClass(ChatPreview), default: null }) lastMessage?: ChatPreview | null;
  @Prop({ default: () => new Date() }) lastMessageAt: Date;
}
export const ChatConversationSchema = SchemaFactory.createForClass(ChatConversation);
ChatConversationSchema.index({ enterpriseId: 1, memberIds: 1, lastMessageAt: -1 });
ChatConversationSchema.index({ enterpriseId: 1, directKey: 1 }, { unique: true, partialFilterExpression: { directKey: { $type: 'string' } } });

@Schema({ _id: false })
export class ChatAttachment {
  @Prop({ required: true }) key: string;
  @Prop({ required: true }) name: string;
  @Prop() size?: number;
  @Prop() contentType?: string;
}

@Schema({ _id: false })
export class ChatReaction {
  @Prop({ required: true }) emoji: string;
  @Prop({ type: [Types.ObjectId], default: [] }) userIds: Types.ObjectId[];
}

@Schema({ collection: 'chat_messages', ...baseOptions })
export class ChatMessage {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) conversationId: Types.ObjectId;
  /** system messages (group created, people added...) have no sender */
  @Prop({ type: Types.ObjectId, default: null }) senderId?: Types.ObjectId | null;
  @Prop() senderName?: string;
  @Prop({ enum: ['text', 'system'], default: 'text' }) kind: 'text' | 'system';
  @Prop({ default: '' }) text: string;
  @Prop({ type: [SchemaFactory.createForClass(ChatAttachment)], default: [] }) attachments: ChatAttachment[];
  @Prop({ type: Object, default: null }) replyTo?: { id: Types.ObjectId; senderName?: string; text: string } | null;
  @Prop({ type: [Types.ObjectId], default: [] }) mentions: Types.ObjectId[];
  @Prop({ type: [SchemaFactory.createForClass(ChatReaction)], default: [] }) reactions: ChatReaction[];
  @Prop() editedAt?: Date;
  @Prop() deletedAt?: Date;
}
export const ChatMessageSchema = SchemaFactory.createForClass(ChatMessage);
ChatMessageSchema.index({ conversationId: 1, _id: -1 });
ChatMessageSchema.index({ conversationId: 1, updatedAt: 1 });

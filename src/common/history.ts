import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Types } from 'mongoose';
import { AuthUser } from './decorators';
import { oid } from './db/objectid';

/**
 * One line of a document's life story: who did what, when. Requests, returns, adjustments, dispatches and purchases
 * all keep an append-only list of these so the screens can show a full timeline (and nothing needs reconstructing later).
 */
@Schema({ _id: false })
export class HistoryEntry {
  @Prop({ required: true }) at: Date;
  @Prop({ type: Types.ObjectId }) by?: Types.ObjectId;
  /** name at the time, so the timeline still reads right if the person is renamed or removed */
  @Prop() byName?: string;
  /** machine key: created, approved, rejected, cancelled, dispatched, received ... */
  @Prop({ required: true }) action: string;
  /** one readable sentence, e.g. "Approved 3 of 4 lines" */
  @Prop({ required: true }) label: string;
  @Prop() note?: string;
  /** small structured extras (quantities, places) the UI may show as chips */
  @Prop({ type: Object }) data?: Record<string, any>;
}
export const HistoryEntrySchema = SchemaFactory.createForClass(HistoryEntry);

export function historyEntry(actor: Pick<AuthUser, 'sub' | 'name'> | null, action: string, label: string, note?: string, data?: Record<string, any>) {
  return { at: new Date(), by: actor?.sub ? oid(actor.sub) : undefined, byName: actor?.name, action, label, note: note || undefined, data };
}

import { ClientSession, Model, Types } from 'mongoose';
import { r4 } from '../common/utils/num';
import { ExecFulfilment, ExecRequest, ExecRequestLine } from './execution.schemas';

const OPEN = ['awaiting_provider', 'created', 'dispatched'];

/** Quantity of a line that is spoken for by its channels (anything not cancelled, less what was closed short on them). */
export const allocatedOf = (fs: Array<Pick<ExecFulfilment, 'qty' | 'closedQty' | 'status'>>) => r4(fs.filter((f) => f.status !== 'cancelled').reduce((a, f) => a + f.qty - (f.closedQty ?? 0), 0));

/** What procurement can still allocate on an approved line. */
export const unallocatedOf = (l: Pick<ExecRequestLine, 'qty' | 'pmQty' | 'shortClosedQty'>, fs: Array<Pick<ExecFulfilment, 'qty' | 'closedQty' | 'status'>>) =>
  r4(Math.max(0, (l.pmQty ?? l.qty) - (l.shortClosedQty ?? 0) - allocatedOf(fs)));

/**
 * Re-derives an approved line's state from its channels: still "approved" while a channel is open or some approved
 * quantity is not allocated yet; "received" once everything is delivered, closed short or cancelled.
 */
export async function refreshLine(requests: Model<ExecRequest>, fulfilments: Model<ExecFulfilment>, requestId: Types.ObjectId, lineId: Types.ObjectId, session?: ClientSession) {
  const r = await requests.findById(requestId).session(session ?? null);
  const l = r?.lines.find((x) => String(x._id) === String(lineId));
  if (!r || !l || !['approved', 'received'].includes(l.status)) return;
  const fs = await fulfilments.find({ requestId, lineId }).session(session ?? null).lean();
  const open = fs.some((f) => OPEN.includes(f.status));
  const next = open || unallocatedOf(l, fs) > 1e-9 ? 'approved' : 'received';
  if (next !== l.status) {
    l.status = next;
    await r.save({ session: session ?? undefined });
  }
}

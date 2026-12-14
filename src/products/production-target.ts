import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Model } from 'mongoose';
import { AuthUser } from '../common/decorators';
import { eq, oid } from '../common/db/objectid';
import { ProductionOrder } from './products.schemas';

/**
 * A production order as the target of factory work (material, returns, wastage, labour). It must exist and still be open;
 * with `inchargeOnly`, only its floor in-charge may act on it (as only a deliverable's in-charge requests its material).
 */
export async function openProductionOrder(model: Model<ProductionOrder>, eid: string, id: string, actor?: AuthUser, opts: { inchargeOnly?: boolean; what?: string } = {}) {
  const o = await model.findOne({ _id: oid(id), enterpriseId: oid(eid) }).lean();
  if (!o) throw new NotFoundException('Production order not found');
  if (o.status === 'completed' || o.status === 'cancelled') throw new BadRequestException(`${o.label} is ${o.status} - nothing more can be booked to it`);
  if (opts.inchargeOnly && actor && !eq(o.inchargeId, actor.sub)) throw new ForbiddenException(`Only the floor in-charge of ${o.label} can ${opts.what ?? 'do this'}`);
  return o;
}

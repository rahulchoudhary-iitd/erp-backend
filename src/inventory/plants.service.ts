import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { AuditService } from '../audit/audit.service';
import { AuthContextService } from '../auth/auth-context.service';
import { AuthUser } from '../common/decorators';
import { eq, oid } from '../common/db/objectid';
import { r2, r4 } from '../common/utils/num';
import { User } from '../org/org.schemas';
import { Plant, StockBalance, StockLocation } from './inventory.schemas';
import { StockEngine } from './stock.engine';

/** Who can be put in each plant / store role: the permission that makes a person eligible. */
export const ROLE_PERM = {
  plant_head: 'inventory.plant_head',
  purchase_manager: 'procurement.purchase_manager',
  store_manager: 'inventory.store_manager',
  production_incharge: 'inventory.production_incharge',
} as const;
export type PlantRole = keyof typeof ROLE_PERM;

/**
 * May this person change the quantities in a store (opening balance, adjustment)? Only the store's manager - and the
 * Admin, who holds every permission. A store with no manager yet cannot be changed by anyone else until one is set.
 * Returns why not, or null.
 */
export async function stockChangeDenied(locations: Model<StockLocation>, eid: string, actor: AuthUser, storeId: Types.ObjectId | string): Promise<string | null> {
  const s = await locations.findOne({ _id: oid(storeId), enterpriseId: oid(eid) }).select('name managerId').lean();
  if (!s) return 'Unknown store';
  if (actor.admin) return null;
  if (!s.managerId) return `${s.name} has no store manager yet - set one before any stock can be entered or adjusted`;
  return eq(s.managerId, actor.sub) && actor.permissions.has(ROLE_PERM.store_manager) ? null : `Only the store manager of ${s.name} can change its stock`;
}

/** The plants a person works at: every plant (also future ones), or a list. */
export interface PlantScope { all: boolean; ids: Set<string> }

/**
 * Furniture plants and their stores. A plant has a head (approves), a purchase manager (buys) and a primary store; a
 * store belongs to one plant and has a store manager (issues, receives, counts). People work at one or more plants -
 * or all - and can only be given a role at a plant they work at, and only if their role carries the matching
 * "Can be ..." permission.
 */
@Injectable()
export class PlantsService {
  constructor(
    @InjectModel(Plant.name) private readonly plants: Model<Plant>,
    @InjectModel(StockLocation.name) private readonly stores: Model<StockLocation>,
    @InjectModel(StockBalance.name) private readonly balances: Model<StockBalance>,
    @InjectModel(User.name) private readonly users: Model<User>,
    private readonly ctx: AuthContextService,
    private readonly engine: StockEngine,
    private readonly audit: AuditService,
  ) {}

  // ---------------------------------------------------------------- who works where

  async scopeOf(eid: string, userId: string): Promise<PlantScope> {
    const u = await this.users.findOne({ _id: oid(userId), enterpriseId: oid(eid) }).select('plantIds allPlants').lean();
    return { all: !u || u.allPlants !== false, ids: new Set((u?.plantIds ?? []).map(String)) };
  }
  inScope = (s: PlantScope, plantId?: Types.ObjectId | string | null) => s.all || (!!plantId && s.ids.has(String(plantId)));

  /** Plant ids a list should be limited to for this person (null = no limit). */
  async visiblePlantIds(eid: string, actor: AuthUser): Promise<Types.ObjectId[] | null> {
    const s = await this.scopeOf(eid, actor.sub);
    return s.all ? null : [...s.ids].map(oid);
  }

  /** Can this person hold the role at this plant: the permission, active, and working at the plant. */
  async assertEligible(eid: string, userId: string, role: PlantRole, plantId: Types.ObjectId | string | null | undefined) {
    const c = await this.ctx.load(eid, userId);
    const u = await this.users.findOne({ _id: oid(userId), enterpriseId: oid(eid) }).select('name status').lean();
    if (!c || !u || u.status === 'disabled') throw new BadRequestException('That person is not active in your organisation');
    const label = { plant_head: 'plant head', purchase_manager: 'purchase manager', store_manager: 'store manager', production_incharge: 'production in-charge' }[role];
    if (!c.permissions.includes(ROLE_PERM[role])) throw new BadRequestException(`${u.name} cannot be a ${label}: their role does not have the "Can be a ${label}" permission`);
    if (plantId && !this.inScope(await this.scopeOf(eid, userId), plantId)) {
      const p = await this.plants.findById(plantId).select('name').lean();
      throw new BadRequestException(`${u.name} does not work at ${p?.name ?? 'this plant'} - add the plant to them on the People page first`);
    }
    return u;
  }

  /** People who can be put in the role at the plant (for pickers). */
  async eligible(eid: string, role: PlantRole, plantId?: string) {
    const people = await this.users.find({ enterpriseId: oid(eid), status: { $ne: 'disabled' } }).select('name designation roleId plantIds allPlants').sort({ name: 1 }).lean();
    const out = [];
    for (const p of people) {
      if (plantId && p.allPlants === false && !(p.plantIds ?? []).some((x) => eq(x, plantId))) continue;
      const c = await this.ctx.load(eid, String(p._id));
      if (c?.permissions.includes(ROLE_PERM[role])) out.push({ id: String(p._id), name: p.name, designation: p.designation ?? null });
    }
    return out;
  }

  // ---------------------------------------------------------------- the role a person holds

  async isPlantHead(eid: string, actor: AuthUser, plantId?: Types.ObjectId | string | null) {
    if (!plantId || !actor.permissions.has(ROLE_PERM.plant_head)) return false;
    return !!(await this.plants.exists({ _id: oid(plantId), enterpriseId: oid(eid), headId: oid(actor.sub) }));
  }
  async isPurchaseManager(eid: string, actor: AuthUser, plantId?: Types.ObjectId | string | null) {
    if (!plantId || !actor.permissions.has(ROLE_PERM.purchase_manager)) return false;
    return !!(await this.plants.exists({ _id: oid(plantId), enterpriseId: oid(eid), purchaseManagerId: oid(actor.sub) }));
  }
  async managesStore(eid: string, actor: AuthUser, storeId?: Types.ObjectId | string | null) {
    if (!storeId || !actor.permissions.has(ROLE_PERM.store_manager)) return false;
    return !!(await this.stores.exists({ _id: oid(storeId), enterpriseId: oid(eid), managerId: oid(actor.sub) }));
  }
  async headedPlantIds(eid: string, actor: AuthUser) {
    if (!actor.permissions.has(ROLE_PERM.plant_head)) return [];
    return (await this.plants.find({ enterpriseId: oid(eid), headId: oid(actor.sub) }).select('_id').lean()).map((p) => p._id);
  }
  async purchasingPlantIds(eid: string, actor: AuthUser) {
    if (!actor.permissions.has(ROLE_PERM.purchase_manager)) return [];
    return (await this.plants.find({ enterpriseId: oid(eid), purchaseManagerId: oid(actor.sub) }).select('_id').lean()).map((p) => p._id);
  }
  async managedStoreIds(eid: string, actor: AuthUser) {
    if (!actor.permissions.has(ROLE_PERM.store_manager)) return [];
    return (await this.stores.find({ enterpriseId: oid(eid), managerId: oid(actor.sub) }).select('_id').lean()).map((s) => s._id);
  }

  /** Blanket permission, or the plant's head. */
  async assertApprover(eid: string, actor: AuthUser, blanket: string, plantId: Types.ObjectId | string | null | undefined, what: string) {
    if (actor.permissions.has(blanket) || (await this.isPlantHead(eid, actor, plantId))) return;
    const p = plantId ? await this.plants.findById(plantId).select('name headId').lean() : null;
    throw new ForbiddenException(`Only the plant head${p ? ` of ${p.name}` : ''} can ${what}`);
  }
  /** Quantity changes of a store (opening balance, adjustment) are the store manager's alone - see `stockChangeDenied`. */
  async assertStockAuthority(eid: string, actor: AuthUser, storeId: Types.ObjectId | string, what: string) {
    const why = await stockChangeDenied(this.stores, eid, actor, storeId);
    if (why) throw new ForbiddenException(`${why} (${what})`);
  }
  /** Blanket permission, or the store's manager. */
  async assertStoreHand(eid: string, actor: AuthUser, blanket: string, storeId: Types.ObjectId | string | null | undefined, what: string) {
    if (actor.permissions.has(blanket) || (await this.managesStore(eid, actor, storeId))) return;
    const s = storeId ? await this.stores.findById(storeId).select('name').lean() : null;
    throw new ForbiddenException(`Only the store manager${s ? ` of ${s.name}` : ''} can ${what}`);
  }
  /** Blanket permission, or the plant's purchase manager. */
  async assertBuyer(eid: string, actor: AuthUser, blanket: string, plantId: Types.ObjectId | string | null | undefined, what: string) {
    if (actor.permissions.has(blanket) || (await this.isPurchaseManager(eid, actor, plantId))) return;
    const p = plantId ? await this.plants.findById(plantId).select('name').lean() : null;
    throw new ForbiddenException(`Only the purchase manager${p ? ` of ${p.name}` : ''} can ${what}`);
  }

  // ---------------------------------------------------------------- lookups used by the flows

  async plantOrFail(eid: string, id: Types.ObjectId | string) {
    const p = await this.plants.findOne({ _id: oid(id), enterpriseId: oid(eid) }).lean();
    if (!p) throw new NotFoundException('Plant not found');
    return p;
  }
  async storeOrFail(eid: string, id: Types.ObjectId | string, needActive = true) {
    const s = await this.stores.findOne({ _id: oid(id), enterpriseId: oid(eid) }).lean();
    if (!s) throw new BadRequestException('Unknown store');
    if (needActive && s.active === false) throw new BadRequestException(`${s.name} is closed`);
    return s;
  }
  /** The plant's primary store, else its first open store, else any open store. */
  async defaultStoreFor(eid: string, plantId?: Types.ObjectId | string | null) {
    if (plantId) {
      const p = await this.plants.findOne({ _id: oid(plantId), enterpriseId: oid(eid) }).lean();
      if (p?.primaryStoreId) {
        const s = await this.stores.findOne({ _id: p.primaryStoreId, active: true }).lean();
        if (s) return s;
      }
      const s = await this.stores.findOne({ enterpriseId: oid(eid), plantId: oid(plantId), active: true }).sort({ isDefault: -1, name: 1 }).lean();
      if (s) return s;
    }
    const any = await this.stores.findOne({ enterpriseId: oid(eid), active: true }).sort({ isDefault: -1, name: 1 }).lean();
    if (!any) throw new BadRequestException('There is no open store - add one under Plants & stores');
    return any;
  }
  /** The only open plant, when there is exactly one (used as the default for new furniture deliverables). */
  async onlyPlant(eid: string) {
    const ps = await this.plants.find({ enterpriseId: oid(eid), active: true }).select('_id').limit(2).lean();
    return ps.length === 1 ? ps[0]._id : null;
  }

  /** Names of every store and plant (for labelling lists), and which plant each store belongs to. */
  async names(eid: string) {
    const [stores, plants] = await Promise.all([this.stores.find({ enterpriseId: oid(eid) }).select('name plantId').lean(), this.plants.find({ enterpriseId: oid(eid) }).select('name').lean()]);
    return {
      storeName: new Map(stores.map((x) => [String(x._id), x.name])),
      storePlant: new Map(stores.map((x) => [String(x._id), x.plantId ? String(x.plantId) : null])),
      plantName: new Map(plants.map((x) => [String(x._id), x.name])),
    };
  }

  /** How much of each item every open store holds - shown when choosing a store for a request line. */
  async availability(eid: string, itemIds: string[]) {
    const [stores, plants, bal] = await Promise.all([
      this.stores.find({ enterpriseId: oid(eid), active: true }).sort({ name: 1 }).lean(),
      this.plants.find({ enterpriseId: oid(eid) }).select('name').lean(),
      this.balances.find({ enterpriseId: oid(eid), itemId: { $in: itemIds.map(oid) }, qty: { $gt: 0 } }).lean(),
    ]);
    const pn = new Map(plants.map((p) => [String(p._id), p.name]));
    return {
      stores: stores.map((s) => ({ id: String(s._id), name: s.name, code: s.code ?? null, plantId: s.plantId ? String(s.plantId) : null, plantName: s.plantId ? pn.get(String(s.plantId)) ?? null : null })),
      items: Object.fromEntries(itemIds.map((i) => [i, Object.fromEntries(bal.filter((b) => eq(b.itemId, i)).map((b) => [String(b.locationId), r4(b.qty)]))])),
    };
  }

  // ---------------------------------------------------------------- the Plants & stores page

  async list(eid: string, actor: AuthUser) {
    const scope = await this.scopeOf(eid, actor.sub);
    const [plants, stores, value] = await Promise.all([
      this.plants.find({ enterpriseId: oid(eid) }).sort({ active: -1, name: 1 }).lean(),
      this.stores.find({ enterpriseId: oid(eid) }).sort({ active: -1, name: 1 }).lean(),
      this.balances.aggregate([{ $match: { enterpriseId: oid(eid), qty: { $ne: 0 } } }, { $group: { _id: '$locationId', value: { $sum: { $multiply: ['$qty', '$avgCost'] } }, items: { $sum: 1 } } }]),
    ]);
    const val = new Map(value.map((v) => [String(v._id), v]));
    const people = new Map((await this.users.find({ _id: { $in: [...plants.flatMap((p) => [p.headId, p.purchaseManagerId]), ...stores.map((s) => s.managerId)].filter(Boolean) } }).select('name designation').lean()).map((u) => [String(u._id), { id: String(u._id), name: u.name, designation: u.designation ?? null }]));
    const person = (id?: Types.ObjectId | null) => (id ? people.get(String(id)) ?? null : null);
    const storeOut = (s: any) => ({ id: String(s._id), name: s.name, code: s.code ?? null, address: s.address ?? null, plantId: s.plantId ? String(s.plantId) : null, manager: person(s.managerId), canChangeStock: !!actor.admin || (!!s.managerId && eq(s.managerId, actor.sub) && actor.permissions.has(ROLE_PERM.store_manager)), active: s.active !== false, stockValue: r2(val.get(String(s._id))?.value ?? 0), items: val.get(String(s._id))?.items ?? 0 });
    return {
      myPlants: scope.all ? 'all' : [...scope.ids],
      plants: plants.filter((p) => this.inScope(scope, p._id)).map((p) => {
        const mine = stores.filter((s) => eq(s.plantId, p._id)).map(storeOut);
        return { id: String(p._id), name: p.name, code: p.code ?? null, address: p.address ?? null, active: p.active !== false, head: person(p.headId), purchaseManager: person(p.purchaseManagerId), primaryStoreId: p.primaryStoreId ? String(p.primaryStoreId) : null, stores: mine, stockValue: r2(mine.reduce((a, s) => a + s.stockValue, 0)) };
      }),
      // stores without a plant should not exist after the plants migration, but never hide stock
      unassignedStores: stores.filter((s) => !s.plantId).map(storeOut),
    };
  }

  async savePlant(eid: string, actor: AuthUser, id: string | null, dto: { name?: string; code?: string; address?: string; active?: boolean; primaryStoreId?: string | null; headId?: string | null; purchaseManagerId?: string | null }) {
    const manage = actor.permissions.has('inventory.plants_manage');
    const assign = actor.permissions.has('inventory.assign_plant_roles');
    const changesDetails = ['name', 'code', 'address', 'active', 'primaryStoreId'].some((k) => (dto as any)[k] !== undefined);
    const changesPeople = dto.headId !== undefined || dto.purchaseManagerId !== undefined;
    if ((changesDetails || !id) && !manage) throw new ForbiddenException('You need "Manage plants & stores" to add or edit plants');
    if (changesPeople && !assign) throw new ForbiddenException('You need "Assign plant heads & purchase managers" to change them');
    const p = id ? await this.plants.findOne({ _id: oid(id), enterpriseId: oid(eid) }) : new this.plants({ enterpriseId: oid(eid), name: dto.name });
    if (!p) throw new NotFoundException('Plant not found');
    if (!id && !dto.name?.trim()) throw new BadRequestException('Give the plant a name');
    if (dto.name !== undefined) p.name = dto.name.trim().replace(/\s+/g, ' ');
    if (dto.code !== undefined) p.code = dto.code.trim() || undefined;
    if (dto.address !== undefined) p.address = dto.address.trim() || undefined;
    if (dto.active !== undefined) p.active = dto.active;
    if (dto.primaryStoreId !== undefined) {
      if (dto.primaryStoreId) {
        const s = await this.storeOrFail(eid, dto.primaryStoreId);
        if (!eq(s.plantId, p._id)) throw new BadRequestException(`${s.name} belongs to another plant - a plant's primary store must be one of its own stores`);
      }
      p.primaryStoreId = dto.primaryStoreId ? oid(dto.primaryStoreId) : null;
    }
    if (dto.headId !== undefined) {
      if (dto.headId) await this.assertEligible(eid, dto.headId, 'plant_head', id ? p._id : null);
      p.headId = dto.headId ? oid(dto.headId) : null;
    }
    if (dto.purchaseManagerId !== undefined) {
      if (dto.purchaseManagerId) await this.assertEligible(eid, dto.purchaseManagerId, 'purchase_manager', id ? p._id : null);
      p.purchaseManagerId = dto.purchaseManagerId ? oid(dto.purchaseManagerId) : null;
    }
    try {
      await p.save();
    } catch (e: any) {
      if (e?.code === 11000) throw new ConflictException(`There is already a plant called "${p.name}"`);
      throw e;
    }
    this.audit.record(actor, id ? 'inventory.plant_updated' : 'inventory.plant_created', 'plant', p._id, { name: p.name, ...dto });
    return p;
  }

  async saveStore(eid: string, actor: AuthUser, id: string | null, dto: { name?: string; code?: string; address?: string; active?: boolean; plantId?: string; managerId?: string | null }) {
    const manage = actor.permissions.has('inventory.plants_manage');
    const assign = actor.permissions.has('inventory.assign_store_managers');
    const changesDetails = ['name', 'code', 'address', 'active', 'plantId'].some((k) => (dto as any)[k] !== undefined);
    if ((changesDetails || !id) && !manage) throw new ForbiddenException('You need "Manage plants & stores" to add or edit stores');
    if (dto.managerId !== undefined && !assign) throw new ForbiddenException('You need "Assign store managers" to change a store manager');
    const s = id ? await this.stores.findOne({ _id: oid(id), enterpriseId: oid(eid) }) : new this.stores({ enterpriseId: oid(eid), kind: 'store' });
    if (!s) throw new NotFoundException('Store not found');
    if (!id && (!dto.name?.trim() || !dto.plantId)) throw new BadRequestException('Give the store a name and a plant');
    if (dto.name !== undefined) s.name = dto.name.trim().replace(/\s+/g, ' ');
    if (dto.code !== undefined) s.code = dto.code.trim() || undefined;
    if (dto.address !== undefined) s.address = dto.address.trim() || undefined;
    if (dto.plantId !== undefined && !eq(dto.plantId, s.plantId)) {
      await this.plantOrFail(eid, dto.plantId);
      // a store that is some plant's primary store cannot quietly move away from it
      if (id && (await this.plants.exists({ enterpriseId: oid(eid), primaryStoreId: s._id }))) throw new BadRequestException(`${s.name} is the primary store of its plant - choose another primary store there first`);
      s.plantId = oid(dto.plantId);
      this.engine.forgetStore(s._id);
    }
    if (dto.active === false && s.active !== false) {
      if (await this.balances.exists({ locationId: s._id, qty: { $gt: 1e-9 } })) throw new BadRequestException(`${s.name} still holds stock - issue or adjust it out before closing the store`);
      if (await this.plants.exists({ enterpriseId: oid(eid), primaryStoreId: s._id })) throw new BadRequestException(`${s.name} is a plant's primary store - choose another primary store first`);
    }
    if (dto.active !== undefined) s.active = dto.active;
    if (dto.managerId !== undefined) {
      if (dto.managerId) await this.assertEligible(eid, dto.managerId, 'store_manager', s.plantId);
      s.managerId = dto.managerId ? oid(dto.managerId) : null;
    }
    try {
      await s.save();
    } catch (e: any) {
      if (e?.code === 11000) throw new ConflictException(`There is already a store called "${s.name}"`);
      throw e;
    }
    // the first store of a plant becomes its primary store
    if (!id) await this.plants.updateOne({ _id: s.plantId, primaryStoreId: null }, { $set: { primaryStoreId: s._id } });
    this.audit.record(actor, id ? 'inventory.store_updated' : 'inventory.store_created', 'store', s._id, { name: s.name, ...dto });
    return s;
  }
}

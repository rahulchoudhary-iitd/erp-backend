import { Injectable, Logger } from '@nestjs/common';
import { Types } from 'mongoose';

export type Provisioner = (eid: Types.ObjectId, ctx: { enabledModules: string[] }) => Promise<void>;

/**
 * Feature modules register an idempotent seeder here (default shift, leave types, workflow, store location...).
 * It runs when an enterprise is created and again whenever a module is switched on for it, so enabling a module
 * later "just works" with sensible defaults - and nothing is seeded for modules that are off.
 */
@Injectable()
export class ProvisioningRegistry {
  private readonly log = new Logger('Provisioning');
  private readonly items: Array<{ module: string; run: Provisioner }> = [];

  register(module: string, run: Provisioner) {
    this.items.push({ module, run });
  }

  async provision(eid: Types.ObjectId, enabledModules: string[], only?: string[]) {
    for (const p of this.items) {
      if (!enabledModules.includes(p.module)) continue;
      if (only && !only.includes(p.module)) continue;
      try {
        await p.run(eid, { enabledModules });
      } catch (e: any) {
        this.log.error(`provisioner "${p.module}" failed: ${e.message}`);
        throw e;
      }
    }
  }
}

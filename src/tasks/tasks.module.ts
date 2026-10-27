import { Global, Module, OnModuleInit } from '@nestjs/common';
import { InjectModel, MongooseModule } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { starterRolePlan } from '../org/role-templates';
import { TasksController } from './tasks.controller';
import { Task, TaskSchema, TaskSettings, TaskSettingsSchema, TaskWorklog, TaskWorklogSchema } from './tasks.schemas';
import { TasksService } from './tasks.service';

@Global()
@Module({
  imports: [MongooseModule.forFeature([{ name: Task.name, schema: TaskSchema }, { name: TaskSettings.name, schema: TaskSettingsSchema }, { name: TaskWorklog.name, schema: TaskWorklogSchema }])],
  controllers: [TasksController],
  providers: [TasksService],
  exports: [TasksService],
})
export class TasksModule implements OnModuleInit {
  constructor(@InjectModel(Task.name) private readonly tasks: Model<Task>) {}

  async onModuleInit() {
    // Tasks arrived after the enterprises: once, switch the module on everywhere and give the starter roles that still exist
    // their task permissions (deleted starter roles are not brought back). A super admin can switch it off per enterprise.
    const db = this.tasks.db;
    if (await db.collection('_migrations').findOne({ key: 'tasks-module-v1' }).catch(() => ({ skip: true }))) return;
    try {
      const ents = await db.collection('enterprises').find({ enabledModules: { $ne: 'tasks' } }).project({ enabledModules: 1 }).toArray();
      for (const e of ents) {
        const enabled = [...(e.enabledModules ?? []), 'tasks'];
        await db.collection('enterprises').updateOne({ _id: e._id }, { $addToSet: { enabledModules: 'tasks' } });
        const roles = await db.collection('roles').find({ enterpriseId: e._id }).project({ name: 1 }).toArray();
        for (const x of starterRolePlan(roles.map((r) => r.name), enabled, { justEnabled: ['tasks'] }).extend) {
          await db.collection('roles').updateOne({ enterpriseId: e._id, name: x.name, isSystem: { $ne: true } }, { $addToSet: { permissions: { $each: x.add } } });
        }
      }
      await db.collection('_migrations').insertOne({ key: 'tasks-module-v1', at: new Date() });
    } catch { /* retried on the next start */ }
  }
}

/**
 * Creates the first platform super admin from the command line:
 *   npm run seed:superadmin -- "Your Name" you@example.com 'a-long-password'
 * (The same thing is possible through POST /api/v1/setup/superadmin while no super admin exists.)
 */
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import { PlatformService } from '../src/platform/platform.service';

async function main() {
  const [name, email, password] = process.argv.slice(2);
  if (!name || !email || !password) {
    console.error('usage: npm run seed:superadmin -- "<name>" <email> <password>');
    process.exit(1);
  }
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error'] });
  const res = await app.get(PlatformService).createSuperAdmin(name, email, password);
  console.log('Created super admin', res);
  await app.close();
}
main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});

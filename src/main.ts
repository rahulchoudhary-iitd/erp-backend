import { envOf } from './app.setup';
import { createApp } from './create-app';

async function bootstrap() {
  const app = await createApp();
  const env = envOf(app);
  app.enableShutdownHooks();
  await app.listen(env.port);
  // eslint-disable-next-line no-console
  console.log(`Spine Infratech API listening on :${env.port}  (docs: /docs)`);
}
bootstrap();

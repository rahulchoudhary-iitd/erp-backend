import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import compression from 'compression';
import helmet from 'helmet';
import { configureApp, envOf } from './app.setup';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bufferLogs: false });
  const env = envOf(app);
  app.set('trust proxy', 1);
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
  app.use(compression());
  app.enableCors({ origin: env.corsOrigins, credentials: true });
  configureApp(app);
  if (!env.isProd) {
    const doc = SwaggerModule.createDocument(app, new DocumentBuilder().setTitle('ERP API').setVersion('0.1').addBearerAuth().build());
    SwaggerModule.setup('docs', app, doc);
  }
  app.enableShutdownHooks();
  await app.listen(env.port);
  // eslint-disable-next-line no-console
  console.log(`ERP API listening on :${env.port}  (docs: /docs)`);
}
bootstrap();

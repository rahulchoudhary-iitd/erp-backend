import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import compression from 'compression';
import helmet from 'helmet';
import { configureApp, envOf } from './app.setup';
import { AppModule } from './app.module';

/** The fully configured (but not yet listening) app. Shared by main.ts (plain server) and lambda.ts. */
export async function createApp() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bufferLogs: false });
  const env = envOf(app);
  app.set('trust proxy', 1);
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
  app.use(compression());
  app.enableCors({ origin: env.corsOrigins, credentials: true });
  configureApp(app);
  if (!env.isProd) {
    const doc = SwaggerModule.createDocument(app, new DocumentBuilder().setTitle('Spine Infratech API').setVersion('0.1').addBearerAuth().build());
    SwaggerModule.setup('docs', app, doc);
  }
  return app;
}

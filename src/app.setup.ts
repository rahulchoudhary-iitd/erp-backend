import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Env, ENV } from './config/env';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { text } from 'express';

/** Shared by main.ts and the e2e tests so both run the exact same pipeline. */
export function configureApp(app: INestApplication) {
  // eSSL / ZKTeco "ADMS" devices post tab separated plain text with inconsistent content types: take it raw.
  app.use('/iclock', text({ type: () => true, limit: '5mb' }));
  app.setGlobalPrefix('api/v1', { exclude: ['iclock/(.*)', 'health'] });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: false, transformOptions: { enableImplicitConversion: false } }));
  app.useGlobalFilters(new AllExceptionsFilter());
  return app;
}

export const envOf = (app: INestApplication): Env => app.get(ENV);

import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { configureApp } from '../../src/app.setup';

export interface Harness {
  app: INestApplication;
  http: () => ReturnType<typeof request>;
  close: () => Promise<void>;
  superToken: string;
  /** creates an enterprise and returns an admin access token */
  createEnterprise: (name: string, modules: string[], adminEmail: string) => Promise<{ enterpriseId: string; adminToken: string; adminId: string }>;
  login: (email: string, password: string) => Promise<string>;
  api: (token: string) => {
    get: (url: string) => request.Test;
    post: (url: string, body?: any) => request.Test;
    put: (url: string, body?: any) => request.Test;
    patch: (url: string, body?: any) => request.Test;
    del: (url: string) => request.Test;
  };
}

export async function startHarness(): Promise<Harness> {
  const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  process.env.MONGO_URI = mongo.getUri('erp_test');
  process.env.JWT_ACCESS_SECRET = 'test-access';
  process.env.JWT_REFRESH_SECRET = 'test-refresh';
  process.env.NODE_ENV = 'test';
  process.env.REDIS_URL = '';
  const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = mod.createNestApplication();
  configureApp(app);
  await app.init();
  const http = () => request(app.getHttpServer());

  const login = async (email: string, password: string) => {
    const r = await http().post('/api/v1/auth/login').send({ email, password });
    if (r.status !== 200) throw new Error(`login failed ${r.status} ${JSON.stringify(r.body)}`);
    return r.body.accessToken as string;
  };

  await http().post('/api/v1/setup/superadmin').send({ name: 'Root', email: 'root@platform.test', password: 'supersecret123' }).expect(201);
  const superToken = await login('root@platform.test', 'supersecret123');

  const api = (token: string) => ({
    get: (url: string) => http().get(`/api/v1${url}`).set('Authorization', `Bearer ${token}`),
    post: (url: string, body?: any) => http().post(`/api/v1${url}`).set('Authorization', `Bearer ${token}`).send(body ?? {}),
    put: (url: string, body?: any) => http().put(`/api/v1${url}`).set('Authorization', `Bearer ${token}`).send(body ?? {}),
    patch: (url: string, body?: any) => http().patch(`/api/v1${url}`).set('Authorization', `Bearer ${token}`).send(body ?? {}),
    del: (url: string) => http().delete(`/api/v1${url}`).set('Authorization', `Bearer ${token}`),
  });

  const createEnterprise = async (name: string, modules: string[], adminEmail: string) => {
    const r = await api(superToken).post('/platform/enterprises', { name, modules, admin: { name: `${name} Admin`, email: adminEmail } });
    if (r.status !== 201) throw new Error(`create enterprise failed ${r.status} ${JSON.stringify(r.body)}`);
    const token = new URL(r.body.setPasswordUrl).searchParams.get('token')!;
    await http().post('/api/v1/auth/set-password').send({ token, password: 'password1234' }).expect(200);
    const adminToken = await login(adminEmail, 'password1234');
    return { enterpriseId: r.body.enterprise.id as string, adminToken, adminId: r.body.admin.id as string };
  };

  return {
    app,
    http,
    superToken,
    login,
    api,
    createEnterprise,
    close: async () => {
      await app.close();
      await mongo.stop();
    },
  };
}

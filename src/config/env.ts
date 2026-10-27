const num = (v: string | undefined, d: number) => (v !== undefined && v !== '' && !isNaN(Number(v)) ? Number(v) : d);

export interface Env {
  nodeEnv: string;
  isProd: boolean;
  port: number;
  corsOrigins: string[];
  mongoUri: string;
  redisUrl: string;
  jwtAccessSecret: string;
  jwtRefreshSecret: string;
  accessTtlMinutes: number;
  refreshTtlDays: number;
  appUrl: string;
  smtp: { host: string; port: number; user: string; pass: string; from: string };
  storage: { driver: 'local' | 's3'; localDir: string; bucket: string; region: string; endpoint: string };
  setupToken: string;
}

export function loadEnv(src: NodeJS.ProcessEnv = process.env): Env {
  const nodeEnv = src.NODE_ENV || 'development';
  const isProd = nodeEnv === 'production';
  const env: Env = {
    nodeEnv,
    isProd,
    port: num(src.PORT, 4000),
    corsOrigins: (src.CORS_ORIGINS || 'http://localhost:5173').split(',').map((s) => s.trim()).filter(Boolean),
    mongoUri: src.MONGO_URI || 'mongodb://localhost:27017/erp',
    redisUrl: src.REDIS_URL || '',
    jwtAccessSecret: src.JWT_ACCESS_SECRET || 'dev-access-secret',
    jwtRefreshSecret: src.JWT_REFRESH_SECRET || 'dev-refresh-secret',
    accessTtlMinutes: num(src.ACCESS_TTL_MINUTES, 15),
    refreshTtlDays: num(src.REFRESH_TTL_DAYS, 14),
    appUrl: (src.APP_URL || 'http://localhost:5173').replace(/\/$/, ''),
    smtp: {
      host: src.SMTP_HOST || '',
      port: num(src.SMTP_PORT, 587),
      user: src.SMTP_USER || '',
      pass: src.SMTP_PASS || '',
      from: src.MAIL_FROM || 'Spine Infratech <no-reply@example.com>',
    },
    storage: {
      driver: (src.STORAGE_DRIVER as any) === 's3' ? 's3' : 'local',
      localDir: src.LOCAL_UPLOAD_DIR || './uploads',
      bucket: src.S3_BUCKET || '',
      region: src.S3_REGION || 'ap-south-1',
      endpoint: src.S3_ENDPOINT || '',
    },
    setupToken: src.SETUP_TOKEN || '',
  };
  if (isProd) {
    const weak = ['dev-access-secret', 'dev-refresh-secret', 'change-me-access', 'change-me-refresh'];
    if (weak.includes(env.jwtAccessSecret) || weak.includes(env.jwtRefreshSecret)) {
      throw new Error('JWT_ACCESS_SECRET / JWT_REFRESH_SECRET must be set to strong values in production');
    }
  }
  return env;
}

export const ENV = 'ENV';

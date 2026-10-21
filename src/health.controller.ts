import { Controller, Get } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection } from 'mongoose';
import { Public } from './common/decorators';

@Controller('health')
export class HealthController {
  constructor(@InjectConnection() private readonly conn: Connection) {}

  @Public() @Get()
  health() {
    return { status: this.conn.readyState === 1 ? 'ok' : 'degraded', time: new Date().toISOString() };
  }
}

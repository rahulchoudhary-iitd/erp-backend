import { Global, Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { Env, ENV } from '../config/env';
import { AuthContextService } from './auth-context.service';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';

@Global()
@Module({
  imports: [
    JwtModule.registerAsync({
      inject: [ENV],
      useFactory: (env: Env) => ({ secret: env.jwtAccessSecret, signOptions: { expiresIn: `${env.accessTtlMinutes}m` } }),
    }),
  ],
  controllers: [AuthController],
  providers: [AuthService, AuthContextService],
  exports: [AuthService, AuthContextService, JwtModule],
})
export class AuthModule {}

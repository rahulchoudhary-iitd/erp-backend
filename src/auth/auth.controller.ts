import { Body, Controller, Get, HttpCode, Post, Req } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { AuthUser, CurrentUser, Public } from '../common/decorators';
import { ChangePasswordDto, ForgotPasswordDto, LoginDto, RefreshDto, SetPasswordDto } from './auth.dto';
import { AuthService } from './auth.service';

const clientOf = (req: any) => ({ ip: req.ip, userAgent: req.headers['user-agent'] });

@ApiTags('auth')
@Controller()
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Public() @Post('auth/login') @HttpCode(200)
  login(@Body() b: LoginDto, @Req() req: any) {
    return this.auth.login(b.email, b.password, clientOf(req));
  }

  @Public() @Post('auth/refresh') @HttpCode(200)
  refresh(@Body() b: RefreshDto, @Req() req: any) {
    return this.auth.refresh(b.refreshToken, clientOf(req));
  }

  @Public() @Post('auth/logout') @HttpCode(200)
  logout(@Body() b: Partial<RefreshDto>) {
    return this.auth.logout(b.refreshToken);
  }

  @Public() @Post('auth/set-password') @HttpCode(200)
  setPassword(@Body() b: SetPasswordDto) {
    return this.auth.setPassword(b.token, b.password);
  }

  @Public() @Post('auth/forgot-password') @HttpCode(200)
  forgot(@Body() b: ForgotPasswordDto) {
    return this.auth.forgotPassword(b.email);
  }

  @Post('auth/change-password') @HttpCode(200)
  change(@CurrentUser() u: AuthUser, @Body() b: ChangePasswordDto) {
    return this.auth.changePassword(u, b.currentPassword, b.newPassword);
  }

  @Get('me/bootstrap')
  bootstrap(@CurrentUser() u: AuthUser) {
    return this.auth.bootstrap(u);
  }
}

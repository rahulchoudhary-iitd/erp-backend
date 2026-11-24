import { cleanBranding } from '../platform/branding.util';
import { BadRequestException, ConflictException, ForbiddenException, HttpException, HttpStatus, Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { InjectModel } from '@nestjs/mongoose';
import * as bcrypt from 'bcryptjs';
import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'crypto';
import { Model, Types } from 'mongoose';
import { EmailChange } from './email-change.schema';
import { Env, ENV } from '../config/env';
import { CacheService } from '../common/cache.service';
import { AuthUser } from '../common/decorators';
import { oid } from '../common/db/objectid';
import { MailService } from '../common/mail.service';
import { AuditService } from '../audit/audit.service';
import { Role, User } from '../org/org.schemas';
import { Enterprise, SuperAdmin } from '../platform/enterprise.schema';
import { MODULE_MAP, resolveModules } from '../platform/modules.catalog';
import { AuthContextService } from './auth-context.service';
import { Session } from './session.schema';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

export interface ClientInfo {
  ip?: string;
  userAgent?: string;
}

@Injectable()
export class AuthService {
  constructor(
    @Inject(ENV) private readonly env: Env,
    @InjectModel(User.name) private readonly users: Model<User>,
    @InjectModel(SuperAdmin.name) private readonly supers: Model<SuperAdmin>,
    @InjectModel(Enterprise.name) private readonly enterprises: Model<Enterprise>,
    @InjectModel(Role.name) private readonly roles: Model<Role>,
    @InjectModel(Session.name) private readonly sessions: Model<Session>,
    @InjectModel(EmailChange.name) private readonly emailChanges: Model<EmailChange>,
    private readonly jwt: JwtService,
    private readonly cache: CacheService,
    private readonly mail: MailService,
    private readonly audit: AuditService,
    private readonly ctx: AuthContextService,
  ) {}

  // ------------------------------------------------------------------ login / refresh / logout

  async login(email: string, password: string, client: ClientInfo) {
    email = email.trim().toLowerCase();
    const rlKey = `rl:login:${client.ip ?? 'x'}:${email}`;
    if ((await this.cache.incr(rlKey, 15 * 60)) > 10) {
      throw new HttpException('Too many attempts. Try again in a few minutes.', HttpStatus.TOO_MANY_REQUESTS);
    }

    const sa = await this.supers.findOne({ email });
    if (sa) {
      if (!(await bcrypt.compare(password, sa.passwordHash))) throw new UnauthorizedException('Invalid email or password');
      await this.supers.updateOne({ _id: sa._id }, { lastLoginAt: new Date() });
      return this.issue({ kind: 'superadmin', subjectId: sa._id, name: sa.name, email: sa.email }, client);
    }

    const user = await this.users.findOne({ email }).select('+passwordHash');
    if (!user || !user.passwordHash || !(await bcrypt.compare(password, user.passwordHash))) {
      throw new UnauthorizedException('Invalid email or password');
    }
    if (user.status === 'disabled') throw new UnauthorizedException('This account has been disabled');
    if (user.status === 'invited') throw new UnauthorizedException('Please set your password using the invitation link');
    const ent = await this.enterprises.findById(user.enterpriseId).lean();
    if (!ent || ent.status !== 'active') throw new UnauthorizedException('This enterprise is suspended');

    await this.users.updateOne({ _id: user._id }, { lastLoginAt: new Date() });
    await this.cache.del(rlKey);
    return this.issue({ kind: 'user', subjectId: user._id, eid: user.enterpriseId, name: user.name, email: user.email }, client);
  }

  private async issue(
    who: { kind: 'superadmin' | 'user'; subjectId: Types.ObjectId; eid?: Types.ObjectId; name: string; email: string },
    client: ClientInfo,
    family: string = randomUUID(),
  ) {
    const accessToken = await this.jwt.signAsync(
      { sub: String(who.subjectId), kind: who.kind, eid: who.eid ? String(who.eid) : undefined, name: who.name, email: who.email },
      { expiresIn: `${this.env.accessTtlMinutes}m` },
    );
    const refreshToken = randomBytes(48).toString('base64url');
    await this.sessions.create({
      tokenHash: sha(refreshToken),
      family,
      subjectId: who.subjectId,
      kind: who.kind,
      ip: client.ip,
      userAgent: client.userAgent?.slice(0, 200),
      expiresAt: new Date(Date.now() + this.env.refreshTtlDays * 86400_000),
    });
    return { accessToken, refreshToken, expiresInSeconds: this.env.accessTtlMinutes * 60 };
  }

  /** Rotating refresh tokens with reuse detection: presenting an already-used token revokes the whole login. */
  async refresh(refreshToken: string, client: ClientInfo) {
    const s = await this.sessions.findOne({ tokenHash: sha(refreshToken) });
    if (!s) throw new UnauthorizedException('Invalid refresh token');
    if (s.usedAt) {
      await this.sessions.deleteMany({ family: s.family });
      throw new UnauthorizedException('Refresh token reuse detected - please sign in again');
    }
    const claimed = await this.sessions.findOneAndUpdate({ _id: s._id, usedAt: { $exists: false } }, { usedAt: new Date() });
    if (!claimed) throw new UnauthorizedException('Refresh token already used');

    if (s.kind === 'superadmin') {
      const sa = await this.supers.findById(s.subjectId);
      if (!sa) throw new UnauthorizedException();
      return this.issue({ kind: 'superadmin', subjectId: sa._id, name: sa.name, email: sa.email }, client, s.family);
    }
    const u = await this.users.findById(s.subjectId);
    if (!u || u.status !== 'active') {
      await this.sessions.deleteMany({ family: s.family });
      throw new UnauthorizedException('Account unavailable');
    }
    return this.issue({ kind: 'user', subjectId: u._id, eid: u.enterpriseId, name: u.name, email: u.email }, client, s.family);
  }

  async logout(refreshToken?: string) {
    if (!refreshToken) return { ok: true };
    const s = await this.sessions.findOne({ tokenHash: sha(refreshToken) });
    if (s) await this.sessions.deleteMany({ family: s.family });
    return { ok: true };
  }

  // ------------------------------------------------------------------ passwords

  /** Returns the raw token (shown once). Stores only its hash. */
  async createSetPasswordToken(userId: Types.ObjectId, ttlHours = 72): Promise<string> {
    const raw = randomBytes(32).toString('base64url');
    await this.users.updateOne(
      { _id: userId },
      { setPasswordTokenHash: sha(raw), setPasswordTokenExpiresAt: new Date(Date.now() + ttlHours * 3600_000) },
    );
    return raw;
  }

  setPasswordUrl(token: string) {
    return `${this.env.appUrl}/set-password?token=${encodeURIComponent(token)}`;
  }

  async sendInvite(user: { _id: Types.ObjectId; email: string; name: string }, enterpriseName: string) {
    const token = await this.createSetPasswordToken(user._id);
    const url = this.setPasswordUrl(token);
    await this.mail.send(
      user.email,
      `You've been invited to ${enterpriseName}`,
      this.mail.layout(`Welcome, ${user.name}`, `You have been added to <b>${enterpriseName}</b>. Set a password to get started. This link is valid for 72 hours.`, { label: 'Set your password', url }),
    );
    return { url };
  }

  async setPassword(token: string, password: string) {
    const user = await this.users
      .findOne({ setPasswordTokenHash: sha(token), setPasswordTokenExpiresAt: { $gt: new Date() } })
      .select('+setPasswordTokenHash');
    if (!user) {
      // a platform superadmin resetting their password
      const sa = await this.supers.findOne({ setPasswordTokenHash: sha(token), setPasswordTokenExpiresAt: { $gt: new Date() } });
      if (!sa) throw new BadRequestException('This link is invalid or has expired');
      await this.supers.updateOne({ _id: sa._id }, { passwordHash: await bcrypt.hash(password, 11), $unset: { setPasswordTokenHash: 1, setPasswordTokenExpiresAt: 1 } });
      await this.sessions.deleteMany({ subjectId: sa._id });
      return { ok: true };
    }
    await this.users.updateOne(
      { _id: user._id },
      {
        passwordHash: await bcrypt.hash(password, 11),
        status: user.status === 'disabled' ? 'disabled' : 'active',
        $unset: { setPasswordTokenHash: 1, setPasswordTokenExpiresAt: 1 },
      },
    );
    await this.sessions.deleteMany({ subjectId: user._id });
    await this.ctx.invalidateUser(String(user.enterpriseId), String(user._id));
    return { ok: true };
  }

  async forgotPassword(email: string) {
    email = email.trim().toLowerCase();
    // superadmins first - the login checks them first too
    const sa = await this.supers.findOne({ email });
    if (sa) {
      const raw = randomBytes(32).toString('base64url');
      await this.supers.updateOne({ _id: sa._id }, { setPasswordTokenHash: sha(raw), setPasswordTokenExpiresAt: new Date(Date.now() + 2 * 3600_000) });
      await this.mail.send(sa.email, 'Reset your password', this.mail.layout('Reset your password', 'Use the button below to choose a new password. The link is valid for 2 hours. If you did not ask for this you can ignore this e-mail.', { label: 'Choose a new password', url: this.setPasswordUrl(raw) }), undefined);
      return { ok: true };
    }
    const user = await this.users.findOne({ email, status: { $ne: 'disabled' } });
    if (user) {
      const ent = await this.enterprises.findById(user.enterpriseId).lean();
      const url = this.setPasswordUrl(await this.createSetPasswordToken(user._id, 2));
      await this.mail.send(user.email, 'Reset your password', this.mail.layout('Reset your password', 'Use the button below to choose a new password. The link is valid for 2 hours. If you did not ask for this you can ignore this e-mail.', { label: 'Choose a new password', url }), undefined);
      void ent;
    }
    return { ok: true }; // never reveal whether the e-mail exists
  }

  async changePassword(actor: AuthUser, currentPassword: string, newPassword: string) {
    if (actor.kind === 'superadmin') {
      const sa = await this.supers.findById(actor.sub);
      if (!sa || !(await bcrypt.compare(currentPassword, sa.passwordHash))) throw new BadRequestException('Current password is incorrect');
      await this.supers.updateOne({ _id: sa._id }, { passwordHash: await bcrypt.hash(newPassword, 11) });
      return { ok: true };
    }
    const user = await this.users.findById(actor.sub).select('+passwordHash');
    if (!user?.passwordHash || !(await bcrypt.compare(currentPassword, user.passwordHash))) {
      throw new BadRequestException('Current password is incorrect');
    }
    await this.users.updateOne({ _id: user._id }, { passwordHash: await bcrypt.hash(newPassword, 11) });
    await this.sessions.deleteMany({ subjectId: user._id });
    this.audit.record(actor, 'password.changed', 'user', user._id);
    return { ok: true };
  }

  // ------------------------------------------------------------------ changing the sign-in e-mail

  private emailCodeHash(userId: string | Types.ObjectId, email: string, code: string) {
    return sha(`${userId}:${email}:${code}`);
  }

  private async emailTaken(email: string, exceptUserId?: Types.ObjectId) {
    const user = await this.users.exists({ email, ...(exceptUserId ? { _id: { $ne: exceptUserId } } : {}) });
    return !!user || !!(await this.supers.exists({ email }));
  }

  /**
   * Starts a change of the person's e-mail: a 6-digit code goes to the NEW address. No code is sent to, or asked of, the
   * current address. The code lives 10 minutes, can be tried 5 times, and a new one can be asked for once a minute.
   */
  async requestEmailChange(actor: AuthUser, rawEmail: string) {
    if (actor.kind !== 'user') throw new ForbiddenException('Platform administrators change their e-mail from the platform settings');
    const email = rawEmail.trim().toLowerCase();
    const user = await this.users.findById(actor.sub);
    if (!user || user.status === 'disabled') throw new UnauthorizedException();
    if (email === user.email) throw new BadRequestException('That is already your e-mail');
    if (await this.emailTaken(email, user._id)) throw new ConflictException('That e-mail is already used by another account');
    if ((await this.cache.incr(`rl:email-change:${user._id}`, 3600)) > 8) throw new HttpException('Too many codes asked for. Try again in an hour.', HttpStatus.TOO_MANY_REQUESTS);
    const prev = await this.emailChanges.findOne({ userId: user._id }).lean();
    if (prev && prev.newEmail === email && Date.now() - prev.lastSentAt.getTime() < 60_000) {
      throw new HttpException('A code was just sent. Wait a minute before asking for another.', HttpStatus.TOO_MANY_REQUESTS);
    }
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    await this.emailChanges.findOneAndUpdate(
      { userId: user._id },
      { newEmail: email, codeHash: this.emailCodeHash(user._id, email, code), attempts: 0, lastSentAt: new Date(), expiresAt: new Date(Date.now() + 10 * 60_000) },
      { upsert: true },
    );
    await this.mail.send(
      email,
      `${code} is your verification code`,
      this.mail.layout('Confirm your new e-mail', `Hi ${user.name}, use this code to make <b>${email}</b> your sign-in e-mail:<p style="font-size:28px;letter-spacing:6px;font-weight:600;margin:16px 0">${code}</p>It is valid for 10 minutes. If you did not ask for this, ignore this e-mail - nothing changes.`),
      `Your verification code is ${code}. It is valid for 10 minutes.`,
    );
    return { ok: true, email, expiresInMinutes: 10 };
  }

  /** Confirms the code sent to the new address, then makes it the sign-in e-mail and signs the person out everywhere. */
  async verifyEmailChange(actor: AuthUser, code: string) {
    if (actor.kind !== 'user') throw new ForbiddenException();
    const rec = await this.emailChanges.findOne({ userId: oid(actor.sub) }).select('+codeHash');
    if (!rec || rec.expiresAt.getTime() < Date.now()) throw new BadRequestException('The code has expired. Ask for a new one.');
    if (rec.attempts >= 5) {
      await this.emailChanges.deleteOne({ _id: rec._id });
      throw new BadRequestException('Too many wrong codes. Ask for a new one.');
    }
    const given = Buffer.from(this.emailCodeHash(actor.sub, rec.newEmail, code));
    const want = Buffer.from(rec.codeHash);
    if (given.length !== want.length || !timingSafeEqual(given, want)) {
      rec.attempts += 1;
      await rec.save();
      throw new BadRequestException(`That code is not right (${Math.max(0, 5 - rec.attempts)} ${5 - rec.attempts === 1 ? 'try' : 'tries'} left)`);
    }
    const user = await this.users.findById(actor.sub);
    if (!user) throw new UnauthorizedException();
    if (await this.emailTaken(rec.newEmail, user._id)) {
      await this.emailChanges.deleteOne({ _id: rec._id });
      throw new ConflictException('That e-mail was taken in the meantime');
    }
    const old = user.email;
    try {
      await this.users.updateOne({ _id: user._id }, { email: rec.newEmail });
    } catch (e: any) {
      if (e?.code === 11000) throw new ConflictException('That e-mail is already used by another account');
      throw e;
    }
    await this.emailChanges.deleteOne({ _id: rec._id });
    // the e-mail is how they sign in: everyone signed in with the old one has to sign in again
    await this.sessions.deleteMany({ subjectId: user._id });
    await this.ctx.invalidateUser(String(user.enterpriseId), String(user._id));
    this.audit.record(actor, 'user.email_changed', 'user', user._id, { from: old, to: rec.newEmail });
    // a notice, not a gate: the previous address is told so a change it did not expect does not go unnoticed
    void this.mail.send(old, 'Your sign-in e-mail was changed', this.mail.layout('Your sign-in e-mail was changed', `The e-mail for your account was changed from <b>${old}</b> to <b>${rec.newEmail}</b>. If this was not you, contact your administrator right away.`));
    return { ok: true, email: rec.newEmail };
  }

  // ------------------------------------------------------------------ bootstrap for the web app

  async bootstrap(actor: AuthUser) {
    if (actor.kind === 'superadmin') {
      return {
        kind: 'superadmin',
        user: { id: actor.sub, name: actor.name, email: actor.email },
        permissions: [],
        modules: [],
        nav: [
          { key: 'enterprises', label: 'Enterprises', path: '/platform/enterprises', icon: 'Building2', section: 'Platform' },
          { key: 'catalog', label: 'Module catalog', path: '/platform/modules', icon: 'Blocks', section: 'Platform' },
        ],
      };
    }
    const [user, ent] = await Promise.all([
      this.users.findById(actor.sub).lean(),
      this.enterprises.findById(actor.eid).lean(),
    ]);
    if (!user || !ent) throw new UnauthorizedException();
    const [role, manager] = await Promise.all([
      this.roles.findById(user.roleId).lean(),
      user.managerId ? this.users.findById(user.managerId).select('name designation email status').lean() : null,
    ]);
    const modules = resolveModules(ent.enabledModules);
    const perms = actor.permissions;
    const nav = modules
      .flatMap((k) => (MODULE_MAP.get(k)?.nav ?? []).map((n) => ({ ...n, module: k })))
      .filter((n) => !n.perms?.length || n.perms.some((p) => perms.has(p)));
    return {
      kind: 'user',
      user: {
        id: String(user._id),
        name: user.name,
        email: user.email,
        designation: user.designation,
        departmentId: user.departmentId ? String(user.departmentId) : null,
        managerId: user.managerId ? String(user.managerId) : null,
        // who this person reports to (approves their leave and regularisation)
        manager: manager ? { id: String(manager._id), name: manager.name, designation: manager.designation ?? null, email: manager.email, active: manager.status !== 'disabled' } : null,
        role: role ? { id: String(role._id), name: role.name, isSystem: role.isSystem } : null,
        // furniture plants this person works at ('all' includes plants added later)
        plants: user.allPlants !== false ? 'all' : (user.plantIds ?? []).map(String),
      },
      enterprise: { id: String(ent._id), name: ent.name, slug: ent.slug, branding: cleanBranding(ent.branding), settings: ent.settings },
      permissions: [...perms],
      modules: modules.map((k) => ({ key: k, name: MODULE_MAP.get(k)?.name ?? k })),
      nav,
      // where the browser opens its WebSocket for live chat and notifications (null = keep polling)
      realtime: process.env.WS_PUBLIC_URL ? { url: process.env.WS_PUBLIC_URL } : null,
    };
  }
}

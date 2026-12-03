import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { createHash, randomInt } from 'node:crypto';
import { OtpPurpose, UserStatus, UserRole } from '../generated/prisma/client.js';
import { maskValue } from '../common/crypto/field-encryption.js';
import { PrismaService } from '../common/prisma/prisma.service.js';
import { RedisService } from '../common/redis/redis.module.js';
import { ConfigService } from '../config/platform-config.module.js';
import type { LoginAudience, SignupRole } from './dto/auth.dto.js';
import { SmsService } from './sms.service.js';
import { EmailService } from '../email/email.service.js';
import { otpEmailSubject, renderOtpEmail } from '../email/templates.js';
import { FirebaseService } from '../firebase/firebase.service.js';
import { sendWhatsAppOtp } from '../services/whatsappOtp.service.js';

const OTP_MAX_ATTEMPTS = 5;
const OTP_REQUEST_LIMIT = 3;
const OTP_REQUEST_WINDOW_SECONDS = 600;
const REFRESH_TOKEN_TTL_SECONDS = 7 * 24 * 3600;

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
}

export interface LoginResult extends TokenPair {
  user: { id: string; phone: string; role: UserRole; fullName: string | null };
}

/** Roles each login audience may sign in with. */
const AUDIENCE_ROLES: Record<LoginAudience, UserRole[]> = {
  CUSTOMER: [UserRole.CUSTOMER],
  // A customer account becomes a caregiver through POST /caregiver/register.
  CAREGIVER: [UserRole.CAREGIVER, UserRole.CUSTOMER],
  ADMIN: [UserRole.ADMIN],
};

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly jwt: JwtService,
    private readonly sms: SmsService,
    private readonly config: ConfigService,
    @Optional() private readonly email?: EmailService,
    @Optional() private readonly firebase?: FirebaseService,
  ) {}

  /**
   * Until a real SMS gateway is wired, a request that carries an email address
   * also gets its code by email (when SMTP is configured). Best-effort: a mail
   * failure never fails the OTP request, and the code is never logged here.
   */
  private emailOtp(
    to: string,
    code: string,
    ttlSeconds: number,
    purpose: OtpPurpose = OtpPurpose.LOGIN,
  ): void {
    if (!this.email?.isConfigured) return;
    const label = purpose === OtpPurpose.SIGNUP ? 'sign-up' : 'login';
    const minutes = Math.max(1, Math.round(ttlSeconds / 60));
    const html = renderOtpEmail({ code, purpose: label, ttlMinutes: minutes });
    this.email.sendEmail(to, otpEmailSubject(label), html).catch((err: Error) => {
      // The transport already logged the SMTP-level cause at error level.
      this.logger.warn(`${purpose} OTP email to ${maskValue(to, 4)} failed: ${err.message}`);
    });
  }

  private async otpTtlSeconds(): Promise<number> {
    return this.config.getNumber('otp.ttlSeconds');
  }

  private hash(code: string): string {
    return createHash('sha256').update(code).digest('hex');
  }

  private otpKey(phone: string, purpose: OtpPurpose): string {
    return `otp:${purpose}:${phone}`;
  }

  private signupPendingKey(phone: string): string {
    return `signup:pending:${phone}`;
  }

  /** Shared OTP check: looks up the stored hash, enforces the attempt limit, and verifies the code. */
  private async checkOtp(phone: string, code: string, purpose: OtpPurpose): Promise<string> {
    const key = this.otpKey(phone, purpose);
    const stored = await this.redis.client.get(key);
    if (!stored) {
      throw new UnauthorizedException('OTP expired or not requested');
    }
    const attempts = await this.redis.client.incr(`${key}:attempts`);
    if (attempts === 1) {
      await this.redis.client.expire(`${key}:attempts`, await this.otpTtlSeconds());
    }
    if (attempts > OTP_MAX_ATTEMPTS) {
      await this.redis.client.del(key, `${key}:attempts`);
      throw new ForbiddenException('Too many attempts, request a new OTP');
    }
    if (stored !== this.hash(code)) {
      throw new UnauthorizedException('Invalid OTP');
    }
    return key;
  }

  async requestOtp(phone: string): Promise<{ ttlSeconds: number }> {
    const rateKey = `otp:rl:${phone}`;
    const used = await this.redis.client.incr(rateKey);
    if (used === 1) {
      await this.redis.client.expire(rateKey, OTP_REQUEST_WINDOW_SECONDS);
    }
    if (used > OTP_REQUEST_LIMIT) {
      throw new ForbiddenException('Too many OTP requests, try again later');
    }

    // Login is for existing accounts only — never send a code to an unregistered
    // number (sign-up has its own OTP flow).
    const existing = await this.prisma.user.findUnique({ where: { phone } });
    if (!existing) {
      throw new NotFoundException('No account found with this number. Please sign up.');
    }

    const code = randomInt(100000, 1000000).toString();
    const ttlSeconds = await this.otpTtlSeconds();
    const key = this.otpKey(phone, 'LOGIN');
    await this.prisma.otpCode.create({
      data: {
        userId: existing?.id ?? null,
        phone,
        codeHash: this.hash(code),
        purpose: 'LOGIN',
        expiresAt: new Date(Date.now() + ttlSeconds * 1000),
      },
    });
    await this.redis.client.set(key, this.hash(code), 'EX', ttlSeconds);
    // Reset failed attempts from any previous code so a fresh OTP gets a full 5 attempts.
    await this.redis.client.del(`${key}:attempts`);

    // Primary: zero-cost Baileys WhatsApp OTP. If it succeeds, skip duplicate email.
    let sentViaWhatsApp = false;
    if (phone) {
      try {
        await sendWhatsAppOtp(phone, code, {
          purpose: OtpPurpose.LOGIN,
          fullName: existing?.fullName ?? null,
          ttlMinutes: Math.max(1, Math.round(ttlSeconds / 60)),
        });
        sentViaWhatsApp = true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.warn(`WhatsApp OTP failed for ${maskValue(phone)} (${msg}) — falling back to email OTP`);
      }
    }

    if (!sentViaWhatsApp) {
      await this.sms.sendOtp(phone, code, {
        purpose: OtpPurpose.LOGIN,
        email: existing?.email ?? null,
        fullName: existing?.fullName ?? null,
        role: existing?.role,
        userId: existing?.id ?? null,
        alreadyEmailed: !!existing?.email,
      });
      if (existing?.email) {
        this.emailOtp(existing.email, code, ttlSeconds);
      }
    }
    return { ttlSeconds };
  }

  /**
   * Login only: requires an existing account (phone is the login identity).
   * Signing up with an unregistered number is a separate flow (`signup` /
   * `signupVerify`) so the two can never be conflated into one find-or-create.
   */
  async verifyOtp(phone: string, code: string, audience?: LoginAudience): Promise<LoginResult> {
    const key = this.otpKey(phone, 'LOGIN');
    const stored = await this.redis.client.get(key);
    if (!stored) {
      throw new UnauthorizedException('OTP expired or not requested');
    }

    const attempts = await this.redis.client.incr(`${key}:attempts`);
    if (attempts === 1) {
      await this.redis.client.expire(`${key}:attempts`, await this.otpTtlSeconds());
    }
    if (attempts > OTP_MAX_ATTEMPTS) {
      await this.redis.client.del(key, `${key}:attempts`);
      throw new ForbiddenException('Too many attempts, request a new OTP');
    }

    if (stored !== this.hash(code)) {
      throw new UnauthorizedException('Invalid OTP');
    }

    const user = await this.prisma.user.findUnique({ where: { phone } });
    if (!user) {
      throw new NotFoundException('No account found with this number. Please sign up.');
    }
    if (audience && !AUDIENCE_ROLES[audience].includes(user.role)) {
      // Refuse before the OTP is consumed or tokens are issued.
      throw new ForbiddenException('This account cannot sign in to this app');
    }

    await this.redis.client.del(key, `${key}:attempts`);
    await this.prisma.otpCode.updateMany({
      where: { phone, purpose: 'LOGIN', consumedAt: null },
      data: { consumedAt: new Date() },
    });

    if (user.status !== UserStatus.ACTIVE) {
      throw new ForbiddenException('Account is not active');
    }
    await this.prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date() },
    });

    const tokens = await this.issueTokens(user.id, user.role, user.phone);
    return {
      ...tokens,
      user: { id: user.id, phone: user.phone, role: user.role, fullName: user.fullName },
    };
  }

  /**
   * Pre-flight for sign-up: rejects an already-used phone or email BEFORE any OTP
   * is sent (whether the OTP comes from Firebase client-side or the backend). This
   * lets both the web and mobile clients tell the user on the sign-up form instead
   * of only discovering the clash after a code has been sent and verified.
   */
  async signupPrecheck(dto: { phone: string; email?: string }): Promise<{ ok: true }> {
    const byPhone = await this.prisma.user.findUnique({ where: { phone: dto.phone } });
    if (byPhone) {
      throw new ConflictException('This number is already registered');
    }
    if (dto.email) {
      const byEmail = await this.prisma.user.findUnique({ where: { email: dto.email } });
      if (byEmail) {
        throw new ConflictException('Email already in use');
      }
    }
    return { ok: true };
  }

  /** Starts a sign-up: rejects an already-registered phone or email, then sends a SIGNUP-purpose OTP. */
  async signup(dto: { phone: string; fullName: string; email?: string; role: SignupRole }): Promise<{ ttlSeconds: number }> {
    const existing = await this.prisma.user.findUnique({ where: { phone: dto.phone } });
    if (existing) {
      throw new ConflictException('This number is already registered');
    }
    // Reject a taken email up front so the OTP is never sent for a clash the
    // account creation (signupVerify) would only reject afterwards.
    if (dto.email) {
      const emailOwner = await this.prisma.user.findUnique({ where: { email: dto.email } });
      if (emailOwner) {
        throw new ConflictException('Email already in use');
      }
    }

    const rateKey = `otp:rl:${dto.phone}`;
    const used = await this.redis.client.incr(rateKey);
    if (used === 1) {
      await this.redis.client.expire(rateKey, OTP_REQUEST_WINDOW_SECONDS);
    }
    if (used > OTP_REQUEST_LIMIT) {
      throw new ForbiddenException('Too many OTP requests, try again later');
    }

    const code = randomInt(100000, 1000000).toString();
    const ttlSeconds = await this.otpTtlSeconds();
    const key = this.otpKey(dto.phone, OtpPurpose.SIGNUP);
    await this.prisma.otpCode.create({
      data: {
        userId: null,
        phone: dto.phone,
        codeHash: this.hash(code),
        purpose: OtpPurpose.SIGNUP,
        expiresAt: new Date(Date.now() + ttlSeconds * 1000),
      },
    });
    await this.redis.client.set(key, this.hash(code), 'EX', ttlSeconds);
    await this.redis.client.del(`${key}:attempts`);
    await this.redis.client.set(
      this.signupPendingKey(dto.phone),
      JSON.stringify({ fullName: dto.fullName, email: dto.email ?? null, role: dto.role }),
      'EX',
      ttlSeconds,
    );

    // Primary: zero-cost Baileys WhatsApp OTP. If it succeeds, skip duplicate email.
    let sentViaWhatsApp = false;
    if (dto.phone) {
      try {
        await sendWhatsAppOtp(dto.phone, code, {
          purpose: OtpPurpose.SIGNUP,
          fullName: dto.fullName,
          ttlMinutes: Math.max(1, Math.round(ttlSeconds / 60)),
        });
        sentViaWhatsApp = true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.warn(`WhatsApp SIGNUP OTP failed for ${maskValue(dto.phone, 4)} (${msg}) — falling back to email OTP`);
      }
    }

    if (!sentViaWhatsApp) {
      await this.sms.sendOtp(dto.phone, code, {
        purpose: OtpPurpose.SIGNUP,
        email: dto.email ?? null,
        fullName: dto.fullName,
        role: dto.role,
        alreadyEmailed: !!dto.email,
      });
      if (dto.email) {
        this.emailOtp(dto.email, code, ttlSeconds, OtpPurpose.SIGNUP);
      }
    }
    return { ttlSeconds };
  }

  /** Completes a sign-up: verifies the SIGNUP OTP and creates the account with the role chosen at signup. */
  async signupVerify(phone: string, code: string): Promise<LoginResult> {
    const key = await this.checkOtp(phone, code, OtpPurpose.SIGNUP);

    const pendingRaw = await this.redis.client.get(this.signupPendingKey(phone));
    if (!pendingRaw) {
      throw new BadRequestException('Signup session expired, please sign up again');
    }
    const pending = JSON.parse(pendingRaw) as { fullName: string; email: string | null; role: SignupRole };

    const existing = await this.prisma.user.findUnique({ where: { phone } });
    if (existing) {
      throw new ConflictException('This number is already registered');
    }

    await this.redis.client.del(key, `${key}:attempts`, this.signupPendingKey(phone));
    await this.prisma.otpCode.updateMany({
      where: { phone, purpose: OtpPurpose.SIGNUP, consumedAt: null },
      data: { consumedAt: new Date() },
    });

    let user;
    try {
      user = await this.prisma.user.create({
        data: {
          phone,
          fullName: pending.fullName,
          ...(pending.email ? { email: pending.email } : {}),
          role: pending.role === 'CAREGIVER' ? UserRole.CAREGIVER : UserRole.CUSTOMER,
          lastLoginAt: new Date(),
        },
      });
    } catch (err) {
      if ((err as { code?: string }).code === 'P2002') {
        throw new ConflictException('Email already in use');
      }
      throw err;
    }

    const tokens = await this.issueTokens(user.id, user.role, user.phone);
    return {
      ...tokens,
      user: { id: user.id, phone: user.phone, role: user.role, fullName: user.fullName },
    };
  }

  /**
   * Sign in or sign up using a Firebase phone-auth ID token. The client sends
   * its own OTP via the Firebase SDK (reCAPTCHA-gated, Google's SMS) and only
   * hands this backend the resulting ID token — this method never sees or
   * generates an OTP code itself, it just trusts Firebase's verification.
   *
   * First time this phone number is seen, `fullName`/`role` (from the caller)
   * create the account, same as signupVerify. Every time after, they are
   * ignored and this behaves like verifyOtp.
   */
  async firebaseAuth(
    idToken: string,
    extra: { fullName?: string; email?: string; role?: SignupRole },
    audience?: LoginAudience,
  ): Promise<LoginResult> {
    if (!this.firebase?.isConfigured) {
      throw new BadRequestException('Firebase sign-in is not configured on this server');
    }

    let decoded: { phone_number?: string };
    try {
      decoded = await this.firebase.verifyIdToken(idToken);
    } catch (err) {
      throw new UnauthorizedException((err as Error).message);
    }
    const phone = decoded.phone_number;
    if (!phone) {
      // Should not happen for a phone-auth token, but the Admin SDK does not
      // guarantee the claim shape, so fail closed rather than crash below.
      throw new BadRequestException('Firebase token has no verified phone number');
    }

    let user = await this.prisma.user.findUnique({ where: { phone } });

    if (!user) {
      if (!extra.fullName || !extra.role) {
        throw new BadRequestException('fullName and role are required to create a new account');
      }
      try {
        user = await this.prisma.user.create({
          data: {
            phone,
            fullName: extra.fullName,
            ...(extra.email ? { email: extra.email } : {}),
            role: extra.role === 'CAREGIVER' ? UserRole.CAREGIVER : UserRole.CUSTOMER,
            lastLoginAt: new Date(),
          },
        });
      } catch (err) {
        if ((err as { code?: string }).code === 'P2002') {
          throw new ConflictException('Email already in use');
        }
        throw err;
      }
    } else {
      if (audience && !AUDIENCE_ROLES[audience].includes(user.role)) {
        throw new ForbiddenException('This account cannot sign in to this app');
      }
      if (user.status !== UserStatus.ACTIVE) {
        throw new ForbiddenException('Account is not active');
      }
      user = await this.prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
    }

    const tokens = await this.issueTokens(user.id, user.role, user.phone);
    return {
      ...tokens,
      user: { id: user.id, phone: user.phone, role: user.role, fullName: user.fullName },
    };
  }

  private changePhoneKey(userId: string): string {
    return `otp:${OtpPurpose.CHANGE_PHONE}:${userId}`;
  }

  /**
   * Phone is the login identity, so changing it goes through its own
   * CHANGE_PHONE-purpose OTP sent to the *new* number — the account isn't
   * moved until that number is proven reachable by its owner.
   */
  async requestPhoneChange(userId: string, newPhone: string): Promise<{ ttlSeconds: number }> {
    const existing = await this.prisma.user.findUnique({ where: { phone: newPhone } });
    if (existing) {
      throw new ConflictException('This number is already registered');
    }
    const rateKey = `otp:rl:${newPhone}`;
    const used = await this.redis.client.incr(rateKey);
    if (used === 1) {
      await this.redis.client.expire(rateKey, OTP_REQUEST_WINDOW_SECONDS);
    }
    if (used > OTP_REQUEST_LIMIT) {
      throw new ForbiddenException('Too many OTP requests, try again later');
    }

    const code = randomInt(100000, 1000000).toString();
    const ttlSeconds = await this.otpTtlSeconds();
    const key = this.changePhoneKey(userId);
    await this.prisma.otpCode.create({
      data: {
        userId,
        phone: newPhone,
        codeHash: this.hash(code),
        purpose: OtpPurpose.CHANGE_PHONE,
        expiresAt: new Date(Date.now() + ttlSeconds * 1000),
      },
    });
    await this.redis.client.set(
      key,
      JSON.stringify({ phone: newPhone, codeHash: this.hash(code) }),
      'EX',
      ttlSeconds,
    );
    await this.redis.client.del(`${key}:attempts`);
    const userForOtp = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { email: true, fullName: true },
    });
    await this.sms.sendOtp(newPhone, code, {
      purpose: OtpPurpose.CHANGE_PHONE,
      userId,
      email: userForOtp?.email ?? null,
      fullName: userForOtp?.fullName ?? null,
      phone: newPhone,
    });
    return { ttlSeconds };
  }

  async verifyPhoneChange(userId: string, code: string): Promise<{ phone: string }> {
    const key = this.changePhoneKey(userId);
    const stored = await this.redis.client.get(key);
    if (!stored) {
      throw new UnauthorizedException('OTP expired or not requested');
    }
    const { phone, codeHash } = JSON.parse(stored) as { phone: string; codeHash: string };

    const attempts = await this.redis.client.incr(`${key}:attempts`);
    if (attempts === 1) {
      await this.redis.client.expire(`${key}:attempts`, await this.otpTtlSeconds());
    }
    if (attempts > OTP_MAX_ATTEMPTS) {
      await this.redis.client.del(key, `${key}:attempts`);
      throw new ForbiddenException('Too many attempts, request a new OTP');
    }
    if (codeHash !== this.hash(code)) {
      throw new UnauthorizedException('Invalid OTP');
    }

    const existing = await this.prisma.user.findUnique({ where: { phone } });
    if (existing) {
      throw new ConflictException('This number is already registered');
    }

    await this.redis.client.del(key, `${key}:attempts`);
    await this.prisma.otpCode.updateMany({
      where: { userId, purpose: OtpPurpose.CHANGE_PHONE, consumedAt: null },
      data: { consumedAt: new Date() },
    });
    const updated = await this.prisma.user.update({ where: { id: userId }, data: { phone } });
    return { phone: updated.phone };
  }

  private refreshTtlSeconds(): number {
    const raw = Number(process.env['JWT_REFRESH_TTL_SECONDS']);
    return Number.isFinite(raw) && raw > 0 ? raw : REFRESH_TOKEN_TTL_SECONDS;
  }

  private async readGraceRotated(rotatedKey: string, waitForWinner = false): Promise<TokenPair | null> {
    const attempts = waitForWinner ? 5 : 1;
    for (let i = 0; i < attempts; i++) {
      const graceCached = await this.redis.client.get(rotatedKey);
      if (graceCached) {
        try {
          const parsed = JSON.parse(graceCached) as TokenPair;
          if (parsed && typeof parsed === 'object' && parsed.accessToken && parsed.refreshToken) {
            return parsed;
          }
        } catch {
          return null;
        }
      }
      if (i + 1 < attempts) {
        await new Promise((r) => setTimeout(r, 40));
      }
    }
    return null;
  }

  async refresh(refreshToken: string): Promise<TokenPair> {
    // Hash refresh tokens before indexing Redis so bearer-equivalent tokens are never stored in keys.
    const tokenDigest = this.hash(refreshToken);
    const denyKey = `jwt:deny:${tokenDigest}`;
    const rotatedKey = `jwt:rotated:${tokenDigest}`;
    const denyTtl = this.refreshTtlSeconds();

    const denied = await this.redis.client.get(denyKey);
    if (denied) {
      const grace = await this.readGraceRotated(rotatedKey);
      if (grace) return grace;
      throw new UnauthorizedException('Refresh token already used');
    }
    let payload: { sub: string; role: UserRole; phone: string; type?: string; iat?: number };
    try {
      payload = await this.jwt.verifyAsync(refreshToken, {
        secret: process.env['JWT_REFRESH_SECRET'],
      });
    } catch {
      throw new UnauthorizedException('Invalid refresh token');
    }
    if (payload.type !== 'refresh') {
      throw new UnauthorizedException('Not a refresh token');
    }
    const revokedBeforeRaw = await this.redis.client.get(`user:revoked_before:${payload.sub}`).catch(() => null);
    if (revokedBeforeRaw) {
      const revokedBefore = Number(revokedBeforeRaw);
      if (Number.isFinite(revokedBefore) && (payload.iat ?? 0) * 1000 < revokedBefore) {
        throw new UnauthorizedException('Session has been revoked');
      }
    }
    const user = await this.prisma.user.findUnique({ where: { id: payload.sub } });
    if (!user || user.status !== UserStatus.ACTIVE) {
      throw new UnauthorizedException('Account is not active');
    }
    // Claim the token atomically: SET NX only succeeds for the first caller.
    // If another concurrent request just claimed it, wait briefly for it to write rotatedKey.
    const claimed = await this.redis.client.set(denyKey, '1', 'EX', denyTtl, 'NX');
    if (claimed === null) {
      const grace = await this.readGraceRotated(rotatedKey, true);
      if (grace) return grace;
      throw new UnauthorizedException('Refresh token already used');
    }
    const newTokens = await this.issueTokens(user.id, user.role, user.phone);
    await this.redis.client.set(rotatedKey, JSON.stringify(newTokens), 'EX', 30);
    return newTokens;
  }

  async logout(refreshToken: string): Promise<{ ok: true }> {
    if (refreshToken) {
      await this.redis.client.del(`jwt:rotated:${refreshToken}`);
      await this.redis.client.set(
        `jwt:deny:${refreshToken}`,
        '1',
        'EX',
        this.refreshTtlSeconds(),
      );
    }
    return { ok: true };
  }

  /** Mint a token pair from the user's current role (used after a role change). */
  async issueTokens(
    userId: string,
    role: UserRole,
    phone: string,
  ): Promise<TokenPair> {
    const accessToken = await this.jwt.signAsync(
      { sub: userId, role, phone, type: 'access' },
      {
        secret: process.env['JWT_ACCESS_SECRET'],
        expiresIn: Number(process.env['JWT_ACCESS_TTL_SECONDS'] ?? 900),
      },
    );
    const refreshToken = await this.jwt.signAsync(
      { sub: userId, role, phone, type: 'refresh' },
      {
        secret: process.env['JWT_REFRESH_SECRET'],
        expiresIn: this.refreshTtlSeconds(),
      },
    );
    return { accessToken, refreshToken };
  }

  /** Guard helper: reject suspended users on privileged actions. */
  assertActive(status: UserStatus): void {
    if (status !== UserStatus.ACTIVE) {
      throw new BadRequestException('Account is not active');
    }
  }
}

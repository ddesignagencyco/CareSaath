import {
  CanActivate,
  ExecutionContext,
  Injectable,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { Request } from 'express';
import { UserStatus } from '../../generated/prisma/client.js';
import { AuthUser } from '../decorators/current-user.decorator.js';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { RedisService } from '../redis/redis.module.js';
import { COOKIE, readCookie } from '../../auth/cookies.js';

@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly jwt: JwtService,
    private readonly reflector: Reflector,
    @Optional() private readonly redis?: RedisService,
    @Optional() private readonly prisma?: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    // WebSocket message handlers authenticate once on connection (RealtimeGateway.handleConnection);
    // this HTTP bearer-token guard doesn't apply to them and would crash reading an HTTP request
    // that doesn't exist on a socket context.
    if (context.getType() !== 'http') {
      return true;
    }
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) {
      return true;
    }
    const request = context.switchToHttp().getRequest<Request & { user?: AuthUser }>();
    const header = request.headers.authorization;
    // Web client sends the access token as an httpOnly cookie; native sends Bearer.
    const token = (header?.startsWith('Bearer ') ? header.slice(7) : undefined) ?? readCookie(request, COOKIE.access);
    if (!token) {
      throw new UnauthorizedException('Missing access token');
    }
    let payload: AuthUser & { type?: string; iat?: number };
    try {
      payload = await this.jwt.verifyAsync<AuthUser & { type?: string; iat?: number }>(token, {
        secret: process.env['JWT_ACCESS_SECRET'],
      });
    } catch {
      throw new UnauthorizedException('Invalid or expired access token');
    }

    // Reject refresh tokens presented on REST endpoints even if secrets match.
    if (payload.type && payload.type !== 'access') {
      throw new UnauthorizedException('Invalid or expired access token');
    }

    const redisClient = (this.redis as { client?: { get?: (k: string) => Promise<string | null>; set?: (...a: unknown[]) => Promise<unknown> } } | undefined)?.client;
    if (redisClient && typeof redisClient.get === 'function') {
      const revokedBeforeRaw = await redisClient.get(`user:revoked_before:${payload.sub}`).catch(() => null);
      if (revokedBeforeRaw) {
        const revokedBefore = Number(revokedBeforeRaw);
        const tokenIssuedAtMs = (payload.iat ?? 0) * 1000;
        if (Number.isFinite(revokedBefore) && tokenIssuedAtMs < revokedBefore) {
          throw new UnauthorizedException('Session has been revoked');
        }
      }
      const cachedStatus = await redisClient.get(`user:status:${payload.sub}`).catch(() => null);
      if (cachedStatus && cachedStatus !== UserStatus.ACTIVE) {
        throw new UnauthorizedException('Account is not active');
      }
      if (!cachedStatus && this.prisma && typeof this.prisma.user?.findUnique === 'function') {
        const dbUser = await this.prisma.user
          .findUnique({ where: { id: payload.sub }, select: { status: true } })
          .catch(() => null);
        if (dbUser) {
          if (typeof redisClient.set === 'function') {
            await redisClient.set(`user:status:${payload.sub}`, dbUser.status, 'EX', 30).catch(() => undefined);
          }
          if (dbUser.status !== UserStatus.ACTIVE) {
            throw new UnauthorizedException('Account is not active');
          }
        }
      }
    } else if (this.prisma && typeof this.prisma.user?.findUnique === 'function') {
      const dbUser = await this.prisma.user
        .findUnique({ where: { id: payload.sub }, select: { status: true } })
        .catch(() => null);
      if (dbUser && dbUser.status !== UserStatus.ACTIVE) {
        throw new UnauthorizedException('Account is not active');
      }
    }

    request.user = { sub: payload.sub, role: payload.role, phone: payload.phone };
    return true;
  }
}

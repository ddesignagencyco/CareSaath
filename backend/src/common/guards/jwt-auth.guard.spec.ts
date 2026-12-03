import { describe, expect, it, vi } from 'vitest';
import { UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtAuthGuard } from './jwt-auth.guard.js';

function makeContext(headers: Record<string, string> = {}, cookies: Record<string, string> = {}) {
  const req = { headers, cookies, path: '/api/v1/users/me' };
  return {
    req,
    ctx: {
      getType: () => 'http',
      getHandler: () => ({}),
      getClass: () => ({}),
      switchToHttp: () => ({ getRequest: () => req }),
    },
  };
}

describe('JwtAuthGuard', () => {
  it('rejects refresh tokens presented as access tokens on REST endpoints', async () => {
    const jwt = { verifyAsync: vi.fn().mockResolvedValue({ sub: 'u-1', role: 'CUSTOMER', phone: '+92', type: 'refresh', iat: 100 }) };
    const reflector = { getAllAndOverride: vi.fn().mockReturnValue(false) } as unknown as Reflector;
    const guard = new JwtAuthGuard(jwt as never, reflector);
    const { ctx } = makeContext({ authorization: 'Bearer tok' });

    await expect(guard.canActivate(ctx as never)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects tokens issued before user:revoked_before timestamp', async () => {
    const jwt = { verifyAsync: vi.fn().mockResolvedValue({ sub: 'u-1', role: 'CUSTOMER', phone: '+92', type: 'access', iat: 1000 }) };
    const reflector = { getAllAndOverride: vi.fn().mockReturnValue(false) } as unknown as Reflector;
    const redis = {
      client: {
        get: vi.fn().mockImplementation((k: string) =>
          Promise.resolve(k === 'user:revoked_before:u-1' ? String(2_000_000) : 'ACTIVE'),
        ),
        set: vi.fn(),
      },
    };
    const guard = new JwtAuthGuard(jwt as never, reflector, redis as never);
    const { ctx } = makeContext({ authorization: 'Bearer tok' });

    await expect(guard.canActivate(ctx as never)).rejects.toThrow('Session has been revoked');
  });

  it('rejects suspended/deactivated users cached in Redis or DB', async () => {
    const jwt = { verifyAsync: vi.fn().mockResolvedValue({ sub: 'u-1', role: 'CUSTOMER', phone: '+92', type: 'access', iat: 5000 }) };
    const reflector = { getAllAndOverride: vi.fn().mockReturnValue(false) } as unknown as Reflector;
    const redis = {
      client: {
        get: vi.fn().mockImplementation((k: string) =>
          Promise.resolve(k === 'user:status:u-1' ? 'SUSPENDED' : null),
        ),
        set: vi.fn(),
      },
    };
    const guard = new JwtAuthGuard(jwt as never, reflector, redis as never);
    const { ctx } = makeContext({ authorization: 'Bearer tok' });

    await expect(guard.canActivate(ctx as never)).rejects.toThrow('Account is not active');
  });

  it('allows active unrevoked access tokens and attaches req.user', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const jwt = { verifyAsync: vi.fn().mockResolvedValue({ sub: 'u-1', role: 'CUSTOMER', phone: '+923001112233', type: 'access', iat: nowSec }) };
    const reflector = { getAllAndOverride: vi.fn().mockReturnValue(false) } as unknown as Reflector;
    const redis = {
      client: {
        get: vi.fn().mockImplementation((k: string) => Promise.resolve(k === 'user:status:u-1' ? 'ACTIVE' : null)),
        set: vi.fn(),
      },
    };
    const guard = new JwtAuthGuard(jwt as never, reflector, redis as never);
    const { ctx, req } = makeContext({ authorization: 'Bearer tok' });

    await expect(guard.canActivate(ctx as never)).resolves.toBe(true);
    expect((req as { user?: unknown }).user).toEqual({ sub: 'u-1', role: 'CUSTOMER', phone: '+923001112233' });
  });
});

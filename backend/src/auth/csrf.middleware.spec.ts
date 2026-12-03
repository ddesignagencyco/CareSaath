import { describe, expect, it, vi } from 'vitest';
import { ForbiddenException } from '@nestjs/common';
import { CsrfMiddleware } from './csrf.middleware.js';
import { COOKIE } from './cookies.js';

describe('CsrfMiddleware', () => {
  const middleware = new CsrfMiddleware();

  it('enforces X-CSRF-Token when cs_access cookie is present regardless of NODE_ENV', () => {
    const req = {
      method: 'POST',
      path: '/api/v1/bookings',
      headers: { cookie: `${COOKIE.access}=jwt; ${COOKIE.csrf}=secret-1` },
    };
    const next = vi.fn();
    expect(() => middleware.use(req as never, {} as never, next)).toThrow(ForbiddenException);
    expect(next).not.toHaveBeenCalled();
  });

  it('enforces X-CSRF-Token on session cookie alone', () => {
    const req = {
      method: 'DELETE',
      path: '/api/v1/patients/p-1',
      headers: { cookie: `${COOKIE.session}=1; ${COOKIE.csrf}=right`, 'x-csrf-token': 'wrong' },
    };
    const next = vi.fn();
    expect(() => middleware.use(req as never, {} as never, next)).toThrow(ForbiddenException);
  });

  it('passes when X-CSRF-Token matches cs_csrf cookie', () => {
    const req = {
      method: 'POST',
      path: '/api/v1/bookings',
      headers: { cookie: `${COOKIE.access}=jwt; ${COOKIE.csrf}=match-token`, 'x-csrf-token': 'match-token' },
    };
    const next = vi.fn();
    middleware.use(req as never, {} as never, next);
    expect(next).toHaveBeenCalledOnce();
  });

  it('exempts Authorization: Bearer native API calls', () => {
    const req = {
      method: 'POST',
      path: '/api/v1/bookings',
      headers: { authorization: 'Bearer native-jwt' },
    };
    const next = vi.fn();
    middleware.use(req as never, {} as never, next);
    expect(next).toHaveBeenCalledOnce();
  });
});

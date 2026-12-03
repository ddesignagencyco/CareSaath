import { ForbiddenException, Injectable, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { COOKIE, readCookie } from './cookies.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * CSRF protection for the cookie-authenticated WEB client (double-submit token).
 *
 * Only state-changing requests are checked, and only when the request authenticates
 * via cookies (`cs_access` or `cs_session`) rather than an explicit Bearer token:
 *  - Native / server clients use `Authorization: Bearer` -> exempt (not CSRF-able).
 *  - Auth routes (/api/v1/auth/*) establish/refresh/clear sessions -> exempt.
 *  - Otherwise the X-CSRF-Token header must equal the cs_csrf cookie.
 */
@Injectable()
export class CsrfMiddleware implements NestMiddleware {
  use(req: Request, _res: Response, next: NextFunction): void {
    if (SAFE_METHODS.has(req.method)) return next();

    const path = (req.path || req.baseUrl || '').toLowerCase();
    if (path.startsWith('/api/v1/auth/') || path.startsWith('/auth/')) return next();

    const isBearer = req.headers.authorization?.startsWith('Bearer ') ?? false;
    const hasCookieAuth = Boolean(readCookie(req, COOKIE.access) || readCookie(req, COOKIE.session));
    if (isBearer || !hasCookieAuth) return next();

    const cookieToken = readCookie(req, COOKIE.csrf);
    const headerToken = req.headers['x-csrf-token'];

    if (!cookieToken || typeof headerToken !== 'string' || headerToken !== cookieToken) {
      throw new ForbiddenException('Invalid or missing CSRF token');
    }
    next();
  }
}

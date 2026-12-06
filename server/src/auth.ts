import type { Request, Response, NextFunction } from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';
import { config } from './config.js';

declare module 'express-session' {
  interface SessionData {
    authenticated?: boolean;
    username?: string;
  }
}

/** Constant-time comparison that also hides the length of the expected value. */
function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

export function validateCredentials(username: string, password: string): boolean {
  // Evaluate both so a wrong username takes as long as a wrong password.
  const userOk = safeEqual(username, config.dashboardUser);
  const passOk = safeEqual(password, config.dashboardPassword);
  return userOk && passOk;
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  if (req.session?.authenticated) {
    next();
    return;
  }
  res.status(401).json({ error: 'Unauthorized', code: 'unauthorized' });
}

export const LOGIN_MAX_FAILURES = 10;
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;

/**
 * Counts failed logins per client address. After LOGIN_MAX_FAILURES failures inside the window,
 * further attempts are refused until the window ends, even with the right password.
 */
export class LoginLimiter {
  private readonly failures = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly maxFailures = LOGIN_MAX_FAILURES,
    private readonly windowMs = LOGIN_WINDOW_MS,
    private readonly now: () => number = Date.now,
  ) {}

  /** Seconds until the client may try again, or 0 if it may try now. */
  retryAfterSeconds(key: string): number {
    const entry = this.failures.get(key);
    if (!entry) return 0;
    const t = this.now();
    if (entry.resetAt <= t) {
      this.failures.delete(key);
      return 0;
    }
    return entry.count >= this.maxFailures ? Math.ceil((entry.resetAt - t) / 1000) : 0;
  }

  recordFailure(key: string): void {
    const t = this.now();
    const entry = this.failures.get(key);
    if (!entry || entry.resetAt <= t) {
      this.failures.set(key, { count: 1, resetAt: t + this.windowMs });
    } else {
      entry.count += 1;
    }
    if (this.failures.size > 10_000) this.prune();
  }

  reset(key: string): void {
    this.failures.delete(key);
  }

  prune(): void {
    const t = this.now();
    for (const [key, entry] of this.failures) {
      if (entry.resetAt <= t) this.failures.delete(key);
    }
  }
}

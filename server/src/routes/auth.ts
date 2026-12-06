import { Router } from 'express';
import { LoginLimiter, requireAuth, validateCredentials } from '../auth.js';

export const SESSION_COOKIE_NAME = 'wa_campaigns.sid';

export const loginLimiter = new LoginLimiter();

export const authRouter = Router();

authRouter.post('/login', (req, res, next) => {
  const key = req.ip || 'unknown';
  const wait = loginLimiter.retryAfterSeconds(key);
  if (wait > 0) {
    res.setHeader('Retry-After', String(wait));
    res.status(429).json({
      error: `Too many failed attempts. Try again in ${Math.ceil(wait / 60)} min.`,
      code: 'too_many_attempts',
      retryAfterSeconds: wait,
    });
    return;
  }

  const username = typeof req.body?.username === 'string' ? req.body.username : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!username || !password) {
    res.status(400).json({ error: 'Username and password are required', code: 'credentials_required' });
    return;
  }
  if (!validateCredentials(username, password)) {
    loginLimiter.recordFailure(key);
    res.status(401).json({ error: 'Invalid credentials', code: 'invalid_credentials' });
    return;
  }

  loginLimiter.reset(key);
  // New session id on login, so an id known before authentication is worthless afterwards.
  req.session.regenerate(err => {
    if (err) {
      next(err);
      return;
    }
    req.session.authenticated = true;
    req.session.username = username;
    req.session.save(saveErr => {
      if (saveErr) {
        next(saveErr);
        return;
      }
      res.json({ ok: true, username });
    });
  });
});

authRouter.post('/logout', (req, res, next) => {
  req.session.destroy(err => {
    if (err) {
      next(err);
      return;
    }
    res.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
    res.json({ ok: true });
  });
});

authRouter.get('/me', requireAuth, (req, res) => {
  res.json({ username: req.session.username });
});

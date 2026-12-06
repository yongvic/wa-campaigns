import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type NextFunction, type Request, type Response } from 'express';
import session from 'express-session';
import { config } from './config.js';
import { AppError } from './errors.js';
import { authRouter, SESSION_COOKIE_NAME } from './routes/auth.js';
import { campaignsRouter } from './routes/campaigns.js';
import { healthRouter, settingsRouter } from './routes/health.js';
import { optOutsRouter, phonesRouter } from './routes/phones.js';
import { whatsappRouter } from './routes/whatsapp.js';
import { SqliteSessionStore } from './sessionStore.js';

const here = path.dirname(fileURLToPath(import.meta.url));

const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

function securityHeaders(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader('Content-Security-Policy', CONTENT_SECURITY_POLICY);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  if (config.cookieSecure) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  }
  next();
}

function findStaticDir(): string | undefined {
  const candidates = [
    config.staticDir,
    path.resolve(here, '../../dashboard/dist'),
    path.resolve(process.cwd(), 'dashboard/dist'),
  ].filter(Boolean) as string[];
  // Absolute, because res.sendFile refuses a relative path (STATIC_DIR=../dashboard/dist).
  return candidates.map(dir => path.resolve(dir)).find(dir => fs.existsSync(path.join(dir, 'index.html')));
}

export function createApp(): { app: express.Express; sessionStore: SqliteSessionStore } {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);
  app.use(securityHeaders);

  const sessionStore = new SqliteSessionStore();
  const api = express.Router();
  api.use(express.json({ limit: '2mb' }));
  api.use(
    session({
      name: SESSION_COOKIE_NAME,
      secret: config.sessionSecret,
      store: sessionStore,
      resave: false,
      saveUninitialized: false,
      rolling: true,
      cookie: {
        httpOnly: true,
        sameSite: 'lax',
        secure: config.cookieSecure,
        maxAge: 7 * 24 * 60 * 60 * 1000,
      },
    }),
  );
  api.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  api.use('/health', healthRouter);
  api.use('/auth', authRouter);
  api.use('/config', settingsRouter);
  api.use('/whatsapp', whatsappRouter);
  api.use('/campaigns', campaignsRouter);
  api.use('/phones', phonesRouter);
  api.use('/opt-outs', optOutsRouter);
  api.use((_req, res) => {
    res.status(404).json({ error: 'Not found', code: 'not_found' });
  });
  app.use('/api', api);

  const staticDir = findStaticDir();
  if (staticDir) {
    app.use(
      express.static(staticDir, {
        index: false,
        setHeaders(res, filePath) {
          // Vite puts a content hash in every asset name: safe to cache for a year.
          if (filePath.includes(`${path.sep}assets${path.sep}`)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          }
        },
      }),
    );
    app.get(/^(?!\/api(\/|$)).*/, (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(staticDir, 'index.html'));
    });
  }

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) {
      res.status(err.status).json({ error: err.message, code: err.code, ...(err.details ?? {}) });
      return;
    }
    const type = (err as { type?: string; status?: number }).type;
    if (type === 'entity.parse.failed') {
      res.status(400).json({ error: 'Malformed JSON', code: 'invalid_json' });
      return;
    }
    if (type === 'entity.too.large') {
      res.status(413).json({ error: 'Request too large', code: 'request_too_large' });
      return;
    }
    console.error('[server] unexpected error', err);
    res.status(500).json({ error: 'Internal server error', code: 'internal' });
  });

  return { app, sessionStore };
}

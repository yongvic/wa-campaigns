import session from 'express-session';
import { getDb } from './db.js';

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

function expiresAt(sess: session.SessionData): number {
  const expires = sess.cookie?.expires;
  if (expires) return new Date(expires).getTime();
  const maxAge = sess.cookie?.maxAge;
  return Date.now() + (typeof maxAge === 'number' ? maxAge : DEFAULT_TTL_MS);
}

/** Sessions stored in the app's SQLite database, so logins survive restarts and deploys. */
export class SqliteSessionStore extends session.Store {
  private readonly cleanupTimer: NodeJS.Timeout;

  constructor() {
    super();
    this.cleanupTimer = setInterval(() => this.prune(), 60 * 60 * 1000);
    this.cleanupTimer.unref();
    this.prune();
  }

  prune(): void {
    try {
      getDb().prepare(`DELETE FROM sessions WHERE expires <= ?`).run(Date.now());
    } catch (err) {
      console.error('[session] cleanup failed', err);
    }
  }

  close(): void {
    clearInterval(this.cleanupTimer);
  }

  override get(sid: string, callback: (err: unknown, session?: session.SessionData | null) => void): void {
    try {
      const row = getDb()
        .prepare(`SELECT sess, expires FROM sessions WHERE sid = ?`)
        .get(sid) as { sess: string; expires: number } | undefined;
      if (!row || row.expires <= Date.now()) {
        callback(null, null);
        return;
      }
      callback(null, JSON.parse(row.sess) as session.SessionData);
    } catch (err) {
      callback(err);
    }
  }

  override set(sid: string, sess: session.SessionData, callback?: (err?: unknown) => void): void {
    try {
      getDb()
        .prepare(
          `INSERT INTO sessions (sid, sess, expires) VALUES (?, ?, ?)
           ON CONFLICT(sid) DO UPDATE SET sess = excluded.sess, expires = excluded.expires`,
        )
        .run(sid, JSON.stringify(sess), expiresAt(sess));
      callback?.();
    } catch (err) {
      callback?.(err);
    }
  }

  override destroy(sid: string, callback?: (err?: unknown) => void): void {
    try {
      getDb().prepare(`DELETE FROM sessions WHERE sid = ?`).run(sid);
      callback?.();
    } catch (err) {
      callback?.(err);
    }
  }

  override touch(sid: string, sess: session.SessionData, callback?: (err?: unknown) => void): void {
    try {
      getDb().prepare(`UPDATE sessions SET expires = ? WHERE sid = ?`).run(expiresAt(sess), sid);
      callback?.();
    } catch (err) {
      callback?.(err);
    }
  }
}

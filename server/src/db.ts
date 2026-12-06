import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { config } from './config.js';

export const CAMPAIGN_STATUSES = ['queued', 'running', 'paused', 'completed', 'cancelled'] as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

export const PAUSE_REASONS = ['user', 'whatsapp_disconnected', 'daily_limit'] as const;
export type PauseReason = (typeof PAUSE_REASONS)[number];

export const RECIPIENT_STATUSES = [
  'pending',
  'checking',
  'sending',
  'sent',
  'failed',
  'skipped',
  'cancelled',
] as const;
export type RecipientStatus = (typeof RECIPIENT_STATUSES)[number];

/**
 * Why a recipient ended up failed or skipped. Only `check_failed` and `send_failed` are retried by
 * "retry failures": the others either cannot succeed or might deliver the message twice.
 */
export const RECIPIENT_ERROR_CODES = [
  'not_on_whatsapp',
  'opted_out',
  'check_failed',
  'send_failed',
  'send_uncertain',
  'interrupted',
  'partial',
] as const;
export type RecipientErrorCode = (typeof RECIPIENT_ERROR_CODES)[number];
export const RETRYABLE_ERROR_CODES: readonly RecipientErrorCode[] = ['check_failed', 'send_failed'];

export type MediaKind = 'image' | 'video' | 'file';

/**
 * Where the text goes when a campaign has files: as the caption of the first file, or as a
 * separate message sent before or after the files.
 */
export const TEXT_POSITIONS = ['caption', 'before', 'after'] as const;
export type TextPosition = (typeof TEXT_POSITIONS)[number];

export interface CampaignRow {
  id: string;
  message: string;
  status: CampaignStatus;
  pause_reason: PauseReason | null;
  delay_min_ms: number;
  delay_max_ms: number;
  text_position: TextPosition;
  total: number;
  sent: number;
  failed: number;
  skipped: number;
  cancelled: number;
  pending: number;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface RecipientRow {
  id: number;
  campaign_id: string;
  phone: string;
  status: RecipientStatus;
  error_code: RecipientErrorCode | null;
  error: string | null;
  attempts: number;
  created_at: string;
  updated_at: string;
  sent_at: string | null;
}

export interface CampaignMediaRow {
  id: number;
  campaign_id: string;
  position: number;
  kind: MediaKind;
  path: string;
  name: string;
  mime: string | null;
  size: number;
}

let db: Database.Database | undefined;

export function getDb(): Database.Database {
  if (!db) throw new Error('Database not initialized');
  return db;
}

export function nowIso(): string {
  return new Date().toISOString();
}

const list = (values: readonly string[]) => values.map(v => `'${v}'`).join(', ');

/**
 * Ordered schema migrations; PRAGMA user_version stores how many have run.
 * Never edit a migration that has shipped: append a new one instead.
 */
const MIGRATIONS: Array<(database: Database.Database) => void> = [
  // 1 — the original schema (before versioning). Fresh databases go through it too, so every
  // installation reaches migration 2 from the same starting point.
  database => {
    database.exec(`
      CREATE TABLE IF NOT EXISTS campaigns (
        id TEXT PRIMARY KEY,
        message TEXT NOT NULL,
        status TEXT NOT NULL,
        delay_min_ms INTEGER NOT NULL,
        delay_max_ms INTEGER NOT NULL,
        total INTEGER NOT NULL DEFAULT 0,
        sent INTEGER NOT NULL DEFAULT 0,
        failed INTEGER NOT NULL DEFAULT 0,
        skipped INTEGER NOT NULL DEFAULT 0,
        pending INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT
      );
      CREATE TABLE IF NOT EXISTS recipients (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        campaign_id TEXT NOT NULL,
        phone TEXT NOT NULL,
        status TEXT NOT NULL,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        sent_at TEXT,
        FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS campaign_media (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        campaign_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        kind TEXT NOT NULL,
        path TEXT NOT NULL,
        name TEXT NOT NULL,
        mime TEXT,
        size INTEGER NOT NULL,
        FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
      );
    `);
    const cols = new Set(
      (database.prepare(`PRAGMA table_info(campaigns)`).all() as Array<{ name: string }>).map(c => c.name),
    );
    for (const [name, type] of [
      ['media_kind', 'TEXT'],
      ['media_path', 'TEXT'],
      ['media_name', 'TEXT'],
      ['media_mime', 'TEXT'],
      ['media_size', 'INTEGER'],
    ] as const) {
      if (!cols.has(name)) database.exec(`ALTER TABLE campaigns ADD COLUMN ${name} ${type}`);
    }
  },

  // 2 — strict statuses, one media model, recipient error codes, pause, opt-outs, sessions.
  database => {
    database.exec(`
      CREATE TABLE campaigns_v2 (
        id TEXT PRIMARY KEY,
        message TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN (${list(CAMPAIGN_STATUSES)})),
        pause_reason TEXT CHECK (pause_reason IS NULL OR pause_reason IN (${list(PAUSE_REASONS)})),
        delay_min_ms INTEGER NOT NULL CHECK (delay_min_ms >= 0),
        delay_max_ms INTEGER NOT NULL CHECK (delay_max_ms >= delay_min_ms),
        total INTEGER NOT NULL DEFAULT 0,
        sent INTEGER NOT NULL DEFAULT 0,
        failed INTEGER NOT NULL DEFAULT 0,
        skipped INTEGER NOT NULL DEFAULT 0,
        cancelled INTEGER NOT NULL DEFAULT 0,
        pending INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT
      );
      INSERT INTO campaigns_v2 (
        id, message, status, pause_reason, delay_min_ms, delay_max_ms,
        created_at, updated_at, started_at, finished_at
      )
      SELECT
        id, message,
        CASE WHEN status IN (${list(CAMPAIGN_STATUSES)}) THEN status ELSE 'completed' END,
        NULL,
        MAX(delay_min_ms, 0),
        MAX(delay_max_ms, delay_min_ms, 0),
        created_at, updated_at, started_at,
        CASE WHEN status IN ('queued', 'running') THEN NULL ELSE COALESCE(finished_at, updated_at) END
      FROM campaigns;

      CREATE TABLE recipients_v2 (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        campaign_id TEXT NOT NULL REFERENCES campaigns_v2(id) ON DELETE CASCADE,
        phone TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN (${list(RECIPIENT_STATUSES)})),
        error_code TEXT CHECK (error_code IS NULL OR error_code IN (${list(RECIPIENT_ERROR_CODES)})),
        error TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        sent_at TEXT,
        UNIQUE (campaign_id, phone)
      );
      INSERT OR IGNORE INTO recipients_v2 (
        id, campaign_id, phone, status, error_code, error, created_at, updated_at, sent_at
      )
      SELECT
        id, campaign_id, phone,
        CASE
          WHEN status = 'failed' AND error = 'cancelled' THEN 'cancelled'
          WHEN status IN (${list(RECIPIENT_STATUSES)}) THEN status
          ELSE 'failed'
        END,
        CASE
          WHEN status = 'failed' AND error = 'cancelled' THEN NULL
          WHEN status = 'skipped' THEN 'not_on_whatsapp'
          WHEN status = 'failed' THEN 'send_failed'
          ELSE NULL
        END,
        CASE WHEN status = 'failed' AND error = 'cancelled' THEN NULL ELSE error END,
        created_at, updated_at, sent_at
      FROM recipients
      WHERE campaign_id IN (SELECT id FROM campaigns_v2);

      CREATE TABLE campaign_media_v2 (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        campaign_id TEXT NOT NULL REFERENCES campaigns_v2(id) ON DELETE CASCADE,
        position INTEGER NOT NULL CHECK (position >= 0),
        kind TEXT NOT NULL CHECK (kind IN ('image', 'video', 'file')),
        path TEXT NOT NULL,
        name TEXT NOT NULL,
        mime TEXT,
        size INTEGER NOT NULL CHECK (size >= 0),
        UNIQUE (campaign_id, position)
      );
      INSERT OR IGNORE INTO campaign_media_v2 (campaign_id, position, kind, path, name, mime, size)
      SELECT campaign_id, position,
             CASE WHEN kind IN ('image', 'video', 'file') THEN kind ELSE 'file' END,
             path, name, mime, size
      FROM campaign_media
      WHERE campaign_id IN (SELECT id FROM campaigns_v2)
      ORDER BY campaign_id, position, id;
      -- Single-file campaigns used to live in campaigns.media_*: move them to the one media table.
      INSERT OR IGNORE INTO campaign_media_v2 (campaign_id, position, kind, path, name, mime, size)
      SELECT id, 0,
             CASE WHEN media_kind IN ('image', 'video', 'file') THEN media_kind ELSE 'file' END,
             media_path, COALESCE(media_name, 'media'), media_mime, COALESCE(media_size, 0)
      FROM campaigns
      WHERE media_path IS NOT NULL
        AND id NOT IN (SELECT DISTINCT campaign_id FROM campaign_media);

      DROP TABLE recipients;
      DROP TABLE campaign_media;
      DROP TABLE campaigns;
      ALTER TABLE campaigns_v2 RENAME TO campaigns;
      ALTER TABLE recipients_v2 RENAME TO recipients;
      ALTER TABLE campaign_media_v2 RENAME TO campaign_media;

      CREATE INDEX idx_campaigns_status_created ON campaigns(status, created_at);
      CREATE INDEX idx_campaigns_created ON campaigns(created_at);
      CREATE INDEX idx_recipients_campaign_status ON recipients(campaign_id, status, id);
      CREATE INDEX idx_recipients_sent_at ON recipients(status, sent_at);
      CREATE INDEX idx_campaign_media_campaign ON campaign_media(campaign_id, position);

      CREATE TABLE opt_outs (
        phone TEXT PRIMARY KEY,
        created_at TEXT NOT NULL
      );

      CREATE TABLE sessions (
        sid TEXT PRIMARY KEY,
        sess TEXT NOT NULL,
        expires INTEGER NOT NULL
      );
      CREATE INDEX idx_sessions_expires ON sessions(expires);
    `);
    const ids = database.prepare(`SELECT id FROM campaigns`).all() as Array<{ id: string }>;
    for (const { id } of ids) recountCampaign(id, database);
  },

  // 3: choice of the text position when a campaign has files.
  database => {
    database.exec(
      `ALTER TABLE campaigns ADD COLUMN text_position TEXT NOT NULL DEFAULT 'caption'
         CHECK (text_position IN ('caption', 'before', 'after'))`,
    );
  },
];

export const SCHEMA_VERSION = MIGRATIONS.length;

function migrate(database: Database.Database): void {
  const current = database.pragma('user_version', { simple: true }) as number;
  if (current > MIGRATIONS.length) {
    throw new Error(
      `Database schema version ${current} is newer than this build (${MIGRATIONS.length}). Refusing to start.`,
    );
  }
  if (current === MIGRATIONS.length) return;

  // Table rebuilds need foreign keys off; they are checked explicitly before commit.
  database.pragma('foreign_keys = OFF');
  try {
    for (let version = current; version < MIGRATIONS.length; version += 1) {
      database.transaction(() => {
        MIGRATIONS[version](database);
        const broken = database.prepare(`PRAGMA foreign_key_check`).all();
        if (broken.length > 0) {
          throw new Error(`Migration ${version + 1} left ${broken.length} broken foreign key(s)`);
        }
        database.pragma(`user_version = ${version + 1}`);
      })();
      console.log(`[db] migrated schema to version ${version + 1}`);
    }
  } finally {
    database.pragma('foreign_keys = ON');
  }
}

/** Opens (and migrates) the database. `file` defaults to DATA_DIR/campaigns.sqlite. */
export function initDb(file?: string): Database.Database {
  if (db) return db;
  let target = file;
  if (!target) {
    fs.mkdirSync(config.dataDir, { recursive: true });
    target = path.join(config.dataDir, 'campaigns.sqlite');
  }
  const database = new Database(target);
  database.pragma('journal_mode = WAL');
  database.pragma('busy_timeout = 5000');
  database.pragma('synchronous = NORMAL');
  migrate(database);
  database.pragma('foreign_keys = ON');
  db = database;
  return db;
}

export function closeDb(): void {
  if (db) {
    db.close();
    db = undefined;
  }
}

/** Recomputes the denormalized counters of a campaign from its recipients. */
export function recountCampaign(campaignId: string, database: Database.Database = getDb()): void {
  database
    .prepare(
      `UPDATE campaigns SET
         total = (SELECT COUNT(*) FROM recipients WHERE campaign_id = @id),
         sent = (SELECT COUNT(*) FROM recipients WHERE campaign_id = @id AND status = 'sent'),
         failed = (SELECT COUNT(*) FROM recipients WHERE campaign_id = @id AND status = 'failed'),
         skipped = (SELECT COUNT(*) FROM recipients WHERE campaign_id = @id AND status = 'skipped'),
         cancelled = (SELECT COUNT(*) FROM recipients WHERE campaign_id = @id AND status = 'cancelled'),
         pending = (SELECT COUNT(*) FROM recipients
                    WHERE campaign_id = @id AND status IN ('pending', 'checking', 'sending')),
         updated_at = @ts
       WHERE id = @id`,
    )
    .run({ id: campaignId, ts: nowIso() });
}

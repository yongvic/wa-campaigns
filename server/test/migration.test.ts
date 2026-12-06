import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import Database from 'better-sqlite3';
import { tempDir } from './helpers.js';

process.env.DATA_DIR = tempDir('wa-migration-');
const db = await import('../src/db.js');

/** Builds a database exactly as version 1.0.0 of the app left it. */
function legacyDatabase(file: string): void {
  const d = new Database(file);
  d.exec(`
    CREATE TABLE campaigns (
      id TEXT PRIMARY KEY, message TEXT NOT NULL, status TEXT NOT NULL,
      delay_min_ms INTEGER NOT NULL, delay_max_ms INTEGER NOT NULL,
      total INTEGER NOT NULL DEFAULT 0, sent INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0,
      skipped INTEGER NOT NULL DEFAULT 0, pending INTEGER NOT NULL DEFAULT 0, error TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, started_at TEXT, finished_at TEXT,
      media_kind TEXT, media_path TEXT, media_name TEXT, media_mime TEXT, media_size INTEGER
    );
    CREATE TABLE recipients (
      id INTEGER PRIMARY KEY AUTOINCREMENT, campaign_id TEXT NOT NULL, phone TEXT NOT NULL,
      status TEXT NOT NULL, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, sent_at TEXT,
      FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
    );
    CREATE INDEX idx_recipients_campaign_status ON recipients(campaign_id, status);
    CREATE TABLE campaign_media (
      id INTEGER PRIMARY KEY AUTOINCREMENT, campaign_id TEXT NOT NULL, position INTEGER NOT NULL,
      kind TEXT NOT NULL, path TEXT NOT NULL, name TEXT NOT NULL, mime TEXT, size INTEGER NOT NULL,
      FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
    );
    CREATE INDEX idx_campaign_media_campaign ON campaign_media(campaign_id, position);

    INSERT INTO campaigns VALUES ('video1', 'Promo', 'cancelled', 3000, 10000, 3, 1, 1, 1, 0, NULL,
      '2026-01-01T10:00:00.000Z', '2026-01-01T10:05:00.000Z', '2026-01-01T10:00:01.000Z', '2026-01-01T10:05:00.000Z',
      'video', '/data/media/video1/media.mp4', 'promo.mp4', 'video/mp4', 1234);
    INSERT INTO campaigns VALUES ('photos1', '', 'running', -5000, 0, 2, 0, 0, 0, 2, NULL,
      '2026-01-02T10:00:00.000Z', '2026-01-02T10:00:00.000Z', NULL, NULL,
      'image', NULL, 'a.jpg', 'image/jpeg', 10);
    INSERT INTO campaign_media (campaign_id, position, kind, path, name, mime, size) VALUES
      ('photos1', 0, 'image', '/data/media/photos1/image-0.jpg', 'a.jpg', 'image/jpeg', 10),
      ('photos1', 1, 'image', '/data/media/photos1/image-1.jpg', 'b.jpg', 'image/jpeg', 20);
    INSERT INTO recipients (campaign_id, phone, status, error, created_at, updated_at, sent_at) VALUES
      ('video1', '22890000001', 'sent', NULL, 't', 't', 't'),
      ('video1', '22890000002', 'failed', 'cancelled', 't', 't', NULL),
      ('video1', '22890000003', 'skipped', 'not on WhatsApp', 't', 't', NULL),
      ('photos1', '22890000004', 'sending', NULL, 't', 't', NULL),
      ('photos1', '22890000005', 'failed', 'boom', 't', 't', NULL);
  `);
  d.close();
}

describe('migration from the 1.0 database', () => {
  it('keeps every campaign, maps statuses and moves single files to the media table', () => {
    const file = path.join(process.env.DATA_DIR!, 'legacy.sqlite');
    legacyDatabase(file);
    const d = db.initDb(file);
    assert.equal(d.pragma('user_version', { simple: true }), db.SCHEMA_VERSION);

    const video = d.prepare(`SELECT * FROM campaigns WHERE id = 'video1'`).get() as Record<string, unknown>;
    assert.equal(video.status, 'cancelled');
    assert.equal(video.sent, 1);
    assert.equal(video.cancelled, 1);
    assert.equal(video.skipped, 1);
    assert.equal(video.failed, 0);
    assert.equal('media_path' in video, false);

    const media = d.prepare(`SELECT * FROM campaign_media ORDER BY campaign_id, position`).all() as Array<
      Record<string, unknown>
    >;
    assert.deepEqual(
      media.map(m => [m.campaign_id, m.position, m.kind, m.name]),
      [
        ['photos1', 0, 'image', 'a.jpg'],
        ['photos1', 1, 'image', 'b.jpg'],
        ['video1', 0, 'video', 'promo.mp4'],
      ],
    );

    const codes = d
      .prepare(`SELECT phone, status, error_code FROM recipients ORDER BY phone`)
      .all() as Array<{ phone: string; status: string; error_code: string | null }>;
    assert.deepEqual(
      codes.map(r => [r.status, r.error_code]),
      [
        ['sent', null],
        ['cancelled', null],
        ['skipped', 'not_on_whatsapp'],
        ['sending', null],
        ['failed', 'send_failed'],
      ],
    );

    const photos = d.prepare(`SELECT * FROM campaigns WHERE id = 'photos1'`).get() as Record<string, unknown>;
    assert.equal(photos.delay_min_ms, 0);
    assert.equal(photos.delay_max_ms, 0);
    assert.equal(photos.pending, 1);

    // Constraints now hold.
    assert.throws(() => d.prepare(`UPDATE campaigns SET status = 'nonsense' WHERE id = 'video1'`).run());
    assert.throws(() =>
      d.prepare(`INSERT INTO recipients (campaign_id, phone, status, created_at, updated_at) VALUES ('video1', '22890000001', 'pending', 't', 't')`).run(),
    );
    assert.deepEqual(d.prepare(`PRAGMA foreign_key_check`).all(), []);
    assert.equal(d.pragma('foreign_keys', { simple: true }), 1);

    // Deleting a campaign removes its rows.
    d.prepare(`DELETE FROM campaigns WHERE id = 'video1'`).run();
    assert.equal((d.prepare(`SELECT COUNT(*) AS n FROM recipients WHERE campaign_id = 'video1'`).get() as { n: number }).n, 0);
    db.closeDb();
  });

  it('creates a fresh database and does nothing when opened again', () => {
    const file = path.join(process.env.DATA_DIR!, 'fresh.sqlite');
    db.initDb(file);
    db.closeDb();
    const d = db.initDb(file);
    assert.equal(d.pragma('user_version', { simple: true }), db.SCHEMA_VERSION);
    db.closeDb();
  });
});

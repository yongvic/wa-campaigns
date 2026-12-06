import { nanoid } from 'nanoid';
import { config, MAX_DELAY_MS, MAX_RECIPIENTS_PER_CAMPAIGN, MIN_DELAY_FLOOR_MS } from './config.js';
import {
  getDb,
  nowIso,
  recountCampaign,
  RECIPIENT_STATUSES,
  RETRYABLE_ERROR_CODES,
  type CampaignMediaRow,
  type CampaignRow,
  type MediaKind,
  type PauseReason,
  type RecipientRow,
  type RecipientStatus,
  TEXT_POSITIONS,
  type TextPosition,
} from './db.js';
import { badRequest, conflict, notFound } from './errors.js';
import { inspectUpload, MAX_CAMPAIGN_IMAGES, persistCampaignFile, removeCampaignMedia } from './media.js';
import { normalizePhone, normalizePhoneList } from './phone.js';
import { wakeWorker } from './signals.js';

export const MAX_TEXT_LENGTH = 4096;
/** WhatsApp cuts captions of photos, videos and documents at 1024 characters. */
export const MAX_CAPTION_LENGTH = 1024;

const ACTIVE_STATUSES = `('queued', 'running', 'paused')`;
const RETRYABLE_SQL = `(${RETRYABLE_ERROR_CODES.map(c => `'${c}'`).join(', ')})`;

export interface UploadedFile {
  path: string;
  originalname: string;
  size: number;
}

export interface PublicMedia {
  kind: MediaKind;
  name: string;
  size: number;
}

export interface PublicCampaign {
  id: string;
  message: string;
  status: CampaignRow['status'];
  pauseReason: PauseReason | null;
  delayMinMs: number;
  delayMaxMs: number;
  /** With files: text as caption of the first file, or as its own message before / after them. */
  textPosition: TextPosition;
  counts: {
    total: number;
    sent: number;
    failed: number;
    skipped: number;
    cancelled: number;
    pending: number;
  };
  /** Failed recipients that "retry failures" would send again. */
  retryable: number;
  /** For a waiting campaign: how many campaigns go before it. */
  queuePosition: number | null;
  media: PublicMedia[];
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface PublicRecipient {
  id: number;
  phone: string;
  status: RecipientStatus;
  errorCode: RecipientRow['error_code'];
  error: string | null;
  attempts: number;
  updatedAt: string;
  sentAt: string | null;
}

// ---------------------------------------------------------------------------------------------
// Reads

export function getCampaign(id: string): CampaignRow | undefined {
  return getDb().prepare(`SELECT * FROM campaigns WHERE id = ?`).get(id) as CampaignRow | undefined;
}

function requireCampaign(id: string): CampaignRow {
  const campaign = getCampaign(id);
  if (!campaign) throw notFound('campaign_not_found', 'Campaign not found');
  return campaign;
}

export function listCampaignMedia(campaignId: string): CampaignMediaRow[] {
  return getDb()
    .prepare(`SELECT * FROM campaign_media WHERE campaign_id = ? ORDER BY position ASC`)
    .all(campaignId) as CampaignMediaRow[];
}

function retryableCount(campaignId: string): number {
  return (
    getDb()
      .prepare(
        `SELECT COUNT(*) AS n FROM recipients
         WHERE campaign_id = ? AND status = 'failed' AND error_code IN ${RETRYABLE_SQL}`,
      )
      .get(campaignId) as { n: number }
  ).n;
}

function queuePosition(campaign: CampaignRow): number | null {
  if (campaign.status !== 'queued') return null;
  return (
    getDb()
      .prepare(
        `SELECT COUNT(*) AS n FROM campaigns
         WHERE (status IN ('queued', 'running')
                OR (status = 'paused' AND pause_reason IN ('whatsapp_disconnected', 'daily_limit')))
           AND (created_at < @created OR (created_at = @created AND id < @id))`,
      )
      .get({ created: campaign.created_at, id: campaign.id }) as { n: number }
  ).n;
}

export function toPublicCampaign(row: CampaignRow, media = listCampaignMedia(row.id)): PublicCampaign {
  return {
    id: row.id,
    message: row.message,
    status: row.status,
    pauseReason: row.pause_reason,
    delayMinMs: row.delay_min_ms,
    delayMaxMs: row.delay_max_ms,
    textPosition: row.text_position,
    counts: {
      total: row.total,
      sent: row.sent,
      failed: row.failed,
      skipped: row.skipped,
      cancelled: row.cancelled,
      pending: row.pending,
    },
    retryable: retryableCount(row.id),
    queuePosition: queuePosition(row),
    media: media.map(m => ({ kind: m.kind, name: m.name, size: m.size })),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

export function getPublicCampaign(id: string): PublicCampaign {
  return toPublicCampaign(requireCampaign(id));
}

export function listPublicCampaigns(limit: number, offset: number): { items: PublicCampaign[]; total: number } {
  const db = getDb();
  const rows = db
    .prepare(`SELECT * FROM campaigns ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
    .all(limit, offset) as CampaignRow[];
  const total = (db.prepare(`SELECT COUNT(*) AS n FROM campaigns`).get() as { n: number }).n;
  const media = new Map<string, CampaignMediaRow[]>();
  if (rows.length > 0) {
    const all = db
      .prepare(
        `SELECT * FROM campaign_media WHERE campaign_id IN (${rows.map(() => '?').join(', ')})
         ORDER BY campaign_id, position`,
      )
      .all(...rows.map(r => r.id)) as CampaignMediaRow[];
    for (const m of all) media.set(m.campaign_id, [...(media.get(m.campaign_id) ?? []), m]);
  }
  return { items: rows.map(r => toPublicCampaign(r, media.get(r.id) ?? [])), total };
}

export function hasActiveCampaigns(): boolean {
  return Boolean(getDb().prepare(`SELECT 1 FROM campaigns WHERE status IN ${ACTIVE_STATUSES} LIMIT 1`).get());
}

export function listRecipients(
  campaignId: string,
  opts: { status?: string; limit: number; offset: number },
): { items: PublicRecipient[]; total: number } {
  requireCampaign(campaignId);
  let status: RecipientStatus | 'pending_any' | undefined;
  if (opts.status && opts.status !== 'all') {
    if (opts.status === 'pending') status = 'pending_any';
    else if ((RECIPIENT_STATUSES as readonly string[]).includes(opts.status)) status = opts.status as RecipientStatus;
    else throw badRequest('invalid_status_filter', `Unknown status filter: ${opts.status}`);
  }
  const where =
    status === 'pending_any'
      ? `campaign_id = @id AND status IN ('pending', 'checking', 'sending')`
      : status
        ? `campaign_id = @id AND status = @status`
        : `campaign_id = @id`;
  const db = getDb();
  const rows = db
    .prepare(`SELECT * FROM recipients WHERE ${where} ORDER BY id ASC LIMIT @limit OFFSET @offset`)
    .all({ id: campaignId, status, limit: opts.limit, offset: opts.offset }) as RecipientRow[];
  const total = (db.prepare(`SELECT COUNT(*) AS n FROM recipients WHERE ${where}`).get({ id: campaignId, status }) as {
    n: number;
  }).n;
  return {
    items: rows.map(r => ({
      id: r.id,
      phone: r.phone,
      status: r.status,
      errorCode: r.error_code,
      error: r.error,
      attempts: r.attempts,
      updatedAt: r.updated_at,
      sentAt: r.sent_at,
    })),
    total,
  };
}

function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value);
  // A cell starting with = + - @ is run as a formula by spreadsheets.
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\n\r;]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** CSV of every recipient, UTF-8 with BOM so Excel opens accents correctly. */
export function recipientsCsv(campaignId: string): string {
  requireCampaign(campaignId);
  const rows = getDb()
    .prepare(`SELECT * FROM recipients WHERE campaign_id = ? ORDER BY id ASC`)
    .all(campaignId) as RecipientRow[];
  const lines = [['phone', 'status', 'error_code', 'error', 'attempts', 'sent_at', 'updated_at'].join(',')];
  for (const r of rows) {
    lines.push(
      [`+${r.phone}`, r.status, r.error_code, r.error, r.attempts, r.sent_at, r.updated_at].map(csvCell).join(','),
    );
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

// ---------------------------------------------------------------------------------------------
// Creation

function parseDelay(value: unknown, name: string): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : NaN;
  if (!Number.isInteger(n) || n < MIN_DELAY_FLOOR_MS || n > MAX_DELAY_MS) {
    throw badRequest('invalid_delay', `${name} must be a whole number of milliseconds between ${MIN_DELAY_FLOOR_MS} and ${MAX_DELAY_MS}`, {
      min: MIN_DELAY_FLOOR_MS,
      max: MAX_DELAY_MS,
    });
  }
  return n;
}

export function isOptedOut(phone: string): boolean {
  return Boolean(getDb().prepare(`SELECT 1 FROM opt_outs WHERE phone = ?`).get(phone));
}

export function createCampaign(input: {
  message: unknown;
  phones: unknown[];
  files: UploadedFile[];
  delayMinMs?: unknown;
  delayMaxMs?: unknown;
  textPosition?: unknown;
}): PublicCampaign {
  const message = typeof input.message === 'string' ? input.message.replace(/\r\n/g, '\n').trim() : '';

  // Attachments: one file of any allowed kind, or 2 to 10 photos.
  const inspected = input.files.map(file => ({ file, info: inspectUpload(file.path, file.originalname, file.size) }));
  if (inspected.length > MAX_CAMPAIGN_IMAGES) {
    throw badRequest('too_many_files', `At most ${MAX_CAMPAIGN_IMAGES} photos per campaign`, { max: MAX_CAMPAIGN_IMAGES });
  }
  if (inspected.length > 1 && inspected.some(item => item.info.kind !== 'image')) {
    throw badRequest('only_photos_together', 'Only photos can be attached together');
  }
  if (inspected.length === 0 && !message) {
    throw badRequest('message_required', 'Write a message or attach a file');
  }
  let textPosition: TextPosition = 'caption';
  if (input.textPosition !== undefined && input.textPosition !== '') {
    if (!(TEXT_POSITIONS as readonly unknown[]).includes(input.textPosition)) {
      throw badRequest('invalid_text_position', 'textPosition must be caption, before or after');
    }
    textPosition = input.textPosition as TextPosition;
  }
  // Without files, or without text, there is only one message: the position means nothing.
  if (inspected.length === 0 || !message) textPosition = 'caption';
  // A caption is cut by WhatsApp at 1024 characters; a separate text message is not.
  const maxLength = inspected.length > 0 && textPosition === 'caption' ? MAX_CAPTION_LENGTH : MAX_TEXT_LENGTH;
  if (message.length > maxLength) {
    throw badRequest('message_too_long', `Message too long (max ${maxLength} characters)`, { max: maxLength });
  }

  const { valid, invalid } = normalizePhoneList(input.phones, config.defaultCountry);
  if (invalid.length > 0) {
    throw badRequest('invalid_numbers', `${invalid.length} invalid phone number(s)`, {
      count: invalid.length,
      sample: invalid.slice(0, 20),
    });
  }
  if (valid.length === 0) throw badRequest('numbers_required', 'Add at least one phone number');
  if (valid.length > MAX_RECIPIENTS_PER_CAMPAIGN) {
    throw badRequest('too_many_numbers', `At most ${MAX_RECIPIENTS_PER_CAMPAIGN} numbers per campaign`, {
      max: MAX_RECIPIENTS_PER_CAMPAIGN,
    });
  }

  const delayMin = parseDelay(input.delayMinMs, 'delayMinMs') ?? config.campaignDelayMinMs;
  const delayMax = parseDelay(input.delayMaxMs, 'delayMaxMs') ?? Math.max(config.campaignDelayMaxMs, delayMin);
  if (delayMax < delayMin) {
    throw badRequest('invalid_delay', 'delayMaxMs must be greater than or equal to delayMinMs');
  }

  const id = nanoid(12);
  const ts = nowIso();
  const db = getDb();
  try {
    const stored = inspected.map((item, index) => ({
      path: persistCampaignFile(id, item.file.path, index, item.info.ext),
      name: item.file.originalname.slice(0, 200),
      kind: item.info.kind,
      mime: item.info.mime,
      size: item.file.size,
    }));

    db.transaction(() => {
      db.prepare(
        `INSERT INTO campaigns (id, message, status, delay_min_ms, delay_max_ms, text_position, created_at, updated_at)
         VALUES (?, ?, 'queued', ?, ?, ?, ?, ?)`,
      ).run(id, message, delayMin, delayMax, textPosition, ts, ts);

      const insertMedia = db.prepare(
        `INSERT INTO campaign_media (campaign_id, position, kind, path, name, mime, size) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      stored.forEach((m, index) => insertMedia.run(id, index, m.kind, m.path, m.name, m.mime, m.size));

      const optedOut = db.prepare(`SELECT 1 FROM opt_outs WHERE phone = ?`);
      const insertRecipient = db.prepare(
        `INSERT INTO recipients (campaign_id, phone, status, error_code, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (const phone of valid) {
        const out = Boolean(optedOut.get(phone));
        insertRecipient.run(id, phone, out ? 'skipped' : 'pending', out ? 'opted_out' : null, ts, ts);
      }
      recountCampaign(id, db);
    })();
  } catch (err) {
    removeCampaignMedia(id);
    throw err;
  }

  wakeWorker();
  return getPublicCampaign(id);
}

// ---------------------------------------------------------------------------------------------
// Actions

export function cancelCampaign(id: string): PublicCampaign {
  const campaign = requireCampaign(id);
  if (campaign.status === 'cancelled') return toPublicCampaign(campaign);
  if (campaign.status === 'completed') throw conflict('campaign_finished', 'Campaign is already finished');
  const db = getDb();
  const ts = nowIso();
  db.transaction(() => {
    db.prepare(
      `UPDATE campaigns SET status = 'cancelled', pause_reason = NULL, finished_at = ?, updated_at = ?
       WHERE id = ? AND status IN ${ACTIVE_STATUSES}`,
    ).run(ts, ts, id);
    // A recipient already in 'sending' is in flight: the worker records what really happened.
    db.prepare(
      `UPDATE recipients SET status = 'cancelled', updated_at = ?
       WHERE campaign_id = ? AND status IN ('pending', 'checking')`,
    ).run(ts, id);
    recountCampaign(id, db);
  })();
  wakeWorker();
  return getPublicCampaign(id);
}

export function pauseCampaign(id: string): PublicCampaign {
  const campaign = requireCampaign(id);
  if (campaign.status === 'paused' && campaign.pause_reason === 'user') return toPublicCampaign(campaign);
  if (!['queued', 'running', 'paused'].includes(campaign.status)) {
    throw conflict('campaign_not_active', 'Only a waiting or running campaign can be paused');
  }
  getDb()
    .prepare(
      `UPDATE campaigns SET status = 'paused', pause_reason = 'user', updated_at = ?
       WHERE id = ? AND status IN ${ACTIVE_STATUSES}`,
    )
    .run(nowIso(), id);
  wakeWorker();
  return getPublicCampaign(id);
}

export function resumeCampaign(id: string): PublicCampaign {
  const campaign = requireCampaign(id);
  if (campaign.status !== 'paused') throw conflict('campaign_not_paused', 'Campaign is not paused');
  getDb()
    .prepare(
      `UPDATE campaigns SET status = 'queued', pause_reason = NULL, updated_at = ? WHERE id = ? AND status = 'paused'`,
    )
    .run(nowIso(), id);
  wakeWorker();
  return getPublicCampaign(id);
}

/** Sends again to recipients that failed for a reason worth retrying. */
export function retryFailures(id: string): PublicCampaign {
  requireCampaign(id);
  const db = getDb();
  const ts = nowIso();
  const changed = db.transaction(() => {
    const result = db
      .prepare(
        `UPDATE recipients SET status = 'pending', error_code = NULL, error = NULL, attempts = 0, updated_at = ?
         WHERE campaign_id = ? AND status = 'failed' AND error_code IN ${RETRYABLE_SQL}`,
      )
      .run(ts, id);
    if (result.changes > 0) {
      db.prepare(
        `UPDATE campaigns SET status = 'queued', pause_reason = NULL, finished_at = NULL, updated_at = ?
         WHERE id = ? AND status IN ('completed', 'cancelled')`,
      ).run(ts, id);
      recountCampaign(id, db);
    }
    return result.changes;
  })();
  if (changed === 0) throw conflict('nothing_to_retry', 'No failed recipient can be retried');
  wakeWorker();
  return getPublicCampaign(id);
}

export function deleteCampaign(id: string): void {
  const campaign = requireCampaign(id);
  if (campaign.status !== 'completed' && campaign.status !== 'cancelled') {
    throw conflict('campaign_active', 'Cancel the campaign before deleting it');
  }
  const db = getDb();
  const sending = db.prepare(`SELECT 1 FROM recipients WHERE campaign_id = ? AND status = 'sending'`).get(id);
  if (sending) throw conflict('campaign_busy', 'A message is being sent; try again in a moment');
  db.prepare(`DELETE FROM campaigns WHERE id = ?`).run(id);
  removeCampaignMedia(id);
}

// ---------------------------------------------------------------------------------------------
// Opt-outs (people who asked not to receive messages)

export function listOptOuts(opts: { q?: string; limit: number; offset: number }): {
  items: Array<{ phone: string; createdAt: string }>;
  total: number;
} {
  const q = (opts.q ?? '').replace(/\D/g, '');
  const where = q ? `WHERE phone LIKE @q` : '';
  const db = getDb();
  const rows = db
    .prepare(`SELECT phone, created_at FROM opt_outs ${where} ORDER BY created_at DESC, phone LIMIT @limit OFFSET @offset`)
    .all({ q: `%${q}%`, limit: opts.limit, offset: opts.offset }) as Array<{ phone: string; created_at: string }>;
  const total = (db.prepare(`SELECT COUNT(*) AS n FROM opt_outs ${where}`).get({ q: `%${q}%` }) as { n: number }).n;
  return { items: rows.map(r => ({ phone: r.phone, createdAt: r.created_at })), total };
}

export function addOptOuts(lines: unknown[]): { added: number; already: number; invalid: string[] } {
  const { valid, invalid } = normalizePhoneList(lines, config.defaultCountry);
  if (valid.length === 0 && invalid.length === 0) throw badRequest('numbers_required', 'Add at least one phone number');
  const db = getDb();
  const ts = nowIso();
  let added = 0;
  db.transaction(() => {
    const insert = db.prepare(`INSERT OR IGNORE INTO opt_outs (phone, created_at) VALUES (?, ?)`);
    const skipPending = db.prepare(
      `UPDATE recipients SET status = 'skipped', error_code = 'opted_out', error = NULL, updated_at = ?
       WHERE phone = ? AND status = 'pending'`,
    );
    const touched = new Set<string>();
    for (const phone of valid) {
      added += insert.run(phone, ts).changes;
      for (const row of db
        .prepare(`SELECT DISTINCT campaign_id FROM recipients WHERE phone = ? AND status = 'pending'`)
        .all(phone) as Array<{ campaign_id: string }>) {
        touched.add(row.campaign_id);
      }
      skipPending.run(ts, phone);
    }
    for (const campaignId of touched) recountCampaign(campaignId, db);
  })();
  return { added, already: valid.length - added, invalid };
}

export function removeOptOut(raw: string): void {
  const phone = normalizePhone(raw, config.defaultCountry) ?? raw.replace(/\D/g, '');
  const result = getDb().prepare(`DELETE FROM opt_outs WHERE phone = ?`).run(phone);
  if (result.changes === 0) throw notFound('opt_out_not_found', 'This number is not in the exclusion list');
}

// ---------------------------------------------------------------------------------------------
// Startup recovery

/**
 * After a crash or restart. A recipient caught in 'checking' got nothing yet and goes back to the
 * queue. One caught in 'sending' may already have the message: it is marked failed/interrupted and
 * NOT sent again, so nobody receives a campaign twice.
 */
export function recoverInterruptedWork(): { requeued: number; interrupted: number } {
  const db = getDb();
  const ts = nowIso();
  return db.transaction(() => {
    const affected = db
      .prepare(`SELECT DISTINCT campaign_id FROM recipients WHERE status IN ('checking', 'sending')`)
      .all() as Array<{ campaign_id: string }>;
    const requeued = db
      .prepare(`UPDATE recipients SET status = 'pending', updated_at = ? WHERE status = 'checking'`)
      .run(ts).changes;
    const interrupted = db
      .prepare(
        `UPDATE recipients SET status = 'failed', error_code = 'interrupted',
           error = 'Server stopped during sending: delivery unknown, not sent again', updated_at = ?
         WHERE status = 'sending'`,
      )
      .run(ts).changes;
    for (const { campaign_id } of affected) recountCampaign(campaign_id, db);
    return { requeued, interrupted };
  })();
}

import fs from 'node:fs';
import { config } from './config.js';
import { getCampaign, isOptedOut, listCampaignMedia } from './campaigns.js';
import {
  getDb,
  nowIso,
  recountCampaign,
  type CampaignMediaRow,
  type CampaignRow,
  type PauseReason,
  type RecipientErrorCode,
  type RecipientRow,
  type RecipientStatus,
} from './db.js';
import { checkUser, GowaError, isWhatsAppReady, sendMediaMessage, sendTextMessage } from './gowa.js';
import { waitForWake, wakeWorker } from './signals.js';

/** Pause between two photos sent to the same person. */
export const IMAGE_SEND_GAP_MS = 800;
/** A number check that fails for a passing reason is tried this many times in total. */
export const MAX_CHECK_ATTEMPTS = 3;

/** Waiting times of the loop. Tests shorten them. */
export const workerTiming = {
  idleMs: 30_000,
  pausedPollMs: 15_000,
  errorBackoffMs: 5_000,
};

type LoopState = 'stopped' | 'running' | 'stopping';
let state: LoopState = 'stopped';
let loopPromise: Promise<void> | null = null;
let stopController = new AbortController();

function stoppableSleep(ms: number): Promise<void> {
  const signal = stopController.signal;
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise(resolve => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done);
  });
}

function randomDelay(minMs: number, maxMs: number): number {
  const lo = Math.min(minMs, maxMs);
  const hi = Math.max(minMs, maxMs);
  return lo + Math.floor(Math.random() * (hi - lo + 1));
}

function errorText(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return text.slice(0, 500);
}

// ---------------------------------------------------------------------------------------------
// State transitions. Each one is a compare-and-set on the current status, so a cancel or pause
// made from the API at the same moment always wins over the worker.

/** The campaign the worker should look at: oldest active one, user-paused ones excepted. */
export function pickCampaign(): CampaignRow | undefined {
  return getDb()
    .prepare(
      `SELECT * FROM campaigns
       WHERE status IN ('queued', 'running')
          OR (status = 'paused' AND pause_reason IN ('whatsapp_disconnected', 'daily_limit'))
       ORDER BY created_at ASC, id ASC
       LIMIT 1`,
    )
    .get() as CampaignRow | undefined;
}

function markRunning(id: string): void {
  const ts = nowIso();
  getDb()
    .prepare(
      `UPDATE campaigns SET status = 'running', started_at = COALESCE(started_at, ?), updated_at = ?
       WHERE id = ? AND status = 'queued'`,
    )
    .run(ts, ts, id);
}

function systemPause(id: string, reason: Exclude<PauseReason, 'user'>): void {
  getDb()
    .prepare(`UPDATE campaigns SET status = 'paused', pause_reason = ?, updated_at = ? WHERE id = ? AND status = 'running'`)
    .run(reason, nowIso(), id);
  console.log(`[worker] campaign ${id} paused: ${reason}`);
}

function systemResume(id: string, reason: Exclude<PauseReason, 'user'>): void {
  getDb()
    .prepare(
      `UPDATE campaigns SET status = 'running', pause_reason = NULL, updated_at = ?
       WHERE id = ? AND status = 'paused' AND pause_reason = ?`,
    )
    .run(nowIso(), id, reason);
  console.log(`[worker] campaign ${id} resumed after ${reason}`);
}

function completeIfDone(id: string): void {
  const db = getDb();
  const ts = nowIso();
  db.transaction(() => {
    const open = db
      .prepare(`SELECT 1 FROM recipients WHERE campaign_id = ? AND status IN ('pending', 'checking', 'sending') LIMIT 1`)
      .get(id);
    if (open) return;
    recountCampaign(id, db);
    db.prepare(
      `UPDATE campaigns SET status = 'completed', pause_reason = NULL, finished_at = ?, updated_at = ?
       WHERE id = ? AND status = 'running'`,
    ).run(ts, ts, id);
  })();
}

/** Takes the next pending recipient of a running campaign (pending → checking). */
function claimNextRecipient(campaignId: string): RecipientRow | undefined {
  return getDb()
    .prepare(
      `UPDATE recipients SET status = 'checking', updated_at = @ts
       WHERE id = (SELECT id FROM recipients WHERE campaign_id = @id AND status = 'pending' ORDER BY id LIMIT 1)
         AND EXISTS (SELECT 1 FROM campaigns WHERE id = @id AND status = 'running')
       RETURNING *`,
    )
    .get({ id: campaignId, ts: nowIso() }) as RecipientRow | undefined;
}

/** checking → sending, only while the campaign still runs. */
function startSending(recipientId: number, campaignId: string): boolean {
  return (
    getDb()
      .prepare(
        `UPDATE recipients SET status = 'sending', updated_at = ?
         WHERE id = ? AND status = 'checking'
           AND EXISTS (SELECT 1 FROM campaigns WHERE id = ? AND status = 'running')`,
      )
      .run(nowIso(), recipientId, campaignId).changes === 1
  );
}

function finish(
  recipient: RecipientRow,
  from: RecipientStatus,
  to: RecipientStatus,
  fields: { errorCode?: RecipientErrorCode | null; error?: string | null; attempts?: number; sentAt?: string } = {},
): boolean {
  const changed =
    getDb()
      .prepare(
        `UPDATE recipients
         SET status = @to, error_code = @errorCode, error = @error, attempts = @attempts,
             sent_at = COALESCE(@sentAt, sent_at), updated_at = @ts
         WHERE id = @id AND status = @from`,
      )
      .run({
        to,
        from,
        id: recipient.id,
        errorCode: fields.errorCode ?? null,
        error: fields.error ?? null,
        attempts: fields.attempts ?? recipient.attempts,
        sentAt: fields.sentAt ?? null,
        ts: nowIso(),
      }).changes === 1;
  recountCampaign(recipient.campaign_id);
  return changed;
}

/** Messages marked sent over the last 24 hours, for CAMPAIGN_DAILY_LIMIT. */
export function sentInLast24h(): number {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  return (
    getDb().prepare(`SELECT COUNT(*) AS n FROM recipients WHERE status = 'sent' AND sent_at > ?`).get(since) as {
      n: number;
    }
  ).n;
}

function dailyLimitReached(): boolean {
  return config.dailyLimit > 0 && sentInLast24h() >= config.dailyLimit;
}

// ---------------------------------------------------------------------------------------------
// One recipient

type Outcome = 'done' | 'paused' | 'stopped';

async function processRecipient(campaign: CampaignRow, recipient: RecipientRow): Promise<Outcome> {
  if (isOptedOut(recipient.phone)) {
    finish(recipient, 'checking', 'skipped', { errorCode: 'opted_out' });
    return 'done';
  }

  let onWhatsApp: boolean;
  try {
    onWhatsApp = await checkUser(recipient.phone);
  } catch (err) {
    return handleCheckFailure(campaign, recipient, err);
  }
  if (!onWhatsApp) {
    finish(recipient, 'checking', 'skipped', { errorCode: 'not_on_whatsapp' });
    return 'done';
  }
  if (isOptedOut(recipient.phone)) {
    finish(recipient, 'checking', 'skipped', { errorCode: 'opted_out' });
    return 'done';
  }

  if (!startSending(recipient.id, campaign.id)) {
    // Paused or cancelled during the check. Cancel already moved the recipient to 'cancelled';
    // after a pause it goes back to the queue. Nothing was sent.
    finish(recipient, 'checking', 'pending');
    return 'stopped';
  }

  // Message and media are read again: they are what the campaign holds now.
  const fresh = getCampaign(campaign.id) ?? campaign;
  const media = listCampaignMedia(campaign.id);
  const missing = media.find(m => !fs.existsSync(m.path));
  if (missing) {
    finish(recipient, 'sending', 'failed', {
      errorCode: 'send_failed',
      error: `Attachment missing on the server: ${missing.name}`,
    });
    return 'done';
  }

  const steps = sendSteps(recipient.phone, fresh, media);
  let delivered = 0;
  try {
    for (const [index, step] of steps.entries()) {
      if (index > 0) await new Promise(resolve => setTimeout(resolve, IMAGE_SEND_GAP_MS));
      await step();
      delivered += 1;
    }
  } catch (err) {
    return handleSendFailure(campaign, recipient, err, delivered, steps.length);
  }

  finish(recipient, 'sending', 'sent', { sentAt: nowIso() });
  return 'done';
}

/**
 * The WhatsApp messages one recipient receives, in order. With files, the text is either the
 * caption of the first file, or its own message before or after all the files.
 */
export function sendSteps(
  phone: string,
  campaign: Pick<CampaignRow, 'message' | 'text_position'>,
  media: CampaignMediaRow[],
): Array<() => Promise<void>> {
  const text = campaign.message;
  if (media.length === 0) return [() => sendTextMessage(phone, text)];
  const withCaption = campaign.text_position === 'caption' && text !== '';
  const files = media.map((item, index) => () =>
    sendMediaMessage({
      kind: item.kind,
      phone,
      filePath: item.path,
      filename: item.name,
      mime: item.mime || 'application/octet-stream',
      caption: withCaption && index === 0 ? text : undefined,
    }),
  );
  if (!text || withCaption) return files;
  const textStep = () => sendTextMessage(phone, text);
  return campaign.text_position === 'before' ? [textStep, ...files] : [...files, textStep];
}

async function handleCheckFailure(campaign: CampaignRow, recipient: RecipientRow, err: unknown): Promise<Outcome> {
  // A check sends nothing, so it is always safe to try it again.
  if (!(await isWhatsAppReady())) {
    finish(recipient, 'checking', 'pending', { error: errorText(err) });
    systemPause(campaign.id, 'whatsapp_disconnected');
    return 'paused';
  }
  const attempts = recipient.attempts + 1;
  const passing =
    !(err instanceof GowaError) || err.status >= 500 || err.status === 408 || err.status === 429;
  if (passing && attempts < MAX_CHECK_ATTEMPTS) {
    finish(recipient, 'checking', 'pending', { attempts, error: errorText(err) });
  } else {
    finish(recipient, 'checking', 'failed', { attempts, errorCode: 'check_failed', error: errorText(err) });
  }
  return 'done';
}

async function handleSendFailure(
  campaign: CampaignRow,
  recipient: RecipientRow,
  err: unknown,
  delivered: number,
  parts: number,
): Promise<Outcome> {
  // Never re-queued automatically: the message may have arrived even though the call failed.
  // "Retry failures" lets the user decide for send_failed.
  if (delivered > 0) {
    finish(recipient, 'sending', 'failed', {
      errorCode: 'partial',
      error: `${delivered}/${parts} messages sent, then: ${errorText(err)}`,
    });
  } else if (err instanceof GowaError) {
    finish(recipient, 'sending', 'failed', { errorCode: 'send_failed', error: errorText(err) });
  } else {
    finish(recipient, 'sending', 'failed', {
      errorCode: 'send_uncertain',
      error: `No answer from WhatsApp: delivery unknown (${errorText(err)})`,
    });
  }
  if (!(await isWhatsAppReady())) {
    systemPause(campaign.id, 'whatsapp_disconnected');
    return 'paused';
  }
  return 'done';
}

// ---------------------------------------------------------------------------------------------
// Loop

async function tick(): Promise<void> {
  const campaign = pickCampaign();
  if (!campaign) {
    await waitForWake(workerTiming.idleMs);
    return;
  }

  if (campaign.status === 'paused') {
    if (campaign.pause_reason === 'whatsapp_disconnected' && (await isWhatsAppReady())) {
      systemResume(campaign.id, 'whatsapp_disconnected');
    } else if (campaign.pause_reason === 'daily_limit' && !dailyLimitReached()) {
      systemResume(campaign.id, 'daily_limit');
    } else {
      await waitForWake(workerTiming.pausedPollMs);
    }
    return;
  }

  if (campaign.status === 'queued') markRunning(campaign.id);

  if (!(await isWhatsAppReady())) {
    systemPause(campaign.id, 'whatsapp_disconnected');
    return;
  }
  if (dailyLimitReached()) {
    systemPause(campaign.id, 'daily_limit');
    return;
  }

  const recipient = claimNextRecipient(campaign.id);
  if (!recipient) {
    completeIfDone(campaign.id);
    return;
  }
  recountCampaign(campaign.id);

  const outcome = await processRecipient(campaign, recipient);
  if (outcome !== 'done') return;
  await stoppableSleep(randomDelay(campaign.delay_min_ms, campaign.delay_max_ms));
}

async function loop(): Promise<void> {
  while (state === 'running') {
    try {
      await tick();
    } catch (err) {
      // Never let one failure stop all sending: log, wait, carry on.
      console.error('[worker] iteration failed', err);
      await stoppableSleep(workerTiming.errorBackoffMs);
    }
  }
}

export function startWorker(): void {
  if (state !== 'stopped') return;
  state = 'running';
  stopController = new AbortController();
  loopPromise = loop().finally(() => {
    state = 'stopped';
    loopPromise = null;
  });
}

/**
 * Lets the message being sent finish, then stops. Resolves when the loop has exited or after
 * `timeoutMs`, whichever comes first.
 */
export async function stopWorker(timeoutMs = 190_000): Promise<void> {
  if (!loopPromise) return;
  state = 'stopping';
  stopController.abort();
  wakeWorker();
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    loopPromise,
    new Promise<void>(resolve => {
      timer = setTimeout(resolve, timeoutMs);
    }),
  ]);
  if (timer) clearTimeout(timer);
}

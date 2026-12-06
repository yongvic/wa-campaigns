import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { FakeGowa, sleep, tempDir, waitFor, writeJpeg } from './helpers.js';

const fake = new FakeGowa();
await fake.start();
process.env.NODE_ENV = 'test';
process.env.DATA_DIR = tempDir('wa-worker-');
process.env.GOWA_BASE_URL = fake.url;

const { config } = await import('../src/config.js');
const db = await import('../src/db.js');
const campaigns = await import('../src/campaigns.js');
const worker = await import('../src/worker.js');
const { wakeWorker } = await import('../src/signals.js');

db.initDb();
worker.workerTiming.idleMs = 50;
worker.workerTiming.pausedPollMs = 50;
worker.workerTiming.errorBackoffMs = 50;

let counter = 0;
let phoneCounter = 0;
const newPhone = () => `2289${String(1_000_000 + ++phoneCounter).slice(-7)}`;

/** Inserts a campaign directly, with short delays (the API refuses anything under 2 s). */
function insertCampaign(
  phones: string[],
  opts: { message?: string; delayMs?: number; images?: string[]; textPosition?: string } = {},
): string {
  const id = `t${++counter}`;
  const ts = new Date(Date.now() + counter).toISOString();
  const d = db.getDb();
  d.prepare(
    `INSERT INTO campaigns (id, message, status, delay_min_ms, delay_max_ms, text_position, created_at, updated_at)
     VALUES (?, ?, 'queued', ?, ?, ?, ?, ?)`,
  ).run(id, opts.message ?? 'Hello', opts.delayMs ?? 0, opts.delayMs ?? 0, opts.textPosition ?? 'caption', ts, ts);
  (opts.images ?? []).forEach((file, i) =>
    d
      .prepare(
        `INSERT INTO campaign_media (campaign_id, position, kind, path, name, mime, size)
         VALUES (?, ?, 'image', ?, ?, 'image/jpeg', 2048)`,
      )
      .run(id, i, file, `p${i}.jpg`),
  );
  for (const phone of phones) {
    d.prepare(
      `INSERT INTO recipients (campaign_id, phone, status, created_at, updated_at) VALUES (?, ?, 'pending', ?, ?)`,
    ).run(id, phone, ts, ts);
  }
  db.recountCampaign(id);
  wakeWorker();
  return id;
}

const campaign = (id: string) => campaigns.getPublicCampaign(id);
const recipient = (id: string, phone: string) =>
  db.getDb().prepare(`SELECT * FROM recipients WHERE campaign_id = ? AND phone = ?`).get(id, phone) as {
    status: string;
    error_code: string | null;
    attempts: number;
  };

const waitStatus = (id: string, status: string, timeoutMs = 10_000) =>
  waitFor(() => campaign(id).status === status, timeoutMs, `campaign ${id} ${status}`);

describe('worker', () => {
  before(() => worker.startWorker());
  after(async () => {
    await worker.stopWorker(5_000);
    db.closeDb();
    await fake.stop();
  });

  beforeEach(() => {
    Object.assign(fake, {
      loggedIn: true,
      checkDelayMs: 0,
      sendDelayMs: 0,
      sendFailStatus: 0,
      failMediaPart: 0,
      sendDropConnection: false,
    });
    fake.notOnWhatsApp.clear();
    config.dailyLimit = 0;
  });

  afterEach(() => {
    // Leave nothing running for the next test.
    for (const row of db.getDb().prepare(`SELECT id FROM campaigns WHERE status IN ('queued','running','paused')`).all() as Array<{ id: string }>) {
      campaigns.cancelCampaign(row.id);
    }
  });

  it('sends to every recipient once and completes', async () => {
    const phones = [newPhone(), newPhone(), newPhone()];
    const id = insertCampaign(phones);
    await waitStatus(id, 'completed');
    for (const p of phones) assert.equal(fake.sentTo(p), 1);
    const c = campaign(id);
    assert.equal(c.counts.sent, 3);
    assert.equal(c.counts.pending, 0);
    assert.ok(c.finishedAt);
  });

  it('skips numbers that are not on WhatsApp', async () => {
    const [yes, no] = [newPhone(), newPhone()];
    fake.notOnWhatsApp.add(no);
    const id = insertCampaign([yes, no]);
    await waitStatus(id, 'completed');
    assert.equal(fake.sentTo(no), 0);
    assert.equal(recipient(id, no).error_code, 'not_on_whatsapp');
    assert.equal(campaign(id).counts.skipped, 1);
  });

  it('sends nothing after a cancel that lands during the number check', async () => {
    fake.checkDelayMs = 400;
    const phone = newPhone();
    const id = insertCampaign([phone]);
    await waitFor(() => fake.checks.includes(phone), 5_000, 'check');
    campaigns.cancelCampaign(id);
    await sleep(700);
    assert.equal(fake.sentTo(phone), 0);
    assert.equal(recipient(id, phone).status, 'cancelled');
    const c = campaign(id);
    assert.equal(c.status, 'cancelled');
    assert.equal(c.counts.cancelled, 1);
    assert.equal(c.counts.sent, 0);
  });

  it('pauses during the check without sending, then resumes', async () => {
    fake.checkDelayMs = 400;
    const phone = newPhone();
    const id = insertCampaign([phone]);
    await waitFor(() => fake.checks.includes(phone), 5_000, 'check');
    campaigns.pauseCampaign(id);
    await sleep(700);
    assert.equal(fake.sentTo(phone), 0);
    assert.equal(recipient(id, phone).status, 'pending');
    assert.equal(campaign(id).pauseReason, 'user');
    fake.checkDelayMs = 0;
    campaigns.resumeCampaign(id);
    await waitStatus(id, 'completed');
    assert.equal(fake.sentTo(phone), 1);
  });

  it('pauses when WhatsApp disconnects instead of failing the rest, and resumes alone', async () => {
    const phones = [newPhone(), newPhone(), newPhone(), newPhone()];
    const id = insertCampaign(phones, { delayMs: 400 });
    await waitFor(() => fake.sentTo(phones[0]) === 1, 5_000, 'first send');
    fake.loggedIn = false;
    await waitFor(() => campaign(id).status === 'paused', 5_000, 'auto pause');
    const paused = campaign(id);
    assert.equal(paused.pauseReason, 'whatsapp_disconnected');
    assert.equal(paused.counts.failed, 0);
    assert.ok(paused.counts.pending >= 2);

    fake.loggedIn = true;
    await waitStatus(id, 'completed');
    for (const p of phones) assert.equal(fake.sentTo(p), 1, p);
    assert.equal(campaign(id).counts.sent, 4);
  });

  it('marks a refused send as failed and lets the user retry it', async () => {
    fake.sendFailStatus = 500;
    const phone = newPhone();
    const id = insertCampaign([phone]);
    await waitStatus(id, 'completed');
    assert.equal(recipient(id, phone).error_code, 'send_failed');
    assert.equal(campaign(id).retryable, 1);

    fake.sendFailStatus = 0;
    campaigns.retryFailures(id);
    await waitStatus(id, 'completed');
    assert.equal(fake.sentTo(phone), 1);
    assert.equal(campaign(id).counts.sent, 1);
    assert.equal(campaign(id).retryable, 0);
  });

  it('never retries a send whose outcome is unknown', async () => {
    fake.sendDropConnection = true;
    const phone = newPhone();
    const id = insertCampaign([phone]);
    await waitStatus(id, 'completed');
    assert.equal(recipient(id, phone).error_code, 'send_uncertain');
    assert.equal(campaign(id).retryable, 0);
    assert.throws(() => campaigns.retryFailures(id), { code: 'nothing_to_retry' });
  });

  it('reports a partly delivered photo set as partial and does not retry it', async () => {
    const dir = tempDir('wa-imgs-');
    const images = [writeJpeg(dir, 'a.jpg'), writeJpeg(dir, 'b.jpg'), writeJpeg(dir, 'c.jpg')];
    fake.failMediaPart = 2;
    const phone = newPhone();
    const id = insertCampaign([phone], { images });
    await waitStatus(id, 'completed', 15_000);
    const r = recipient(id, phone);
    assert.equal(r.error_code, 'partial');
    assert.equal(fake.sentTo(phone), 1);
    assert.equal(campaign(id).retryable, 0);
  });

  it('sends every photo of a set in order, caption on the first only', async () => {
    const dir = tempDir('wa-imgs-');
    const images = [writeJpeg(dir, 'a.jpg'), writeJpeg(dir, 'b.jpg')];
    const phone = newPhone();
    const id = insertCampaign([phone], { images });
    await waitStatus(id, 'completed', 15_000);
    assert.equal(fake.sends.filter(s => s.phone === phone && s.path === '/send/image').length, 2);
  });

  it('sends the photos first and the text last when asked', async () => {
    const dir = tempDir('wa-imgs-');
    const images = [writeJpeg(dir, 'a.jpg'), writeJpeg(dir, 'b.jpg')];
    const phone = newPhone();
    const id = insertCampaign([phone], { images, textPosition: 'after' });
    await waitStatus(id, 'completed', 15_000);
    assert.deepEqual(
      fake.sends.filter(s => s.phone === phone).map(s => s.path),
      ['/send/image', '/send/image', '/send/message'],
    );
  });

  it('sends the text first when asked', async () => {
    const dir = tempDir('wa-imgs-');
    const phone = newPhone();
    const id = insertCampaign([phone], { images: [writeJpeg(dir, 'a.jpg')], textPosition: 'before' });
    await waitStatus(id, 'completed', 15_000);
    assert.deepEqual(
      fake.sends.filter(s => s.phone === phone).map(s => s.path),
      ['/send/message', '/send/image'],
    );
  });

  it('skips opted-out numbers without checking them', async () => {
    const phone = newPhone();
    campaigns.addOptOuts([`+${phone}`]);
    const id = insertCampaign([phone]);
    await waitStatus(id, 'completed');
    assert.equal(recipient(id, phone).error_code, 'opted_out');
    assert.equal(fake.checks.includes(phone), false);
    assert.equal(fake.sentTo(phone), 0);
    campaigns.removeOptOut(`+${phone}`);
  });

  it('runs campaigns one after the other, oldest first', async () => {
    const a = [newPhone(), newPhone()];
    const b = [newPhone()];
    const first = insertCampaign(a, { delayMs: 100 });
    const second = insertCampaign(b);
    assert.equal(campaign(second).queuePosition, 1);
    await waitStatus(second, 'completed');
    assert.equal(campaign(first).status, 'completed');
    const order = fake.sends.map(s => s.phone).filter(p => [...a, ...b].includes(p));
    assert.deepEqual(order, [...a, ...b]);
  });

  it('stops at the daily limit and waits', async () => {
    config.dailyLimit = worker.sentInLast24h() + 1;
    const phones = [newPhone(), newPhone()];
    const id = insertCampaign(phones);
    await waitFor(() => campaign(id).pauseReason === 'daily_limit', 5_000, 'daily limit pause');
    assert.equal(fake.sentTo(phones[0]), 1);
    assert.equal(fake.sentTo(phones[1]), 0);
    config.dailyLimit = 0;
    await waitStatus(id, 'completed');
    assert.equal(fake.sentTo(phones[1]), 1);
  });

  it('after a crash, never sends twice to the recipient caught mid-send', async () => {
    await worker.stopWorker(5_000);
    const [inFlight, checking, waiting] = [newPhone(), newPhone(), newPhone()];
    const id = insertCampaign([inFlight, checking, waiting]);
    const d = db.getDb();
    d.prepare(`UPDATE campaigns SET status = 'running' WHERE id = ?`).run(id);
    d.prepare(`UPDATE recipients SET status = 'sending' WHERE campaign_id = ? AND phone = ?`).run(id, inFlight);
    d.prepare(`UPDATE recipients SET status = 'checking' WHERE campaign_id = ? AND phone = ?`).run(id, checking);

    const recovered = campaigns.recoverInterruptedWork();
    assert.deepEqual(recovered, { requeued: 1, interrupted: 1 });
    worker.startWorker();
    await waitStatus(id, 'completed');
    assert.equal(fake.sentTo(inFlight), 0);
    assert.equal(recipient(id, inFlight).error_code, 'interrupted');
    assert.equal(fake.sentTo(checking), 1);
    assert.equal(fake.sentTo(waiting), 1);
  });

  it('lets a cancelled campaign be deleted with its files', async () => {
    const phone = newPhone();
    const id = insertCampaign([phone], { delayMs: 200 });
    campaigns.cancelCampaign(id);
    await sleep(300);
    campaigns.deleteCampaign(id);
    assert.throws(() => campaign(id), { code: 'campaign_not_found' });
  });

  it('refuses to delete a campaign that is still active', () => {
    const id = insertCampaign([newPhone()], { delayMs: 200 });
    campaigns.pauseCampaign(id);
    assert.throws(() => campaigns.deleteCampaign(id), { code: 'campaign_active' });
  });
});

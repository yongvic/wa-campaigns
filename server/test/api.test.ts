import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { FakeGowa, tempDir, writeJpeg } from './helpers.js';

const fake = new FakeGowa();
await fake.start();
const dataDir = tempDir('wa-api-');
process.env.NODE_ENV = 'test';
process.env.DATA_DIR = dataDir;
process.env.GOWA_BASE_URL = fake.url;
process.env.DASHBOARD_USER = 'owner';
process.env.DASHBOARD_PASSWORD = 'right-password';
process.env.DEFAULT_COUNTRY = 'TG';

const db = await import('../src/db.js');
const { createApp } = await import('../src/app.js');
const { loginLimiter } = await import('../src/routes/auth.js');

db.initDb();
const { app, sessionStore } = createApp();
let server: Server;
let base = '';
let cookie = '';

async function call(method: string, url: string, body?: unknown, extra: RequestInit = {}) {
  const headers = new Headers(extra.headers);
  if (cookie) headers.set('cookie', cookie);
  let payload: BodyInit | undefined;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) {
    headers.set('content-type', 'application/json');
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${base}${url}`, { method, headers, body: payload, redirect: 'manual' });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    /* not JSON */
  }
  return { res, text, json };
}

async function login(password = 'right-password') {
  cookie = '';
  const r = await call('POST', '/api/auth/login', { username: 'owner', password });
  const set = r.res.headers.get('set-cookie');
  if (set) cookie = set.split(';')[0];
  return r;
}

const tmpFiles = () => fs.readdirSync(path.join(dataDir, 'tmp'));

describe('HTTP API', () => {
  before(async () => {
    server = app.listen(0);
    await new Promise(r => server.once('listening', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => {
    server.closeAllConnections();
    await new Promise(r => server.close(r));
    sessionStore.close();
    db.closeDb();
    await fake.stop();
  });

  it('answers the public health check and sets security headers', async () => {
    const { res, json } = await call('GET', '/api/health');
    assert.equal(res.status, 200);
    assert.deepEqual(json, { status: 'ok' });
    assert.match(res.headers.get('content-security-policy') ?? '', /default-src 'self'/);
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.equal(res.headers.get('x-powered-by'), null);
  });

  it('refuses every business route without a session', async () => {
    for (const url of ['/api/campaigns', '/api/config', '/api/whatsapp/status', '/api/opt-outs']) {
      const { res, json } = await call('GET', url);
      assert.equal(res.status, 401, url);
      assert.equal(json.code, 'unauthorized');
    }
  });

  it('logs in, keeps the session in the database, and logs out with the right cookie', async () => {
    const r = await login();
    assert.equal(r.res.status, 200);
    assert.match(cookie, /^wa_campaigns\.sid=/);
    const count = (db.getDb().prepare(`SELECT COUNT(*) AS n FROM sessions`).get() as { n: number }).n;
    assert.ok(count >= 1);
    assert.equal((await call('GET', '/api/auth/me')).res.status, 200);

    const out = await call('POST', '/api/auth/logout');
    assert.match(out.res.headers.get('set-cookie') ?? '', /^wa_campaigns\.sid=;/);
    assert.equal((await call('GET', '/api/auth/me')).res.status, 401);
  });

  it('locks login after 10 failures, even with the right password', async () => {
    loginLimiter.reset('::ffff:127.0.0.1');
    loginLimiter.reset('127.0.0.1');
    for (let i = 0; i < 10; i += 1) assert.equal((await login('wrong')).res.status, 401);
    const blocked = await login();
    assert.equal(blocked.res.status, 429);
    assert.equal(blocked.json.code, 'too_many_attempts');
    assert.ok(Number(blocked.res.headers.get('retry-after')) > 0);
    loginLimiter.reset('::ffff:127.0.0.1');
    loginLimiter.reset('127.0.0.1');
    assert.equal((await login()).res.status, 200);
  });

  it('exposes the settings the dashboard needs', async () => {
    const { json } = await call('GET', '/api/config');
    assert.equal(json.defaultCountry, 'TG');
    assert.equal(json.maxImages, 10);
    assert.ok(Array.isArray((json.extensions as Record<string, unknown>).file));
  });

  it('previews a pasted list without sending anything', async () => {
    const { json } = await call('POST', '/api/phones/normalize', { lines: ['90 12 34 56', 'hello', '+22890123456'] });
    assert.deepEqual(json.valid, ['22890123456']);
    assert.deepEqual(json.invalid, ['hello']);
    assert.equal(json.duplicates, 1);
    assert.equal(fake.checks.length, 0);
  });

  it('rejects bad delays, bad numbers and empty messages with a clear code', async () => {
    const cases: Array<[unknown, string]> = [
      [{ message: 'Hi', phones: ['90123456'], delayMinMs: 'abc' }, 'invalid_delay'],
      [{ message: 'Hi', phones: ['90123456'], delayMinMs: 0 }, 'invalid_delay'],
      [{ message: 'Hi', phones: ['90123456'], delayMinMs: 5000, delayMaxMs: 3000 }, 'invalid_delay'],
      [{ message: 'Hi', phones: ['90123456', 'nope'] }, 'invalid_numbers'],
      [{ message: 'Hi', phones: [] }, 'numbers_required'],
      [{ message: '   ', phones: ['90123456'] }, 'message_required'],
      [{ message: 'x'.repeat(4097), phones: ['90123456'] }, 'message_too_long'],
    ];
    for (const [body, code] of cases) {
      const { res, json } = await call('POST', '/api/campaigns', body);
      assert.equal(res.status, 400, code);
      assert.equal(json.code, code);
    }
  });

  it('creates a text campaign and lists it', async () => {
    const { res, json } = await call('POST', '/api/campaigns', { message: 'Bonjour', phones: ['90 12 34 56', '70123456'] });
    assert.equal(res.status, 201);
    assert.equal((json.counts as { total: number }).total, 2);
    const list = await call('GET', '/api/campaigns?limit=5');
    assert.equal((list.json.items as unknown[]).length >= 1, true);
    const recipients = await call('GET', `/api/campaigns/${json.id}/recipients?status=pending`);
    assert.equal(recipients.json.total, 2);
    assert.equal((await call('GET', `/api/campaigns/${json.id}/recipients?status=bogus`)).res.status, 400);
  });

  it('accepts a real photo with a non-ASCII name and cleans its temp file', async () => {
    const dir = tempDir('wa-upload-');
    const form = new FormData();
    form.set('message', 'Légende');
    form.set('phones', JSON.stringify(['90123456']));
    form.append('media', new Blob([fs.readFileSync(writeJpeg(dir))], { type: 'image/jpeg' }), 'café.jpg');
    const { res, json } = await call('POST', '/api/campaigns', form);
    assert.equal(res.status, 201, JSON.stringify(json));
    assert.deepEqual(json.media, [{ kind: 'image', name: 'café.jpg', size: 2048 }]);
    assert.deepEqual(tmpFiles(), []);
  });

  it('refuses a disguised file and leaves no temp file behind', async () => {
    const form = new FormData();
    form.set('message', 'x');
    form.set('phones', JSON.stringify(['90123456']));
    form.append('media', new Blob(['<html>hi</html>'], { type: 'application/pdf' }), 'invoice.pdf');
    const { res, json } = await call('POST', '/api/campaigns', form);
    assert.equal(res.status, 400);
    assert.equal(json.code, 'file_content_mismatch');
    assert.deepEqual(tmpFiles(), []);
  });

  it('refuses a long caption on a photo', async () => {
    const dir = tempDir('wa-upload-');
    const form = new FormData();
    form.set('message', 'x'.repeat(1025));
    form.set('phones', JSON.stringify(['90123456']));
    form.append('media', new Blob([fs.readFileSync(writeJpeg(dir))]), 'p.jpg');
    const { json } = await call('POST', '/api/campaigns', form);
    assert.equal(json.code, 'message_too_long');
    assert.deepEqual(tmpFiles(), []);
  });

  it('accepts a long text sent after the photo, and refuses an unknown position', async () => {
    const dir = tempDir('wa-upload-');
    const make = (position: string) => {
      const form = new FormData();
      form.set('message', 'x'.repeat(2000));
      form.set('phones', JSON.stringify(['90123456']));
      form.set('textPosition', position);
      form.append('media', new Blob([fs.readFileSync(writeJpeg(dir))]), 'p.jpg');
      return form;
    };
    const ok = await call('POST', '/api/campaigns', make('after'));
    assert.equal(ok.res.status, 201, JSON.stringify(ok.json));
    assert.equal(ok.json.textPosition, 'after');
    const bad = await call('POST', '/api/campaigns', make('sideways'));
    assert.equal(bad.json.code, 'invalid_text_position');
    assert.deepEqual(tmpFiles(), []);
  });

  it('exports recipients as CSV, protected against spreadsheet formulas', async () => {
    const created = await call('POST', '/api/campaigns', { message: 'Hi', phones: ['90123456'] });
    db.getDb()
      .prepare(`UPDATE recipients SET status = 'failed', error_code = 'send_failed', error = '=HYPERLINK("x")' WHERE campaign_id = ?`)
      .run(created.json.id);
    const res = await fetch(`${base}/api/campaigns/${created.json.id}/recipients.csv`, { headers: { cookie } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-disposition') ?? '', /attachment/);
    const bytes = Buffer.from(await res.arrayBuffer());
    // UTF-8 BOM first, so Excel reads accents correctly (fetch's text() would hide it).
    assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
    const text = bytes.subarray(3).toString('utf8');
    assert.ok(text.startsWith('phone,status'));
    assert.ok(text.includes(`"'=HYPERLINK(""x"")"`));
  });

  it('manages the exclusion list and applies it to waiting recipients', async () => {
    const created = await call('POST', '/api/campaigns', { message: 'Hi', phones: ['91000001'] });
    const added = await call('POST', '/api/opt-outs', { phones: ['91 00 00 01', 'junk'] });
    assert.equal(added.json.added, 1);
    assert.deepEqual(added.json.invalid, ['junk']);
    const after = await call('GET', `/api/campaigns/${created.json.id}`);
    assert.equal((after.json.counts as { skipped: number }).skipped, 1);
    const listed = await call('GET', '/api/opt-outs?q=9100');
    assert.equal(listed.json.total, 1);
    assert.equal((await call('DELETE', '/api/opt-outs/+22891000001')).res.status, 204);
    assert.equal((await call('DELETE', '/api/opt-outs/+22891000001')).res.status, 404);
  });

  it('returns JSON errors without internal details', async () => {
    assert.equal((await call('GET', '/api/nothing-here')).json.code, 'not_found');
    assert.equal((await call('GET', '/api/campaigns/unknown')).json.code, 'campaign_not_found');
    const bad = await fetch(`${base}/api/campaigns`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: '{not json',
    });
    assert.equal(bad.status, 400);
    assert.equal(((await bad.json()) as { code: string }).code, 'invalid_json');
  });

  it('reports GOWA trouble as 502, never as a dashboard logout', async () => {
    fake.loggedIn = true;
    const url = fake.url;
    await fake.stop();
    const { res, json } = await call('GET', '/api/whatsapp/status');
    assert.equal(res.status, 502);
    assert.equal(json.code, 'whatsapp_unavailable');
    assert.equal(typeof url, 'string');
    await fake.start();
  });
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { tempDir, writeJpeg } from './helpers.js';

process.env.DATA_DIR = tempDir('wa-units-');

const { normalizePhone, normalizePhoneList } = await import('../src/phone.js');
const { loadConfig } = await import('../src/config.js');
const { inspectUpload } = await import('../src/media.js');
const { LoginLimiter } = await import('../src/auth.js');
const { parseContacts } = await import('../src/gowa.js');

describe('normalizePhone', () => {
  it('adds the default country to local numbers', () => {
    assert.equal(normalizePhone('90 12 34 56', 'TG'), '22890123456');
    assert.equal(normalizePhone('06 12 34 56 78', 'FR'), '33612345678');
  });

  it('keeps international numbers, with + or 00', () => {
    assert.equal(normalizePhone('+228 90 12 34 56', 'FR'), '22890123456');
    assert.equal(normalizePhone('0033612345678', 'TG'), '33612345678');
    assert.equal(normalizePhone('+1 (415) 555-2671'), '14155552671');
  });

  it('reads numbers as international when no default country is set', () => {
    assert.equal(normalizePhone('33612345678'), '33612345678');
    assert.equal(normalizePhone('22890123456'), '22890123456');
  });

  it('recognises a number that already starts with the default country code', () => {
    assert.equal(normalizePhone('22890123456', 'TG'), '22890123456');
  });

  it('refuses things that are not phone numbers', () => {
    for (const bad of ['', 'abc', '12', '=cmd()', '+228 12', '06 12 34 56 78 ext 5', 'x'.repeat(50)]) {
      assert.equal(normalizePhone(bad, 'TG'), null, bad);
    }
  });

  it('reports invalid lines and duplicates in a list', () => {
    const result = normalizePhoneList(['90123456', '+22890123456', 'hello', ' ', '70123456'], 'TG');
    assert.deepEqual(result.valid, ['22890123456', '22870123456']);
    assert.deepEqual(result.invalid, ['hello']);
    assert.equal(result.duplicates, 1);
  });
});

describe('loadConfig', () => {
  const strong = {
    NODE_ENV: 'production',
    DASHBOARD_USER: 'owner',
    DASHBOARD_PASSWORD: 'a-very-long-password',
    SESSION_SECRET: 'x'.repeat(64),
    GOWA_BASIC_AUTH: 'gowa:another-long-secret',
  };

  it('accepts a correct production setup', () => {
    const { errors } = loadConfig(strong);
    assert.deepEqual(errors, []);
  });

  it('refuses to run in production with missing or example secrets', () => {
    const { errors } = loadConfig({ NODE_ENV: 'production' });
    assert.ok(errors.some(e => e.includes('DASHBOARD_PASSWORD')));
    assert.ok(errors.some(e => e.includes('SESSION_SECRET')));
    assert.ok(errors.some(e => e.includes('GOWA_BASIC_AUTH')));
    assert.ok(errors.some(e => e.includes('DASHBOARD_USER')));

    const example = loadConfig({
      ...strong,
      DASHBOARD_PASSWORD: 'change-me-strong-password',
      SESSION_SECRET: 'replace-with-long-random-string',
    });
    assert.ok(example.errors.some(e => e.includes('DASHBOARD_PASSWORD')));
    assert.ok(example.errors.some(e => e.includes('SESSION_SECRET')));
  });

  it('treats an empty password line as missing, never as "changeme"', () => {
    const { errors, config } = loadConfig({ ...strong, DASHBOARD_PASSWORD: '' });
    assert.ok(errors.some(e => e.includes('DASHBOARD_PASSWORD')));
    assert.notEqual(config.dashboardPassword, 'changeme');
  });

  it('only allows development defaults outside production, with a warning', () => {
    const { errors, warnings, config } = loadConfig({});
    assert.deepEqual(errors, []);
    assert.equal(config.dashboardPassword, 'changeme');
    assert.ok(warnings.length >= 2);
  });

  it('refuses delays under the 2 s floor, unordered delays and garbage', () => {
    assert.ok(loadConfig({ CAMPAIGN_DELAY_MIN_MS: '0' }).errors.some(e => e.includes('CAMPAIGN_DELAY_MIN_MS')));
    assert.ok(
      loadConfig({ CAMPAIGN_DELAY_MIN_MS: '9000', CAMPAIGN_DELAY_MAX_MS: '4000' }).errors.some(e =>
        e.includes('CAMPAIGN_DELAY_MAX_MS'),
      ),
    );
    assert.ok(loadConfig({ PORT: '80abc' }).errors.some(e => e.includes('PORT')));
  });

  it('validates the default country and proxy setting', () => {
    assert.equal(loadConfig({ DEFAULT_COUNTRY: 'tg' }).config.defaultCountry, 'TG');
    assert.ok(loadConfig({ DEFAULT_COUNTRY: 'XX' }).errors.length > 0);
    assert.equal(loadConfig({}).config.trustProxy, false);
    assert.equal(loadConfig({ TRUST_PROXY: '1' }).config.trustProxy, 1);
  });
});

describe('inspectUpload', () => {
  const dir = tempDir('wa-media-');

  it('accepts a real JPEG', () => {
    const file = writeJpeg(dir);
    assert.equal(inspectUpload(file, 'Photo.JPG', fs.statSync(file).size).kind, 'image');
  });

  it('refuses executables and unknown extensions', () => {
    const file = path.join(dir, 'x.exe');
    fs.writeFileSync(file, 'MZ');
    assert.throws(() => inspectUpload(file, 'setup.exe', 2), { code: 'file_type_not_allowed' });
    assert.throws(() => inspectUpload(file, 'page.html', 2), { code: 'file_type_not_allowed' });
    assert.throws(() => inspectUpload(file, 'noext', 2), { code: 'file_type_not_allowed' });
  });

  it('refuses a file whose content does not match its extension', () => {
    const file = path.join(dir, 'fake.pdf');
    fs.writeFileSync(file, '<html><script>alert(1)</script></html>');
    assert.throws(() => inspectUpload(file, 'invoice.pdf', 40), { code: 'file_content_mismatch' });
    assert.throws(() => inspectUpload(file, 'photo.png', 40), { code: 'file_content_mismatch' });
  });

  it('applies the size cap of the kind and refuses empty files', () => {
    const file = writeJpeg(dir, 'big.jpg');
    assert.throws(() => inspectUpload(file, 'big.jpg', 17 * 1024 * 1024), { code: 'file_too_large' });
    assert.throws(() => inspectUpload(file, 'big.jpg', 0), { code: 'file_empty' });
  });

  it('accepts plain text but not binary data named .csv', () => {
    const text = path.join(dir, 'list.csv');
    fs.writeFileSync(text, 'phone\n+22890123456\n');
    assert.equal(inspectUpload(text, 'list.csv', 20).kind, 'file');
    const bin = path.join(dir, 'bin.csv');
    fs.writeFileSync(bin, Buffer.from([0x41, 0x00, 0x42]));
    assert.throws(() => inspectUpload(bin, 'bin.csv', 3), { code: 'file_content_mismatch' });
  });
});

describe('LoginLimiter', () => {
  it('blocks after too many failures and frees the client when the window ends', () => {
    let now = 0;
    const limiter = new LoginLimiter(3, 1000, () => now);
    for (let i = 0; i < 3; i += 1) {
      assert.equal(limiter.retryAfterSeconds('ip'), 0);
      limiter.recordFailure('ip');
    }
    assert.equal(limiter.retryAfterSeconds('ip'), 1);
    assert.equal(limiter.retryAfterSeconds('other'), 0);
    now = 1001;
    assert.equal(limiter.retryAfterSeconds('ip'), 0);
  });

  it('forgets failures after a successful login', () => {
    const limiter = new LoginLimiter(2, 1000, () => 0);
    limiter.recordFailure('ip');
    limiter.reset('ip');
    limiter.recordFailure('ip');
    assert.equal(limiter.retryAfterSeconds('ip'), 0);
  });
});

describe('parseContacts', () => {
  it('keeps phone contacts, counts hidden @lid ones, drops groups', () => {
    const { contacts, hidden } = parseContacts([
      { jid: '22890123456@s.whatsapp.net', name: 'Ama' },
      { jid: '22890123456:12@s.whatsapp.net', name: 'Ama duplicate' },
      { jid: '123456789@lid', name: 'Hidden' },
      { jid: '120363@g.us', name: 'Group' },
      { jid: '33612345678@s.whatsapp.net' },
    ]);
    assert.deepEqual(contacts.map(c => c.phone).sort(), ['22890123456', '33612345678']);
    assert.equal(contacts.find(c => c.phone === '22890123456')?.name, 'Ama');
    assert.equal(hidden, 1);
    assert.equal(contacts.find(c => c.phone === '33612345678')?.name, '+33612345678');
  });
});

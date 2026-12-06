import fs from 'node:fs';
import { config } from './config.js';

/** GOWA answered with an HTTP error: the request reached GOWA and was refused, nothing was sent. */
export class GowaError extends Error {
  constructor(
    message: string,
    public status: number,
    public body?: unknown,
    public code?: string,
  ) {
    super(message);
    this.name = 'GowaError';
  }
}

interface GowaFetchInit extends RequestInit {
  /** Device-scoped endpoints need X-Device-Id. Defaults to true. */
  scoped?: boolean;
  timeoutMs?: number;
}

interface GowaDevice {
  id?: string;
  device_id?: string;
  jid?: string;
  state?: string;
  is_connected?: boolean;
  is_logged_in?: boolean;
}

// undefined = not resolved yet, null = older GOWA without device slots
let cachedDeviceId: string | null | undefined;
let resolvingDeviceId: Promise<string | null> | null = null;

function authHeader(): Record<string, string> {
  if (!config.gowaBasicAuth) return {};
  const token = Buffer.from(config.gowaBasicAuth).toString('base64');
  return { Authorization: `Basic ${token}` };
}

function gowaCode(body: unknown): string | undefined {
  if (typeof body === 'object' && body && 'code' in body) {
    const code = (body as { code: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function gowaMessage(body: unknown, status: number): string {
  if (typeof body === 'object' && body && 'message' in body) {
    return String((body as { message: unknown }).message);
  }
  return `GOWA request failed (${status})`;
}

async function gowaFetch(pathname: string, init: GowaFetchInit = {}): Promise<Response> {
  const { scoped = true, timeoutMs = 30_000, ...requestInit } = init;
  const url = `${config.gowaBaseUrl}${pathname.startsWith('/') ? pathname : `/${pathname}`}`;
  const headers = new Headers(requestInit.headers);
  for (const [k, v] of Object.entries(authHeader())) headers.set(k, v);
  if (!headers.has('Accept')) headers.set('Accept', 'application/json');
  if (requestInit.body instanceof FormData) headers.delete('Content-Type');

  if (scoped) {
    const deviceId = await ensureDeviceId();
    if (deviceId) headers.set('X-Device-Id', deviceId);
  }

  return fetch(url, { ...requestInit, headers, signal: AbortSignal.timeout(timeoutMs) });
}

async function gowaJsonOnce<T>(pathname: string, init?: GowaFetchInit): Promise<T> {
  const res = await gowaFetch(pathname, init);
  const text = await res.text();
  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  if (!res.ok) {
    throw new GowaError(gowaMessage(body, res.status), res.status, body, gowaCode(body));
  }
  return body as T;
}

async function gowaJson<T>(pathname: string, init?: GowaFetchInit): Promise<T> {
  try {
    return await gowaJsonOnce<T>(pathname, init);
  } catch (err) {
    // The device slot disappeared (GOWA reset): resolve it again and retry once. Safe for sends,
    // because GOWA refused the first request before doing anything.
    const retryable =
      err instanceof GowaError &&
      init?.scoped !== false &&
      (err.code === 'DEVICE_NOT_FOUND' || err.code === 'DEVICE_ID_REQUIRED');
    if (!retryable) throw err;
    cachedDeviceId = undefined;
    return gowaJsonOnce<T>(pathname, init);
  }
}

function parseDeviceList(results: unknown): GowaDevice[] {
  if (Array.isArray(results)) return results as GowaDevice[];
  if (typeof results === 'object' && results && 'devices' in results) {
    const devices = (results as { devices: unknown }).devices;
    if (Array.isArray(devices)) return devices as GowaDevice[];
  }
  return [];
}

function deviceKey(device: GowaDevice): string | undefined {
  const id = device.id || device.device_id;
  return id ? String(id) : undefined;
}

async function listDevices(): Promise<GowaDevice[]> {
  const data = await gowaJson<{ results: unknown }>('/devices', { scoped: false });
  return parseDeviceList(data.results);
}

async function createDevice(id: string): Promise<void> {
  await gowaJson('/devices', {
    method: 'POST',
    scoped: false,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ device_id: id }),
  });
}

/**
 * Uses exactly the configured device slot (GOWA_DEVICE_ID), creating it when missing. It never
 * falls back to another slot: on a shared GOWA that would send from someone else's number.
 */
async function resolveDeviceId(): Promise<string | null> {
  const preferred = config.gowaDeviceId;
  let devices: GowaDevice[];
  try {
    devices = await listDevices();
  } catch (err) {
    // Older GOWA builds without /devices work as a single implicit device.
    if (err instanceof GowaError && (err.status === 404 || err.status === 405)) return null;
    throw err;
  }
  if (devices.some(d => deviceKey(d) === preferred)) return preferred;

  try {
    await createDevice(preferred);
    console.log(`[gowa] created WhatsApp device slot "${preferred}"`);
    return preferred;
  } catch (err) {
    // Another request may have created it at the same moment.
    const again = await listDevices().catch(() => [] as GowaDevice[]);
    if (again.some(d => deviceKey(d) === preferred)) return preferred;
    throw err;
  }
}

async function ensureDeviceId(): Promise<string | null> {
  if (cachedDeviceId !== undefined) return cachedDeviceId;
  if (!resolvingDeviceId) {
    resolvingDeviceId = resolveDeviceId()
      .then(id => {
        cachedDeviceId = id;
        return id;
      })
      .finally(() => {
        resolvingDeviceId = null;
      });
  }
  return resolvingDeviceId;
}

export interface GowaStatus {
  is_connected: boolean;
  is_logged_in: boolean;
  device_id?: string;
  jid?: string;
}

export interface GowaLogin {
  qr_link: string;
  qr_duration: number;
}

export async function getStatus(): Promise<GowaStatus> {
  const data = await gowaJson<{ results: GowaStatus }>('/app/status', { timeoutMs: 10_000 });
  return data.results;
}

/** True only when GOWA answers and the WhatsApp account is logged in. Never throws. */
export async function isWhatsAppReady(): Promise<boolean> {
  try {
    const status = await getStatus();
    return Boolean(status?.is_logged_in);
  } catch {
    return false;
  }
}

export async function getLoginQr(): Promise<GowaLogin> {
  const load = async (): Promise<GowaLogin> => {
    const deviceId = await ensureDeviceId();
    if (deviceId) {
      const data = await gowaJson<{ results: GowaLogin }>(`/devices/${encodeURIComponent(deviceId)}/login`, {
        scoped: false,
      });
      return data.results;
    }
    const data = await gowaJson<{ results: GowaLogin }>('/app/login');
    return data.results;
  };

  try {
    return await load();
  } catch (err) {
    const missing =
      err instanceof GowaError && (err.code === 'DEVICE_NOT_FOUND' || /device .*not found/i.test(err.message));
    if (!missing) throw err;
    cachedDeviceId = undefined;
    return load();
  }
}

export async function logoutDevice(): Promise<void> {
  const deviceId = await ensureDeviceId();
  if (deviceId) {
    try {
      await gowaJson(`/devices/${encodeURIComponent(deviceId)}/logout`, { method: 'POST', scoped: false });
      return;
    } catch (err) {
      if (!(err instanceof GowaError && (err.status === 404 || err.status === 405))) throw err;
    }
  }
  await gowaJson('/app/logout');
}

export async function checkUser(phone: string, timeoutMs = 20_000): Promise<boolean> {
  const digits = phone.replace(/\D/g, '');
  const data = await gowaJson<{ results: { is_on_whatsapp: boolean } }>(
    `/user/check?phone=${encodeURIComponent(digits)}`,
    { timeoutMs },
  );
  return Boolean(data.results?.is_on_whatsapp);
}

export interface WaContact {
  phone: string;
  name: string;
}

export interface WaContactList {
  contacts: WaContact[];
  /** Contacts WhatsApp only exposes by a private id (@lid): no phone number to send to. */
  hidden: number;
}

export function parseContacts(results: unknown): WaContactList {
  let rows: unknown[] = [];
  if (Array.isArray(results)) {
    rows = results;
  } else if (results && typeof results === 'object' && Array.isArray((results as { data?: unknown }).data)) {
    rows = (results as { data: unknown[] }).data;
  }

  const seen = new Set<string>();
  const contacts: WaContact[] = [];
  let hidden = 0;
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const item = row as { jid?: string; id?: string; name?: string; notify?: string };
    const jid = String(item.jid || item.id || '');
    if (!jid || jid.includes('@g.us') || jid.includes('@broadcast') || jid.includes('@newsletter')) continue;
    if (jid.endsWith('@lid')) {
      hidden += 1;
      continue;
    }
    const digits = (jid.split('@')[0] || '').split(':')[0].replace(/\D/g, '');
    if (digits.length < 7 || digits.length > 15 || seen.has(digits)) continue;
    seen.add(digits);
    contacts.push({ phone: digits, name: String(item.name || item.notify || '').trim() || `+${digits}` });
  }
  contacts.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  return { contacts, hidden };
}

export async function listContacts(): Promise<WaContactList> {
  const data = await gowaJson<{ results?: unknown }>('/user/my/contacts', { timeoutMs: 60_000 });
  return parseContacts(data.results);
}

export async function sendTextMessage(phone: string, message: string): Promise<void> {
  await gowaJson('/send/message', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone: `${phone.replace(/\D/g, '')}@s.whatsapp.net`, message }),
  });
}

export async function sendMediaMessage(opts: {
  kind: 'image' | 'video' | 'file';
  phone: string;
  filePath: string;
  filename: string;
  mime: string;
  caption?: string;
}): Promise<void> {
  // The file is streamed from disk instead of being loaded in memory for every recipient.
  const blob = await fs.openAsBlob(opts.filePath, { type: opts.mime });
  const form = new FormData();
  form.set('phone', `${opts.phone.replace(/\D/g, '')}@s.whatsapp.net`);
  const caption = opts.caption?.trim();
  if (caption) form.set('caption', caption);

  let pathname = '/send/file';
  if (opts.kind === 'image') {
    pathname = '/send/image';
    form.set('image', blob, opts.filename);
    form.set('compress', 'true');
  } else if (opts.kind === 'video') {
    pathname = '/send/video';
    form.set('video', blob, opts.filename);
  } else {
    form.set('file', blob, opts.filename);
  }

  await gowaJson(pathname, { method: 'POST', body: form, timeoutMs: 180_000 });
}

/** Fetches a GOWA asset (the login QR image). Absolute links are re-pointed at the internal GOWA. */
export async function fetchGowaBinary(absoluteOrPath: string): Promise<{ buffer: Buffer; contentType: string }> {
  let pathAndQuery = absoluteOrPath;
  if (/^https?:\/\//i.test(absoluteOrPath)) {
    const parsed = new URL(absoluteOrPath);
    pathAndQuery = `${parsed.pathname}${parsed.search}`;
  } else if (!absoluteOrPath.startsWith('/')) {
    pathAndQuery = `/${absoluteOrPath}`;
  }
  const res = await fetch(`${config.gowaBaseUrl}${pathAndQuery}`, {
    headers: new Headers(authHeader()),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new GowaError(`Failed to fetch GOWA asset (${res.status})`, res.status);
  const contentType = res.headers.get('content-type') || 'application/octet-stream';
  if (!contentType.startsWith('image/')) throw new GowaError('GOWA asset is not an image', 502);
  return { buffer: Buffer.from(await res.arrayBuffer()), contentType };
}

export async function pingGowa(): Promise<boolean> {
  try {
    const res = await gowaFetch('/health', { scoped: false, timeoutMs: 5_000 });
    return res.ok;
  } catch {
    return false;
  }
}

/** Test hook: forget the resolved device slot. */
export function resetGowaDeviceCache(): void {
  cachedDeviceId = undefined;
  resolvingDeviceId = null;
}

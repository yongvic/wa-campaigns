import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

/** A fake GOWA: enough of its API for the worker and routes, with switches to simulate trouble. */
export class FakeGowa {
  loggedIn = true;
  checkDelayMs = 0;
  sendDelayMs = 0;
  /** HTTP status to answer on /send/*; 0 = success. */
  sendFailStatus = 0;
  /** Fail only the Nth media send (1-based) of every recipient; 0 = never. */
  failMediaPart = 0;
  /** Destroy the socket on /send/* (no HTTP answer at all). */
  sendDropConnection = false;
  notOnWhatsApp = new Set<string>();
  readonly checks: string[] = [];
  readonly sends: Array<{ path: string; phone: string }> = [];
  private mediaPartCounter = new Map<string, number>();
  private server: http.Server;
  url = '';

  constructor() {
    this.server = http.createServer((req, res) => this.handle(req, res));
  }

  async start(): Promise<string> {
    await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this.url;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>(resolve => this.server.close(() => resolve()));
  }

  sentTo(phone: string): number {
    return this.sends.filter(s => s.phone === phone).length;
  }

  private json(res: http.ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const url = new URL(req.url ?? '/', 'http://fake');
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c as Buffer));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('latin1');
      if (url.pathname === '/devices' && req.method === 'GET') {
        this.json(res, 200, { results: [{ id: 'main', state: this.loggedIn ? 'logged_in' : 'disconnected' }] });
        return;
      }
      if (url.pathname === '/app/status') {
        this.json(res, 200, { results: { is_connected: this.loggedIn, is_logged_in: this.loggedIn } });
        return;
      }
      if (!this.loggedIn && (url.pathname === '/user/check' || url.pathname.startsWith('/send/'))) {
        this.json(res, 500, { code: 'NOT_LOGGED_IN', message: 'not logged in' });
        return;
      }
      if (url.pathname === '/user/check') {
        const phone = url.searchParams.get('phone') ?? '';
        this.checks.push(phone);
        setTimeout(
          () => this.json(res, 200, { results: { is_on_whatsapp: !this.notOnWhatsApp.has(phone) } }),
          this.checkDelayMs,
        );
        return;
      }
      if (url.pathname.startsWith('/send/')) {
        const phone =
          /"phone":"(\d+)@/.exec(body)?.[1] ?? /name="phone"\r\n\r\n(\d+)@/.exec(body)?.[1] ?? 'unknown';
        if (this.sendDropConnection) {
          req.socket.destroy();
          return;
        }
        setTimeout(() => {
          if (this.sendFailStatus) {
            this.json(res, this.sendFailStatus, { code: 'SEND_FAILED', message: 'send failed' });
            return;
          }
          if (this.failMediaPart && url.pathname !== '/send/message') {
            const part = (this.mediaPartCounter.get(phone) ?? 0) + 1;
            this.mediaPartCounter.set(phone, part);
            if (part === this.failMediaPart) {
              this.json(res, 500, { code: 'SEND_FAILED', message: 'media failed' });
              return;
            }
          }
          this.sends.push({ path: url.pathname, phone });
          this.json(res, 200, { results: { message_id: 'x' } });
        }, this.sendDelayMs);
        return;
      }
      this.json(res, 404, { message: 'not found' });
    });
  }
}

export function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export async function waitFor<T>(
  probe: () => T | undefined | false | null,
  timeoutMs = 10_000,
  label = 'condition',
): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise(r => setTimeout(r, 25));
  }
}

export const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Smallest valid JPEG header + filler. */
export function writeJpeg(dir: string, name = 'photo.jpg', size = 2048): string {
  const file = path.join(dir, name);
  const buf = Buffer.alloc(size, 0x20);
  buf.set([0xff, 0xd8, 0xff, 0xe0]);
  fs.writeFileSync(file, buf);
  return file;
}

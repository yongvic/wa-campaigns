import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { badRequest } from './errors.js';
import type { MediaKind } from './db.js';

export const MAX_CAMPAIGN_IMAGES = 10;

export const MAX_BYTES_BY_KIND: Record<MediaKind, number> = {
  image: 16 * 1024 * 1024,
  video: 100 * 1024 * 1024,
  file: 50 * 1024 * 1024,
};

type Signature = 'jpeg' | 'png' | 'mp4' | 'mkv' | 'avi' | 'pdf' | 'zip' | 'ole' | 'text';

interface AllowedType {
  kind: MediaKind;
  mime: string;
  signature: Signature;
}

/**
 * Allow-list of attachment types, keyed by extension. Each file's first bytes must match the
 * expected signature, so a renamed executable or HTML page is refused.
 */
export const ALLOWED_TYPES: Record<string, AllowedType> = {
  '.jpg': { kind: 'image', mime: 'image/jpeg', signature: 'jpeg' },
  '.jpeg': { kind: 'image', mime: 'image/jpeg', signature: 'jpeg' },
  '.png': { kind: 'image', mime: 'image/png', signature: 'png' },
  '.mp4': { kind: 'video', mime: 'video/mp4', signature: 'mp4' },
  '.mkv': { kind: 'video', mime: 'video/x-matroska', signature: 'mkv' },
  '.avi': { kind: 'video', mime: 'video/x-msvideo', signature: 'avi' },
  '.pdf': { kind: 'file', mime: 'application/pdf', signature: 'pdf' },
  '.doc': { kind: 'file', mime: 'application/msword', signature: 'ole' },
  '.xls': { kind: 'file', mime: 'application/vnd.ms-excel', signature: 'ole' },
  '.ppt': { kind: 'file', mime: 'application/vnd.ms-powerpoint', signature: 'ole' },
  '.docx': {
    kind: 'file',
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    signature: 'zip',
  },
  '.xlsx': {
    kind: 'file',
    mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    signature: 'zip',
  },
  '.pptx': {
    kind: 'file',
    mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    signature: 'zip',
  },
  '.odt': { kind: 'file', mime: 'application/vnd.oasis.opendocument.text', signature: 'zip' },
  '.ods': { kind: 'file', mime: 'application/vnd.oasis.opendocument.spreadsheet', signature: 'zip' },
  '.odp': { kind: 'file', mime: 'application/vnd.oasis.opendocument.presentation', signature: 'zip' },
  '.zip': { kind: 'file', mime: 'application/zip', signature: 'zip' },
  '.txt': { kind: 'file', mime: 'text/plain', signature: 'text' },
  '.csv': { kind: 'file', mime: 'text/csv', signature: 'text' },
};

export const ALLOWED_EXTENSIONS_BY_KIND: Record<MediaKind, string[]> = {
  image: Object.keys(ALLOWED_TYPES).filter(ext => ALLOWED_TYPES[ext].kind === 'image'),
  video: Object.keys(ALLOWED_TYPES).filter(ext => ALLOWED_TYPES[ext].kind === 'video'),
  file: Object.keys(ALLOWED_TYPES).filter(ext => ALLOWED_TYPES[ext].kind === 'file'),
};

function startsWith(buf: Buffer, bytes: number[], offset = 0): boolean {
  if (buf.length < offset + bytes.length) return false;
  return bytes.every((b, i) => buf[offset + i] === b);
}

export function matchesSignature(head: Buffer, signature: Signature): boolean {
  switch (signature) {
    case 'jpeg':
      return startsWith(head, [0xff, 0xd8, 0xff]);
    case 'png':
      return startsWith(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case 'mp4':
      return startsWith(head, [0x66, 0x74, 0x79, 0x70], 4); // "ftyp"
    case 'mkv':
      return startsWith(head, [0x1a, 0x45, 0xdf, 0xa3]);
    case 'avi':
      return startsWith(head, [0x52, 0x49, 0x46, 0x46]) && startsWith(head, [0x41, 0x56, 0x49, 0x20], 8);
    case 'pdf':
      return startsWith(head, [0x25, 0x50, 0x44, 0x46, 0x2d]); // "%PDF-"
    case 'zip':
      return startsWith(head, [0x50, 0x4b, 0x03, 0x04]);
    case 'ole':
      return startsWith(head, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
    case 'text':
      // Plain text: no NUL byte in the first block. Empty files are refused elsewhere.
      return !head.includes(0x00);
  }
}

function readHead(filePath: string, bytes = 4096): Buffer {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(bytes);
    const read = fs.readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
}

export interface InspectedUpload {
  kind: MediaKind;
  mime: string;
  ext: string;
}

/**
 * Validates an uploaded file on disk: allowed extension, size cap for its kind, and content that
 * matches the extension. Throws a 400 AppError otherwise.
 */
export function inspectUpload(filePath: string, originalName: string, size: number): InspectedUpload {
  const ext = path.extname(originalName).toLowerCase();
  const type = ALLOWED_TYPES[ext];
  if (!type) {
    throw badRequest('file_type_not_allowed', `File type not allowed: ${ext || '(no extension)'}`, {
      name: originalName,
    });
  }
  if (size <= 0) {
    throw badRequest('file_empty', `File is empty: ${originalName}`, { name: originalName });
  }
  const max = MAX_BYTES_BY_KIND[type.kind];
  if (size > max) {
    throw badRequest('file_too_large', `File too large: ${originalName} (max ${max / (1024 * 1024)} MB)`, {
      name: originalName,
      maxMb: max / (1024 * 1024),
      kind: type.kind,
    });
  }
  if (!matchesSignature(readHead(filePath), type.signature)) {
    throw badRequest('file_content_mismatch', `File content does not match its extension: ${originalName}`, {
      name: originalName,
    });
  }
  return { kind: type.kind, mime: type.mime, ext };
}

export function mediaRoot(): string {
  const dir = path.join(config.dataDir, 'media');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function tmpRoot(): string {
  const dir = path.join(config.dataDir, 'tmp');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Moves an uploaded temp file into the campaign's media folder and returns its new path. */
export function persistCampaignFile(campaignId: string, tmpPath: string, index: number, ext: string): string {
  const dir = path.join(mediaRoot(), campaignId);
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, `media-${index}${ext}`);
  try {
    fs.renameSync(tmpPath, dest);
  } catch {
    fs.copyFileSync(tmpPath, dest);
    fs.unlinkSync(tmpPath);
  }
  return dest;
}

export function removeCampaignMedia(campaignId: string): void {
  if (!/^[A-Za-z0-9_-]+$/.test(campaignId)) return;
  fs.rmSync(path.join(mediaRoot(), campaignId), { recursive: true, force: true });
}

/** Deletes upload leftovers older than `maxAgeMs` (crash during an upload). */
export function cleanTmp(maxAgeMs = 60 * 60 * 1000): number {
  const dir = tmpRoot();
  let removed = 0;
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    try {
      const stat = fs.statSync(file);
      if (stat.isFile() && Date.now() - stat.mtimeMs > maxAgeMs) {
        fs.unlinkSync(file);
        removed += 1;
      }
    } catch {
      /* raced with another cleanup or upload: ignore this file */
    }
  }
  return removed;
}

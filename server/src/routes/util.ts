import type { Request } from 'express';
import { badRequest } from '../errors.js';

/** Reads ?limit=&offset= with bounds. */
export function pagination(req: Request, defaultLimit: number, maxLimit: number): { limit: number; offset: number } {
  const read = (name: string, fallback: number, max: number): number => {
    const raw = req.query[name];
    if (raw === undefined || raw === '') return fallback;
    if (typeof raw !== 'string' || !/^\d+$/.test(raw)) throw badRequest('invalid_query', `${name} must be a whole number`);
    return Math.min(Number(raw), max);
  };
  return { limit: Math.max(1, read('limit', defaultLimit, maxLimit)), offset: read('offset', 0, 1_000_000_000) };
}

/** Accepts a JSON array, a JSON string holding an array, or text with one number per line. */
export function readList(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (Array.isArray(parsed)) return parsed;
      } catch {
        throw badRequest('invalid_list', 'Phone list is not valid JSON');
      }
    }
    return trimmed.split(/[\r\n,;]+/);
  }
  return [];
}

import type { TFunction } from 'i18next';
import { ApiError } from '../services/api';

/** A user-facing message for any error: translated from the server's code when we know it. */
export function errorMessage(t: TFunction, err: unknown): string {
  if (err instanceof ApiError) {
    const key = `apiErrors.${err.code}`;
    const values: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(err.details)) {
      values[name] = Array.isArray(value) ? value.join(', ') : value;
    }
    const translated = t(key, values as Record<string, string>);
    if (translated !== key) return translated;
    return err.message || t('apiErrors.unknown');
  }
  return t('apiErrors.unknown');
}

export function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatDate(iso: string | null, language: string): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(language, { dateStyle: 'medium', timeStyle: 'short' });
}

/** "+228 90123456" style is not attempted: "+" and the full international digits are unambiguous. */
export function formatPhone(digits: string): string {
  return `+${digits}`;
}

export function formatDuration(t: TFunction, minutes: number): string {
  const total = Math.max(1, Math.ceil(minutes));
  if (total < 60) return t('duration.minutes', { count: total });
  return t('duration.hours', { h: Math.floor(total / 60), m: total % 60 });
}

/** Statuses during which the worker may still change the campaign. */
export const ACTIVE_STATUSES = ['queued', 'running', 'paused'] as const;

export function isActive(status: string): boolean {
  return (ACTIVE_STATUSES as readonly string[]).includes(status);
}

/** Milliseconds as seconds, with one decimal only when needed (2500 → "2,5" in French). */
export function formatSeconds(ms: number, language: string): string {
  return (Math.round(ms / 100) / 10).toLocaleString(language);
}

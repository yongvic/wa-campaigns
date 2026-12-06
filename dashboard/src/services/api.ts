const API_BASE = '/api';

/** An error answered by the server: `code` is stable and translated by the dashboard. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(status: number, code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !(init.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, { ...init, headers, credentials: 'include' });
  } catch {
    throw new ApiError(0, 'network_error', 'Server unreachable');
  }

  if (res.status === 401 && !path.startsWith('/auth/login')) {
    window.dispatchEvent(new Event('auth:logout'));
  }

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
    if (body && typeof body === 'object') {
      const { error, code, ...details } = body as { error?: unknown; code?: unknown };
      throw new ApiError(
        res.status,
        typeof code === 'string' ? code : `http_${res.status}`,
        typeof error === 'string' ? error : `Request failed (${res.status})`,
        details,
      );
    }
    throw new ApiError(res.status, `http_${res.status}`, `Request failed (${res.status})`);
  }

  return body as T;
}

const post = <T>(path: string, body?: unknown) =>
  request<T>(path, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) });

export const authApi = {
  login: (username: string, password: string) =>
    post<{ ok: boolean; username: string }>('/auth/login', { username, password }),
  logout: () => post<{ ok: boolean }>('/auth/logout'),
  me: () => request<{ username: string }>('/auth/me'),
};

export interface Settings {
  version: string;
  defaultCountry: string | null;
  delayMinMs: number;
  delayMaxMs: number;
  dailyLimit: number;
  sentLast24h: number;
  maxRecipients: number;
  maxImages: number;
  maxTextLength: number;
  maxCaptionLength: number;
  maxMb: Record<MediaKind, number>;
  extensions: Record<MediaKind, string[]>;
}

export const settingsApi = {
  get: () => request<Settings>('/config'),
};

export interface WhatsAppStatus {
  is_connected: boolean;
  is_logged_in: boolean;
  device_id?: string;
}

export interface WaContact {
  phone: string;
  name: string;
}

export const whatsappApi = {
  status: () => request<WhatsAppStatus>('/whatsapp/status'),
  qr: () => request<{ qrDuration: number; qrImageUrl: string }>('/whatsapp/qr'),
  logout: () => post<{ ok: boolean }>('/whatsapp/logout'),
  contacts: () => request<{ contacts: WaContact[]; hidden: number }>('/whatsapp/contacts'),
};

export interface NormalizedList {
  /** Digits with country code, no "+". */
  valid: string[];
  invalid: string[];
  duplicates: number;
  optedOut: string[];
}

export const phonesApi = {
  normalize: (lines: string[]) => post<NormalizedList>('/phones/normalize', { lines }),
};

export type MediaKind = 'image' | 'video' | 'file';
/** With files: text as caption of the first file, or its own message before / after them. */
export type TextPosition = 'caption' | 'before' | 'after';
export type CampaignStatus = 'queued' | 'running' | 'paused' | 'completed' | 'cancelled';
export type PauseReason = 'user' | 'whatsapp_disconnected' | 'daily_limit';
export type RecipientStatus = 'pending' | 'checking' | 'sending' | 'sent' | 'failed' | 'skipped' | 'cancelled';
export type RecipientErrorCode =
  | 'not_on_whatsapp'
  | 'opted_out'
  | 'check_failed'
  | 'send_failed'
  | 'send_uncertain'
  | 'interrupted'
  | 'partial';

export interface CampaignCounts {
  total: number;
  sent: number;
  failed: number;
  skipped: number;
  cancelled: number;
  pending: number;
}

export interface Campaign {
  id: string;
  message: string;
  status: CampaignStatus;
  pauseReason: PauseReason | null;
  delayMinMs: number;
  delayMaxMs: number;
  textPosition: TextPosition;
  counts: CampaignCounts;
  retryable: number;
  queuePosition: number | null;
  media: Array<{ kind: MediaKind; name: string; size: number }>;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface Recipient {
  id: number;
  phone: string;
  status: RecipientStatus;
  errorCode: RecipientErrorCode | null;
  error: string | null;
  attempts: number;
  updatedAt: string;
  sentAt: string | null;
}

export interface Page<T> {
  items: T[];
  total: number;
}

export type RecipientFilter = 'all' | 'pending' | 'sent' | 'failed' | 'skipped' | 'cancelled';

export const campaignsApi = {
  create: (payload: { message: string; phones: string[]; media: File[]; textPosition: TextPosition }) => {
    if (payload.media.length > 0) {
      const form = new FormData();
      form.set('message', payload.message);
      form.set('phones', JSON.stringify(payload.phones));
      form.set('textPosition', payload.textPosition);
      for (const file of payload.media) form.append('media', file);
      return request<Campaign>('/campaigns', { method: 'POST', body: form });
    }
    return post<Campaign>('/campaigns', { message: payload.message, phones: payload.phones });
  },
  list: (limit: number, offset: number) => request<Page<Campaign>>(`/campaigns?limit=${limit}&offset=${offset}`),
  get: (id: string) => request<Campaign>(`/campaigns/${encodeURIComponent(id)}`),
  recipients: (id: string, filter: RecipientFilter, limit: number, offset: number) => {
    const status = filter === 'all' ? '' : `&status=${filter}`;
    return request<Page<Recipient>>(
      `/campaigns/${encodeURIComponent(id)}/recipients?limit=${limit}&offset=${offset}${status}`,
    );
  },
  csvUrl: (id: string) => `${API_BASE}/campaigns/${encodeURIComponent(id)}/recipients.csv`,
  pause: (id: string) => post<Campaign>(`/campaigns/${encodeURIComponent(id)}/pause`),
  resume: (id: string) => post<Campaign>(`/campaigns/${encodeURIComponent(id)}/resume`),
  cancel: (id: string) => post<Campaign>(`/campaigns/${encodeURIComponent(id)}/cancel`),
  retry: (id: string) => post<Campaign>(`/campaigns/${encodeURIComponent(id)}/retry`),
  remove: (id: string) => request<void>(`/campaigns/${encodeURIComponent(id)}`, { method: 'DELETE' }),
};

export const optOutsApi = {
  list: (q: string, limit: number, offset: number) =>
    request<Page<{ phone: string; createdAt: string }>>(
      `/opt-outs?limit=${limit}&offset=${offset}${q ? `&q=${encodeURIComponent(q)}` : ''}`,
    ),
  add: (phones: string[]) => post<{ added: number; already: number; invalid: string[] }>('/opt-outs', { phones }),
  remove: (phone: string) => request<void>(`/opt-outs/${encodeURIComponent(phone)}`, { method: 'DELETE' }),
};

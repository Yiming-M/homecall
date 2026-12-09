import type { Role } from '../../../shared/protocol.ts';
import { t } from '../i18n/index.ts';
import { serverText } from '../i18n/server.ts';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const KEY = (role: Role) => `homecall.token.${role}`;

export const tokens = {
  get: (role: Role) => localStorage.getItem(KEY(role)),
  set: (role: Role, token: string) => localStorage.setItem(KEY(role), token),
  clear: (role: Role) => localStorage.removeItem(KEY(role)),
};

export async function api<T = unknown>(path: string, opts: { method?: string; body?: unknown; token?: string | null } = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  let res: Response;
  try {
    res = await fetch(path, { method: opts.method ?? (opts.body !== undefined ? 'POST' : 'GET'), headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
  } catch {
    throw new ApiError(0, 'network', t('err.network'));
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error ?? 'error', serverText(data.key, data.params, data.message ?? t('err.requestFailed', { status: res.status })));
  return data as T;
}

export async function pairDevice(code: string, name: string): Promise<{ token: string; device: { id: string; name: string; role: Role } }> {
  return api('/api/pair', { body: { code, name, platform: 'web' } });
}

import { checkActive } from './browserSupport';

export class AccountChangedError extends Error {}

type ServiceStatus = { accounts: boolean; configured: boolean; model: string };
let accountMode: boolean | undefined;

export async function detectService(signal?: AbortSignal): Promise<ServiceStatus> {
  accountMode = undefined;
  const response = await fetch('/api/status', { credentials: 'same-origin', cache: 'no-store', signal });
  if (!response.ok) throw new Error('服务状态暂不可用');
  const status = await response.json();
  if (typeof status?.accounts !== 'boolean') throw new Error('未能确认服务模式');
  checkActive(signal);
  accountMode = status.accounts;
  return { accounts: status.accounts, configured: status.configured === true,
    model: typeof status.model === 'string' ? status.model : 'deepseek-flash' };
}

export async function apiFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const request = input instanceof Request ? input : undefined;
  const method = (init.method ?? request?.method ?? 'GET').toUpperCase();
  const headers = new Headers(init.headers ?? request?.headers);
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && (accountMode ?? (await detectService(init.signal ?? undefined)).accounts)) {
    const owner = headers.get('x-expected-user-id');
    const csrf = await fetch('/api/auth/csrf', {
      credentials: 'same-origin', signal: init.signal, cache: 'no-store',
      ...(owner === null ? {} : { headers: { 'x-expected-user-id': owner } }),
    });
    if (owner !== null && (csrf.status === 409 || csrf.status === 401)) {
      throw new AccountChangedError('登录状态已变更，请重新登录原账号。本次未提交。');
    }
    if (!csrf.ok) throw new Error('无法核对会话，请重新登录或稍后重试');
    const payload = await csrf.json() as { token?: unknown };
    if (typeof payload?.token !== 'string' || !payload.token.trim()) throw new Error('会话校验失败，请重试');
    checkActive(init.signal ?? undefined);
    headers.set('x-csrf-token', payload.token);
  }
  return fetch(input, { ...init, headers, credentials: 'same-origin' });
}

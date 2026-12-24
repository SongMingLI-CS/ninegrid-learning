import { AccountChangedError, apiFetch } from './api';

// Capture the owner at the start of the operation. A cookie, or a mutable
// global "current user", can change while another tab is signing in.
export async function accountRequest(userId: string | undefined, path: string, init: RequestInit = {}) {
  if (userId === undefined) return apiFetch(path, init);
  if (!userId.trim()) throw Error('无法核对账号，请重新登录。');
  const headers = new Headers(init.headers);
  headers.set('x-expected-user-id', userId);
  const response = await apiFetch(path, { ...init, headers, cache: 'no-store' });
  if (response.status === 409 && (await response.clone().json().catch(() => null))?.code === 'ACCOUNT_CHANGED') {
    throw new AccountChangedError('登录账号已变更，请重新登录原账号。');
  }
  return response;
}

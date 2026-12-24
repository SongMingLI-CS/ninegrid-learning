import { afterEach, describe, expect, it, vi } from 'vitest';
import { accountRequest } from '../src/lib/accountRequest';
import { detectService } from '../src/lib/api';

const service = () => Response.json({ accounts: true, configured: false, model: 'fixture' });
afterEach(() => vi.unstubAllGlobals());

describe('requests from an existing tab', () => {
  it('checks the original account at preflight and again before a write', async () => {
    const send = vi.fn().mockResolvedValueOnce(service())
      .mockResolvedValueOnce(Response.json({ token: 'synthetic' }))
      .mockResolvedValueOnce(Response.json({ code: 'ACCOUNT_CHANGED' }, { status: 409 }));
    vi.stubGlobal('fetch', send);
    await detectService();
    const headers = new Headers({ 'x-expected-user-id': 'other', 'Content-Type': 'application/json' });
    await expect(accountRequest('original', '/api/profile', { method: 'POST', headers, body: '{}' }))
      .rejects.toThrow('重新登录原账号');
    expect(headers.get('x-expected-user-id')).toBe('other');
    for (const [, options] of send.mock.calls.slice(1)) {
      expect(new Headers(options.headers).get('x-expected-user-id')).toBe('original');
      expect(options.cache).toBe('no-store');
    }
    expect(send.mock.calls[2][1].headers.get('content-type')).toBe('application/json');
    expect(send.mock.calls[2][1].headers.get('x-csrf-token')).toBe('synthetic');
  });

  it.each([401, 409])('stops before sending a body on a %s preflight', async status => {
    const send = vi.fn().mockResolvedValueOnce(service())
      .mockResolvedValueOnce(Response.json({ code: 'ACCOUNT_CHANGED' }, { status }));
    vi.stubGlobal('fetch', send);
    await detectService();
    await expect(accountRequest('one', '/api/lesson', { method: 'POST', body: 'synthetic' })).rejects.toThrow('未提交');
    expect(send.mock.calls.map(([url]) => url)).toEqual(['/api/status', '/api/auth/csrf']);
    expect(send.mock.calls[1][1].body).toBeUndefined();
  });

  it('retains an ordinary revision conflict and leaves guest requests unscoped', async () => {
    const send = vi.fn()
      .mockResolvedValueOnce(Response.json({ code: 'VERSION_CONFLICT' }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    vi.stubGlobal('fetch', send);
    const response = await accountRequest('one', '/api/seasons');
    expect(await response.json()).toEqual({ code: 'VERSION_CONFLICT' });
    await accountRequest(undefined, '/api/example');
    expect(send.mock.calls[1][1].headers.has('x-expected-user-id')).toBe(false);
    await expect(accountRequest('', '/api/profile')).rejects.toThrow('无法核对账号');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('never replays a write if the scope was cancelled while receiving a token', async () => {
    const controller = new AbortController();
    const send = vi.fn().mockResolvedValueOnce(service()).mockImplementationOnce(async () => {
      controller.abort();
      return Response.json({ token: 'late' });
    });
    vi.stubGlobal('fetch', send);
    await detectService();
    await expect(accountRequest('one', '/api/schedule', { method: 'POST', signal: controller.signal }))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(send).toHaveBeenCalledTimes(2);
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiFetch, detectService } from '../src/lib/api';

const reply = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const online = { accounts: true, configured: false, model: 'offline' };
afterEach(() => vi.unstubAllGlobals());

describe('service mode and protected writes', () => {
  it('does not infer guest mode from failures or an ambiguous response, and supports retry', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(reply({}, 503))
      .mockResolvedValueOnce(reply({ configured: false }))
      .mockResolvedValueOnce(reply({ ...online, accounts: 'false' }))
      .mockResolvedValueOnce(reply({ ...online, accounts: false }));
    vi.stubGlobal('fetch', fetcher);
    for (let i = 0; i < 3; i++) await expect(detectService()).rejects.toThrow();
    expect((await detectService()).accounts).toBe(false);
  });

  it('never sends the operation when CSRF cannot be checked, and a retry can succeed', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(reply(online))
      .mockResolvedValueOnce(reply({}, 503)).mockResolvedValueOnce(reply({ token: ' ' }))
      .mockResolvedValueOnce(reply({ token: 'synthetic' })).mockResolvedValueOnce(reply({ ok: true }));
    vi.stubGlobal('fetch', fetcher);
    await detectService();
    const post = () => apiFetch('/api/example', { method: 'POST' });
    await expect(post()).rejects.toThrow();
    await expect(post()).rejects.toThrow();
    expect(fetcher.mock.calls.map(([path]) => path)).toEqual(['/api/status', '/api/auth/csrf', '/api/auth/csrf']);
    expect((await post()).ok).toBe(true);
    expect(fetcher.mock.calls.at(-1)?.[1].headers.get('x-csrf-token')).toBe('synthetic');
  });
});

import { checkActive, operationId, requestSignal } from '../src/lib/browserSupport';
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

describe('browser capabilities', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('keeps cancellation and deadlines without AbortSignal.any, timeout or throwIfAborted', () => {
    vi.useFakeTimers();
    vi.stubGlobal('AbortSignal', {});
    const parent = new AbortController();
    const signal = requestSignal(200, parent.signal);
    expect(signal.aborted).toBe(false);
    parent.abort(new Error('replaced'));
    expect(() => checkActive(signal)).toThrow('replaced');
    expect(vi.getTimerCount()).toBe(0);
    expect(requestSignal(200, parent.signal)).toBe(parent.signal);
    const other = new AbortController();
    const timed = requestSignal(150, other.signal);
    vi.advanceTimersByTime(149);
    checkActive(timed);
    vi.advanceTimersByTime(1);
    expect(timed.aborted).toBe(true);
    expect(timed.reason.name).toBe('TimeoutError');
    other.abort();
    expect(timed.reason.name).toBe('TimeoutError');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('discards an already cancelled service response before changing modes', async () => {
    const source = new AbortController();
    vi.stubGlobal('fetch', vi.fn(async () => {
      source.abort(new Error('abandoned'));
      return reply({ ...online, accounts: false });
    }));
    await expect(detectService(source.signal)).rejects.toThrow('abandoned');
  });

  it('makes version 4 operation identifiers with Web Crypto on older secure contexts', () => {
    const secure = crypto.getRandomValues.bind(crypto);
    vi.stubGlobal('crypto', { getRandomValues: secure });
    vi.stubGlobal('isSecureContext', true);
    const ids = Array.from({ length: 20 }, () => operationId());
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    vi.stubGlobal('isSecureContext', false);
    expect(() => operationId()).toThrow('安全连接');
  });
});

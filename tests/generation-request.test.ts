import { afterEach, describe, expect, it, vi } from 'vitest';
import { requestGenerationBatch } from '../src/lib/generationRequest';

const throttled = (seconds: string, code = 'RATE_LIMITED') => Response.json({ code },
  { status: 429, headers: { 'Retry-After': seconds } });
afterEach(() => vi.useRealTimers());

describe('course generation retry boundary', () => {
  it.each(['RATE_LIMITED','PROVIDER_RATE_LIMIT','AI_CONCURRENCY_LIMIT'])('honors the entire %s delay before one retry', async code => {
    vi.useFakeTimers();
    const wait = vi.fn();
    const send = vi.fn().mockResolvedValueOnce(throttled('7', code)).mockResolvedValueOnce(Response.json({ ok: 1 }));
    const result = requestGenerationBatch(send, new AbortController().signal, wait);
    await vi.advanceTimersByTimeAsync(6999);
    expect(send).toHaveBeenCalledTimes(1);
    expect(wait).toHaveBeenCalledWith(7);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toEqual({ ok: 1 });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('does not replay an ambiguous network failure, malformed success, timeout or daily refusal', async () => {
    for (const response of [null, new Response('incomplete'), throttled('900'), throttled('8','AI_DAILY_LIMIT'),
      throttled('0','AI_DISABLED'), Response.json({ code: 'RATE_LIMITED' }, { status: 429 }),
      Response.json({ code: 'REQUEST_TIMEOUT' }, { status: 504 }),
      Response.json({ code: 'PROVIDER_UNAVAILABLE' }, { status: 502 })]) {
      const send = vi.fn(async () => { if (!response) throw new TypeError('network'); return response; });
      const wait = vi.fn();
      await expect(requestGenerationBatch(send, new AbortController().signal, wait)).rejects.toThrow();
      expect(send).toHaveBeenCalledTimes(1);
      expect(wait).not.toHaveBeenCalled();
    }
  });

  it('cancels an outstanding wait without a late call', async () => {
    vi.useFakeTimers();
    const signal = new AbortController();
    const send = vi.fn(async () => throttled('60'));
    const result = requestGenerationBatch(send, signal.signal, vi.fn());
    await vi.advanceTimersByTimeAsync(100);
    signal.abort();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(60000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops after the second throttle response', async () => {
    vi.useFakeTimers();
    const send = vi.fn(async () => throttled('2'));
    const result = expect(requestGenerationBatch(send, new AbortController().signal, vi.fn())).rejects.toThrow('2 秒');
    await vi.advanceTimersByTimeAsync(2500);
    await result;
    expect(send).toHaveBeenCalledTimes(2);
  });
});

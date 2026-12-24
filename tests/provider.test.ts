import { describe, expect, it, vi } from 'vitest';
import { providerLimits, verifiedTokens, type ProviderUsage } from '../server/providerUsage';
import { requestProvider, retryDelay } from '../server/providerClient';
import { createApp } from '../server/app';
import request from 'supertest';
import { NUMPY_DEMO_CAMPAIGN } from '../src/lib/numpyDemo';

const spec = { route: '/api/hint', userId: 'synthetic', model: 'test', maxTokens: 300, timeoutMs: 5000 };
const usage = { prompt_tokens: 41, completion_tokens: 18, total_tokens: 59 };
const mockMeter = () => ({
  reserve: vi.fn<ProviderUsage['reserve']>().mockResolvedValue({ allowed: true, id: 'call' }),
  finish: vi.fn<ProviderUsage['finish']>().mockResolvedValue(undefined),
  today: vi.fn<ProviderUsage['today']>(),
});

describe('model call limits and provider accounting', () => {
  it('rejects invalid configuration and treats zero as a stop switch', () => {
    expect(providerLimits({ AI_DAILY_CALL_LIMIT: '0', AI_GLOBAL_DAILY_CALL_LIMIT: '25', AI_MAX_IN_FLIGHT: 'unlimited' }))
      .toEqual({ daily: 0, globalDaily: 25, concurrent: undefined });
    for (const value of ['', ' ', '00', '-1', '1.5', '1e3', 'Infinity', '5000000000']) {
      expect(() => providerLimits({ AI_GLOBAL_DAILY_CALL_LIMIT: value })).toThrow();
      expect(() => providerLimits({ AI_DAILY_CALL_LIMIT: value })).toThrow();
      expect(() => providerLimits({ AI_MAX_IN_FLIGHT: value })).toThrow();
    }
  });

  it('never manufactures usage for incomplete, inconsistent or out-of-range values', () => {
    expect(verifiedTokens(usage)).toEqual({ input: 41, output: 18 });
    for (const invalid of [undefined, null, {}, { ...usage, total_tokens: 58 },
      { ...usage, prompt_tokens: '41' }, { ...usage, completion_tokens: -2 },
      { ...usage, prompt_tokens: 0.1 }, { ...usage, total_tokens: Number.MAX_VALUE }]) {
      expect(verifiedTokens(invalid)).toBeNull();
    }
  });

  it('keeps Retry-After in seconds, including a provider HTTP date', () => {
    expect(retryDelay(' 9 ')).toBe(9);
    expect(retryDelay('Thu, 01 Jan 1970 00:00:05 GMT', 2000)).toBe(3);
    for (const invalid of [null, '', '15ms', '-1', '1.5', 'NaN']) expect(retryDelay(invalid)).toBeUndefined();
  });

  it('blocks the provider before dispatch when accounting fails or refuses the call', async () => {
    const meter = mockMeter();
    const send = vi.fn();
    meter.reserve.mockRejectedValueOnce(Error('internal detail')).mockResolvedValueOnce({
      allowed: false, code: 'AI_DAILY_LIMIT', retryAfter: 43,
    });
    const run = () => requestProvider(meter, spec, new AbortController().signal, send);
    expect(await run()).toEqual({ ok: false, status: 503, code: 'AI_ACCOUNTING_UNAVAILABLE' });
    expect(await run()).toEqual({ ok: false, status: 429, code: 'AI_DAILY_LIMIT', retryAfter: 43 });
    expect(send).not.toHaveBeenCalled();
    expect(meter.finish).not.toHaveBeenCalled();
  });

  it('detects cancellation while reserving and never sends, even with a late slot', async () => {
    const controller = new AbortController();
    const meter = mockMeter();
    const send = vi.fn();
    meter.reserve.mockImplementationOnce(async () => { controller.abort(); return { allowed: true, id: 'late' }; });
    await expect(requestProvider(meter, spec, controller.signal, send)).rejects.toMatchObject({ name: 'AbortError' });
    expect(send).not.toHaveBeenCalled();
    expect(meter.finish).toHaveBeenCalledWith('late', 'unknown', undefined);
  });

  it('retains an uncertain attempt after a connection failure without a second call', async () => {
    const meter = mockMeter();
    const send = vi.fn(async () => { throw Error('network'); });
    await expect(requestProvider(meter, spec, new AbortController().signal, send)).rejects.toThrow('network');
    expect(send).toHaveBeenCalledTimes(1);
    expect(meter.finish).toHaveBeenCalledWith('call', 'unknown', undefined);
  });

  it('checks the response byte limit and encoding before processing model content', async () => {
    for (const body of [' '.repeat(1_000_001) + '{}', '[]', 'null', 'invalid', new Uint8Array([123,34,255,34,58,49,125])]) {
      const meter = mockMeter();
      const result = await requestProvider(meter, spec, new AbortController().signal, async () => new Response(body));
      expect(result).toEqual({ ok: false, code: 'INVALID_AI_OUTPUT', status: 502 });
      expect(meter.finish).toHaveBeenCalledWith('call', 'unknown', undefined);
    }
  });

  it('preserves a received response when the accounting write fails', async () => {
    const meter = mockMeter();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    meter.finish.mockRejectedValueOnce(Error('internal value'));
    const send = vi.fn(async () => Response.json({ usage, choices: [] }));
    try {
      expect(await requestProvider(meter, spec, new AbortController().signal, send)).toMatchObject({ ok: true });
      expect(meter.finish).toHaveBeenCalledWith('call', 'received', usage);
      expect(send).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(warn.mock.calls)).not.toContain('internal value');
    } finally { warn.mockRestore(); }
  });

  it('forwards the throttle delay, never the upstream diagnostic', async () => {
    const app = createApp({ apiKey: 'fixture', fetchImpl: async () => new Response('private diagnostic',
      { status: 429, headers: { 'Retry-After': '37' } }) });
    const res = await request(app).post('/api/hint').send({
      task: NUMPY_DEMO_CAMPAIGN.stages[0].tasks[0], question: 'help', hintLevel: 1,
    });
    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBe('37');
    expect(res.body.code).toBe('PROVIDER_RATE_LIMIT');
    expect(JSON.stringify(res.body)).not.toContain('diagnostic');
  });
});

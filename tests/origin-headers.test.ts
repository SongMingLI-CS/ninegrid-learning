import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../server/app';

describe('browser policy for the configured deployment origin', () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ['http://127.0.0.1:8787', false],
    ['http://[::1]:8787', false],
    ['http://localhost:8787', false],
    ['https://localhost:8787', true],
    ['https://learn.example', true],
    ['http://localhost.example', true],
    ['http://localhost@learn.example', true],
    ['http://127.0.0.1:8787/path', true],
    ['invalid', true],
    [undefined, true],
  ] as const)('uses configured origin %s even if the Host header says localhost', async (origin, upgrade) => {
    vi.stubEnv('APP_ORIGIN', origin);
    const res = await request(createApp()).get('/api/status').set('Host', 'localhost:8787').expect(200);
    const csp = res.headers['content-security-policy'].split(';');
    expect(csp.includes('upgrade-insecure-requests')).toBe(upgrade);
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("img-src 'self' data: https://i.ytimg.com");
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });
});

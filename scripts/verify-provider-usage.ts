import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import type { Task } from '../shared/types';
import { createApp } from '../server/app';
import { createProviderUsage, type Reservation } from '../server/providerUsage';
import { requestProvider } from '../server/providerClient';

// Two independent API pools on the same disposable cluster. A fresh pair of
// users keeps these probes independent of the review and challenge scenarios.
export async function verifyProviderUsage(first: Pool, second: Pool) {
  const users = [randomUUID(), randomUUID()];
  for (const [i, id] of users.entries()) {
    await first.query('INSERT INTO users(id,email,password_hash) VALUES($1,$2,$3)',
      [id, 'meter-' + i + '@example.test', 'fixture-no-login']);
  }
  const spec = { userId: users[0], route: '/api/generation/stage', model: 'example', maxTokens: 8192, timeoutMs: 180000 };
  const vision = { ...spec, route: '/api/attachments/:id/analyze', maxTokens: 3000, timeoutMs: 90000 };
  const pools = [first, second];
  const single = pools.map(pool => createProviderUsage(pool, { concurrent: 1 }));
  const results = await Promise.all(single.map((meter, i) => meter.reserve(i === 0 ? spec : vision)));
  assert.equal(results.filter(r => r.allowed).length, 1);
  assert.equal(results.filter(r => !r.allowed && r.code === 'AI_CONCURRENCY_LIMIT').length, 1);
  const accept = (slot: Reservation) => { assert(slot.allowed); return slot.id; };
  const old = accept(results.find(r => r.allowed)!);
  // A live lease spans the UTC rollover even when its start was on a previous day.
  await first.query("UPDATE provider_attempts SET started_at=now()-interval '1 day', lease_until=now()+interval '1 minute' WHERE id=$1", [old]);
  const previousDay = await single[1].reserve(spec);
  assert(!previousDay.allowed && previousDay.code === 'AI_CONCURRENCY_LIMIT');
  const free = await first.connect();
  try {
    await free.query('BEGIN');
    await free.query('SELECT id FROM users WHERE id=$1 FOR UPDATE NOWAIT', [users[0]]);
    await free.query('ROLLBACK');
  } finally { free.release(); }
  // A worker crash expires its concurrency lease but never returns the daily slot.
  await first.query("UPDATE provider_attempts SET started_at=now()-interval '4 minutes',lease_until=now()-interval '1 second' WHERE id=$1", [old]);
  const next = accept(await single[1].reserve(spec));
  await single[1].finish(next, 'received', { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100 });
  await single[0].finish(next, 'unknown', null);
  const settled = (await first.query('SELECT input_tokens, output_tokens, outcome FROM provider_attempts WHERE id=$1',[next])).rows[0];
  assert.deepEqual(settled, { input_tokens: 80, output_tokens: 20, outcome: 'received' });
  const dayCount = async (user: string | null) => (await first.query(`
    SELECT count(*)::int AS n FROM provider_attempts WHERE ($1::uuid IS NULL OR user_id=$1)
    AND started_at >= date_trunc('day',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`, [user])).rows[0].n;
  const cap = (await dayCount(users[0])) + 1;
  let dispatched = 0;
  const send = async () => { dispatched++; return new Response('upstream unavailable', { status: 503 }); };
  const competing = await Promise.all(Array.from({length:8}, (_,i) =>
    requestProvider(createProviderUsage(pools[i%2], { daily: cap }), i%2 ? spec : vision,
      new AbortController().signal, send)));
  assert.equal(dispatched, 1);
  assert.equal(competing.filter(r => !r.ok && r.code === 'AI_DAILY_LIMIT' && r.retryAfter! > 0).length, 7);
  assert.equal(await dayCount(users[0]), cap);
  const account = await createProviderUsage(first, { daily: cap }).today(users[0]);
  assert.equal(account.dailyLimit, cap);
  assert.equal(account.calls.reduce((n, item) => n + item.attempts, 0), cap);
  assert.equal(account.calls.reduce((n, item) => n + item.unverified, 0), cap - 1);
  assert.equal(account.calls.find(item => item.purpose === 'stage').inputTokens, '80');
  const serviceCap = (await dayCount(null)) + 1;
  const shared = await Promise.all(pools.map((pool,i) => createProviderUsage(pool, { globalDaily: serviceCap })
    .reserve({ ...spec, userId: users[i] })));
  assert.equal(shared.filter(r => r.allowed).length, 1);
  assert.equal(shared.filter(r => !r.allowed && r.code === 'AI_DAILY_LIMIT').length, 1);
  await single[1].finish(accept(shared.find(r=>r.allowed)!), 'unknown', undefined);
  assert.equal(await dayCount(null), serviceCap);
  for (const limits of [{ daily: 0 }, { globalDaily: 0 }, { concurrent: 0 }]) {
    const stopped = await createProviderUsage(first, limits).reserve(spec);
    assert(!stopped.allowed && stopped.code === 'AI_DISABLED' && stopped.retryAfter === undefined);
  }
  const now = await first.query('SELECT id FROM provider_attempts WHERE user_id=$1', [users[1]]);
  // Only change synthetic records to simulate the UTC date boundary.
  for (const { id } of now.rows) await first.query(`UPDATE provider_attempts
    SET started_at=now()-interval '2 days',lease_until=now()-interval '47 hours' WHERE id=$1`, [id]);
  const other = { ...spec, userId: users[1] };
  const minute = await Promise.all(Array.from({ length: 22 }, (_,i) =>
    createProviderUsage(pools[i%2], {}).reserve(other)));
  assert.equal(minute.filter(r => r.allowed).length, 20);
  assert.equal(minute.filter(r => !r.allowed && r.code === 'RATE_LIMITED').length, 2);
  const afterText = await createProviderUsage(first, {}).reserve({ ...vision, userId: users[1] });
  assert(afterText.allowed);
  await first.query("UPDATE provider_attempts SET outcome='unknown', finished_at=now() WHERE user_id=ANY($1::uuid[]) AND outcome='pending' AND lease_until>now()",[users]);
}

// Exercise the public HTTP path as well as the ledger. Only the injected
// in-memory responder is allowed to see the synthetic request.
export async function verifyProviderHttp(pool: Pool, task: Task) {
  const email = 'account-limits@example.test';
  const password = randomUUID();
  const sessionSecret = randomUUID();
  const dispatched: string[] = [];
  const fetchImpl: typeof fetch = async (_path, init) => {
    const payload = JSON.parse(String(init?.body));
    dispatched.push(payload.model);
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture-server');
    return Response.json({ choices: [{ finish_reason: 'stop',
      message: { content: JSON.stringify({ hint: 'Try one example', level: 1 }) } }],
      usage: { prompt_tokens: 19, completion_tokens: 4, total_tokens: 23 } });
  };
  for (const daily of [0, 1]) {
    const app = createApp({ apiKey: 'fixture-server', model: 'server-choice', fetchImpl,
      auth: { pool, sessionSecret, secureCookie: false }, providerLimits: { daily } });
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', resolve));
    try {
      console.log('Account limits HTTP, daily =', daily);
      const agent = request.agent('http://127.0.0.1:' + (server.address() as AddressInfo).port);
      const csrf = async () => (await agent.get('/api/auth/csrf').expect(200)).body.token;
      const signinToken = await csrf();
      const login = await agent.post(daily ? '/api/auth/login' : '/api/auth/register')
        .set('x-csrf-token', signinToken).send({ email, password }).expect(daily ? 200 : 201);
      const user = login.body.user.id;
      console.log('Synthetic account session established');
      const token = await csrf();
      const send = (account: string) => agent.post('/api/hint').set('x-expected-user-id', account)
        .set('x-csrf-token', token).send({ task, question: 'What is a row?', hintLevel: 1,
          model: 'client-choice', apiKey: 'fixture-client' });
      assert.equal((await send(randomUUID()).expect(409)).body.code, 'ACCOUNT_CHANGED');
      if (daily === 0) {
        const paused = await send(user).expect(429);
        assert.equal(paused.body.code, 'AI_DISABLED');
        assert.equal(paused.headers['retry-after'], undefined);
        assert.deepEqual(dispatched, []);
      } else {
        await send(user).expect(200);
        const refused = await send(user).expect(429);
        assert.equal(refused.body.code, 'AI_DAILY_LIMIT');
        assert(Number(refused.headers['retry-after']) >= 1);
        assert.deepEqual(dispatched, ['server-choice']);
      }
      console.log('Dispatch assertions verified');
      const usage = (await agent.get('/api/ai/usage').set('x-expected-user-id', user).expect(200)).body;
      assert.equal(usage.dailyLimit, daily);
      assert.equal(usage.calls.length, daily);
      if (daily) {
        assert.equal(usage.calls[0].inputTokens, '19');
        assert.equal(usage.calls[0].outputTokens, '4');
        assert.equal(usage.calls[0].unverified, 0);
        const entry = await pool.query('SELECT to_jsonb(a) AS item FROM provider_attempts a WHERE user_id=$1', [user]);
        assert.equal(entry.rows[0].item.model, 'server-choice');
        assert.doesNotMatch(JSON.stringify(entry.rows), /fixture-|client-choice|What is a row|Try one example|@example/);
      }
      await agent.post('/api/auth/logout').set('x-csrf-token', token).expect(204);
      await agent.get('/api/ai/usage').expect(401);
    } finally { await new Promise<void>(done => server.close(() => done())); }
  }
}

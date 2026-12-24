import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Pool } from 'pg';
import request from 'supertest';
import type { Express } from 'express';

// The harness stops the writer before taking any snapshot. Discover tables so
// a later migration cannot silently fall outside the recovery comparison.
export async function snapshot(pool: Pool, options: { emptySessions?: boolean } = {}) {
  const tables = await pool.query<{ tablename: string }>(
    "SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename");
  const result: Record<string, { rows: number; sha256: string }> = {};
  for (const { tablename } of tables.rows) {
    assert.match(tablename, /^[a-z][a-z0-9_]*$/);
    const { rows } = await pool.query<{ record: string }>(
      `SELECT to_jsonb(t)::text AS record FROM public."${tablename}" t ORDER BY to_jsonb(t)::text COLLATE "C"`);
    const hash = createHash('sha256');
    for (const row of rows) hash.update(row.record).update('\n');
    result[tablename] = { rows: rows.length, sha256: hash.digest('hex') };
  }
  for (const table of ['schema_migrations', 'users', 'user_sessions', 'user_current_seasons',
    'user_profiles', 'inventory_item_preferences', 'generation_drafts', 'review_receipts', 'attachments',
    'season_collectible_claims', 'provider_attempts', 'trade_cancellations']) {
    if (table === 'user_sessions' && options.emptySessions) {
      assert.equal(result[table].rows, 0);
      continue;
    }
    assert(result[table]?.rows > 0, `No recovery fixture for ${table}`);
  }
  return result;
}

type RecoverySample = {
  owner: string; oldCookie: string; seasonId: string; taskId: string;
  current: unknown; drafts: unknown; exclusiveItem: string;
  attachmentId: string; purchaseId: string; purchase: unknown;
};

export async function verifyRestore(
  pool: Pool, directory: string, app: Express, before: Awaited<ReturnType<typeof snapshot>>, sample: RecoverySample,
) {
  // Only the disposable copy may invalidate sessions. Compare all rows first.
  assert.equal((await pool.query('SELECT current_database() AS name')).rows[0].name, 'ninegrid_restore');
  assert.deepEqual(await snapshot(pool), before);
  const files = await pool.query('SELECT id,storage_key,byte_size,sha256 FROM attachments');
  for (const file of files.rows) {
    assert.match(file.storage_key, /^[0-9a-f-]{36}\.webp$/i);
    const image = await readFile(join(directory, file.storage_key));
    assert.equal(image.length, file.byte_size);
    assert.equal(createHash('sha256').update(image).digest('hex'), file.sha256);
  }
  const expected = files.rows.find(file => file.id === sample.attachmentId);
  assert(expected);
  assert.equal((await pool.query('DELETE FROM user_sessions')).rowCount, before.user_sessions.rows);
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise<void>((done, reject) => { server.once('listening', done); server.once('error', reject); });
    const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    await request(origin).get('/api/wallet').set('Cookie', sample.oldCookie).expect(401);
    const account = request.agent(origin);
    const csrf = async () => (await account.get('/api/auth/csrf').expect(200)).body.token as string;
    const token = await csrf();
    const login = await account.post('/api/auth/login').set('x-csrf-token', token)
      .send({ email: 'integration-a@example.com', password: 'independent-test-passphrase-2026' }).expect(200);
    assert.equal(login.body.user.id, sample.owner);
    const read = (path: string) => account.get(path).set('x-expected-user-id', sample.owner).expect(200);
    assert.deepEqual((await read('/api/seasons/current')).body, sample.current);
    const archive = (await read('/api/seasons/' + sample.seasonId)).body.season;
    assert.equal(archive.state.progress[sample.taskId].verification, 'ai');
    assert.deepEqual((await read('/api/generation-drafts')).body.drafts, sample.drafts);
    const profile = (await read('/api/profile')).body;
    assert.equal(profile.profile.nickname, '测试行动者');
    assert.equal(profile.seasonalCollectibles[0].claimed, true);
    const inventory = (await read('/api/inventory')).body.items;
    assert(inventory.some((item: { item_id: string; is_locked: boolean; is_showcased: boolean }) =>
      item.item_id === sample.exclusiveItem && item.is_locked && item.is_showcased));
    const file = await read('/api/attachments/' + sample.attachmentId);
    assert.equal(file.headers['cache-control'], 'private, no-store');
    assert.equal(createHash('sha256').update(file.body).digest('hex'), expected.sha256);
    const replay = await account.post('/api/shop/purchase').set('x-csrf-token', await csrf())
      .set('x-expected-user-id', sample.owner)
      .send({ operationId: sample.purchaseId, boxId: 'small-safe', quantity: 3 }).expect(200);
    assert.equal(replay.body.idempotent, true);
    assert.deepEqual(replay.body.purchase, sample.purchase);
  } finally {
    await new Promise<void>(done => server.close(() => done()));
  }
  const after = await snapshot(pool);
  // Login must establish a new session, but opening the archive and replaying
  // a receipt must not mutate any other table, including balances or stock.
  assert.notEqual(after.user_sessions.sha256, before.user_sessions.sha256);
  assert.deepEqual(after, { ...before, user_sessions: after.user_sessions });
}

import { describe, expect, it } from 'vitest';
import { DataType, newDb } from 'pg-mem';
import { randomUUID } from 'node:crypto';
import express from 'express';
import session from 'express-session';
import request from 'supertest';
import type { Pool } from 'pg';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { mountArchiveRoutes, persistEvaluation } from '../server/archive';
import { publicSale } from '../server/economyReceipts';
import { mountAttachmentRoutes } from '../server/attachments';
import { mountGenerationDraftRoutes } from '../server/generationDrafts';
import { COLLECTION_CATALOG, CATALOG_RARITY_COUNTS } from '../shared/catalog';
import { exportState, importState } from '../src/lib/storage';
import { DEMO_CAMPAIGN } from '../src/lib/demo';
import { NUMPY_DEMO_CAMPAIGN } from '../src/lib/numpyDemo';
import { createProgressForCampaign } from '../src/lib/engine';
import { completeTask, markSelfChecked, setEvidence, setEvaluation } from '../src/lib/engine';
import type { LearningState } from '../shared/types';

async function fixture() {
  const memory = newDb();
  memory.public.registerFunction({ name: 'gen_random_uuid', returns: DataType.uuid, impure: true, implementation: randomUUID });
  const adapter = memory.adapters.createPg();
  const pool = new adapter.Pool() as unknown as Pool;
  await pool.query('CREATE TABLE users (id uuid PRIMARY KEY)');
  await pool.query("INSERT INTO users (id) VALUES ('00000000-0000-4000-8000-000000000001'),('00000000-0000-4000-8000-000000000002')");
  await pool.query("CREATE TABLE seasons (id uuid PRIMARY KEY, owner_user_id uuid NOT NULL, campaign_id text NOT NULL, title text NOT NULL, revision integer NOT NULL DEFAULT 1, state jsonb NOT NULL, lifecycle_status text NOT NULL DEFAULT 'active', created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE(owner_user_id,campaign_id))");
  await pool.query('CREATE TABLE user_current_seasons(user_id uuid PRIMARY KEY,season_id uuid,revision integer NOT NULL DEFAULT 1,updated_at timestamptz NOT NULL DEFAULT now())');
  await pool.query('CREATE TABLE reward_ledger (id uuid PRIMARY KEY, user_id uuid NOT NULL, season_id uuid NOT NULL, task_id text NOT NULL, kind text NOT NULL, idempotency_key text NOT NULL, reward jsonb NOT NULL, economy_version text NOT NULL DEFAULT \'2026-10-v1\', created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(user_id,idempotency_key))');
  await pool.query(`CREATE TABLE review_receipts (
    user_id uuid NOT NULL, operation_id uuid NOT NULL, season_id uuid NOT NULL, task_id text NOT NULL,
    review_number integer NOT NULL, request_hash text NOT NULL, confirmed_at timestamptz NOT NULL,
    due_at timestamptz NOT NULL, credited_coins bigint NOT NULL, reward_entry_id uuid, accepted_revision integer NOT NULL,
    PRIMARY KEY (user_id,operation_id), UNIQUE (season_id,task_id,review_number))`);
  await pool.query('CREATE TABLE wallets (user_id uuid NOT NULL, currency text NOT NULL, balance bigint NOT NULL DEFAULT 0, PRIMARY KEY(user_id,currency))');
  await pool.query('CREATE TABLE inventory_items (user_id uuid NOT NULL, item_id text NOT NULL, definition jsonb NOT NULL, quantity integer NOT NULL DEFAULT 0, acquired_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(user_id,item_id))');
  await pool.query('CREATE TABLE inventory_acquisitions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),user_id uuid NOT NULL,item_id text NOT NULL,quantity integer NOT NULL,source_type text NOT NULL,source_id text NOT NULL,season_id uuid,task_id text,created_at timestamptz NOT NULL DEFAULT now())');
  await pool.query('CREATE TABLE season_collectibles (season_id uuid PRIMARY KEY,owner_user_id uuid NOT NULL,item_id text NOT NULL,reward_key text NOT NULL,definition jsonb NOT NULL,final_task_id text NOT NULL,gate_task_ids text[] NOT NULL,reward_version integer NOT NULL DEFAULT 1,claimed_at timestamptz,evidence_sha256 text,created_at timestamptz NOT NULL DEFAULT now())');
  await pool.query('CREATE TABLE season_collectible_claims (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),owner_user_id uuid NOT NULL,season_id uuid NOT NULL,reward_key text NOT NULL,item_id text NOT NULL,evidence_sha256 text NOT NULL,reward_version integer NOT NULL DEFAULT 1,claimed_at timestamptz NOT NULL DEFAULT now(),UNIQUE(owner_user_id,reward_key),UNIQUE(owner_user_id,season_id))');
  await pool.query('CREATE TABLE inventory_item_preferences (user_id uuid NOT NULL,item_id text NOT NULL,is_locked boolean NOT NULL DEFAULT false,is_showcased boolean NOT NULL DEFAULT false,showcase_order smallint NOT NULL DEFAULT 0,updated_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(user_id,item_id))');
  await pool.query(`CREATE TABLE trade_cancellations (
    user_id uuid NOT NULL, operation_id uuid NOT NULL, kind text NOT NULL,
    cancelled_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (user_id, operation_id))`);
  await pool.query(`CREATE TABLE economy_operations (
    user_id uuid NOT NULL, operation_id uuid NOT NULL, kind text NOT NULL, request_hash text NOT NULL, result jsonb NOT NULL,
    pool_version text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(user_id,operation_id))`);
  await pool.query(`CREATE TABLE challenge_runs (
    id uuid PRIMARY KEY, user_id uuid NOT NULL, tier text, status text, entry_fee integer, reward_item jsonb,
    reward_coins integer, draw_audit jsonb, pool_version text, started_at timestamptz, settled_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now())`);
  await pool.query('CREATE TABLE inventory_sales (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),user_id uuid NOT NULL,operation_id uuid NOT NULL,items jsonb NOT NULL,coins bigint NOT NULL CHECK(coins>0),request_hash text,economy_version text NOT NULL DEFAULT \'2026-10-v1\',created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(user_id,operation_id))');
  await pool.query('CREATE TABLE task_evaluations (id uuid PRIMARY KEY, owner_user_id uuid NOT NULL, season_id uuid NOT NULL, task_id text NOT NULL, evidence_sha256 text NOT NULL, evaluation jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(owner_user_id,season_id,task_id,evidence_sha256))');
  await pool.query("CREATE TABLE legacy_imports (id uuid PRIMARY KEY, owner_user_id uuid NOT NULL, source_sha256 text NOT NULL, season_ids uuid[] NOT NULL DEFAULT '{}', imported_at timestamptz NOT NULL DEFAULT now(), UNIQUE(owner_user_id,source_sha256))");
  await pool.query('CREATE TABLE attachments (id uuid PRIMARY KEY, owner_user_id uuid NOT NULL, season_id uuid NOT NULL, task_id text NOT NULL, storage_key text UNIQUE NOT NULL, mime_type text NOT NULL, byte_size integer NOT NULL, width integer NOT NULL, height integer NOT NULL, sha256 text NOT NULL, created_at timestamptz NOT NULL DEFAULT now())');
  await pool.query("CREATE TABLE generation_drafts (id uuid PRIMARY KEY, owner_user_id uuid NOT NULL, input_fingerprint text NOT NULL, input jsonb NOT NULL, rules_version integer NOT NULL, outline jsonb, batches jsonb NOT NULL DEFAULT '{}'::jsonb, status text NOT NULL, progress jsonb NOT NULL DEFAULT '{}'::jsonb, failure jsonb, final_campaign jsonb, activated_season_id uuid, revision integer NOT NULL DEFAULT 1, expires_at timestamptz NOT NULL DEFAULT (now() + interval '30 days'), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE(owner_user_id,input_fingerprint))");
  const app = express(); app.use(express.json({ limit: '10mb' }));
  app.use(session({ secret: 'archive-test-secret-that-is-long-enough', resave: false, saveUninitialized: true }));
  app.use((req, _res, next) => { (req.session as typeof req.session & { userId?: string }).userId = req.header('x-test-user') ?? '00000000-0000-4000-8000-000000000001'; next(); });
  mountArchiveRoutes(app, { pool });
  mountGenerationDraftRoutes(app, { pool });
  const directory = await mkdtemp(join(tmpdir(), 'ninegrid-attachments-'));
  mountAttachmentRoutes(app, { pool, directory, apiKey: 'vision-test-only', fetchImpl: async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    const message = body.messages[1].content;
    expect(message.some((part: { type: string; image_url?: { url?: string } }) => part.type === 'image_url' && part.image_url?.url?.startsWith('data:image/webp;base64,'))).toBe(true);
    return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ recognizedText: 'shape', analysis: 'The image illustrates array dimensions.', uncertainties: [], nextStep: 'Explain the dimensions without looking.' }) } }] }), { status: 200 });
  } });
  return { app, pool, directory };
}

function state(): LearningState {
  return { version: 2, campaign: structuredClone(DEMO_CAMPAIGN), progress: createProgressForCampaign(DEMO_CAMPAIGN), reviews: [], notes: {}, wallet: { currency: 'learning-coin', balance: 0 }, inventory: {}, rewardLedger: [] };
}

describe('server-owned learning archives', () => {
  it('defines the complete catalog by distinct rarity counts, separate from owned inventory', () => {
    expect(COLLECTION_CATALOG).toHaveLength(155);
    expect(CATALOG_RARITY_COUNTS).toEqual({ 'small-purple': 45, 'small-gold': 35, 'large-gold': 15, 'small-red': 35, 'large-red': 25 });
    expect(new Set(COLLECTION_CATALOG.map(item => item.id)).size).toBe(155);
    expect(COLLECTION_CATALOG.every(item => item.displayValue > item.sellPrice && item.imageKey && item.version === 2)).toBe(true);
  });

  it('fences delayed purchases after an explicit cancel and returns the real result when commit wins', async () => {
    const { app, pool, directory } = await fixture();
    const owner = '00000000-0000-4000-8000-000000000001';
    const other = '00000000-0000-4000-8000-000000000002';
    const op = '80000000-0000-4000-8000-000000000011';
    const late = '80000000-0000-4000-8000-000000000012';
    const cancel = (id: string, expectedUserId = owner, kind = 'purchase') =>
      request(app).post('/api/operations/' + id + '/cancel').send({ expectedUserId, kind });
    const buy = (operationId: string) =>
      request(app).post('/api/shop/purchase').send({ operationId, boxId: 'small-safe', quantity: 1 });
    try {
      await pool.query("INSERT INTO wallets(user_id,currency,balance) VALUES($1,'learning-coin',1000000)", [owner]);
      await cancel(op, other).expect(409);
      const stop = await cancel(op).expect(200);
      expect(stop.body).toMatchObject({ status: 'cancelled', operationId: op, kind: 'purchase' });
      expect((await cancel(op).expect(200)).body).toEqual(stop.body);
      await cancel(op, owner, 'sale').expect(409);
      expect((await buy(op).expect(409)).body.error).toBe('OPERATION_CANCELLED');
      expect((await request(app).get('/api/operations/' + op + '?kind=purchase').expect(200)).body).toEqual(stop.body);
      await request(app).get('/api/operations/' + op + '?kind=purchase').set('x-test-user', other).expect(404);
      const committed = await buy(late).expect(201);
      expect((await cancel(late).expect(200)).body.result).toEqual(committed.body.purchase);
      expect(Number((await pool.query('SELECT balance FROM wallets WHERE user_id=$1', [owner])).rows[0].balance)).toBe(800000);
    } finally {
      await pool.end();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('confirms a single box debit and reuses its saved opening after response loss', async () => {
    const { app, pool, directory } = await fixture();
    const owner = '00000000-0000-4000-8000-000000000001';
    const other = '00000000-0000-4000-8000-000000000002';
    const purchase = { operationId: '80000000-0000-4000-8000-000000000001', boxId: 'small-safe', quantity: 2, expectedUserId: owner };
    const opening = { ...purchase, quantity: 1, operationId: '80000000-0000-4000-8000-000000000002' };
    try {
      await pool.query("INSERT INTO wallets(user_id,currency,balance) VALUES($1,'learning-coin',1000000)", [owner]);
      await request(app).post('/api/shop/purchase').send({ ...purchase, expectedUserId: other }).expect(409);
      await request(app).post('/api/shop/purchase').send({ ...purchase, economyVersion: 'obsolete' }).expect(409);
      await request(app).post('/api/shop/purchase').send({ ...purchase, expectedTotal: 1 }).expect(409);
      const bought = await request(app).post('/api/shop/purchase').send(purchase).expect(201);
      const duplicate = await request(app).post('/api/shop/purchase').send(purchase).expect(200);
      expect(duplicate.body).toMatchObject({ idempotent: true, purchase: bought.body.purchase });
      expect(bought.body.purchase.balance).toBe(600000);
      await request(app).post('/api/shop/purchase').send({ ...purchase, quantity: 1 }).expect(409);
      const opened = await request(app).post('/api/inventory/open').send(opening).expect(201);
      const replay = await request(app).post('/api/inventory/open').send(opening).expect(200);
      expect(replay.body.opening).toEqual(opened.body.opening);
      const confirm = await request(app).get('/api/operations/' + opening.operationId + '?kind=open').expect(200);
      expect(confirm.body.result).toEqual(opened.body.opening);
      await request(app).get('/api/operations/' + opening.operationId + '?kind=open').set('x-test-user', other).expect(404);
      expect(Number((await pool.query('SELECT balance FROM wallets WHERE user_id=$1', [owner])).rows[0].balance)).toBe(600000);
      const stock = await pool.query('SELECT quantity FROM inventory_items WHERE user_id=$1 AND item_id=$2', [owner, bought.body.purchase.itemId]);
      expect(stock.rows).toEqual([{ quantity: 1 }]);
      const acquisitions = await pool.query('SELECT source_type FROM inventory_acquisitions WHERE user_id=$1 ORDER BY source_type', [owner]);
      expect(acquisitions.rows).toEqual([{ source_type: 'box-open' }, { source_type: 'purchase' }]);
      expect((await pool.query('SELECT operation_id FROM economy_operations WHERE user_id=$1', [owner])).rows).toHaveLength(2);
    } finally {
      await pool.end();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('publishes exact positive sale amounts and omits private columns', () => {
    const row = { operation_id: randomUUID(), items: [], economy_version: 'v1', created_at: new Date(),
      request_hash: 'private', user_id: randomUUID() };
    const expected = { operation_id: row.operation_id, items: [], economy_version: 'v1', created_at: row.created_at };
    for (const coins of [1, '1', 1n]) expect(publicSale({ ...row, coins })).toEqual({ ...expected, coins: 1 });
    expect(publicSale({ ...row, coins: '9007199254740991' }).coins).toBe(Number.MAX_SAFE_INTEGER);
    for (const coins of ['9007199254740992', 9007199254740993n, Number.MAX_SAFE_INTEGER + 1, 0, -1,
      1.5, NaN, Infinity, '0', '01', '1e3', ' 3', '3.0', '', true, null, undefined]) {
      expect(() => publicSale({ ...row, coins })).toThrow('INVALID_SALE_AMOUNT');
    }
  });

  it('settles account warehouse sales atomically, honors lock, and deduplicates operation IDs', async () => {
    const { app, pool, directory } = await fixture();
    const owner = '00000000-0000-4000-8000-000000000001';
    const other = '00000000-0000-4000-8000-000000000002';
    const item = COLLECTION_CATALOG[0];
    await pool.query('INSERT INTO inventory_items(user_id,item_id,definition,quantity) VALUES($1,$2,$3,1)', [owner, item.id, JSON.stringify(item)]);
    await pool.query('INSERT INTO inventory_items(user_id,item_id,definition,quantity) VALUES($1,$2,$3,1)', [other, item.id, JSON.stringify(item)]);
    const preferences = (user: string, locked: boolean) => request(app).post('/api/inventory/preferences').set('x-test-user', user).send({ items: [{ itemId: item.id, locked, showcased: false }] });
    await preferences(owner, true).expect(200);
    const op = '10000000-0000-4000-8000-000000000001';
    const lockedResponse = await request(app).post('/api/inventory/sell').set('x-test-user', owner).send({ operationId: op, items: [{ itemId: item.id, quantity: 1 }] });
    expect(lockedResponse.status, lockedResponse.text).toBe(409);
    expect(lockedResponse.body.error).toBe('ITEM_LOCKED');
    await preferences(owner, false).expect(200);
    const sale = () => request(app).post('/api/inventory/sell').set('x-test-user', owner).send({ operationId: op, items: [{ itemId: item.id, quantity: 1 }] });
    const first = await sale().expect(200);
    expect(first.body.sale.coins).toBe(item.sellPrice);
    expect(first.body.sale).toEqual({
      operation_id: op, items: expect.any(Array), coins: item.sellPrice,
      economy_version: expect.any(String), created_at: expect.any(String),
    });
    const lookup = (user: string, kind: string) =>
      request(app).get('/api/operations/' + op + '?kind=' + kind).set('x-test-user', user);
    const receipt = await lookup(owner, 'sale').expect(200);
    expect(receipt.body).toMatchObject({ operationId: op, kind: 'sale', result: { operation_id: op, coins: item.sellPrice } });
    expect(receipt.body.result.request_hash).toBeUndefined();
    expect(receipt.body.result).toEqual(first.body.sale);
    const committed = await request(app).post('/api/operations/' + op + '/cancel')
      .send({ expectedUserId: owner, kind: 'sale' }).expect(200);
    expect(committed.body.result).toEqual(first.body.sale);
    const inventory = (await request(app).get('/api/inventory').expect(200)).body;
    expect(inventory.sales).toEqual([first.body.sale]);
    expect(inventory.transactions).toEqual([{ ...first.body.sale, kind: 'sale' }]);
    expect(receipt.headers['cache-control']).toContain('no-store');
    await lookup(other, 'sale').expect(404);
    await lookup(owner, 'unknown').expect(400);
    await lookup(owner, 'purchase').expect(409);
    await request(app).post('/api/shop/purchase').set('x-test-user', owner)
      .send({ operationId: op, boxId: 'small-safe', quantity: 1 }).expect(409);
    const repeated = await sale(); expect(repeated.status, repeated.text).toBe(200); expect(repeated.body.idempotent).toBe(true);
    expect(repeated.body.sale).toEqual(first.body.sale);
    await request(app).post('/api/inventory/sell').set('x-test-user', owner).send({ operationId: '20000000-0000-4000-8000-000000000002', items: [{ itemId: item.id, quantity: 1 }] }).expect(409);
    const [held, wallet, sales, otherHeld] = await Promise.all([
      pool.query('SELECT quantity FROM inventory_items WHERE user_id=$1 AND item_id=$2', [owner, item.id]),
      pool.query("SELECT balance FROM wallets WHERE user_id=$1 AND currency='learning-coin'", [owner]),
      pool.query('SELECT count(*)::int AS count FROM inventory_sales WHERE user_id=$1', [owner]),
      pool.query('SELECT quantity FROM inventory_items WHERE user_id=$1 AND item_id=$2', [other, item.id]),
    ]);
    expect(Number(held.rows[0].quantity)).toBe(0);
    expect(Number(wallet.rows[0].balance)).toBe(item.sellPrice);
    expect(sales.rows[0].count).toBe(1);
    expect(Number(otherHeld.rows[0].quantity)).toBe(1);
    await pool.end(); await rm(directory, { recursive: true, force: true });
  });
  it('isolates server generation drafts by owner and activates one finalized season idempotently', async () => {
    const { app, pool, directory } = await fixture();
    const owner = '00000000-0000-4000-8000-000000000001';
    const other = '00000000-0000-4000-8000-000000000002';
    const campaign = structuredClone(NUMPY_DEMO_CAMPAIGN);
    const input = { goal: campaign.goal, level: campaign.level, days: campaign.days, dailyMinutes: campaign.dailyMinutes, ultimateReward: campaign.ultimateReward, desiredArtifact: campaign.desiredArtifact, language: campaign.language };
    const created = await request(app).post('/api/generation-drafts').set('x-test-user', owner).send({ input, rulesVersion: 4, apiKey: 'must-not-be-saved' }).expect(201);
    expect(JSON.stringify(created.body)).not.toContain('must-not-be-saved');
    const id = created.body.draft.id;
    expect((await request(app).get('/api/generation-drafts').set('x-test-user', other)).body.drafts).toHaveLength(0);
    await request(app).get('/api/generation-drafts').set('x-test-user', owner).expect(200).then(res => expect(res.body.drafts[0].id).toBe(id));
    await request(app).get('/api/generation-drafts').set('x-test-user', owner).set('x-expected-user-id', other)
      .expect(409).then(res => expect(res.body.code).toBe('ACCOUNT_CHANGED'));
    await request(app).patch('/api/generation-drafts/' + id).set('x-test-user', owner)
      .send({ revision: 1, status: 'failed', expectedUserId: other }).expect(409)
      .then(res => expect(res.body.code).toBe('ACCOUNT_CHANGED'));
    await request(app).get('/api/generation-drafts').set('x-test-user', owner).set('x-expected-user-id', owner)
      .expect(200).then(res => expect(res.body.drafts[0].revision).toBe(1));
    await request(app).patch(`/api/generation-drafts/${id}`).set('x-test-user', other).send({ revision: 1, status: 'failed' }).expect(404);
    await request(app).patch(`/api/generation-drafts/${id}`).set('x-test-user', owner).send({ status: 'generating' }).expect(400).then(res => expect(res.body.code).toBe('DRAFT_REVISION_REQUIRED'));
    await request(app).patch(`/api/generation-drafts/${id}`).set('x-test-user', owner).send({ revision: '1', status: 'generating' }).expect(400).then(res => expect(res.body.code).toBe('DRAFT_REVISION_REQUIRED'));
    const firstDevice = await request(app).patch(`/api/generation-drafts/${id}`).set('x-test-user', owner).send({ revision: created.body.draft.revision, status: 'generating' }).expect(200);
    await request(app).patch(`/api/generation-drafts/${id}`).set('x-test-user', owner).send({ revision: created.body.draft.revision, status: 'partial' }).expect(409).then(res => expect(res.body.code).toBe('DRAFT_REVISION_CONFLICT'));
    const ready = await request(app).patch(`/api/generation-drafts/${id}`).set('x-test-user', owner).send({ revision: firstDevice.body.draft.revision, status: 'awaiting-confirmation', finalCampaign: campaign }).expect(200);
    expect(ready.body.draft.status).toBe('awaiting-confirmation');
    const activate = (changes: Record<string, unknown> = {}) => request(app)
      .post('/api/generation-drafts/' + id + '/activate').set('x-test-user', owner)
      .send({ draftRevision: ready.body.draft.revision, campaignId: campaign.id, expectedUserId: owner, ...changes });
    await activate({ expectedUserId: other }).expect(409);
    await activate({ draftRevision: firstDevice.body.draft.revision }).expect(409);
    await activate({ campaignId: 'different-course' }).expect(409);
    expect((await pool.query('SELECT id FROM seasons WHERE owner_user_id=$1', [owner])).rows).toHaveLength(0);
    const first = await activate().expect(201);
    await activate({ campaignId: 'different-course' }).expect(409);
    expect((await activate().expect(200)).body.idempotent).toBe(true);
    const again = await request(app).post(`/api/generation-drafts/${id}/activate`).set('x-test-user', owner).expect(200);
    expect(again.body.idempotent).toBe(true);
    expect(again.body.season.id).toBe(first.body.season.id);
    expect((await pool.query('SELECT id FROM seasons WHERE owner_user_id=$1', [owner])).rows).toHaveLength(1);
    await pool.end(); await rm(directory, { recursive: true, force: true });
  });

  it('resumes the second generation after the first activation without using another slot', async () => {
    const { app, pool, directory } = await fixture();
    const { goal, level, days, dailyMinutes, ultimateReward } = NUMPY_DEMO_CAMPAIGN;
    const input = { goal, level, days, dailyMinutes, ultimateReward };
    const create = () => request(app).post('/api/generation-drafts').send({ input, rulesVersion: 4 });
    try {
      const first = (await create().expect(201)).body.draft;
      await request(app).patch('/api/generation-drafts/' + first.id)
        .send({ revision: 1, status: 'awaiting-confirmation', finalCampaign: NUMPY_DEMO_CAMPAIGN }).expect(200);
      await request(app).post('/api/generation-drafts/' + first.id + '/activate').expect(201);
      const second = (await create().expect(201)).body.draft;
      expect(second.id).not.toBe(first.id);
      const checkpoint = await request(app).patch('/api/generation-drafts/' + second.id)
        .send({ revision: 1, status: 'partial', progress: { completedTasks: 5 } }).expect(200);
      const resume = await create().expect(200);
      expect(resume.body).toMatchObject({ reused: true, draft: {
        id: second.id, revision: checkpoint.body.draft.revision, progress: { completedTasks: 5 },
      } });
      const list = await request(app).get('/api/generation-drafts').expect(200);
      expect(list.body.drafts.map((item: { id: string }) => item.id)).toEqual([second.id]);
    } finally {
      await pool.end();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('enforces the same account limit on revival through POST and PATCH', async () => {
    const { app, pool, directory } = await fixture();
    const { goal, level, days, dailyMinutes, ultimateReward } = NUMPY_DEMO_CAMPAIGN;
    const create = (i: number) => request(app).post('/api/generation-drafts').send({
      input: { goal: goal + i, level, days, dailyMinutes, ultimateReward }, rulesVersion: 4,
    });
    try {
      const first = (await create(0).expect(201)).body.draft;
      const endpoint = '/api/generation-drafts/' + first.id;
      const cancelled = (await request(app).patch(endpoint).send({ revision: 1, status: 'cancelled' }).expect(200)).body.draft;
      for (let i = 1; i <= 3; i++) await create(i).expect(201);
      expect((await create(0).expect(429)).body.code).toBe('DRAFT_LIMIT');
      const blocked = await request(app).patch(endpoint).send({ revision: cancelled.revision, status: 'partial' }).expect(429);
      expect(blocked.body.code).toBe('DRAFT_LIMIT');
      const stored = await pool.query('SELECT status, revision FROM generation_drafts WHERE id=$1', [first.id]);
      expect(stored.rows[0]).toEqual({ status: 'cancelled', revision: cancelled.revision });
    } finally {
      await pool.end();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('binds one non-sellable season collectible to the final verified project and deduplicates regenerated targets', async () => {
    const { app, pool, directory } = await fixture();
    const owner = '00000000-0000-4000-8000-000000000001';
    const input = { goal: 'Build a practical NumPy data cleaning project', level: 'knows ndarray', days: 28, dailyMinutes: 60, ultimateReward: 'A tested data cleaning notebook', desiredArtifact: 'A tested data cleaning notebook', language: 'en' as const };
    const makeCampaign = (id: string) => {
      const campaign = structuredClone(NUMPY_DEMO_CAMPAIGN);
      campaign.id = id;
      campaign.goal = input.goal; campaign.level = input.level; campaign.days = input.days; campaign.dailyMinutes = input.dailyMinutes; campaign.ultimateReward = input.ultimateReward; campaign.desiredArtifact = input.desiredArtifact; campaign.language = input.language;
      const finalTaskId = campaign.stages.at(-1)!.gateTaskIds![0];
      campaign.seasonalCollectible = { id: 'untrusted-model-id', name: '坐标校准章', story: '记录一次独立完成的数据定位成果。', appearance: '深色金属圆章，表面刻有抽象坐标线。', abilityOutcome: '交付并解释经过验证的数据清理项目。', rewardKey: '0'.repeat(64), finalTaskId, displayValue: 1_600_000 };
      return campaign;
    };
    async function activate(campaignId: string) {
      const campaign = makeCampaign(campaignId);
      const draft = await request(app).post('/api/generation-drafts').set('x-test-user', owner).send({ input, rulesVersion: 4 }).expect(201);
      await request(app).patch(`/api/generation-drafts/${draft.body.draft.id}`).set('x-test-user', owner).send({ revision: 1, status: 'awaiting-confirmation', finalCampaign: campaign }).expect(200);
      return request(app).post(`/api/generation-drafts/${draft.body.draft.id}/activate`).set('x-test-user', owner).expect(201);
    }
    async function prepareAndSettle(season: any) {
      const learning = structuredClone(season.state) as LearningState;
      const collectible = learning.campaign.seasonalCollectible!;
      const finalTaskId = collectible.finalTaskId;
      const evidence = 'I completed the final data cleaning project and checked its output against the acceptance criteria.';
      for (const task of learning.campaign.stages.flatMap(stage => stage.tasks)) {
        const taskEvidence = task.id === finalTaskId ? evidence : `Completed and verified prerequisite output for ${task.title}.`;
        const completedAt = new Date().toISOString();
        learning.progress[task.id] = {
          completedObjectives: task.objectives.map(objective => objective.id), evidence: taskEvidence,
          status: 'completed', verification: task.id === finalTaskId ? 'self' : 'ai', selfChecked: true, completedAt,
          evaluation: { passed: true, score: 92, feedback: 'Evidence supports the final project.', gaps: [], nextStep: 'Review the saved artifact.' },
          evaluationSource: 'ai', evaluationEvidence: taskEvidence,
        };
        learning.reviews.push({ taskId: task.id, dueAt: completedAt, interval: 1, ease: 2.5, repetitions: 0, history: [] });
      }
      await pool.query('UPDATE seasons SET state=$1 WHERE id=$2', [JSON.stringify(learning), season.id]);
      await pool.query('INSERT INTO task_evaluations(id,owner_user_id,season_id,task_id,evidence_sha256,evaluation) VALUES($1,$2,$3,$4,$5,$6)', [randomUUID(), owner, season.id, finalTaskId, (await import('../server/archive')).evidenceHash(evidence), JSON.stringify({ passed: true, score: 92, feedback: 'Evidence supports the final project.', gaps: [], nextStep: 'Review the saved artifact.' })]);
      const result = await request(app).post(`/api/seasons/${season.id}/settle`).set('x-test-user', owner).send({ revision: season.revision, taskId: finalTaskId, verification: 'ai' });
      expect(result.status, result.text).toBe(200);
      return { result, itemId: collectible.id };
    }
    const first = await activate(randomUUID());
    const rule = await pool.query('SELECT item_id,reward_key,final_task_id,definition FROM season_collectibles WHERE season_id=$1', [first.body.season.id]);
    expect(rule.rows[0].item_id).toBe(first.body.season.state.campaign.seasonalCollectible.id);
    expect(rule.rows[0].final_task_id).toBe(first.body.season.state.campaign.stages.at(-1).gateTaskIds[0]);
    expect(rule.rows[0].definition).toMatchObject({ rarity: 'large-red', limited: true, sellable: false, sellPrice: 0, seasonId: first.body.season.id });
    const claimed = await prepareAndSettle(first.body.season);
    expect(claimed.result.body.seasonalCollectible.claimed).toBe(true);
    expect(Number((await pool.query('SELECT quantity FROM inventory_items WHERE user_id=$1 AND item_id=$2', [owner, claimed.itemId])).rows[0].quantity)).toBe(1);

    const second = await activate(randomUUID());
    expect(second.body.season.state.campaign.seasonalCollectible.id).toBe(claimed.itemId);
    const duplicate = await prepareAndSettle(second.body.season);
    expect(duplicate.result.body.seasonalCollectible?.claimed).not.toBe(true);
    expect(Number((await pool.query('SELECT quantity FROM inventory_items WHERE user_id=$1 AND item_id=$2', [owner, claimed.itemId])).rows[0].quantity)).toBe(1);
    expect((await pool.query('SELECT count(*)::int AS count FROM season_collectible_claims WHERE owner_user_id=$1', [owner])).rows[0].count).toBe(1);
    await pool.end(); await rm(directory, { recursive: true, force: true });
  });

  it('keeps draft revisions unchanged when a saved lesson or final preview disagrees with the outline', async () => {
    const { app, pool, directory } = await fixture();
    try {
      const input = { goal: 'Explain a synthetic array', level: 'beginner', days: 1, dailyMinutes: 13, ultimateReward: 'Sum columns' };
      const node = { id: 'first', title: 'Summing columns', knowledgePoint: 'Axis', minutes: 12, prerequisites: [] };
      const outline = {
        title: 'Arrays', subtitle: 'One stage', prerequisites: [], densityRationale: 'Limited time',
        stages: [{ id: 'single', title: 'Stage', description: 'Start', gateTaskId: node.id, mainline: [node], branches: [] }],
        seasonalCollectible: { name: 'Prize', story: 'Story', appearance: 'Box', abilityOutcome: 'Explain axes' },
        nineGrid: Array.from({ length: 9 }, (_, i) => ({ id: 'g' + i, title: 'Grid', ability: 'Sum', value: 'Check', taskIds: [node.id] })),
      };
      const lesson = { ...NUMPY_DEMO_CAMPAIGN.stages[0].tasks[0], ...node, xp: 0, reward: undefined,
        track: 'main', chainId: 'single-main', unlockAfter: [], deliverable: 'Total', objectives: [{ id: 'first-outcome', text: 'Total' }] };
      const batch = { stageId: 'single', chainId: lesson.chainId, batchKey: '0-first', tasks: [lesson] };
      const { body: { draft } } = await request(app).post('/api/generation-drafts').send({ input, rulesVersion: 4 }).expect(201);
      const path = '/api/generation-drafts/' + draft.id;
      const patch = (revision: number, content: object) => request(app).patch(path).send({ revision, ...content });
      await patch(1, { batch }).expect(400);
      await patch(1, { outline: { ...outline, nineGrid: outline.nineGrid.map(cell => ({ ...cell, taskIds: ['elsewhere'] })) } }).expect(400);
      await patch(1, { outline, status: 'partial' }).expect(200);
      for (const change of [{ stageId: 'other' }, { chainId: 'other' }, { batchKey: '5-first' }, { tasks: [lesson, lesson] },
        { tasks: [{ ...lesson, minutes: 13 }] }, { tasks: [{ ...lesson, prerequisites: ['missing'] }] },
        { tasks: [{ ...lesson, title: 'Other title' }] }, { tasks: [{ ...lesson, track: 'branch' }] }]) {
        await patch(2, { batch: { ...batch, ...change } }).expect(400);
      }
      await patch(2, { batch }).expect(200);
      await patch(3, { batch }).expect(409);
      await patch(3, { outline: { ...outline, title: 'Replacement' } }).expect(409);
      const unrelated = { ...NUMPY_DEMO_CAMPAIGN, ...input };
      await patch(3, { finalCampaign: unrelated, status: 'awaiting-confirmation' }).expect(400);
      const saved = (await request(app).get('/api/generation-drafts').expect(200)).body.drafts[0];
      expect(saved).toMatchObject({ revision: 3, status: 'partial', outline: { title: 'Arrays' } });
      expect(Object.keys(saved.batches)).toEqual(['single/single-main/0-first']);
      expect(saved.finalCampaign).toBeUndefined();
    } finally {
      await pool.end();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('rejects a merged oversized draft atomically while preserving the saved revision and batches', async () => {
    const { app, pool, directory } = await fixture();
    const owner = '00000000-0000-4000-8000-000000000001';
    const campaign = structuredClone(NUMPY_DEMO_CAMPAIGN);
    const input = { goal: campaign.goal, level: campaign.level, days: campaign.days, dailyMinutes: campaign.dailyMinutes, ultimateReward: campaign.ultimateReward, desiredArtifact: campaign.desiredArtifact, language: campaign.language };
    const created = await request(app).post('/api/generation-drafts').set('x-test-user', owner).send({ input, rulesVersion: 4 }).expect(201);
    const id = created.body.draft.id;
    await pool.query("UPDATE generation_drafts SET batches=$1::jsonb WHERE id=$2", [JSON.stringify({ prior: 'x'.repeat(1_930_000) }), id]);
    const response = await request(app).patch(`/api/generation-drafts/${id}`).set('x-test-user', owner).send({ revision: created.body.draft.revision, batch: { stageId: 's', chainId: 'main', batchKey: '1', tasks: ['y'.repeat(100_000)] } }).expect(413);
    expect(response.body.code).toBe('DRAFT_TOO_LARGE');
    const stored = await pool.query('SELECT revision,batches FROM generation_drafts WHERE id=$1', [id]);
    expect(stored.rows[0].revision).toBe(created.body.draft.revision);
    expect(stored.rows[0].batches).toEqual({ prior: 'x'.repeat(1_930_000) });
    await pool.end(); await rm(directory, { recursive: true, force: true });
  });

  it('creates, lists, reads, and updates only the signed-in owner archive using revision checks', async () => {
    const { app, pool, directory } = await fixture();
    const owner = '00000000-0000-4000-8000-000000000001';
    const initial = state(); const initialTaskId = initial.campaign.stages[0].tasks[0].id;
    initial.progress[initialTaskId].evaluation = { passed: true, score: 100, feedback: 'client claim', gaps: [], nextStep: 'none' };
    initial.progress[initialTaskId].evaluationSource = 'ai'; initial.progress[initialTaskId].verification = 'ai';
    initial.progress[initialTaskId].evaluationEvidence = 'fabricated evidence';
    const created = await request(app).post('/api/seasons').send({ state: initial }).expect(201);
    const id = created.body.season.id;
    expect(created.body.season.state.progress[initialTaskId].evaluation).toBeUndefined();
    expect(created.body.season.ownerUserId).toBeUndefined();
    expect((await request(app).get('/api/seasons').set('x-test-user', owner)).body.seasons).toHaveLength(1);
    const other = '00000000-0000-4000-8000-000000000002';
    await request(app).get(`/api/seasons/${id}`).set('x-test-user', other).expect(404);
    const unchanged = await request(app).get('/api/seasons/' + id + '?knownRevision=1').set('x-test-user', owner).expect(204);
    expect(unchanged.text).toBe('');
    expect(unchanged.headers['cache-control']).toContain('no-store');
    await request(app).get('/api/seasons/' + id + '?knownRevision=1').set('x-test-user', other).expect(404);
    await request(app).get('/api/seasons/' + id + '?knownRevision=-2').expect(400);
    const submitted = structuredClone(created.body.season.state) as LearningState;
    submitted.notes['python-response'] = 'saved remotely';
    submitted.wallet!.balance = 999;
    submitted.progress['python-response'].status = 'completed';
    submitted.rewardLedger = [{ id: '00000000-0000-4000-8000-000000000099', campaignId: submitted.campaign.id, taskId: 'python-response', at: new Date().toISOString(), reward: { xp: 999, coins: 999, items: [] }, kind: 'mission', idempotencyKey: '00000000-0000-4000-8000-000000000098' }];
    const updated = await request(app).put(`/api/seasons/${id}`).send({ revision: 1, state: submitted });
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    expect(updated.body.season.state.notes['python-response']).toBe('saved remotely');
    const newer = await request(app).get('/api/seasons/' + id + '?knownRevision=1').expect(200);
    expect(newer.body.season.revision).toBe(2);
    expect(newer.body.season.state.notes['python-response']).toBe('saved remotely');
    await request(app).get('/api/seasons/' + id + '?knownRevision=2').expect(204);
    expect(updated.body.season.state.wallet.balance).toBe(0);
    expect(updated.body.season.state.progress['python-response'].status).toBe('idle');
    expect(updated.body.season.state.rewardLedger).toEqual([]);
    await request(app).put(`/api/seasons/${id}`).send({ revision: 1, state: submitted }).expect(409);
    await pool.end(); await rm(directory, { recursive: true, force: true });
  });

  it.each([
    { rating: 3, length: 30, hintUsed: false, coins: 60000 },
    { rating: 4, length: 29, hintUsed: false, coins: 0 },
    { rating: 2, length: 30, hintUsed: false, coins: 0 },
    { rating: 4, length: 30, hintUsed: true, coins: 0 },
  ])('settles one review and protects it across replay, stale PUT and export ($rating, $length, $hintUsed)', async ({ rating, length, hintUsed, coins }) => {
    const { app, pool, directory } = await fixture();
    try {
      const created = (await request(app).post('/api/seasons').send({ state: state() }).expect(201)).body.season;
      const taskId = created.state.campaign.stages[0].tasks[0].id;
      const evidence = setEvidence(created.state, taskId, '我完成了合成示例并能解释每一个步骤的输入、输出和观察结果。');
      const before = completeTask(markSelfChecked(evidence, taskId), taskId, 'self', new Date('2020-01-01T00:00:00Z'));
      await pool.query('UPDATE seasons SET state=$1 WHERE id=$2', [JSON.stringify(before), created.id]);
      const url = `/api/seasons/${created.id}`;
      const input = { taskId, revision: 1, rating, answer: '答'.repeat(length), hintUsed,
        operationId: randomUUID(), expectedDueAt: before.reviews[0].dueAt, expectedHistoryCount: 0 };
      const submit = (data: typeof input) => request(app).post(`${url}/reviews/settle`).send(data);
      await submit({ ...input, expectedHistoryCount: 1 }).expect(409);
      const first = (await submit(input).expect(200)).body;
      expect(first.season.revision).toBe(2);
      expect(first.season.state.wallet.balance).toBe(before.wallet!.balance + coins);
      expect(first.reward.coins).toBe(coins);
      const receiptUrl = `${url}/reviews/receipts/${input.operationId}`;
      const receipt = (await request(app).get(receiptUrl).expect(200)).body.receipt;
      expect(receipt).toEqual({ operationId: input.operationId, taskId, reviewNumber: 1,
        dueAt: first.season.state.reviews[0].dueAt, acceptedRevision: 2, creditedCoins: coins });
      await request(app).get(receiptUrl).set('x-test-user', randomUUID()).expect(404);
      await request(app).get(`${url}/reviews/receipts/invalid`).expect(400);
      const wallet = (await request(app).get('/api/wallet').expect(200)).body.wallets;
      expect(wallet[0]?.balance ?? 0).toBe(coins);
      expect((await submit(input).expect(200)).body.replayed).toBe(true);
      expect((await submit({ ...input, answer: '不同'.repeat(20) }).expect(409)).body.error).toBe('OPERATION_MISMATCH');
      const stale = { ...before, notes: { [taskId]: '可以保存新笔记，不能覆盖复习进度' } };
      await request(app).put(url).send({ revision: 2, state: stale }).expect(200);
      const saved = (await request(app).get(url).expect(200)).body.season;
      expect(saved.revision).toBe(3);
      const reopened = importState(exportState(saved.state));
      expect(reopened.reviews[0].history).toEqual([expect.objectContaining({ rating, hintUsed, answer: input.answer })]);
      expect(reopened.notes[taskId]).toBe(stale.notes[taskId]);
      expect(reopened.rewardLedger?.filter(entry => entry.kind === 'review')).toHaveLength(coins ? 1 : 0);
      expect(Number((await pool.query('SELECT balance FROM wallets')).rows[0]?.balance ?? 0)).toBe(coins);
      expect((await pool.query('SELECT operation_id FROM review_receipts')).rows).toHaveLength(1);
    } finally {
      await pool.end();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('settles eligible self-check rewards once despite concurrent retries', async () => {
    const { app, pool, directory } = await fixture();
    const user = '00000000-0000-4000-8000-000000000001';
    const created = await request(app).post('/api/seasons').send({ state: state() }).expect(201);
    const { id, revision, state: archive } = created.body.season;
    const task = archive.campaign.stages[0].tasks[0];
    const editable = structuredClone(archive) as LearningState;
    editable.progress[task.id].evidence = 'I created and ran the requested example; here are the output and explanation.';
    editable.progress[task.id].selfChecked = true;
    const saved = await request(app).put(`/api/seasons/${id}`).send({ revision, state: editable }).expect(200);
    const settle = () => request(app).post(`/api/seasons/${id}/settle`).send({ revision: saved.body.season.revision, taskId: task.id });
    const results = await Promise.all([settle(), settle()]);
    expect(results.map(result => result.status).sort()).toEqual([200, 409]);
    const ledger = await pool.query('SELECT idempotency_key FROM reward_ledger WHERE user_id=$1', [user]);
    expect(ledger.rows.length).toBeGreaterThan(0);
    const keys = ledger.rows.map((row: { idempotency_key: string }) => row.idempotency_key);
    expect(new Set(keys).size).toBe(keys.length);
    await pool.end(); await rm(directory, { recursive: true, force: true });
  });

  it('binds AI evaluation to the saved evidence and removes it when the evidence changes', async () => {
    const { app, pool, directory } = await fixture();
    const user = '00000000-0000-4000-8000-000000000001';
    const created = await request(app).post('/api/seasons').send({ state: state() }).expect(201);
    const { id, revision, state: archive } = created.body.season;
    const taskId = archive.campaign.stages[0].tasks[0].id;
    const evidence = 'I ran this task, observed the result, and can explain why the output follows from the code.';
    const editable = structuredClone(archive) as LearningState; editable.progress[taskId].evidence = evidence;
    const saved = await request(app).put(`/api/seasons/${id}`).send({ revision, state: editable }).expect(200);
    await persistEvaluation(pool, user, id, taskId, evidence, { passed: true, score: 85, feedback: 'Clear evidence.', gaps: [], nextStep: 'Proceed.' });
    const evaluated = await request(app).get(`/api/seasons/${id}`).expect(200);
    expect(evaluated.body.season.state.progress[taskId].evaluation.score).toBe(85);
    const changed = structuredClone(evaluated.body.season.state) as LearningState; changed.progress[taskId].evidence += ' Changed.';
    const updated = await request(app).put(`/api/seasons/${id}`).send({ revision: evaluated.body.season.revision, state: changed }).expect(200);
    expect(updated.body.season.state.progress[taskId].evaluation).toBeUndefined();
    await pool.end(); await rm(directory, { recursive: true, force: true });
  });

  it('allows a self-completed task to upgrade through a server-bound AI evaluation without repeating the mission reward', async () => {
    const { app, pool, directory } = await fixture();
    const user = '00000000-0000-4000-8000-000000000001';
    const created = await request(app).post('/api/seasons').send({ state: state() }).expect(201);
    const { id, revision, state: archive } = created.body.season; const taskId = archive.campaign.stages[0].tasks[0].id;
    const evidence = 'I ran the example and recorded the output. I can explain each step and the observed result.';
    const editable = structuredClone(archive) as LearningState; editable.progress[taskId].evidence = evidence; editable.progress[taskId].selfChecked = true;
    const saved = await request(app).put(`/api/seasons/${id}`).send({ revision, state: editable }).expect(200);
    const first = await request(app).post(`/api/seasons/${id}/settle`).send({ revision: saved.body.season.revision, taskId, verification: 'self' }).expect(200);
    const ledgerBefore = await pool.query('SELECT id,kind FROM reward_ledger WHERE user_id=$1', [user]);
    const afterSelf = await request(app).get(`/api/seasons/${id}`).expect(200);
    const supplement = structuredClone(afterSelf.body.season.state) as LearningState;
    supplement.progress[taskId].supplementalEvidence = 'A further independent example with its output.';
    const supplemented = await request(app).put(`/api/seasons/${id}`).send({ revision: afterSelf.body.season.revision, state: supplement }).expect(200);
    expect(supplemented.body.season.state.progress[taskId].completedAt).toBe(first.body.season.state.progress[taskId].completedAt);
    await persistEvaluation(pool, user, id, taskId, `${evidence}\n\n补充证据：\n${supplement.progress[taskId].supplementalEvidence}`, { passed: true, score: 90, feedback: 'Independent evidence is clear.', gaps: [], nextStep: 'Continue.' });
    const afterEvaluation = await request(app).get(`/api/seasons/${id}`).expect(200);
    const upgraded = await request(app).post(`/api/seasons/${id}/settle`).send({ revision: afterEvaluation.body.season.revision, taskId, verification: 'ai' }).expect(200);
    expect(upgraded.body.alreadyCompleted).toBe(false);
    expect(upgraded.body.season.state.progress[taskId].verification).toBe('ai');
    await expect(persistEvaluation(pool, user, id, taskId, `${evidence}\n\n补充证据：\n${supplement.progress[taskId].supplementalEvidence}`,
      { passed: false, score: 45, feedback: 'Delayed feedback.', gaps: [], nextStep: 'Retry.' })).rejects.toThrow('TASK_COMPLETED');
    expect((await request(app).get(`/api/seasons/${id}`).expect(200)).body.season.revision).toBe(upgraded.body.season.revision);
    const ledgerAfter = await pool.query('SELECT id,kind FROM reward_ledger WHERE user_id=$1', [user]);
    expect(ledgerAfter.rows.length).toBeGreaterThanOrEqual(ledgerBefore.rows.length);
    expect(ledgerAfter.rows.filter((row: { kind: string }) => row.kind === 'mission').length).toBe(ledgerBefore.rows.filter((row: { kind: string }) => row.kind === 'mission').length);
    expect(first.body.season.state.progress[taskId].verification).toBe('self'); expect(afterSelf.body.season.state.progress[taskId].verification).toBe('self');
    await pool.end(); await rm(directory, { recursive: true, force: true });
  });

  it('keeps image attachments private and sends actual image bytes to the configured visual model', async () => {
    const { app, pool, directory } = await fixture();
    const user = '00000000-0000-4000-8000-000000000001';
    const created = await request(app).post('/api/seasons').send({ state: state() }).expect(201);
    const taskId = created.body.season.state.campaign.stages[0].tasks[0].id;
    const png = await sharp({ create: { width: 20, height: 10, channels: 3, background: '#336699' } }).png().toBuffer();
    const uploaded = await request(app).post(`/api/seasons/${created.body.season.id}/tasks/${taskId}/attachments`).attach('image', png, 'lesson.png').expect(201);
    const id = uploaded.body.attachment.id;
    await request(app).get(`/api/seasons/${created.body.season.id}/tasks/${taskId}/attachments`).expect(200).expect(response => expect(response.body.attachments[0].id).toBe(id));
    await request(app).get(`/api/attachments/${id}`).set('x-test-user', '00000000-0000-4000-8000-000000000002').expect(404);
    await request(app).post(`/api/attachments/${id}/analyze`).send({ question: 'explain' }).expect(200).expect(response => expect(response.body.masteryVerified).toBe(false));
    await request(app).delete(`/api/attachments/${id}`).expect(204);
    await pool.end(); await rm(directory, { recursive: true, force: true });
  });

  it('imports a validated local archive once, strips old rewards and AI claims, and keeps supported progress', async () => {
    const { app, pool, directory } = await fixture();
    const original = state(); const taskId = original.campaign.stages[0].tasks[0].id;
    let oldArchive = setEvidence(original, taskId, 'I ran the task and recorded the output. I can explain what happened.');
    oldArchive = markSelfChecked(oldArchive, taskId);
    oldArchive = completeTask(oldArchive, taskId, 'self');
    oldArchive = setEvaluation(oldArchive, taskId, { passed: true, score: 99, feedback: 'legacy mark', gaps: [], nextStep: 'none' }, 'ai');
    oldArchive = completeTask(oldArchive, taskId, 'ai');
    const rawBackup = JSON.stringify([oldArchive]);
    const first = await request(app).post('/api/legacy-import').send({ archives: [oldArchive] }).expect(201);
    expect(first.body).toMatchObject({ imported: true, duplicate: false, count: 1 });
    const imported = await request(app).get(`/api/seasons/${first.body.seasonIds[0]}`).expect(200);
    expect(imported.body.season.state.progress[taskId]).toMatchObject({ status: 'completed', verification: 'self', selfChecked: true });
    expect(imported.body.season.state.progress[taskId].evaluation).toBeUndefined();
    expect(imported.body.season.state.rewardLedger).toEqual([]);
    expect(imported.body.season.state.wallet.balance).toBe(0);
    await request(app).post('/api/legacy-import').send({ archives: [oldArchive] }).expect(200).expect(response => expect(response.body.duplicate).toBe(true));
    expect(JSON.stringify(oldArchive)).toBe(rawBackup.slice(1, -1));
    await pool.end(); await rm(directory, { recursive: true, force: true });
  });
});

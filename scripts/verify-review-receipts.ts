import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { EFFECTIVE_REVIEW_COINS } from '../shared/economy';
import { exportState, importState } from '../src/lib/storage';
import type { LearningState } from '../shared/types';

type Send = (method: 'POST' | 'PUT' | 'GET' | 'OTHER', path: string, body?: Record<string, unknown>) =>
  Promise<{ status: number; body: any }>;

// Only for the disposable database created by verify-postgres. Bring a synthetic card
// forward instead of waiting for the next day or altering the application clock.
export async function verifyReviewReceipts(pool: Pool, userId: string, seasonId: string, taskId: string, send: Send) {
  const url = `/api/seasons/${seasonId}`;
  const read = async () => {
    const response = await send('GET', url);
    assert.equal(response.status, 200);
    return response.body.season as { revision: number; state: LearningState };
  };
  const totals = async () => {
    const { rows: [row] } = await pool.query(`SELECT
      (SELECT balance FROM wallets WHERE user_id=$1 AND currency='learning-coin') AS balance,
      (SELECT count(*) FROM reward_ledger WHERE user_id=$1 AND season_id=$2 AND kind='review') AS ledger,
      (SELECT count(*) FROM review_receipts WHERE user_id=$1 AND season_id=$2) AS receipts`, [userId, seasonId]);
    return { balance: Number(row.balance ?? 0), ledger: Number(row.ledger), receipts: Number(row.receipts) };
  };
  const card = (state: LearningState) => state.reviews.find(item => item.taskId === taskId)!;
  // Exercise both sides of each eligibility threshold, including trimmed whitespace.
  const cases = [2, 3, 4].flatMap(rating => [29, 30].flatMap(length =>
    [false, true].map(hintUsed => ({ rating, length, hintUsed }))));
  for (const { rating, length, hintUsed } of cases) {
    const before = await read();
    const baseline = await totals();
    const expectedDueAt = new Date().toISOString();
    const target = card(before.state);
    const expectedHistoryCount = target.history.length;
    target.dueAt = expectedDueAt;
    const prepared = await pool.query(`UPDATE seasons SET state=$1,revision=revision+1
      WHERE id=$2 AND owner_user_id=$3 AND revision=$4 RETURNING revision`,
    [exportState(before.state), seasonId, userId, before.revision]);
    assert.equal(prepared.rowCount, 1);
    const revision = prepared.rows[0].revision;
    const coins = rating !== 2 && length === 30 && !hintUsed ? EFFECTIVE_REVIEW_COINS : 0;
    const input = { operationId: randomUUID(), taskId, revision, expectedDueAt, expectedHistoryCount,
      answer: '  ' + '答'.repeat(length) + '  ', rating, hintUsed };
    const settle = (body: typeof input) => send('POST', `${url}/reviews/settle`, body);
    const stale = await settle({ ...input, expectedHistoryCount: expectedHistoryCount + 1 });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error, 'REVIEW_CHANGED');
    assert.deepEqual(await totals(), baseline);
    const accepted = await settle(input);
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.replayed, false);
    assert.equal(accepted.body.reward.coins, coins);
    const replay = await settle(input);
    assert.equal(replay.status, 200);
    assert.equal(replay.body.replayed, true);
    assert.equal((await settle({ ...input, rating: 1 })).body.error, 'OPERATION_MISMATCH');
    const lookup = `${url}/reviews/receipts/${input.operationId}`;
    assert.equal((await send('OTHER', lookup)).status, 404);
    const response = await send('GET', lookup);
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.receipt, { operationId: input.operationId, taskId,
      reviewNumber: expectedHistoryCount + 1, acceptedRevision: revision + 1,
      dueAt: accepted.body.dueAt, creditedCoins: coins });
    // An ordinary save can be based on an old card with a fresh revision.
    assert.equal((await send('PUT', url, { state: before.state, revision: revision + 1 })).status, 200);
    const reopened = await read();
    const state = importState(exportState(reopened.state));
    assert.equal(reopened.revision, revision + 2);
    assert.equal(card(state).history.length, expectedHistoryCount + 1);
    assert.equal(card(state).history.at(-1)?.answer, input.answer.trim());
    assert.equal(card(state).history.at(-1)?.rating, rating);
    assert.equal(card(state).history.at(-1)?.hintUsed, hintUsed);
    assert.equal(card(state).dueAt, accepted.body.dueAt);
    assert.equal(state.wallet?.balance, (before.state.wallet?.balance ?? 0) + coins);
    assert.deepEqual(await totals(), { balance: baseline.balance + coins,
      ledger: baseline.ledger + Number(coins > 0), receipts: baseline.receipts + 1 });
  }
}

// Two independently opened sessions are showing the same round. Neither
// client should get credit for the other one's answer or claim its receipt.
export async function verifyCompetingReviews(pool: Pool, userId: string, seasonId: string, taskId: string,
  post: (session: number, body: Record<string, unknown>) => Promise<{ status: number; body: any }>) {
  const read = async () => {
    const { rows: [row] } = await pool.query(`SELECT state,revision,
      (SELECT balance FROM wallets WHERE user_id=$1 AND currency='learning-coin') AS balance,
      (SELECT count(*) FROM reward_ledger WHERE user_id=$1 AND season_id=$2 AND kind='review') AS rewards,
      (SELECT count(*) FROM review_receipts WHERE user_id=$1 AND season_id=$2) AS receipts
      FROM seasons WHERE owner_user_id=$1 AND id=$2`, [userId, seasonId]);
    const card = (row.state as LearningState).reviews.find(item => item.taskId === taskId)!;
    return { state: row.state as LearningState, revision: Number(row.revision), card,
      balance: Number(row.balance ?? 0), rewards: Number(row.rewards), receipts: Number(row.receipts) };
  };
  const before = await read();
  // Backdating can put the due time before the preceding review on fast runs.
  const due = new Date().toISOString();
  before.card.dueAt = due;
  const prepared = await pool.query(`UPDATE seasons SET state=$1,revision=revision+1
    WHERE id=$2 AND owner_user_id=$3 AND revision=$4 RETURNING revision`,
  [exportState(before.state), seasonId, userId, before.revision]);
  assert.equal(prepared.rowCount, 1);
  const revision = Number(prepared.rows[0].revision);
  const intents = [0, 1].map(i => ({
    operationId: randomUUID(), taskId, revision, expectedDueAt: due, expectedHistoryCount: before.card.history.length,
    answer: 'An independent synthetic answer from session ' + i, rating: 3 + i, hintUsed: false,
  }));
  const results = await Promise.all(intents.map((intent, i) => post(i, intent)));
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  const winner = results.findIndex(r => r.status === 200);
  assert.equal(results[winner].body.operationId, intents[winner].operationId);
  assert.equal(results[1 - winner].body.error, 'REVISION_CONFLICT');
  const after = await read();
  assert.equal(after.revision, revision + 1);
  assert.equal(after.card.history.length, before.card.history.length + 1);
  assert.equal(after.card.history.at(-1)?.answer, intents[winner].answer);
  assert.equal(after.card.history.at(-1)?.rating, intents[winner].rating);
  assert.equal(after.receipts, before.receipts + 1);
  assert.equal(after.rewards, before.rewards + 1);
  assert.equal(after.balance, before.balance + EFFECTIVE_REVIEW_COINS);
  const { rows } = await pool.query(`SELECT operation_id FROM review_receipts WHERE user_id=$1 AND season_id=$2
    AND task_id=$3 AND review_number=$4`, [userId, seasonId, taskId, after.card.history.length]);
  assert.deepEqual(rows, [{ operation_id: intents[winner].operationId }]);
}

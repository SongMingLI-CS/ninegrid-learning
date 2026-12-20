import { describe, expect, it } from 'vitest';
import { planReviewRepair, type ReviewLedgerRow } from '../server/reviewRepair';
import { createInitialState, exportState, importState } from '../src/lib/storage';
import { completeTask, markSelfChecked, rateReview, setEvidence } from '../src/lib/engine';
import { ECONOMY_VERSION, EFFECTIVE_REVIEW_COINS } from '../shared/economy';
import { learningStateSchema } from '../shared/schema';

function sample() {
  const initial = createInitialState();
  const taskId = initial.campaign.stages[0].tasks[0].id;
  const completed = completeTask(markSelfChecked(setEvidence(initial, taskId, 'A sufficient explanation for the diagnostic fixture.'), taskId),
    taskId, 'self', new Date('2020-01-01T00:00:00Z'));
  const state = rateReview(completed, taskId, 3, new Date('2020-01-04T00:00:00Z'),
    { answer: 'A long enough answer for a rewarded review of a synthetic task.', hintUsed: false });
  const owner = crypto.randomUUID();
  const season = crypto.randomUUID();
  const row: ReviewLedgerRow = { id: crypto.randomUUID(), user_id: owner, season_id: season,
    task_id: taskId, kind: 'review', idempotency_key: `review:${state.campaign.id}:${taskId}:1`,
    reward: { coins: EFFECTIVE_REVIEW_COINS, xp: 0, items: [] }, economy_version: ECONOMY_VERSION };
  state.rewardLedger!.push({ kind: 'review', id: 'review-' + row.id, idempotencyKey: 'review-key-' + row.id,
    taskId, campaignId: state.campaign.id, at: state.reviews[0].history[0].at, reward: structuredClone(row.reward) });
  state.wallet!.balance += row.reward.coins;
  return { state, owner, season, row };
}

describe('offline review snapshot reconciliation', () => {
  it.each(['invalid-ids', 'balance', 'ids-and-balance', 'duplicate'] as const)('repairs %s once without modifying inputs', kind => {
    const { state, owner, season, row } = sample();
    const valid = structuredClone(state);
    const entry = state.rewardLedger!.at(-1)!;
    if (kind === 'invalid-ids' || kind === 'ids-and-balance') {
      entry.id = 'review-' + row.idempotency_key;
      entry.idempotencyKey = row.idempotency_key;
    }
    if (kind === 'balance' || kind === 'ids-and-balance') state.wallet!.balance -= row.reward.coins;
    if (kind === 'duplicate') state.rewardLedger!.push(structuredClone(entry));
    const before = structuredClone(state);
    const plan = planReviewRepair({ owner, season, state }, [row]);
    expect(plan).toMatchObject({ status: 'repair', reason: kind });
    if (plan.status !== 'repair') throw new Error('missing plan');
    expect(state).toEqual(before);
    expect(plan.state).toEqual(valid);
    expect(learningStateSchema.safeParse(plan.state).success).toBe(true);
    expect(importState(exportState(plan.state)).reviews).toEqual(valid.reviews);
    expect(planReviewRepair({ owner, season, state: plan.state }, [row])).toEqual({ status: 'unchanged' });
  });

  it.each(['missing-ledger', 'history-regressed', 'ambiguous', 'foreign', 'amount', 'missing-hint', 'unknown-version'] as const)(
    'keeps %s for manual review without disclosing evidence or ids', kind => {
      const { state, owner, season, row } = sample();
      const ledger = [row];
      if (kind === 'missing-ledger') ledger.pop();
      if (kind === 'history-regressed') state.reviews[0].history = [];
      if (kind === 'ambiguous') ledger.push({ ...row, id: crypto.randomUUID() });
      if (kind === 'foreign') row.user_id = crypto.randomUUID();
      if (kind === 'amount') row.reward.coins++;
      if (kind === 'missing-hint') delete state.reviews[0].history[0].hintUsed;
      if (kind === 'unknown-version') row.economy_version = 'unrecognized';
      const plan = planReviewRepair({ owner, season, state }, ledger);
      expect(plan.status).toBe('manual');
      expect(Object.keys(plan).sort()).toEqual(['reason', 'status']);
      expect(JSON.stringify(plan)).not.toContain(row.id);
    });

  it('does not reconstruct absent answers or a missing projection from a database balance', () => {
    const { state, owner, season, row } = sample();
    state.rewardLedger!.pop();
    state.wallet!.balance -= row.reward.coins;
    expect(planReviewRepair({ owner, season, state }, [row]).status).toBe('manual');
    expect(planReviewRepair({ owner, season, state }, []).status).toBe('manual');
  });
});

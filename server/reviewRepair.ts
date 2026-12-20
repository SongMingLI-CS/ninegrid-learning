import { ECONOMY_VERSION, EFFECTIVE_REVIEW_COINS, LEGACY_ECONOMY_VERSION } from '../shared/economy';
import { learningStateSchema } from '../shared/schema';
import type { LearningState, RewardBundle, RewardEntry } from '../shared/types';

export type ReviewLedgerRow = {
  id: string;
  user_id: string;
  season_id: string;
  task_id: string;
  kind: 'review';
  idempotency_key: string;
  reward: RewardBundle;
  economy_version: string;
};
type RepairPlan =
  | { status: 'unchanged' }
  | { status: 'manual'; reason: 'scope' | 'history-regressed' | 'missing-ledger' | 'ambiguous' | 'amount' | 'invalid' }
  | { status: 'repair'; reason: 'invalid-ids' | 'balance' | 'ids-and-balance' | 'duplicate'; state: LearningState };

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const validReward = (reward: RewardBundle) => reward?.xp === 0 && Array.isArray(reward.items) &&
  reward.items.length === 0 && Number.isSafeInteger(reward.coins) && reward.coins > 0;

// Offline only. Supply all review rows for exactly one owner and season from the same snapshot.
// This function never writes a wallet, creates a ledger row, or edits review history.
export function planReviewRepair(
  { owner, season, state }: { owner: string; season: string; state: LearningState },
  rows: ReviewLedgerRow[],
): RepairPlan {
  if (!state?.campaign?.id || !Array.isArray(state.reviews) || !Array.isArray(state.rewardLedger) ||
      state.wallet?.currency !== 'learning-coin' || !Number.isSafeInteger(state.wallet.balance))
    return { status: 'manual', reason: 'invalid' };
  const campaign = state.campaign.id;
  const eligible = new Set<string>();
  for (const card of state.reviews) {
    if (!Array.isArray(card?.history)) return { status: 'manual', reason: 'invalid' };
    for (const [index, entry] of card.history.entries()) {
      if (typeof entry?.answer !== 'string' || typeof entry.hintUsed !== 'boolean')
        return { status: 'manual', reason: 'ambiguous' };
      if (entry.rating >= 3 && entry.answer.trim().length >= 30 && !entry.hintUsed)
        eligible.add(`review:${campaign}:${card.taskId}:${index + 1}`);
    }
  }

  const byKey = new Map<string, ReviewLedgerRow>();
  for (const row of rows) {
    const prefix = `review:${campaign}:${row.task_id}:`;
    if (row.user_id !== owner || row.season_id !== season || row.kind !== 'review' ||
        !uuid.test(row.id) || !row.idempotency_key?.startsWith(prefix)) return { status: 'manual', reason: 'scope' };
    if (!eligible.has(row.idempotency_key)) return { status: 'manual', reason: 'history-regressed' };
    if (!validReward(row.reward) || (row.economy_version !== ECONOMY_VERSION && row.economy_version !== LEGACY_ECONOMY_VERSION) ||
        (row.economy_version === ECONOMY_VERSION && row.reward.coins !== EFFECTIVE_REVIEW_COINS))
      return { status: 'manual', reason: 'amount' };
    for (const key of [row.idempotency_key, `review-key-${row.id}`]) {
      if (byKey.has(key)) return { status: 'manual', reason: 'ambiguous' };
      byKey.set(key, row);
    }
  }

  const paired = new Map<string, RewardEntry>();
  const ledger: RewardEntry[] = [];
  let changedId = false;
  let duplicate = false;
  let reviewAmount = 0;
  for (const entry of state.rewardLedger) {
    if (!entry?.reward || !Number.isSafeInteger(entry.reward.coins)) return { status: 'manual', reason: 'invalid' };
    if (entry.kind !== 'review') { ledger.push(entry); continue; }
    const row = byKey.get(entry.idempotencyKey);
    if (!row) return { status: 'manual', reason: 'missing-ledger' };
    if (entry.taskId !== row.task_id || entry.campaignId !== campaign ||
        (entry.id !== `review-${row.idempotency_key}` && entry.id !== `review-${row.id}`))
      return { status: 'manual', reason: 'scope' };
    if (!validReward(entry.reward) || entry.reward.coins !== row.reward.coins)
      return { status: 'manual', reason: 'amount' };
    const previous = paired.get(row.id);
    if (previous) {
      if (previous.at !== entry.at) return { status: 'manual', reason: 'ambiguous' };
      duplicate = true;
      continue;
    }
    paired.set(row.id, entry);
    const id = `review-${row.id}`;
    const idempotencyKey = `review-key-${row.id}`;
    if (id !== entry.id || idempotencyKey !== entry.idempotencyKey) changedId = true;
    ledger.push({ ...entry, id, idempotencyKey });
    reviewAmount += row.reward.coins;
  }
  if (eligible.size !== rows.length || paired.size !== rows.length) return { status: 'manual', reason: 'missing-ledger' };
  const balance = ledger.reduce((sum, entry) => sum + entry.reward.coins, 0);
  const changedBalance = state.wallet.balance !== balance;
  // Only correct the known stale aggregate. Never attribute an unexplained difference to a review.
  if (changedBalance && (!reviewAmount || state.wallet.balance !== balance - reviewAmount))
    return { status: 'manual', reason: 'amount' };
  const candidate = { ...state, rewardLedger: ledger, wallet: { ...state.wallet, balance } };
  if (!learningStateSchema.safeParse(candidate).success) return { status: 'manual', reason: 'invalid' };
  if (!changedId && !changedBalance && !duplicate) return { status: 'unchanged' };
  const reason = duplicate ? 'duplicate' : changedId ? (changedBalance ? 'ids-and-balance' : 'invalid-ids') : 'balance';
  return { status: 'repair', reason, state: candidate };
}

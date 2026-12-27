import { needsReasoning, reasoningRequired } from '../shared/assessment';
import { randomInt, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { COLLECTION_CATALOG } from '../shared/catalog';
import { CHALLENGES, ECONOMY_VERSION, isStandardPoolEligible, type ChallengeTier } from '../shared/economy';
import type { LearningState, Evaluation, Task } from '../shared/types';

type Claim = {
  id: string; userId: string; attempt: string; tier: ChallengeTier;
  seasonId: string; taskId: string; task?: Task;
};
type ClaimResult =
  | { kind: 'claimed'; claim: Claim }
  | { kind: 'completed'; challenge: Record<string, unknown> }
  | { kind: 'blocked'; code: 'CHALLENGE_NOT_FOUND' | 'CHALLENGE_NOT_ACTIVE' | 'SUBMISSION_ALREADY_LOCKED' | 'EVALUATION_IN_PROGRESS' | typeof reasoningRequired.code };

async function transaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally { client.release(); }
}

// The submission deadline applies once. A new attempt can only evaluate the
// original answer. A pre-upgrade in-flight request uses submitted_at as its lease.
export function claimChallenge(pool: Pool, id: string, userId: string, evidence: string): Promise<ClaimResult> {
  return transaction<ClaimResult>(pool, async client => {
    const { rows: [row] } = await client.query(`
      SELECT c.status, c.evidence, c.task_id, c.season_id, c.tier, s.state,
             c.evaluation, c.reward_item, c.reward_coins, c.deadline_at < now() AS expired,
             COALESCE(c.evaluation_started_at, c.submitted_at) > now() - interval '3 minutes' AS busy
        FROM challenge_runs c JOIN seasons s ON s.id=c.season_id AND s.owner_user_id=c.user_id
       WHERE c.id=$1 AND c.user_id=$2 FOR UPDATE OF c`, [id, userId]);
    if (!row) return { kind: 'blocked', code: 'CHALLENGE_NOT_FOUND' };
    if (['passed', 'failed', 'abandoned', 'technical_refund'].includes(row.status)) {
      return { kind: 'completed', challenge: { id, status: row.status, evaluation: row.evaluation,
        rewardItem: row.reward_item, rewardCoins: row.reward_coins } };
    }
    if (row.status === 'active') {
      if (row.expired) {
        await client.query("UPDATE challenge_runs SET status='failed', settled_at=now() WHERE id=$1", [id]);
        return { kind: 'completed', challenge: { id, status: 'failed', reason: '期限已过，入场费不退还。' } };
      }
    } else if (row.status === 'evaluating') {
      if (row.evidence !== evidence) return { kind: 'blocked', code: 'SUBMISSION_ALREADY_LOCKED' };
      if (row.busy) return { kind: 'blocked', code: 'EVALUATION_IN_PROGRESS' };
    } else return { kind: 'blocked', code: 'CHALLENGE_NOT_ACTIVE' };

    const state: LearningState = row.state;
    const task = state.campaign.stages.flatMap(stage => stage.tasks).find(item => item.id === row.task_id);
    // Allow corrections before the first lock. Never replace a previously locked answer.
    if (row.status === 'active' && task && needsReasoning(task, evidence)) {
      return { kind: 'blocked', code: reasoningRequired.code };
    }
    const attempt = randomUUID();
    await client.query(`UPDATE challenge_runs SET status='evaluating', evidence=$1,
      submitted_at=COALESCE(submitted_at, now()), evaluation_attempt_id=$2, evaluation_started_at=now()
      WHERE id=$3`, [evidence, attempt, id]);
    return { kind: 'claimed', claim: { id, userId, attempt, tier: row.tier, task,
      taskId: row.task_id, seasonId: row.season_id } };
  });
}

async function award(client: PoolClient, claim: Claim) {
  const entries = CHALLENGES[claim.tier].pool;
  const ticketScale = 1_000_000_000;
  const ticket = randomInt(ticketScale);
  let cumulative = 0;
  const selected = entries.find(entry => {
    cumulative += entry.probability;
    return ticket / ticketScale < cumulative;
  }) ?? entries.at(-1)!;
  const candidates = COLLECTION_CATALOG.filter(entry =>
    entry.rarity === selected.rarity && isStandardPoolEligible(entry));
  const def = candidates[randomInt(candidates.length)];
  const item = { itemId: def.id, name: def.name, description: def.description, rarity: def.rarity,
    icon: '✦', quantity: selected.quantity, poolVersion: ECONOMY_VERSION };
  const draw = { version: ECONOMY_VERSION, ticket, ticketScale, rarity: selected.rarity,
    probability: selected.probability, itemId: def.id, quantity: selected.quantity };
  await client.query(`INSERT INTO inventory_items(user_id,item_id,definition,quantity) VALUES($1,$2,$3,$4)
    ON CONFLICT(user_id,item_id) DO UPDATE SET quantity=inventory_items.quantity+EXCLUDED.quantity`,
    [claim.userId, def.id, JSON.stringify(item), item.quantity]);
  await client.query(`INSERT INTO inventory_acquisitions(user_id,item_id,quantity,source_type,source_id,season_id,task_id)
    VALUES($1,$2,$3,'challenge',$4,$5,$6)`,
    [claim.userId, def.id, item.quantity, claim.id, claim.seasonId, claim.taskId]);
  return { item, draw };
}

// One locked check covers both payouts and refunds. A delayed provider must
// never settle an attempt that another session has already taken over.
export function settleChallenge(pool: Pool, claim: Claim, evaluation: Evaluation | null) {
  return transaction(pool, async client => {
    const { rows: [row] } = await client.query(`SELECT entry_fee FROM challenge_runs
      WHERE id=$1 AND user_id=$2 AND status='evaluating' AND evaluation_attempt_id=$3 FOR UPDATE`,
      [claim.id, claim.userId, claim.attempt]);
    if (!row) return null;
    if (!evaluation) {
      const refund = await client.query(`UPDATE wallets SET balance=balance+$1::bigint
        WHERE user_id=$2 AND currency='learning-coin'`, [row.entry_fee, claim.userId]);
      if (refund.rowCount !== 1) throw new Error('Missing challenge wallet');
      await client.query(`UPDATE challenge_runs SET status='technical_refund',
        refund_operation_id=gen_random_uuid(), settled_at=now() WHERE id=$1`, [claim.id]);
      return { id: claim.id, status: 'technical_refund' };
    }
    const passed = evaluation.passed && evaluation.score >= 70;
    const reward = passed ? await award(client, claim) : null;
    const status = passed ? 'passed' : 'failed';
    await client.query(`UPDATE challenge_runs SET status=$1, evaluation=$2, reward_item=$3,
      draw_audit=$4, pool_version=$5, settled_at=now() WHERE id=$6`,
      [status, JSON.stringify(evaluation), reward ? JSON.stringify(reward.item) : null,
        reward ? JSON.stringify(reward.draw) : null, ECONOMY_VERSION, claim.id]);
    return { id: claim.id, status, evaluation, rewardItem: reward?.item ?? null, referenceAvailable: true };
  });
}

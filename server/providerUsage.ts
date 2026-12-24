import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';

export type ProviderLimits = { daily?: number; globalDaily?: number; concurrent?: number };

export function providerLimits(values: Record<string, string | undefined>): ProviderLimits {
  function limit(name: string) {
    const value = values[name];
    if (value === undefined || value === 'unlimited') return undefined;
    if (!/^(0|[1-9][0-9]{0,8})$/.test(value)) throw new Error(name + ' must be a non-negative integer or unlimited');
    return Number(value);
  }
  return {
    daily: limit('AI_DAILY_CALL_LIMIT'),
    globalDaily: limit('AI_GLOBAL_DAILY_CALL_LIMIT'),
    concurrent: limit('AI_MAX_IN_FLIGHT'),
  };
}

// Only fixed route names can become ledger categories. Never store an input
// URL, task, note, prompt, image, provider error, credential or email here.
const routes = new Map([
  ['/api/blueprint', 'blueprint'], ['/api/generate', 'blueprint'],
  ['/api/generation/outline', 'outline'], ['/api/generation/stage', 'stage'],
  ['/api/lesson', 'lesson'], ['/api/schedule', 'schedule'], ['/api/hint', 'hint'],
  ['/api/adapt', 'adapt'], ['/api/evaluate', 'evaluate'],
  ['/api/challenges/:id/submit', 'challenge'], ['/api/attachments/:id/analyze', 'vision'],
]);

export function verifiedTokens(raw: unknown) {
  if (!raw || typeof raw !== 'object') return null;
  const usage = raw as Record<string, unknown>;
  const count = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 2147483647;
  const { prompt_tokens: input, completion_tokens: output, total_tokens: total } = usage;
  if (!count(input) || !count(output) || !count(total) || input + output !== total) return null;
  return { input, output };
}

export type Reservation = { allowed: true; id: string } | {
  allowed: false;
  code: 'RATE_LIMITED' | 'AI_DAILY_LIMIT' | 'AI_CONCURRENCY_LIMIT' | 'AI_DISABLED';
  retryAfter?: number;
};
export type CallSpec = {
  userId: string; route: string; model: string; maxTokens: number; timeoutMs: number;
};

const midnight = "(date_trunc('day', statement_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')";

export function createProviderUsage(pool: Pool, limits: ProviderLimits) {
  for (const value of Object.values(limits)) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0 || value > 999999999)) {
      throw Error('Invalid provider limit');
    }
  }

  async function reserve(spec: CallSpec): Promise<Reservation> {
    const purpose = routes.get(spec.route);
    if (!purpose || !spec.userId || !spec.model || spec.model.length > 100) throw Error('Invalid provider reservation');
    if (!Number.isSafeInteger(spec.timeoutMs) || spec.timeoutMs <= 0 || spec.timeoutMs > 2147483647 ||
        !Number.isSafeInteger(spec.maxTokens) || spec.maxTokens <= 0 || spec.maxTokens > 2147483647) {
      throw Error('Invalid provider request bounds');
    }
    if (limits.daily === 0 || limits.globalDaily === 0 || limits.concurrent === 0) {
      return { allowed: false, code: 'AI_DISABLED' };
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      // Lock before counting. Requests across API replicas must see the most
      // recent reservation. Never hold the transaction across a network call.
      if (limits.globalDaily !== undefined) await client.query('SELECT pg_advisory_xact_lock(1313296973, 2)');
      const user = await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [spec.userId]);
      if (user.rowCount !== 1) throw Error('Missing provider account');
      const { rows: [now] } = await client.query(`SELECT statement_timestamp() AS at, ${midnight} AS day_start`);
      const { rows: [counts] } = await client.query(`
        SELECT count(*) FILTER (WHERE started_at >= $3)::int AS today,
          count(*) FILTER (WHERE outcome='pending' AND lease_until > $2)::int AS active,
          count(*) FILTER (WHERE started_at > $2::timestamptz - interval '60 seconds'
            AND (purpose='vision')=$4)::int AS recent,
          min(started_at) FILTER (WHERE started_at > $2::timestamptz - interval '60 seconds'
            AND (purpose='vision')=$4) AS oldest
        FROM provider_attempts WHERE user_id=$1
          AND (started_at >= LEAST($3::timestamptz, $2::timestamptz - interval '60 seconds')
            OR (outcome='pending' AND lease_until > $2))`,
        [spec.userId, now.at, now.day_start, purpose === 'vision']);
      const dailyBlocked = (limits.daily !== undefined && counts.today >= limits.daily) ||
        (limits.globalDaily !== undefined && (await client.query(
          'SELECT count(*)::int AS n FROM provider_attempts WHERE started_at >= $1', [now.day_start])).rows[0].n >= limits.globalDaily);
      let result: Reservation;
      if (dailyBlocked) {
        result = { allowed: false, code: 'AI_DAILY_LIMIT',
          retryAfter: Math.max(1, Math.ceil((now.day_start.getTime() + 86400000 - now.at.getTime()) / 1000)) };
      } else if (limits.concurrent !== undefined && counts.active >= limits.concurrent) {
        result = { allowed: false, code: 'AI_CONCURRENCY_LIMIT', retryAfter: 5 };
      } else if (counts.recent >= (purpose === 'vision' ? 10 : 20)) {
        result = { allowed: false, code: 'RATE_LIMITED',
          retryAfter: Math.max(1, Math.ceil((counts.oldest.getTime() + 60000 - now.at.getTime()) / 1000)) };
      } else {
        const id = randomUUID();
        await client.query(`INSERT INTO provider_attempts
          (id,user_id,purpose,model,output_limit,started_at,lease_until)
          VALUES ($1,$2,$3,$4,$5,$6,$7)`, [id, spec.userId, purpose, spec.model, spec.maxTokens,
          now.at, new Date(now.at.getTime() + spec.timeoutMs + 15000)]);
        result = { allowed: true, id };
      }
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }

  async function finish(id: string, outcome: 'received' | 'refused' | 'unknown', usage: unknown) {
    const tokens = verifiedTokens(usage);
    await pool.query(`UPDATE provider_attempts SET outcome=$2, finished_at=statement_timestamp(),
      input_tokens=$3, output_tokens=$4 WHERE id=$1 AND outcome='pending'`,
      [id, outcome, tokens?.input ?? null, tokens?.output ?? null]);
  }

  async function today(userId: string) {
    const { rows } = await pool.query(`
      SELECT purpose, count(*)::int AS attempts,
        count(*) FILTER (WHERE input_tokens IS NULL)::int AS unverified,
        count(*) FILTER (WHERE outcome='pending' AND lease_until>statement_timestamp())::int AS active,
        count(*) FILTER (WHERE outcome='unknown' OR
          (outcome='pending' AND lease_until<=statement_timestamp()))::int AS uncertain,
        sum(input_tokens)::text AS "inputTokens", sum(output_tokens)::text AS "outputTokens"
      FROM provider_attempts WHERE user_id=$1 AND started_at >= ${midnight}
      GROUP BY purpose ORDER BY purpose`, [userId]);
    return { period: 'UTC', dailyLimit: limits.daily ?? null, calls: rows };
  }

  return { reserve, finish, today };
}
export type ProviderUsage = ReturnType<typeof createProviderUsage>;

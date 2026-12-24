import assert from 'node:assert/strict';
import type { Pool } from 'pg';

type Result = { status: number; body: any };
type Post = (session: 0 | 1, path: string, body: Record<string, unknown>) => Promise<Result>;
type Outcome = 'pass' | 'error' | 'invalid';
const evidence = 'For a 3 by 2 array, summing axis 0 combines three rows and returns two column totals. I verified both totals by hand.';
const gates: Array<() => Promise<Response | undefined>> = [];

// Only the synthetic provider in verify-postgres consumes these gates.
export function delayedChallengeReply() {
  return gates.shift()?.();
}

function pauseEvaluation() {
  const entered = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<Outcome>();
  gates.push(async () => {
    entered.resolve();
    const outcome = await finished.promise;
    if (outcome === 'error') return Response.json({ error: { message: 'simulated outage' } }, { status: 503 });
    if (outcome === 'invalid') return Response.json({ choices: [{ finish_reason: 'stop', message: { content: '{}' } }] });
    return undefined;
  });
  return { entered: entered.promise, finish: finished.resolve };
}

export async function verifyChallengeRetries(pool: Pool, userId: string, firstRun: string,
  entry: { seasonId: string; taskId: string; tier: string }, post: Post) {
  const wallet = async () => Number((await pool.query(
    "SELECT balance FROM wallets WHERE user_id=$1 AND currency='learning-coin'", [userId])).rows[0].balance);
  const run = async (id: string) => (await pool.query(
    'SELECT *,submitted_at::text AS submitted_exact FROM challenge_runs WHERE id=$1 AND user_id=$2', [id, userId])).rows[0];
  const rewards = async (id: string) => (await pool.query(
    "SELECT id FROM inventory_acquisitions WHERE user_id=$1 AND source_type='challenge' AND source_id=$2", [userId, id])).rowCount;
  const submit = (id: string, session: 0 | 1, answer = evidence) => post(session, `/api/challenges/${id}/submit`, { evidence: answer });
  const begin = async (id: string, session: 0 | 1) => {
    const gate = pauseEvaluation();
    const result = submit(id, session);
    await Promise.race([gate.entered, result.then(r => { throw Error('Expected a pending provider, received ' + r.status); })]);
    return { finish: (outcome: Outcome) => { gate.finish(outcome); return result; } };
  };
  // Move only the isolated fixture through simulated days. Never sleep or change the system clock.
  const enter = async (previous: string) => {
    await pool.query("UPDATE challenge_runs SET started_at=now()-interval '25 hours' WHERE id=$1", [previous]);
    const before = await wallet();
    const entries = await Promise.all(([0, 1] as const).map(i => post(i, '/api/challenges/enter', entry)));
    assert.deepEqual(entries.map(r => r.status).sort(), [201, 429]);
    const accepted = entries.find(r => r.status === 201)!.body.challenge;
    assert.equal(await wallet(), before - accepted.entryFee);
    return accepted.id as string;
  };

  const firstBalance = await wallet();
  const first = await begin(firstRun, 0);
  await pool.query("UPDATE challenge_runs SET deadline_at=now()-interval '1 second', submitted_at=now()-interval '2 seconds' WHERE id=$1", [firstRun]);
  const repeated = await submit(firstRun, 1);
  const original = await first.finish('pass');
  assert.equal(repeated.status, 409, 'late polls must not fail an in-time submission');
  assert.equal(repeated.body.error, 'EVALUATION_IN_PROGRESS');
  assert.equal(original.body.challenge.status, 'passed');
  assert.equal(await rewards(firstRun), 1);
  assert.equal(await wallet(), firstBalance);

  let id = firstRun;
  for (const [oldOutcome, newOutcome] of [['error', 'pass'], ['pass', 'error'], ['invalid', 'pass']] as const) {
    id = await enter(id);
    const afterFee = await wallet();
    const slow = await begin(id, 0);
    await pool.query(`UPDATE challenge_runs SET submitted_at=now()-interval '5 minutes',
      evaluation_started_at=now()-interval '4 minutes', deadline_at=now()-interval '1 minute' WHERE id=$1`, [id]);
    const locked = await run(id);
    assert.equal((await submit(id, 1, evidence + ' An edit.')).body.code, 'SUBMISSION_ALREADY_LOCKED');
    const retry = await begin(id, 1);
    const claiming = await run(id);
    assert.notEqual(claiming.evaluation_attempt_id, locked.evaluation_attempt_id);
    assert.equal(claiming.submitted_exact, locked.submitted_exact);
    assert.equal((await slow.finish(oldOutcome)).status, 409);
    assert.equal((await run(id)).status, 'evaluating');
    assert.equal(await wallet(), afterFee);
    assert.equal(await rewards(id), 0);
    const settled = await retry.finish(newOutcome);
    const passed = newOutcome === 'pass';
    assert.equal(settled.status, passed ? 200 : 502);
    const status = passed ? 'passed' : 'technical_refund';
    assert.equal((await submit(id, 0)).body.challenge.status, status);
    const receipt = await run(id);
    assert.equal(receipt.status, status);
    assert.equal(receipt.evidence, evidence);
    assert.equal(receipt.submitted_exact, locked.submitted_exact);
    assert.equal(Boolean(receipt.refund_operation_id), !passed);
    assert.equal(await rewards(id), passed ? 1 : 0);
    assert.equal(await wallet(), afterFee + (passed ? 0 : receipt.entry_fee));
  }

  // A row left evaluating by the pre-012 server has no attempt identifier.
  id = await enter(id);
  const beforeInvalid = await wallet();
  await pool.query(`UPDATE challenge_runs SET status='evaluating', evidence=$2, submitted_at=now()-interval '5 minutes',
    deadline_at=now()-interval '1 minute' WHERE id=$1`, [id, evidence]);
  const legacy = await begin(id, 1);
  assert.equal((await legacy.finish('invalid')).body.code, 'CHALLENGE_EVALUATION_INVALID');
  const refunded = await run(id);
  assert.equal(refunded.status, 'technical_refund');
  assert.equal((await submit(id, 0)).body.challenge.status, 'technical_refund');
  assert.equal(await wallet(), beforeInvalid + refunded.entry_fee);
  assert.equal(await rewards(id), 0);

  id = await enter(id);
  const balance = await wallet();
  await pool.query("UPDATE challenge_runs SET deadline_at=now()-interval '1 minute' WHERE id=$1", [id]);
  assert.equal((await submit(id, 0)).body.challenge.status, 'failed');
  assert.equal((await run(id)).submitted_at, null);
  assert.equal(await rewards(id), 0);
  assert.equal(await wallet(), balance);
  assert.equal(gates.length, 0);
}

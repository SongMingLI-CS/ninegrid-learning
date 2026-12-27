import { assessmentEvidence, needsReasoning, reasoningRequired } from '../shared/assessment';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import type { Express, Request } from 'express';
import type { Pool } from 'pg';
import { mountEconomyReceipts, publicSale, tradeMismatch, tradeConflict } from './economyReceipts';
import { COLLECTION_CATALOG } from '../shared/catalog';
import { BOXES, CHALLENGES, ECONOMY_VERSION, reviewRewardCoins, STAGE_COMPLETION_COINS, chainCompletionCoins, isStandardPoolEligible, learningCoinsForMinutes, poolExpectedRecovery, poolTotals, rarityBoxItem, validateEconomy, type BoxId, type ChallengeTier, type RewardPoolEntry } from '../shared/economy';
import { evaluationSchema, newEvaluationSchema, learningStateSchema } from '../shared/schema';
import type { LearningState, TaskProgress } from '../shared/types';
import type { Evaluation } from '../shared/types';
import { completeTask, isTaskUnlocked, rateReview, recordGridOutcome } from '../src/lib/engine';

type Row = { id: string; campaign_id: string; title: string; revision: number; state: LearningState; created_at: Date | string; updated_at: Date | string; lifecycle_status?: 'active'|'paused'|'archived' };
type Options = { pool: Pool };

async function passedEvaluation(client: import('pg').PoolClient, userId: string | undefined, seasonId: string,
    taskId: string, hash: string): Promise<boolean> {
  const result = await client.query(
    'SELECT evaluation FROM task_evaluations WHERE owner_user_id=$1 AND season_id=$2 AND task_id=$3 AND evidence_sha256=$4',
    [userId, seasonId, taskId, hash]);
  const parsed = evaluationSchema.safeParse(result.rows[0]?.evaluation);
  return parsed.success && parsed.data.passed && parsed.data.score >= 70;
}
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ownerOf = (req: Request) => (req.session as typeof req.session & { userId?: string }).userId;
const profileAvatars=new Set(['','/assets/avatars/field.svg','/assets/avatars/compass.svg','/assets/avatars/signal.svg']);
const publicSeason = (row: Row) => ({ id: row.id, campaignId: row.campaign_id, title: row.title, revision: row.revision, state: row.state, lifecycleStatus: row.lifecycle_status ?? 'active', createdAt: new Date(row.created_at).toISOString(), updatedAt: new Date(row.updated_at).toISOString() });
export function taskEvidence(state: LearningState, taskId: string): string {
  const progress = state.progress[taskId];
  if (!progress) return '';
  return assessmentEvidence(progress);
}
export function evidenceHash(evidence: string): string { return createHash('sha256').update(evidence, 'utf8').digest('hex'); }

function withoutClientAuthority(incoming: LearningState, existing?: LearningState): LearningState {
  const baseline = existing;
  const existingProgress = baseline?.progress ?? {};
  const progress: LearningState['progress'] = {};
  for (const task of incoming.campaign.stages.flatMap(stage => stage.tasks)) {
    const next = incoming.progress[task.id];
    const old = existingProgress[task.id];
    if (!next) { progress[task.id] = old ?? { completedObjectives: [], evidence: '', status: 'idle' }; continue; }
    const sameEvidence = old && old.evidence === next.evidence && (old.supplementalEvidence ?? '') === (next.supplementalEvidence ?? '');
    const safe: TaskProgress = {
      completedObjectives: next.completedObjectives.filter(id => task.objectives.some(objective => objective.id === id)),
      evidence: next.evidence,
      status: old?.status ?? 'idle',
      ...(old?.status === 'completed' ? { evidence: old.evidence, completedObjectives: old.completedObjectives, verification: old.verification, completedAt: old.completedAt } : {}),
      ...(next.supplementalEvidence ? { supplementalEvidence: next.supplementalEvidence } : {}),
      ...(next.selfChecked ? { selfChecked: true } : {}),
      ...(sameEvidence && old?.evaluation ? { evaluation: old.evaluation, evaluationSource: old.evaluationSource, evaluationEvidence: old.evaluationEvidence, verification: old.verification, completedAt: old.completedAt } : {}),
    };
    progress[task.id] = safe;
  }
  let result: LearningState = {
    ...incoming,
    campaign: baseline?.campaign ?? incoming.campaign,
    progress,
    wallet: baseline?.wallet ?? { currency: 'learning-coin', balance: 0 },
    inventory: baseline?.inventory ?? {},
    rewardLedger: baseline?.rewardLedger ?? [],
    history: [],
    gridOutcomes: baseline?.gridOutcomes ?? {},
  };
  if (baseline) for (const [id, outcome] of Object.entries(incoming.gridOutcomes ?? {})) {
    try { result = recordGridOutcome(result, id, outcome.artifact); } catch { /* Unverified artifacts remain in the user's evidence, never trusted grid outcomes. */ }
  }
  return result;
}

function stripClientAuthority(value: unknown, existing?: LearningState): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const raw = structuredClone(value) as Record<string, any>;
  const campaign = existing?.campaign ?? raw.campaign;
  if (!campaign || !Array.isArray(campaign.stages)) return raw;
  if (existing) raw.campaign = campaign;
  raw.wallet = existing?.wallet ?? { currency: 'learning-coin', balance: 0 };
  raw.inventory = existing?.inventory ?? {};
  raw.rewardLedger = existing?.rewardLedger ?? [];
  // Only completion and review settlement may create or advance an account card.
  raw.reviews = existing?.reviews ?? [];
  const safeProgress: Record<string, unknown> = {};
  for (const task of campaign.stages.flatMap((stage: any) => Array.isArray(stage.tasks) ? stage.tasks : [])) {
    const client = raw.progress?.[task.id];
    const previous = existing?.progress?.[task.id];
    if (!client) { safeProgress[task.id] = previous ?? { completedObjectives: [], evidence: '', status: 'idle' }; continue; }
    const sameEvidence = previous && previous.evidence === client.evidence && (previous.supplementalEvidence ?? '') === (client.supplementalEvidence ?? '');
    safeProgress[task.id] = {
      completedObjectives: Array.isArray(client.completedObjectives) ? client.completedObjectives : [],
      evidence: typeof client.evidence === 'string' ? client.evidence : '',
      status: previous?.status ?? 'idle',
      ...(previous?.status === 'completed' ? { evidence: previous.evidence, completedObjectives: previous.completedObjectives, verification: previous.verification, completedAt: previous.completedAt } : {}),
      ...(typeof client.supplementalEvidence === 'string' && client.supplementalEvidence ? { supplementalEvidence: client.supplementalEvidence } : {}),
      ...(client.selfChecked === true ? { selfChecked: true } : {}),
      ...(sameEvidence && previous?.evaluation ? { evaluation: previous.evaluation, evaluationSource: previous.evaluationSource, evaluationEvidence: previous.evaluationEvidence, verification: previous.verification, completedAt: previous.completedAt } : {}),
    };
  }
  raw.progress = safeProgress;
  if (existing) raw.campaign = existing.campaign;
  else normalizeCampaignRewards(campaign);
  return raw;
}

function normalizeCampaignRewards(campaign: any): void {
  for (const stage of campaign.stages) {
    for (const task of stage.tasks) {
      const xp = Math.min(200, Math.max(10, Math.ceil(task.minutes / 5) * (task.kind === 'boss' ? 8 : task.kind === 'practice' ? 6 : 4)));
      const coins = learningCoinsForMinutes(task.minutes);
      const item = task.kind === 'boss' && task.minutes >= 30 ? catalogReward(`task:${task.id}`, 'small-purple') : undefined;
      task.xp = xp;
      task.reward = { xp, coins, items: item ? [item] : [] };
    }
    stage.reward = { xp: 100, coins: STAGE_COMPLETION_COINS, items: [catalogReward(`stage:${stage.id}`, 'small-gold')] };
    const primaryMainChainId=stage.chains?.find((chain:any)=>chain.track==='main')?.id;
    for (const chain of stage.chains ?? []) { const minutes=chain.taskIds.reduce((sum: number,id: string)=>sum+(stage.tasks.find((task: any)=>task.id===id)?.minutes??0),0);chain.completionReward={xp:Math.min(120,Math.floor(minutes*0.4)),coins:chain.track==='main'&&chain.id===primaryMainChainId?chainCompletionCoins(chain.track):0,items:chain.track==='main'&&minutes>=120?[catalogReward(`chain:${chain.id}`,'small-purple')]:[]}; }
  }
}
function catalogReward(seed: string, rarity: string) {
  const pool = COLLECTION_CATALOG.filter(item => item.rarity === rarity);
  const digest = createHash('sha256').update(seed).digest().readUInt32BE(0);
  const item = pool[digest % pool.length];
  return { itemId: item.id, name: item.name, description: item.description, rarity: item.rarity.includes('red') ? 'legendary' as const : 'rare' as const, icon: '✦', quantity: 1 };
}
function drawCatalogItem(pool: RewardPoolEntry[]) {
  const ticketInteger = randomInt(1_000_000_000); const ticket = ticketInteger / 1_000_000_000;
  let cursor = 0;
  const chosen = pool.find(entry => { cursor += entry.probability; return ticket < cursor; }) ?? pool.at(-1)!;
  const candidates = COLLECTION_CATALOG.filter(item => item.rarity === chosen.rarity && isStandardPoolEligible(item));
  const item = candidates[randomInt(candidates.length)];
  return { item:{ itemId: item.id, name: item.name, description: item.description, rarity: item.rarity, icon: '✦', quantity: chosen.quantity }, audit:{version:ECONOMY_VERSION,ticket:ticketInteger,ticketScale:1_000_000_000,rarity:chosen.rarity,probability:chosen.probability,itemId:item.id,quantity:chosen.quantity} };
}

export function mountArchiveRoutes(app: Express, { pool }: Options): void {
  mountEconomyReceipts(app, pool, ownerOf);
  app.get('/api/wallet', async (req, res, next) => {
    try {
      const [wallet, ledger] = await Promise.all([
        pool.query('SELECT currency,balance FROM wallets WHERE user_id=$1 ORDER BY currency', [ownerOf(req)]),
        pool.query('SELECT id,season_id,task_id,kind,idempotency_key,reward,economy_version,created_at FROM reward_ledger WHERE user_id=$1 ORDER BY created_at DESC LIMIT 500', [ownerOf(req)]),
      ]);
      const wallets = wallet.rows.map(({ currency, balance }) => ({ currency, balance: Number(balance) }));
      if (wallets.some(wallet => !Number.isSafeInteger(wallet.balance) || wallet.balance < 0))
        throw new Error('INVALID_WALLET_BALANCE');
      res.json({ wallets, ledger: ledger.rows });
    } catch (error) { next(error); }
  });
  app.get('/api/shop', async (req, res, next) => {
    try {
      const [wallet, operations] = await Promise.all([
        pool.query('SELECT balance FROM wallets WHERE user_id=$1 AND currency=\'learning-coin\'', [ownerOf(req)]),
        pool.query('SELECT operation_id,kind,result,pool_version,created_at FROM economy_operations WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100', [ownerOf(req)]),
      ]);
      const boxes = Object.values(BOXES).map(box => ({ ...box, expectedRecovery: poolExpectedRecovery(box.pool), poolTotal: poolTotals(box.pool) }));
      res.json({ version: ECONOMY_VERSION, balance: Number(wallet.rows[0]?.balance ?? 0), boxes, operations: operations.rows, economyCheck: validateEconomy() });
    } catch (error) { next(error); }
  });
  app.post('/api/shop/purchase', async (req, res, next) => {
    const { operationId, boxId, quantity } = req.body ?? {};
    if (typeof operationId !== 'string' || !idPattern.test(operationId) || !Object.hasOwn(BOXES, boxId) || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 20) { res.status(400).json({ error: 'INVALID_PURCHASE' }); return; }
    const box = BOXES[boxId as BoxId]; const total = box.price * quantity; const requestHash = createHash('sha256').update(JSON.stringify({ boxId, quantity, price: box.price, version: ECONOMY_VERSION })).digest('hex');
    const mismatch = tradeMismatch(req.body, ownerOf(req), total);
    if (mismatch) { res.status(409).json({ error: mismatch }); return; }
    const client = await pool.connect();
    try {
      await client.query('BEGIN'); await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [ownerOf(req)]);
      const conflict = await tradeConflict(client, ownerOf(req), operationId, 'purchase');
      if (conflict) {
        await client.query('ROLLBACK');
        res.status(409).json({ error: conflict });
        return;
      }
      const existing = await client.query('SELECT request_hash,result FROM economy_operations WHERE user_id=$1 AND operation_id=$2', [ownerOf(req), operationId]);
      if (existing.rows[0]) { if (existing.rows[0].request_hash !== requestHash) { await client.query('ROLLBACK'); res.status(409).json({ error: 'IDEMPOTENCY_KEY_REUSED' }); return; } await client.query('COMMIT'); res.json({ purchase: existing.rows[0].result, idempotent: true }); return; }
      const debit = await client.query(`UPDATE wallets SET balance = balance - $1::bigint WHERE user_id=$2 AND currency='learning-coin' AND balance >= $1 RETURNING balance`, [total, ownerOf(req)]);
      if (!debit.rowCount) { await client.query('ROLLBACK'); res.status(409).json({ error: 'INSUFFICIENT_BALANCE', required: total }); return; }
      const item = rarityBoxItem(box.id); item.quantity = quantity;
      const existingStock = await client.query('SELECT quantity FROM inventory_items WHERE user_id=$1 AND item_id=$2 FOR UPDATE', [ownerOf(req), item.itemId]);
      if (Number(existingStock.rows[0]?.quantity ?? 0) > 2_147_483_647 - quantity) { await client.query('ROLLBACK'); res.status(409).json({ error: 'INVENTORY_LIMIT' }); return; }
      await client.query(`INSERT INTO inventory_items(user_id,item_id,definition,quantity) VALUES($1,$2,$3,$4)
        ON CONFLICT(user_id,item_id) DO UPDATE SET quantity=inventory_items.quantity+EXCLUDED.quantity`, [ownerOf(req), item.itemId, JSON.stringify(item), quantity]);
      const result = { operationId, boxId, itemId: item.itemId, title: box.title, quantity, unitPrice: box.price, total, balance: Number(debit.rows[0].balance), version: ECONOMY_VERSION };
      await client.query('INSERT INTO economy_operations(user_id,operation_id,kind,request_hash,result,pool_version) VALUES($1,$2,\'purchase\',$3,$4,$5)', [ownerOf(req), operationId, requestHash, JSON.stringify(result), ECONOMY_VERSION]);
      await client.query('INSERT INTO inventory_acquisitions(user_id,item_id,quantity,source_type,source_id) VALUES($1,$2,$3,\'purchase\',$4)', [ownerOf(req),item.itemId,quantity,operationId]);
      await client.query('COMMIT'); res.status(201).json({ purchase: result, idempotent: false });
    } catch (error) { await client.query('ROLLBACK').catch(() => undefined); next(error); } finally { client.release(); }
  });
  app.post('/api/inventory/open', async (req, res, next) => {
    const { operationId, boxId, quantity } = req.body ?? {};
    if (typeof operationId !== 'string' || !idPattern.test(operationId) || !Object.hasOwn(BOXES, boxId) || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 10) { res.status(400).json({ error: 'INVALID_OPENING' }); return; }
    const box = BOXES[boxId as BoxId]; const item = rarityBoxItem(box.id); const requestHash = createHash('sha256').update(JSON.stringify({ boxId, quantity, version: ECONOMY_VERSION })).digest('hex');
    const mismatch = tradeMismatch(req.body, ownerOf(req));
    if (mismatch) { res.status(409).json({ error: mismatch }); return; }
    const client = await pool.connect();
    try {
      await client.query('BEGIN'); await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [ownerOf(req)]);
      const conflict = await tradeConflict(client, ownerOf(req), operationId, 'open');
      if (conflict) {
        await client.query('ROLLBACK');
        res.status(409).json({ error: conflict });
        return;
      }
      const existing = await client.query('SELECT request_hash,result FROM economy_operations WHERE user_id=$1 AND operation_id=$2', [ownerOf(req), operationId]);
      if (existing.rows[0]) { if (existing.rows[0].request_hash !== requestHash) { await client.query('ROLLBACK'); res.status(409).json({ error: 'IDEMPOTENCY_KEY_REUSED' }); return; } await client.query('COMMIT'); res.json({ opening: existing.rows[0].result, idempotent: true }); return; }
      const stock = await client.query('SELECT quantity FROM inventory_items WHERE user_id=$1 AND item_id=$2 FOR UPDATE', [ownerOf(req), item.itemId]);
      if (!stock.rows[0] || Number(stock.rows[0].quantity) < quantity) { await client.query('ROLLBACK'); res.status(409).json({ error: 'INSUFFICIENT_BOXES', available: Number(stock.rows[0]?.quantity ?? 0) }); return; }
      await client.query('UPDATE inventory_items SET quantity = quantity - $1::integer WHERE user_id=$2 AND item_id=$3', [quantity, ownerOf(req), item.itemId]);
      const results = Array.from({ length: quantity }, (_, index) => ({ opening: index + 1, ...drawCatalogItem(box.pool), pool: box.pool }));
      for (const result of results) {
        const reward = result.item;
        await client.query(`INSERT INTO inventory_items(user_id,item_id,definition,quantity) VALUES($1,$2,$3,$4)
          ON CONFLICT(user_id,item_id) DO UPDATE SET quantity=inventory_items.quantity+EXCLUDED.quantity`, [ownerOf(req), reward.itemId, JSON.stringify(reward), reward.quantity]);
        await client.query('INSERT INTO inventory_acquisitions(user_id,item_id,quantity,source_type,source_id) VALUES($1,$2,$3,\'box-open\',$4)', [ownerOf(req),reward.itemId,reward.quantity,operationId]);
      }
      const data = { operationId, boxId, boxTitle: box.title, quantity, results, createdAt: new Date().toISOString() };
      await client.query('INSERT INTO economy_operations(user_id,operation_id,kind,request_hash,result,pool_version) VALUES($1,$2,\'open\',$3,$4,$5)', [ownerOf(req), operationId, requestHash, JSON.stringify(data), ECONOMY_VERSION]);
      await client.query('COMMIT'); res.status(201).json({ opening: data, idempotent: false });
    } catch (error) { await client.query('ROLLBACK').catch(() => undefined); next(error); } finally { client.release(); }
  });
  app.get('/api/challenges', async (_req, res) => {
    res.json({ version: ECONOMY_VERSION, tiers: Object.entries(CHALLENGES).map(([id, tier]) => ({ id, ...tier, rewardExpectedRecovery: poolExpectedRecovery(tier.pool), poolTotal: poolTotals(tier.pool) })) });
  });
  app.get('/api/challenges/history', async (req,res,next) => {
    try { const result=await pool.query('SELECT id,season_id,task_id,tier,status,entry_fee,prompt,evidence,evaluation,reward_item,reward_coins,draw_audit,pool_version,started_at,deadline_at,settled_at FROM challenge_runs WHERE user_id=$1 ORDER BY created_at DESC LIMIT 30',[ownerOf(req)]); res.json({challenges:result.rows}); } catch(error){next(error);}
  });
  app.post('/api/challenges/enter', async (req, res, next) => {
    const { seasonId, taskId, tier: tierId } = req.body ?? {};
    if (typeof seasonId !== 'string' || !idPattern.test(seasonId) || typeof taskId !== 'string' || taskId.length > 128 || !Object.hasOwn(CHALLENGES, tierId)) { res.status(400).json({ error: 'INVALID_CHALLENGE' }); return; }
    const tier = CHALLENGES[tierId as ChallengeTier]; const client = await pool.connect();
    try {
      await client.query('BEGIN'); await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [ownerOf(req)]);
      const season = await client.query<Row>('SELECT id,campaign_id,title,revision,state,created_at,updated_at,lifecycle_status FROM seasons WHERE id=$1 AND owner_user_id=$2 FOR UPDATE', [seasonId, ownerOf(req)]);
      const row = season.rows[0]; const task = row?.state.campaign.stages.flatMap(stage => stage.tasks).find(item => item.id === taskId);
      if (!row || !task) { await client.query('ROLLBACK'); res.status(404).json({ error: 'TASK_NOT_FOUND' }); return; }
      if(row.lifecycle_status!=='active'){await client.query('ROLLBACK');res.status(409).json({error:row.lifecycle_status==='paused'?'SEASON_PAUSED':'ARCHIVED_SEASON_READ_ONLY'});return;}
      if (row.state.progress[taskId]?.status === 'completed' || !isTaskUnlocked(row.state.campaign, row.state.progress, taskId)) { await client.query('ROLLBACK'); res.status(409).json({ error: 'CHALLENGE_TASK_NOT_AVAILABLE' }); return; }
      const recent = await client.query('SELECT 1 FROM challenge_runs WHERE user_id=$1 AND started_at>now()-interval \'24 hours\' AND status IN (\'active\',\'evaluating\',\'passed\',\'failed\',\'abandoned\') LIMIT 1', [ownerOf(req)]);
      if (recent.rowCount) { await client.query('ROLLBACK'); res.status(429).json({ error: 'DAILY_CHALLENGE_LIMIT' }); return; }
      const debit = await client.query(`UPDATE wallets SET balance = balance - $1::bigint WHERE user_id=$2 AND currency='learning-coin' AND balance >= $1 RETURNING balance`, [tier.entryFee, ownerOf(req)]);
      if (!debit.rowCount) { await client.query('ROLLBACK'); res.status(409).json({ error: 'INSUFFICIENT_BALANCE', required: tier.entryFee }); return; }
      const id = randomUUID(); const deadline = new Date(Date.now() + (tier.minutes * 2 + 15) * 60_000);
      const prompt = `基于已学习任务「${task.title}」独立完成挑战。\n\n任务目标：${task.brief}\n\n提交可检查的解释、步骤或作品证据；先提交，再显示标准。`;
      await client.query('INSERT INTO challenge_runs(id,user_id,season_id,task_id,tier,status,entry_fee,prompt,deadline_at) VALUES($1,$2,$3,$4,$5,\'active\',$6,$7,$8)', [id, ownerOf(req), seasonId, taskId, tierId, tier.entryFee, prompt, deadline]);
      await client.query('COMMIT'); res.status(201).json({ challenge: { id, seasonId, taskId, tier: tierId, title: tier.title, status: 'active', entryFee: tier.entryFee, prompt, acceptance: task.acceptance, deadlineAt: deadline.toISOString(), hintLimit: tier.hintLimit }, balance: Number(debit.rows[0].balance) });
    } catch (error) { await client.query('ROLLBACK').catch(() => undefined); next(error); } finally { client.release(); }
  });
  app.post('/api/challenges/:id/abandon', async (req, res, next) => {
    if (!idPattern.test(req.params.id)) { res.status(400).json({ error: 'INVALID_CHALLENGE_ID' }); return; }
    try { const result = await pool.query(`UPDATE challenge_runs SET status='abandoned',settled_at=now() WHERE id=$1 AND user_id=$2 AND status='active' RETURNING id,status,entry_fee`, [req.params.id, ownerOf(req)]); if (!result.rowCount) { res.status(409).json({ error: 'CHALLENGE_NOT_ACTIVE' }); return; } res.json({ challenge: result.rows[0], refunded: false }); }
    catch (error) { next(error); }
  });
  app.get('/api/profile', async (req, res, next) => {
    try {
      const userId = ownerOf(req);
      const [user, profile, seasons, wallet, items, rewards, challenges, seasonalCollectibles, currentSelection] = await Promise.all([
        pool.query('SELECT email,created_at FROM users WHERE id=$1', [userId]),
        pool.query('SELECT nickname,avatar_url,bio,is_public FROM user_profiles WHERE user_id=$1', [userId]),
        pool.query<{ id:string; title:string; state:LearningState; revision:number; updated_at:Date|string; created_at:Date|string; lifecycle_status:string }>('SELECT id,title,state,revision,updated_at,created_at,lifecycle_status FROM seasons WHERE owner_user_id=$1 ORDER BY updated_at DESC', [userId]),
        pool.query('SELECT balance FROM wallets WHERE user_id=$1 AND currency=\'learning-coin\'', [userId]),
        pool.query(`SELECT i.item_id,i.definition,i.quantity,i.acquired_at,COALESCE(p.is_showcased,false) is_showcased,COALESCE(p.showcase_order,0) showcase_order FROM inventory_items i LEFT JOIN inventory_item_preferences p ON p.user_id=i.user_id AND p.item_id=i.item_id WHERE i.user_id=$1 AND i.quantity>0`, [userId]),
        pool.query('SELECT reward FROM reward_ledger WHERE user_id=$1', [userId]),
        pool.query('SELECT id,tier,status,entry_fee,reward_item,reward_coins,draw_audit,pool_version,started_at,settled_at FROM challenge_runs WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100', [userId]),
        pool.query(`SELECT c.season_id,c.item_id,c.reward_key,c.definition,c.final_task_id,c.claimed_at,s.title,
          EXISTS(SELECT 1 FROM season_collectible_claims x WHERE x.owner_user_id=c.owner_user_id AND x.reward_key=c.reward_key) AS claimed,
          s.state->'progress'->c.final_task_id->>'evidence' AS final_evidence
          FROM season_collectibles c JOIN seasons s ON s.id=c.season_id WHERE c.owner_user_id=$1 ORDER BY c.created_at DESC`, [userId]),
        pool.query('SELECT season_id,revision FROM user_current_seasons WHERE user_id=$1',[userId]),
      ]);
      const kinds = items.rows.filter((item: any) => COLLECTION_CATALOG.some(entry => entry.id === item.item_id)).length;
      const seasonalByTarget = new Map<string, (typeof seasonalCollectibles.rows)[number]>();
      for (const collectible of seasonalCollectibles.rows as Array<{ reward_key: string } & Record<string, unknown>>) {
        if (!seasonalByTarget.has(collectible.reward_key)) seasonalByTarget.set(collectible.reward_key, collectible);
      }
      const profileData = profile.rows[0] ?? { nickname: '行动者', avatar_url: '', bio: '', is_public: false };
      const profileSeasons=seasons.rows.map((row:any)=>{
        const allTasks=row.state.campaign.stages.flatMap((stage:any)=>stage.tasks);
        const mainTasks=allTasks.filter((task:any)=>(task.track??'main')==='main');
        const completedTasks=allTasks.filter((task:any)=>row.state.progress[task.id]?.status==='completed');
        const mainCompleted=mainTasks.filter((task:any)=>row.state.progress[task.id]?.status==='completed');
        const lastTask=allTasks.find((task:any)=>task.id===row.state.lastTaskId&&row.state.progress[task.id]?.status!=='completed'&&isTaskUnlocked(row.state.campaign,row.state.progress,task.id));
        const nextTask=lastTask??mainTasks.find((task:any)=>row.state.progress[task.id]?.status!=='completed'&&isTaskUnlocked(row.state.campaign,row.state.progress,task.id))??allTasks.find((task:any)=>row.state.progress[task.id]?.status!=='completed'&&isTaskUnlocked(row.state.campaign,row.state.progress,task.id));
        const nextStageIndex=nextTask?row.state.campaign.stages.findIndex((stage:any)=>stage.tasks.some((task:any)=>task.id===nextTask.id)):-1;
        const finalId=row.state.campaign.seasonalCollectible?.finalTaskId??row.state.campaign.stages.at(-1)?.gateTaskIds?.at(-1);
        const finalTask=allTasks.find((task:any)=>task.id===finalId)??mainTasks.at(-1);
        const mainlineDone=mainCompleted.length===mainTasks.length;
        const status=row.lifecycle_status!=='active'?row.lifecycle_status:mainlineDone?'completed':'active';
        const studyDates=[...completedTasks.map((task:any)=>row.state.progress[task.id]?.completedAt),...(row.state.reviews??[]).flatMap((card:any)=>card.history?.map((entry:any)=>entry.at)??[])].filter(Boolean).sort();
        return {id:row.id,revision:row.revision,title:row.title,goal:row.state.campaign.goal,createdAt:row.created_at,updatedAt:row.updated_at,lastStudyAt:studyDates.at(-1)??null,
          desiredArtifact:row.state.campaign.desiredArtifact??row.state.campaign.ultimateReward,
          finalProjectEvidence:finalTask&&row.state.progress[finalTask.id]?.status==='completed'?row.state.progress[finalTask.id]?.evidence:null,
          status,completed:completedTasks.length,total:allTasks.length,mainlineCompleted:mainCompleted.length,mainlineTotal:mainTasks.length,
          selfCompleted:completedTasks.filter((task:any)=>row.state.progress[task.id]?.verification==='self').length,
          aiCompleted:completedTasks.filter((task:any)=>row.state.progress[task.id]?.verification==='ai').length,
          currentStageIndex:nextStageIndex,nextTaskId:nextTask?.id??null,nextTaskTitle:nextTask?.title??null,
          stages:row.state.campaign.stages.map((stage:any)=>({title:stage.title,completed:(stage.gateTaskIds??stage.mainlineTaskIds??[]).every((id:string)=>row.state.progress[id]?.status==='completed')})),
          grid:(row.state.campaign.nineGrid??[]).map((slot:any)=>({title:slot.title,evidence:row.state.gridOutcomes?.[slot.id]?.artifact??null})),
        };
      });
      const showcased=items.rows.filter((item:any)=>item.is_showcased).sort((a:any,b:any)=>a.showcase_order-b.showcase_order).slice(0,4).map((item:any)=>({...(COLLECTION_CATALOG.find(def=>def.id===item.item_id)??item.definition),quantity:item.quantity,itemId:item.item_id,showcaseOrder:item.showcase_order}));
      const activity=[...seasons.rows.flatMap((row:any)=>Object.entries(row.state.progress).filter(([,progress]:any)=>progress.status==='completed').map(([taskId,progress]:any)=>({kind:'learning',seasonId:row.id,seasonTitle:row.title,taskId,title:row.state.campaign.stages.flatMap((stage:any)=>stage.tasks).find((task:any)=>task.id===taskId)?.title??taskId,verification:progress.verification??'self',at:progress.completedAt??row.updated_at}))),...challenges.rows.map((run:any)=>({kind:'challenge',id:run.id,tier:run.tier,status:run.status,at:run.settled_at??run.started_at}))].sort((a:any,b:any)=>new Date(b.at).getTime()-new Date(a.at).getTime()).slice(0,40);
      res.json({ profile: { ...profileData, joinedAt: user.rows[0]?.created_at }, balance: Number(wallet.rows[0]?.balance ?? 0), xp: rewards.rows.reduce((sum: number, row: any) => sum + Number(row.reward?.xp ?? 0), 0), currentSeasonId:currentSelection.rows[0]?.season_id??null,selectionRevision:Number(currentSelection.rows[0]?.revision??0),seasons:profileSeasons, collection: { kinds, total: COLLECTION_CATALOG.length, completion: kinds / COLLECTION_CATALOG.length, byRarity: Object.fromEntries(['small-purple','small-gold','large-gold','small-red','large-red'].map(rarity => [rarity, items.rows.filter((item: any) => COLLECTION_CATALOG.some(def=>def.id===item.item_id&&def.rarity===rarity)).length])) }, seasonalCollectibles: [...seasonalByTarget.values()], showcased,activity, challenges: challenges.rows, private: !profileData.is_public });
    } catch (error) { next(error); }
  });
  app.post('/api/profile', async (req, res, next) => {
    const body = req.body ?? {};
    if (typeof body.nickname !== 'string' || body.nickname.trim().length < 1 || body.nickname.trim().length > 32 || typeof body.avatarUrl !== 'string' || !profileAvatars.has(body.avatarUrl) || typeof body.bio !== 'string' || body.bio.length > 240 || body.isPublic !== false) { res.status(400).json({ error: 'INVALID_PROFILE' }); return; }
    try {
      const result = await pool.query(`INSERT INTO user_profiles(user_id,nickname,avatar_url,bio,is_public) VALUES($1,$2,$3,$4,false) ON CONFLICT(user_id) DO UPDATE SET nickname=EXCLUDED.nickname,avatar_url=EXCLUDED.avatar_url,bio=EXCLUDED.bio,updated_at=now() RETURNING nickname,avatar_url,bio,is_public`, [ownerOf(req), body.nickname.trim(), body.avatarUrl, body.bio.trim()]);
      res.json({ profile: result.rows[0] });
    } catch (error) { next(error); }
  });
  app.get('/api/inventory', async (req, res, next) => {
    try {
      const [items, ledger] = await Promise.all([
        pool.query(`SELECT i.item_id,i.definition,i.quantity,i.acquired_at,COALESCE(p.is_locked,false) AS is_locked,COALESCE(p.is_showcased,false) AS is_showcased
          FROM inventory_items i LEFT JOIN inventory_item_preferences p ON p.user_id=i.user_id AND p.item_id=i.item_id
          WHERE i.user_id=$1 AND i.quantity>0 ORDER BY i.acquired_at DESC`, [ownerOf(req)]),
        pool.query('SELECT season_id,task_id,reward,economy_version,created_at FROM reward_ledger WHERE user_id=$1 ORDER BY created_at DESC LIMIT 2000', [ownerOf(req)]),
      ]);
      const sources = new Map<string, Array<{ seasonId: string; taskId: string; acquiredAt: Date | string }>>();
      for (const row of ledger.rows as Array<{ season_id: string; task_id: string; reward: { items?: Array<{ itemId: string }> }; created_at: Date | string }>) {
        for (const item of row.reward?.items ?? []) sources.set(item.itemId, [...(sources.get(item.itemId) ?? []), { seasonId: row.season_id, taskId: row.task_id, acquiredAt: row.created_at }]);
      }
      const acquisitions = await pool.query('SELECT item_id,source_type,source_id,season_id,task_id,created_at FROM inventory_acquisitions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 4000', [ownerOf(req)]);
      for (const row of acquisitions.rows as Array<{item_id:string;source_type:string;source_id:string;season_id:string|null;task_id:string|null;created_at:Date|string}>) sources.set(row.item_id,[...(sources.get(row.item_id)??[]),{seasonId:row.season_id??row.source_type,taskId:row.task_id??`${row.source_type}:${row.source_id}`,acquiredAt:row.created_at}]);
      const rarity = req.query.rarity;
      const seasonId = req.query.seasonId;
      const filtered = (items.rows as Array<{ item_id: string; definition: Record<string, unknown>; quantity: number; acquired_at: Date | string }>).map(row => ({ ...row, sources: sources.get(row.item_id) ?? [] }))
        .filter(item => (!rarity || item.definition.rarity === rarity) && (!seasonId || item.sources.some(source => source.seasonId === seasonId)));
      const [sales, economy, challenge, learning, seasonal] = await Promise.all([
        pool.query('SELECT operation_id,items,coins,economy_version,created_at FROM inventory_sales WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100', [ownerOf(req)]),
        pool.query('SELECT operation_id,kind,result,pool_version,created_at FROM economy_operations WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100', [ownerOf(req)]),
        pool.query('SELECT id,tier,status,entry_fee,reward_item,reward_coins,draw_audit,pool_version,started_at,settled_at FROM challenge_runs WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100', [ownerOf(req)]),
        pool.query('SELECT id,season_id,task_id,kind,reward,economy_version,created_at FROM reward_ledger WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100', [ownerOf(req)]),
        pool.query(`SELECT c.season_id,c.final_task_id,c.definition,c.claimed_at,s.title FROM season_collectibles c JOIN seasons s ON s.id=c.season_id
          WHERE c.owner_user_id=$1 AND c.claimed_at IS NOT NULL ORDER BY c.claimed_at DESC LIMIT 100`, [ownerOf(req)]),
      ]);
      const history = sales.rows.map(publicSale);
      res.json({ items: filtered, sales: history, transactions: [...history.map(row=>({...row,kind:'sale'})),...economy.rows,...challenge.rows.map(row=>({...row,kind:`challenge_${row.status}`})),...learning.rows,...seasonal.rows.map((row:any)=>({id:`season-exclusive-${row.season_id}`,kind:'season_exclusive',season_id:row.season_id,task_id:row.final_task_id,result:{item:row.definition},created_at:row.claimed_at}))].sort((a,b)=>new Date(b.created_at??b.started_at).getTime()-new Date(a.created_at??a.started_at).getTime()).slice(0,100) });
    } catch (error) { next(error); }
  });

  app.post('/api/inventory/preferences', async (req, res, next) => {
    const items = req.body?.items;
    if (!Array.isArray(items) || items.length < 1 || items.length > 155 || items.some((item: any) => typeof item?.itemId !== 'string' || item.itemId.length > 128 || typeof item.locked !== 'boolean' || typeof item.showcased !== 'boolean' || (item.showcaseOrder !== undefined && (!Number.isInteger(item.showcaseOrder) || item.showcaseOrder < 0 || item.showcaseOrder > 3)))) { res.status(400).json({ error: 'INVALID_INVENTORY_PREFERENCES' }); return; }
    if (new Set(items.map((item:any)=>item.itemId)).size !== items.length || items.filter((item:any)=>item.showcased).length > 4) { res.status(400).json({error:'SHOWCASE_LIMIT'}); return; }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [ownerOf(req)]);
      for (const item of items) {
        const owned = await client.query('SELECT 1 FROM inventory_items WHERE user_id=$1 AND item_id=$2 AND quantity>0', [ownerOf(req), item.itemId]);
        if (!owned.rowCount) { await client.query('ROLLBACK'); res.status(404).json({ error: 'ITEM_NOT_OWNED', itemId: item.itemId }); return; }
        let order=item.showcaseOrder;
        if(order===undefined&&item.showcased){
          const existing=await client.query<{item_id:string;showcase_order:number}>('SELECT item_id,showcase_order FROM inventory_item_preferences WHERE user_id=$1 AND is_showcased=true',[ownerOf(req)]);
          order=existing.rows.find(row=>row.item_id===item.itemId)?.showcase_order??[0,1,2,3].find(slot=>!existing.rows.some(row=>row.showcase_order===slot));
          if(order===undefined){await client.query('ROLLBACK');res.status(409).json({error:'SHOWCASE_LIMIT'});return;}
        }
        await client.query(`INSERT INTO inventory_item_preferences(user_id,item_id,is_locked,is_showcased,showcase_order) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(user_id,item_id) DO UPDATE SET is_locked=EXCLUDED.is_locked,is_showcased=EXCLUDED.is_showcased,showcase_order=EXCLUDED.showcase_order,updated_at=now()`, [ownerOf(req), item.itemId, item.locked, item.showcased,order??0]);
      }
      const showcase=await client.query<{showcase_order:number}>('SELECT showcase_order FROM inventory_item_preferences WHERE user_id=$1 AND is_showcased=true',[ownerOf(req)]);
      if(showcase.rows.length>4||new Set(showcase.rows.map(row=>row.showcase_order)).size!==showcase.rows.length){await client.query('ROLLBACK');res.status(409).json({error:'SHOWCASE_LIMIT_OR_ORDER_CONFLICT'});return;}
      await client.query('COMMIT'); res.json({ saved: items.length });
    } catch (error) { await client.query('ROLLBACK').catch(() => undefined); next(error); }
    finally { client.release(); }
  });

  app.post('/api/inventory/sell', async (req, res, next) => {
    const operationId = req.body?.operationId;
    const requested = req.body?.items;
    if (typeof operationId !== 'string' || !idPattern.test(operationId) || !Array.isArray(requested) || requested.length < 1 || requested.length > 155 || requested.some((item: any) => typeof item?.itemId !== 'string' || !Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 10000) || new Set(requested.map((item: any) => item.itemId)).size !== requested.length) { res.status(400).json({ error: 'INVALID_SALE' }); return; }
    const requestHash=createHash('sha256').update(JSON.stringify(requested.map((item:any)=>({itemId:item.itemId,quantity:item.quantity})).sort((a:any,b:any)=>a.itemId.localeCompare(b.itemId)))).digest('hex');
    const mismatch = tradeMismatch({ expectedUserId: req.body.expectedUserId, economyVersion: req.body.economyVersion }, ownerOf(req));
    if (mismatch) { res.status(409).json({ error: mismatch }); return; }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [ownerOf(req)]);
      const conflict = await tradeConflict(client, ownerOf(req), operationId, 'sale');
      if (conflict) {
        await client.query('ROLLBACK');
        res.status(409).json({ error: conflict });
        return;
      }
      const already = await client.query('SELECT operation_id,items,coins,created_at,economy_version,request_hash FROM inventory_sales WHERE user_id=$1 AND operation_id=$2', [ownerOf(req), operationId]);
      if (already.rows[0]) {
        const { request_hash: originalHash, items } = already.rows[0];
        const sale = publicSale(already.rows[0]);
        const matches = originalHash ? originalHash === requestHash :
          Array.isArray(items) && items.length === requested.length &&
          requested.every((line: { itemId: string; quantity: number }) =>
            items.some((prior: { itemId: string; quantity: number }) =>
              prior.itemId === line.itemId && prior.quantity === line.quantity));
        if (!matches || tradeMismatch(req.body, ownerOf(req), sale.coins)) {
          await client.query('ROLLBACK');
          res.status(409).json({ error: matches ? 'QUOTE_CHANGED' : 'IDEMPOTENCY_KEY_REUSED' });
          return;
        }
        await client.query('COMMIT');
        res.json({ sale, idempotent: true });
        return;
      }
      const items = [] as Array<{ itemId: string; name: string; quantity: number; unitPrice: number; total: number }>;
      let total = 0;
      for (const requestedItem of requested as Array<{ itemId: string; quantity: number }>) {
        const definition = COLLECTION_CATALOG.find(item => item.id === requestedItem.itemId);
        if (!definition || !definition.sellable || definition.limited) { await client.query('ROLLBACK'); res.status(422).json({ error: 'ITEM_NOT_SELLABLE', itemId: requestedItem.itemId }); return; }
        const held = await client.query('SELECT quantity FROM inventory_items WHERE user_id=$1 AND item_id=$2 FOR UPDATE', [ownerOf(req), requestedItem.itemId]);
        if (!held.rows[0] || Number(held.rows[0].quantity) < requestedItem.quantity) { await client.query('ROLLBACK'); res.status(409).json({ error: 'INSUFFICIENT_ITEM_QUANTITY', itemId: requestedItem.itemId }); return; }
        const preference = await client.query('SELECT is_locked FROM inventory_item_preferences WHERE user_id=$1 AND item_id=$2', [ownerOf(req), requestedItem.itemId]);
        if (preference.rows[0]?.is_locked) { await client.query('ROLLBACK'); res.status(409).json({ error: 'ITEM_LOCKED', itemId: requestedItem.itemId }); return; }
        const line = requestedItem.quantity * definition.sellPrice; total += line;
        items.push({ itemId: definition.id, name: definition.name, quantity: requestedItem.quantity, unitPrice: definition.sellPrice, total: line });
      }
      if (!Number.isSafeInteger(total) || total <= 0) { await client.query('ROLLBACK'); res.status(422).json({ error: 'INVALID_SALE_TOTAL' }); return; }
      if (tradeMismatch(req.body, ownerOf(req), total)) {
        await client.query('ROLLBACK');
        res.status(409).json({ error: 'QUOTE_CHANGED' });
        return;
      }
      for (const item of items) await client.query('UPDATE inventory_items SET quantity = quantity - $1::integer WHERE user_id=$2 AND item_id=$3', [item.quantity, ownerOf(req), item.itemId]);
      const credited=await client.query(`INSERT INTO wallets(user_id,currency,balance) VALUES($1,'learning-coin',$2)
        ON CONFLICT(user_id,currency) DO UPDATE SET balance=wallets.balance+EXCLUDED.balance WHERE wallets.balance <= 9007199254740991-EXCLUDED.balance RETURNING balance`, [ownerOf(req), total]);
      if(!credited.rowCount){await client.query('ROLLBACK');res.status(409).json({error:'WALLET_LIMIT'});return;}
      const sale = await client.query(`INSERT INTO inventory_sales(user_id,operation_id,items,coins,request_hash,economy_version) VALUES($1,$2,$3,$4,$5,$6)
        RETURNING operation_id,items,coins,created_at,economy_version`, [ownerOf(req), operationId, JSON.stringify(items), total,requestHash,ECONOMY_VERSION]);
      const confirmed = publicSale(sale.rows[0]);
      if (confirmed.coins !== total) throw new RangeError('INVALID_SALE_AMOUNT');
      await client.query('COMMIT'); res.json({ sale: confirmed, idempotent: false });
    } catch (error) { await client.query('ROLLBACK').catch(() => undefined); next(error); }
    finally { client.release(); }
  });

  app.get('/api/seasons', async (req, res, next) => {
    try {
      const [result, selection] = await Promise.all([
        pool.query<Row>('SELECT id,campaign_id,title,revision,state,created_at,updated_at,lifecycle_status FROM seasons WHERE owner_user_id=$1 ORDER BY updated_at DESC', [ownerOf(req)]),
        pool.query<{ season_id:string|null; revision:number }>('SELECT season_id,revision FROM user_current_seasons WHERE user_id=$1', [ownerOf(req)]),
      ]);
      res.json({ seasons: result.rows.map(publicSeason), currentSeasonId: selection.rows[0]?.season_id ?? null, selectionRevision: Number(selection.rows[0]?.revision ?? 0) });
    } catch (error) { next(error); }
  });

  app.get('/api/seasons/current', async (req,res,next) => {
    try {
      const result=await pool.query<{season_id:string|null;revision:number;id?:string;campaign_id?:string;title?:string;season_revision?:number;state?:LearningState;created_at?:Date|string;updated_at?:Date|string;lifecycle_status?:'active'|'paused'|'archived'}>(`SELECT u.season_id,u.revision,s.id,s.campaign_id,s.title,s.revision season_revision,s.state,s.created_at,s.updated_at,s.lifecycle_status
        FROM user_current_seasons u LEFT JOIN seasons s ON s.id=u.season_id AND s.owner_user_id=u.user_id WHERE u.user_id=$1`,[ownerOf(req)]);
      const row=result.rows[0];
      res.json({currentSeasonId:row?.season_id??null,selectionRevision:Number(row?.revision??0),...(row?.id?{season:publicSeason({id:row.id,campaign_id:row.campaign_id!,title:row.title!,revision:row.season_revision!,state:row.state!,created_at:row.created_at!,updated_at:row.updated_at!,lifecycle_status:row.lifecycle_status})}:{})});
    }catch(error){next(error);}
  });

  app.put('/api/seasons/current', async (req,res,next) => {
    const { seasonId, revision } = req.body ?? {};
    if (!idPattern.test(seasonId ?? '') || !Number.isInteger(revision) || revision < 0) { res.status(400).json({error:'INVALID_SEASON_SELECTION'}); return; }
    const client=await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[ownerOf(req)]);
      const current=await client.query<{revision:number}>('SELECT revision FROM user_current_seasons WHERE user_id=$1 FOR UPDATE',[ownerOf(req)]);
      const actual=current.rows[0]?.revision??0;
      if(actual!==revision){await client.query('ROLLBACK');res.status(409).json({error:'SEASON_SELECTION_CONFLICT',revision:actual});return;}
      const target=await client.query<{id:string}>('SELECT id FROM seasons WHERE id=$1 AND owner_user_id=$2 AND lifecycle_status<>\'archived\' FOR UPDATE',[seasonId,ownerOf(req)]);
      if(!target.rowCount){await client.query('ROLLBACK');res.status(404).json({error:'SEASON_NOT_AVAILABLE'});return;}
      const updated=await client.query<{revision:number}>('INSERT INTO user_current_seasons(user_id,season_id,revision) VALUES($1,$2,1) ON CONFLICT(user_id) DO UPDATE SET season_id=EXCLUDED.season_id,revision=user_current_seasons.revision+1,updated_at=now() RETURNING revision',[ownerOf(req),seasonId]);
      await client.query('UPDATE seasons SET updated_at=now() WHERE id=$1',[seasonId]);
      await client.query('COMMIT');res.json({currentSeasonId:seasonId,revision:updated.rows[0].revision});
    } catch(error){await client.query('ROLLBACK').catch(()=>undefined);next(error);} finally{client.release();}
  });

  app.patch('/api/seasons/:id/lifecycle', async(req,res,next)=>{
    const {status,revision,selectionRevision}=req.body??{};
    if(!idPattern.test(req.params.id)||!['active','paused','archived'].includes(status)||!Number.isInteger(revision)||revision<1||!Number.isInteger(selectionRevision)||selectionRevision<0){res.status(400).json({error:'INVALID_SEASON_LIFECYCLE'});return;}
    const client=await pool.connect();
    try{
      await client.query('BEGIN');
      await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[ownerOf(req)]);
      const current=await client.query<{season_id:string|null;revision:number}>('SELECT season_id,revision FROM user_current_seasons WHERE user_id=$1 FOR UPDATE',[ownerOf(req)]);
      const actualSelectionRevision=Number(current.rows[0]?.revision??0);
      if(actualSelectionRevision!==selectionRevision){await client.query('ROLLBACK');res.status(409).json({error:'SEASON_SELECTION_CONFLICT',selectionRevision:actualSelectionRevision,currentSeasonId:current.rows[0]?.season_id??null});return;}
      const found=await client.query<Row>('SELECT id,campaign_id,title,revision,state,created_at,updated_at,lifecycle_status FROM seasons WHERE id=$1 AND owner_user_id=$2 FOR UPDATE',[req.params.id,ownerOf(req)]);
      const old=found.rows[0];if(!old){await client.query('ROLLBACK');res.status(404).json({error:'NOT_FOUND'});return;}
      if(old.revision!==revision){await client.query('ROLLBACK');res.status(409).json({error:'REVISION_CONFLICT',season:publicSeason(old)});return;}
      if(old.lifecycle_status==='archived'&&status!=='archived'){await client.query('ROLLBACK');res.status(409).json({error:'ARCHIVED_SEASON_READ_ONLY'});return;}
      if(old.lifecycle_status===status){await client.query('COMMIT');res.json({season:publicSeason(old),currentSeasonId:current.rows[0]?.season_id??null,selectionRevision:actualSelectionRevision,idempotent:true});return;}
      const updated=await client.query<Row>(`UPDATE seasons SET lifecycle_status=$1,revision=revision+1,updated_at=now() WHERE id=$2 AND owner_user_id=$3 RETURNING id,campaign_id,title,revision,state,created_at,updated_at,lifecycle_status`,[status,req.params.id,ownerOf(req)]);
      let currentSeasonId=current.rows[0]?.season_id??null;let nextSelectionRevision=actualSelectionRevision;
      if(status==='archived'){
        if(currentSeasonId===req.params.id){
          const fallback=await client.query<{id:string}>('SELECT id FROM seasons WHERE owner_user_id=$1 AND id<>$2 AND lifecycle_status=\'active\' ORDER BY updated_at DESC,id LIMIT 1',[ownerOf(req),req.params.id]);
          currentSeasonId=fallback.rows[0]?.id??null;
          const selection=await client.query<{revision:number}>('UPDATE user_current_seasons SET season_id=$1,revision=revision+1,updated_at=now() WHERE user_id=$2 RETURNING revision',[currentSeasonId,ownerOf(req)]);
          nextSelectionRevision=Number(selection.rows[0]?.revision??actualSelectionRevision);
        }
      }
      await client.query('COMMIT');res.json({season:publicSeason(updated.rows[0]),currentSeasonId,selectionRevision:nextSelectionRevision});
    }catch(error){await client.query('ROLLBACK').catch(()=>undefined);next(error);}finally{client.release();}
  });

  app.post('/api/legacy-import', async (req, res, next) => {
    if (!Array.isArray(req.body?.archives) || req.body.archives.length < 1 || req.body.archives.length > 100 || JSON.stringify(req.body).length > 9_000_000) { res.status(400).json({ error: 'INVALID_IMPORT' }); return; }
    const archives: LearningState[] = [];
    for (const raw of req.body.archives as unknown[]) {
      const parsed = learningStateSchema.safeParse(raw);
      if (!parsed.success) { res.status(400).json({ error: 'INVALID_IMPORT' }); return; }
      const archive = structuredClone(parsed.data);
      archive.history = [];
      const legacyClaims = { wallet: archive.wallet, inventory: archive.inventory, rewardLedger: archive.rewardLedger };
      for (const [id, outcome] of Object.entries(archive.gridOutcomes ?? {})) archive.notes[`legacy-ninegrid-${id}`] = `旧档案中记录的成果（尚未重新验证）：${outcome.artifact}`.slice(0, 100000);
      archive.notes['legacy-reward-claims'] = `旧档奖励原始声明（未核验，仅保留记录，不计入余额）：${JSON.stringify(legacyClaims)}`.slice(0, 100000);
      archive.wallet = { currency: 'learning-coin', balance: 0 }; archive.inventory = {}; archive.rewardLedger = []; archive.gridOutcomes = {};
      normalizeCampaignRewards(archive.campaign);
      const oldProgress = archive.progress;
      archive.progress = Object.fromEntries(archive.campaign.stages.flatMap(stage => stage.tasks).map(task => {
        const old = oldProgress[task.id];
        return [task.id, { completedObjectives: old?.completedObjectives.filter(id => task.objectives.some(item => item.id === id)) ?? [], evidence: old?.evidence ?? '', ...(old?.supplementalEvidence ? { supplementalEvidence: old.supplementalEvidence } : {}), status: 'idle' as const }];
      }));
      for (const task of archive.campaign.stages.flatMap(stage => stage.tasks)) {
        const old = oldProgress[task.id];
        if (old?.status !== 'completed' || taskEvidence({ ...archive, progress: oldProgress }, task.id).trim().length < 20 || !isTaskUnlocked(archive.campaign, archive.progress, task.id)) continue;
        archive.progress[task.id] = { ...archive.progress[task.id], status: 'completed', verification: 'self', evaluationSource: 'self', selfChecked: true, completedAt: old.completedAt ?? new Date().toISOString() };
      }
      const completed = new Set(Object.entries(archive.progress).filter(([, progress]) => progress.status === 'completed').map(([id]) => id));
      archive.reviews = archive.reviews.filter(card => completed.has(card.taskId));
      for (const taskId of completed) if (!archive.reviews.some(card => card.taskId === taskId)) archive.reviews.push({ taskId, dueAt: new Date(Date.now() + 86_400_000).toISOString(), interval: 1, ease: 2.5, repetitions: 0, history: [] });
      const sanitized = learningStateSchema.safeParse(archive);
      if (!sanitized.success) { res.status(400).json({ error: 'INVALID_IMPORT' }); return; }
      archives.push(sanitized.data);
    }
    const fingerprint = createHash('sha256').update(JSON.stringify(req.body.archives)).digest('hex');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const existing = await client.query<{ season_ids: string[] }>('SELECT season_ids FROM legacy_imports WHERE owner_user_id=$1 AND source_sha256=$2', [ownerOf(req), fingerprint]);
      if (existing.rows[0]) { await client.query('ROLLBACK'); res.json({ imported: false, duplicate: true, seasonIds: existing.rows[0].season_ids }); return; }
      const seasonIds: string[] = [];
      for (const state of archives) {
        const inserted = await client.query<Row>(`INSERT INTO seasons (id,owner_user_id,campaign_id,title,revision,state) VALUES ($1,$2,$3,$4,1,$5)
          ON CONFLICT (owner_user_id,campaign_id) DO NOTHING RETURNING id,campaign_id,title,revision,state,created_at,updated_at`, [randomUUID(), ownerOf(req), state.campaign.id, state.campaign.title, JSON.stringify(state)]);
        if (inserted.rows[0]) seasonIds.push(inserted.rows[0].id);
        else {
          const found = await client.query<{ id: string }>('SELECT id FROM seasons WHERE owner_user_id=$1 AND campaign_id=$2', [ownerOf(req), state.campaign.id]);
          if (found.rows[0]) seasonIds.push(found.rows[0].id);
        }
      }
      await client.query('INSERT INTO legacy_imports (id,owner_user_id,source_sha256,season_ids) VALUES ($1,$2,$3,$4)', [randomUUID(), ownerOf(req), fingerprint, seasonIds]);
      await client.query('COMMIT');
      res.status(201).json({ imported: true, duplicate: false, seasonIds, count: seasonIds.length });
    } catch (error) { await client.query('ROLLBACK').catch(() => undefined); next(error); }
    finally { client.release(); }
  });

  app.post('/api/seasons', async (req, res, next) => {
    const parsed = learningStateSchema.safeParse(stripClientAuthority(req.body?.state));
    if (!parsed.success) { res.status(400).json({ error: 'INVALID_ARCHIVE' }); return; }
    const state = withoutClientAuthority(parsed.data);
    const expectedSelectionRevision = req.body?.selectionRevision;
    if (expectedSelectionRevision !== undefined && (!Number.isInteger(expectedSelectionRevision) || expectedSelectionRevision < 0)) { res.status(400).json({ error: 'INVALID_SEASON_SELECTION' }); return; }
    const id = randomUUID();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [ownerOf(req)]);
      const pointer = await client.query<{season_id:string|null;revision:number}>('SELECT season_id,revision FROM user_current_seasons WHERE user_id=$1 FOR UPDATE', [ownerOf(req)]);
      const actualRevision = Number(pointer.rows[0]?.revision ?? 0);
      if (expectedSelectionRevision !== undefined && expectedSelectionRevision !== actualRevision) {
        await client.query('ROLLBACK'); res.status(409).json({ error: 'SEASON_SELECTION_CONFLICT', currentSeasonId: pointer.rows[0]?.season_id ?? null, selectionRevision: actualRevision }); return;
      }
      const result = await client.query<Row>(`INSERT INTO seasons (id,owner_user_id,campaign_id,title,revision,state)
        VALUES ($1,$2,$3,$4,1,$5) RETURNING id,campaign_id,title,revision,state,created_at,updated_at`,
      [id, ownerOf(req), state.campaign.id, state.campaign.title, JSON.stringify(state)]);
      const selected = await client.query<{revision:number}>(`INSERT INTO user_current_seasons(user_id,season_id,revision) VALUES($1,$2,1)
        ON CONFLICT(user_id) DO UPDATE SET season_id=EXCLUDED.season_id,revision=user_current_seasons.revision+1,updated_at=now() RETURNING revision`, [ownerOf(req), id]);
      await client.query('COMMIT');
      res.status(201).json({ season: publicSeason(result.rows[0]), currentSeasonId: id, selectionRevision: Number(selected.rows[0].revision) });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (error && typeof error === 'object' && 'code' in error && error.code === '23505') { res.status(409).json({ error: 'SEASON_EXISTS' }); return; }
      next(error);
    } finally { client.release(); }
  });

  app.get('/api/seasons/:id', async (req, res, next) => {
    if (!idPattern.test(req.params.id)) { res.status(404).json({ error: 'NOT_FOUND' }); return; }
    res.set('Cache-Control', 'private, no-store');
    const revision = req.query.knownRevision;
    if (revision !== undefined && (typeof revision !== 'string' || !/^[1-9]\d{0,9}$/.test(revision) || Number(revision) > 2147483647)) {
      res.status(400).json({ error: 'INVALID_REVISION' });
      return;
    }
    try {
      // Keep ownership, revision and payload in one database snapshot. An unchanged
      // archive does not need to send its JSONB document to Node or the browser.
      const known = revision === undefined ? null : Number(revision);
      const result = await pool.query<Row>(
        `SELECT id,campaign_id,title,revision,CASE WHEN revision = $3::integer THEN NULL ELSE state END AS state,
                created_at,updated_at,lifecycle_status
           FROM seasons WHERE id = $1 AND owner_user_id = $2`, [req.params.id, ownerOf(req), known]);
      const season = result.rows[0];
      if (!season) { res.status(404).json({ error: 'NOT_FOUND' }); return; }
      if (known !== null && known === season.revision) { res.status(204).end(); return; }
      res.json({ season: publicSeason(season) });
    } catch (error) { next(error); }
  });

  app.put('/api/seasons/:id', async (req, res, next) => {
    if (!idPattern.test(req.params.id) || !Number.isInteger(req.body?.revision) || req.body.revision < 1) { res.status(400).json({ error: 'INVALID_REQUEST' }); return; }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const found = await client.query<Row>('SELECT id,campaign_id,title,revision,state,created_at,updated_at,lifecycle_status FROM seasons WHERE id = $1 AND owner_user_id = $2 FOR UPDATE', [req.params.id, ownerOf(req)]);
      const old = found.rows[0];
      if (!old) { await client.query('ROLLBACK'); res.status(404).json({ error: 'NOT_FOUND' }); return; }
      if (old.lifecycle_status !== 'active') { await client.query('ROLLBACK'); res.status(409).json({ error: old.lifecycle_status === 'paused' ? 'SEASON_PAUSED' : 'ARCHIVED_SEASON_READ_ONLY' }); return; }
      if (old.revision !== req.body.revision) { await client.query('ROLLBACK'); res.status(409).json({ error: 'REVISION_CONFLICT', revision: old.revision, season: publicSeason(old) }); return; }
      if (req.body?.state?.campaign?.id !== old.campaign_id) { await client.query('ROLLBACK'); res.status(400).json({ error: 'CAMPAIGN_IMMUTABLE' }); return; }
      if (!learningStateSchema.safeParse(old.state).success) {
        await client.query('ROLLBACK');
        res.status(409).json({ error: 'ARCHIVE_REPAIR_REQUIRED' });
        return;
      }
      const parsed = learningStateSchema.safeParse(stripClientAuthority(req.body?.state, old.state));
      if (!parsed.success) { await client.query('ROLLBACK'); res.status(400).json({ error: 'INVALID_ARCHIVE' }); return; }
      if (parsed.data.campaign.id !== old.campaign_id) { await client.query('ROLLBACK'); res.status(400).json({ error: 'CAMPAIGN_IMMUTABLE' }); return; }
      const state = withoutClientAuthority(parsed.data, old.state);
      if (!learningStateSchema.safeParse(state).success) {
        await client.query('ROLLBACK');
        res.status(409).json({ error: 'ARCHIVE_REPAIR_REQUIRED' });
        return;
      }
      const result = await client.query<Row>(`UPDATE seasons SET title=$1,state=$2,revision=revision+1,updated_at=now()
        WHERE id=$3 AND owner_user_id=$4 AND revision=$5
        RETURNING id,campaign_id,title,revision,state,created_at,updated_at,lifecycle_status`,
      [state.campaign.title, JSON.stringify(state), req.params.id, ownerOf(req), req.body.revision]);
      if (!result.rows[0]) { await client.query('ROLLBACK'); res.status(409).json({ error: 'REVISION_CONFLICT' }); return; }
      await client.query('COMMIT');
      res.json({ season: publicSeason(result.rows[0]) });
    } catch (error) { await client.query('ROLLBACK').catch(() => undefined); next(error); }
    finally { client.release(); }
  });

  app.post('/api/seasons/:id/settle', async (req, res, next) => {
    if (!idPattern.test(req.params.id) || typeof req.body?.taskId !== 'string' || !Number.isInteger(req.body?.revision)) { res.status(400).json({ error: 'INVALID_REQUEST' }); return; }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[ownerOf(req)]);
      const found = await client.query<Row>('SELECT id,campaign_id,title,revision,state,created_at,updated_at,lifecycle_status FROM seasons WHERE id=$1 AND owner_user_id=$2 FOR UPDATE', [req.params.id, ownerOf(req)]);
      const row = found.rows[0];
      if (!row) { await client.query('ROLLBACK'); res.status(404).json({ error: 'NOT_FOUND' }); return; }
      if (row.lifecycle_status !== 'active') { await client.query('ROLLBACK'); res.status(409).json({ error: row.lifecycle_status === 'paused' ? 'SEASON_PAUSED' : 'ARCHIVED_SEASON_READ_ONLY' }); return; }
      if (row.revision !== req.body.revision) { await client.query('ROLLBACK'); res.status(409).json({ error: 'REVISION_CONFLICT', revision: row.revision }); return; }
      const previous = row.state;
      if (!learningStateSchema.safeParse(previous).success) {
        await client.query('ROLLBACK');
        res.status(409).json({ error: 'ARCHIVE_REPAIR_REQUIRED' });
        return;
      }
      const task = previous.campaign.stages.flatMap(stage => stage.tasks).find(item => item.id === req.body.taskId);
      const progress = previous.progress[req.body.taskId];
      if (!task || !progress) { await client.query('ROLLBACK'); res.status(404).json({ error: 'TASK_NOT_FOUND' }); return; }
      if (progress.status === 'completed' && req.body.verification !== 'ai') { await client.query('ROLLBACK'); res.json({ season: publicSeason(row), alreadyCompleted: true, rewards: [] }); return; }
      if (!isTaskUnlocked(previous.campaign, previous.progress, task.id)) { await client.query('ROLLBACK'); res.status(409).json({ error: 'PREREQUISITES_NOT_MET' }); return; }
      if (taskEvidence(previous, task.id).trim().length < 20) { await client.query('ROLLBACK'); res.status(422).json({ error: 'EVIDENCE_REQUIRED' }); return; }
      let verification: 'self' | 'ai' = 'self';
      if (req.body.verification === 'ai') {
        const evidence = taskEvidence(previous, task.id);
        // A pre-upgrade, unredeemed pass still needs to meet today's evidence requirements.
        if (!(progress.status === 'completed' && progress.verification === 'ai') && needsReasoning(task, evidence)) {
          await client.query('ROLLBACK');
          res.status(422).json(reasoningRequired);
          return;
        }
        const hash = evidenceHash(evidence);
        const checked = await passedEvaluation(client, ownerOf(req), row.id, task.id, hash);
        if (!checked || progress.evaluationSource !== 'ai' || progress.evaluationEvidence !== evidence || !progress.evaluation?.passed || progress.evaluation.score < 70) { await client.query('ROLLBACK'); res.status(422).json({ error: 'AI_EVALUATION_REQUIRED' }); return; }
        if (progress.status === 'completed' && progress.verification === 'ai') { await client.query('ROLLBACK'); res.json({ season: publicSeason(row), alreadyCompleted: true, rewards: [] }); return; }
        verification = 'ai';
      } else if (!progress.selfChecked) { await client.query('ROLLBACK'); res.status(422).json({ error: 'SELF_CHECK_REQUIRED' }); return; }
      const canonical = structuredClone(previous);
      normalizeCampaignRewards(canonical.campaign);
      const completed = completeTask(canonical, task.id, verification);
      if (!learningStateSchema.safeParse(completed).success) {
        await client.query('ROLLBACK');
        res.status(409).json({ error: 'ARCHIVE_REPAIR_REQUIRED' });
        return;
      }
      const previousKeys = new Set((previous.rewardLedger ?? []).map(entry => entry.idempotencyKey));
      const additions = (completed.rewardLedger ?? []).filter(entry => !previousKeys.has(entry.idempotencyKey));
      for (const entry of additions) {
        const inserted = await client.query<{ id: string }>(`INSERT INTO reward_ledger (id,user_id,season_id,task_id,kind,idempotency_key,reward,economy_version)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (user_id,idempotency_key) DO NOTHING RETURNING id`,
        [randomUUID(), ownerOf(req), row.id, entry.taskId, entry.kind, entry.idempotencyKey, JSON.stringify(entry.reward), ECONOMY_VERSION]);
        if (!inserted.rowCount) {
          await client.query('ROLLBACK');
          res.status(409).json({ error: 'ARCHIVE_REPAIR_REQUIRED' });
          return;
        }
        if (entry.reward.coins > 0) { const credited=await client.query(`INSERT INTO wallets (user_id,currency,balance) VALUES ($1,'learning-coin',$2)
          ON CONFLICT (user_id,currency) DO UPDATE SET balance=wallets.balance+EXCLUDED.balance WHERE wallets.balance <= 9007199254740991-EXCLUDED.balance RETURNING balance`, [ownerOf(req), entry.reward.coins]); if(!credited.rowCount)throw new Error('WALLET_LIMIT'); }
        for (const item of entry.reward.items) await client.query(`INSERT INTO inventory_items (user_id,item_id,definition,quantity)
          VALUES ($1,$2,$3,$4) ON CONFLICT (user_id,item_id) DO UPDATE SET quantity=inventory_items.quantity+EXCLUDED.quantity`,
        [ownerOf(req), item.itemId, JSON.stringify(item), item.quantity]);
      }
      let seasonalCollectible: { item: Record<string, unknown>; claimed: boolean; alreadyClaimed?: boolean } | undefined;
      const collectibleRule = await client.query<{ item_id: string; reward_key: string; definition: Record<string, unknown>; final_task_id: string; gate_task_ids: string[] }>(
        'SELECT item_id,reward_key,definition,final_task_id,gate_task_ids FROM season_collectibles WHERE season_id=$1 AND owner_user_id=$2 FOR UPDATE', [row.id, ownerOf(req)]);
      const rule = collectibleRule.rows[0];
      if (rule && completed.campaign.seasonalCollectible?.id === rule.item_id && completed.campaign.seasonalCollectible.finalTaskId === rule.final_task_id) {
        const allGatesVerified = completed.campaign.stages.every(stage => (stage.gateTaskIds ?? []).length > 0 && (stage.gateTaskIds ?? []).every(id => completed.progress[id]?.status === 'completed' && completed.progress[id]?.verification === 'ai'));
        const finalProgress = completed.progress[rule.final_task_id];
        const finalEvidence = taskEvidence(completed, rule.final_task_id);
        const finalEvaluation = finalEvidence.length >= 20 &&
          await passedEvaluation(client, ownerOf(req), row.id, rule.final_task_id, evidenceHash(finalEvidence));
        if (allGatesVerified && finalProgress?.status === 'completed' && finalProgress.verification === 'ai' && finalEvaluation) {
          // Lock the account before checking the target-level claim so parallel seasons cannot both award the same design.
          await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [ownerOf(req)]);
          const existingClaim = await client.query('SELECT id FROM season_collectible_claims WHERE owner_user_id=$1 AND reward_key=$2', [ownerOf(req), rule.reward_key]);
          const claim = existingClaim.rowCount ? undefined : await client.query(`INSERT INTO season_collectible_claims(id,owner_user_id,season_id,reward_key,item_id,evidence_sha256,reward_version)
            VALUES($1,$2,$3,$4,$5,$6,1) ON CONFLICT(owner_user_id,reward_key) DO NOTHING RETURNING id`, [randomUUID(), ownerOf(req), row.id, rule.reward_key, rule.item_id, evidenceHash(finalEvidence)]);
          if (claim?.rowCount) {
            await client.query(`INSERT INTO inventory_items(user_id,item_id,definition,quantity) VALUES($1,$2,$3,1)
              ON CONFLICT(user_id,item_id) DO UPDATE SET quantity=inventory_items.quantity+1`, [ownerOf(req), rule.item_id, JSON.stringify(rule.definition)]);
            await client.query(`INSERT INTO inventory_acquisitions(id,user_id,item_id,quantity,source_type,source_id,season_id,task_id)
              VALUES($1,$2,$3,1,'season-exclusive',$4,$5,$6)`, [randomUUID(), ownerOf(req), rule.item_id, row.id, row.id, rule.final_task_id]);
            await client.query('UPDATE season_collectibles SET claimed_at=now(),evidence_sha256=$1 WHERE season_id=$2 AND owner_user_id=$3', [evidenceHash(finalEvidence), row.id, ownerOf(req)]);
            seasonalCollectible = { item: rule.definition, claimed: true };
          } else {
            seasonalCollectible = { item: rule.definition, claimed: false, alreadyClaimed: true };
          }
        }
      }
      const updated = await client.query<Row>(`UPDATE seasons SET state=$1,revision=revision+1,updated_at=now() WHERE id=$2 AND owner_user_id=$3 AND revision=$4
        RETURNING id,campaign_id,title,revision,state,created_at,updated_at`, [JSON.stringify(completed), row.id, ownerOf(req), row.revision]);
      if (!updated.rows[0]) { await client.query('ROLLBACK'); res.status(409).json({ error: 'REVISION_CONFLICT' }); return; }
      await client.query('COMMIT');
      res.json({ season: publicSeason(updated.rows[0]), alreadyCompleted: false, rewards: additions, ...(seasonalCollectible ? { seasonalCollectible } : {}) });
    } catch (error) { await client.query('ROLLBACK').catch(() => undefined); next(error); }
    finally { client.release(); }
  });

  app.get('/api/seasons/:id/reviews/receipts/:operationId', async (req, res, next) => {
    const { id, operationId } = req.params;
    const owner = ownerOf(req);
    if (!owner || !idPattern.test(id) || !idPattern.test(operationId)) {
      res.status(400).json({ error: 'INVALID_REQUEST' });
      return;
    }
    try {
      const result = await pool.query(
        `SELECT operation_id,task_id,review_number,accepted_revision,due_at,credited_coins
         FROM review_receipts WHERE user_id=$1 AND season_id=$2 AND operation_id=$3`, [owner, id, operationId]);
      const row = result.rows[0];
      if (!row) { res.status(404).json({ error: 'NOT_FOUND' }); return; }
      res.set('Cache-Control', 'no-store');
      res.json({ receipt: { operationId: row.operation_id, taskId: row.task_id, reviewNumber: row.review_number,
        acceptedRevision: row.accepted_revision, dueAt: row.due_at, creditedCoins: Number(row.credited_coins) } });
    } catch (error) { next(error); }
  });

  app.post('/api/seasons/:id/reviews/settle', async (req, res, next) => {
    const { taskId, rating, answer, hintUsed, revision, operationId, expectedDueAt, expectedHistoryCount } = req.body ?? {};
    const owner = ownerOf(req);
    const legacy = operationId === undefined && expectedDueAt === undefined && expectedHistoryCount === undefined;
    if (!owner || !idPattern.test(req.params.id) || typeof taskId !== 'string' || !Number.isInteger(rating) ||
        rating < 1 || rating > 4 || typeof answer !== 'string' || answer.trim().length < 8 || answer.length > 10000 ||
        typeof hintUsed !== 'boolean' || !Number.isInteger(revision) || revision < 1 ||
        (!legacy && (typeof operationId !== 'string' || !idPattern.test(operationId) ||
          typeof expectedDueAt !== 'string' || !Number.isFinite(Date.parse(expectedDueAt)) ||
          !Number.isSafeInteger(expectedHistoryCount) || expectedHistoryCount < 0))) {
      res.status(400).json({ error: 'INVALID_REVIEW' });
      return;
    }

    // Older clients retain revision-based concurrency. New clients can replay a lost response.
    const operation = operationId ?? randomUUID();
    const hash = createHash('sha256').update(JSON.stringify([
      req.params.id, taskId, rating, answer.trim(), hintUsed, expectedDueAt, expectedHistoryCount,
    ])).digest('hex');
    const client = await pool.connect();
    const reject = async (status: number, error: string, currentRevision?: number) => {
      await client.query('ROLLBACK');
      res.status(status).json({ error, revision: currentRevision });
    };
    try {
      await client.query('BEGIN');
      const found = await client.query<Row>(`SELECT id,campaign_id,title,revision,state,created_at,updated_at,lifecycle_status
        FROM seasons WHERE id=$1 AND owner_user_id=$2 FOR UPDATE`, [req.params.id, owner]);
      const row = found.rows[0];
      if (!row) return await reject(404, 'NOT_FOUND');
      const existing = await client.query<{ request_hash: string; credited_coins: string; reward_entry_id: string | null;
        accepted_revision: number; review_number: number; due_at: Date }>(
        `SELECT request_hash,credited_coins,reward_entry_id,accepted_revision,review_number,due_at
         FROM review_receipts WHERE user_id=$1 AND operation_id=$2`, [owner, operation]);
      const receipt = existing.rows[0];
      if (receipt) {
        if (receipt.request_hash !== hash) return await reject(409, 'OPERATION_MISMATCH');
        await client.query('COMMIT');
        const coins = Number(receipt.credited_coins);
        res.json({ season: publicSeason(row), operationId: operation, replayed: true,
          acceptedRevision: receipt.accepted_revision, reviewNumber: receipt.review_number, dueAt: receipt.due_at,
          reward: { xp: 0, coins, items: [], idempotencyKey: receipt.reward_entry_id ? `review-key-${receipt.reward_entry_id}` : undefined },
          effective: coins > 0 });
        return;
      }
      if (row.revision !== revision) return await reject(409, 'REVISION_CONFLICT', row.revision);
      if (row.lifecycle_status !== 'active') return await reject(409, row.lifecycle_status === 'paused' ? 'SEASON_PAUSED' : 'ARCHIVED_SEASON_READ_ONLY');
      if (!learningStateSchema.safeParse(row.state).success) return await reject(409, 'ARCHIVE_REPAIR_REQUIRED');
      const card = row.state.reviews.find(item => item.taskId === taskId);
      const now = new Date();
      if (!card || row.state.progress[taskId]?.status !== 'completed' || Date.parse(card.dueAt) > now.getTime())
        return await reject(409, 'REVIEW_NOT_DUE');
      if (!legacy && (card.dueAt !== expectedDueAt || card.history.length !== expectedHistoryCount))
        return await reject(409, 'REVIEW_CHANGED');

      const number = card.history.length + 1;
      const coins = reviewRewardCoins(rating, answer, hintUsed);
      const reward = { xp: 0, coins, items: [] };
      const state = rateReview(row.state, taskId, rating, now, { answer: answer.trim(), hintUsed });
      const rewardId = coins ? randomUUID() : null;
      const idempotencyKey = rewardId ? `review-key-${rewardId}` : undefined;
      if (rewardId && idempotencyKey) {
        // Keep the existing DB business key, but project schema-safe IDs into exports.
        const key = `review:${row.campaign_id}:${taskId}:${number}`;
        const inserted = await client.query(`INSERT INTO reward_ledger
          (id,user_id,season_id,task_id,kind,idempotency_key,reward,economy_version)
          VALUES($1,$2,$3,$4,'review',$5,$6,$7) ON CONFLICT(user_id,idempotency_key) DO NOTHING RETURNING id`,
          [rewardId, owner, row.id, taskId, key, JSON.stringify(reward), ECONOMY_VERSION]);
        if (!inserted.rowCount) return await reject(409, 'ARCHIVE_REPAIR_REQUIRED');
        state.rewardLedger = [...(state.rewardLedger ?? []), { id: `review-${rewardId}`,
          campaignId: row.campaign_id, taskId, at: now.toISOString(), reward, kind: 'review', idempotencyKey }];
        state.wallet = { currency: 'learning-coin', balance: state.rewardLedger.reduce((sum, entry) => sum + entry.reward.coins, 0) };
        const credited = await client.query(`INSERT INTO wallets(user_id,currency,balance) VALUES($1,'learning-coin',$2)
          ON CONFLICT(user_id,currency) DO UPDATE SET balance=wallets.balance+EXCLUDED.balance
          WHERE wallets.balance <= 9007199254740991-EXCLUDED.balance RETURNING balance`, [owner, coins]);
        if (!credited.rowCount) return await reject(409, 'WALLET_LIMIT');
      }
      if (!learningStateSchema.safeParse(state).success) return await reject(409, 'ARCHIVE_REPAIR_REQUIRED');
      const updated = await client.query<Row>(`UPDATE seasons SET state=$1,revision=revision+1,updated_at=now()
        WHERE id=$2 AND owner_user_id=$3 AND revision=$4 RETURNING id,campaign_id,title,revision,state,created_at,updated_at,lifecycle_status`,
        [JSON.stringify(state), row.id, owner, revision]);
      const saved = updated.rows[0];
      if (!saved) return await reject(409, 'REVISION_CONFLICT');
      const dueAt = state.reviews.find(item => item.taskId === taskId)!.dueAt;
      const written = await client.query(`INSERT INTO review_receipts
        (user_id,operation_id,season_id,task_id,review_number,request_hash,confirmed_at,due_at,credited_coins,reward_entry_id,accepted_revision)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING RETURNING operation_id`,
        [owner, operation, row.id, taskId, number, hash, now.toISOString(), dueAt, coins, rewardId, saved.revision]);
      if (!written.rowCount) return await reject(409, 'REVIEW_CHANGED');
      await client.query('COMMIT');
      res.json({ season: publicSeason(saved), operationId: operation, replayed: false, acceptedRevision: saved.revision,
        reviewNumber: number, dueAt, reward: { ...reward, idempotencyKey }, effective: coins > 0 });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      next(error);
    } finally { client.release(); }
  });
}

export async function persistEvaluation(pool: Pool, userId: string, seasonId: string, taskId: string, evidence: string, evaluation: Evaluation, expectedRevision?: number): Promise<number> {
  const verifiedEvaluation = newEvaluationSchema.parse(evaluation);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query<Row>('SELECT id,campaign_id,title,revision,state,created_at,updated_at,lifecycle_status FROM seasons WHERE id=$1 AND owner_user_id=$2 FOR UPDATE', [seasonId, userId]);
    const row = found.rows[0];
    if (!row) throw new Error('SEASON_NOT_FOUND');
    if (row.lifecycle_status !== 'active') throw new Error(row.lifecycle_status === 'paused' ? 'SEASON_PAUSED' : 'ARCHIVED_SEASON_READ_ONLY');
    const taskExists = row.state.campaign.stages.some(stage => stage.tasks.some(task => task.id === taskId));
    if (!taskExists || taskEvidence(row.state, taskId) !== evidence) throw new Error('EVIDENCE_STALE');
    const progress = row.state.progress[taskId];
    if (progress.status === 'completed' && progress.verification === 'ai') throw new Error('TASK_COMPLETED');
    if (expectedRevision !== undefined && expectedRevision !== row.revision) throw new Error('REVISION_CONFLICT');
    if (!learningStateSchema.safeParse(row.state).success) throw new Error('ARCHIVE_REPAIR_REQUIRED');
    const hash = evidenceHash(evidence);
    await client.query(`INSERT INTO task_evaluations (id,owner_user_id,season_id,task_id,evidence_sha256,evaluation)
      VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (owner_user_id,season_id,task_id,evidence_sha256)
      DO UPDATE SET evaluation=EXCLUDED.evaluation,created_at=now()`, [randomUUID(), userId, seasonId, taskId, hash, JSON.stringify(verifiedEvaluation)]);
    const state = structuredClone(row.state);
    const old = state.progress[taskId];
    state.progress[taskId] = { ...old, evaluation: verifiedEvaluation, evaluationSource: 'ai', evaluationEvidence: evidence };
    if (!learningStateSchema.safeParse(state).success) throw new Error('ARCHIVE_REPAIR_REQUIRED');
    const updated = await client.query('UPDATE seasons SET state=$1,revision=revision+1,updated_at=now() WHERE id=$2 AND owner_user_id=$3 AND revision=$4 RETURNING revision', [JSON.stringify(state), seasonId, userId, row.revision]);
    if (!updated.rows[0]) throw new Error('REVISION_CONFLICT');
    await client.query('COMMIT');
    return updated.rows[0].revision;
  } catch (error) { await client.query('ROLLBACK').catch(() => undefined); throw error; }
  finally { client.release(); }
}

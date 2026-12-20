import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { campaignSchema, taskSchema } from '../shared/schema';
import type { Campaign, GoalInput, Task } from '../shared/types';
import type { CurriculumOutline } from '../shared/curriculum';
import { BRANCH_CHAIN_COMPLETION_COINS, LEARNING_COIN_RATE_PER_MINUTE, MAIN_CHAIN_COMPLETION_COINS, STAGE_COMPLETION_COINS } from '../shared/economy';

// Normalize identifiers through the same graph traversal used to issue fresh IDs.
function remapCampaign(value: Campaign, newId: () => string, createdAt: string): Campaign {
  const campaignId = newId();
  const taskIds = new Map<string, string>();
  const objectiveIds = new Map<string, string>();
  for (const stage of value.stages) {
    for (const task of stage.tasks) {
      taskIds.set(task.id, newId());
      for (const objective of task.objectives) objectiveIds.set(objective.id, newId());
    }
  }
  return {
    ...value,
    id: campaignId,
    createdAt,
    source: 'deepseek',
    stages: value.stages.map((stage) => ({
      ...stage,
      id: newId(),
      mainlineTaskIds: stage.mainlineTaskIds?.map((id) => taskIds.get(id)!),
      gateTaskIds: stage.gateTaskIds?.map((id) => taskIds.get(id)!),
      chains: stage.chains?.map((chain) => ({ ...chain, taskIds: chain.taskIds.map((id) => taskIds.get(id)!) })),
      tasks: stage.tasks.map((task) => ({
        ...task,
        id: taskIds.get(task.id)!,
        prerequisites: task.prerequisites.map((id) => taskIds.get(id)!),
        unlockAfter: task.unlockAfter?.map((id) => taskIds.get(id)!),
        objectives: task.objectives.map((objective) => ({ ...objective, id: objectiveIds.get(objective.id)! })),
      })),
    })),
    nineGrid: value.nineGrid?.map((outcome) => ({ ...outcome, unlockTaskIds: outcome.unlockTaskIds.map((id) => taskIds.get(id)!) })),
    seasonalCollectible: value.seasonalCollectible ? { ...value.seasonalCollectible, finalTaskId: taskIds.get(value.seasonalCollectible.finalTaskId)! } : undefined,
  };
}

export function campaignWithFreshIds(value: Campaign): Campaign {
  return remapCampaign(value, randomUUID, new Date().toISOString());
}

function canonicalCampaign(value: Campaign) {
  let next = 0;
  return remapCampaign(value, () => String(++next), 'normalized');
}

export function validateCampaignGraph(campaign: Campaign): boolean {
  const tasks = campaign.stages.flatMap((stage) => stage.tasks);
  const byId = new Map(tasks.map((task) => [task.id, task]));
  if (byId.size !== tasks.length) return false;
  const chains = campaign.stages.flatMap((stage) => stage.chains ?? []);
  const grids = campaign.nineGrid ?? [];
  const ids = [campaign.id, ...campaign.stages.map((stage) => stage.id), ...chains.map((chain) => chain.id), ...grids.map((grid) => grid.id), ...tasks.flatMap((task) => [
    task.id,
    ...task.objectives.map((objective) => objective.id),
  ])];
  if (new Set(ids).size !== ids.length) return false;
  for (const task of tasks) {
    const dependencies = [...task.prerequisites, ...(task.unlockAfter ?? [])];
    if (new Set(dependencies).size !== dependencies.length) return false;
    if (dependencies.some((id) => !byId.has(id) || id === task.id)) return false;
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const hasCycle = (task: Task): boolean => {
    if (visiting.has(task.id)) return true;
    if (visited.has(task.id)) return false;
    visiting.add(task.id);
    for (const id of [...task.prerequisites, ...(task.unlockAfter ?? [])]) {
      const prerequisite = byId.get(id);
      if (!prerequisite || hasCycle(prerequisite)) return true;
    }
    visiting.delete(task.id);
    visited.add(task.id);
    return false;
  };
  if (!tasks.every((task) => !hasCycle(task))) return false;
  const chainIds = chains.map((chain) => chain.id);
  if (new Set(chainIds).size !== chainIds.length) return false;
  if (grids.length !== 9 || grids.some((grid) => !grid.unlockTaskIds.length || grid.unlockTaskIds.some((id) => !byId.has(id)))) return false;
  for (const stage of campaign.stages) {
    const stageTaskIds = new Set(stage.tasks.map((task) => task.id));
    const mainline = stage.mainlineTaskIds ?? stage.tasks.filter((task) => (task.track ?? 'main') === 'main').map((task) => task.id);
    if (!mainline.length || new Set(mainline).size !== mainline.length || mainline.some((id) => !stageTaskIds.has(id))) return false;
    const chains = stage.chains ?? [];
    if (!chains.some((chain) => chain.track === 'main' && chain.taskIds.length > 0) ||
      chains.some((chain) => chain.taskIds.some((id) => !stageTaskIds.has(id)) || new Set(chain.taskIds).size !== chain.taskIds.length)) return false;
    const gateIds = stage.gateTaskIds ?? mainline;
    if (gateIds.length === 0 || new Set(gateIds).size !== gateIds.length || gateIds.some((id) => !mainline.includes(id))) return false;
    if (stage.mainlineTaskIds && stage.mainlineTaskIds.some((id) => !chains.some((chain) => chain.track === 'main' && chain.taskIds.includes(id)))) return false;
    for (const task of stage.tasks) {
      if (task.chainId && !chains.some((chain) => chain.id === task.chainId && chain.taskIds.includes(task.id))) return false;
      if ((task.track ?? 'main') === 'branch' && mainline.includes(task.id)) return false;
      if (task.chainId && chains.find((chain) => chain.id === task.chainId)?.track !== (task.track ?? 'main')) return false;
      if (!task.chainId) return false;
    }
  }
  return true;
}

export function grantDeterministicRewards(campaign: Campaign): Campaign {
  const stages = campaign.stages.map((stage) => {
    const tasks = stage.tasks.map((task) => {
      const xp = Math.min(200, Math.max(10, Math.ceil(task.minutes / 5) * (task.kind === 'boss' ? 8 : task.kind === 'practice' ? 6 : 4)));
      const coins = Math.floor(task.minutes * LEARNING_COIN_RATE_PER_MINUTE);
      const isStageGate = (stage.gateTaskIds ?? []).includes(task.id);
      const items = task.kind === 'boss' && isStageGate ? [{ itemId: `${task.id}-field-notes`, name: '验证记录徽记', description: '完成综合任务后获得的原创学习收藏品。', rarity: 'rare' as const, icon: '✦', quantity: 1 }] : [];
      return { ...task, xp, reward: { xp, coins, items } };
    });
    const primaryMainChainId=stage.chains?.find(chain=>chain.track==='main')?.id;
    const chains = stage.chains?.map((chain) => ({
      ...chain,
      completionReward: { xp: Math.min(120, Math.floor(chain.taskIds.reduce((sum, id) => sum + (stage.tasks.find(task => task.id === id)?.minutes ?? 0), 0) * 0.4)), coins: chain.track === 'main' && chain.id === primaryMainChainId ? MAIN_CHAIN_COMPLETION_COINS : BRANCH_CHAIN_COMPLETION_COINS, items: [] },
    }));
    return { ...stage, tasks, chains, reward: { xp: 100, coins: STAGE_COMPLETION_COINS, items: [] } };
  });
  return { ...campaign, stages };
}

export function seasonRewardKey(input: GoalInput): string {
  return createHash('sha256').update(JSON.stringify({ goal: input.goal.trim(), sourceMaterial: input.sourceMaterial?.trim() ?? '', desiredArtifact: input.desiredArtifact?.trim() ?? input.ultimateReward.trim(), language: input.language ?? 'mixed', version: 1 })).digest('hex');
}

type CourseResult =
  | { ok: true; campaign: Campaign }
  | { ok: false; code: 'INCOMPLETE_GENERATION' | 'INVALID_GENERATED_STAGE' | 'INVALID_GENERATED_GRAPH'; fields?: string[] };

// Both the finalize route and durable checkpoints rebuild from the outline. The
// server supplies the task order, prerequisites, objectives, progression and rewards.
export function assembleCourse(input: GoalInput, outline: CurriculumOutline, stages: unknown): CourseResult {
  if (!Array.isArray(stages) || stages.length !== outline.stages.length || stages.some(stage => !stage || typeof stage !== 'object')) return { ok: false, code: 'INCOMPLETE_GENERATION' };
  const generatedStages: Campaign['stages'] = [];
  for (let stageIndex = 0; stageIndex < outline.stages.length; stageIndex++) {
    const plan = outline.stages[stageIndex];
    const supplied = stages[stageIndex] as { id?: unknown; tasks?: unknown };
    if (supplied.id !== plan.id || !Array.isArray(supplied.tasks)) return { ok: false, code: 'INVALID_GENERATED_STAGE' };
    const planned = [
      ...plan.mainline.map(task => ({ ...task, track: 'main' as const, chainId: `${plan.id}-main` })),
      ...plan.branches.flatMap(branch => branch.tasks.map(task => ({ ...task, track: 'branch' as const, chainId: branch.id }))),
    ];
    const suppliedTasks = new Map<string, unknown>();
    for (const value of supplied.tasks) {
      if (!value || typeof value !== 'object' || !('id' in value) || typeof value.id !== 'string' || suppliedTasks.has(value.id)) return { ok: false, code: 'INVALID_GENERATED_STAGE' };
      suppliedTasks.set(value.id, value);
    }
    if (suppliedTasks.size !== planned.length || planned.some(task => !suppliedTasks.has(task.id))) return { ok: false, code: 'INVALID_GENERATED_STAGE' };
    const tasks: Task[] = [];
    for (const taskPlan of planned) {
      const parsedTask = taskSchema.safeParse(suppliedTasks.get(taskPlan.id));
      if (!parsedTask.success) return { ok: false, code: 'INVALID_GENERATED_STAGE' };
      const detail = parsedTask.data;
      tasks.push({ ...detail, kind: detail.kind === 'boss' && taskPlan.id !== plan.gateTaskId ? 'practice' : detail.kind, id: taskPlan.id, title: taskPlan.title, minutes: taskPlan.minutes, xp: 0,
        track: taskPlan.track, chainId: taskPlan.chainId, prerequisites: taskPlan.prerequisites, unlockAfter: [],
        objectives: [{ id: `${taskPlan.id}-outcome`, text: detail.deliverable ?? detail.acceptance }] });
    }
    generatedStages.push({ id: plan.id, title: plan.title, description: plan.description, tasks,
      mainlineTaskIds: plan.mainline.map(task => task.id), gateTaskIds: [plan.gateTaskId],
      chains: [{ id: `${plan.id}-main`, title: `主线 · ${plan.title}`, track: 'main', taskIds: plan.mainline.map(task => task.id) },
        ...plan.branches.map(branch => ({ id: branch.id, title: branch.title, track: 'branch' as const, taskIds: branch.tasks.map(task => task.id) }))] });
  }
  const rewardKey = seasonRewardKey(input);
  const raw: Campaign = { id: 'curriculum-draft', title: outline.title, subtitle: outline.subtitle, goal: input.goal, level: input.level,
    days: input.days, dailyMinutes: input.dailyMinutes, ultimateReward: input.ultimateReward, desiredArtifact: input.desiredArtifact, language: input.language,
    prerequisites: outline.prerequisites, sourceMaterial: input.sourceMaterial, createdAt: new Date().toISOString(), source: 'deepseek', curriculumRulesVersion: 4,
    densityRationale: outline.densityRationale, stages: generatedStages,
    seasonalCollectible: {
      ...outline.seasonalCollectible,
      id: `season-red-${rewardKey.slice(0, 40)}`,
      rewardKey: rewardKey,
      finalTaskId: outline.stages.at(-1)!.gateTaskId,
      displayValue: 1_600_000,
    },
    nineGrid: outline.nineGrid.map(grid => ({ ...grid, unlockTaskIds: grid.taskIds })) };
  const validated = campaignSchema.safeParse(raw);
  if (!validated.success) return { ok: false, code: 'INVALID_GENERATED_STAGE', fields: validated.error.issues.map(issue => issue.path.join('.')) };
  if (!validateCampaignGraph(validated.data)) return { ok: false, code: 'INVALID_GENERATED_GRAPH' };
  const rewarded = campaignSchema.safeParse(grantDeterministicRewards(validated.data));
  if (!rewarded.success) return { ok: false, code: 'INVALID_GENERATED_STAGE' };
  return { ok: true, campaign: rewarded.data };
}

export function matchesCourse(expected: Campaign, actual: Campaign): boolean {
  if (actual.source !== expected.source || !validateCampaignGraph(actual)) return false;
  // A JSON round trip drops absent optional keys. JSONB object key order has no
  // meaning, but lesson, stage and prerequisite array order must be preserved.
  const project = (course: Campaign) => JSON.parse(JSON.stringify(canonicalCampaign(course)));
  return isDeepStrictEqual(project(expected), project(actual));
}

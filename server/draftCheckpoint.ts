import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { curriculumOutlineSchema, validateCurriculumOutline } from '../shared/curriculum';
import { goalInputSchema, taskSchema } from '../shared/schema';
import type { Campaign, Task } from '../shared/types';
import { assembleCourse, matchesCourse } from './campaignBuilder';

const batchSchema = z.object({
  stageId: z.string(), chainId: z.string(), batchKey: z.string(),
  tasks: z.array(taskSchema).min(1).max(5),
}).strict();

type Checkpoint = {
  input: unknown;
  outline: unknown;
  batches: Record<string, unknown>;
  finalCampaign?: Campaign;
};

// Older clients can save a finished course directly. Once there is an outline,
// every saved chunk and the preview must belong to this exact plan.
export function checkpointError({ input, outline, batches, finalCampaign }: Checkpoint) {
  if (outline == null) return Object.keys(batches).length ? 'INVALID_DRAFT_BATCH' : null;
  const goal = goalInputSchema.safeParse(input);
  const parsed = curriculumOutlineSchema.safeParse(outline);
  if (!goal.success || !parsed.success || !validateCurriculumOutline(parsed.data, goal.data)) return 'INVALID_DRAFT_OUTLINE';

  const lessons = new Map<string, Task>();
  for (const [key, value] of Object.entries(batches)) {
    const checked = batchSchema.safeParse(value);
    if (!checked.success) return 'INVALID_DRAFT_BATCH';
    const { stageId, chainId, batchKey, tasks } = checked.data;
    if (key !== `${stageId}/${chainId}/${batchKey}`) return 'INVALID_DRAFT_BATCH';
    const stage = parsed.data.stages.find(item => item.id === stageId);
    if (!stage) return 'INVALID_DRAFT_BATCH';
    const main = chainId === `${stage.id}-main`;
    const plan = main ? stage.mainline : stage.branches.find(branch => branch.id === chainId)?.tasks;
    if (!plan) return 'INVALID_DRAFT_BATCH';
    const offset = plan.findIndex(node => node.id === tasks[0].id);
    if (offset < 0 || offset % 5 !== 0) return 'INVALID_DRAFT_BATCH';
    const chunk = plan.slice(offset, offset + 5);
    if (chunk.length !== tasks.length || batchKey !== `${offset}-${chunk.map(node => node.id).join('_')}`) return 'INVALID_DRAFT_BATCH';
    for (const [i, task] of tasks.entries()) {
      const node = chunk[i];
      if (lessons.has(task.id) || task.id !== node.id || task.title !== node.title || task.minutes !== node.minutes ||
          task.chainId !== chainId || task.track !== (main ? 'main' : 'branch') ||
          !isDeepStrictEqual(task.prerequisites, node.prerequisites) || task.unlockAfter?.length ||
          task.objectives.length !== 1 || task.objectives[0].id !== `${node.id}-outcome` ||
          task.objectives[0].text !== (task.deliverable ?? task.acceptance)) return 'INVALID_DRAFT_BATCH';
      lessons.set(task.id, task);
    }
  }
  if (!finalCampaign) return null;
  const stages = parsed.data.stages.map(stage => ({
    id: stage.id,
    tasks: [...stage.mainline, ...stage.branches.flatMap(branch => branch.tasks)].map(node => lessons.get(node.id)),
  }));
  const result = assembleCourse(goal.data, parsed.data, stages);
  if (!result.ok || !matchesCourse(result.campaign, finalCampaign)) return 'INVALID_FINAL_CAMPAIGN';
  return null;
}

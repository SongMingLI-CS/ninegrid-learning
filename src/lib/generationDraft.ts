import type { Campaign, GoalInput } from '../../shared/types';
import type { CurriculumOutline } from '../../shared/curriculum';
import { campaignSchema, goalInputSchema } from '../../shared/schema';

export type GenerationDraft = { id?: string; revision?: number; status?: string; finalCampaign?: Campaign; input: GoalInput; outline?: CurriculumOutline; stages: Record<string, Record<string, Campaign['stages'][number]['tasks']>> };
export type SavedGenerationDraft = { id: string; input: GoalInput; rulesVersion: number; outline?: CurriculumOutline; batches: Record<string, { stageId: string; chainId: string; batchKey: string; tasks: Campaign['stages'][number]['tasks'] }>; status: string; progress?: { completedTasks?: number; totalTasks?: number; stageTitle?: string; chainTitle?: string }; failure?: { code?: string; message?: string }; finalCampaign?: Campaign; revision: number };

export function sameGenerationInput(a: GoalInput, b: GoalInput) {
  return a.goal === b.goal && a.level === b.level && a.days === b.days && a.dailyMinutes === b.dailyMinutes
    && a.ultimateReward === b.ultimateReward && a.desiredArtifact === b.desiredArtifact
    && a.language === b.language && a.sourceMaterial === b.sourceMaterial;
}

export function restoreGenerationDraft(saved: SavedGenerationDraft): GenerationDraft {
  const stages: GenerationDraft['stages'] = Object.create(null);
  for (const batch of Object.values(saved.batches ?? {})) {
    if (!Array.isArray(batch.tasks)) continue;
    stages[batch.stageId] ??= Object.create(null);
    const existing = stages[batch.stageId][batch.chainId] ?? [];
    const byId = new Map([...existing, ...batch.tasks].map(task => [task.id, task]));
    stages[batch.stageId][batch.chainId] = [...byId.values()];
  }
  return { id: saved.id, revision: saved.revision, status: saved.status, input: saved.input, outline: saved.outline as CurriculumOutline | undefined, stages, finalCampaign: saved.finalCampaign };
}

// The editor shows defaults for fields which may be absent in saved inputs.
// Sending those defaults back would change the identity of an untouched draft.
export function generationInput(form: GoalInput, original?: GoalInput): GoalInput {
  if (original && form.goal === original.goal && form.level === original.level &&
      form.days === original.days && form.dailyMinutes === original.dailyMinutes &&
      form.ultimateReward === (original.desiredArtifact ?? original.ultimateReward) &&
      form.language === (original.language ?? 'mixed') &&
      (form.sourceMaterial ?? '') === (original.sourceMaterial ?? '')) return original;
  return form;
}

function validSavedDraft(value: unknown): value is SavedGenerationDraft {
  const item = value as SavedGenerationDraft | null;
  return !!item && typeof item.id === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(item.id)
    && item.rulesVersion === 4 && Number.isSafeInteger(item.revision) && item.revision >= 1
    && (item.progress?.completedTasks === undefined || (Number.isSafeInteger(item.progress.completedTasks) && item.progress.completedTasks >= 0))
    && goalInputSchema.safeParse(item.input).success && !!item.batches && typeof item.batches === 'object'
    && !Array.isArray(item.batches) && Object.values(item.batches).every(batch =>
      batch && typeof batch.stageId === 'string' && typeof batch.chainId === 'string' && Array.isArray(batch.tasks)
      && batch.tasks.every(task => task && typeof task.id === 'string'))
    && ['pending','partial','generating','failed','cancelled','awaiting-confirmation'].includes(item.status)
    && (item.status === 'awaiting-confirmation' ? campaignSchema.safeParse(item.finalCampaign).success : !item.finalCampaign);
}

export function draftList(value: unknown): SavedGenerationDraft[] {
  if (!Array.isArray(value)) throw new Error('未收到有效的草稿列表。');
  const items = value.filter(item => item?.status !== 'activated');
  if (!items.every(validSavedDraft) || new Set(items.map(item => item.id)).size !== items.length)
    throw new Error('服务器草稿格式异常，请重新核对。');
  return items;
}

export function matchingDraft(value: unknown, input: GoalInput, id?: string, minRevision = 1): SavedGenerationDraft {
  if (!validSavedDraft(value) || (id && value.id !== id) || value.revision < minRevision ||
      !sameGenerationInput(value.input, input)) throw new Error('返回的草稿与请求不一致，请重新读取。');
  return value;
}

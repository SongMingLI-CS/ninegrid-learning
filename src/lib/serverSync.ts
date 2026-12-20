import { reviewRewardCoins } from '../../shared/economy';
import type { LearningState, ReviewCard } from '../../shared/types';

// Empty is meaningful only when the server actually returned an empty list.
// Do not let a partial or unrecognised response trigger automatic creation.
export function validSeasonList(value: unknown): boolean {
  if (typeof value !== 'object' || !value) return false;
  const list = value as { seasons?: unknown; currentSeasonId?: unknown; selectionRevision?: number };
  if (!Array.isArray(list.seasons) || !Number.isSafeInteger(list.selectionRevision) || list.selectionRevision! < 0) return false;
  const ids = new Set<string>();
  for (const season of list.seasons) {
    if (!season || typeof season.id !== 'string' || !season.id || ids.has(season.id) ||
        !Number.isSafeInteger(season.revision) || season.revision < 1 ||
        !Array.isArray(season.state?.campaign?.stages) || !season.state.campaign.stages.length ||
        !season.state.progress || !Array.isArray(season.state.reviews) ||
        !['active', 'paused', 'archived'].includes(season.lifecycleStatus)) return false;
    ids.add(season.id);
  }
  return list.currentSeasonId === null || (typeof list.currentSeasonId === 'string' && ids.has(list.currentSeasonId));
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
function changedMap<T>(server: Record<string, T> = {}, submitted: Record<string, T> = {}, draft: Record<string, T> = {}): Record<string, T> {
  const merged = { ...server };
  for (const key of new Set([...Object.keys(submitted), ...Object.keys(draft)])) if (!same(submitted[key], draft[key])) {
    if (Object.hasOwn(draft, key)) merged[key] = draft[key]; else delete merged[key];
  }
  return merged;
}

// Reconcile a command response with edits made while the command was in flight.
// Server progress/verification/rewards remain authoritative; drafts remain recoverable.
export function reconcileServerState(server: LearningState, submitted: LearningState, draft: LearningState): LearningState {
  if (server.campaign.id !== draft.campaign.id) return draft;
  const result: LearningState = { ...server, notes: changedMap(server.notes, submitted.notes, draft.notes), content: changedMap(server.content, submitted.content, draft.content), contentHistory: changedMap(server.contentHistory, submitted.contentHistory, draft.contentHistory), attempts: changedMap(server.attempts, submitted.attempts, draft.attempts), schedules: changedMap(server.schedules, submitted.schedules, draft.schedules), dailyAdjustments: changedMap(server.dailyAdjustments, submitted.dailyAdjustments, draft.dailyAdjustments), lastTaskId: draft.lastTaskId, progress: { ...server.progress } };
  for (const [id, current] of Object.entries(draft.progress)) {
    const sent = submitted.progress[id]; const saved = server.progress[id]; if (!sent || !saved) continue;
    const answerChanged = current.evidence !== sent.evidence;
    const supplementChanged = (current.supplementalEvidence ?? '') !== (sent.supplementalEvidence ?? '');
    const objectivesChanged = !same(current.completedObjectives, sent.completedObjectives);
    if (!answerChanged && !supplementChanged && !objectivesChanged) continue;
    if (saved.status === 'completed' && saved.verification === 'ai') {
      result.notes[`pending-evidence-${id}`] = `核验/结算期间编辑的未发送草稿：\n${current.evidence}\n${current.supplementalEvidence ?? ''}`;
      continue;
    }
    const next = { ...saved };
    if (saved.status === 'completed') {
      next.supplementalEvidence = [current.supplementalEvidence, answerChanged ? `结算期间的追加草稿：\n${current.evidence}` : ''].filter(Boolean).join('\n\n');
    } else {
      next.evidence = current.evidence; next.completedObjectives = current.completedObjectives; next.supplementalEvidence = current.supplementalEvidence;
      next.selfChecked = answerChanged ? false : current.selfChecked;
    }
    delete next.evaluation; delete next.evaluationSource; delete next.evaluationEvidence;
    result.progress[id] = next;
  }
  return result;
}

export interface PendingServerDraft { userId: string; seasonId: string; revision: number; state: LearningState; updatedAt: string }
const draftKey = (userId: string, seasonId: string) => `ninegrid.pending.${userId}.${seasonId}`;
export type ServerSeason = {
  id: string;
  revision: number;
  state: LearningState;
  lifecycleStatus?: 'active' | 'paused' | 'archived';
};

function validateDraftIdentity(draft: PendingServerDraft, userId: string, seasonId: string): void {
  if (draft?.userId !== userId || draft.seasonId !== seasonId ||
      !Number.isSafeInteger(draft.revision) || draft.revision < 1 ||
      typeof draft.state?.campaign?.id !== 'string' || !draft.state.campaign.id ||
      !draft.state.progress || !draft.state.notes || !Array.isArray(draft.state.reviews)) {
    throw new Error('本机草稿与当前账号或赛季不匹配，已保留原记录。');
  }
}

// JSONB may reorder object keys. The order of answers in arrays still matters.
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) &&
    sameJson((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}

export function resolveSeasonDraft(userId: string, season: ServerSeason, pending: PendingServerDraft | null,
  restore: (raw: string) => LearningState): { state: LearningState; status: 'saved' | 'saving' | 'conflict'; matched: boolean } {
  if (!pending || season.lifecycleStatus === 'paused' || season.lifecycleStatus === 'archived')
    return { state: season.state, status: 'saved', matched: false };
  validateDraftIdentity(pending, userId, season.id);
  const state = restore(JSON.stringify(pending.state));
  if (state.campaign.id !== season.state.campaign.id) throw new Error('本机草稿的课程与赛季不一致。');
  if (sameJson(pending.state, season.state) || sameJson(state, season.state))
    return { state: season.state, status: 'saved', matched: true };
  return { state, status: pending.revision === season.revision ? 'saving' : 'conflict', matched: false };
}

export function savePendingDraft(draft: PendingServerDraft): void {
  validateDraftIdentity(draft, draft.userId, draft.seasonId);
  const previous = readPendingDraft(draft.userId, draft.seasonId);
  if (previous && (previous.state.campaign.id !== draft.state.campaign.id || previous.revision > draft.revision))
    throw new Error('本机有其他课程或更新的草稿，未覆盖。');
  localStorage.setItem(draftKey(draft.userId, draft.seasonId), JSON.stringify(draft));
}

export function readPendingDraft(userId: string, seasonId: string): PendingServerDraft | null {
  const raw = localStorage.getItem(draftKey(userId, seasonId));
  if (raw === null) return null;
  const parsed = JSON.parse(raw) as PendingServerDraft;
  validateDraftIdentity(parsed, userId, seasonId);
  return parsed;
}

export function clearPendingDraft(userId: string, seasonId: string, submitted: LearningState): void {
  const pending = readPendingDraft(userId, seasonId);
  if (pending && same(pending.state, submitted)) localStorage.removeItem(draftKey(userId, seasonId));
}

export function discardPendingDraft(userId: string, seasonId: string, observed: PendingServerDraft | null): void {
  if (!same(readPendingDraft(userId, seasonId), observed)) throw new Error('本机草稿已更新，请重新核对。');
  if (observed) localStorage.removeItem(draftKey(userId, seasonId));
}

export interface PendingReview {
  userId: string;
  seasonId: string;
  operationId: string;
  intent: {
    taskId: string;
    rating: number;
    answer: string;
    hintUsed: boolean;
    expectedDueAt: string;
    expectedHistoryCount: number;
  };
}
type ReviewReceipt = {
  operationId: string; taskId: string; reviewNumber: number; acceptedRevision: number;
  dueAt: string; creditedCoins: number;
};

export function matchesReviewReceipt(pending: PendingReview, value: unknown, cards: ReviewCard[], revision: number): boolean {
  if (!value || typeof value !== 'object' || !Array.isArray(cards) || !Number.isSafeInteger(revision)) return false;
  const receipt = value as ReviewReceipt;
  const { intent } = pending;
  const card = cards.find(item => item?.taskId === intent.taskId);
  const entry = card?.history?.[intent.expectedHistoryCount];
  return receipt.operationId === pending.operationId && receipt.taskId === intent.taskId &&
    receipt.reviewNumber === intent.expectedHistoryCount + 1 &&
    Number.isSafeInteger(receipt.acceptedRevision) && receipt.acceptedRevision >= 2 && receipt.acceptedRevision <= revision &&
    receipt.creditedCoins === reviewRewardCoins(intent.rating, intent.answer, intent.hintUsed) &&
    typeof receipt.dueAt === 'string' && Number.isFinite(Date.parse(receipt.dueAt)) &&
    !!card && !!entry && entry.answer === intent.answer && entry.rating === intent.rating && entry.hintUsed === intent.hintUsed &&
    (card.history.length > receipt.reviewNumber || card.dueAt === receipt.dueAt);
}

const reviewKey = (userId: string, seasonId: string) => `ninegrid.review.pending.${userId}.${seasonId}`;
const operationPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function readPendingReview(userId: string, seasonId: string): PendingReview | null {
  const raw = localStorage.getItem(reviewKey(userId, seasonId));
  if (raw === null) return null;
  const record = JSON.parse(raw) as PendingReview;
  const intent = record?.intent;
  if (record?.userId !== userId || record?.seasonId !== seasonId || typeof record.operationId !== 'string' ||
      !operationPattern.test(record.operationId) || typeof intent?.taskId !== 'string' || !intent.taskId ||
      !Number.isInteger(intent.rating) || intent.rating < 1 || intent.rating > 4 || typeof intent.hintUsed !== 'boolean' ||
      typeof intent.answer !== 'string' || intent.answer.trim().length < 8 || intent.answer.length > 10000 ||
      typeof intent.expectedDueAt !== 'string' || !Number.isFinite(Date.parse(intent.expectedDueAt)) ||
      !Number.isSafeInteger(intent.expectedHistoryCount) || intent.expectedHistoryCount < 0) {
    throw new Error('本机待确认的复习记录格式异常，已保留原记录。');
  }
  return record;
}

export function savePendingReview(record: PendingReview): void {
  const existing = readPendingReview(record.userId, record.seasonId);
  if (existing && !same(existing, record)) throw new Error('本赛季还有待确认的复习，请先核对原回答。');
  localStorage.setItem(reviewKey(record.userId, record.seasonId), JSON.stringify(record));
}

export function clearPendingReview(userId: string, seasonId: string, operationId: string): void {
  if (readPendingReview(userId, seasonId)?.operationId === operationId)
    localStorage.removeItem(reviewKey(userId, seasonId));
}

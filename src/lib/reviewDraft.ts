// Unsaved text belongs to one browsing session. It is never an instruction to
// submit, a replacement for a pending server operation, or a source of rewards.
export interface ReviewScope {
  userId: string | null;
  seasonId: string | null;
  campaignId: string;
}

export interface ReviewDraft extends ReviewScope {
  taskId: string;
  dueAt: string;
  historyCount: number;
  answer: string;
  revealed: boolean;
  hintUsed: boolean;
  rating: number;
}

function key(scope: ReviewScope): string {
  const { userId, seasonId, campaignId } = scope;
  if (!campaignId || !((userId === null && seasonId === null) || (userId && seasonId))) {
    throw new Error('复习草稿归属不完整。');
  }
  return 'ninegrid.review.draft.v1.' + JSON.stringify([userId, seasonId, campaignId]);
}

function validate(scope: ReviewScope, draft: ReviewDraft): void {
  if (!draft || draft.userId !== scope.userId || draft.seasonId !== scope.seasonId ||
      draft.campaignId !== scope.campaignId || typeof draft.taskId !== 'string' || !draft.taskId ||
      typeof draft.dueAt !== 'string' || !Number.isFinite(Date.parse(draft.dueAt)) ||
      !Number.isSafeInteger(draft.historyCount) || draft.historyCount < 0 ||
      typeof draft.answer !== 'string' || !draft.answer.length || draft.answer.length > 10000 ||
      !Number.isInteger(draft.rating) || draft.rating < 1 || draft.rating > 4 ||
      typeof draft.revealed !== 'boolean' || typeof draft.hintUsed !== 'boolean' ||
      (draft.hintUsed && !draft.revealed) || (draft.revealed && draft.answer.trim().length < 8)) {
    throw new Error('复习草稿无法核对，已保留原记录。');
  }
}

export function readReviewDraft(scope: ReviewScope): ReviewDraft | null {
  const raw = sessionStorage.getItem(key(scope));
  if (raw === null) return null;
  const draft: ReviewDraft = JSON.parse(raw);
  validate(scope, draft);
  return draft;
}

export function replaceReviewDraft(scope: ReviewScope, observed: ReviewDraft | null, draft: ReviewDraft | null): void {
  const current = readReviewDraft(scope);
  if (JSON.stringify(current) !== JSON.stringify(observed)) throw new Error('复习草稿已更改，请重新打开核对。');
  if (draft) {
    validate(scope, draft);
    sessionStorage.setItem(key(scope), JSON.stringify(draft));
  } else if (current) sessionStorage.removeItem(key(scope));
}

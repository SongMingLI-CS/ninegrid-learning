// The tab keeps unsent text only. Server history always decides which run can
// be edited and which exact evidence can be retried.
type RunIdentity = { id: string; season_id: string; task_id: string; tier: string };
const prefix = 'ninegrid.challenge.draft.v1.';

function accountPrefix(userId: string) {
  if (!userId) throw new Error('缺少挑战账号');
  return prefix + JSON.stringify(userId) + '.';
}

function key(userId: string, run: RunIdentity) {
  const scope = [run.id, run.season_id, run.task_id, run.tier];
  if (scope.some(value => typeof value !== 'string' || !value)) throw new Error('挑战记录不完整');
  return accountPrefix(userId) + JSON.stringify(scope);
}

export function readChallengeDraft(userId: string, run: RunIdentity): string {
  const identity = key(userId, run);
  const raw = sessionStorage.getItem(identity);
  if (raw === null) return '';
  const value = JSON.parse(raw);
  if (value?.identity !== identity || typeof value.answer !== 'string' ||
      !value.answer.length || value.answer.length > 20000) throw new Error('无法核对本局草稿');
  return value.answer;
}

export function saveChallengeDraft(userId: string, run: RunIdentity, answer: string) {
  const identity = key(userId, run);
  if (!answer) { sessionStorage.removeItem(identity); return; }
  if (answer.length > 20000) throw new Error('答案过长');
  // Refuse to silently replace a malformed or foreign record.
  readChallengeDraft(userId, run);
  sessionStorage.setItem(identity, JSON.stringify({ identity, answer }));
}

export function clearChallengeDrafts(userId: string) {
  try {
    const owner = accountPrefix(userId);
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const entry = sessionStorage.key(i);
      if (entry?.startsWith(owner)) sessionStorage.removeItem(entry);
    }
    return true;
  } catch { return false; }
}

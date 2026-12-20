import { afterEach, describe, expect, it, vi } from 'vitest';
import { readReviewDraft, replaceReviewDraft, type ReviewDraft } from '../src/lib/reviewDraft';
import { resolveSeasonDraft, savePendingDraft, readPendingDraft, discardPendingDraft, matchesReviewReceipt, validSeasonList, reconcileServerState, clearPendingReview, readPendingReview, savePendingReview } from '../src/lib/serverSync';
import { NUMPY_DEMO_CAMPAIGN } from '../src/lib/numpyDemo';
import { createProgressForCampaign, completeTask, markSelfChecked, setEvidence } from '../src/lib/engine';
import type { LearningState } from '../shared/types';
describe('server response and in-flight drafts', () => {
  it('preserves new answers and notes while applying authoritative completion metadata and rewards', () => {
    let sent: LearningState = { version: 2, campaign: NUMPY_DEMO_CAMPAIGN, progress: createProgressForCampaign(NUMPY_DEMO_CAMPAIGN), notes: {}, reviews: [] };
    const ids = Object.keys(sent.progress); sent = markSelfChecked(setEvidence(sent, ids[0], 'Original independent code, result and a detailed explanation.'), ids[0]);
    const server = completeTask(sent, ids[0], 'self'); const draft = structuredClone(sent);
    draft.progress[ids[0]].evidence = 'A later answer typed while the settlement request was pending.';
    draft.progress[ids[1]].evidence = 'A new answer on another task.'; draft.notes[ids[1]] = 'New note.';
    const merged = reconcileServerState(server, sent, draft);
    expect(merged.progress[ids[0]].evidence).toBe(sent.progress[ids[0]].evidence);
    expect(merged.progress[ids[0]].supplementalEvidence).toContain(draft.progress[ids[0]].evidence);
    expect(merged.progress[ids[0]].completedAt).toBe(server.progress[ids[0]].completedAt);
    expect(merged.progress[ids[1]].evidence).toBe(draft.progress[ids[1]].evidence);
    expect(merged.notes[ids[1]]).toBe('New note.'); expect(merged.rewardLedger).toEqual(server.rewardLedger);
  });
});

describe('session review drafts', () => {
  afterEach(() => vi.unstubAllGlobals());
  const scope = { userId: 'u1', seasonId: 's1', campaignId: 'campaign' };
  const draft: ReviewDraft = { ...scope, taskId: 'first', dueAt: '2020-01-01T00:00:00.000Z',
    historyCount: 0, answer: '  一行尚未提交的回答  ', rating: 2, hintUsed: true, revealed: true };
  function storage() {
    const items = new Map<string, string>();
    vi.stubGlobal('sessionStorage', { getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => items.set(key, value), removeItem: (key: string) => items.delete(key) });
    return items;
  }

  it('restores only the same owner, season and course and preserves spaces and the reveal state', () => {
    const items = storage();
    replaceReviewDraft(scope, null, draft);
    expect(readReviewDraft(scope)).toEqual(draft);
    expect(() => readReviewDraft({ ...scope, userId: null })).toThrow();
    for (const other of [{ userId: 'u2' }, { seasonId: 's2' }, { campaignId: 'other' }]) {
      expect(readReviewDraft({ ...scope, ...other })).toBeNull();
    }
    const guest = { userId: null, seasonId: null, campaignId: 'campaign' };
    replaceReviewDraft(guest, null, { ...draft, ...guest, answer: 'guest', revealed: false, hintUsed: false });
    expect(readReviewDraft(guest)?.answer).toBe('guest');
    expect(items.size).toBe(2);
    replaceReviewDraft(scope, draft, null);
    expect(readReviewDraft(scope)).toBeNull();
    expect(items.size).toBe(1);
  });

  it('leaves a damaged or foreign record intact and refuses stale cleanup', () => {
    const items = storage();
    replaceReviewDraft(scope, null, draft);
    const observed = readReviewDraft(scope);
    const later = { ...draft, answer: 'later answer still valid' };
    replaceReviewDraft(scope, observed, later);
    expect(() => replaceReviewDraft(scope, observed, null)).toThrow();
    expect(readReviewDraft(scope)).toEqual(later);
    const key = [...items.keys()][0];
    for (const raw of ['{', JSON.stringify({ ...draft, userId: 'another' }),
      JSON.stringify({ ...draft, rating: 7 }), JSON.stringify({ ...draft, answer: 'x'.repeat(10001) }),
      JSON.stringify({ ...draft, dueAt: 'invalid' }), JSON.stringify({ ...draft, historyCount: -1 })]) {
      items.set(key, raw);
      expect(() => readReviewDraft(scope)).toThrow();
      expect(() => replaceReviewDraft(scope, null, later)).toThrow();
      expect(items.get(key)).toBe(raw);
    }
  });

  it('refuses out of scope writes and does not require a committed operation id', () => {
    const items = storage();
    expect(() => replaceReviewDraft(scope, null, { ...draft, seasonId: 'other' })).toThrow();
    expect(() => replaceReviewDraft(scope, null, { ...draft, revealed: false })).toThrow();
    expect(items.size).toBe(0);
    replaceReviewDraft(scope, null, { ...draft, answer: '半', revealed: false, hintUsed: false });
    expect(readReviewDraft(scope)?.answer).toBe('半');
    expect([...items.values()][0]).not.toContain('operationId');
  });
});

describe('review recovery', () => {
  afterEach(() => vi.unstubAllGlobals());
  const intent = { taskId: 'first', answer: 'A synthetic response', rating: 3, hintUsed: false,
    expectedDueAt: '2020-01-01T00:00:00.000Z', expectedHistoryCount: 0 };
  const pending = { userId: 'u1', seasonId: 's1', operationId: 'cae4445c-a5c5-473a-b61a-09e6514e20ae', intent };

  it('requires the accepted revision, next due time and corresponding immutable answer before clearing a receipt', () => {
    const receipt = { operationId: pending.operationId, taskId: intent.taskId, reviewNumber: 1,
      dueAt: '2020-01-02T00:00:00.000Z', acceptedRevision: 3, creditedCoins: 0 };
    const entry = { answer: intent.answer, hintUsed: false, rating: intent.rating, at: intent.expectedDueAt };
    const card = { taskId: intent.taskId, history: [entry], dueAt: receipt.dueAt, ease: 2.5, repetitions: 1, interval: 1 };
    expect(matchesReviewReceipt(pending, receipt, [card], 3)).toBe(true);
    for (const change of [{ operationId: 'other' }, { taskId: 'other' }, { reviewNumber: 0 }, { dueAt: 'invalid' },
      { dueAt: intent.expectedDueAt }, { acceptedRevision: 0 }, { acceptedRevision: 4 }, { creditedCoins: -1 }]) {
      expect(matchesReviewReceipt(pending, { ...receipt, ...change }, [card], 3)).toBe(false);
    }
    expect(matchesReviewReceipt(pending, receipt, [{ ...card, history: [{ ...entry, answer: 'Another answer' }] }], 3)).toBe(false);
    const newer = { ...card, history: [entry, { ...entry, answer: 'A later answer' }], dueAt: '2020-01-08T00:00:00.000Z' };
    expect(matchesReviewReceipt(pending, receipt, [newer], 5)).toBe(true);
  });

  it('accepts only a receipt whose credit matches the frozen review, including a zero-reward round', () => {
    const dueAt = '2020-01-02T00:00:00.000Z';
    const receipt = { operationId: pending.operationId, taskId: intent.taskId, reviewNumber: 1, dueAt, acceptedRevision: 2 };
    for (const [rating, length, hintUsed, expected] of [
      [3, 30, false, 60_000], [4, 30, false, 60_000], [2, 30, false, 0], [3, 29, false, 0], [4, 30, true, 0],
    ] as const) {
      const answer = '答'.repeat(length);
      const record = { ...pending, intent: { ...intent, rating, answer, hintUsed } };
      const card = { taskId: intent.taskId, dueAt, ease: 2.5, repetitions: 1, interval: 1,
        history: [{ answer, hintUsed, rating, at: intent.expectedDueAt }] };
      const matches = (creditedCoins: number) => matchesReviewReceipt(record, { ...receipt, creditedCoins }, [card], 2);
      expect(matches(expected)).toBe(true);
      expect(matches(expected === 0 ? 60_000 : 0)).toBe(false);
      expect(matches(1)).toBe(false);
    }
  });

  it('does not auto-create a season on a malformed list or inconsistent selection', () => {
    const list = { seasons: [], currentSeasonId: null, selectionRevision: 0 };
    expect(validSeasonList(list)).toBe(true);
    expect(validSeasonList({})).toBe(false);
    expect(validSeasonList({ ...list, currentSeasonId: 'wrong' })).toBe(false);
    expect(validSeasonList({ ...list, seasons: [{ id: 'wrong', revision: 1 }] })).toBe(false);
    expect(validSeasonList({ ...list, selectionRevision: -1 })).toBe(false);
  });

  it('keeps one immutable intent per owner and season and ignores late receipts', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (s: string) => store.get(s) ?? null,
      setItem: (s: string, v: string) => store.set(s, v), removeItem: (s: string) => store.delete(s) });
    savePendingReview(pending);
    expect(readPendingReview('u1', 's1')).toEqual(pending);
    expect(readPendingReview('u2', 's1')).toBeNull();
    expect(readPendingReview('u1', 's2')).toBeNull();
    expect(() => savePendingReview({ ...pending, intent: { ...intent, rating: 2 } })).toThrow();
    expect(() => savePendingReview({ ...pending, operationId: crypto.randomUUID() })).toThrow();
    clearPendingReview('u1', 's1', crypto.randomUUID());
    expect(readPendingReview('u1', 's1')).toEqual(pending);
    clearPendingReview('u1', 's1', pending.operationId);
    expect(store.size).toBe(0);
  });

  it('preserves malformed local records and blocks overwrites', () => {
    const setItem = vi.fn();
    vi.stubGlobal('localStorage', { getItem: () => JSON.stringify({ ...pending, intent: { ...intent, rating: 9 } }), setItem });
    expect(() => readPendingReview('u1', 's1')).toThrow();
    expect(() => savePendingReview(pending)).toThrow();
    expect(setItem).not.toHaveBeenCalled();
  });
});

describe('season draft recovery', () => {
  afterEach(() => vi.unstubAllGlobals());
  const state: LearningState = { version: 2, campaign: NUMPY_DEMO_CAMPAIGN,
    progress: createProgressForCampaign(NUMPY_DEMO_CAMPAIGN), notes: {}, reviews: [] };
  const local = { ...state, notes: { first: 'a pending explanation' } };
  const draft = { userId: 'owner', seasonId: 's', revision: 1, state: local, updatedAt: '2025-01-01T12:00:00Z' };
  const season = { id: 's', revision: 1, state, lifecycleStatus: 'active' as const };
  const restore = (raw: string): LearningState => JSON.parse(raw);

  it('only offers an active same-revision draft for sync and rechecks the revision after resume', () => {
    expect(resolveSeasonDraft('owner', season, null, restore)).toMatchObject({ state, status: 'saved' });
    expect(resolveSeasonDraft('owner', season, draft, restore)).toMatchObject({ state: local, status: 'saving' });
    for (const lifecycleStatus of ['paused', 'archived'] as const) {
      const result = resolveSeasonDraft('owner', { ...season, lifecycleStatus }, draft, restore);
      expect(result.state).toBe(state);
      expect(result.matched).toBe(false);
    }
    const resumed = resolveSeasonDraft('owner', { ...season, revision: 2 }, draft, restore);
    expect(resumed.status).toBe('conflict');
    expect(resumed.state.notes.first).toBe(local.notes.first);
  });

  it('ignores object key order when an earlier save already reached the server', () => {
    const remote = { ...state, notes: { b: 'two', a: 'one' } };
    const pending = { ...draft, state: { ...state, notes: { a: 'one', b: 'two' } } };
    const result = resolveSeasonDraft('owner', { ...season, revision: 2, state: remote }, pending, restore);
    expect(result.status).toBe('saved');
    expect(result.matched).toBe(true);
    expect(result.state).toBe(remote);
  });

  it('does not attribute a foreign or invalid draft to the current season', () => {
    for (const bad of [{ ...draft, userId: 'u2' }, { ...draft, seasonId: 's2' }, { ...draft, revision: -1 },
      { ...draft, state: { ...state, campaign: { ...state.campaign, id: 'different' } } }]) {
      expect(() => resolveSeasonDraft('owner', season, bad, restore)).toThrow();
    }
    expect(() => resolveSeasonDraft('owner', season, draft, () => { throw new Error('bad record'); })).toThrow();
  });

  it('cannot clear a newer draft or overwrite a damaged local record', () => {
    let raw: string | null = '{';
    vi.stubGlobal('localStorage', { getItem: () => raw, setItem: (_key: string, value: string) => { raw = value; },
      removeItem: () => { raw = null; } });
    expect(() => readPendingDraft('owner', 's')).toThrow();
    expect(() => savePendingDraft(draft)).toThrow();
    expect(raw).toBe('{');
    raw = null;
    savePendingDraft(draft);
    const observed = readPendingDraft('owner', 's');
    savePendingDraft({ ...draft, state: { ...local, notes: { first: 'a later edit' } } });
    expect(() => discardPendingDraft('owner', 's', observed)).toThrow();
    expect(readPendingDraft('owner', 's')?.state.notes.first).toBe('a later edit');
    discardPendingDraft('owner', 's', readPendingDraft('owner', 's'));
    expect(raw).toBeNull();
  });
});

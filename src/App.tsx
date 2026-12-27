import { assessmentEvidence, needsReasoning, reasoningRequired } from '../shared/assessment';
import { requestGenerationBatch } from './lib/generationRequest';
import { TaskSearch, type TaskLocation } from './components/TaskSearch';
import { AccountUsage } from './components/AccountUsage';
import { clearChallengeDrafts } from './lib/challengeDraft';
import { checkActive, operationId as createOperationId, requestSignal } from './lib/browserSupport';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity, CalendarDays, ArrowDown, ArrowRight, ArrowUpRight, Award, BookOpen, Check,
  ChevronDown, ChevronLeft, ChevronRight, CircleCheck, CircleHelp, Clock3, Crosshair,
  FileText, Fingerprint, Flame, Headphones, KeyRound, Layers2, LockKeyhole, Maximize2,
  Orbit, Play, Plus, Radio, RotateCcw, Search, Send, Settings2, ShieldCheck,
  Sparkles, SquareArrowOutUpRight, Target, TerminalSquare, Trophy, X, Zap, LogOut,
} from 'lucide-react';
import type { Campaign, GoalInput, LearningState, ReviewCard, Task, TaskProgress } from '../shared/types';
import { planCurriculumBudget, type CurriculumOutline } from '../shared/curriculum';
import { formatHafverCoins } from '../shared/economy';
import { campaignSchema, learningStateSchema } from '../shared/schema';
import { completeTask, buildDailySchedule, orderedReviews, createProgressForCampaign, getStats, getTaskReward, isTaskUnlocked, markSelfChecked, rateReview, setEvaluation, setEvidence, setSupplementalEvidence, switchCampaign, updateObjective, cacheLesson, recordAttempt, recordGridOutcome, activateTask } from './lib/engine';
import { loadStateSafely, saveStateSafely, exportState, importState } from './lib/storage';
import { CourseMark } from './components/CourseMark';
import { GenerationDraftPicker } from './components/GenerationDraftPicker';
import { draftList, generationInput, matchingDraft, restoreGenerationDraft, sameGenerationInput,
  type GenerationDraft, type SavedGenerationDraft } from './lib/generationDraft';
import { MainNavigation, type Tab } from './components/MainNavigation';
import { LessonWorkspace } from './components/LessonWorkspace';
import { TodaySchedule } from './components/TodaySchedule';
import { YouTubeResources } from './components/YouTubeResources';
import type { VerifiedVideo } from '../server/youtube';
import { AccountGate, isAccountUser, type AccountUser } from './components/AccountGate';
import { InventoryScreen } from './components/InventoryScreen';
const WarehouseScreen = lazy(() => import('./components/WarehouseScreen').then(module => ({ default: module.WarehouseScreen })));
const ShopScreen = lazy(() => import('./components/ShopScreen').then(module => ({ default: module.ShopScreen })));
const ChallengesScreen = lazy(() => import('./components/ChallengesScreen').then(module => ({ default: module.ChallengesScreen })));
const ProfileScreen = lazy(() => import('./components/ProfileScreen').then(module => ({ default: module.ProfileScreen })));
import { AccountChangedError, apiFetch, detectService } from './lib/api';
import { accountRequest } from './lib/accountRequest';
import { rawGuestBackup, setStorageScope } from './lib/storage';
import { type ReviewDraft, type ReviewScope, readReviewDraft, replaceReviewDraft } from './lib/reviewDraft';
import { NUMPY_DEMO_CAMPAIGN } from './lib/numpyDemo';
import { extractGoalPreferences, type ExtractedGoalPreferences } from './lib/goalParser';
import { type ServerSeason, resolveSeasonDraft, matchesReviewReceipt, validSeasonList, reconcileServerState, savePendingDraft, readPendingDraft, clearPendingDraft, discardPendingDraft,
  type PendingReview, clearPendingReview, readPendingReview, savePendingReview } from './lib/serverSync';
import { getDailyBudgetMinutes, markVideoWatched, scheduleVideo as addVideoToSchedule } from './lib/videoSchedule';

function downloadArchive(content: string, filename: string) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([content], { type: 'application/json' }));
  link.download = filename;
  try { link.click(); } finally { URL.revokeObjectURL(link.href); }
}

function assertServerSeason(season: ServerSeason, expectedId: string, minimumRevision = 1): void {
  if (!expectedId || season?.id !== expectedId || !Number.isSafeInteger(season.revision) || season.revision < minimumRevision ||
      !['active', 'paused', 'archived'].includes(season.lifecycleStatus ?? '') ||
      !learningStateSchema.safeParse(season.state).success) throw new Error('服务器赛季不完整或版本异常。');
}

const pathTab = (path: string): Tab | undefined => ({ '/inventory':'inventory','/shop':'shop','/challenges':'challenges','/profile':'profile' } as Record<string,Tab>)[path];
type Notification = { title: string; body?: string; tone?: 'success' | 'warning' } | null;
type Connection = { configured: boolean; model: string; accounts?: boolean };
type BlueprintPreview = {
  campaign: Campaign;
  draft?: { id: string; revision: number };
};

type ActivationIssue = { message: string; retryable: boolean };

function activationFailure(hasDraft: boolean, status?: number, code?: string): ActivationIssue {
  const stop = (message: string) => ({ message, retryable: false });
  if (status === 401 || status === 403 || code === 'ACCOUNT_CHANGED' || code === 'CSRF_INVALID')
    return stop('登录状态已变更，请重新登录原账号，再核对赛季和课程草稿。');
  if (code === 'SEASON_SELECTION_CONFLICT')
    return stop('当前赛季已在其他设备变更。请刷新页面，核对正在学习的赛季。');
  if (code === 'DRAFT_REVISION_CONFLICT')
    return stop('草稿已在其他设备更新。请刷新页面，重新预览最新草稿。');
  if (code === 'DRAFT_NOT_FOUND')
    return stop('找不到这份草稿，可能已经过期。请刷新页面，核对赛季和草稿列表。');
  if (code === 'DRAFT_TARGET_MISMATCH')
    return stop('服务器课程与这份预览不一致。请刷新页面，重新核对课程。');
  if (code === 'DRAFT_NOT_READY')
    return stop('这份草稿尚未准备好。请刷新页面，恢复草稿后继续生成。');
  if (status && status >= 400 && status < 500 && status !== 408 && status !== 429)
    return stop('服务器未接受本次确认。请刷新页面，核对课程和赛季。');
  // Only a saved draft has a stable activation identity on the server.
  return hasDraft
    ? { message: '未收到服务器确认，课程可能已创建。请用这份草稿重新核对，不会重复创建。', retryable: true }
    : stop('未收到服务器确认，课程可能已创建。请先刷新页面，查看赛季列表，避免重复创建。');
}

const defaultGoal = NUMPY_DEMO_CAMPAIGN.goal;
const defaultReward = '把第一个真正能用的小工具部署起来';

function createSeasonState(campaign: Campaign): LearningState {
  const independentCampaign = { ...campaign, id: `${campaign.id.slice(0, 90)}-${createOperationId()}` };
  return { version: 2, campaign: independentCampaign, progress: createProgressForCampaign(independentCampaign), reviews: [], notes: {}, wallet: { currency: 'learning-coin', balance: 0 }, inventory: {}, rewardLedger: [], gridOutcomes: {} };
}
function localArchiveCandidates(state: LearningState): LearningState[] {
  const current = { ...state, history: [] };
  const prior = (state.history ?? []).map(snapshot => ({
    version: 2 as const, campaign: snapshot.campaign, progress: snapshot.progress, reviews: snapshot.reviews, notes: snapshot.notes,
    content: snapshot.content ?? {}, schedules: snapshot.schedules ?? {}, attempts: snapshot.attempts ?? {}, contentHistory: snapshot.contentHistory ?? {},
    gridOutcomes: snapshot.gridOutcomes ?? {}, dailyAdjustments: snapshot.dailyAdjustments ?? {}, knownTasks: snapshot.knownTasks ?? {},
    wallet: { currency: 'learning-coin', balance: 0 }, inventory: {}, rewardLedger: [], lastTaskId: snapshot.lastTaskId,
  }));
  const unique = new Map<string, LearningState>();
  for (const archive of [...prior, current]) if (!unique.has(archive.campaign.id)) unique.set(archive.campaign.id, archive);
  return [...unique.values()];
}

function App() {
  const [loaded] = useState(() => loadStateSafely());
  const [state, setState] = useState<LearningState>(() => loaded.isNew ? switchCampaign(loaded.state, NUMPY_DEMO_CAMPAIGN) : loaded.state);
  const [showStageInfo, setShowStageInfo] = useState(false);
  const [selectedTaskId, setSelectedTaskId] = useState(loaded.state.lastTaskId ?? state.campaign.stages[0]?.tasks[0]?.id ?? '');
  const [tab, setTab] = useState<Tab>(() => pathTab(window.location.pathname) ?? 'missions');
  const [goalOpen, setGoalOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [apiKey, setApiKey] = useState('');
  const [model, setModel] = useState('deepseek-flash');
  const [connection, setConnection] = useState<Connection>({ configured: false, model: 'deepseek-flash' });
  const [accountUser, setAccountUser] = useState<AccountUser | null>(null);
  const clientProvider = accountUser ? {} : { ...(apiKey ? { apiKey } : {}), model };
  const [authLoaded, setAuthLoaded] = useState(false);
  const [serviceFailed, setServiceFailed] = useState(false);
  const [serviceAttempt, setServiceAttempt] = useState(0);
  const [assetsPending, setAssetsPending] = useState(false);
  const [resumeError, setResumeError] = useState(false);
  const retryResume = useRef<(() => void) | null>(null);
  const assetSequence = useRef(0);
  const [scopedUserId, setScopedUserId] = useState<string>();
  const [serverSeasons, setServerSeasons] = useState<Array<{ id: string; revision: number; title: string; state: LearningState; createdAt?: string; updatedAt?: string; lifecycleStatus?: 'active'|'paused'|'archived' }>>([]);
  const [currentSeasonId, setCurrentSeasonId] = useState('');
  const [, setSeasonSelectionRevision] = useState(0);
  const [serverWallet, setServerWallet] = useState(0);
  const [serverInventory, setServerInventory] = useState<Array<{ item_id: string; definition: { itemId?: string; name?: string; description?: string; rarity?: string; icon?: string }; quantity: number; is_locked?: boolean; is_showcased?: boolean; sources: Array<{ seasonId: string; taskId: string }> }>>([]);
  const [serverLedger, setServerLedger] = useState<Array<{ id: string; task_id: string; reward: { coins?: number; items?: Array<{ name: string }> } }>>([]);
  const [legacyImportPending, setLegacyImportPending] = useState<LearningState[] | null>(null);
  const [goal, setGoal] = useState(defaultGoal);
  const [level, setLevel] = useState('零基础');
  const [days, setDays] = useState(28);
  const [dailyMinutes, setDailyMinutes] = useState(45);
  const [reward, setReward] = useState(defaultReward);
  const [busy, setBusy] = useState<'generate' | 'evaluate' | 'lesson' | 'schedule' | 'settle' | null>(null);
  const [saveError, setSaveError] = useState(loaded.warning ?? '');
  const [syncStatus, setSyncStatus] = useState<'loading' | 'saving' | 'saved' | 'error' | 'conflict'>('loading');
  const [allowOverwrite, setAllowOverwrite] = useState(false);
  const [blueprint, replaceBlueprint] = useState<BlueprintPreview | null>(null);
  const [activationIssue, setActivationIssue] = useState<ActivationIssue | null>(null);
  const setBlueprint = (next: BlueprintPreview | null) => {
    setActivationIssue(null);
    replaceBlueprint(next);
  };
  const activationInFlight = useRef(false);
  const [activating, setActivating] = useState(false);
  const [generationDraft, setGenerationDraft] = useState<GenerationDraft | null>(null);
  const [savedGenerationDrafts, setSavedGenerationDrafts] = useState<SavedGenerationDraft[]>([]);
  const [generationMessage, setGenerationMessage] = useState('');
  const [sourceMaterial, setSourceMaterial] = useState('');
  const [languagePreference, setLanguagePreference] = useState<'en'|'zh'|'mixed'>('mixed');
  const [extractedPreferences, setExtractedPreferences] = useState<ExtractedGoalPreferences>({});
  const [scheduleAdjustment, setScheduleAdjustment] = useState<'half' | 'more' | 'skip-known' | 'too-hard'>();
  const [scheduleError, setScheduleError] = useState('');
  const [hintLevels, setHintLevels] = useState<Record<string, number>>({});
  const [lessonError, setLessonError] = useState('');
  const [adaptation, setAdaptation] = useState<{recommendation:string;reason:string;nextTaskId:string;minutes:number}|null>(null);
  const [gridDrafts, setGridDrafts] = useState<Record<string, string>>({});
  const activeRequest = useRef<AbortController | null>(null);
  const archiveRequest = useRef<AbortController | null>(null);
  const serverArchive = useRef<{ id: string; revision: number; userId: string; confirmed: LearningState; conflicted?: boolean; draftBlocked?: boolean; failedSnapshot?: LearningState; lifecycleStatus?: 'active'|'paused'|'archived' } | null>(null);
  const archiveWriteQueue = useRef<Promise<void>>(Promise.resolve());
  const seasonSwitchSequence = useRef(0);
  const seasonSelectionQueue = useRef<Promise<void>>(Promise.resolve());
  const seasonSelectionRevisionRef = useRef(0);
  const settlementInFlight = useRef(false);
  const serverHydrated = useRef(false);
  const [notification, setNotification] = useState<Notification>(null);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [seconds, setSeconds] = useState(0);
  const [reviewRating, setReviewRating] = useState(3);
  const [selectedReview, setSelectedReview] = useState<ReviewCard>();
  const [pendingReview, setPendingReview] = useState<PendingReview | null>(null);
  const [checkingReview, setCheckingReview] = useState(false);
  const [reviewWarning, setReviewWarning] = useState('');
  const [reviewSending, setReviewSending] = useState(false);
  const [reviewClock, setReviewClock] = useState(() => Date.now());
  const [reviewAnswer, setReviewAnswer] = useState('');
  const [draftOutdated, setDraftOutdated] = useState(false);
  const [reviewStorageMessage, setReviewStorageMessage] = useState('');
  const draftRef = useRef<ReviewDraft | null>(null);
  const [reviewHintUsed, setReviewHintUsed] = useState(false);
  const [reviewRevealed, setReviewRevealed] = useState(false);
  const [note, setNote] = useState('');
  const [diagnosticMode, setDiagnosticMode] = useState(false);
  const [hideCompletedTasks, setHideCompletedTasks] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const searchButton = useRef<HTMLButtonElement>(null);
  const [locationRequest, setLocationRequest] = useState<TaskLocation | null>(null);

  const campaign = state.campaign;
  const currentState = useRef(state); currentState.current = state;
  const currentAccountId = useRef(accountUser?.id); currentAccountId.current = accountUser?.id;
  const task = useMemo(() => campaign.stages.flatMap(stage => stage.tasks).find(item => item.id === selectedTaskId) ?? campaign.stages[0]?.tasks[0], [campaign, selectedTaskId]);
  const taskProgress: TaskProgress | undefined = task ? state.progress[task.id] : undefined;
  const stats = useMemo(() => getStats(state), [state]);
  const inventoryEntries: Array<{ item: NonNullable<LearningState['inventory']>[string]['item']; quantity: number; sources: string[] }> = accountUser
    ? serverInventory.map(entry => ({ item: entry.definition as NonNullable<LearningState['inventory']>[string]['item'], quantity: entry.quantity, sources: entry.sources.map(source => source.taskId) }))
    : Object.values(state.inventory ?? {});
  const inventoryBalance = accountUser ? serverWallet : state.wallet?.balance ?? 0;
  const rewardHistory = accountUser ? serverLedger.map(entry => ({ id: entry.id, taskId: entry.task_id, reward: { coins: entry.reward.coins ?? 0, items: entry.reward.items ?? [] } })) : state.rewardLedger ?? [];
  // The row, route and stage reflect one selection, including after a restore.
  const selectedStage = Math.max(0, campaign.stages.findIndex(stage => stage.tasks.some(item => item.id === task?.id)));
  const currentStage = campaign.stages[selectedStage];
  const allTasks = campaign.stages.flatMap(stage => stage.tasks);
  const doneMissions = allTasks.filter(item => state.progress[item.id]?.status === 'completed').length;
  const stageCount = campaign.stages.length;
  const completion = allTasks.length ? Math.round(doneMissions / allTasks.length * 100) : 0;
  const activeChain = currentStage?.chains?.find(chain => chain.taskIds.includes(task?.id ?? ''))
    ?? currentStage?.chains?.find(chain => chain.track === 'main');
  const activeChainId = activeChain?.id;
  const visibleStageTasks = activeChain ? currentStage.tasks.filter(item => activeChain.taskIds.includes(item.id)) : currentStage?.tasks ?? [];
  const cards = useMemo(() => orderedReviews(state.reviews), [state.reviews]);
  const now = Date.now();
  const dueReview = cards.filter(card => Date.parse(card.dueAt) <= now);
  const nextReview = dueReview[0];
  const selectedDue = selectedReview && dueReview.find(card => card.taskId === selectedReview.taskId &&
    card.dueAt === selectedReview.dueAt && card.history.length === selectedReview.history.length);
  const activeReview = pendingReview
    ? dueReview.find(card => card.taskId === pendingReview.intent.taskId && card.dueAt === pendingReview.intent.expectedDueAt
      && card.history.length === pendingReview.intent.expectedHistoryCount)
    : draftOutdated ? undefined
    : selectedDue ?? (reviewAnswer ? undefined : nextReview);
  const readOnly = !!accountUser && (!serverArchive.current || serverArchive.current.conflicted || serverArchive.current.lifecycleStatus === 'paused'
    || serverArchive.current.lifecycleStatus === 'archived');
  useEffect(() => {
    const next = cards.find(card => Date.parse(card.dueAt) > Date.now());
    const midnight = new Date();
    midnight.setHours(24, 0, 0, 0);
    const wakeAt = Math.min(midnight.getTime(), next ? Date.parse(next.dueAt) : Infinity);
    const timer = window.setTimeout(() => setReviewClock(Date.now()), Math.max(1, wakeAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [cards, reviewClock]);
  const localDate = new Date().toLocaleDateString('sv-SE');
  const dailyPlan = state.schedules?.[localDate] ?? buildDailySchedule(campaign, state.progress, state.reviews, localDate, state.dailyAdjustments?.[localDate] ?? scheduleAdjustment);
  const readyTasks = allTasks.filter(item => state.progress[item.id]?.status !== 'completed' && isTaskUnlocked(campaign, state.progress, item.id));
  const diagnosedAsKnown = state.dailyAdjustments?.[localDate] === 'skip-known';
  const recommendationTasks = readyTasks.filter(item => !state.knownTasks?.[item.id]);
  const nextMission = recommendationTasks.find(item => (item.track ?? 'main') === 'main') ?? recommendationTasks[0];

  function isStageOpen(index: number) {
    const previous = campaign.stages[index - 1];
    if (!previous) return true;
    const gates = previous.gateTaskIds ?? previous.mainlineTaskIds ??
      previous.tasks.filter(item => (item.track ?? 'main') === 'main').map(item => item.id);
    return gates.every(id => state.progress[id]?.status === 'completed');
  }

  function previewRoute(index: number, chainId?: string) {
    const stage = campaign.stages[index];
    if (!stage) return;
    const chain = stage.chains?.find(item => item.id === chainId)
      ?? stage.chains?.find(item => item.track === 'main');
    const tasks = chain ? stage.tasks.filter(item => chain.taskIds.includes(item.id)) : stage.tasks;
    const remaining = tasks.filter(item => state.progress[item.id]?.status !== 'completed');
    const target = remaining.find(item => isTaskUnlocked(campaign, state.progress, item.id)) ?? remaining[0] ?? tasks[0];
    if (!target) return;
    // Previewing a route must not activate a lesson or write to an archive.
    setSelectedTaskId(target.id);
    setLocationRequest(null);
    setShowStageInfo(false);
    setDiagnosticMode(false);
    setAdaptation(null);
    if (!remaining.length) setHideCompletedTasks(false);
    if (index !== selectedStage && !isStageOpen(index)) {
      flash({ title: '后续阶段预览', body: '仅预览蓝图，不会改变任何任务状态。通关只需要本阶段主线验收。', tone: 'warning' });
    }
  }

  const locateTask = (location: TaskLocation) => {
    setSearchOpen(false);
    setShowStageInfo(false);
    setSelectedTaskId(location.taskId);
    if (state.progress[location.taskId]?.status === 'completed') setHideCompletedTasks(false);
    setLocationRequest(location);
    setDiagnosticMode(false);
    setAdaptation(null);
    setTab('missions');
  };

  useEffect(() => {
    if (!authLoaded || tab !== 'missions') return;
    // Let the browser finish restoring the scroll position after closing the dialog.
    let frame: number;
    const place = () => {
      const list = document.querySelector<HTMLElement>('.mission-scroll');
      const active = list?.querySelector<HTMLElement>('.mission-row[aria-current="true"]');
      if (!list || !active) return;
      if (locationRequest && locationRequest.taskId === active.dataset.taskId) {
        active.focus({ preventScroll: true });
        active.scrollIntoView?.({ block: 'center', behavior: 'instant' });
        setLocationRequest(null);
        return;
      }
      const listBounds = list.getBoundingClientRect();
      const taskBounds = active.getBoundingClientRect();
      const bottom = Math.min(listBounds.bottom, window.innerHeight);
      const room = bottom - listBounds.top;
      // Reveal the current task inside the list, keeping the course header in place.
      if (taskBounds.top < listBounds.top || taskBounds.bottom > bottom) {
        const previous = active.previousElementSibling?.getBoundingClientRect();
        const top = previous && room >= taskBounds.bottom - previous.top + 10 ? previous.top : taskBounds.top;
        list.scrollTop += top - listBounds.top - 5;
      }
    };
    frame = requestAnimationFrame(() => {
      if (locationRequest) frame = requestAnimationFrame(place);
      else place();
    });
    return () => cancelAnimationFrame(frame);
  }, [tab, authLoaded, scopedUserId, campaign.id, selectedTaskId, selectedStage, activeChainId, locationRequest, hideCompletedTasks]);

  const saveGuestResult = (next: LearningState) => {
    if (loaded.warning && !allowOverwrite) throw new Error('原存档无法读取。请先导出旧存档，并确认允许使用新存档。');
    const saved = saveStateSafely(next);
    if (!saved.ok) throw new Error('本机存储失败，请复制并保留答案。' + saved.error);
  };

  const update = useCallback((next: LearningState | ((previous: LearningState) => LearningState)) => {
    if (currentAccountId.current && (!serverArchive.current || serverArchive.current.conflicted || serverArchive.current.lifecycleStatus === 'paused' || serverArchive.current.lifecycleStatus === 'archived')) return;
    setState(next);
  }, []);
  const flash = useCallback((value: Notification) => setNotification(value), []);
  const queueServerRequest = <T,>(operation: (archive: NonNullable<typeof serverArchive.current>) => Promise<T>): Promise<T> => {
    const archive = serverArchive.current;
    if (!archive || archive.userId !== accountUser?.id) return Promise.reject(new Error('账号档案尚未完成服务器载入'));
    const pending = archiveWriteQueue.current.then(async () => {
      if (serverArchive.current !== archive) throw new DOMException('赛季或账号已切换', 'AbortError');
      const value = await operation(archive);
      if (serverArchive.current !== archive) throw new DOMException('赛季或账号已切换', 'AbortError');
      return value;
    });
    archiveWriteQueue.current = pending.then(() => undefined, () => undefined);
    return pending;
  };
  const writeServerArchive = async (archive: NonNullable<typeof serverArchive.current>, snapshot: LearningState): Promise<void> => {
    if (archive.lifecycleStatus === 'paused' || archive.lifecycleStatus === 'archived') throw new Error('此赛季为只读，请在个人主页恢复或创建新赛季');
    if (archive.conflicted) throw new Error('档案存在版本冲突，请导出草稿或明确选择服务器版本');
    if (archive.confirmed === snapshot) return;
    if (snapshot.campaign.id !== currentState.current.campaign.id) throw new DOMException('赛季已切换', 'AbortError');
    setSyncStatus('saving');
    try {
      const signal = requestSignal(20000, archiveRequest.current?.signal);
      const response = await accountRequest(archive.userId, `/api/seasons/${archive.id}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: archive.revision, state: snapshot }), signal,
      });
      if (serverArchive.current !== archive) throw new DOMException('档案已切换', 'AbortError');
      if (response.status === 409) archive.conflicted = true;
      const payload = await response.json();
      if (serverArchive.current !== archive) throw new DOMException('档案已切换', 'AbortError');
      if (!response.ok) {
        if (payload.error === 'ARCHIVE_REPAIR_REQUIRED') throw new Error('历史档案需要核对，已保留本机草稿');
        throw new Error(archive.conflicted ? '服务器档案版本冲突，草稿已保留，请选择如何恢复' : '服务器未确认保存');
      }
      const season = payload.season;
      if (season?.id !== archive.id || season.revision !== archive.revision + 1 ||
          season.state?.campaign?.id !== snapshot.campaign.id || !learningStateSchema.safeParse(season.state).success)
        throw new Error('档案保存回执无法核对');
      archive.revision = season.revision;
      archive.confirmed = season.state;
      archive.failedSnapshot = undefined;
      // Use the canonical projection. An answer typed during PUT is a later edit.
      if (currentState.current === snapshot) {
        currentState.current = archive.confirmed;
        setState(archive.confirmed);
      }
      setSyncStatus(currentState.current === archive.confirmed ? 'saved' : 'saving');
      setSaveError('');
    } catch (error) {
      if (serverArchive.current === archive) {
        // A queued autosave must not repeat an explicit PUT with an unknown outcome.
        // A manual retry or a new edit is still eligible for submission.
        archive.failedSnapshot = snapshot;
        setSyncStatus(archive.conflicted ? 'conflict' : 'error');
        setSaveError(error instanceof Error && error.name === 'Error' ? error.message : '档案保存未确认，请保留本机草稿。');
      }
      throw error;
    }
    try {
      clearPendingDraft(archive.userId, archive.id, snapshot);
      const latest = readPendingDraft(archive.userId, archive.id);
      if (latest && latest.revision === archive.revision - 1 &&
          JSON.stringify(latest.state) === JSON.stringify(currentState.current))
        savePendingDraft({ ...latest, revision: archive.revision });
    } catch {
      setSaveError('服务器已保存，本机辅助缓存暂不可写。');
    }
  };
  // Every transition into a season uses the same local draft and revision checks.
  const restoreServerSeason = (userId: string, season: ServerSeason) => {
    assertServerSeason(season, season.id);
    const lifecycleStatus = season.lifecycleStatus ?? 'active';
    let result: ReturnType<typeof resolveSeasonDraft>;
    let draftBlocked = false;
    try {
      const pending = lifecycleStatus === 'active' ? readPendingDraft(userId, season.id) : null;
      result = resolveSeasonDraft(userId, season, pending, importState);
      if (result.matched && pending) clearPendingDraft(userId, season.id, pending.state);
    } catch {
      // A broken, inaccessible or foreign draft must never be exported as this user's work.
      result = { state: season.state, status: 'conflict', matched: false };
      draftBlocked = true;
    }
    serverArchive.current = { id: season.id, revision: season.revision, userId, confirmed: season.state,
      lifecycleStatus, conflicted: result.status === 'conflict', draftBlocked };
    serverHydrated.current = true;
    currentState.current = result.state;
    setState(result.state);
    setSelectedTaskId(result.state.lastTaskId ?? result.state.campaign.stages[0]?.tasks[0]?.id ?? '');
    setSaveError(draftBlocked ? '本机草稿暂时无法核对，原记录已保留。当前只读，请恢复浏览器存储后重新核对。'
      : result.status === 'conflict' ? '服务器版本已变化，本机草稿已保留。请导出草稿或明确选择服务器版本。' : '');
    setSyncStatus(result.status);
  };

  const putServerArchive = (snapshot: LearningState): Promise<void> => queueServerRequest(archive => writeServerArchive(archive, snapshot));
  const refreshServerRewards = async (signal?: AbortSignal) => {
    const user = currentAccountId.current;
    if (!user || signal?.aborted) return;
    const request = ++assetSequence.current;
    const current = () => !signal?.aborted && currentAccountId.current === user && request === assetSequence.current;
    try {
      const options = { signal: requestSignal(12000, signal) };
      const [walletResponse, inventoryResponse] = await Promise.all([
        accountRequest(user, '/api/wallet', options), accountRequest(user, '/api/inventory', options),
      ]);
      if (!walletResponse.ok || !inventoryResponse.ok) throw new Error('账户资产暂不可用');
      const wallet = await walletResponse.json() as { wallets: Array<{ currency: string; balance: number }>; ledger: typeof serverLedger };
      const inventory = await inventoryResponse.json() as { items: typeof serverInventory };
      const balance = wallet.wallets.find(item => item.currency === 'learning-coin')?.balance ?? 0;
      if (!Number.isSafeInteger(balance) || balance < 0 || !Array.isArray(wallet.ledger) || !Array.isArray(inventory.items))
        throw new Error('资产数据无法核对');
      if (!current()) return;
      setServerWallet(balance);
      setServerLedger(wallet.ledger);
      setServerInventory(inventory.items);
      setAssetsPending(false);
    } catch {
      if (current()) setAssetsPending(true);
    }
  };

  useEffect(() => {
    if (!authLoaded || (connection.accounts && (!accountUser || scopedUserId !== accountUser.id))) return;
    if (accountUser) {
      const archive = serverArchive.current;
      if (!serverHydrated.current || !archive || archive.userId !== accountUser.id ||
          archive.lifecycleStatus !== 'active' || archive.conflicted || archive.confirmed === state) return;
      const cached = saveStateSafely(state);
      try { savePendingDraft({ userId: accountUser.id, seasonId: archive.id, revision: archive.revision, state, updatedAt: new Date().toISOString() }); }
      catch { setSaveError('本机草稿缓存不可用，请保持页面打开并重试服务器保存'); }
      if (!cached.ok) setSaveError(`本机辅助缓存失败：${cached.error}`); return;
    }
    if (loaded.warning && !allowOverwrite && !accountUser) return;
    const result = saveStateSafely(state);
    if (!result.ok) setSaveError(`自动保存失败：${result.error}`);
    else if (!loaded.warning || allowOverwrite) setSaveError('');
  }, [state, allowOverwrite, loaded.warning, authLoaded, connection.accounts, accountUser, scopedUserId]);
  useEffect(() => {
    const controller = new AbortController();
    const signal = requestSignal(12000, controller.signal);
    const detect = async () => {
      try {
        const status = await detectService(signal);
        let user: AccountUser | null = null;
        if (status.accounts) {
          const response = await apiFetch('/api/auth/me', { signal, cache: 'no-store' });
          if (!response.ok) throw new Error('会话恢复失败');
          const payload = await response.json();
          if (payload?.user !== null && !isAccountUser(payload?.user)) throw new Error('会话响应无法核对');
          user = payload.user;
        }
        checkActive(signal);
        setConnection(status);
        if (status.accounts) { setModel(status.model); setApiKey(''); }
        setAccountUser(user);
        setAuthLoaded(true);
      } catch {
        if (!controller.signal.aborted) setServiceFailed(true);
      }
    };
    void detect();
    return () => controller.abort();
  }, [serviceAttempt]);
  useEffect(() => {
    assetSequence.current += 1;
    setAssetsPending(false);
    if (!accountUser) { archiveRequest.current?.abort(); serverArchive.current = null; serverHydrated.current = false; setSavedGenerationDrafts([]); setBlueprint(null); setGenerationDraft(null); setScopedUserId(undefined); setStorageScope(); return; }
    setSavedGenerationDrafts([]); setGenerationDraft(null); setBlueprint(null);
    const controller = new AbortController(); archiveRequest.current?.abort(); archiveRequest.current = controller;
    seasonSwitchSequence.current += 1; seasonSelectionQueue.current = Promise.resolve(); seasonSelectionRevisionRef.current = 0; setSeasonSelectionRevision(0);
    serverHydrated.current = false; serverArchive.current = null; setScopedUserId(undefined);
    setServerSeasons([]); setServerWallet(0); setServerInventory([]); setServerLedger([]); setHintLevels({}); setDiagnosticMode(false); setAdaptation(null);
    setStorageScope(accountUser.id);
    const restore = async () => {
      try {
        const response = await accountRequest(accountUser?.id, '/api/seasons', { signal: requestSignal(15000, controller.signal), cache: 'no-store' });
        if (!response.ok) throw new Error('服务器档案读取失败');
        const payload = await response.json() as { seasons?: Array<{ id: string; revision: number; title: string; state: LearningState; createdAt?:string; updatedAt?:string; lifecycleStatus?:'active'|'paused'|'archived' }>; currentSeasonId?:string|null; selectionRevision?:number };
        if (controller.signal.aborted) return;
        if (!validSeasonList(payload)) throw new Error('赛季列表不完整，未新建或改写档案');
        let season = payload.seasons?.find(item=>item.id===payload.currentSeasonId&&item.lifecycleStatus!=='archived');
        if (!season && payload.seasons?.length) {
          setServerSeasons(payload.seasons); setCurrentSeasonId(''); seasonSelectionRevisionRef.current = payload.selectionRevision ?? 0; setSeasonSelectionRevision(seasonSelectionRevisionRef.current);
          setScopedUserId(accountUser.id); setSyncStatus('saved'); setSaveError(''); setTab(pathTab(window.location.pathname) ?? 'profile');
          return;
        }
        if (!season) {
          if (!loaded.isNew) {
            setLegacyImportPending(localArchiveCandidates(loaded.state));
            setSaveError('发现浏览器中的旧学习档案。请先预览并确认迁移；原档案会保留，旧奖励和 AI 标记不会成为服务器可信记录。');
            return;
          }
          const local = loadStateSafely();
          const initial = local.isNew ? switchCampaign(local.state, NUMPY_DEMO_CAMPAIGN) : local.state;
          const created = await accountRequest(accountUser?.id, '/api/seasons', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ state: initial, selectionRevision: payload.selectionRevision ?? 0 }), signal: controller.signal });
          if (!created.ok) throw new Error('无法创建服务器学习档案');
          const createdPayload = await created.json() as { season: { id: string; revision: number; title: string; state: LearningState }; selectionRevision:number };
          season = createdPayload.season; payload.selectionRevision = createdPayload.selectionRevision;
        }
        if (controller.signal.aborted) return;
        setServerSeasons(payload.seasons?.length ? payload.seasons : [season]);
        setCurrentSeasonId(season.id); seasonSelectionRevisionRef.current=payload.selectionRevision??0; setSeasonSelectionRevision(seasonSelectionRevisionRef.current);
        try {
          const draftResponse = await accountRequest(accountUser?.id, '/api/generation-drafts', {
            signal: requestSignal(8000, controller.signal), cache: 'no-store',
          });
          if (draftResponse.ok) {
            const draftPayload = await draftResponse.json() as { drafts: SavedGenerationDraft[] };
            if (!controller.signal.aborted) setSavedGenerationDrafts(draftList(draftPayload.drafts));
          } else if (!controller.signal.aborted) setGenerationMessage('服务器生成草稿暂不可读取；已登录状态和学习赛季已正常恢复。');
        } catch { if (!controller.signal.aborted) setGenerationMessage('服务器生成草稿暂不可读取；可稍后重试，学习赛季已正常恢复。'); }
        void refreshServerRewards(controller.signal);
        if (controller.signal.aborted) return;
        restoreServerSeason(accountUser.id, season);
        setTab(pathTab(window.location.pathname) ?? 'missions');
        setScopedUserId(accountUser.id);
      } catch (error) {
        if (controller.signal.aborted) return;
        setSaveError(`服务器档案尚未同步：${error instanceof Error ? error.message : '连接失败'}。请检查连接后重试。`);
      }
    };
    void restore();
    return () => controller.abort();
  }, [accountUser?.id]);
  useEffect(() => {
    const current = serverArchive.current;
    if (!accountUser || !serverHydrated.current || !current || current.userId !== accountUser.id) return;
    const canSave = () => serverArchive.current === current && current.lifecycleStatus === 'active' && !current.conflicted &&
      current.failedSnapshot !== state && current.confirmed !== state && currentState.current === state;
    if (!canSave()) return;
    setSyncStatus('saving');
    const timer = window.setTimeout(() => {
      if (!canSave()) return;
      void queueServerRequest(async archive => {
        if (!canSave()) return;
        await writeServerArchive(archive, state);
        if (serverArchive.current === current) setSaveError('');
      }).catch(error => {
        if (serverArchive.current !== current || (error instanceof DOMException && error.name === 'AbortError')) return;
        setSyncStatus(current.conflicted ? 'conflict' : 'error');
        setSaveError(`尚未同步到服务器：${error instanceof Error ? error.message : '网络错误'}。请保留本机草稿。`);
      });
    }, 350);
    return () => window.clearTimeout(timer);
  }, [state, accountUser?.id]);
  useEffect(() => {
    if (!notification) return;
    const handle = window.setTimeout(() => setNotification(null), 4200);
    return () => window.clearTimeout(handle);
  }, [notification]);
  useEffect(() => {
    if (!startedAt) return;
    const handle = window.setInterval(() => setSeconds(Math.floor((Date.now() - startedAt) / 1000)), 1000);
    return () => window.clearInterval(handle);
  }, [startedAt]);
  useEffect(() => { setNote(state.notes?.[task?.id ?? ''] ?? ''); }, [task?.id, state.notes]);
  const resetReview = useCallback((target?: ReviewCard) => {
    setSelectedReview(target);
    setDraftOutdated(false);
    setReviewStorageMessage('');
    setReviewRating(3);
    setReviewAnswer('');
    setReviewHintUsed(false);
    setReviewRevealed(false);
    setPendingReview(null);
    setReviewWarning('');
    setCheckingReview(false);
  }, []);
  useEffect(() => {
    // A peer retired the selected card. Never carry a rating to its successor.
    // A non-empty answer remains attached to the original, copyable question.
    if (selectedReview && !selectedDue && !reviewAnswer && !pendingReview && !reviewSending && !checkingReview) resetReview();
  }, [selectedReview, selectedDue, reviewAnswer, pendingReview, reviewSending, checkingReview, resetReview]);
  const reviewOrigin = serverArchive.current;
  const reviewScope = useMemo<ReviewScope | null>(() => {
    if (!authLoaded) return null;
    if (!connection.accounts) return { userId: null, seasonId: null, campaignId: campaign.id };
    if (!reviewOrigin || !accountUser || scopedUserId !== accountUser.id || reviewOrigin.userId !== accountUser.id ||
        reviewOrigin.id !== currentSeasonId) return null;
    return { userId: accountUser.id, seasonId: currentSeasonId, campaignId: campaign.id };
  }, [authLoaded, connection.accounts, accountUser?.id, scopedUserId, currentSeasonId, campaign.id, reviewOrigin]);

  useEffect(() => {
    setResumeError(false);
    if (!reviewOrigin || !accountUser || scopedUserId !== accountUser.id || reviewOrigin.userId !== accountUser.id ||
        currentSeasonId !== reviewOrigin.id || syncStatus !== 'saved' || busy || checkingReview || reviewSending || pendingReview) return;
    const origin = reviewOrigin;
    const controller = new AbortController();
    let hidden = document.visibilityState === 'hidden';
    let timer: number | undefined;
    let reading = false;
    let requestedWhileReading = false;

    async function checkForUpdates() {
      if (controller.signal.aborted || !navigator.onLine || document.visibilityState !== 'visible') return;
      if (reading) {
        requestedWhileReading = true;
        return;
      }
      const queue = archiveWriteQueue.current;
      const sequence = seasonSwitchSequence.current;
      const revision = origin.revision;
      const current = () => !controller.signal.aborted && serverArchive.current === origin &&
        currentAccountId.current === origin.userId && seasonSwitchSequence.current === sequence &&
        archiveWriteQueue.current === queue && !settlementInFlight.current && !origin.conflicted &&
        !origin.failedSnapshot && origin.revision === revision && currentState.current === origin.confirmed;
      const hasDraft = () => readPendingDraft(origin.userId, origin.id) || readPendingReview(origin.userId, origin.id);
      reading = true;
      try {
        if (!current() || hasDraft()) return;
        const response = await accountRequest(origin.userId, '/api/seasons/' + origin.id + '?knownRevision=' + revision, {
          cache: 'no-store', signal: requestSignal(12000, controller.signal),
        });
        if (!current()) return;
        if (response.status === 204) { setResumeError(false); return; }
        if (!response.ok) throw new Error('服务器档案暂不可用');
        const { season } = await response.json() as { season: ServerSeason };
        if (!current() || hasDraft()) return;
        assertServerSeason(season, origin.id, revision);
        if (season.state.campaign.id !== origin.confirmed.campaign.id) throw new Error('课程不匹配');
        setResumeError(false);
        if (season.revision === revision) return; // Older servers return the entire archive.

        // Keep the same review scope. Text typed or locked during the GET stays
        // bound to its original question, schedule and historical attempt count.
        origin.revision = season.revision;
        origin.confirmed = season.state;
        origin.lifecycleStatus = season.lifecycleStatus;
        currentState.current = season.state;
        setState(season.state);
        setServerSeasons(previous => previous.map(item => item.id === origin.id ? { ...item, ...season } : item));
        void refreshServerRewards(controller.signal);
      } catch {
        if (current()) setResumeError(true);
      } finally {
        reading = false;
        // A second return may follow a server change that the first GET missed.
        if (requestedWhileReading && !controller.signal.aborted) {
          requestedWhileReading = false;
          schedule();
        }
      }
    }

    function schedule() {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void checkForUpdates(), 120);
    }
    function visibility() {
      if (document.visibilityState === 'hidden') {
        hidden = true;
        window.clearTimeout(timer);
      } else if (hidden && document.visibilityState === 'visible') {
        hidden = false;
        schedule();
      }
    }
    function pageShown(event: PageTransitionEvent) { if (event.persisted) schedule(); }
    retryResume.current = schedule;
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pageshow', pageShown);
    window.addEventListener('online', schedule);
    return () => {
      retryResume.current = null;
      window.clearTimeout(timer);
      controller.abort();
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('pageshow', pageShown);
      window.removeEventListener('online', schedule);
    };
  }, [reviewOrigin, accountUser, scopedUserId, currentSeasonId, syncStatus, busy, checkingReview, reviewSending, pendingReview]);

  const releaseReviewDraft = useCallback(() => {
    const observed = draftRef.current;
    if (!observed) return;
    replaceReviewDraft(observed, observed, null);
    draftRef.current = null;
  }, []);

  function editReview(change: Partial<Pick<ReviewDraft, 'answer' | 'rating' | 'revealed' | 'hintUsed'>>) {
    if (pendingReview || checkingReview || reviewSending || readOnly || !activeReview || !reviewScope) return;
    if (change.answer !== undefined && reviewRevealed) return;
    const draft: ReviewDraft = {
      ...reviewScope, taskId: activeReview.taskId, dueAt: activeReview.dueAt, historyCount: activeReview.history.length,
      answer: reviewAnswer, revealed: reviewRevealed, hintUsed: reviewHintUsed, rating: reviewRating, ...change,
    };
    // A rating before typing and an empty edit still belong to the chosen card.
    // Only clearing the text in session storage must not change the question.
    setSelectedReview(activeReview);
    setReviewAnswer(draft.answer);
    setReviewRevealed(draft.revealed);
    setReviewHintUsed(draft.hintUsed);
    setReviewRating(draft.rating);
    try {
      // Persist in the input event, before pagehide or a mobile background suspension.
      const next = draft.answer.length ? draft : null;
      replaceReviewDraft(reviewScope, draftRef.current, next);
      draftRef.current = next;
      setReviewStorageMessage(next ? '草稿暂存在当前标签页，尚未提交。' : '');
    } catch {
      setReviewStorageMessage('无法暂存最新回答。刷新或离开前请先复制。');
    }
  }

  useEffect(() => {
    resetReview();
    draftRef.current = null;
    if (!reviewScope) return;
    let saved: PendingReview | null = null;
    if (reviewScope.userId && reviewScope.seasonId) {
      try { saved = readPendingReview(reviewScope.userId, reviewScope.seasonId); }
      catch {
        setReviewWarning('本机待确认记录不可读。请保留原档案，恢复存储后再试。');
        return;
      }
    }
    try {
      const draft = readReviewDraft(reviewScope);
      if (draft && !saved) {
        draftRef.current = draft;
        const card = currentState.current.reviews.find(item => item.taskId === draft.taskId && item.dueAt === draft.dueAt &&
          item.history.length === draft.historyCount && Date.parse(item.dueAt) <= Date.now());
        setSelectedReview(card);
        setDraftOutdated(!card);
        setReviewAnswer(draft.answer);
        setReviewRevealed(draft.revealed);
        setReviewHintUsed(draft.hintUsed);
        setReviewRating(draft.rating);
        setReviewStorageMessage('已恢复当前标签页的草稿，尚未提交。');
      } else if (draft && saved && saved.intent.taskId === draft.taskId &&
          saved.intent.expectedDueAt === draft.dueAt && saved.intent.expectedHistoryCount === draft.historyCount &&
          saved.intent.answer === draft.answer.trim() && saved.intent.rating === draft.rating && saved.intent.hintUsed === draft.hintUsed) {
        // A crash can occur after writing the durable intent and before clearing this copy.
        replaceReviewDraft(reviewScope, draft, null);
      }
    } catch {
      setReviewStorageMessage('无法核对标签页草稿。刷新或离开前请先复制当前回答。');
    }
    if (!saved || !reviewOrigin) return;
    const controller = new AbortController();
    const current = () => !controller.signal.aborted && serverArchive.current === reviewOrigin;
    const restoredReview = saved;
    const { operationId, intent, userId, seasonId } = restoredReview;
    setPendingReview(saved);
    setReviewAnswer(intent.answer);
    setReviewRevealed(true);
    setReviewHintUsed(intent.hintUsed);
    setReviewRating(intent.rating);
    setCheckingReview(true);
    const checkReceipt = async () => {
      try {
        const response = await accountRequest(userId, `/api/seasons/${seasonId}/reviews/receipts/${operationId}`,
          { signal: requestSignal(10000, controller.signal), cache: 'no-store' });
        if (!current()) return;
        if (response.status === 404) {
          const original = reviewOrigin.confirmed.reviews.find(item => item.taskId === intent.taskId);
          setReviewWarning(original?.dueAt === intent.expectedDueAt && original.history.length === intent.expectedHistoryCount
            ? '上次复习未查到回执，已保留原答案。可以用同一操作号重试。'
            : '未查到这次操作的回执，原答案仍保留。');
          return;
        }
        if (!response.ok) throw new Error();
        const { receipt } = await response.json();
        if (!current()) return;
        if (!matchesReviewReceipt(restoredReview, receipt, reviewOrigin.confirmed.reviews, reviewOrigin.revision)) throw new Error();
        clearPendingReview(userId, seasonId, operationId);
        resetReview();
        flash({ title: '已核对上次复习', body: '该次回答已保存，无需再次提交。', tone: 'success' });
      } catch {
        if (current()) setReviewWarning('暂时无法核对上次复习。请保留原答案，重新载入或用同一操作号重试。');
      } finally {
        if (current()) setCheckingReview(false);
      }
    };
    void checkReceipt();
    return () => controller.abort();
  }, [reviewScope, reviewOrigin, resetReview, flash]);
  const abandonChangedReview = () => {
    if (reviewSending || checkingReview) return;
    try { releaseReviewDraft(); }
    catch { setReviewWarning('无法清除标签页草稿，回答仍保留。'); return; }
    if (pendingReview) {
      try { clearPendingReview(pendingReview.userId, pendingReview.seasonId, pendingReview.operationId); }
      catch { setReviewWarning('未能清除本机记录，回答仍保留。'); return; }
    }
    // Dropping an ordinary draft keeps its question. Only the stale-answer
    // recovery path has no matching card and falls back to the next due item.
    resetReview(activeReview);
  };

  useEffect(() => {
    if (!authLoaded || connection.accounts || state.schedules?.[localDate]) return;
    const schedule = buildDailySchedule(campaign, state.progress, state.reviews, localDate, scheduleAdjustment);
    update(previous => previous.schedules?.[localDate] ? previous : { ...previous, schedules: { ...(previous.schedules ?? {}), [localDate]: schedule } });
  }, [campaign.id, localDate, authLoaded, connection.accounts]);

  const beginTask = async (nextTask: Task, options: { diagnostic?: boolean } = {}) => {
    if (readOnly) {
      setSelectedTaskId(nextTask.id);
      setTab('workspace');
      if (!serverArchive.current?.conflicted)
        flash({ title: '此赛季仅可预览', body: '请在个人主页恢复赛季后继续学习。', tone: 'warning' });
      return;
    }
    const unlocked = isTaskUnlocked(campaign, state.progress, nextTask.id);
    if (!options.diagnostic) setDiagnosticMode(false);
    setSelectedTaskId(nextTask.id);
    setAdaptation(null);
    update(previous => {
      const entered = state.progress[nextTask.id]?.status === 'completed' || !unlocked ? previous : activateTask(previous, nextTask.id);
      return { ...entered, lastTaskId: nextTask.id };
    });
    if (!startedAt) setStartedAt(Date.now() - seconds * 1000);
    setTab('workspace');
    if (!unlocked && state.progress[nextTask.id]?.status !== 'completed') flash({ title: '后续任务预览', body: '查看不改变进度；完成课程前置任务后才可提交结算。', tone: 'warning' });
    const cached = state.content?.[nextTask.id] ?? nextTask.teaching;
    if (!cached && (connection.configured || apiKey) && !busy) {
      const origin = serverArchive.current;
      setBusy('lesson'); setLessonError(''); const controller = new AbortController(); activeRequest.current = controller;
      try {
        const response = await accountRequest(accountUser?.id, '/api/lesson', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ campaignContext: { goal: campaign.goal, level: campaign.level, prerequisites: campaign.prerequisites, desiredArtifact: campaign.desiredArtifact, sourceMaterial: campaign.sourceMaterial }, task: nextTask, taskId: nextTask.id, language: campaign.language ?? 'mixed', revision: (state.contentHistory?.[nextTask.id]?.length ?? 0) + 1, ...clientProvider }), signal: controller.signal });
        const payload = await response.json(); if (!response.ok) throw new Error(payload.error ?? '课程内容生成失败');
        checkActive(controller.signal);
        if (serverArchive.current !== origin || activeRequest.current !== controller) return;
        update(previous => previous.campaign.id === campaign.id ? cacheLesson(previous, nextTask.id, payload.lesson, false) : previous);
      } catch (error) { if(!(error instanceof DOMException&&error.name==='AbortError'))setLessonError(error instanceof Error ? error.message : '内容生成失败，可重试或继续看任务概要。'); }
      finally { if (activeRequest.current === controller) { activeRequest.current=null; setBusy(null); } }
    }
  };

  const restoreSavedGenerationDraft = (saved: SavedGenerationDraft) => {
    if (!accountUser || busy || goalOpen || activationInFlight.current || archiveRequest.current?.signal.aborted ||
        !savedGenerationDrafts.includes(saved)) return;
    const draft = restoreGenerationDraft(saved);
    setExtractedPreferences({});
    setGenerationDraft(draft);
    setGoal(saved.input.goal); setLevel(saved.input.level); setDays(saved.input.days); setDailyMinutes(saved.input.dailyMinutes); setReward(saved.input.desiredArtifact ?? saved.input.ultimateReward); setSourceMaterial(saved.input.sourceMaterial ?? ''); setLanguagePreference(saved.input.language ?? 'mixed');
    setBlueprint(saved.status === 'awaiting-confirmation' && saved.finalCampaign
      ? { campaign: saved.finalCampaign, draft: { id: saved.id, revision: saved.revision } } : null);
    setGenerationMessage(saved.status === 'awaiting-confirmation' ? '课程已完整生成并保存在服务器，等待你确认创建赛季。' : `服务器草稿已恢复 · ${saved.progress?.completedTasks ?? Object.values(draft.stages).flatMap(chains => Object.values(chains)).reduce((sum, tasks) => sum + tasks.length, 0)} 项任务已保存；继续时只会补缺失批次。`); setGoalOpen(true);
  };

  const activateBlueprint = async () => {
    if (!blueprint || busy || activationInFlight.current || activationIssue?.retryable === false) return;
    const { campaign: pendingCampaign, draft: target } = blueprint;
    if (accountUser) {
      const scope = archiveRequest.current;
      const selection = seasonSelectionRevisionRef.current;
      activationInFlight.current = true;
      setActivationIssue(null);
      setActivating(true);
      try {
        const signal = requestSignal(20000, scope?.signal);
        const confirmation = target
          ? { selectionRevision: selection, expectedUserId: accountUser.id, draftRevision: target.revision, campaignId: pendingCampaign.id }
          : { selectionRevision: selection, state: createSeasonState(pendingCampaign) };
        const response = await accountRequest(accountUser?.id, target ? '/api/generation-drafts/' + target.id + '/activate' : '/api/seasons', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(confirmation), signal,
        });
        const payload = await response.json().catch(() => null);
        checkActive(signal);
        if (scope !== archiveRequest.current) return;
        if (!response.ok || !payload) {
          setActivationIssue(activationFailure(!!target, response.status, payload?.code ?? payload?.error));
          return;
        }
        const season = payload.season as { id: string; revision: number; title: string; state: LearningState };
        if (!season?.id || !season.state?.campaign?.stages?.[0]?.tasks?.[0]?.id ||
            (target && season.state.campaign.id !== pendingCampaign.id)) {
          setActivationIssue(activationFailure(!!target, response.status, 'DRAFT_TARGET_MISMATCH'));
          return;
        }
        if (target && (payload.currentSeasonId !== season.id || selection !== seasonSelectionRevisionRef.current)) {
          setSavedGenerationDrafts(previous => previous.filter(item => item.id !== target.id));
          setBlueprint(null); setGenerationDraft(null); setGoalOpen(false);
          setSaveError('这份课程已创建，当前赛季已在其他设备变更。请刷新档案后选择要继续的赛季。');
          return;
        }
        seasonSelectionRevisionRef.current = Number(payload.selectionRevision ?? seasonSelectionRevisionRef.current); setSeasonSelectionRevision(seasonSelectionRevisionRef.current); setCurrentSeasonId(season.id);
        serverArchive.current = { id: season.id, revision: season.revision, userId: accountUser.id, confirmed: season.state, lifecycleStatus: 'active' }; serverHydrated.current = true; setSyncStatus('saved');
        setServerSeasons(previous => [season, ...previous.filter(item => item.id !== season.id)]); setState(season.state); setSelectedTaskId(season.state.campaign.stages[0].tasks[0].id);
        setGoalOpen(false); setSettingsOpen(false); setBlueprint(null); setGenerationDraft(null); setSavedGenerationDrafts(previous => previous.filter(item => item.id !== target?.id)); setStartedAt(null); setSeconds(0); setTab('missions');
        flash({ title: '独立学习赛季已部署', body: `${season.state.campaign.title} 已保存到你的服务器档案。`, tone: 'success' });
      } catch (error) {
        if (!scope?.signal.aborted && scope === archiveRequest.current)
          setActivationIssue(activationFailure(!!target, error instanceof AccountChangedError ? 401 : undefined));
      }
      finally { activationInFlight.current = false; setActivating(false); }
      return;
    }
    if (target) return;
    const next = switchCampaign(state, pendingCampaign);
    update(next); try { localStorage.removeItem('ninegrid.curriculum-draft.v4.guest'); } catch { /* The confirmed course remains active even if cleanup is unavailable. */ } setGenerationDraft(null); setSelectedTaskId(pendingCampaign.stages[0].tasks[0].id); setGoalOpen(false); setSettingsOpen(false); setBlueprint(null); setStartedAt(null); setSeconds(0); setTab('missions');
    flash({ title: '蓝图已确认 · 新赛季部署', body: `${pendingCampaign.stages.length} 个阶段；旧目标和进度已归档保存。`, tone: 'success' });
  };

  const switchServerSeason = async (id: string): Promise<boolean> => {
    if (!accountUser) return false;
    const sequence=++seasonSwitchSequence.current;
    let controller: AbortController | undefined;
    try {
      if (serverArchive.current && !serverArchive.current.conflicted && serverArchive.current.lifecycleStatus !== 'paused' && serverArchive.current.lifecycleStatus !== 'archived') await putServerArchive(currentState.current);
      if (serverArchive.current?.conflicted) throw new Error('当前赛季有版本冲突，请先导出草稿或加载服务器版本');
      const response = await accountRequest(accountUser?.id, `/api/seasons/${id}`);
      if (!response.ok) throw new Error('无法读取该学习赛季');
      const season = (await response.json() as { season: { id: string; revision: number; state: LearningState; lifecycleStatus?:'active'|'paused'|'archived' } }).season;
      assertServerSeason(season, id);
      if(season.lifecycleStatus==='archived') throw new Error('该赛季已归档，只能在主页查看');
      if(sequence!==seasonSwitchSequence.current) return false;
      const select=async()=>{
        if(sequence!==seasonSwitchSequence.current)return;
        const selected=await accountRequest(accountUser?.id, '/api/seasons/current',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({seasonId:id,revision:seasonSelectionRevisionRef.current})});
        const payload=await selected.json();
        if(!selected.ok) throw new Error(selected.status===409?'另一设备刚切换了当前赛季，请重新载入后再切换。':payload.error??'当前赛季选择未保存');
        seasonSelectionRevisionRef.current=payload.revision; setSeasonSelectionRevision(payload.revision);
      };
      const pending=seasonSelectionQueue.current.then(select); seasonSelectionQueue.current=pending.then(()=>undefined,()=>undefined); await pending;
      if(sequence!==seasonSwitchSequence.current) return false;
      archiveRequest.current?.abort(); activeRequest.current?.abort(); controller = new AbortController(); archiveRequest.current = controller;
      restoreServerSeason(accountUser.id, season);
      setCurrentSeasonId(id);
      setServerSeasons(previous => previous.map(item => item.id === id ? { ...item, ...season } : item));
      setTab('missions');
      setHintLevels({}); setDiagnosticMode(false); setAdaptation(null);
      return true;
    } catch (error) { if (!controller?.signal.aborted && sequence===seasonSwitchSequence.current) setSaveError(`赛季切换失败：${error instanceof Error ? error.message : '网络错误'}；当前内容仍保留。`); return false; }
  };

  const recoverServerArchive = async (choice: 'retry' | 'server') => {
    const archive = serverArchive.current;
    if (!accountUser || !archive) return;
    if (choice === 'retry') {
      try { await putServerArchive(currentState.current); if (serverArchive.current === archive) setSaveError(''); }
      catch (error) { setSaveError(`重试未成功，草稿仍保留：${error instanceof Error ? error.message : '网络错误'}`); }
      return;
    }
    try {
      const observed = readPendingDraft(accountUser.id, archive.id);
      const response = await accountRequest(archive.userId, `/api/seasons/${archive.id}`, { cache: 'no-store', signal: requestSignal(15000) });
      if (!response.ok) throw new Error('读取服务器版本失败');
      const season = (await response.json() as { season: { id: string; revision: number; state: LearningState; lifecycleStatus?: 'active'|'paused'|'archived' } }).season;
      if (serverArchive.current !== archive || currentAccountId.current !== archive.userId) return;
      assertServerSeason(season, archive.id, archive.revision);
      if (season.state.campaign.id !== archive.confirmed.campaign.id) throw new Error('课程不匹配');
      discardPendingDraft(accountUser.id, season.id, observed);
      restoreServerSeason(accountUser.id, season);
    } catch (error) { if (serverArchive.current === archive) setSaveError(`服务器版本未载入，草稿仍保留：${error instanceof Error ? error.message : '网络错误'}`); }
  };

  const importLegacyArchives = async () => {
    if (!legacyImportPending) return;
    try {
      const response = await accountRequest(accountUser?.id, '/api/legacy-import', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ archives: legacyImportPending }) });
      const result = await response.json(); if (!response.ok) throw new Error(result.error ?? '旧档迁移失败');
      const list = await accountRequest(accountUser?.id, '/api/seasons'); if (!list.ok) throw new Error('迁移结果无法核对');
      const payload = await list.json() as { seasons: Array<{ id: string; revision: number; title: string; state: LearningState }> };
      if (!payload.seasons.length) throw new Error('服务器未返回可核对的赛季');
        setServerSeasons(payload.seasons); const season = payload.seasons[0];
      serverArchive.current = { id: season.id, revision: season.revision, userId: accountUser!.id, confirmed: season.state, lifecycleStatus: 'active' }; serverHydrated.current = true; setCurrentSeasonId(season.id); setSyncStatus('saved');
      setState(season.state); setSelectedTaskId(season.state.lastTaskId ?? season.state.campaign.stages[0]?.tasks[0]?.id ?? '');
      setLegacyImportPending(null); setSaveError(''); setScopedUserId(accountUser!.id);
      void refreshServerRewards();
      flash({ title: result.duplicate ? '旧档案已迁移过' : '旧档案迁移并核对完成', body: `${payload.seasons.length} 个赛季已在服务器恢复；历史成果保留为自行完成，旧币、道具及 AI 标记未被采信。浏览器原档案仍保留。`, tone: 'success' });
    } catch (error) { setSaveError(`旧档迁移未完成，原档案仍保留：${error instanceof Error ? error.message : '请重试'}`); }
  };

  const startFreshServerSeason = async () => {
    if (!accountUser) return;
    try {
      const response = await accountRequest(accountUser?.id, '/api/seasons', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ state: createSeasonState(NUMPY_DEMO_CAMPAIGN), selectionRevision: seasonSelectionRevisionRef.current }) });
      const payload = await response.json(); if (!response.ok) throw new Error(payload.error ?? '创建新赛季失败');
      const season = payload.season as { id: string; revision: number; title: string; state: LearningState };
      seasonSelectionRevisionRef.current = Number(payload.selectionRevision ?? seasonSelectionRevisionRef.current); setSeasonSelectionRevision(seasonSelectionRevisionRef.current); setCurrentSeasonId(season.id);
      serverArchive.current = { id: season.id, revision: season.revision, userId: accountUser.id, confirmed: season.state, lifecycleStatus: 'active' }; serverHydrated.current = true; setSyncStatus('saved');
      setServerSeasons([season]); setState(season.state); setSelectedTaskId(season.state.campaign.stages[0].tasks[0].id);
      setLegacyImportPending(null); setSaveError(''); setScopedUserId(accountUser.id); void refreshServerRewards();
    } catch (error) { setSaveError(`新赛季未创建，旧档案仍保留：${error instanceof Error ? error.message : '请求失败'}`); }
  };

  const runGeneration = async () => {
    if (busy || activeRequest.current || activationInFlight.current) return;
    if (goal.trim().length < 12) { flash({ title: '行动目标还不够具体', body: '写明想达成什么，以及最终要交付什么。', tone: 'warning' }); return; }
    if (sourceMaterial.length > 20_000) { setGenerationMessage(`材料共 ${sourceMaterial.length} 字符，当前上限 20000。请手动选择并保留需要使用的页码或段落范围；系统不会静默截断。`); return; }
    const budget = planCurriculumBudget({ days, dailyMinutes });
    if (!budget.feasible) { setGenerationMessage(budget.suggestion ?? budget.rationale); return; }
    setBlueprint(null);
    setBusy('generate'); setGenerationMessage('准备课程总纲…');
    const controller = new AbortController();
    activeRequest.current = controller;
    const scope = accountUser ? archiveRequest.current : null;
    const currentAccount = () => !scope || (archiveRequest.current === scope && !scope.signal.aborted);
    const abort = () => controller.abort();
    scope?.signal.addEventListener('abort', abort, { once: true });
    const ensureCurrent = () => {
      if (!currentAccount() || activeRequest.current !== controller) throw new DOMException('请求已取消', 'AbortError');
      checkActive(controller.signal);
    };
    const timeout = window.setTimeout(() => controller.abort(new DOMException('生成超时', 'TimeoutError')), 15 * 60 * 1000);
    let recoverableDraft: GenerationDraft | undefined;
    let revisionConflict = false;
    try {
      ensureCurrent();
      const input = generationInput({
        goal: goal.trim(), level: level.trim(), days, dailyMinutes,
        ultimateReward: reward.trim() || '完成一项真实可用的成果', desiredArtifact: reward.trim() || undefined,
        language: languagePreference, sourceMaterial: sourceMaterial || undefined,
      }, generationDraft?.input);
      const storageKey = `ninegrid.curriculum-draft.v4.${accountUser?.id ?? 'guest'}`;
      const sameInput = (candidate: GoalInput) => sameGenerationInput(candidate, input);
      let draft = generationDraft && sameInput(generationDraft.input) ? structuredClone(generationDraft) : null;
      if (accountUser) {
        const response = await accountRequest(accountUser?.id, '/api/generation-drafts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ input, rulesVersion: 4, draftId: draft?.id, expectedUserId: accountUser.id }), signal: controller.signal });
        const payload = await response.json();
        ensureCurrent();
        if (!response.ok) throw new Error(payload.error ?? payload.code ?? '服务器生成草稿无法保存');
        const saved = matchingDraft(payload.draft, input, draft?.id, draft?.revision);
        draft = restoreGenerationDraft(saved);
        setSavedGenerationDrafts(previous => [saved, ...previous.filter(item => item.id !== saved.id)]);
      } else if (!draft) {
        try { const saved = localStorage.getItem(storageKey); if (saved) { const parsed = JSON.parse(saved) as GenerationDraft; if (sameInput(parsed.input)) draft = parsed; } } catch { /* Local draft remains optional for guest-only runs. */ }
        if (!draft) draft = { input, stages: {}, status: 'pending' };
        setGenerationDraft(draft);
        try { localStorage.setItem(storageKey, JSON.stringify(draft)); } catch { throw new Error('本机草稿空间不足；请清理浏览器存储后再开始生成。'); }
      }
      const persistLocal = (next: GenerationDraft) => { draft = next; recoverableDraft = next; setGenerationDraft(next); if (!accountUser) try { localStorage.setItem(storageKey, JSON.stringify(next)); } catch { setGenerationMessage('本机草稿空间不足；本轮生成无法可靠续接。请释放浏览器存储空间后重试。'); throw new Error('本机生成草稿保存失败'); } };
      const persistServer = async (body: Record<string, unknown>) => {
        if (!accountUser || !draft?.id) return;
        ensureCurrent();
        const response = await accountRequest(accountUser?.id, `/api/generation-drafts/${draft.id}`, {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' }, signal: controller.signal,
          body: JSON.stringify({ ...body, revision: draft.revision, expectedUserId: accountUser.id }),
        });
        const payload = await response.json();
        ensureCurrent();
        if (!response.ok && response.status === 409 && payload.code === 'DRAFT_REVISION_CONFLICT') {
          revisionConflict = true;
          setGenerationMessage('草稿已在另一设备更新。请重新读取后继续。');
          const latestResponse = await accountRequest(accountUser?.id, '/api/generation-drafts', {
            signal: controller.signal, cache: 'no-store',
          });
          if (latestResponse.ok) {
            const latestPayload = await latestResponse.json() as { drafts: SavedGenerationDraft[] };
            ensureCurrent();
            const items = draftList(latestPayload.drafts);
            const latest = items.find(item => item.id === draft?.id);
            setSavedGenerationDrafts(items);
            if (latest) {
              matchingDraft(latest, input, draft.id, draft.revision);
              draft = restoreGenerationDraft(latest); recoverableDraft = draft; setGenerationDraft(draft);
              setBlueprint(latest.status === 'awaiting-confirmation' && latest.finalCampaign
                ? { campaign: latest.finalCampaign, draft: { id: latest.id, revision: latest.revision } } : null);
              setGenerationMessage(latest.status === 'awaiting-confirmation' ? '另一设备已完成此课程；已重新读取服务器版本，请检查后确认创建赛季。' : '检测到另一设备更新了草稿；服务器最新版本已重新读取。本轮未覆盖对方内容，点击继续即可从最新批次恢复。');
            }
          }
          throw new Error('草稿版本冲突：已重新读取服务器版本，本轮更新未覆盖另一设备的修改。');
        }
        if (!response.ok) throw new Error(payload.error ?? payload.code ?? '服务器生成草稿保存失败');
        const saved = matchingDraft(payload.draft, input, draft.id, (draft.revision ?? 0) + 1);
        draft = restoreGenerationDraft(saved); recoverableDraft = draft; setGenerationDraft(draft); setSavedGenerationDrafts(previous => [saved, ...previous.filter(item => item.id !== saved.id)]);
      };
      if (draft) recoverableDraft = draft;
      const headers = { 'Content-Type': 'application/json' };
      const provider = clientProvider;
      if (!draft) throw new Error('生成草稿初始化失败');
      if (draft.finalCampaign && draft.status === 'awaiting-confirmation') {
        setBlueprint({ campaign: draft.finalCampaign, draft: draft.id && draft.revision ? { id: draft.id, revision: draft.revision } : undefined });
        setGenerationMessage('完整课程已从保存草稿恢复，等待你确认创建赛季。'); return;
      }
      let callsMade = 0;
      const requestGeneration = (path: string, body: unknown) => requestGenerationBatch(async () => {
        ensureCurrent();
        if (callsMade >= 40) throw new Error('本轮已发出 40 次课程编排请求，请稍后继续未完成批次');
        callsMade++;
        return accountRequest(accountUser?.id, path, {
          method: 'POST', headers,
          body: JSON.stringify(body), signal: controller.signal,
        });
      }, controller.signal, seconds => setGenerationMessage(`模型请求暂时受限。${seconds} 秒后重试一次，可随时取消。`));
      if (!draft.outline) {
        await persistServer({ status: 'generating', progress: { completedTasks: 0, totalTasks: 0 } });
        const payload = await requestGeneration('/api/generation/outline', { input, ...provider });
        const nextOutline = payload.outline as CurriculumOutline;
        draft = { ...draft, input, outline: nextOutline, stages: {}, status: 'partial' }; persistLocal(draft);
        await persistServer({ status: 'partial', outline: nextOutline, progress: { completedTasks: 0, totalTasks: nextOutline.stages.flatMap(stage => [...stage.mainline, ...stage.branches.flatMap(branch => branch.tasks)]).length } });
      }
      const outline = draft.outline!;
      const plannedTasks = outline.stages.flatMap(stage => [...stage.mainline, ...stage.branches.flatMap(branch => branch.tasks)]);
      const totalBatches = outline.stages.reduce((sum, stage) => sum + Math.ceil(stage.mainline.length / 5) + stage.branches.reduce((branches, branch) => branches + Math.ceil(branch.tasks.length / 5), 0), 0);
      const completedTasks = () => Object.values(draft!.stages).flatMap(chains => Object.values(chains)).reduce((sum, tasks) => sum + tasks.length, 0);
      const completedBatches = () => Object.values(draft!.stages).flatMap(chains => Object.values(chains)).reduce((sum, tasks) => sum + Math.ceil(tasks.length / 5), 0);
      if (totalBatches + 2 > 40) throw new Error('本课程需要超过 40 次课程编排请求；请缩小阶段或任务规模后重试。');
      setGenerationMessage(`课程总纲已就绪 · ${completedBatches()}/${totalBatches} 批次，${completedTasks()}/${plannedTasks.length} 项任务已保存`);
      for (const plannedStage of outline.stages) {
        const chains = [{ id: `${plannedStage.id}-main`, title: plannedStage.title, tasks: plannedStage.mainline }, ...plannedStage.branches];
        for (const chain of chains) {
          for (let offset = 0; offset < chain.tasks.length; offset += 5) {
            const chunk = chain.tasks.slice(offset, offset + 5);
            const existing = new Set((draft.stages[plannedStage.id]?.[chain.id] ?? []).map(task => task.id));
            const missing = chunk.filter(task => !existing.has(task.id));
            if (!missing.length) continue;
            setGenerationMessage(`生成 ${plannedStage.title} / ${chain.title} · ${completedBatches()}/${totalBatches} 批次，${completedTasks()}/${plannedTasks.length} 项任务；每轮最多 40 次编排请求。`);
            const batchKey = `${offset}-${missing.map(task => task.id).join('_')}`;
            const payload = await requestGeneration('/api/generation/stage', { input, outline, stageId: plannedStage.id, chainId: chain.id, taskIds: missing.map(task => task.id), ...provider });
            const tasks = payload.tasks as Campaign['stages'][number]['tasks'];
            const mergedTasks: Task[] = [...(draft.stages[plannedStage.id]?.[chain.id] ?? []), ...tasks];
            const mergedById = new Map<string, Task>(mergedTasks.map(task => [task.id, task]));
            draft = { ...draft, stages: { ...draft.stages, [plannedStage.id]: { ...draft.stages[plannedStage.id], [chain.id]: [...mergedById.values()] }, }, status: 'partial' };
            persistLocal(draft);
            await persistServer({ status: 'partial', batch: { stageId: plannedStage.id, chainId: chain.id, batchKey, tasks }, progress: { completedTasks: completedTasks(), totalTasks: plannedTasks.length, stageTitle: plannedStage.title, chainTitle: chain.title } });
          }
        }
      }
      const finalizePayload = await requestGeneration('/api/generation/finalize', { input, outline, stages: outline.stages.map(stage => ({ id: stage.id, tasks: [{ id: `${stage.id}-main`, tasks: stage.mainline }, ...stage.branches].flatMap(chain => draft!.stages[stage.id][chain.id]) })) });
      const payload = finalizePayload;
      const checked = campaignSchema.safeParse((payload as { campaign: Campaign }).campaign);
      if (!checked.success) throw new Error('服务端返回的课程未通过浏览器端 Schema 校验');
      const newCampaign = checked.data;
      draft = { ...draft, finalCampaign: newCampaign, status: 'awaiting-confirmation' }; persistLocal(draft); await persistServer({ status: 'awaiting-confirmation', finalCampaign: newCampaign, progress: { completedTasks: plannedTasks.length, totalTasks: plannedTasks.length } });
      const committed = recoverableDraft;
      if (accountUser && (!committed?.id || !committed.revision || committed.finalCampaign?.id !== newCampaign.id))
        throw new Error('课程保存结果与预览不一致，请重新读取草稿。');
      setBlueprint({ campaign: newCampaign, draft: committed?.id && committed.revision
        ? { id: committed.id, revision: committed.revision } : undefined });
      flash({ title: '课程蓝图已生成，等待确认', body: `${newCampaign.stages.length} 个阶段，${newCampaign.stages.reduce((n, stage) => n + stage.tasks.length, 0)} 个课程任务。确认后才会替换当前行动线。`, tone: 'success' });
      setGenerationMessage(`${newCampaign.stages.length} 个阶段的主线与支线均通过 Schema、依赖及预算校验；完整蓝图已保存，等待确认创建赛季。`);
    } catch (error) {
      if (!currentAccount() || activeRequest.current !== controller) return;
      const aborted = controller.signal.aborted
        ? controller.signal.reason?.name !== 'TimeoutError'
        : error instanceof DOMException && error.name === 'AbortError';
      const message = aborted ? '生成已取消' : error instanceof Error ? error.message : '连接 DeepSeek 时发生未知错误。';
      if (recoverableDraft?.id && accountUser && !revisionConflict) {
        const code = aborted ? 'CANCELLED' : (error as Error & { code?: string })?.code ?? 'GENERATION_FAILED';
        const failed = recoverableDraft;
        void accountRequest(accountUser?.id, `/api/generation-drafts/${failed.id}`, {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' }, signal: requestSignal(8000, scope?.signal),
          body: JSON.stringify({ status: aborted ? 'cancelled' : 'failed', failure: { code, message },
            revision: failed.revision, expectedUserId: accountUser.id }),
        }).then(async response => {
          if (!response.ok) return;
          const payload = await response.json();
          if (!currentAccount()) return;
          const saved = matchingDraft(payload.draft, failed.input, failed.id, (failed.revision ?? 0) + 1);
          setSavedGenerationDrafts(previous => previous.map(item =>
            item.id === saved.id && item.revision < saved.revision ? saved : item));
        }).catch(() => undefined);
      }
      if (!revisionConflict) setGenerationMessage(`生成中断：${message}。已完成阶段保留，点击“继续/重试”只补失败部分。`);
      flash({ title: message, body: '当前赛季和进度已保留；已通过校验的批次保留，可从失败位置继续。', tone: 'warning' });
    } finally {
      window.clearTimeout(timeout);
      scope?.signal.removeEventListener('abort', abort);
      if (activeRequest.current === controller) { activeRequest.current = null; setBusy(null); }
    }
  };

  const openGoal = () => { setBlueprint(null); setGoalOpen(true); };
  const handleGoalText = (value: string) => {
    setGoal(value); const extracted = extractGoalPreferences(value); setExtractedPreferences(extracted);
    if (extracted.days) setDays(extracted.days);
    if (extracted.dailyMinutes) setDailyMinutes(extracted.dailyMinutes);
    if (extracted.language) setLanguagePreference(extracted.language);
  };
  const loadNumpyBlueprint = () => { setBlueprint({ campaign: NUMPY_DEMO_CAMPAIGN }); setGoalOpen(true); setGoal(NUMPY_DEMO_CAMPAIGN.goal); setLevel(NUMPY_DEMO_CAMPAIGN.level); setDays(NUMPY_DEMO_CAMPAIGN.days); setDailyMinutes(NUMPY_DEMO_CAMPAIGN.dailyMinutes); setReward(NUMPY_DEMO_CAMPAIGN.ultimateReward); };

  const adjustToday = (adjustment: 'half' | 'more' | 'skip-known' | 'too-hard') => {
    if (readOnly) return;
    setScheduleAdjustment(adjustment); setScheduleError('');
    if (adjustment === 'skip-known') {
      flash({ title: '先做一个简短诊断', body: '写下当前任务的闭卷预测，再对照验收线索判断是否掌握。诊断不会绕过课程前置或自动发放奖励。', tone: 'warning' });
      const focus = readyTasks.find(item => (item.track ?? 'main') === 'main') ?? readyTasks[0];
      if (focus) { setDiagnosticMode(true); void beginTask(focus, { diagnostic: true }); }
    } else setDiagnosticMode(false);
    if (adjustment === 'too-hard') {
      const focus = readyTasks.find(item => (item.track ?? 'main') === 'main');
      if (focus) flash({ title: '安排补强与拆分', body: `先从「${focus.title}」的讲解与示例开始；核验未通过时会保留补练建议。`, tone: 'warning' });
    }
    try {
      const schedule = buildDailySchedule(campaign, state.progress, state.reviews, localDate, adjustment);
      update(previous => ({ ...previous, schedules: { ...(previous.schedules ?? {}), [localDate]: { ...schedule, revision: (previous.schedules?.[localDate]?.revision ?? 0) + 1 } }, dailyAdjustments: { ...(previous.dailyAdjustments ?? {}), [localDate]: adjustment } }));
    } catch (error) { setScheduleError(error instanceof Error ? error.message : '今天的节目表调整失败'); }
  };
  const scheduleVideo = (video: VerifiedVideo, replace = false) => {
    if (readOnly) return;
    try {
      const next = addVideoToSchedule(currentState.current, localDate, task.id, video, replace);
      if (next === currentState.current) return;
      update(next);
      flash({ title: replace ? '视频已替换本任务讲解' : '视频已加入今日节目表', body: `${Math.ceil(video.durationSeconds / 60)} 分钟计入全天总预算；观看后仍需完成主动回忆或独立练习。`, tone: 'success' });
    } catch (error) { flash({ title: '没有加入视频', body: error instanceof Error ? error.message : '视频与今日预算不匹配。', tone: 'warning' }); }
  };

  const requestAiSchedule = async () => {
    if (readOnly) return;
    if (!connection.configured && !apiKey) { setScheduleError('需要 DeepSeek API Key；当前先使用按预算本地编排的节目表。'); return; }
    if (busy) return;
    const origin = serverArchive.current;
    setBusy('schedule'); setScheduleError(''); const controller = new AbortController(); activeRequest.current = controller;
    try {
      const budgetMinutes = getDailyBudgetMinutes(state, localDate);
      const due = state.reviews.filter(item => Date.parse(item.dueAt) <= Date.now()).slice(0, 12);
      const compactTask = (item: Task) => ({ id: item.id, title: item.title, brief: item.brief.slice(0, 500), minutes: item.minutes, track: item.track ?? 'main', chainId: item.chainId, prerequisites: item.prerequisites?.slice(0, 8), recallQuestion: item.recallQuestion?.slice(0, 400), deliverable: item.acceptance.slice(0, 400) });
      const eligible = readyTasks.slice(0, 12);
      const response = await accountRequest(accountUser?.id, '/api/schedule', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ context: { campaign: { id: campaign.id, title: campaign.title, goal: campaign.goal, dailyMinutes: campaign.dailyMinutes }, eligibleTasks: eligible.map(compactTask), completedTaskCount: doneMissions, dueReviews: due.map(card => ({ taskId: card.taskId, dueAt: card.dueAt, repetitions: card.repetitions, recallQuestion: allTasks.find(item => item.id === card.taskId)?.recallQuestion?.slice(0, 400) ?? '' })) }, minutes: budgetMinutes, date: localDate, adjustment: state.dailyAdjustments?.[localDate] ?? scheduleAdjustment, ...clientProvider }), signal: controller.signal });
      const payload = await response.json(); if (!response.ok) throw new Error(payload.error ?? 'AI 节目表生成失败');
      checkActive(controller.signal);
      if (serverArchive.current !== origin || activeRequest.current !== controller ||
          currentState.current.campaign.id !== campaign.id) return;
      const schedule = payload.schedule;
      if (schedule.totalMinutes > budgetMinutes || schedule.items.some((item: { kind: string }) => item.kind === 'video')) throw new Error('AI 节目表超出预算或包含未经检索核验的视频，请保留本地节目表');
      update(previous => ({ ...previous, schedules: { ...(previous.schedules ?? {}), [localDate]: schedule } }));
    } catch (error) { if (!(error instanceof DOMException && error.name === 'AbortError')) setScheduleError(error instanceof Error ? error.message : 'AI 编排失败；仍可用本地节目表。'); }
    finally { if (activeRequest.current === controller) { activeRequest.current = null; setBusy(null); } }
  };

  const selfEvaluate = () => {
    if (readOnly) return;
    if (!task || !taskProgress || taskProgress.evidence.trim().length < 20) {
      flash({ title: '还没到撤离条件', body: '先提交至少 20 个字的过程、答案或作品路径，说明你做了什么、结果如何。', tone: 'warning' }); return;
    }
    update(markSelfChecked(state, task.id));
    update(previous => recordAttempt(previous, task.id, { answer: taskProgress.evidence, hintLevelsUsed: hintLevels[task.id] ?? 0, verification: 'self', passed: false, errorType: hintLevels[task.id] ? 'hint-dependence' : 'none', feedback: '记录为自行完成；这不是 AI 掌握度评分。' }));
    flash({ title: '自我检查已记录', body: '这只是自行完成记录，不会显示成 100 分掌握；需要时可以再请求 AI 核验。', tone: 'success' });
  };

  const evaluateWithAI = async () => {
    if (readOnly) return;
    if (!task || !taskProgress || taskProgress.evidence.trim().length < 20) {
      flash({ title: '请先提交可供核验的情报', body: '写下至少 20 个字的答案或作品记录，AI 会依据课程验收标准核对。', tone: 'warning' }); return;
    }
    const targetTask = task;
    const targetId = task.id;
    const originalEvidence = taskProgress.evidence;
    const supplementalEvidence = taskProgress.supplementalEvidence ?? '';
    const evidence = assessmentEvidence(taskProgress);
    if (needsReasoning(task, evidence)) {
      flash({ title: '请补充推理依据', body: reasoningRequired.error, tone: 'warning' });
      return;
    }
    const submitted = currentState.current;
    const archiveAtStart = serverArchive.current;
    setBusy('evaluate');
    const controller = new AbortController();
    activeRequest.current = controller;
    try {
      const run = async (archive?: NonNullable<typeof serverArchive.current>) => {
        if (accountUser && archive) await writeServerArchive(archive, submitted);
        const response = await accountRequest(accountUser?.id, '/api/evaluate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ task: targetTask, evidence, verificationSource: 'ai', ...(accountUser && archive ? { seasonId: archive.id, taskId: targetId } : {}), ...clientProvider }), signal: controller.signal });
        const payload = await response.json();
        if (!response.ok && payload.code === reasoningRequired.code) {
          flash({ title: '请补充推理依据', body: reasoningRequired.error, tone: 'warning' });
          return;
        }
        if (!response.ok) throw new Error(payload.error || 'AI 校准失败');
        if (accountUser && archive && serverArchive.current === archive && payload.revision) archive.revision = payload.revision;
        return payload;
      };
      const payload = accountUser ? await queueServerRequest(archive => run(archive)) : await run();
      if (!payload) return;
      if (payload.verification !== 'ai') throw new Error('服务端未返回可验证的 AI 验收来源');
      const result = payload.evaluation;
      const current = currentState.current;
      if (current.campaign.id === submitted.campaign.id && current.progress[targetId]?.evidence === originalEvidence && (current.progress[targetId]?.supplementalEvidence ?? '') === supplementalEvidence) {
        const evaluated = recordAttempt(setEvaluation(current, targetId, result, 'ai'), targetId, { answer: evidence, hintLevelsUsed: hintLevels[targetId] ?? 0, verification: 'ai', passed: result.passed, score: result.score, errorType: result.passed ? 'none' : result.gaps.length ? 'concept' : 'operation', feedback: result.feedback });
        if (serverArchive.current !== archiveAtStart) return;
        update(evaluated);
        if (accountUser && serverArchive.current === archiveAtStart && archiveAtStart) savePendingDraft({ userId: archiveAtStart.userId, seasonId: archiveAtStart.id, revision: archiveAtStart.revision, state: evaluated, updatedAt: new Date().toISOString() });
      }
      if (serverArchive.current !== archiveAtStart || currentState.current.campaign.id !== submitted.campaign.id) return;
      if (currentState.current.progress[targetId]?.evidence !== originalEvidence || (currentState.current.progress[targetId]?.supplementalEvidence ?? '') !== supplementalEvidence) { flash({ title: '答案已在核验期间更改', body: '为避免旧结果覆盖新答案，请重新提交当前内容。', tone: 'warning' }); return; }
      flash({ title: result.passed ? 'AI 已确认任务掌握' : '发现几个待补线索', body: result.feedback, tone: result.passed ? 'success' : 'warning' });
      if (!result.passed && (connection.configured || apiKey)) {
        try {
          const compactTask = (item: Task) => ({ id: item.id, title: item.title, brief: item.brief.slice(0, 500), minutes: item.minutes, track: item.track ?? 'main', prerequisites: item.prerequisites?.slice(0, 8), recallQuestion: item.recallQuestion?.slice(0, 400), acceptance: item.acceptance.slice(0, 400) });
          const candidates = readyTasks.filter(item => item.id !== task.id).slice(0, 10);
          const recentAttempts = (currentState.current.attempts?.[task.id] ?? []).slice(-5).map(attempt => ({ verification: attempt.verification, passed: attempt.passed, score: attempt.score, errorType: attempt.errorType, feedback: attempt.feedback.slice(0, 300) }));
          const response = await accountRequest(accountUser?.id, '/api/adapt', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ context: { campaign: { id: campaign.id, title: campaign.title, goal: campaign.goal, dailyMinutes: campaign.dailyMinutes }, currentTask: compactTask(task), availableTasks: [task, ...candidates].map(compactTask) }, currentTaskId: task.id, evidence: evidence.slice(-4000), history: recentAttempts, remainingMinutes: Math.max(1, campaign.dailyMinutes - dailyPlan.totalMinutes), ...clientProvider }), signal: controller.signal });
          const payload = await response.json();
          checkActive(controller.signal);
          if (serverArchive.current === archiveAtStart && activeRequest.current === controller &&
              currentState.current.campaign.id === submitted.campaign.id && response.ok && payload.recommendation) {
            setAdaptation(payload.recommendation);
          }
        } catch { /* Keep the evaluation feedback usable if adaptation is temporarily unavailable. */ }
      }
    } catch (error) { if (!(error instanceof DOMException && error.name === 'AbortError')) flash({ title: error instanceof Error ? error.message : 'AI 校准失败', body: '检查 API Key 与网络连接后重试。', tone: 'warning' }); }
    finally { if (activeRequest.current === controller) { activeRequest.current = null; setBusy(null); } }
  };

  // Only the canonical result is acknowledged. Later edits still need a separate save.
  const applySettlement = (archive: NonNullable<typeof serverArchive.current>, canonical: LearningState, submitted: LearningState) => {
    const current = currentState.current;
    const unchanged = current === submitted || JSON.stringify(current) === JSON.stringify(submitted);
    const next = unchanged ? canonical : reconcileServerState(canonical, submitted, current);
    archive.confirmed = canonical;
    currentState.current = next;
    setState(next);
    setSyncStatus(unchanged ? 'saved' : 'saving');
    try {
      clearPendingDraft(archive.userId, archive.id, submitted);
      if (!unchanged) savePendingDraft({ userId: archive.userId, seasonId: archive.id, revision: archive.revision,
        state: next, updatedAt: new Date().toISOString() });
    } catch { setSaveError('服务器已结算，本机辅助缓存暂不可写。'); }
  };

  const settleTask = async (diagnostic?: LearningState) => {
    if (settlementInFlight.current) return;
    if (readOnly) { setSaveError('此赛季只读，请在个人主页恢复后继续。'); return; }
    const progress = diagnostic?.progress[task.id] ?? taskProgress;
    if (!diagnostic && task && progress?.evaluationSource === 'ai' && progress.evaluation?.passed
        && needsReasoning(task, assessmentEvidence(progress))) {
      flash({ title: '请补充推理依据', body: reasoningRequired.error, tone: 'warning' });
      return;
    }
    if (!task || !progress || (!progress.selfChecked && !(progress.evaluationSource === 'ai' && progress.evaluation?.passed))) { flash({ title: '还没有可结算的检查记录', body: '先自行核对目标和证据，或提交给 AI 验收。', tone: 'warning' }); return; }
    settlementInFlight.current = true;
    const targetId = task.id; const submitted = diagnostic ?? currentState.current;
    const origin = serverArchive.current;
    const recorded = () => {
      setDiagnosticMode(false);
      setTab('today');
      flash({ title: '诊断通过 · 已记录掌握', body: '回答与自行完成记录已保存，不授予 AI 验证或高价值道具。', tone: 'success' });
    };
    setBusy('settle');
    try {
      const verification = !diagnostic && progress.evaluationSource === 'ai' && progress.evaluation?.passed ? 'ai' : 'self';
      if (accountUser) {
        const outcome = await queueServerRequest(async archive => {
          await writeServerArchive(archive, submitted);
          if (serverArchive.current !== archive) throw new DOMException('赛季已切换', 'AbortError');
          const baseline = archive.confirmed;
          const response = await accountRequest(archive.userId, `/api/seasons/${archive.id}/settle`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ revision: archive.revision, taskId: targetId, verification }),
            signal: requestSignal(20000),
          });
          const payload = await response.json();
          if (serverArchive.current !== archive) throw new DOMException('赛季已切换', 'AbortError');
          if (!response.ok) {
            if (response.status === 409) {
              archive.conflicted = true;
              setSyncStatus('conflict');
              setSaveError('任务结算前档案已变化，请核对服务器版本。');
            }
            throw new Error('证据已保存，任务完成状态待确认。请重新载入核对。');
          }
          if (payload.season?.id !== archive.id || payload.season.state?.progress?.[targetId]?.status !== 'completed' ||
              payload.season.state.campaign?.id !== baseline.campaign.id ||
              payload.season.state.progress[targetId].evidence !== submitted.progress[targetId].evidence ||
              !learningStateSchema.safeParse(payload.season.state).success ||
              !Array.isArray(payload.rewards) || typeof payload.alreadyCompleted !== 'boolean' ||
              payload.season.revision !== archive.revision + (payload.alreadyCompleted ? 0 : 1))
            throw new Error('任务结算回执无法核对，请重新载入。');
          archive.revision = payload.season.revision;
          applySettlement(archive, payload.season.state, baseline);
          return { rewards: payload.rewards as Array<{ reward: { xp: number; coins: number; items: Array<{ name: string }> } }>, alreadyCompleted: payload.alreadyCompleted as boolean };
        });
        if (serverArchive.current !== origin) return;
        void refreshServerRewards();
        if (diagnostic) { recorded(); return; }
        const xp = outcome.rewards.reduce((sum, entry) => sum + entry.reward.xp, 0);
        const coins = outcome.rewards.reduce((sum, entry) => sum + entry.reward.coins, 0);
        const items = outcome.rewards.flatMap(entry => entry.reward.items.map(item => item.name));
        flash({ title: outcome.alreadyCompleted ? '任务已结算过，奖励不会重复发放' : '成果已由服务器归档', body: `本次新获得 +${xp} XP · +${formatHafverCoins(coins)} 哈弗币${items.length ? ` · 收藏 ${items.join('、')}` : ''}。自行完成与 AI 验证分开记录；物品已进入仓库。`, tone: 'success' });
        return;
      }
      const next = completeTask(submitted, targetId, verification);
      const newlyCompleted = next.progress[task.id]?.status === 'completed' && progress.status !== 'completed';
      saveGuestResult(next);
      update(next);
      if (diagnostic) { recorded(); return; }
      if (newlyCompleted) {
        const entry = next.rewardLedger?.find(item => item.taskId === task.id && item.kind === 'mission');
        flash({ title: '成果已归档 · 奖励入账', body: `+${entry?.reward.xp ?? task.xp} XP · +${formatHafverCoins(entry?.reward.coins ?? 0)} 哈弗币${entry?.reward.items.length ? ` · ${entry.reward.items.map(item => item.name).join('、')}` : ''}。${verification === 'ai' ? 'AI 核验来源已保存。' : '自行完成与 AI 验证分开记录。'}`, tone: 'success' });
      }
    } catch (error) { if (serverArchive.current !== origin) return; flash({ title: '行动未能结算', body: error instanceof Error ? error.message : '请重新检查前置任务与证据。', tone: 'warning' }); }
    finally { settlementInFlight.current = false; setBusy(null); }
  };

  const saveNote = (value: string) => {
    if (readOnly) return;
    if (!task) return;
    setNote(value);
    update(previous => ({ ...previous, notes: { ...previous.notes, [task.id]: value } }));
  };

  const importBackup = async (event: React.ChangeEvent<HTMLInputElement>) => {
    if (accountUser) { setSaveError('登录模式下不能用本机备份覆盖服务器赛季。'); return; }
    const file = event.target.files?.[0]; if (!file) return;
    try {
      const restored = importState(await file.text()); update(restored); setAllowOverwrite(true); setSaveError(''); setSelectedTaskId(restored.lastTaskId ?? restored.campaign.stages[0]?.tasks[0]?.id ?? '');
      flash({ title: '行动记录已安全还原', body: '所有字段已经过结构和依赖关系校验。', tone: 'success' });
    } catch (error) { flash({ title: '备份文件无法读取', body: error instanceof Error ? error.message : '文件结构无效。', tone: 'warning' }); }
    finally { event.target.value = ''; }
  };

  const completeReview = async (card: ReviewCard) => {
    if (settlementInFlight.current || checkingReview || !reviewRevealed || readOnly) return;
    if (!activeReview || card !== activeReview || Date.parse(card.dueAt) > Date.now()) return;
    const answer = reviewAnswer.trim();
    if (answer.length < 8 || answer.length > 10000) {
      flash({ title: '请检查回忆答案', body: '答案需要 8 至 10000 个字符。', tone: 'warning' });
      return;
    }
    const submitted = currentState.current;
    const origin = serverArchive.current;
    const intent = { taskId: card.taskId, rating: reviewRating, answer, hintUsed: reviewHintUsed,
      expectedDueAt: card.dueAt, expectedHistoryCount: card.history.length };
    settlementInFlight.current = true;
    setReviewSending(true);
    try {
      let note = '';
      if (accountUser) {
        if (!origin || origin.userId !== accountUser.id || origin.id !== currentSeasonId) return;
        const record = pendingReview ?? { userId: accountUser.id, seasonId: origin.id, intent, operationId: createOperationId() };
        if (record.userId !== accountUser.id || record.seasonId !== origin.id || JSON.stringify(record.intent) !== JSON.stringify(intent))
          throw new Error('本机记录与当前题目不一致，请重新载入原答案。');
        try { savePendingReview(record); }
        catch { throw new Error('无法安全保存本次操作或已有待核对的记录。未提交，请复制答案后再试。'); }
        setPendingReview(record);
        // The durable pending operation now owns the answer. Never give a transient
        // draft priority over it, including after losing the server response.
        try { releaseReviewDraft(); setReviewStorageMessage(''); }
        catch { setReviewStorageMessage('回答已存入待核对记录，标签页副本未清除。'); }
        const { operationId } = record;
        const result = await queueServerRequest(async archive => {
          if (archive.conflicted || archive.lifecycleStatus !== 'active') throw new Error('请先核对档案状态，当前答案仍保留。');
          // Flush edits made before the review. Otherwise a review response could silently replace them.
          if (submitted !== archive.confirmed && submitted === currentState.current) await writeServerArchive(archive, submitted);
          const baseline = archive.confirmed;
          const response = await accountRequest(archive.userId, `/api/seasons/${archive.id}/reviews/settle`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...record.intent, revision: archive.revision, operationId }),
            signal: requestSignal(20000),
          });
          const payload = await response.json();
          if (serverArchive.current !== archive) throw new DOMException('赛季已切换', 'AbortError');
          if (!response.ok) {
            if (response.status === 409 && payload.error !== 'OPERATION_MISMATCH') {
              archive.conflicted = true;
              setSyncStatus('conflict');
              setSaveError('排期或赛季已更新，请核对服务器版本。本次回答仍保留。');
            }
            if (payload.error === 'ARCHIVE_REPAIR_REQUIRED') throw new Error('历史档案需要核对，答案已保留，未再次发奖。');
            if (response.status === 409) throw new Error('排期或赛季已变化，请先保留答案并核对服务器版本。');
            throw new Error('未收到服务器确认，请保留答案并重试。');
          }
          const receipt = { operationId: payload.operationId, taskId: intent.taskId, reviewNumber: payload.reviewNumber,
            acceptedRevision: payload.acceptedRevision, dueAt: payload.dueAt, creditedCoins: payload.reward?.coins };
          if (payload.season?.id !== archive.id || payload.season.state?.campaign?.id !== baseline.campaign.id ||
              !learningStateSchema.safeParse(payload.season.state).success ||
              !matchesReviewReceipt(record, receipt, payload.season.state.reviews, payload.season.revision) ||
              payload.season.revision < archive.revision || typeof payload.replayed !== 'boolean' ||
              (!payload.replayed && (payload.acceptedRevision !== archive.revision + 1 ||
                payload.season.revision !== payload.acceptedRevision)))
            throw new Error('未能核对复习回执，请保留答案。');
          archive.revision = payload.season.revision;
          archive.lifecycleStatus = payload.season.lifecycleStatus ?? 'active';
          applySettlement(archive, payload.season.state, baseline);
          try { clearPendingReview(archive.userId, archive.id, operationId); }
          catch { setSaveError('复习已确认，本机回执待下次打开时核对。'); }
          return payload;
        });
        note = result.replayed ? '原记录已确认，没有重复入账。'
          : result.reward?.coins ? `有效回忆奖励 +${result.reward.coins} 哈弗币。` : '';
      } else {
        const next = rateReview(submitted, card.taskId, reviewRating, new Date(), intent);
        saveGuestResult(next);
        try { releaseReviewDraft(); }
        catch { setSaveError('回答已保存，标签页副本未清除。'); }
        update(next);
      }
      if (serverArchive.current !== origin) return;
      resetReview();
      flash({ title: '记忆维护完成', body: '下一次复习已重新排期。' + note, tone: 'success' });
      if (accountUser) void refreshServerRewards();
    } catch (error) {
      if (serverArchive.current === origin) flash({ title: '复习尚未确认', body: error instanceof Error ? error.message : '请保留回答后重试。', tone: 'warning' });
    } finally {
      setReviewSending(false);
      settlementInFlight.current = false;
    }
  };

  const switchToCampaign = (id: string) => {
    const candidate = state.history?.find(item => item.campaign.id === id)?.campaign;
    if (!candidate) return;
    const next = switchCampaign(state, candidate); update(next);
    setSelectedTaskId(next.lastTaskId ?? next.campaign.stages[0]?.tasks[0]?.id ?? ''); setTab('missions'); setSeconds(0); setStartedAt(null);
    flash({ title: '已切换学习目标', body: `${next.campaign.title} 的阶段、成果与复习存档已恢复。`, tone: 'success' });
  };

  const timeLabel = `${String(Math.floor(seconds / 3600)).padStart(2, '0')}:${String(Math.floor(seconds / 60) % 60).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
  const taskEditable = !!task && !readOnly && taskProgress?.status !== 'completed'
    && isTaskUnlocked(campaign, state.progress, task.id);
  const needsExplanation = taskEditable && taskProgress && taskProgress.evidence.trim().length >= 20
    && needsReasoning(task, assessmentEvidence(taskProgress));
  const stageMainline = currentStage?.mainlineTaskIds ?? currentStage?.tasks.filter(item => (item.track ?? 'main') === 'main').map(item => item.id) ?? [];
  const stageProgress = stageMainline.filter(id => state.progress[id]?.status === 'completed').length;
  const renderedStageTasks = visibleStageTasks.map((item,index) => ({ item, number:index + 1 }))
    .filter(({ item }) => !hideCompletedTasks || state.progress[item.id]?.status !== 'completed');

  useEffect(() => {
    const syncRoute = () => setTab(pathTab(window.location.pathname) ?? 'missions');
    window.addEventListener('popstate', syncRoute);
    if (pathTab(window.location.pathname)) setTab(pathTab(window.location.pathname)!);
    return () => window.removeEventListener('popstate', syncRoute);
  }, [authLoaded, accountUser?.id]);

  if (serviceFailed) return <main className="account-gate"><div role="alert" className="account-panel">
    <h1>暂时无法确认服务或账号状态</h1><p>未切换为本地训练，原学习档案仍保留。请检查连接后重试。</p>
    <button className="modal-submit" onClick={() => { setServiceFailed(false); setServiceAttempt(value => value + 1); }}>重新检测服务</button>
  </div></main>;
  if (!authLoaded) return <main className="account-gate"><div role="status" className="account-panel">正在恢复账号会话…</div></main>;
  if (connection.accounts && !accountUser) return <AccountGate onAuthenticated={setAccountUser}/>;
  if (connection.accounts && accountUser && scopedUserId !== accountUser.id) return <main className="account-gate"><div role={saveError ? 'alert' : 'status'} className="account-panel">{legacyImportPending ? <><h1>迁移本机旧档案？</h1><p>发现 {legacyImportPending.length} 个学习赛季 · {legacyImportPending.reduce((sum, item) => sum + Object.values(item.progress).filter(progress => progress.status === 'completed').length, 0)} 项历史任务完成记录。</p><ul>{legacyImportPending.map(item => <li key={item.campaign.id}>{item.campaign.title} · {Object.values(item.progress).filter(progress => progress.status === 'completed').length}/{Object.keys(item.progress).length} 项</li>)}</ul><p>服务端会重新校验结构、保留符合条件的学习成果；旧钱包、道具和 AI 验证标记不会迁入可信奖励。成功前不会删除或覆盖浏览器原档。</p><button className="modal-submit" onClick={() => void importLegacyArchives()}>确认迁移并核对</button><button className="text-button" onClick={() => void startFreshServerSeason()}>不迁移，开始 NumPy 新赛季</button></> : <>{saveError || '正在载入此账号的服务器档案…'}{saveError && <button className="modal-submit" onClick={() => window.location.reload()}>重新连接并重试</button>}</>}</div></main>;

  const logout = async () => {
    try {
      if (!accountUser) return;
      const response = await apiFetch('/api/auth/logout', {
        method: 'POST', headers: { 'x-expected-user-id': accountUser.id }, signal: requestSignal(15000),
      });
      if (response.status === 409) throw new Error('账号已切换，未退出其他账号。请刷新页面。');
      if (!response.ok && response.status !== 401) throw new Error('退出登录失败');
      if (!clearChallengeDrafts(accountUser.id)) {
        flash({ title: '已退出登录', body: '无法清理挑战草稿，请关闭此标签页。', tone: 'warning' });
      }
      seasonSwitchSequence.current += 1; seasonSelectionQueue.current = Promise.resolve(); seasonSelectionRevisionRef.current = 0; setCurrentSeasonId('');
      archiveRequest.current?.abort(); activeRequest.current?.abort(); serverArchive.current = null; serverHydrated.current = false;
      setState(loaded.isNew ? switchCampaign(loaded.state, NUMPY_DEMO_CAMPAIGN) : loaded.state);
      setServerSeasons([]); setServerWallet(0); setServerInventory([]); setServerLedger([]); setHintLevels({}); setDiagnosticMode(false); setAdaptation(null);
      setBlueprint(null); setGenerationDraft(null); setSavedGenerationDrafts([]); setGoalOpen(false);
      setLevel('零基础'); setDays(28); setDailyMinutes(45); setReward(defaultReward);
      setLanguagePreference('mixed'); setExtractedPreferences({});
      setGoal(defaultGoal); setSourceMaterial(''); setGenerationMessage(''); setApiKey('');
      setAccountUser(null); setAuthLoaded(true); setScopedUserId(undefined); setTab('missions');
    } catch (error) { flash({ title: '退出登录失败', body: error instanceof Error ? error.message : '请重试。', tone: 'warning' }); }
  };

  const navigateRoute = (path: string) => { window.history.pushState({}, '', path); setTab(pathTab(path) ?? 'missions'); };
  const exitStandalone = () => navigateRoute('/');
  const flushProfileSeason = async (id: string): Promise<number | undefined> => {
    const archive = serverArchive.current;
    if (archive?.id !== id) return undefined;
    if (archive.lifecycleStatus !== 'paused' && archive.lifecycleStatus !== 'archived') await putServerArchive(currentState.current);
    return archive.revision;
  };
  const applyLifecycle = async (payload: {season:{id:string;revision:number;lifecycleStatus:'active'|'paused'|'archived';state:LearningState};currentSeasonId:string|null;selectionRevision:number}) => {
    if (!accountUser || accountUser.id !== currentAccountId.current) return;
    const userId = accountUser.id;
    const origin = serverArchive.current;
    assertServerSeason(payload.season, payload.season.id, origin?.id === payload.season.id ? origin.revision : 1);
    const sequence = ++seasonSwitchSequence.current;
    setServerSeasons(previous => previous.map(item => item.id === payload.season.id ? {...item, ...payload.season} : item));
    seasonSelectionRevisionRef.current = payload.selectionRevision; setSeasonSelectionRevision(payload.selectionRevision); setCurrentSeasonId(payload.currentSeasonId ?? '');
    if (origin?.id !== payload.season.id) return;
    if (payload.season.lifecycleStatus !== 'archived') {
      restoreServerSeason(userId, payload.season);
      return;
    }
    serverHydrated.current = false; serverArchive.current = null; activeRequest.current?.abort();
    if (!payload.currentSeasonId) return;
    const response = await accountRequest(userId, `/api/seasons/${payload.currentSeasonId}`);
    if (!response.ok) throw new Error('已归档，但备用赛季读取失败，请刷新重试');
    const {season} = await response.json();
    if (currentAccountId.current !== userId || sequence !== seasonSwitchSequence.current) return;
    assertServerSeason(season, payload.currentSeasonId);
    restoreServerSeason(userId, season);
    setHintLevels({}); setDiagnosticMode(false); setAdaptation(null);
  };
  const continueProfileSeason = async (id: string, taskId?: string) => {
    if (!await switchServerSeason(id)) return;
    const next = currentState.current;
    const selected = taskId ?? next.lastTaskId ?? next.campaign.stages[0]?.tasks[0]?.id;
    if (!selected || !next.progress[selected]) return;
    setSelectedTaskId(selected); update({...next,lastTaskId:selected}); window.history.pushState({}, '', '/'); setTab('workspace');
  };

  if (accountUser && ['inventory','shop','challenges','profile'].includes(tab)) {
    return <Suspense fallback={<main className="account-gate"><div className="account-panel">正在打开页面…</div></main>}>
      {tab==='inventory' ? <WarehouseScreen key={accountUser.id} userId={accountUser.id} account={accountUser.email} onExit={exitStandalone} onLogout={()=>void logout()}/> :
       tab==='shop' ? <ShopScreen key={accountUser.id} userId={accountUser.id} account={accountUser.email} onExit={exitStandalone} onLogout={()=>void logout()} onNavigate={navigateRoute}/> :
       tab==='challenges' ? <ChallengesScreen key={accountUser.id} userId={accountUser.id} account={accountUser.email} onExit={exitStandalone} onLogout={()=>void logout()} onNavigate={navigateRoute}/> :
       <ProfileScreen key={accountUser.id} userId={accountUser.id} account={accountUser.email} currentSeasonId={currentSeasonId} onExit={exitStandalone} onLogout={()=>void logout()} onNavigate={navigateRoute} onCreateSeason={()=>{navigateRoute('/');setGoalOpen(true);}} onSelectSeason={switchServerSeason} onContinueSeason={continueProfileSeason} onFlushSeason={flushProfileSeason} onLifecycleChanged={applyLifecycle}/>}</Suspense>;
  }

  const goalDialog = goalOpen && <GoalModal goal={goal} level={level} days={days} minutes={dailyMinutes} reward={reward} connection={connection} model={model} busy={busy === 'generate'} apiKey={apiKey} sourceMaterial={sourceMaterial} language={languagePreference} inferred={extractedPreferences} preview={blueprint?.campaign ?? null} activating={activating} activationIssue={activationIssue} generationMessage={generationMessage} onGoal={handleGoalText} onLevel={setLevel} onDays={setDays} onMinutes={setDailyMinutes} onReward={setReward} onSourceMaterial={setSourceMaterial} onLanguage={setLanguagePreference} onModel={setModel} onApiKey={setApiKey} onLoadNumpy={loadNumpyBlueprint} onAccept={activateBlueprint} onCancelGeneration={() => activeRequest.current?.abort()} onFile={async event=>{const file=event.target.files?.[0];if(!file)return;try{if(file.size>2000000)throw new Error('文本材料不能超过 2 MB');const text=await file.text();setSourceMaterial(text);flash({title:'材料已读取',body:`已完整读取 ${file.name}，共 ${text.length} 字符。${text.length>20000?'超出 20000 字符生成上限，请在文本框中手动截取并注明范围。':'内容可作为课程资料依据。'}`,tone:text.length>20000?'warning':'success'});}catch(error){flash({title:'材料读取失败',body:error instanceof Error?error.message:'请粘贴纯文本材料。',tone:'warning'});}finally{event.target.value='';}}} onClose={() => { if(busy==='generate')activeRequest.current?.abort(); setGoalOpen(false); setApiKey(''); }} onGenerate={runGeneration}/>;
  if (accountUser && !serverArchive.current) {
    return <main className="account-gate">
      <section className="account-panel">
        <h1>请先选择学习赛季</h1>
        <p>当前没有已载入的课程。你可以在个人主页切换或恢复赛季，也可以创建新赛季。</p>
        <button type="button" className="modal-submit" onClick={() => navigateRoute('/profile')}>前往个人主页</button>
        <button type="button" className="text-button" onClick={openGoal}>创建新赛季</button>
        {saveError && <p role="alert">{saveError}</p>}
      </section>
      {goalDialog}
    </main>;
  }

  // These surfaces can be visible together. A server archive must never be
  // described as a local-only save, even when the compact header is hidden.
  const archiveStatus = {
    saved: resumeError || saveError ? '进度待核对' : '服务器已同步',
    saving: '同步中…',
    conflict: '版本冲突',
    error: '尚未同步',
    loading: '载入中…',
  }[syncStatus];
  const archiveConfirmed = syncStatus === 'saved' && !resumeError && !saveError;
  return (
    <main className="app-shell" data-page={tab}>
      <header className="topbar">
        <MainNavigation current={tab} signedIn={!!accountUser} dueCount={dueReview.length}
          onSelect={setTab} onNavigate={navigateRoute} />
        <div className="topbar-actions">
          {accountUser && serverSeasons.length > 0 && <select aria-label="切换服务器学习赛季" className="campaign-switch" value={serverArchive.current?.id ?? ''} onChange={event => void switchServerSeason(event.target.value)}>{serverSeasons.map(season => <option key={season.id} value={season.id}>{season.title}</option>)}</select>}
          {state.history?.length ? <select aria-label="切换学习目标" className="campaign-switch" value={campaign.id} onChange={event => switchToCampaign(event.target.value)}><option value={campaign.id}>{campaign.title}</option>{state.history.map(item=><option key={item.campaign.id} value={item.campaign.id}>{item.campaign.title}</option>)}</select> : null}
          {!accountUser && <span className="guest-notice">访客 · 本机模式</span>}
          {(accountUser || connection.configured || apiKey) && <div className="connection-pill"><span className={`connection-dot ${(accountUser ? archiveConfirmed : connection.configured || apiKey) ? 'online' : ''}`} />{accountUser ? archiveStatus : 'AI 已就绪'}</div>}
          <button className="icon-button settings-trigger" aria-label="连接设置" onClick={() => setSettingsOpen(true)}><Settings2 size={17} /></button>
          {accountUser && <button className="text-button account-identity" onClick={() => void logout()} title={accountUser.email + " · 退出登录"} aria-label="退出登录"><span>{accountUser.email}</span><LogOut size={17} aria-hidden="true"/><small>退出</small></button>}
        </div>
      </header>

      {accountUser && resumeError && <div className="storage-warning" role="status">
        <span>暂时无法核对其他设备的进度，当前内容已保留。</span>
        <button type="button" onClick={() => retryResume.current?.()}>重新核对进度</button>
      </div>}
      {accountUser && assetsPending && <div className="storage-warning" role="status">
        <span>账户余额和收藏待刷新，课程进度单独保存。</span>
        <button type="button" onClick={() => void refreshServerRewards()}>刷新账户资产</button>
      </div>}
      {saveError && <div className="storage-warning" role="alert">
        <span>{saveError}</span>
        {accountUser ? <div className="storage-actions">
          {serverArchive.current?.draftBlocked ? <button onClick={() => window.location.reload()}>重新核对本机草稿</button>
            : syncStatus === 'conflict' ? <>
              <button onClick={() => downloadArchive(exportState(currentState.current), 'ninegrid-unsynced-draft.json')}>导出本机草稿</button>
              <button onClick={() => void recoverServerArchive('server')}>加载服务器版本（放弃本机草稿）</button>
            </> : <button onClick={() => void recoverServerArchive('retry')}>重试同步</button>}
        </div> : loaded.warning && !allowOverwrite ? <div className="storage-actions">
          <button type="button" onClick={() => {
            try { downloadArchive(rawGuestBackup(), 'ninegrid-original-guest.json'); }
            catch { setSaveError('读取原存档失败，未改写任何内容。请先恢复浏览器存储权限。'); }
          }}>导出原始旧存档</button>
          <button type="button" onClick={() => { setAllowOverwrite(true); setSaveError(''); }}>我已备份旧存档，允许使用新存档</button>
        </div> : null}
      </div>}
      {accountUser && <GenerationDraftPicker key={accountUser.id} drafts={savedGenerationDrafts}
        disabled={!!busy || activating || goalOpen} onRestore={restoreSavedGenerationDraft} />}

      <div className="page-wrap">
        {tab === 'missions' ? <section className="season-banner" aria-label="当前课程">
          <div className="banner-content">
            <div className="eyebrow">
              <BookOpen size={17}/> {campaign.source === 'deepseek' ? 'AI 课程' : '当前课程'}
              <span className="meta-divider"/>
              <CalendarDays size={15}/>{campaign.days} 天
              <Clock3 size={15}/>每天 {campaign.dailyMinutes} 分钟
            </div>
            <h1>{campaign.title}</h1>
            <p>{campaign.subtitle}</p>
            <div className="banner-progress">
              <div className="progress-amount">
                <span>已完成 <b>{doneMissions}</b> / {allTasks.length} 项任务</span>
                <strong>{completion}%</strong>
              </div>
              <div className="progress-track" role="progressbar" aria-label="任务完成进度"
                aria-valuemin={0} aria-valuemax={allTasks.length} aria-valuenow={doneMissions}>
                <i style={{width: completion + '%'}}/>
              </div>
            </div>
          </div>
          <CourseMark/>
          <div className="next-lesson">
            <div className="next-label">
              <span>{nextMission ? '下一项任务' : '学习进度'}</span>
              {nextMission && <span><Clock3 size={15}/>{nextMission.minutes} 分钟</span>}
            </div>
            <strong>{nextMission?.title ?? (doneMissions === allTasks.length ? '已完成本课程全部任务' : '请先核对阶段任务')}</strong>
            <div className="next-actions">
              {nextMission && <button className="banner-edit primary-action" onClick={() => void beginTask(nextMission)}
                aria-label={(doneMissions || startedAt ? '继续学习' : '开始学习') + ' · ' + nextMission.title}>
                <Play size={15} fill="currentColor"/> {doneMissions || startedAt ? '继续学习' : '开始学习'}
              </button>}
              <button className="quick-review" onClick={() => setTab('reviews')}>
                <RotateCcw size={16}/> {reviewAnswer ? '继续复习' : dueReview.length ? '待复习' : '复习'}
                {dueReview.length > 0 && <b>{dueReview.length}</b>}
              </button>
            </div>
          </div>
        </section> : <div className="course-context"><BookOpen size={17}/><h1>{campaign.title}</h1>
          <span>已完成 {doneMissions} / {allTasks.length}</span>
          {nextMission && <button className="text-button" onClick={() => void beginTask(nextMission)}
            aria-label={'继续学习 · ' + nextMission.title}>继续学习 <ArrowRight size={15}/></button>}
        </div>}

        <div className="section-switcher">
          <h2 className="section-heading">{tab === 'missions' ? '课程总览' : tab === 'today' ? '今日节目表' : tab === 'workspace' ? '学习工作区' : tab === 'reviews' ? '复习信号室' : '学习档案'}</h2>
          <div className="section-controls" role="group" aria-label="学习分区">
            {([
              ['missions', '课程总览'], ['today', '今日'], ['workspace', '学习区'],
              ['reviews', '复习'], ['archive', '档案'],
            ] as const).map(([key, title]) => <button key={key}
              className={tab === key ? 'subtab selected' : 'subtab'}
              aria-current={tab === key ? 'page' : undefined} onClick={() => setTab(key)}>{title}</button>)}
          </div>
          <button className="banner-edit" onClick={openGoal} aria-label="新建课程" title="新建课程"><Plus size={17}/><span>新建课程</span></button>
          <button ref={searchButton} type="button" className="icon-button search-button" aria-label="搜索任务"
            title="搜索任务" aria-haspopup="dialog" onClick={() => setSearchOpen(true)}><Search size={17}/></button>
          {searchOpen && <TaskSearch key={campaign.id} campaign={campaign} progress={state.progress}
            onDismiss={() => { setSearchOpen(false); requestAnimationFrame(() => searchButton.current?.focus()); }}
            onLocate={locateTask}/>}
        </div>

        {tab === 'today' ? <TodaySchedule readOnly={readOnly} schedule={dailyPlan} tasks={allTasks} progress={state.progress} reviews={state.reviews} recommendedTask={nextMission} noRecommendation={diagnosedAsKnown && !nextMission ? '诊断已记录为已掌握；当前仍是阶段前置，完成并结算后才能解锁后续任务。' : undefined} budgetMinutes={getDailyBudgetMinutes(state, localDate)} onVideoWatched={index => update(previous => markVideoWatched(previous, localDate, index))} onStart={(t, kind) => { if (kind === 'review') { const target = dueReview.find(card => card.taskId === t.id); if (!target || reviewSending || checkingReview) return; if (!pendingReview && !reviewAnswer && selectedReview?.taskId !== t.id) resetReview(target); else if (reviewAnswer && activeReview?.taskId !== t.id) setReviewWarning('已保留上次回答。请先完成或放弃该回答，再切换题目。'); setTab('reviews'); } else { setDiagnosticMode(false); void beginTask(t); } }} onGenerate={() => void requestAiSchedule()} onAdjust={adjustToday} busy={busy === 'schedule'} error={scheduleError}/>
        : tab === 'workspace' && task ? <>
          <LessonWorkspace userId={accountUser?.id} task={task} seasonId={accountUser ? serverArchive.current?.id : undefined} progress={taskProgress ?? { completedObjectives: [], evidence: '', status: 'idle' }} content={state.content?.[task.id] ?? task.teaching} loading={busy === 'lesson'} busy={busy === 'evaluate'||busy==='lesson'||busy==='settle'||readOnly} editable={!readOnly && (isTaskUnlocked(campaign, state.progress, task.id) || taskProgress?.status === 'completed')} feedback={lessonError || taskProgress?.evaluation?.feedback} onObjective={objectiveId => update(previous => updateObjective(previous, task.id, objectiveId))} onEvidence={value => update(previous => setEvidence(previous, task.id, value))} onSupplementalEvidence={value => update(previous => setSupplementalEvidence(previous, task.id, value))} onEvaluate={() => void evaluateWithAI()} onSelfCheck={selfEvaluate} onComplete={() => void settleTask()} onCancel={()=>activeRequest.current?.abort()} onHintUsed={level => setHintLevels(previous => ({ ...previous, [task.id]: level }))} diagnosticMode={diagnosticMode} onDiagnosticFinish={(confidence, answer) => {
                if (readOnly || settlementInFlight.current) return;
                try {
                  const previous = currentState.current;
                  const last = previous.attempts?.[task.id]?.at(-1);
                  if (confidence === 'known' && previous.progress[task.id]?.selfChecked &&
                      previous.progress[task.id].evidence === answer && last?.verification === 'none' &&
                      last.answer === answer && last.passed) {
                    void settleTask(previous);
                    return;
                  }
                  let next = setEvidence(previous, task.id, answer);
                  if (confidence === 'known') next = markSelfChecked(next, task.id);
                  next = recordAttempt(next, task.id, { answer, hintLevelsUsed: 0, verification: 'none', passed: confidence === 'known',
                    feedback: confidence === 'known' ? '自行诊断达到标准：' + task.acceptance : '诊断未通过，返回练习：' + task.acceptance });
                  currentState.current = next;
                  update(next);
                  if (confidence === 'known') { void settleTask(next); return; }
                  setDiagnosticMode(false);
                  flash({ title: '回答已记录在本页 · 进入补练', body: '完成讲解、示例和独立挑战后再提交通关。', tone: 'warning' });
                } catch (error) { flash({ title: '诊断未能保存', body: error instanceof Error ? error.message : '请检查诊断内容后重试。', tone: 'warning' }); }
              }}/>
          <YouTubeResources key={currentSeasonId || campaign.id} userId={accountUser?.id} task={task} completed={taskProgress?.status === 'completed'}
            budgetMinutes={getDailyBudgetMinutes(state, localDate)} schedule={dailyPlan} language={campaign.language ?? 'mixed'}
            onScheduleVideo={accountUser && !readOnly ? scheduleVideo : undefined}/>
          <div className="lesson-workspace-secondary"><button className="secondary-button" onClick={() => setTab('missions')}>返回课程总览</button>{lessonError&&<button className="secondary-button" onClick={()=>void beginTask(task)}>重试生成本课讲解</button>}{adaptation&&<div className="adaptation-card"><strong>根据这次结果，建议：{adaptation.recommendation}</strong><p>{adaptation.reason}</p><button className="secondary-button" onClick={()=>{const next=allTasks.find(item=>item.id===adaptation.nextTaskId);if(next)void beginTask(next);}}>打开建议任务 · {adaptation.minutes} 分钟</button></div>}<div className="lesson-resources">{task.resources.map(source => <a key={source.url} href={source.url} target="_blank" rel="noreferrer">{source.title}<SquareArrowOutUpRight size={13}/></a>)}</div>{taskProgress?.status==='completed'&&nextMission&&nextMission.id!==task.id&&<button className="modal-submit" onClick={()=>void beginTask(nextMission)}>继续下一主线任务 · {nextMission.title}<ArrowRight size={15}/></button>}</div></>
        : tab === 'missions' && task && currentStage ? <div className="operations-layout">
          <aside className="mission-rail">
            <div className="rail-head"><h2>课程阶段 <span>{stageCount}</span></h2><button className="icon-button compact" onClick={openGoal} aria-label="新建行动线"><Plus size={16}/></button></div>
            <div className="stage-list">
              {campaign.stages.map((stage, stageIndex) => {
                const unlocked = isStageOpen(stageIndex);
                const mainline = stage.mainlineTaskIds ?? stage.tasks.filter(item => (item.track ?? 'main') === 'main').map(item => item.id);
                const completed = mainline.filter(id => state.progress[id]?.status === 'completed').length;
                return <button key={stage.id} aria-pressed={selectedStage === stageIndex} className={`stage-card ${selectedStage === stageIndex ? 'stage-selected' : ''} ${!unlocked ? 'stage-locked' : ''}`} onClick={() => previewRoute(stageIndex)}>
                  <span className="stage-number">{String(stageIndex + 1).padStart(2, '0')}</span>
                  <span className="stage-information">
                    <strong>{stage.title}</strong>
                    <small>{unlocked ? '主线 ' + completed + ' / ' + mainline.length : '待解锁 · 可预览'}</small>
                  </span>
                  {!unlocked ? <LockKeyhole className="stage-chevron" size={15}/> : <ChevronRight className="stage-chevron" size={17}/>}
                </button>;
              })}
            </div>
            <details className="campaign-note">
              <summary>课程目标与基础</summary>
              <strong>学习目标</strong><p>{campaign.goal}</p>
              <strong>当前基础</strong><p>{campaign.level}</p>
            </details>
            <div className="sidebar-lower"><div className="service-row"><span className="service-dot"/>{accountUser ? '服务器档案' : '本机存档'} <small>{accountUser ? archiveStatus : saveError ? '需检查/未同步' : '已保存'}</small></div><div className="profile-mini"><span><strong>学习等级 {Math.floor(stats.xp / 1000) + 1}</strong></span><span className="profile-xp"><Zap size={13}/>{stats.xp.toLocaleString()}</span></div></div>
          </aside>

          <section className="mission-board" aria-label="阶段任务列表">
            <div className="board-header">
              <div className="stage-heading">
                <span className="micro-label">第 {selectedStage + 1} 阶段</span>
                <h2>{currentStage.title}</h2>
              </div>
              <label className="stage-picker course-picker">
                <select aria-label="切换课程阶段" value={currentStage.id}
                  onChange={event => previewRoute(campaign.stages.findIndex(stage => stage.id === event.target.value))}>
                  {campaign.stages.map((stage,index) =>
                    <option key={stage.id} value={stage.id}>{index + 1} · {stage.title}{isStageOpen(index) ? '' : '（待解锁）'}</option>)}
                </select>
                <ChevronDown size={16} aria-hidden="true"/>
              </label>
              <button type="button" className="stage-toggle" aria-label="阶段说明与通关要求" aria-expanded={showStageInfo}
                aria-controls="stage-description" onClick={() => setShowStageInfo(value => !value)}>
                <CircleHelp size={16}/>说明
              </button>
              <small>主线 {stageProgress}/{stageMainline.length} 项完成 · 全部 {currentStage.tasks.length} 项 · 支线自愿</small>
              <div id="stage-description" hidden={!showStageInfo}>
                <h3>{currentStage.title}</h3>
                <p>{currentStage.description}</p>
                <p>阶段通关需完成本阶段全部 {stageMainline.length} 项主线任务，支线不计入门槛。</p>
                <div className="compact-goals">
                  <h3>课程目标与基础</h3>
                  <p>{campaign.days} 天 · 每天 {campaign.dailyMinutes} 分钟 · {campaign.subtitle}</p>
                  <strong>学习目标</strong><p>{campaign.goal}</p>
                  <strong>当前基础</strong><p>{campaign.level}</p>
                  <p>学习等级 {Math.floor(stats.xp / 1000) + 1} · {stats.xp.toLocaleString()} XP</p>
                </div>
              </div>
            </div>
            {currentStage.chains && <div className="chain-tabs" role="tablist" aria-label="选择主线或支线">
              {currentStage.chains.map((chain, index, chains) => {
                const track = chain.track === 'main' ? '主线' : '支线';
                const completed = chain.taskIds.filter(id => state.progress[id]?.status === 'completed').length;
                return <button type="button" role="tab" aria-selected={activeChainId === chain.id} key={chain.id}
                  aria-label={track + ' · ' + chain.title + ' ' + completed + '/' + chain.taskIds.length}
                  className="chain-tab" tabIndex={chain.id === activeChainId ? 0 : -1} aria-controls="route-tasks"
                  onClick={() => { if (chain.id !== activeChainId) previewRoute(selectedStage,chain.id); }}
                  onKeyDown={event => {
                    const next = event.key === 'Home' ? 0 : event.key === 'End' ? chains.length - 1 :
                      event.key === 'ArrowRight' ? (index + 1) % chains.length :
                      event.key === 'ArrowLeft' ? (index + chains.length - 1) % chains.length : -1;
                    if (next === -1 || event.altKey || event.ctrlKey || event.metaKey) return;
                    event.preventDefault();
                    event.currentTarget.parentElement?.querySelectorAll('button')[next]?.focus();
                    previewRoute(selectedStage,chains[next].id);
                  }}>
                  <span>{track === '主线' ? '主线' : chain.title.replace(/^支线\s*·\s*/, '')}</span>
                  <small>{completed}/{chain.taskIds.length}</small>
                </button>;
              })}
            </div>}
            <div className="mission-list-controls">
              {activeChain && <label className="route-picker course-picker">
                <select aria-label="切换任务路线" value={activeChain.id} onChange={event => previewRoute(selectedStage,event.target.value)}>
                  {currentStage.chains?.map(chain => {
                    const done = chain.taskIds.filter(id => state.progress[id]?.status === 'completed').length;
                    return <option key={chain.id} value={chain.id}>{chain.track === 'main' ? '主线' : chain.title}　{done}/{chain.taskIds.length}</option>;
                  })}
                </select>
                <ChevronDown size={16} aria-hidden="true"/>
              </label>}
              <span className={activeChain ? 'route-count' : ''}>当前列表 {renderedStageTasks.length}/{visibleStageTasks.length}</span>
              <button type="button" className="text-button" onClick={() => setHideCompletedTasks(value => !value)}>{hideCompletedTasks ? '显示已完成' : '收起已完成'}</button>
            </div>
            <div className="mission-scroll" id="route-tasks">
              {!renderedStageTasks.length && hideCompletedTasks && <p className="route-empty">本路线已完成。点击“显示已完成”可重新查看任务。</p>}
              {renderedStageTasks.map(({ item, number }) => {
                const progress = state.progress[item.id];
                const unlocked = isTaskUnlocked(campaign, state.progress, item.id);
                const active = item.id === task.id;
                const missing = [...(item.prerequisites ?? []), ...(item.unlockAfter ?? [])].filter(id => state.progress[id]?.status !== 'completed');
                const lockReason = unlocked ? '' : missing.length ? `待完成前置：${missing.map(id => allTasks.find(candidate => candidate.id === id)?.title ?? id).join('、')}` : '前置阶段尚未完成验收';
                return <button key={item.id} data-task-id={item.id} aria-current={active ? 'true' : undefined} className={`mission-row ${active ? 'mission-active' : ''} ${!unlocked ? 'mission-locked' : ''} ${progress?.status === 'completed' ? 'mission-completed' : ''}`} onKeyDown={event => { if (event.repeat && event.key === 'Enter') event.preventDefault(); }} onClick={() => beginTask(item)}>
                  <span className="mission-ordinal">{String(number).padStart(2, '0')}</span>
                  <span className="mission-data">
                    <strong>{item.title}</strong>
                    <small>{item.minutes} 分钟 · {item.kind === 'boss' ? '综合验收' : item.kind === 'recall' ? '主动回忆' : item.kind === 'practice' ? '动手练习' : '概念学习'} · {progress?.status === 'completed' ? '已完成' : unlocked ? '可学习' : '待解锁'}</small>
                    {lockReason && <small className="mission-lock-reason">{lockReason}</small>}
                  </span>
                  <span className="mission-status">
                    {progress?.status === 'completed' ? <CircleCheck size={18}/> : unlocked ? <ChevronRight size={18}/> : <LockKeyhole size={15}/>}
                  </span>
                </button>;
              })}
              <button className="plan-add-row" onClick={openGoal}><span><Plus size={14}/></span><span>制定新的行动计划<small>告诉 AI 你下一项想精通什么</small></span><ArrowRight size={15}/></button>
            </div>
            <div className="board-footer"><span><span className="service-dot"/>{accountUser ? archiveStatus : saveError ? '本机保存失败' : '只保存在此设备'}</span><button onClick={openGoal}>调整学习目标 <ArrowUpRight size={13}/></button></div>
          </section>

          <section className="mission-detail" aria-label="行动详情">
            <div className="detail-topline"><span className="detail-tag"><span className={`task-dot dot-${task.kind}`}/>{task.kind === 'boss' ? '综合验收' : task.kind === 'recall' ? '主动回忆' : task.kind === 'practice' ? '动手练习' : '概念学习'}</span><button className="icon-button compact" onClick={() => flash({ title: '行动手册', body: '先阅读线索，再动手，再关掉资料验证能否讲明白。' })} aria-label="帮助"><CircleHelp size={17}/></button></div>
            <h2 className="detail-title">{task.title}</h2>
            <p className="detail-brief">{task.brief}</p>
            <div className="intel-callout"><span className="callout-icon"><Fingerprint size={17}/></span><span><small>先想一想</small>{task.curiosity}</span><Sparkles size={14} className="callout-sparkle"/></div>

            <div className="detail-grid"><div className="detail-mini"><Clock3 size={14}/><span><small>建议时长</small><strong>{task.minutes} 分钟</strong></span></div><div className="detail-mini"><Trophy size={14}/><span><small>任务独立奖励</small><strong>+{getTaskReward(task).xp} XP · +{formatHafverCoins(getTaskReward(task).coins)} 哈弗币{getTaskReward(task).items.length ? ' · 稀有徽记' : ''}</strong></span></div><div className="detail-mini"><Target size={14}/><span><small>行动类型</small><strong>{task.kind === 'boss' ? '综合验收' : task.kind === 'recall' ? '合书回忆' : task.kind === 'practice' ? '动手实战' : '线索调查'}</strong></span></div></div>
            <div className="detail-section acceptance-callout"><div className="detail-section-title"><span className="section-index">✓</span><strong>通过标准</strong></div><p>{task.acceptance}</p></div>

            <div className="detail-section"><div className="detail-section-title"><span className="section-index">01</span><strong>学习目标</strong><small>{taskProgress?.completedObjectives.length ?? 0}/{task.objectives.length} 已确认</small></div><div className="objective-list">{task.objectives.map(objective => <label key={objective.id} className={`objective-item ${(taskProgress?.completedObjectives ?? []).includes(objective.id) ? 'objective-checked' : ''}`}><input type="checkbox" checked={(taskProgress?.completedObjectives ?? []).includes(objective.id)} disabled={!taskEditable} onChange={() => update(updateObjective(state, task.id, objective.id))}/><span className="custom-check"><Check size={12}/></span><span>{objective.text}</span></label>)}</div></div>

            <div className="detail-section steps-section"><div className="detail-section-title"><span className="section-index">02</span><strong>行动路线</strong><span className="route-difficulty">按顺序推进</span></div><div className="action-steps">{task.steps.map((step, index) => <div className="action-step" key={`${index}-${step}`}><span>{String(index + 1).padStart(2, '0')}</span>{step}</div>)}</div></div>

            {task.resources.length > 0 && <div className="sources-row"><BookOpen size={14}/><span>原始资料线索</span>{task.resources.map(source => <a key={source.url} href={source.url} target="_blank" rel="noreferrer">{source.title}<SquareArrowOutUpRight size={11}/></a>)}</div>}

            <div className="evidence-box"><div className="evidence-head"><span><FileText size={15}/>行动记录与撤离证据</span><span>{taskProgress?.evidence?.trim().length ?? 0} 字</span></div><textarea aria-label="行动记录与撤离证据" aria-describedby={needsExplanation ? 'task-reasoning' : undefined} value={taskProgress?.evidence ?? ''} disabled={!taskEditable} onChange={event => update(setEvidence(state, task.id, event.target.value))} placeholder={task.kind === 'recall' ? '先不看笔记，把答案用自己的话写下来。也可以贴上你亲手写的代码或作品路径。' : '记录你做了什么、观察到什么、还卡在哪里。也可以贴作品路径或关键代码…'} /><div className="evidence-footer"><span>提交至少 20 字的答案、过程或作品说明</span><span>{taskProgress?.status === 'completed' ? '撤离成功' : accountUser ? syncStatus === 'saved' ? '已同步到服务器' : syncStatus === 'saving' ? '正在同步…' : '服务器尚未确认保存' : '记录仅保存在此设备'}</span></div></div>

            {needsExplanation && <p id="task-reasoning" className="lesson-feedback" role="status">{reasoningRequired.error}</p>}
            {taskProgress?.evaluation && !(needsExplanation && taskProgress.evaluation.passed) && <div className={`evaluation-card ${taskProgress.evaluation.passed ? 'evaluation-pass' : 'evaluation-retry'}`}><div className="evaluation-header"><span>{taskProgress.verification === 'ai' ? <Sparkles size={15}/> : <ShieldCheck size={15}/>} {taskProgress.verification === 'ai' ? `AI 校准 · ${taskProgress.evaluation.score} 分` : '行动员自评'}{taskProgress.status === 'completed' && <span className="verdict-chip">已撤离</span>}</span><span className="evaluation-score">{taskProgress.evaluation.passed ? <CircleCheck size={15}/> : <RotateCcw size={14}/>}</span></div><p>{taskProgress.evaluation.feedback}</p>{taskProgress.evaluation.gaps.length > 0 && <ul>{taskProgress.evaluation.gaps.map(gap => <li key={gap}>{gap}</li>)}</ul>}<small>下一步：{taskProgress.evaluation.nextStep}</small></div>}

            {taskEditable && <div className="assessment-actions"><button className="review-button" onClick={selfEvaluate} disabled={busy !== null || !taskProgress?.evidence.trim()}><ShieldCheck size={14}/>仅记录自评，不给掌握分</button><button className="ai-assessment-button" onClick={evaluateWithAI} disabled={busy !== null || needsExplanation || !taskProgress?.evidence.trim()}>{busy === 'evaluate' ? <><span className="spinner"/> 正在核验…</> : <><Sparkles size={14}/>请 AI 核验</>}</button><button className={'extract-button ' + (taskProgress?.selfChecked || !needsExplanation && taskProgress?.evaluationSource === 'ai' && taskProgress?.evaluation?.passed ? 'extract-ready' : '')} onClick={() => void settleTask()} disabled={busy !== null}><span><ArrowUpRight size={17}/></span>结算任务 · +{getTaskReward(task).xp} XP</button></div>}
            {taskProgress?.status === 'completed' && <div className="completed-banner"><CircleCheck size={16}/><span>成果已归档 <small>{taskProgress.verification === 'ai' ? 'DeepSeek 核验' : '自行完成（未视为 AI 掌握）'}</small></span><span>+{getTaskReward(task).xp} XP</span></div>}
            <div className="detail-bottom"><span><span className="service-dot"/>{accountUser ? archiveStatus : saveError ? '本机自动保存失败' : '本机自动保存'}</span><span><ShieldCheck size={13}/>{accountUser ? '草稿可能保留在此设备' : '浏览器本地存储，未启用加密'}</span></div>
          </section>

          <aside className="rewards-panel"><div className="vault-header"><div><h3>九格能力成果</h3></div><span className="vault-level"><span className="vault-level-dot"/>{stats.slots} / 9 验证</span></div><div className="vault-summary"><span>赛季交付物</span><strong>{campaign.ultimateReward}</strong><div className="vault-summary-track"><i style={{ width: `${stats.slots / 9 * 100}%` }}/></div><small>按能力验收逐格解锁，不按完成任务比例点亮</small></div>
            <div className="vault-grid" aria-label={`九格能力成果，${stats.slots} 格已解锁`}>{(campaign.nineGrid ?? Array.from({length:9},(_,index)=>({id:`empty-${index}`,title:`能力格 ${index+1}`,ability:'课程蓝图尚未配置具体解锁条件',value:'课程蓝图尚未配置',unlockTaskIds:[]}))).map((grid,index)=>{ const verified = Boolean(state.gridOutcomes?.[grid.id]); const eligible = grid.unlockTaskIds.length > 0 && grid.unlockTaskIds.every(id => state.progress[id]?.status === 'completed' && state.progress[id]?.verification === 'ai'); return <div key={grid.id} className={`vault-cell ${verified ? 'vault-open' : ''}`} title={`第 ${index+1} 格：${grid.value}；需通过 AI 核验 ${grid.unlockTaskIds.map(id=>allTasks.find(item=>item.id===id)?.title??id).join('、')}`}><span className="vault-cell-index">0{index+1}</span><span className="vault-cell-icon">{verified ? <Check size={14}/> : <LockKeyhole size={13}/>}</span><span className="vault-cell-title">{grid.title}</span>{eligible && <div className="grid-outcome-input"><textarea aria-label={`${grid.title}成果`} value={gridDrafts[grid.id]??''} onChange={event=>setGridDrafts(previous=>({...previous,[grid.id]:event.target.value}))} placeholder="提交作品或能力证明"/><button onClick={()=>{try{const next=recordGridOutcome(state,grid.id,gridDrafts[grid.id]??'');update(next);setGridDrafts(previous=>({...previous,[grid.id]:''}));flash({title:`九格解锁：${grid.title}`,body:'能力成果已与任务链和验证记录关联保存。',tone:'success'});}catch(error){flash({title:'成果未解锁',body:error instanceof Error?error.message:'请先提交验证记录。',tone:'warning'});}}}>保存成果</button></div>}</div>;})}</div>
            <div className="wallet-card"><div className="inventory-heading"><span><strong>{accountUser ? '账户共享仓库' : '本机收藏'}</strong><small>{accountUser ? '跨赛季收藏 · 与课程进度分开保存' : '访客记录仅限当前浏览器'}</small></span><b>{inventoryEntries.reduce((sum,entry)=>sum+entry.quantity,0)} 件</b></div><div className="wallet-balance"><strong>哈弗币 · {formatHafverCoins(inventoryBalance)}</strong><span>{accountUser ? '固定服务器余额' : '本机学习奖励，不计入账户余额'}</span></div>{serverInventory.some(item=>item.is_showcased) && <div className="showcase-summary"><strong>主页展示藏品</strong><span>{serverInventory.filter(item=>item.is_showcased).map(item=>item.definition.name).join('、')}</span></div>}
              {accountUser
                ? <button className="review-cta" onClick={() => navigateRoute('/inventory')}>进入完整仓库 <ArrowRight size={14}/></button>
                : <button className="review-cta" onClick={() => { setTab('archive'); window.scrollTo(0, 0); }}>查看本机学习档案 <ArrowRight size={14}/></button>}
            </div>
            <div className="vault-foot"><span>已验证成果</span><span>{stats.slots}<i>/</i>9</span></div>

            <div className="review-panel"><div className="review-panel-title"><span><Radio size={15}/>复习提醒</span><span className="review-badge">{dueReview.length} 待处理</span></div>{nextReview ? <><div className="review-card"><span className="review-wave"><i/><i/><i/><i/><i/><i/><i/></span><small>下一张复习卡</small><strong>{allTasks.find(item => item.id === nextReview.taskId)?.title ?? '知识点回顾'}</strong><span>{new Date(nextReview.dueAt).toLocaleDateString('zh-CN', { month: 'long', day: 'numeric' })} · 主动回忆</span></div><button className="review-cta" onClick={() => setTab('reviews')}>进入信号室 <ArrowRight size={14}/></button></> : <div className="review-empty"><CircleCheck size={17}/><span>暂无待复习任务<small>完成新行动后自动安排间隔复习。</small></span></div>}</div>

            <div className="streak-panel"><Flame size={16}/><span>今天的行动记录</span><strong>{startedAt ? '进行中' : stats.completed > 0 ? '档案已保存' : '尚未开始'}<small>{startedAt ? timeLabel + ' · 该休息时就休息' : '节奏由你掌握，不靠熬时长'}</small></strong></div>
            <button className="backup-link" onClick={() => { const blob = new Blob([exportState(state)], { type: 'application/json' }); const url = URL.createObjectURL(blob); const link = document.createElement('a'); link.href = url; link.download = 'ninegrid-learning-backup.json'; link.click(); URL.revokeObjectURL(url); flash({ title: '档案已导出', body: '备份文件不含 API Key。', tone: 'success' }); }}><ArrowDown size={13}/>导出赛季情报档案</button>
          </aside>
        </div> : tab === 'archive' ? <ArchiveScreen state={state} allTasks={allTasks} onRestore={importBackup}/> : tab === 'reviews' ? <ReviewScreen state={state} cards={cards} card={activeReview} busy={reviewSending || checkingReview || readOnly} frozen={!!pendingReview} notice={syncStatus === 'conflict' ? '档案版本有变化，请先核对服务器版本。' : readOnly ? '此赛季只读，请在个人主页恢复赛季后再复习。' : checkingReview ? '正在核对上次复习…' : reviewWarning} storageMessage={reviewStorageMessage} onReset={abandonChangedReview} onRating={rating => editReview({ rating })} rating={reviewRating} answer={reviewAnswer} onAnswer={answer => editReview({ answer })} revealed={reviewRevealed} onReveal={() => editReview({ revealed: true })} onHintUsed={() => editReview({ hintUsed: true })} hintUsed={reviewHintUsed} onComplete={completeReview}/> : tab === 'inventory' && accountUser ? <InventoryScreen key={accountUser.id} userId={accountUser.id} seasons={serverSeasons}/> : task ? <LessonWorkspace userId={accountUser?.id} task={task} seasonId={accountUser ? serverArchive.current?.id : undefined} progress={taskProgress ?? { completedObjectives: [], evidence: '', status: 'idle' }} content={state.content?.[task.id] ?? task.teaching} onEvidence={value => update(previous => setEvidence(previous, task.id, value))} onEvaluate={() => void evaluateWithAI()} onSelfCheck={selfEvaluate} onComplete={() => void settleTask()}/> : null}

        <footer className="global-footer"><span>九格行动 <i>·</i> 每一格，都由真正掌握解锁。</span><span>本次学习 {timeLabel}</span><span>休息也是行动计划的一部分。</span></footer>
      </div>

      {goalDialog}
      {settingsOpen && <SettingsModal userId={accountUser?.id} apiKey={apiKey} model={model} connection={connection} onApiKey={setApiKey} onModel={setModel} onClose={() => { setSettingsOpen(false); setApiKey(''); }} onApply={() => { setSettingsOpen(false); flash({ title: '连接设置已应用', body: '密钥仅保留在当前页面内存，刷新后需要重新输入。', tone: 'success' }); }}/ >}
      {notification && <div className={`toast ${notification.tone ?? ''}`} role="status"><span className="toast-icon">{notification.tone === 'success' ? <CircleCheck size={16}/> : <Activity size={16}/>}</span><span><strong>{notification.title}</strong>{notification.body && <small>{notification.body}</small>}</span><button className="icon-button compact" onClick={() => setNotification(null)} aria-label="关闭通知"><X size={14}/></button></div>}
    </main>
  );
}

// Keep keyboard navigation inside the open editor, including when a preview replaces the form.
function useEditorFocus() {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    const editor = ref.current;
    const opener = document.activeElement;
    if (!editor) return;
    const background = Array.from(editor.parentElement?.parentElement?.children ?? [])
      .filter((node): node is HTMLElement => node instanceof HTMLElement && !node.contains(editor) && !node.inert && !node.matches('.toast'));
    background.forEach(node => { node.inert = true; });
    editor.querySelector<HTMLElement>('.modal-topline button')?.focus({ preventScroll: true });
    return () => {
      background.forEach(node => { node.inert = false; });
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);
  return ref;
}

function editorKeyDown(event: React.KeyboardEvent<HTMLElement>, dismiss?: () => void) {
  if (event.defaultPrevented || event.nativeEvent.isComposing) return;
  if (event.key === 'Escape' && dismiss) {
    event.preventDefault();
    dismiss();
    return;
  }
  if (event.key !== 'Tab') return;
  const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(
    'button:enabled, input:enabled, select:enabled, textarea:enabled, summary, a[href]',
  )).filter(control => control.tabIndex >= 0 && control.getClientRects().length > 0);
  const first = controls[0];
  const last = controls.at(-1);
  if (event.target === (event.shiftKey ? first : last)) {
    event.preventDefault();
    (event.shiftKey ? last : first)?.focus();
  }
}

function GoalModal({ goal, level, days, minutes, reward, connection, model, busy, activating, activationIssue, apiKey, sourceMaterial, language, inferred, preview, generationMessage, onGoal, onLevel, onDays, onMinutes, onReward, onSourceMaterial, onLanguage, onModel, onApiKey, onLoadNumpy, onAccept, onCancelGeneration, onFile, onClose, onGenerate }: { goal: string; level: string; days: number; minutes: number; reward: string; connection: Connection; model: string; busy: boolean; activating: boolean; activationIssue: ActivationIssue | null; apiKey: string; sourceMaterial: string; language: 'en'|'zh'|'mixed'; inferred: ExtractedGoalPreferences; preview: Campaign|null; generationMessage: string; onGoal:(s:string)=>void; onLevel:(s:string)=>void; onDays:(n:number)=>void; onMinutes:(n:number)=>void; onReward:(s:string)=>void; onSourceMaterial:(s:string)=>void; onLanguage:(s:'en'|'zh'|'mixed')=>void; onModel:(s:string)=>void; onApiKey:(s:string)=>void; onLoadNumpy:()=>void; onAccept:()=>void; onCancelGeneration:()=>void; onFile:(e:React.ChangeEvent<HTMLInputElement>)=>void; onClose:()=>void; onGenerate:()=>void }) {
  const editor = useEditorFocus();
  const notice = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (!activationIssue || !notice.current) return;
    notice.current.focus({ preventScroll: true });
    notice.current.scrollIntoView?.({ block: 'center' });
  }, [activationIssue]);
  return <div className="modal-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget && !busy && !activating) onClose(); }}><section ref={editor} onKeyDown={event => editorKeyDown(event, busy || activating ? undefined : onClose)} className="goal-modal" role="dialog" aria-modal="true" aria-labelledby="goal-modal-title">
    <div className="modal-topline"><span><Sparkles size={15}/> 新建课程</span><button className="icon-button" disabled={activating} onClick={onClose} aria-label="关闭"><X size={18}/></button></div>
    <div className="modal-heading"><span className="modal-icon"><Target size={19}/></span><div><h2 id="goal-modal-title">{preview ? '课程蓝图 · 部署前预览' : '输入你想学习的内容。'}</h2><p>自然语言、教学大纲或考试范围均可；AI 会先给出课程蓝图，确认后才开始保存为新目标。</p></div></div>
    {!preview && <><label className="form-field goal-field"><span><b>01</b>你想学习什么？</span><textarea value={goal} onChange={event => onGoal(event.target.value)} minLength={12} maxLength={8000} placeholder="例如：我刚学 NumPy 的 ndarray、shape、dtype，希望四周后能独立完成基础数据处理，为机器学习做准备。每天一小时，英文为主、中文辅助。我看讲解能懂，但自己经常不会写代码。" /><small className="field-hint">系统会从描述中提取起点、预算、周期与偏好；生成后请核对蓝图再确认。</small>{(inferred.days||inferred.dailyMinutes||inferred.language)&&<small className="extracted-preferences">识别到：{inferred.days?`${inferred.days} 天`:'周期未提取'} · {inferred.dailyMinutes?`${inferred.dailyMinutes} 分钟/日`:'每日预算使用可编辑默认值'} · {inferred.language==='en'?'英文':inferred.language==='zh'?'中文':'英文为主、中文辅助'}；下方字段已更新，可直接修改。</small>}</label>
    <label className="form-field material-field"><span><b>02</b>课程大纲 / 知识点 / 考试范围 <small>可选，可粘贴或读取本地纯文本文件</small></span><textarea value={sourceMaterial} onChange={event=>onSourceMaterial(event.target.value)} placeholder="粘贴教材目录、课程大纲或你整理的知识点。链接请粘贴实际摘录；应用不会假装已读取网页。"/><input aria-label="读取本地文本材料" type="file" accept=".txt,.md,.csv,text/plain,text/markdown" onChange={onFile}/><small className={`field-hint ${sourceMaterial.length>20000?'field-error':''}`}>已读取 {sourceMaterial.length} / 20000 字符。超限时不会截断冒充完整阅读；请手动选择范围并保留页码或段落说明。只有所贴文本会被用于生成。</small></label>
    <div className="form-columns"><label className="form-field"><span><b>03</b>当前基础</span><select value={level} onChange={event => onLevel(event.target.value)}><option>零基础</option><option>了解一些，需要补基础</option><option>已有基础，想进阶</option><option>有经验，冲刺专精</option></select></label><label className="form-field"><span><b>04</b>赛季长度 <small>天</small></span><input type="number" min={1} max={365} value={days} onChange={event => onDays(Math.max(1, Math.min(365, Number(event.target.value))))}/></label></div>
    <div className="form-columns"><label className="form-field"><span><b>05</b>每天预算 <small>分钟</small></span><input type="number" min={1} max={1440} step={5} value={minutes} onChange={event => onMinutes(Math.max(1, Math.min(1440, Number(event.target.value))))}/></label><label className="form-field"><span><b>06</b>最终交付成果 <small>可修改</small></span><input value={reward} maxLength={2000} onChange={event => onReward(event.target.value)} placeholder="描述你想独立完成的成果"/></label></div>
    <label className="form-field"><span><b>07</b>语言偏好</span><select value={language} onChange={event=>onLanguage(event.target.value as 'en'|'zh'|'mixed')}><option value="mixed">英文为主，中文辅助</option><option value="en">简单英文为主</option><option value="zh">中文为主</option></select></label></>}
    {preview && <div className="blueprint-preview"><div className="blueprint-summary"><span className="micro-label">{preview.source==='deepseek'?'AI 生成的课程蓝图':'离线 NumPy 示例'}</span><h3>{preview.title}</h3><p>{preview.goal}</p><p><strong>起点：</strong>{preview.level}</p><p><strong>最终作品：</strong>{preview.desiredArtifact??preview.ultimateReward}</p><p><strong>前置知识：</strong>{preview.prerequisites?.join('；')??'将按已知起点逐步补足，不默认高级基础。'}</p></div>{preview.stages.map((stage,index)=><section className="blueprint-stage" key={stage.id}><header><span>阶段 {String(index+1).padStart(2,'0')}</span><strong>{stage.title}</strong><small>{stage.tasks.reduce((sum,item)=>sum+item.minutes,0)} 分钟 · 主线 {stage.mainlineTaskIds?.length??stage.tasks.filter(item=>(item.track??'main')==='main').length} 项</small></header><p>{stage.description}</p><div className="blueprint-chain-list">{stage.chains?.map(chain=><div key={chain.id}><b>{chain.track==='main'?'主线':'支线'} · {chain.title}</b><span>{chain.taskIds.map(id=>stage.tasks.find(task=>task.id===id)?.title??id).join(' → ')}</span></div>)??stage.tasks.map(task=><div key={task.id}><b>{task.track==='branch'?'支线':'主线'} · {task.title}</b><span>{task.acceptance}</span></div>)}</div></section>)}<div className="blueprint-controls"><label>目标周期（天）<input type="number" min={1} max={365} value={days} onChange={event=>onDays(Math.max(1,Math.min(365,Number(event.target.value))))}/></label><label>每日预算（分钟）<input type="number" min={1} max={1440} value={minutes} onChange={event=>onMinutes(Math.max(1,Math.min(1440,Number(event.target.value))))}/></label><label>难度 / 当前基础<input value={level} onChange={event=>onLevel(event.target.value)}/></label><button onClick={onGenerate} disabled={busy || activating}>按调整后的预算重新生成</button></div><div className="blueprint-grid">{preview.nineGrid?.map(grid=><div key={grid.id}><strong>{grid.title}</strong><span>{grid.ability}</span><small>解锁：{grid.unlockTaskIds.map(id=>preview.stages.flatMap(stage=>stage.tasks).find(task=>task.id===id)?.title??id).join('、')}</small></div>)}</div><p className="source-provenance">生成状态：{preview.source==='deepseek'?'已收到并通过 Schema 校验的 AI 蓝图。':'离线预置 NumPy 示例，没有调用或模拟 DeepSeek。'}</p></div>}
    {connection.accounts ? <p className="key-privacy"><ShieldCheck size={14}/>{connection.configured
      ? `账号使用服务器模型 ${connection.model}。每次生成或重试都会登记调用，已完成的批次将复用。`
      : '服务器尚未配置模型。仍可使用预置课程。'}</p> : <details className="model-connection"><summary><span><KeyRound size={14}/> DeepSeek 连接 <i>{connection.configured ? '· 本机服务已连接' : '· 也可在服务器 .env 配置'}</i></span><ChevronDown size={14}/></summary><div className="connection-fields"><label className="form-field"><span>模型</span><select value={model} onChange={event => onModel(event.target.value)}><option value="deepseek-flash">DeepSeek Flash · 高效部署</option><option value="deepseek-v4-flash">DeepSeek V4 Flash</option><option value="deepseek-v4-pro">DeepSeek V4 Pro</option></select></label><label className="form-field"><span>本次密钥 <small>离开页面即清除</small></span><input type="password" autoComplete="off" value={apiKey} onChange={event => onApiKey(event.target.value)} placeholder={connection.configured ? '已在本机 .env 配置，留空即可' : 'sk-… · 只发往官方 DeepSeek API'} /></label><p className="key-privacy"><ShieldCheck size={13}/> 密钥只在此页面内存中，并经本地服务端发送到 api.deepseek.com。不含在备份里。</p></div></details>}
    <div className="method-callout"><Orbit size={16}/><span><strong>这条行动线会如何学习</strong><small>持续调查概念关系 → 关掉资料主动回忆 → 产出作品 → 按记忆情况安排复习。阶段梯度帮助开始和坚持，不以连续时长发奖。</small></span></div>
    {!preview && generationMessage && <p className="source-provenance" role="status" aria-live="polite">生成进度：{generationMessage}</p>}
    {preview?.seasonalCollectible&&<section className="season-collectible-preview"><span>本赛季限定红色收藏 · 预览</span><strong>{preview.seasonalCollectible.name}</strong><p>{preview.seasonalCollectible.story}</p><small>{preview.seasonalCollectible.appearance}</small><small>获得条件：完成“{preview.stages.at(-1)?.tasks.find(task=>task.id===preview.seasonalCollectible?.finalTaskId)?.title??preview.stages.at(-1)?.gateTaskIds?.[0]??'最终阶段验收'}”并通过 AI 核验；限定藏品每个学习目标仅领取一次，不可出售。</small></section>}
    {activationIssue && <p className="activation-issue" ref={notice} tabIndex={-1} role="alert">{activationIssue.message}</p>}
    <div className="modal-actions">
      {!activationIssue && <span>旧赛季会保留。示例可离线预览，生成新课程需要连接模型。</span>}
      {activating ? <span role="status">正在核对课程…</span> : busy ?
        <button className="text-button" onClick={onCancelGeneration}>取消生成</button> : <>
          <button className="text-button" onClick={onLoadNumpy}>预览离线 NumPy 示例</button>
          {preview ? (!activationIssue || activationIssue.retryable) &&
            <button className="modal-submit" onClick={onAccept}><Check size={15}/>{activationIssue ? '重新核对并进入课程' : '确认蓝图并开始'}</button> :
            <button className="modal-submit" onClick={onGenerate} disabled={goal.trim().length < 12}><Crosshair size={16}/>{generationMessage.includes('生成中断')||generationMessage.includes('生成已取消')||generationMessage.includes('服务器草稿已恢复')?'继续生成':'生成课程蓝图'}<ArrowRight size={15}/></button>}
        </>}
    </div>
  </section></div>;
}

function SettingsModal({ userId, apiKey, model, connection, onApiKey, onModel, onClose, onApply }: { userId?: string; apiKey: string; model: string; connection: Connection; onApiKey:(s:string)=>void; onModel:(s:string)=>void; onClose:()=>void; onApply:()=>void }) {
  const editor = useEditorFocus();
  if (connection.accounts && userId) return <div className="modal-backdrop" role="presentation"
    onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <section ref={editor} onKeyDown={event => editorKeyDown(event, onClose)} className="settings-modal"
      role="dialog" aria-modal="true" aria-labelledby="account-settings-title">
      <div className="modal-topline"><span><KeyRound size={15}/> 连接设置</span>
        <button className="icon-button" onClick={onClose} aria-label="关闭"><X size={18}/></button>
      </div>
      <h2 id="account-settings-title">学习引擎</h2>
      <p>{connection.configured ? `服务器模型 · ${connection.model}` : '服务器尚未配置模型，仍可使用预置课程。'}</p>
      <AccountUsage key={userId} userId={userId}/>
      <p className="key-privacy">课程生成、答题评价和图片分析等调用共用账号额度。仅统计请求和已知用量，实际费用以服务商账单为准。</p>
      <div className="modal-actions"><button className="modal-submit" type="button" onClick={onClose}>返回学习</button></div>
    </section>
  </div>;
  return <div className="modal-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}><section ref={editor} onKeyDown={event => editorKeyDown(event, onClose)} className="settings-modal" role="dialog" aria-modal="true" aria-labelledby="settings-title"><div className="modal-topline"><span><KeyRound size={15}/> 连接设置</span><button className="icon-button" onClick={onClose} aria-label="关闭"><X size={18}/></button></div><h2 id="settings-title">连接学习引擎</h2><p>使用官方 DeepSeek API 为本次行动生成任务和核对成果。也可在本机 <code>.env</code> 文件设置服务密钥。</p><div className="connection-state"><span className={`connection-dot ${connection.configured || apiKey ? 'online' : ''}`}/>{connection.configured ? `服务器已配置 · ${connection.model}` : apiKey ? '仅此会话有效 · 离开页面后清除' : '尚未连接 · 可先体验预置赛季'}</div><label className="form-field"><span>DeepSeek API Key</span><input type="password" value={apiKey} autoComplete="off" onChange={event => onApiKey(event.target.value)} placeholder={connection.configured ? '留空即使用本机已配置密钥' : '粘贴本次使用的密钥'}/></label><label className="form-field"><span>模型</span><select value={model} onChange={event => onModel(event.target.value)}><option value="deepseek-flash">DeepSeek Flash · 高效部署</option><option value="deepseek-v4-flash">DeepSeek V4 Flash</option><option value="deepseek-v4-pro">DeepSeek V4 Pro</option></select></label><p className="key-privacy"><ShieldCheck size={13}/> 密钥不存入 localStorage、备份文件或 Git。</p><div className="modal-actions"><button className="text-button" onClick={onClose}>返回任务大厅</button><button className="modal-submit" onClick={onApply}><Check size={15}/>应用设置</button></div></section></div>;
}

function ArchiveScreen({ state, allTasks, onRestore }: { state: LearningState; allTasks: Task[]; onRestore:(e:React.ChangeEvent<HTMLInputElement>)=>void }) {
  const campaign = state.campaign;
  const archived = allTasks.filter(task => state.progress[task.id]?.status === 'completed');
  return <section className="utility-screen"><div className="utility-hero"><span className="micro-label">学习档案</span><h2>学习记录与备份</h2><p>查看各阶段的任务、笔记和作品，或导出当前课程的备份。</p><div className="archive-summary"><span><strong>{archived.length}</strong><small>已撤离任务</small></span><span><strong>{Object.values(state.notes).filter(Boolean).length}</strong><small>知识线索记录</small></span><span><strong>{state.reviews.length}</strong><small>已建立记忆卡</small></span><button className="secondary-button" onClick={() => { const blob=new Blob([exportState(state)],{type:'application/json'}); const link=document.createElement('a'); link.href=URL.createObjectURL(blob); link.download='ninegrid-learning-backup.json'; link.click(); URL.revokeObjectURL(link.href); }}><ArrowDown size={15}/> 导出情报档案</button><label className="secondary-button upload-button"><RotateCcw size={14}/>安全还原档案<input aria-label="安全还原情报档案" type="file" accept="application/json,.json" onChange={onRestore}/></label></div></div><div className="archive-main"><div className="archive-title"><span><Layers2 size={16}/> 赛季时间线</span><span>{campaign.title} · {campaign.stages.length} 个阶段</span></div><div className="timeline">{campaign.stages.map((stage,index)=><div className="timeline-stage" key={stage.id}><div className="timeline-marker">{String(index+1).padStart(2,'0')}</div><div className="timeline-content"><span className="micro-label">已完成 {stage.tasks.filter(task=>state.progress[task.id]?.status==='completed').length}/{stage.tasks.length} 项</span><h3>{stage.title}</h3><p>{stage.description}</p>{stage.tasks.map(task=><div key={task.id} className={`archive-task ${state.progress[task.id]?.status==='completed'?'archive-task-done':''}`}><span className="task-dot dot-investigate"/><span><strong>{task.title}</strong><small>{state.progress[task.id]?.status==='completed'?'✓ 已撤离 · '+(state.progress[task.id].verification==='ai'?'DeepSeek 核验':'自行核对'):'尚未完成'}</small>{state.progress[task.id]?.evidence&&<blockquote>{state.progress[task.id].evidence}</blockquote>}{state.notes[task.id]&&<blockquote>{state.notes[task.id]}</blockquote>}</span><span>{task.xp} XP</span></div>)}</div></div>)}</div></div><div className="archive-tip"><Fingerprint size={16}/><span><strong>白月光线索网</strong><small>追踪“它是谁、从哪里来、与谁相关、下一条线索是什么”。每条行动完成后，写下一个属于自己的关联或意外发现。</small></span></div></section>;
}

function ReviewScreen({ state, cards, card, busy, frozen, notice, storageMessage, onReset, rating, onRating, answer, onAnswer, revealed, onReveal, hintUsed, onHintUsed, onComplete }: {
  state: LearningState; cards: ReviewCard[]; card?: ReviewCard; busy: boolean; frozen: boolean; notice: string; storageMessage: string; onReset: () => void;
  rating: number; onRating: (n: number) => void; answer: string; onAnswer: (value: string) => void;
  revealed: boolean; onReveal: () => void; hintUsed: boolean; onHintUsed: () => void; onComplete: (card: ReviewCard) => void;
}) {
  // Only move focus for the review action the learner requested. A draft restore
  // or a background refresh must not move the reading position.
  const prompt = useRef<HTMLHeadingElement>(null);
  const clues = useRef<HTMLElement>(null);
  const response = useRef<HTMLTextAreaElement>(null);
  const focusRequest = useRef<{ step: 'reveal' | 'discard' | 'submit'; from: HTMLButtonElement } | null>(null);
  useEffect(() => {
    const request = focusRequest.current;
    if (!request || busy) return;
    focusRequest.current = null;
    if (document.activeElement !== document.body && document.activeElement !== request.from) return;
    if (request.step === 'discard' && answer) return;
    const target = request.step === 'reveal' ? clues.current
      : request.step === 'discard' ? response.current
      : revealed ? request.from : prompt.current;
    if (!target?.isConnected) return;
    target.focus({ preventScroll: true });
    if (target === response.current || target === request.from) target.scrollIntoView?.({ block: 'center' });
    else target.parentElement?.scrollIntoView?.({ block: 'start' });
  }, [busy, answer, revealed, card?.taskId]);

  if (!card && answer) return <section className="utility-screen review-screen review-recovery">
    {notice && <p role="status">{notice}</p>}
    {storageMessage && <p className="review-storage">{storageMessage}</p>}
    <p role="status">这张卡的排期发生了变化。请先复制保留原答案，放弃后将清除这份本机草稿。</p>
    <textarea readOnly aria-label="待核对的回忆答案" value={answer} onFocus={event => event.currentTarget.select()}/>
    <button type="button" onClick={onReset} disabled={busy}>放弃旧回答并重新选题</button>
  </section>;
  const task = card && state.campaign.stages.flatMap(stage=>stage.tasks).find(item=>item.id===card.taskId);
  return <section className="utility-screen review-screen"><div className="utility-hero"><h2>闭卷复习</h2><p>写下你记得的内容，核对后再为自己评分。系统会保存回答、提示使用情况和自评，并安排下一次复习。</p></div>{notice && <p role="status">{notice}</p>}<div className="review-workspace">{task&&card?<><div className="review-focus-card"><span className="detail-tag"><Radio size={13}/> 第 {card.history.length + 1} 次回访</span><h3 ref={prompt} tabIndex={-1}>{task.recallQuestion}</h3><p>{task.curiosity}</p><label className="review-answer-label">闭卷回忆答案<small>至少 8 个字符</small><textarea ref={response} aria-label="闭卷回忆答案" readOnly={revealed || busy} maxLength={10000} value={answer} onChange={event=>onAnswer(event.target.value)} placeholder="不用写得完美；先写你真正记得的概念、步骤或判断……"/></label>
      {storageMessage && <p className="review-storage" role="status">{storageMessage}</p>}
      {!frozen && answer && <button type="button" className="text-button review-discard" onClick={event => {
        focusRequest.current = { step: 'discard', from: event.currentTarget };
        onReset();
      }} disabled={busy}>放弃未提交的回答</button>}
      {!revealed?<button className="review-cta review-submit" onClick={event => {
        focusRequest.current = { step: 'reveal', from: event.currentTarget };
        onReveal();
      }} disabled={busy||answer.trim().length<8}><Check size={15}/>锁定答案并核对</button>:<div className="review-reveal"><strong ref={clues} tabIndex={-1}>核对线索</strong><p>通过标准：{task.acceptance}</p><p>上次提交的成果：{state.progress[task.id]?.evidence||'暂无旧成果'}</p><details className="recall-hint" onToggle={event=>{if((event.currentTarget as HTMLDetailsElement).open)onHintUsed();}}><summary>查看温和提示{hintUsed?' · 已使用':''}</summary><p>{task.hint}</p></details></div>}<div className="rating-heading">对照后，这次回忆质量如何？<small>这是复习间隔的输入，不是掌握度分数。</small></div><div className="rating-options">{[{value:1,label:'完全没想起',symbol:'1'},{value:2,label:'有点模糊',symbol:'2'},{value:3,label:'想起主要思路',symbol:'3'},{value:4,label:'完整讲清楚',symbol:'4'}].map(option=><button key={option.value} aria-pressed={rating===option.value} className={`rating-option ${rating===option.value?'rating-selected':''}`} disabled={busy || frozen} onClick={()=>onRating(option.value)}><span>{option.symbol}</span>{option.label}</button>)}</div><button className="review-cta review-submit" onClick={event => {
        focusRequest.current = { step: 'submit', from: event.currentTarget };
        onComplete(card);
      }} disabled={busy||!revealed||answer.trim().length<8}><Check size={15}/>保存回答并安排下次复习</button></div><aside className="review-queue"><span className="micro-label">复习安排</span><h3>{cards.length} 张复习卡</h3>{cards.map((item,index)=><div className={`queue-item ${item.taskId===card.taskId?'queue-current':''}`} key={item.taskId}><span>{String(index+1).padStart(2,'0')}</span><span><strong>{state.campaign.stages.flatMap(stage=>stage.tasks).find(value=>value.id===item.taskId)?.title}</strong><small>预计 {new Date(item.dueAt).toLocaleDateString('zh-CN',{month:'short',day:'numeric'})} 回访 · {item.history.length} 次记录</small></span></div>)}</aside></>:<div className="review-clear"><span className="review-clear-icon"><ShieldCheck size={24}/></span><h3 ref={prompt} tabIndex={-1}>此刻没有待复习的信号。</h3><p>完成任意行动后会安排间隔回访；空档期可以休息，不必为了维持连续记录而硬学。</p><div className="rest-banner"><Headphones size={16}/>留白是复习节奏的一部分。回来时，档案还在。</div></div>}</div></section>;
}

export default App;

import { needsReasoning, reasoningRequired } from '../../shared/assessment';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, Clock3, RefreshCw, ShieldCheck, Swords } from 'lucide-react';
import { CHALLENGES, formatHafverCoins, MAX_HAFVER_COINS } from '../../shared/economy';
import type { ChallengeTier } from '../../shared/economy';
import type { LearningState } from '../../shared/types';
import { isTaskUnlocked } from '../lib/engine';
import { apiFetch } from '../lib/api';
import { readChallengeDraft, saveChallengeDraft } from '../lib/challengeDraft';
import { requestSignal } from '../lib/browserSupport';
import './EconomyScreens.css';
type Season = {
  id: string;
  title: string;
  state: LearningState;
  lifecycleStatus: 'active' | 'paused' | 'archived';
};
type Tier = (typeof CHALLENGES)[ChallengeTier] & { id: ChallengeTier; rewardExpectedRecovery?: number };
const statuses: Record<string, string> = {
  active: '作答中', evaluating: '评价中', passed: '通过', failed: '未通过',
  abandoned: '已放弃', technical_refund: '技术退款',
};
type Run = {
  id: string;
  season_id: string;
  task_id: string;
  tier: ChallengeTier;
  status: string;
  entry_fee: number | string;
  prompt: string;
  evidence?: string | null;
  evaluation?: { passed: boolean; score: number; feedback: string; gaps: string[]; nextStep: string };
  reward_item?: { name: string; rarity: string };
  deadline_at: string;
  settled_at?: string;
};

const labels: Record<string, string> = {
  'small-purple': '小紫', 'small-gold': '小金', 'large-gold': '大金', 'small-red': '小红', 'large-red': '大红',
};
const money = formatHafverCoins;
const isOpen = (run: Run) => run.status === 'active' || run.status === 'evaluating';

function matchRun(rows: Run[], previous: Run | null) {
  if (new Set(rows.map(row => row.id)).size !== rows.length ||
    rows.some(row => [row.id, row.task_id, row.season_id].some(value => typeof value !== 'string' || !value)
    || typeof row.deadline_at !== 'string' || !Number.isFinite(Date.parse(row.deadline_at))
    || !Object.hasOwn(statuses, row.status)
    || (row.status === 'evaluating' && (!row.evidence || row.evidence.trim().length < 20 || row.evidence.length > 20000))
    || !Object.hasOwn(CHALLENGES, row.tier) || typeof row.prompt !== 'string'
    || (row.evidence != null && typeof row.evidence !== 'string'))) throw Error('挑战记录不完整');
  if (!previous) return rows.find(isOpen);
  const current = rows.find(row => row.id === previous.id);
  if (!current || current.task_id !== previous.task_id || current.season_id !== previous.season_id
    || current.tier !== previous.tier || Date.parse(previous.deadline_at) !== Date.parse(current.deadline_at)
    || (previous.status === 'evaluating' && (current.status === 'active' || (current.evidence != null && current.evidence !== previous.evidence)))
    || (!isOpen(previous) && previous.status !== current.status)) throw Error('挑战记录不一致');
  return current;
}

function formatRewardEstimate(value: unknown) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_HAFVER_COINS) {
    return '暂不可用';
  }
  return `约 ${money(Math.round(value))} 币`;
}
type Props = {
  userId: string;
  account: string;
  onExit: () => void;
  onLogout: () => void;
  onNavigate: (path: string) => void;
};

export function ChallengesScreen({ userId, account, onExit, onLogout, onNavigate }: Props) {
  const [seasons, setSeasons] = useState<Season[]>([]);
  const [tiers, setTiers] = useState<Tier[]>([]);
  const [runs, setRuns] = useState<Run[]>([]);
  const [balance, setBalance] = useState(0);
  const [seasonId, setSeasonId] = useState('');
  const [taskId, setTaskId] = useState('');
  const [tierId, setTierId] = useState<ChallengeTier>('ordinary');
  const [active, setActive] = useState<Run | null>(null);
  const [answer, setAnswer] = useState('');
  const latestAnswer = useRef('');
  const [draftState, setDraftState] = useState<'empty' | 'restored' | 'saved' | 'unavailable'>('empty');
  const [otherDrafts, setOtherDrafts] = useState(new Map<string, string>());
  const pendingCopies = useRef(new Map<string, string>());
  const [cleanupFailed, setCleanupFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [checking, setChecking] = useState(true);
  const [blocked, setBlocked] = useState(true);
  const [confirming, setConfirming] = useState(false);
  const request = useRef(0);
  const writing = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const locked = busy || checking || blocked;

  function editAnswer(value: string) {
    if (!active || active.status !== 'active' || writing.current) return;
    if (error === reasoningRequired.error) setError('');
    setAnswer(value);
    latestAnswer.current = value;
    try {
      saveChallengeDraft(userId, active, value);
      setDraftState(value ? 'saved' : 'empty');
    } catch { setDraftState('unavailable'); }
  }

  function restoreAnswer(run: Run) {
    try {
      const saved = readChallengeDraft(userId, run);
      latestAnswer.current = saved;
      setAnswer(saved);
      setDraftState(saved ? 'restored' : 'empty');
    } catch {
      latestAnswer.current = '';
      setAnswer('');
      setDraftState('unavailable');
    }
  }

  function reconcileDrafts(rows: Run[], previous: Run | null) {
    // Preserve the newest text even when a previous sessionStorage write failed.
    const conflicts = new Map(pendingCopies.current);
    let cleanupFailed = false;
    for (const run of rows) {
      if (run.status === 'active') continue;
      const local = previous?.id === run.id && previous.status === 'active'
        ? latestAnswer.current : conflicts.get(run.id);
      let stored = '';
      try { stored = readChallengeDraft(userId, run); }
      catch { cleanupFailed = true; }
      const unsent = local ?? stored;
      if (unsent && run.status !== 'abandoned' && unsent !== run.evidence) {
        conflicts.set(run.id, unsent);
        if (stored !== unsent) {
          try { saveChallengeDraft(userId, run, unsent); }
          catch { cleanupFailed = true; }
        }
      } else {
        conflicts.delete(run.id);
        if (stored) {
          try { saveChallengeDraft(userId, run, ''); }
          catch { cleanupFailed = true; }
        }
      }
    }
    pendingCopies.current = conflicts;
    setOtherDrafts(conflicts);
    setCleanupFailed(cleanupFailed);
  }

  function discardOther(run: Run) {
    try {
      saveChallengeDraft(userId, run, '');
      const remaining = new Map(pendingCopies.current);
      remaining.delete(run.id);
      pendingCopies.current = remaining;
      setOtherDrafts(remaining);
    } catch { setCleanupFailed(true); }
  }

  // A reload reads the archive only. Never replay a charge or evaluation from here.
  async function refresh(previous: Run | null, uncertain = '') {
    const turn = ++request.current;
    setChecking(true);
    setConfirming(false);
    setError('');
    setNotice('');
    try {
      const signal = requestSignal(15000);
      const [catalogue, courses, wallet, history] = await Promise.all(
        ['/api/challenges', '/api/seasons', '/api/wallet', '/api/challenges/history'].map(async path => {
          const response = await apiFetch(path, { cache: 'no-store', signal, headers: { 'x-expected-user-id': userId } });
          if (response.status === 401 || response.status === 409) throw new Error('session');
          if (!response.ok) throw Error();
          return response.json();
        }),
      );
      if (turn !== request.current) return;
      const all: Run[] = history.challenges;
      const list: Season[] = courses.seasons;
      if (!Array.isArray(all) || !Array.isArray(list) || !Array.isArray(catalogue.tiers)) throw Error();
      const current = matchRun(all, previous);
      reconcileDrafts(all, previous);

      const available = list.filter(item => item.lifecycleStatus === 'active');
      const currentId = available.find(item => item.id === courses.currentSeasonId)?.id;
      const coins = wallet.wallets?.find((item: { currency: string }) => item.currency === 'learning-coin')?.balance;
      setBalance(typeof coins === 'number' || (typeof coins === 'string' && /^\d+$/.test(coins)) ? Number(coins) : NaN);
      setTiers(catalogue.tiers);
      setSeasons(list);
      setRuns(all);
      setBlocked(false);
      if (current) {
        setActive(current);
        if (!previous && current.status === 'active') restoreAnswer(current);
        if (current.status !== 'active') {
          latestAnswer.current = '';
          setAnswer('');
          setDraftState('empty');
        }
        setTierId(current.tier);
        setSeasonId(current.season_id);
        setTaskId(current.task_id);
        if (uncertain && previous && isOpen(current)) setNotice(uncertain);
      } else {
        setSeasonId(value => value || currentId || available[0]?.id || '');
        if (uncertain) {
          setBlocked(true);
          setError('还未查到本局，请先刷新挑战状态并核对余额。');
        }
      }
    } catch (failure) {
      if (turn !== request.current) return;
      setBlocked(true);
      setError(failure instanceof Error && failure.message === 'session'
        ? '登录已过期或账号已切换。请重新登录原账号，再核对本局。'
        : '暂时无法核对本局和余额，请刷新挑战状态后再操作。');
    } finally {
      if (turn === request.current) setChecking(false);
    }
  }

  useEffect(() => {
    void refresh(null);
    return () => { ++request.current; };
  }, []);
  useEffect(() => {
    const resume = () => {
      if (!document.hidden && !checking && !writing.current && !confirming) void refresh(active);
    };
    const restored = (event: PageTransitionEvent) => { if (event.persisted) resume(); };
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('pageshow', restored);
    return () => {
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('pageshow', restored);
    };
  }, [active, checking, confirming]);
  useEffect(() => {
    if (active) heading.current?.focus();
  }, [active?.id, active?.status]);
  const season = seasons.find(item => item.id === seasonId && item.lifecycleStatus === 'active');
  const ready = useMemo(() => {
    if (!season) return [];
    const { campaign, progress } = season.state;
    return campaign.stages.flatMap(stage => stage.tasks).filter(item =>
      progress[item.id]?.status !== 'completed' && isTaskUnlocked(campaign, progress, item.id));
  }, [season]);
  // Browsers display the first option even when a controlled value has no match.
  // Preview and submit that same task. A stale explicit choice requires reselection.
  const task = taskId ? ready.find(item => item.id === taskId) : ready[0];
  const activeSeason = seasons.find(item => item.id === active?.season_id);
  const activeTask = activeSeason?.state.campaign.stages.flatMap(stage => stage.tasks).find(item => item.id === active?.task_id);
  const tier = tiers.find(item => item.id === tierId);

  const validAmounts = tier && Number.isSafeInteger(tier.entryFee) && tier.entryFee > 0
    && Number.isSafeInteger(balance) && balance >= 0;
  const canEnter = !!season && !!task && !!validAmounts && balance >= tier.entryFee && !locked;

  const tasks = season?.state.campaign.stages.flatMap(stage => stage.tasks);
  const prerequisites = task?.prerequisites.map(id => tasks?.find(item => item.id === id)?.title ?? '先修任务');
  const evaluating = active?.status === 'evaluating';
  const answering = active?.status === 'active';
  const evidence = evaluating ? active?.evidence ?? '' : answer;
  const needsExplanation = answering && activeTask && evidence.trim().length >= 20 && needsReasoning(activeTask, evidence);
  const canSubmit = !locked && !needsExplanation && (answering || evaluating) && evidence.trim().length >= 20 && evidence.length <= 20000;

  async function perform(action: 'enter' | 'submit' | 'abandon') {
    if (locked || writing.current) return;
    if (action === 'enter' && (!canEnter || active || !season || !task)) return;
    if (action === 'submit' && !canSubmit) return;
    if (action === 'abandon' && (!confirming || !answering)) return;
    const entering = action === 'enter';
    const path = entering ? '/api/challenges/enter' : `/api/challenges/${active!.id}/${action}`;
    const payload = entering ? { seasonId: season!.id, taskId: task!.id, tier: tierId }
      : action === 'submit' ? { evidence } : undefined;
    writing.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const response = await apiFetch(path, {
        method: 'POST', signal: requestSignal(action === 'submit' ? 180000 : 20000),
        headers: { 'x-expected-user-id': userId, ...(payload ? { 'Content-Type': 'application/json' } : {}) },
        body: JSON.stringify(payload),
      });
      const data = await response.json();
      const code = data.code ?? data.error;
      if (entering && !response.ok) {
        if (code === 'INSUFFICIENT_BALANCE') { setError('余额不足，请核对入场费。'); return; }
        if (code === 'DAILY_CHALLENGE_LIMIT') { setError('24 小时内只能参加一局挑战。'); return; }
      }
      if (action === 'submit' && !response.ok && code === reasoningRequired.code) {
        setError(reasoningRequired.error);
        return;
      }
      const run = data.challenge;
      if (entering && response.ok && run?.status === 'active' && typeof run.id === 'string' && run.id
        && run.seasonId === season!.id && run.taskId === task!.id && run.tier === tierId
        && run.entryFee === tier?.entryFee && Number.isSafeInteger(data.balance)
        && typeof run.prompt === 'string' && Number.isFinite(Date.parse(run.deadlineAt))) {
        setActive({ ...run, season_id: run.seasonId, task_id: run.taskId, entry_fee: run.entryFee, deadline_at: run.deadlineAt });
        setBalance(data.balance);
        latestAnswer.current = '';
        setDraftState('empty');
        setAnswer('');
        return;
      }
      // A provider error alone cannot prove a refund. Match the exact run in history.
      await refresh(active, code === 'EVALUATION_IN_PROGRESS' ? '评价正在进行，请稍后刷新查看结果。'
        : '本局尚未结算，请先核对状态和余额。');
    } catch {
      await refresh(active, '没有收到完整回执，请核对当前状态后再操作。');
    } finally {
      writing.current = false;
      setBusy(false);
    }
  }

  return <main className="economy-page challenge-page">
    <header className="econ-header">
      <button onClick={onExit}><ArrowLeft size={16}/>返回课程</button>
      <div><span>九格行动</span><h1>学习挑战</h1></div>
      <div className="econ-user"><span>{account}</span><button onClick={onLogout}>退出</button></div>
    </header>
    <section className={active ? 'challenge-hero playing' : 'challenge-hero'}>
      {!active && <div>
        <h2>选一道题，检验所学</h2>
        <p>挑战不影响课程进度。通过后随机获得一件藏品，回收金额仅供参考。AI 评价可能有误。</p>
      </div>}
      <strong>哈弗币 · {money(balance)}</strong>
      <button className="econ-secondary" disabled={busy || checking} onClick={() => void refresh(active)}>
        <RefreshCw size={15}/>刷新挑战状态
      </button>
    </section>
    {error && <div className="econ-error" role="alert">{error}</div>}
    {notice && <div className="econ-notice" role="status">{notice}</div>}
    {cleanupFailed && <div className="econ-notice" role="status">无法核对此标签页中的部分草稿，请在离开前复制需要保留的内容。</div>}
    {active ? <section className="active-challenge">
      <div className="challenge-meta">
        <span>{CHALLENGES[active.tier]?.title} · {statuses[active.status]}</span>
        {(answering || evaluating) && <time dateTime={active.deadline_at}>
          <Clock3 size={15}/>截止 {new Date(active.deadline_at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' })}
        </time>}
      </div>
      <h2 ref={heading} tabIndex={-1}>{activeTask?.title ?? '本局任务'}</h2>
      <p className="challenge-prompt">{active.prompt.replace(/^基于已学习任务「([^\n]*)」独立完成挑战。\n\n/u,
        (line, title) => title === activeTask?.title ? '' : line)}</p>
      {otherDrafts.has(active.id) && <details className="challenge-draft-conflict">
        <summary>此标签页有另一份未提交的草稿</summary>
        <p>{active.evidence ? '服务器已收到不同的答案。' : '本局已结束，服务器未记录这份答案。'}这份草稿只供复制，不会用于重试。</p>
        <pre>{otherDrafts.get(active.id)}</pre>
        <button className="econ-secondary" type="button" onClick={() => discardOther(active)}>清除此草稿</button>
      </details>}
      {answering || evaluating ? <>
        <label>你的解释或成果
          <textarea value={evidence} readOnly={evaluating || busy} onChange={event => editAnswer(event.target.value)}
            minLength={20} maxLength={20000} placeholder="说明推理、步骤或成果，至少 20 个字符。" aria-describedby={needsExplanation ? 'answer-help challenge-reasoning' : 'answer-help'}/>
        </label>
        <p id="answer-help" aria-live="polite">{evaluating
          ? '答案已锁定。请先刷新查看结果。超过 3 分钟仍在评价，可用原答案重试。'
          : draftState === 'unavailable' ? '无法在此标签页保存草稿。请在离开或刷新前复制答案。'
          : draftState === 'restored' ? '已恢复此标签页的草稿，尚未提交。'
          : draftState === 'saved' ? '草稿已暂存在此标签页，尚未提交。退出账号后会清除。'
          : '此标签页会暂存输入。关闭标签页前请先复制答案。'}</p>
        {needsExplanation && <p role="status" id="challenge-reasoning">{reasoningRequired.error}</p>}
        {confirming ? <div className="challenge-confirm" role="group" aria-label="确认放弃本局">
          <p>放弃后无法恢复本局，入场费不退还。仍要放弃吗？</p>
          <div className="challenge-actions">
            <button className="econ-secondary" autoFocus disabled={busy} onClick={() => setConfirming(false)}>继续作答</button>
            <button className="econ-secondary abandon" disabled={locked} onClick={() => void perform('abandon')}>确认放弃</button>
          </div>
        </div> : <div className="challenge-actions">
          <button className="econ-primary" disabled={!canSubmit} onClick={() => void perform('submit')}>
            <ShieldCheck size={16}/>{busy ? '正在核对…' : evaluating ? '用原答案重试' : '提交并请求验收'}
          </button>
          {answering && <button className="econ-secondary" disabled={locked} onClick={() => setConfirming(true)}>放弃本局</button>}
        </div>}
      </> : <div className={`challenge-result ${active.status}`} role="status">
        <strong>{active.status === 'passed' ? '挑战通过' : active.status === 'technical_refund'
          ? '技术故障，入场费已退回' : active.status === 'abandoned' ? '已放弃本局' : '挑战未通过'}</strong>
        {active.status === 'abandoned' && <p>入场费不退还，课程进度不受影响。</p>}
        {active.evaluation && <>
          <p>{active.evaluation.feedback} · {active.evaluation.score}/100</p>
          {active.evaluation.gaps?.length > 0 && <p>待补强　{active.evaluation.gaps.join('、')}</p>}
          <p>建议　{active.evaluation.nextStep}</p>
          <small>AI 评价可能有误，请对照课程标准复核。</small>
        </>}
        {active.reward_item && <p>已获得 {active.reward_item.name} · {labels[active.reward_item.rarity]}
          <button onClick={() => onNavigate('/inventory')}>进入仓库<ArrowRight size={14}/></button></p>}
        {activeTask && Array.isArray(activeTask.objectives) && ['passed', 'failed'].includes(active.status) && <details>
          <summary>查看本课程验收标准</summary><p>{activeTask.acceptance}</p>
          <p>课程目标　{activeTask.objectives.map(objective => objective.text).join('、')}</p>
        </details>}
        <button className="econ-secondary" disabled={busy || checking} onClick={() => { setActive(null); setAnswer(''); setNotice(''); }}>返回挑战列表</button>
      </div>}
    </section> : <>
      <div className="challenge-entry">
        <div className="challenge-selectors">
          <label>参加赛季
            <select value={season?.id ?? ''} disabled={locked || !seasons.some(item => item.lifecycleStatus === 'active')}
              onChange={event => { setSeasonId(event.target.value); setTaskId(''); }}>
              {!season && <option value="" disabled>请选择进行中的赛季</option>}
              {seasons.map(item => (
                <option key={item.id} value={item.id} disabled={item.lifecycleStatus !== 'active'}>
                  {item.title}{item.lifecycleStatus === 'paused' ? '（已暂停）' : item.lifecycleStatus === 'archived' ? '（已归档）' : ''}
                </option>
              ))}
            </select>
          </label>
          <label>选择已解锁任务
            <select value={task?.id ?? ''} disabled={locked || !ready.length} onChange={event => setTaskId(event.target.value)}>
              {!task && <option value="" disabled>{ready.length ? '请重新选择任务' : '暂无可选任务'}</option>}
              {ready.map(item => <option key={item.id} value={item.id}>{item.title} · {item.minutes} 分钟</option>)}
            </select>
          </label>
        </div>
        {!ready.length && <p>当前没有可参加挑战的未完成任务。普通学习进度不受挑战失败影响。</p>}
        {task && <article className="challenge-task">
          <Swords/><div>
            <strong>{task.title}</strong><p>{task.brief}</p>
            <small>先修能力　{prerequisites?.length ? prerequisites.join('、') : '无额外先修'}</small>
          </div>
        </article>}
        <div className="challenge-tiers">
          {tiers.map(item => <button key={item.id} disabled={locked} aria-pressed={tierId === item.id}
            className={tierId === item.id ? 'selected' : ''} onClick={() => setTierId(item.id)}>
            <span>{item.title}</span><b>{money(item.entryFee)} 币</b>
            <small>建议用时 {item.minutes} 分钟</small>
            <div>{item.pool.map(entry => <span key={entry.rarity}>
              {labels[entry.rarity]} {(entry.probability * 100).toFixed(entry.probability < .01 ? 2 : 1)}%
            </span>)}</div>
            <small>奖励池回收期望 {formatRewardEstimate(item.rewardExpectedRecovery)}</small>
          </button>)}
        </div>
        <div className="challenge-fee">
          <span><Clock3/>每 24 小时最多参加一局。确认后扣除入场费，挑战失败或放弃不退款。</span>
          <button className="econ-primary" disabled={!canEnter} onClick={() => void perform('enter')}>
            确认参加 · {money(tier?.entryFee ?? 0)} 哈弗币
          </button>
          {tier && !validAmounts ? <small>请核对余额与入场费</small> : tier && balance < tier.entryFee && <small>余额不足</small>}
        </div>
      </div>
      <section className="challenge-history">
        <h2>历史挑战</h2>
        {runs.length ? runs.map(run => <article key={run.id}>
          <span>{CHALLENGES[run.tier]?.title} · {new Date(run.settled_at ?? run.deadline_at).toLocaleDateString('zh-CN')}</span>
          <b>{statuses[run.status]}</b>
          {run.reward_item && <small>{run.reward_item.name}</small>}
          {otherDrafts.has(run.id) && <small>有未提交的草稿</small>}
          {!isOpen(run) && <button className="econ-secondary" disabled={locked} onClick={() => setActive(run)}>查看结果</button>}
        </article>) : <p>暂无挑战记录。</p>}
      </section>
    </>}
    <nav className="econ-shortcuts">
      <button onClick={() => onNavigate('/inventory')}>进入仓库</button>
      <button onClick={() => onNavigate('/shop')}>物资商城</button>
      <button onClick={() => onNavigate('/profile')}>个人主页</button>
    </nav>
  </main>
}

// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CHALLENGES, poolExpectedRecovery } from '../shared/economy';
import { clearChallengeDrafts, readChallengeDraft, saveChallengeDraft } from '../src/lib/challengeDraft';
import { ChallengesScreen } from '../src/components/ChallengesScreen';

const plans = Object.entries(CHALLENGES).map(([id, value]) => ({
  id, ...value, rewardExpectedRecovery: poolExpectedRecovery(value.pool),
}));

function season(id: string, ids: string[], lifecycleStatus = 'active') {
  const tasks = ids.map(key => ({
    id: key, title: '任务' + key, brief: '练习' + key, minutes: 12, prerequisites: [] as string[],
    acceptance: '核对形状', objectives: [{ text: '区分行和列' }],
  }));
  return { id, title: '课程' + id, lifecycleStatus, state: { campaign: { stages: [{ tasks }] }, progress: {} } };
}

function renderEntry(seasons: ReturnType<typeof season>[], currentSeasonId?: string, balance = 2000000, tiers = plans) {
  const entries: unknown[] = [];
  const json = (value: unknown) => new Response(JSON.stringify(value));
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    switch (String(input)) {
      case '/api/challenges': return json({ tiers });
      case '/api/seasons': return json({ seasons, currentSeasonId });
      case '/api/wallet': return json({ wallets: [{ currency: 'learning-coin', balance }] });
      case '/api/challenges/history': return json({ challenges: [] });
      case '/api/status': return json({ accounts: true, configured: false });
      case '/api/auth/csrf': return json({ token: 'synthetic-check' });
      case '/api/challenges/enter': {
        const body = JSON.parse(String(init?.body));
        entries.push(body);
        return json({ challenge: { ...body, id: 'run', prompt: '合成挑战正文', status: 'active',
          entryFee: 100000, deadlineAt: '2030-01-01T12:00:00Z' }, balance: 1900000 });
      }
      default: throw new Error('Unexpected request in the challenge fixture');
    }
  }));
  render(<ChallengesScreen userId="user-a" account="" onExit={() => {}} onLogout={() => {}} onNavigate={() => {}} />);
  return entries;
}

const confirmEntry = () => screen.getByRole<HTMLButtonElement>('button', { name: /确认参加/ });
const selectTask = () => screen.getByLabelText<HTMLSelectElement>('选择已解锁任务');
const selectSeason = () => screen.getByLabelText<HTMLSelectElement>('参加赛季');

describe('challenge entry', () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); sessionStorage.clear(); });

  it('keeps an unsubmitted answer editable until a required explanation is present', async () => {
    const course = season('A', ['one']);
    course.state.campaign.stages[0].tasks[0].acceptance = '结果和理由都必须正确。';
    renderEntry([course]);
    await screen.findByText('普通学习挑战');
    fireEvent.click(confirmEntry());
    await screen.findByText('合成挑战正文');
    const field = screen.getByRole<HTMLTextAreaElement>('textbox', { name: '你的解释或成果' });
    const submit = screen.getByRole<HTMLButtonElement>('button', { name: '提交并请求验收' });
    const original = '我的答案为形状 (2,3)，数组结果为 [[1,2,9],[3,4,8]]。';
    fireEvent.change(field, { target: { value: original } });
    expect(submit.disabled).toBe(true);
    expect(field.readOnly).toBe(false);
    expect(field.value).toBe(original);
    expect(screen.getByText(/请保留结果/)).toBeTruthy();
    fireEvent.change(field, { target: { value: original + '第二个数组逐行接到右边。' } });
    expect(submit.disabled).toBe(false);
    expect(screen.queryByText(/请保留结果/)).toBeNull();
  });

  it('previews the sole available task and only debits after explicit confirmation', async () => {
    const entries = renderEntry([season('A', ['one'])]);
    await screen.findByText('普通学习挑战');
    expect(selectTask().value).toBe('one');
    expect(screen.queryByText('练习one')).toBeTruthy();
    expect(confirmEntry().disabled).toBe(false);
    expect(entries).toHaveLength(0);
    fireEvent.click(confirmEntry());
    await screen.findByText('合成挑战正文');
    expect(entries).toEqual([{ seasonId: 'A', taskId: 'one', tier: 'ordinary' }]);
  });

  it('prefers the current active season and never carries a task across season changes', async () => {
    const entries = renderEntry([season('A', ['one']), season('B', ['two', 'three'])], 'B');
    await screen.findByText('普通学习挑战');
    expect(selectSeason().value).toBe('B');
    expect(selectTask().value).toBe('two');
    fireEvent.change(selectTask(), { target: { value: 'three' } });
    expect(screen.queryByText('练习three')).toBeTruthy();
    fireEvent.change(selectSeason(), { target: { value: 'A' } });
    expect(selectTask().value).toBe('one');
    expect(screen.queryByText('练习three')).toBeNull();
    fireEvent.click(confirmEntry());
    await waitFor(() => expect(entries).toEqual([{ seasonId: 'A', taskId: 'one', tier: 'ordinary' }]));
  });

  it('skips paused and archived seasons and disables a season with no eligible task', async () => {
    const entries = renderEntry([season('P', ['old'], 'paused'), season('X', ['past'], 'archived'),
      season('A', []), season('B', ['one'])], 'P');
    await screen.findByText('普通学习挑战');
    expect(selectSeason().value).toBe('A');
    expect(selectTask().disabled).toBe(true);
    expect(confirmEntry().disabled).toBe(true);
    expect(screen.queryByText(/当前没有可参加挑战/)).toBeTruthy();
    for (const option of Array.from(selectSeason().options)) {
      if (option.value === 'P' || option.value === 'X') expect(option.disabled).toBe(true);
    }
    fireEvent.change(selectSeason(), { target: { value: 'B' } });
    expect(selectTask().value).toBe('one');
    expect(entries).toHaveLength(0);
  });

  it('offers no entry when the only season is read-only', async () => {
    const entries = renderEntry([season('X', ['one'], 'archived')]);
    await screen.findByText('普通学习挑战');
    expect(selectTask().disabled).toBe(true);
    expect(selectTask().value).toBe('');
    expect(confirmEntry().disabled).toBe(true);
    expect(entries).toHaveLength(0);
  });

  it.each([[50.5, 12], [2000000, 12.5], [2000000, -2], [1, 100000]])(
    'blocks an invalid or insufficient balance or fee (%s, %s)', async (balance, entryFee) => {
      const entries = renderEntry([season('A', ['one', 'two'])], 'A', balance, [{ ...plans[0], entryFee }]);
      await screen.findByText('普通学习挑战');
      fireEvent.change(selectTask(), { target: { value: 'two' } });
      expect(confirmEntry().disabled).toBe(true);
      fireEvent.click(confirmEntry());
      expect(entries).toHaveLength(0);
    }
  );
});

type HistoryRow = {
  id: string; season_id: string; task_id: string; tier: string; status: string;
  entry_fee: number; prompt: string; deadline_at: string; evidence?: string | null;
  evaluation?: { feedback: string; score: number; gaps: string[]; nextStep: string };
};

const activeRun: HistoryRow = {
  id: 'this-run', season_id: 'A', task_id: 'one', tier: 'ordinary', status: 'active',
  entry_fee: 100000, prompt: '构造一张表。\n分别说明行和列。', deadline_at: '2030-03-04T09:00:00Z',
};
const answerText = '我写出了一个三行两列的数组，分别按行和按列核对各自的合计数。';

function runFixture(initial: HistoryRow[] = [activeRun], userId = "user-a") {
  const writes: {path: string; body?: unknown}[] = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const state = {
    rows: initial, balance: 1900000, reads: 0, unavailable: false, changed: false,
    post: async (_path: string): Promise<Response> => { throw new Error('lost response'); },
  };
  const course = season('A', ['one', 'prereq-code']);
  const [task, prerequisite] = course.state.campaign.stages[0].tasks;
  task.prerequisites = ['prereq-code'];
  prerequisite.title = '读取表格';
  course.state.progress = { 'prereq-code': { status: 'completed' } };
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (init?.method === 'POST') {
      writes.push({ path, body: init.body ? JSON.parse(String(init.body)) : undefined });
      return state.post(path);
    }
    switch (path) {
      case '/api/challenges': return json({ tiers: plans });
      case '/api/seasons': return json({ seasons: [course], currentSeasonId: 'A' });
      case '/api/wallet': return json({ wallets: [{ currency: 'learning-coin', balance: state.balance }] });
      case '/api/challenges/history':
        state.reads++;
        if (state.changed) return json({ code: "ACCOUNT_CHANGED" }, 409);
        return state.unavailable ? new Response('Unavailable', { status: 503 }) : json({ challenges: state.rows });
      case '/api/status': return json({ accounts: true, configured: false });
      case '/api/auth/csrf': return json({ token: 'synthetic' });
      default: throw new Error('Unexpected challenge request');
    }
  }));
  render(<ChallengesScreen key={userId} userId={userId} account="" onExit={() => {}} onLogout={() => {}} onNavigate={() => {}} />);
  return { state, writes, json };
}

const answerField = () => screen.findByRole<HTMLTextAreaElement>('textbox', { name: '你的解释或成果' });
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });
const readAgain = async () => {
  fireEvent.click(button('刷新挑战状态'));
  await waitFor(() => expect(button('刷新挑战状态').disabled).toBe(false));
};

describe('challenge recovery and readable states', () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); sessionStorage.clear(); });

  it('shows the prerequisite title and suggested time without an unavailable hint count', async () => {
    runFixture([]);
    await screen.findByText('普通学习挑战');
    expect(screen.queryByText(/先修.*读取表格/)).toBeTruthy();
    expect(screen.queryByText(/prereq-code/)).toBeNull();
    expect(screen.queryByText(/建议用时 20 分钟/)).toBeTruthy();
    expect(screen.queryByText(/提示 \d+ 次/)).toBeNull();
  });

  it('recovers an entry whose reply was lost from history, without another debit', async () => {
    const { state, writes } = runFixture([]);
    state.post = async () => {
      state.rows = [activeRun];
      throw new Error('network lost after commit');
    };
    await screen.findByText('普通学习挑战');
    fireEvent.click(confirmEntry());
    await answerField();
    expect(screen.queryByText(/ORDINARY|· ACTIVE|network lost/)).toBeNull();
    expect(screen.getByRole('heading', { name: '任务one' })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(writes.map(row => row.path)).toEqual(['/api/challenges/enter']);
    expect(state.reads).toBe(2);
  });

  it('blocks a second entry on an unconfirmed response until a successful status check', async () => {
    const { state, writes } = runFixture([]);
    state.post = async () => {
      state.unavailable = true;
      return new Response('<html>ignored</html>', { status: 502 });
    };
    await screen.findByText('普通学习挑战');
    fireEvent.click(confirmEntry());
    await screen.findByRole('alert');
    expect(confirmEntry().disabled).toBe(true);
    state.unavailable = false;
    state.rows = [activeRun];
    await readAgain();
    await answerField();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(writes).toHaveLength(1);
  });

  it('preserves the draft on same-run refresh and looks up the exact settled run', async () => {
    const { state, writes } = runFixture();
    const field = await answerField();
    fireEvent.change(field, { target: { value: answerText } });
    await readAgain();
    expect((await answerField()).value).toBe(answerText);
    state.rows = [{ ...activeRun, id: 'elsewhere', status: 'failed' }, {
      ...activeRun, status: 'passed', evaluation: { score: 85, feedback: '已通过交叉检查', gaps: [], nextStep: '继续练习' },
    }];
    await readAgain();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByText(/已通过交叉检查/)).toBeTruthy();
    expect(writes).toHaveLength(0);
  });

  it('does not attach the unsent draft to another run when the original drops out of history', async () => {
    const { state, writes } = runFixture();
    fireEvent.change(await answerField(), { target: { value: answerText } });
    state.rows = [{ ...activeRun, id: 'unrelated', task_id: 'other' }];
    await readAgain();
    expect(screen.queryByRole('alert')).toBeTruthy();
    expect((await answerField()).value).toBe(answerText);
    expect(button('提交并请求验收').disabled).toBe(true);
    expect(button('放弃本局').disabled).toBe(true);
    expect(writes).toHaveLength(0);
  });

  it('confirms a lost submit by reading history and never automatically resubmits', async () => {
    const { state, writes } = runFixture();
    state.post = async () => {
      state.rows = [{ ...activeRun, status: 'failed' }];
      throw new Error('lost after settlement');
    };
    fireEvent.change(await answerField(), { target: { value: answerText } });
    fireEvent.click(button('提交并请求验收'));
    await screen.findByText('挑战未通过');
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(writes).toEqual([{ path: '/api/challenges/this-run/submit', body: { evidence: answerText } }]);
  });

  it('does not promise a refund on evaluation errors without a matching terminal record', async () => {
    const { state, writes, json } = runFixture();
    state.post = async () => {
      state.rows = [{ ...activeRun, status: 'evaluating', evidence: answerText }];
      return json({ error: 'CHALLENGE_EVALUATION_INVALID' }, 502);
    };
    fireEvent.change(await answerField(), { target: { value: answerText } });
    fireEvent.click(button('提交并请求验收'));
    await screen.findByRole('button', { name: '用原答案重试' });
    expect(screen.queryByText(/已退款|已退回|已自动退回|EVALUATION_INVALID/)).toBeNull();
    expect((await answerField()).readOnly).toBe(true);
    expect(screen.queryByRole('button', { name: '放弃本局' })).toBeNull();
    state.rows = [{ ...activeRun, status: 'technical_refund' }];
    state.balance = 2000000;
    await readAgain();
    expect(screen.getByText(/已退款|已退回/)).toBeTruthy();
    expect(screen.getByText(/2,000,000/)).toBeTruthy();
    expect(writes).toHaveLength(1);
  });

  it('retries only the locked, unmodified evidence and accepts the matching result', async () => {
    const original = '  ' + answerText + '\n';
    const { state, writes, json } = runFixture([{ ...activeRun, status: 'evaluating', evidence: original }]);
    const field = await answerField();
    expect(field.readOnly).toBe(true);
    expect(field.value).toBe(original);
    state.post = async () => {
      state.rows = [{ ...activeRun, status: 'passed' }];
      return json({ challenge: { id: activeRun.id, status: 'passed' } });
    };
    expect(writes).toHaveLength(0);
    fireEvent.click(button('用原答案重试'));
    await screen.findByText('挑战通过');
    expect(writes).toEqual([{ path: '/api/challenges/this-run/submit', body: { evidence: original } }]);
  });

  it('requires deliberate confirmation before abandoning and recovers a lost reply', async () => {
    const { state, writes } = runFixture();
    state.post = async () => {
      state.rows = [{ ...activeRun, status: 'abandoned' }];
      throw new Error('lost');
    };
    fireEvent.change(await answerField(), { target: { value: answerText } });
    fireEvent.click(button('放弃本局'));
    fireEvent.click(button('继续作答'));
    expect(writes).toHaveLength(0);
    expect((await answerField()).value).toBe(answerText);
    fireEvent.click(button('放弃本局'));
    fireEvent.click(button('确认放弃'));
    await screen.findByText('已放弃本局');
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(writes.map(row => row.path)).toEqual(['/api/challenges/this-run/abandon']);
  });
});

describe('settled challenge history', () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); sessionStorage.clear(); });

  it('opens the result after a full reload without writing or losing the list', async () => {
    const { writes } = runFixture([{ ...activeRun, status: 'passed', evaluation: {
      score: 82, feedback: '形状正确', gaps: ['缺少示意图'], nextStep: '补上图例',
    } }]);
    fireEvent.click(await screen.findByRole('button', { name: '查看结果' }));
    expect(screen.getByText(/形状正确/)).toBeTruthy();
    expect(screen.getByText(/区分行和列/)).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.click(button('返回挑战列表'));
    expect(screen.queryByRole('button', { name: '查看结果' })).toBeTruthy();
    expect(writes).toHaveLength(0);
  });

  it('keeps the confirmed terminal result if a subsequent history read goes backwards', async () => {
    const { state, writes } = runFixture();
    await answerField();
    state.rows = [{ ...activeRun, status: 'technical_refund' }];
    await readAgain();
    expect(screen.getByText(/入场费已退回/)).toBeTruthy();
    state.rows = [activeRun];
    await readAgain();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('alert')).toBeTruthy();
    expect(writes).toHaveLength(0);
  });

  it('keeps unknown run states read-only instead of showing a fresh purchase', async () => {
    const { writes } = runFixture([{ ...activeRun, status: 'unknown' }]);
    await screen.findByRole('alert');
    expect(screen.queryByText(/unknown/)).toBeNull();
    const charge = screen.queryByRole<HTMLButtonElement>('button', { name: /确认参加/ });
    expect(charge?.disabled ?? true).toBe(true);
    expect(writes).toHaveLength(0);
  });
});

describe('tab-scoped challenge drafts', () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); sessionStorage.clear(); });

  it('restores exact whitespace after remount only for the same account, run, course, task and tier', async () => {
    runFixture();
    const exact = '  ' + answerText + '\n';
    fireEvent.change(await answerField(), { target: { value: exact } });
    expect(screen.getByText(/已暂存在此标签页/)).toBeTruthy();
    for (const [owner, run] of [
      ['user-b', activeRun], ['user-a', { ...activeRun, id: 'other' }],
      ['user-a', { ...activeRun, season_id: 'another' }], ['user-a', { ...activeRun, task_id: 'other' }],
      ['user-a', { ...activeRun, tier: 'confidential' }],
    ] as const) {
      cleanup();
      runFixture([run], owner);
      expect((await answerField()).value).toBe('');
    }
    cleanup();
    const { writes } = runFixture();
    expect((await answerField()).value).toBe(exact);
    expect(screen.getByText(/已恢复此标签页的草稿/)).toBeTruthy();
    fireEvent.change(await answerField(), { target: { value: '' } });
    expect(sessionStorage.length).toBe(0);
    expect(writes).toHaveLength(0);
  });

  it('reads on foreground and never submits a local draft for a locked answer from another session', async () => {
    const { state, writes } = runFixture();
    const other = answerText + ' 另一端先交卷。';
    fireEvent.change(await answerField(), { target: { value: answerText } });
    state.rows = [{ ...activeRun, status: 'evaluating', evidence: other }];
    fireEvent(document, new Event('visibilitychange'));
    await screen.findByText('此标签页有另一份未提交的草稿');
    expect((await answerField()).value).toBe(other);
    expect((await answerField()).readOnly).toBe(true);
    expect(writes).toHaveLength(0);
    state.rows = [{ ...activeRun, status: 'passed', evidence: other }];
    await readAgain();
    fireEvent.click(screen.getByText('此标签页有另一份未提交的草稿'));
    expect(screen.getByText(answerText)).toBeTruthy();
    fireEvent.click(button('清除此草稿'));
    expect(sessionStorage.length).toBe(0);
    expect(writes).toHaveLength(0);
  });

  it('removes confirmed and abandoned drafts, even if the original response was lost', async () => {
    for (const status of ['passed', 'failed', 'technical_refund', 'abandoned']) {
      runFixture();
      fireEvent.change(await answerField(), { target: { value: answerText } });
      expect(sessionStorage.length).toBe(1);
      cleanup();
      runFixture([{ ...activeRun, status, evidence: status === 'abandoned' ? null : answerText }]);
      await screen.findByRole('button', { name: '查看结果' });
      expect(sessionStorage.length).toBe(0);
      cleanup();
    }
  });

  it('keeps text editable when storage fails and keeps the warning through a same-run refresh', async () => {
    const { writes } = runFixture();
    const field = await answerField();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
    fireEvent.change(field, { target: { value: answerText } });
    await readAgain();
    expect((await answerField()).value).toBe(answerText);
    expect(screen.getByText(/无法在此标签页保存草稿/)).toBeTruthy();
    expect(button('提交并请求验收').disabled).toBe(false);
    expect(writes).toHaveLength(0);
  });

  it('keeps the newest in-memory conflict through repeated refreshes with storage full', async () => {
    const { state, writes } = runFixture();
    const field = await answerField();
    fireEvent.change(field, { target: { value: '初版' } });
    const blocked = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw Error('quota'); });
    fireEvent.change(field, { target: { value: answerText } });
    state.rows = [{ ...activeRun, status: 'evaluating', evidence: answerText + '已交卷' }];
    await readAgain();
    await readAgain();
    expect(screen.getByText(answerText)).toBeTruthy();
    blocked.mockRestore();
    state.rows = [{ ...state.rows[0], status: 'passed' }];
    await readAgain();
    expect(readChallengeDraft('user-a', activeRun)).toBe(answerText);
    fireEvent.click(screen.getByText('此标签页有另一份未提交的草稿'));
    fireEvent.click(button('清除此草稿'));
    await readAgain();
    expect(screen.queryByText(answerText)).toBeNull();
    expect(writes).toHaveLength(0);
  });

  it('preserves a draft for copying when the deadline passes before delivery', async () => {
    const { state } = runFixture();
    fireEvent.change(await answerField(), { target: { value: answerText } });
    state.rows = [{ ...activeRun, status: 'failed', evidence: null }];
    await readAgain();
    expect(screen.getByText(/服务器未记录这份答案/)).toBeTruthy();
    expect(readChallengeDraft('user-a', activeRun)).toBe(answerText);
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('blocks ambiguous, missing and changed history without clearing the local draft', async () => {
    const { state, writes } = runFixture();
    fireEvent.change(await answerField(), { target: { value: answerText } });
    for (const rows of [[], [activeRun, activeRun], [{ ...activeRun, deadline_at: 'invalid' }],
      [{ ...activeRun, deadline_at: '2030-03-04T09:01:00Z' }], [{ ...activeRun, status: 'evaluating' }]]) {
      state.rows = rows;
      await readAgain();
      expect(screen.getByRole('alert')).toBeTruthy();
      expect(button('提交并请求验收').disabled).toBe(true);
      expect((await answerField()).value).toBe(answerText);
      expect(readChallengeDraft('user-a', activeRun)).toBe(answerText);
    }
    expect(writes).toHaveLength(0);
  });

  it('does not restore or overwrite an invalid identity', async () => {
    runFixture();
    fireEvent.change(await answerField(), { target: { value: answerText } });
    const key = sessionStorage.key(0)!;
    const invalid = JSON.stringify({ identity: 'someone-else', answer: 'private' });
    sessionStorage.setItem(key, invalid);
    cleanup();
    runFixture();
    expect((await answerField()).value).toBe('');
    expect(screen.getByText(/无法在此标签页保存草稿/)).toBeTruthy();
    fireEvent.change(await answerField(), { target: { value: answerText } });
    expect(sessionStorage.getItem(key)).toBe(invalid);
  });

  it('clears only the signed-out account and never restores an answer before confirmed history', async () => {
    saveChallengeDraft('user-a', activeRun, answerText);
    saveChallengeDraft('user-b', activeRun, 'other draft');
    sessionStorage.setItem('unrelated', 'unchanged');
    expect(clearChallengeDrafts('user-a')).toBe(true);
    expect(readChallengeDraft('user-a', activeRun)).toBe('');
    expect(readChallengeDraft('user-b', activeRun)).toBe('other draft');
    expect(sessionStorage.getItem('unrelated')).toBe('unchanged');
    const { writes } = runFixture([], 'user-b');
    await screen.findByText('普通学习挑战');
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(writes).toHaveLength(0);
  });

  it('disables writes when a different account is now signed in', async () => {
    const { state, writes } = runFixture();
    fireEvent.change(await answerField(), { target: { value: answerText } });
    state.changed = true;
    await readAgain();
    expect(screen.getByRole('alert').textContent).toContain('重新登录原账号');
    expect(button('提交并请求验收').disabled).toBe(true);
    expect((await answerField()).value).toBe(answerText);
    expect(writes).toHaveLength(0);
    for (const [path, options] of vi.mocked(fetch).mock.calls) {
      if (!String(path).startsWith('/api/auth') && path !== '/api/status') {
        expect(new Headers(options?.headers).get('x-expected-user-id')).toBe('user-a');
      }
    }
  });
});

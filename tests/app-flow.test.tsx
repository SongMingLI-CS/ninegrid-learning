// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../src/App';
import { completeTask, createProgressForCampaign, markSelfChecked, rateReview, setEvidence, updateObjective } from '../src/lib/engine';
import { createInitialState, exportState, setStorageScope } from '../src/lib/storage';
import { NUMPY_DEMO_CAMPAIGN } from '../src/lib/numpyDemo';

function stubOfflineApi() {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    if (String(input) === '/api/status') return new Response(JSON.stringify({ configured: false, model: 'deepseek-flash', accounts: false }), { status: 200 });
    return new Response(JSON.stringify({ error: 'API_KEY_MISSING' }), { status: 503 });
  }));
}
function openFirstNumpyTask() {
  const row = Array.from(document.querySelectorAll<HTMLButtonElement>('.mission-row')).find(button => button.textContent?.includes('校准仪表：读懂 shape 与 axis'));
  if (!row) throw new Error('NumPy mainline task row was not rendered');
  fireEvent.click(row);
}

describe('NumPy learning flow in the interface', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    stubOfflineApi();
  });
  afterEach(() => { cleanup(); setStorageScope(); vi.unstubAllGlobals(); });

  it('switches stage and route previews in sync with the active row without starting a task', async () => {
    render(<App/>);
    await screen.findByText('访客 · 本机模式');
    fireEvent.click(within(screen.getByRole('navigation', { name: '主导航' })).getByRole('button', { name: '课程总览' }));
    const before = JSON.stringify(localStorage);
    const stage = screen.getByRole('combobox', { name:'切换课程阶段' });
    const route = screen.getByRole('combobox', { name:'切换任务路线' });
    const second = NUMPY_DEMO_CAMPAIGN.stages[1];
    const branch = second.chains!.find(c => c.track === 'branch')!;
    fireEvent.change(stage, { target:{ value:second.id } });
    expect(document.querySelector('.mission-active.mission-locked')?.getAttribute('data-task-id')).toBe(second.mainlineTaskIds![0]);
    fireEvent.change(route, { target:{ value:branch.id } });
    expect(document.querySelector('.mission-active')?.getAttribute('data-task-id')).toBe(branch.taskIds[0]);
    expect(document.querySelector('.detail-title')?.textContent).toBe(second.tasks.find(t => t.id === branch.taskIds[0])?.title);
    expect((screen.getByLabelText('行动记录与撤离证据') as HTMLTextAreaElement).disabled).toBe(true);
    expect(document.querySelector('.lesson-workspace')).toBeNull();
    expect(JSON.stringify(localStorage)).toBe(before);
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('/lesson'))).toBe(false);
  });

  it('keeps the selected desktop route, keyboard focus, and preview in agreement', async () => {
    render(<App/>);
    await screen.findByText('访客 · 本机模式');
    fireEvent.click(within(screen.getByRole('navigation', { name: '主导航' })).getByRole('button', { name: '课程总览' }));
    const tabs = screen.getAllByRole('tab');
    const preview = () => document.querySelector('.mission-active strong')?.textContent;
    const original = preview();
    fireEvent.click(tabs[1]);
    expect(preview()).toBeTruthy();
    expect(preview()).not.toBe(original);
    expect(document.querySelector('.detail-title')?.textContent).toBe(preview());
    fireEvent.keyDown(tabs[1],{ key:'ArrowLeft' });
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(tabs[0]);
    expect(preview()).toBe(original);
    expect(document.querySelector('.lesson-workspace')).toBeNull();
  });

  it('locates a matching task without opening a lesson, saving progress or losing a draft', async () => {
    render(<App/>);
    await screen.findByText('访客 · 本机模式');
    fireEvent.click(within(screen.getByRole('navigation', { name: '主导航' })).getByRole('button', { name: '课程总览' }));
    fireEvent.change(screen.getByLabelText('行动记录与撤离证据'), { target: { value: '保留我写了一半的练习' } });
    const before = JSON.stringify(localStorage);
    const open = screen.getByRole('button', { name: '搜索任务' });
    fireEvent.click(open);
    const dialog = within(screen.getByRole('dialog', { name: '搜索任务' }));
    const box = dialog.getByRole('combobox', { name: '搜索关键词' });
    expect(document.activeElement).toBe(box);
    fireEvent.change(box, { target: { value: 'ＳＨＡＰＥ   AXIS' } });
    expect(within(dialog.getByRole('listbox')).getAllByRole('option')[0].textContent).toContain('校准仪表');
    fireEvent.keyDown(box, { key: 'Enter', isComposing: true });
    expect(screen.getByRole('dialog')).toBeTruthy();
    fireEvent.change(box, { target: { value: '一条肯定不存在的任务' } });
    expect(within(dialog.getByRole('listbox')).queryByRole('option')).toBeNull();
    fireEvent.keyDown(box, { key: 'Enter' });
    fireEvent.click(dialog.getByRole('button', { name: '重置筛选' }));
    fireEvent.change(dialog.getByLabelText('任务状态'), { target: { value: 'locked' } });
    fireEvent.change(dialog.getByLabelText('任务路线'), { target: { value: 'branch' } });
    const target = NUMPY_DEMO_CAMPAIGN.stages[2].tasks.find(item => item.track === 'branch')!;
    fireEvent.change(box, { target: { value: target.title } });
    expect(within(dialog.getByRole('listbox')).getAllByRole('option')[0].textContent).toContain('待解锁');
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(document.activeElement?.getAttribute('data-task-id')).toBe(target.id));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.querySelector('.mission-active.mission-locked')?.textContent).toContain(target.title);
    expect((screen.getByLabelText('行动记录与撤离证据') as HTMLTextAreaElement).disabled).toBe(true);
    expect(JSON.stringify(localStorage)).toBe(before);
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('/api/lesson'))).toBe(false);
    fireEvent.click(open);
    const input = screen.getByRole('combobox', { name: '搜索关键词' });
    fireEvent.change(input, { target: { value: '校准仪表' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect((screen.getByLabelText('行动记录与撤离证据') as HTMLTextAreaElement).value).toBe('保留我写了一半的练习');
  });

  it('moves between task matches by keyboard and returns to the opener on cancel', async () => {
    render(<App/>);
    await screen.findByText('访客 · 本机模式');
    const open = screen.getByRole('button', { name: '搜索任务' });
    fireEvent.click(open);
    const dialog = within(screen.getByRole('dialog', { name: '搜索任务' }));
    const input = dialog.getByRole('combobox', { name: '搜索关键词' });
    const options = within(dialog.getByRole('listbox')).getAllByRole('option');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.getAttribute('aria-activedescendant')).toBe(options[1].id);
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(input.getAttribute('aria-activedescendant')).toBe(options[0].id);
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(open));
  });

  it('keeps guest rewards local and routes to a usable archive', async () => {
    vi.stubGlobal('scrollTo', vi.fn());
    render(<App/>);
    expect(await screen.findByText('访客 · 本机模式')).toBeTruthy();
    expect(screen.queryByText('固定服务器余额')).toBeNull();
    expect(screen.queryByRole('button', { name: '进入完整仓库' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '查看本机学习档案' }));
    expect(await screen.findByRole('heading', { name: '学习记录与备份' })).toBeTruthy();
  });

  it('keeps focus in settings and restores the opener on Escape', async () => {
    render(<App/>);
    const trigger = await screen.findByRole('button', { name: '连接设置' });
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = await screen.findByRole('dialog');
    expect(dialog.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('counts an earlier forgotten review even when spaced repetition resets', async () => {
    let state = createInitialState();
    state.campaign = NUMPY_DEMO_CAMPAIGN;
    state.progress = createProgressForCampaign(NUMPY_DEMO_CAMPAIGN);
    const task = NUMPY_DEMO_CAMPAIGN.stages[0].tasks[0];
    state.progress[task.id] = {
      completedObjectives: task.objectives.map(item => item.id),
      evidence: '记录了每个维度的长度，并在数组上运行求和核对预测。', status: 'active',
    };
    state = completeTask(state, task.id, 'self', new Date(Date.now() - 5 * 86400000));
    state = rateReview(state, task.id, 1, new Date(Date.now() - 3 * 86400000), { answer: '第一次没有独立想起来。' });
    expect(state.reviews[0].repetitions).toBe(0);
    window.localStorage.setItem('ninegrid.learning.v1', exportState(state));
    render(<App/>);
    const nav = await screen.findByRole('navigation', { name: '主导航' });
    fireEvent.click(within(nav).getByRole('button', { name: '今日节目表' }));
    fireEvent.click(await screen.findByRole('button', { name: `开始复习${task.title}` }));
    expect(screen.getByText('第 2 次回访')).toBeTruthy();
  });

  it('returns focus after closing mobile navigation and dismisses it on outside input', async () => {
    render(<App/>);
    const toggle = await screen.findByRole('button', { name: '打开导航' });
    const nav = screen.getByRole('navigation', { name: '主导航' });
    expect(toggle.getAttribute('aria-controls')).toBe(nav.id);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const today = within(nav).getByRole('button', { name: '今日节目表' });
    today.focus();
    fireEvent.keyDown(today, { key: 'Escape' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(toggle);
    fireEvent.click(toggle);
    fireEvent.pointerDown(document.body);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle);
    fireEvent.click(today);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(await screen.findByText(/实时推荐/)).toBeTruthy();
  });

  it('starts with a beginner-aware NumPy blueprint, records a completion, reloads it, and switches goals', async () => {
    const view = render(<App/>);
    expect(await screen.findByRole('heading', { name: 'NumPy 数据准备行动' })).toBeTruthy();
    fireEvent.click(within(screen.getByRole('navigation', { name: '主导航' })).getByRole('button', { name: '课程总览' }));
    openFirstNumpyTask();
    expect(await screen.findByRole('heading', { name: '校准仪表：读懂 shape 与 axis' })).toBeTruthy();
    expect(screen.getByText(/shape 是每个维度的长度/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '展开中文辅助' }));
    expect(screen.getByText('shape')).toBeTruthy();
    fireEvent.click(screen.getAllByRole('checkbox')[0]);
    await waitFor(() => expect(JSON.parse(window.localStorage.getItem('ninegrid.learning.v1') ?? '{}').progress['numpy-read-shape'].completedObjectives).toEqual(['numpy-read-shape-outcome']));
    const evidence = '我创建了一个 3×2 ndarray，预测 axis=1 会得到三个值，运行后核对 shape 和结果。';
    fireEvent.change(screen.getByRole('textbox', { name: '学习答案与成果' }), { target: { value: evidence } });
    fireEvent.click(screen.getByRole('button', { name: '我已独立完成 · 自评' }));
    expect(screen.getByText(/这不是 AI 掌握度/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '结算任务与奖励' }));
    await waitFor(() => expect(screen.getByText(/成果已保存 · 由你自行完成/)).toBeTruthy());
    expect(screen.getByRole('button', { name: '查找复习视频' }).getAttribute('aria-expanded')).toBe('false');
    expect(window.localStorage.getItem('ninegrid.learning.v1')).toContain(evidence);
    await waitFor(() => expect(window.localStorage.getItem('ninegrid.learning.v1')).toContain(evidence));
    fireEvent.click(within(screen.getByRole('navigation', { name: '主导航' })).getByRole('button', { name: '今日节目表' }));
    expect(await screen.findByText(/实时推荐/)).toBeTruthy();
    expect(screen.getByText('建立测量样本：从 Python 列表创建数组')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '开始推荐任务建立测量样本：从 Python 列表创建数组' }));
    expect(await screen.findByRole('heading', { name: '建立测量样本：从 Python 列表创建数组' })).toBeTruthy();

    view.unmount();
    render(<App/>);
    await screen.findByRole('heading', { name: 'NumPy 数据准备行动' });
    fireEvent.click(within(screen.getByRole('navigation', { name: '主导航' })).getByRole('button', { name: '课程总览' }));
    openFirstNumpyTask();
    expect((await screen.findByRole('textbox', { name: '学习答案与成果' }) as HTMLTextAreaElement).value).toBe(evidence);
    const switcher = screen.getByRole('combobox', { name: '切换学习目标' });
    fireEvent.change(switcher, { target: { value: 'python-intelligence' } });
    await screen.findByRole('heading', { name: '情报归档行动' });
    fireEvent.change(screen.getByRole('combobox', { name: '切换学习目标' }), { target: { value: 'numpy-data-ops-v3' } });
    await screen.findByRole('heading', { name: 'NumPy 数据准备行动' });
    const restored = JSON.parse(window.localStorage.getItem('ninegrid.learning.v1') ?? '{}');
    expect(restored.campaign.id).toBe('numpy-data-ops-v3');
    expect(restored.progress['numpy-read-shape'].evidence).toBe(evidence);
  });

  it('explains full mainline completion and separates optional branch task counts', async () => {
    render(<App/>);
    await screen.findByRole('heading', { name: 'NumPy 数据准备行动' });
    fireEvent.click(within(screen.getByRole('navigation', { name: '主导航' })).getByRole('button', { name: '课程总览' }));
    expect(screen.getByText(/主线\s+0\s*\/\s*15\s*项完成 · 全部\s+24\s*项 · 支线自愿/)).toBeTruthy();
    expect(screen.getByRole('tab', { name: /主线 · 主线 · 数组构造、形状与数据类型/ })).toBeTruthy();
    expect(screen.getByRole('tab', { name: /支线 · 支线 · 应用探索/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: '收起已完成' })).toBeTruthy();
  });

  it('keeps the draft editable when the server asks for reasoning, without triggering adaptation', async () => {
    const submitted = '我填入了题目所求的所有数值，当前这份结果还缺少计算过程。';
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/api/status') return Response.json({ configured: true, accounts: false });
      if (String(input) === '/api/evaluate') return Response.json({ code: 'REASONING_REQUIRED' }, { status: 422 });
      return Response.json({}, { status: 503 });
    }));
    render(<App/>);
    await screen.findByRole('heading', { name: 'NumPy 数据准备行动' });
    fireEvent.click(within(screen.getByRole('navigation', { name: '主导航' })).getByRole('button', { name: '课程总览' }));
    openFirstNumpyTask();
    const field = screen.getByRole<HTMLTextAreaElement>('textbox', { name: '学习答案与成果' });
    fireEvent.change(field, { target: { value: submitted } });
    fireEvent.click(screen.getByRole('button', { name: '提交给 AI 核验' }));
    await screen.findByText('请补充推理依据');
    expect(field.value).toBe(submitted);
    expect(field.disabled).toBe(false);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '结算任务与奖励' }).disabled).toBe(true);
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url) === '/api/adapt')).toBe(false);
    expect(screen.queryByText(/检查 API Key 与网络连接/)).toBeNull();
  });

  it('keeps a result-only draft editable, then allows an explained correction at the original threshold', async () => {
    const attempts: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === '/api/status') return Response.json({ configured: true, accounts: false });
      if (String(input) === '/api/evaluate') {
        attempts.push(JSON.parse(String(init?.body)).evidence);
        return Response.json({ verification: 'ai', evaluation: {
          passed: true, score: 70, feedback: '解释已给出。', gaps: [], nextStep: '继续练习。',
        } });
      }
      return Response.json({}, { status: 503 });
    }));
    render(<App/>);
    await screen.findByRole('heading', { name: 'NumPy 数据准备行动' });
    fireEvent.click(within(screen.getByRole('navigation', { name: '主导航' })).getByRole('button', { name: '课程总览' }));
    openFirstNumpyTask();
    const original = '我填写的两个结果依次是形状 (3,2)，以及取出的数值 8。';
    const answer = screen.getByRole<HTMLTextAreaElement>('textbox', { name: '学习答案与成果' });
    const verify = screen.getByRole<HTMLButtonElement>('button', { name: '提交给 AI 核验' });
    fireEvent.change(answer, { target: { value: original } });
    expect(verify.disabled).toBe(true);
    expect(screen.getByText(/请保留结果/)).toBeTruthy();
    expect(answer.value).toBe(original);
    expect(answer.disabled).toBe(false);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '我已独立完成 · 自评' }).disabled).toBe(false);
    expect(attempts).toEqual([]);
    const corrected = original + '转置交换行和列，新表第三行第一项来自原表第一行第三项。';
    fireEvent.change(answer, { target: { value: corrected } });
    expect(verify.disabled).toBe(false);
    expect(screen.queryByText(/请保留结果/)).toBeNull();
    fireEvent.click(verify);
    await screen.findAllByText('解释已给出。');
    expect(attempts).toEqual([corrected]);
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url) === '/api/adapt')).toBe(false);
  });

  it('allows a self-completed task to keep its evidence and upgrade to AI verification once', async () => {
    let evaluationCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/api/status') return new Response(JSON.stringify({ configured: false, model: 'deepseek-flash', accounts: false }), { status: 200 });
      if (String(input) === '/api/evaluate') {
        evaluationCalls += 1;
        const evaluation = evaluationCalls === 1 ? { passed: false, score: 55, feedback: '请补充实际输出。', gaps: ['缺少运行结果'], nextStep: '补充输出后重试' } : { passed: true, score: 92, feedback: '预测和实测一致。', gaps: [], nextStep: '继续' };
        return new Response(JSON.stringify({ verification: 'ai', evaluation }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'API_KEY_MISSING' }), { status: 503 });
    }));
    render(<App/>);
    await screen.findByRole('heading', { name: 'NumPy 数据准备行动' });
    fireEvent.click(within(screen.getByRole('navigation', { name: '主导航' })).getByRole('button', { name: '课程总览' }));
    openFirstNumpyTask();
    const evidence = '我创建了一个 3×2 ndarray，预测 axis=1 会得到三个值，运行后核对 shape 和结果。';
    fireEvent.click(screen.getAllByRole('checkbox')[0]);
    fireEvent.change(screen.getByRole('textbox', { name: '学习答案与成果' }), { target: { value: evidence } });
    fireEvent.click(screen.getByRole('button', { name: '我已独立完成 · 自评' }));
    fireEvent.click(screen.getByRole('button', { name: '结算任务与奖励' }));
    await screen.findByText(/成果已保存 · 由你自行完成/);
    const before = JSON.parse(window.localStorage.getItem('ninegrid.learning.v1') ?? '{}');
    const beforeCoins = before.wallet.balance;
    const beforeMissions = before.rewardLedger.filter((entry: { kind: string }) => entry.kind === 'mission').length;
    fireEvent.click(screen.getByRole('button', { name: '基于原证据请求 AI 核验' }));
    expect(await screen.findAllByText('请补充实际输出。')).toBeTruthy();
    const afterFailure = JSON.parse(window.localStorage.getItem('ninegrid.learning.v1') ?? '{}');
    expect(afterFailure.progress['numpy-read-shape']).toMatchObject({ status: 'completed', verification: 'self', evidence });
    fireEvent.change(screen.getByRole('textbox', { name: '补充证据' }), { target: { value: '补充实际输出：shape=(3, 2)，axis=1 的结果含 3 个均值；运行日志与预测完全一致。' } });
    fireEvent.click(screen.getByRole('button', { name: '基于原证据请求 AI 核验' }));
    expect(await screen.findAllByText('预测和实测一致。')).toBeTruthy();
    expect((screen.getByRole('textbox', { name: '学习答案与成果' }) as HTMLTextAreaElement).value).toBe(evidence);
    fireEvent.click(screen.getByRole('button', { name: '升级为 AI 验证' }));
    await screen.findByText(/成果已保存 · AI 已核验/);
    expect(screen.queryByText(/自动保存失败/)).toBeNull();
    await waitFor(() => expect(JSON.parse(window.localStorage.getItem('ninegrid.learning.v1') ?? '{}').progress['numpy-read-shape'].verification).toBe('ai'));
    const after = JSON.parse(window.localStorage.getItem('ninegrid.learning.v1') ?? '{}');
    expect(after.progress['numpy-read-shape'].status).toBe('completed');
    expect(after.progress['numpy-read-shape'].evidence).toBe(evidence);
    expect(after.progress['numpy-read-shape'].supplementalEvidence).toContain('shape=(3, 2)');
    expect(after.attempts['numpy-read-shape'].at(-1).answer).toContain('补充证据');
    expect(after.wallet.balance).toBe(beforeCoins);
    expect(after.rewardLedger.filter((entry: { kind: string }) => entry.kind === 'mission')).toHaveLength(beforeMissions);
    fireEvent.click(within(screen.getByRole('navigation', { name: '主导航' })).getByRole('button', { name: '课程总览' }));
    expect(screen.getByRole('textbox', { name: 'shape解释成果' })).toBeTruthy();
  });

  it('opens the scheduled review question from its Today Schedule entry', async () => {
    let state = createInitialState();
    state.campaign = NUMPY_DEMO_CAMPAIGN;
    state.progress = createProgressForCampaign(NUMPY_DEMO_CAMPAIGN);
    const target = NUMPY_DEMO_CAMPAIGN.stages[0].tasks[0];
    const old = new Date(Date.now() - 3 * 86400000);
    let prepared = updateObjective(state, target.id, target.objectives[0].id);
    prepared = setEvidence(prepared, target.id, '我预测 shape 会保留行列维度，并实际运行数组检查输出。');
    prepared = markSelfChecked(prepared, target.id);
    prepared = completeTask(prepared, target.id, 'self', old);
    window.localStorage.setItem('ninegrid.learning.v1', exportState(prepared));

    render(<App/>);
    await screen.findByRole('heading', { name: 'NumPy 数据准备行动' });
    fireEvent.click(within(screen.getByRole('navigation', { name: '主导航' })).getByRole('button', { name: '今日节目表' }));
    fireEvent.click(await screen.findByRole('button', { name: '开始复习校准仪表：读懂 shape 与 axis' }));
    expect(await screen.findByRole('heading', { name: '一个 shape=(2, 3) 的数组做 sum(axis=0)，结果有几个数？' })).toBeTruthy();
    expect(screen.getByRole('textbox', { name: '闭卷回忆答案' })).toBeTruthy();
  });

  it('saves the second due review from today only to that task card', async () => {
    let state = createInitialState();
    state.campaign = NUMPY_DEMO_CAMPAIGN;
    state.progress = createProgressForCampaign(NUMPY_DEMO_CAMPAIGN);
    const [first, second] = NUMPY_DEMO_CAMPAIGN.stages[0].tasks;
    const old = new Date(Date.now() - 3 * 86400000);
    for (const item of [first, second]) {
      state.progress[item.id] = { completedObjectives: item.objectives.map(objective => objective.id), evidence: '我写出预测并运行程序，核对输出后解释了每个维度的含义。', status: 'active' };
      state = completeTask(state, item.id, 'self', old);
    }
    window.localStorage.setItem('ninegrid.learning.v1', exportState(state));

    render(<App/>);
    await screen.findByRole('heading', { name: 'NumPy 数据准备行动' });
    fireEvent.click(within(screen.getByRole('navigation', { name: '主导航' })).getByRole('button', { name: '今日节目表' }));
    fireEvent.click(await screen.findByRole('button', { name: `开始复习${second.title}` }));
    const secondQuestion = screen.getByRole('heading', { name: second.recallQuestion });
    expect(secondQuestion).toBeTruthy();
    fireEvent.change(screen.getByRole('textbox', { name: '闭卷回忆答案' }), { target: { value: 'shape 描述数组每一维长度；axis=0 沿行方向汇总，所以每列留下一个值。' } });
    fireEvent.click(screen.getByRole('button', { name: '锁定答案并核对' }));
    fireEvent.click(screen.getByRole('button', { name: '保存回答并安排下次复习' }));

    await waitFor(() => {
      const saved = JSON.parse(window.localStorage.getItem('ninegrid.learning.v1') ?? '{}');
      expect(saved.reviews.find((card: { taskId: string }) => card.taskId === second.id).history).toHaveLength(1);
      expect(saved.reviews.find((card: { taskId: string }) => card.taskId === first.id).history).toHaveLength(0);
    });
  });

  it('moves focus through review clues, discard, the next prompt and completion', async () => {
    vi.stubGlobal('scrollTo', vi.fn());
    let state = createInitialState();
    state.campaign = NUMPY_DEMO_CAMPAIGN;
    state.progress = createProgressForCampaign(state.campaign);
    const [first, second] = state.campaign.stages[0].tasks;
    for (const task of [first, second]) {
      state.progress[task.id] = {
        completedObjectives: task.objectives.map(item => item.id),
        evidence: '用矩形数组预测每一维的长度，再用实际输出核对。', status: 'active',
      };
      state = completeTask(state, task.id, 'self', new Date('2020-01-01T00:00:00.000Z'));
    }
    // The learner explicitly picks a card other than the first due item.
    // Clearing only its draft must not switch to the default question.
    state.reviews[0].dueAt = '2020-01-05T00:00:00.000Z';
    state.reviews[1].dueAt = '2020-01-04T00:00:00.000Z';
    window.localStorage.setItem('ninegrid.learning.v1', exportState(state));
    render(<App/>);
    const nav = await screen.findByRole('navigation', { name: '主导航' });
    fireEvent.click(within(nav).getByRole('button', { name: '今日节目表' }));
    fireEvent.click(await screen.findByRole('button', { name: `开始复习${first.title}` }));
    function activate(name: string) {
      const button = screen.getByRole('button', { name });
      button.focus();
      fireEvent.click(button);
    }
    function lockAnswer(value: string) {
      fireEvent.change(screen.getByRole('textbox', { name: '闭卷回忆答案' }), {
        target: { value },
      });
      activate('锁定答案并核对');
      expect(document.activeElement).toBe(screen.getByText('核对线索'));
    }

    const answer = '用每个维度上的长度表示形状，并用求和后剩余的轴检查结果。';
    const otherAnswer = '创建二维数组时，逐行核对各行元素个数是否一致。';
    lockAnswer('一份准备放弃的草稿。');
    activate('放弃未提交的回答');
    const textbox = screen.getByRole('textbox', { name: '闭卷回忆答案' });
    expect(document.activeElement).toBe(textbox);
    expect((textbox as HTMLTextAreaElement).value).toBe('');
    expect(screen.getByRole('heading', { name: first.recallQuestion })).toBeTruthy();
    lockAnswer(answer);
    activate('保存回答并安排下次复习');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { name: second.recallQuestion })));
    lockAnswer(otherAnswer);
    activate('保存回答并安排下次复习');
    const done = await screen.findByRole('heading', { name: '此刻没有待复习的信号。' });
    expect(document.activeElement).toBe(done);
    const saved = JSON.parse(window.localStorage.getItem('ninegrid.learning.v1') ?? '{}');
    expect(saved.reviews.map((card: { history: { answer: string }[] }) =>
      card.history.map(entry => entry.answer))).toEqual([[answer], [otherAnswer]]);
  });

  it('keeps the question chosen in Today while rating or clearing text before submission', async () => {
    let state = createInitialState();
    state.campaign = NUMPY_DEMO_CAMPAIGN;
    state.progress = createProgressForCampaign(NUMPY_DEMO_CAMPAIGN);
    const [first, second] = NUMPY_DEMO_CAMPAIGN.stages[0].tasks;
    for (const item of [first, second]) {
      state.progress[item.id] = { completedObjectives: item.objectives.map(objective => objective.id), evidence: '我预测了数组维度，分别运行求和并验证输出。', status: 'active' };
      state = completeTask(state, item.id, 'self', new Date('2020-01-01T12:00:00Z'));
    }
    state.reviews[0].dueAt = '2020-01-05T00:00:00.000Z';
    window.localStorage.setItem('ninegrid.learning.v1', exportState(state));
    render(<App/>);
    await screen.findByRole('heading', { name: 'NumPy 数据准备行动' });
    fireEvent.click(within(screen.getByRole('navigation', { name: '主导航' })).getByRole('button', { name: '今日节目表' }));
    fireEvent.click(await screen.findByRole('button', { name: '开始复习' + first.title }));
    const question = () => screen.getByRole('heading', { name: first.recallQuestion });
    expect(question()).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /完整讲清楚/ }));
    expect(question()).toBeTruthy();
    const field = screen.getByRole('textbox', { name: '闭卷回忆答案' });
    fireEvent.change(field, { target: { value: '第一张的初稿' } });
    fireEvent.change(field, { target: { value: '' } });
    expect(question()).toBeTruthy();
    expect(Object.keys(sessionStorage).filter(k => k.startsWith('ninegrid.review.draft.'))).toHaveLength(0);
    fireEvent.change(field, { target: { value: '重新写一遍第一张的完整答案。' } });
    fireEvent.click(screen.getByRole('button', { name: '锁定答案并核对' }));
    fireEvent.click(screen.getByRole('button', { name: '保存回答并安排下次复习' }));
    await waitFor(() => {
      const saved = JSON.parse(window.localStorage.getItem('ninegrid.learning.v1') ?? '{}');
      expect(saved.reviews[0].history[0].answer).toBe('重新写一遍第一张的完整答案。');
      expect(saved.reviews[1].history).toHaveLength(0);
    });
  });

  it('keeps the displayed earliest due question and locked answer on the default review path', async () => {
    let state = createInitialState();
    state.campaign = NUMPY_DEMO_CAMPAIGN;
    state.progress = createProgressForCampaign(state.campaign);
    const [first, second] = state.campaign.stages[0].tasks;
    for (const item of [first, second]) {
      state = completeTask(setEvidence(state, item.id, '我写出了预测，核对程序结果，并用数组每一维的长度解释了答案。'),
        item.id, 'self', new Date('2020-01-01T00:00:00Z'));
    }
    state.reviews[0].dueAt = '2020-01-05T00:00:00.000Z';
    window.localStorage.setItem('ninegrid.learning.v1', exportState(state));
    render(<App/>);
    fireEvent.click(await screen.findByRole('button', { name: /复习信号室/ }));
    expect(screen.getByRole('heading', { name: second.recallQuestion })).toBeTruthy();
    const answer = screen.getByRole('textbox', { name: '闭卷回忆答案' }) as HTMLTextAreaElement;
    fireEvent.change(answer, { target: { value: '这是第二张卡的独立回答。' } });
    fireEvent.click(screen.getByRole('button', { name: '锁定答案并核对' }));
    expect(answer.readOnly).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '保存回答并安排下次复习' }));
    await waitFor(() => {
      const saved = JSON.parse(window.localStorage.getItem('ninegrid.learning.v1')!);
      expect(saved.reviews[0].history).toEqual([]);
      expect(saved.reviews[1].history[0].answer).toBe('这是第二张卡的独立回答。');
    });
  });

  function previewFixture(replayOnOtherDevice = false, firstAttempt?: 'lost' | 'changed' | 'stale' | 'delayed' | 'csrf' | 'selection' | 'missing' | 'mismatch') {
    let release: (() => void) | undefined;
    const held = new Promise<void>(resolve => { release = resolve; });
    const initial = { ...createInitialState(), campaign: NUMPY_DEMO_CAMPAIGN, progress: createProgressForCampaign(NUMPY_DEMO_CAMPAIGN) };
    const season = { id: '00000000-0000-4000-8000-000000000001', revision: 1, state: initial, lifecycleStatus: 'active' };
    const draft = {
      id: '00000000-0000-4000-8000-000000000002', revision: 7, status: 'awaiting-confirmation', batches: {},
      input: { goal: '已完成的合成课程目标，等待确认', level: 'beginner', dailyMinutes: 15, days: 3, ultimateReward: '验收成品' },
      rulesVersion: 4, finalCampaign: { ...NUMPY_DEMO_CAMPAIGN, id: 'saved-preview', title: '服务器保存的另一份课程' },
    };
    const calls: Array<{ url: string; data: Record<string, unknown> }> = [];
    const reply = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/status') return reply({ configured: false, model: 'offline', accounts: true });
      if (url === '/api/auth/me') return reply({ user: { id: 'learner-1', email: 'fixture@example.invalid' } });
      expect(new Headers(init?.headers).get('x-expected-user-id')).toBe('learner-1');
      if (url === '/api/auth/csrf') return firstAttempt === 'csrf' ? reply({}, 401) : reply({ token: 'fixture' });
      if (url === '/api/seasons' && init?.method !== 'POST') return reply({ seasons: [season], currentSeasonId: season.id, selectionRevision: 1 });
      if (url === '/api/generation-drafts') return reply({ drafts: [draft] });
      if (url === '/api/inventory') return reply({ items: [] });
      if (url === '/api/wallet') return reply({ wallets: [], ledger: [] });
      if (init?.method === 'POST' && (url === '/api/seasons' || url.endsWith('/activate'))) {
        const data = JSON.parse(String(init.body));
        calls.push({ url, data });
        if (calls.length === 1) {
          if (firstAttempt === 'lost') throw new TypeError('NetworkError');
          if (firstAttempt === 'changed') return reply({ code: 'ACCOUNT_CHANGED' }, 409);
          if (firstAttempt === 'stale') return reply({ code: 'DRAFT_REVISION_CONFLICT' }, 409);
          if (firstAttempt === 'selection') return reply({ code: 'SEASON_SELECTION_CONFLICT' }, 409);
          if (firstAttempt === 'missing') return reply({ code: 'DRAFT_NOT_FOUND' }, 404);
          if (firstAttempt === 'mismatch') return reply({ season, selectionRevision: 2, currentSeasonId: season.id });
          if (firstAttempt === 'delayed') await held;
        }
        const created = { ...season, id: 'new-season', state: data.state ?? { ...initial, campaign: draft.finalCampaign } };
        return reply({ season: created, selectionRevision: 2, currentSeasonId: replayOnOtherDevice ? season.id : created.id, idempotent: replayOnOtherDevice });
      }
      return reply({}, 404);
    });
    return { calls, draft, release: () => release?.() };
  }

  function draftListFixture() {
    const { calls, draft } = previewFixture();
    const prior = globalThis.fetch;
    const partial = {
      id: '00000000-0000-4000-8000-000000000003', revision: 2, status: 'partial', batches: {}, rulesVersion: 4,
      input: { goal: '继续学习集合与映射，写出一个计数工具', level: '零基础', days: 7, dailyMinutes: 30, ultimateReward: '可运行的计数工具' },
      progress: { completedTasks: 3, totalTasks: 8 },
    };
    const inactive = { ...draft, id: '00000000-0000-4000-8000-000000000004', status: 'activated' };
    const resume = vi.fn((_data: Record<string, unknown>) => Promise.resolve(Response.json({ error: '测试暂停' }, { status: 409 })));
    const patches: string[] = [];
    const owners: string[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/generation-drafts') {
        if (init?.method === 'POST') return resume(JSON.parse(String(init.body)));
        owners.push(new Headers(init?.headers).get('x-expected-user-id') ?? '');
        return Response.json({ drafts: [draft, inactive, partial] });
      }
      if (init?.method === 'PATCH' && url.startsWith('/api/generation-drafts/')) {
        patches.push(url);
        return Response.json({ error: '不应更新其他草稿' }, { status: 409 });
      }
      return prior(input, init);
    });
    return { draft, calls, partial, resume, patches, owners };
  }

  async function pickSaved(id: string) {
    const picker = await screen.findByRole('combobox', { name: '选择生成草稿' });
    expect(within(picker).getAllByRole('option')).toHaveLength(2);
    fireEvent.change(picker, { target: { value: id } });
    fireEvent.click(screen.getByRole('button', { name: '恢复生成草稿' }));
    return within(screen.getByRole('dialog'));
  }

  it('resumes the selected saved input exactly without inventing language, materials or artifact fields', async () => {
    const { partial, resume, owners } = draftListFixture();
    render(<App/>);
    const dialog = await pickSaved(partial.id);
    expect(owners).toEqual(['learner-1']);
    expect(dialog.getByDisplayValue(partial.input.goal)).toBeTruthy();
    expect(dialog.getByText(/3 项任务已保存/)).toBeTruthy();
    const submit = dialog.getByRole('button', { name: /继续生成|生成课程蓝图/ });
    fireEvent.click(submit);
    fireEvent.click(submit);
    await waitFor(() => expect(resume).toHaveBeenCalledTimes(1));
    expect(resume.mock.calls[0][0]).toEqual({ draftId: partial.id, expectedUserId: 'learner-1', rulesVersion: 4, input: partial.input });
  });

  it('starts a different input after editing the recovered budget without attaching the old draft id', async () => {
    const { partial, resume } = draftListFixture();
    render(<App/>);
    const dialog = await pickSaved(partial.id);
    fireEvent.change(dialog.getByDisplayValue('30'), { target: { value: '45' } });
    fireEvent.click(dialog.getByRole('button', { name: /继续生成|生成课程蓝图/ }));
    await waitFor(() => expect(resume).toHaveBeenCalledTimes(1));
    expect(resume.mock.calls[0][0]).not.toHaveProperty('draftId');
    expect(resume.mock.calls[0][0]).toMatchObject({ input: { dailyMinutes: 45 } });
  });

  it('can switch back to the correct finished preview without carrying over partial progress', async () => {
    const { draft, partial, calls } = draftListFixture();
    render(<App/>);
    const first = await pickSaved(partial.id);
    fireEvent.click(first.getByRole('button', { name: '关闭' }));
    const second = await pickSaved(draft.id);
    expect(second.getByText(draft.finalCampaign.title)).toBeTruthy();
    fireEvent.click(second.getByRole('button', { name: '确认蓝图并开始' }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0].url).toBe('/api/generation-drafts/' + draft.id + '/activate');
    expect(await screen.findByRole('button', { name: '恢复生成草稿' })).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: '选择生成草稿' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '恢复生成草稿' }));
    expect(screen.getByDisplayValue(partial.input.goal)).toBeTruthy();
  });

  it('does not accept a different draft in the resume response or patch that draft', async () => {
    const { draft, partial, resume, patches } = draftListFixture();
    resume.mockResolvedValueOnce(Response.json({ draft }));
    render(<App/>);
    const dialog = await pickSaved(partial.id);
    fireEvent.click(dialog.getByRole('button', { name: /继续生成|生成课程蓝图/ }));
    expect(await dialog.findByText(/生成中断.*草稿与请求不一致/)).toBeTruthy();
    expect(screen.queryByText(draft.finalCampaign.title)).toBeNull();
    expect(patches).toEqual([]);
  });

  it('ignores a late response after cancelling even if the transport resolves successfully', async () => {
    const { draft, partial, resume, patches } = draftListFixture();
    let finish!: (response: Response) => void;
    resume.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
    render(<App/>);
    const dialog = await pickSaved(partial.id);
    fireEvent.click(dialog.getByRole('button', { name: /继续生成|生成课程蓝图/ }));
    await waitFor(() => expect(resume).toHaveBeenCalledTimes(1));
    expect((screen.getByRole('button', { name: '恢复生成草稿' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(dialog.getByRole('button', { name: '取消生成' }));
    finish(Response.json({ draft: { ...partial, status: 'awaiting-confirmation', finalCampaign: draft.finalCampaign } }));
    expect(await dialog.findByText(/生成中断.*生成已取消/)).toBeTruthy();
    expect(screen.queryByText(draft.finalCampaign.title)).toBeNull();
    expect(patches).toEqual([]);
  });

  it('uses the same confirmed storage status in the account header, list and task detail', async () => {
    previewFixture();
    render(<App/>);
    await screen.findByRole('button', { name: '恢复生成草稿' });
    for (const selector of ['.connection-pill', '.board-footer', '.detail-bottom']) {
      expect(document.querySelector(selector)?.textContent).toContain('服务器已同步');
    }
    expect(screen.queryByText('只保存在此设备')).toBeNull();
    expect(screen.queryByText('本机自动保存')).toBeNull();
  });

  it('keeps local-only storage wording in guest mode', async () => {
    render(<App/>);
    expect(await screen.findByText('只保存在此设备')).toBeTruthy();
    expect(screen.getByText('本机自动保存')).toBeTruthy();
    expect(screen.queryByText('服务器已同步')).toBeNull();
  });

  it('creates the previewed example without activating an unrelated restored draft', async () => {
    const { calls } = previewFixture();
    render(<App/>);
    fireEvent.click(await screen.findByRole('button', { name: '恢复生成草稿' }));
    fireEvent.click(screen.getByRole('button', { name: '预览离线 NumPy 示例' }));
    fireEvent.click(screen.getByRole('button', { name: '确认蓝图并开始' }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0].url).toBe('/api/seasons');
    expect(calls[0].data).toMatchObject({ state: { campaign: { title: NUMPY_DEMO_CAMPAIGN.title } } });
    expect(await screen.findByRole('button', { name: '恢复生成草稿' })).toBeTruthy();
  });

  it('keeps a lost activation receipt visible inside the preview and retries only the same draft', async () => {
    const { calls } = previewFixture(false, 'lost');
    render(<App/>);
    fireEvent.click(await screen.findByRole('button', { name: '恢复生成草稿' }));
    const dialog = within(screen.getByRole('dialog'));
    fireEvent.click(dialog.getByRole('button', { name: '确认蓝图并开始' }));
    const alert = await dialog.findByRole('alert');
    expect(alert.textContent).toMatch(/未收到.*确认.*可能已创建/);
    expect(alert.textContent).toContain('不会重复创建');
    expect(dialog.getByText('服务器保存的另一份课程')).toBeTruthy();
    fireEvent.click(dialog.getByRole('button', { name: '重新核对并进入课程' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(calls[0]);
    expect(screen.queryByText(/未收到.*确认/)).toBeNull();
    expect(screen.queryByText(/新赛季未同步/)).toBeNull();
  });

  it.each([
    ['changed', /登录.*账号/], ['csrf', /登录.*账号/], ['stale', /草稿.*更新/],
    ['selection', /当前赛季.*变更/], ['missing', /草稿.*过期/], ['mismatch', /课程.*不一致/],
  ] as const)('avoids replay after a %s conflict and clears the error on preview replacement', async (reason, message) => {
    const { calls } = previewFixture(false, reason);
    render(<App/>);
    fireEvent.click(await screen.findByRole('button', { name: '恢复生成草稿' }));
    const dialog = within(screen.getByRole('dialog'));
    fireEvent.click(dialog.getByRole('button', { name: '确认蓝图并开始' }));
    const alert = await dialog.findByRole('alert');
    expect(alert.textContent).toMatch(message);
    expect(dialog.queryByRole('button', { name: '重新核对并进入课程' })).toBeNull();
    expect(dialog.queryByRole('button', { name: '确认蓝图并开始' })).toBeNull();
    fireEvent.click(dialog.getByRole('button', { name: '预览离线 NumPy 示例' }));
    expect(dialog.queryByRole('alert')).toBeNull();
    expect(dialog.getByRole('button', { name: '确认蓝图并开始' })).toBeTruthy();
    expect(calls).toHaveLength(reason === 'csrf' ? 0 : 1);
  });

  it('prevents closing or submitting another preview until the active confirmation completes', async () => {
    const { calls, release } = previewFixture(false, 'delayed');
    render(<App/>);
    fireEvent.click(await screen.findByRole('button', { name: '恢复生成草稿' }));
    const panel = screen.getByRole('dialog');
    const dialog = within(panel);
    fireEvent.click(dialog.getByRole('button', { name: '确认蓝图并开始' }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect((dialog.getByRole('button', { name: '关闭' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.mouseDown(panel.parentElement!);
    fireEvent.keyDown(panel, { key: 'Escape' });
    expect(screen.getByRole('dialog')).toBe(panel);
    expect(dialog.queryByRole('button', { name: '确认蓝图并开始' })).toBeNull();
    release();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(calls).toHaveLength(1);
  });

  it('does not promise draft replay for an ordinary example season with an unknown outcome', async () => {
    const { calls } = previewFixture(false, 'lost');
    render(<App/>);
    fireEvent.click(await screen.findByRole('button', { name: '恢复生成草稿' }));
    const dialog = within(screen.getByRole('dialog'));
    fireEvent.click(dialog.getByRole('button', { name: '预览离线 NumPy 示例' }));
    fireEvent.click(dialog.getByRole('button', { name: '确认蓝图并开始' }));
    const alert = await dialog.findByRole('alert');
    expect(alert.textContent).toMatch(/刷新.*赛季/);
    expect(alert.textContent).not.toContain('不会重复创建');
    expect(calls[0].url).toBe('/api/seasons');
    expect(dialog.queryByRole('button', { name: '重新核对并进入课程' })).toBeNull();
  });

  it('binds activation to the displayed revision and respects a newer current season on replay', async () => {
    const { calls, draft } = previewFixture(true);
    render(<App/>);
    fireEvent.click(await screen.findByRole('button', { name: '恢复生成草稿' }));
    const accept = screen.getByRole('button', { name: '确认蓝图并开始' });
    fireEvent.click(accept);
    fireEvent.click(accept);
    await waitFor(() => expect(calls.length).toBeGreaterThan(0));
    expect(calls).toEqual([{
      url: '/api/generation-drafts/' + draft.id + '/activate',
      data: { selectionRevision: 1, draftRevision: 7, campaignId: 'saved-preview', expectedUserId: 'learner-1' },
    }]);
    expect(await screen.findByText(/这份课程已创建，当前赛季已在其他设备变更/)).toBeTruthy();
    expect(screen.queryByText('服务器保存的另一份课程')).toBeNull();
    expect(screen.queryByRole('button', { name: '恢复生成草稿' })).toBeNull();
  });

  it('submits a diagnostic as a checked self-assessment and waits for the account receipt', async () => {
    const initial = { ...createInitialState(), campaign: NUMPY_DEMO_CAMPAIGN, progress: createProgressForCampaign(NUMPY_DEMO_CAMPAIGN) };
    const first = initial.campaign.stages[0].tasks[0];
    const season = { id: '00000000-0000-4000-8000-000000000001', revision: 1, state: initial, lifecycleStatus: 'active' };
    const respond = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
    const calls: Array<{ revision: number; taskId: string; verification: string }> = [];
    let saved = initial;
    let revision = 1;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/status') return respond({ configured: false, model: 'offline', accounts: true });
      if (url === '/api/auth/me') return respond({ user: { id: 'learner-1', email: 'a@example.invalid' } });
      if (url === '/api/auth/csrf') return respond({ token: 'fixture' });
      if (url === '/api/seasons') return respond({ seasons: [season], currentSeasonId: season.id, selectionRevision: 1 });
      if (url === '/api/generation-drafts') return respond({ drafts: [] });
      if (url === '/api/inventory') return respond({ items: [] });
      if (url === '/api/wallet') return respond({ wallets: [], ledger: [] });
      if (url === `/api/seasons/${season.id}` && init?.method === 'PUT') {
        saved = JSON.parse(String(init.body)).state;
        return respond({ season: { ...season, revision: ++revision, state: saved } });
      }
      if (url === `/api/seasons/${season.id}/settle`) {
        calls.push(JSON.parse(String(init?.body)));
        return respond({ error: 'UNCONFIRMED' }, 503);
      }
      return respond({}, 404);
    });
    const view = render(<App/>);
    fireEvent.click(await screen.findByRole('button', { name: '今日节目表' }));
    fireEvent.click(screen.getByRole('button', { name: '这部分已经会了' }));
    const diagnostic = '这个数组沿第一个维度求和之后，结果会保留三列，我可以逐个值解释计算方式。';
    fireEvent.change(await screen.findByRole('textbox', { name: '两分钟诊断回答' }), { target: { value: diagnostic } });
    fireEvent.click(screen.getByRole('button', { name: '我达到标准 · 记录诊断通关' }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(saved.progress[first.id]).toMatchObject({ evidence: diagnostic, selfChecked: true });
    expect(saved.progress[first.id].status).not.toBe('completed');
    expect(calls[0]).toMatchObject({ verification: 'self', taskId: first.id });
    expect(calls[0].revision).toBeGreaterThan(1);
    expect(screen.queryByText(/诊断通过 · 已记录掌握/)).toBeNull();
    expect(await screen.findByText(/行动未能结算/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '我达到标准 · 记录诊断通关' }));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1].revision).toBe(calls[0].revision);
    expect(saved.attempts?.[first.id]).toHaveLength(1);
    view.unmount();
  });

  it('keeps an unreadable guest archive until overwrite is explicitly enabled', async () => {
    window.localStorage.setItem('ninegrid.learning.v1', '{');
    render(<App/>);
    fireEvent.click(await screen.findByRole('button', { name: '今日节目表' }));
    fireEvent.click(screen.getByRole('button', { name: '这部分已经会了' }));
    const answer = '我能写出这个例子的输入和输出，并且会给出一步一步的检查过程。';
    fireEvent.change(await screen.findByRole('textbox', { name: '两分钟诊断回答' }), { target: { value: answer } });
    const submit = () => fireEvent.click(screen.getByRole('button', { name: '我达到标准 · 记录诊断通关' }));
    submit();
    expect(await screen.findByText('行动未能结算')).toBeTruthy();
    expect(window.localStorage.getItem('ninegrid.learning.v1')).toBe('{');
    expect(screen.getByRole('button', { name: '导出原始旧存档' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '我已备份旧存档，允许使用新存档' }));
    submit();
    expect(await screen.findByText(/诊断通过 · 已记录掌握/)).toBeTruthy();
    const saved = JSON.parse(window.localStorage.getItem('ninegrid.learning.v1')!);
    expect(saved.progress[saved.campaign.stages[0].tasks[0].id]).toMatchObject({ status: 'completed', evidence: answer });
  });

  it('runs a short mastery diagnostic instead of silently removing a branch', async () => {
    render(<App/>);
    await screen.findByRole('heading', { name: 'NumPy 数据准备行动' });
    fireEvent.click(within(screen.getByRole('navigation', { name: '主导航' })).getByRole('button', { name: '今日节目表' }));
    fireEvent.click(screen.getByRole('button', { name: '这部分已经会了' }));
    expect(await screen.findByText('两分钟掌握诊断')).toBeTruthy();
    const diagnostic = 'axis=0 输出每列一个结果，所以这个数组会保留 3 个数；我能说明原因。';
    fireEvent.change(screen.getByRole('textbox', { name: '两分钟诊断回答' }), { target: { value: diagnostic } });
    fireEvent.click(screen.getByRole('button', { name: '我达到标准 · 记录诊断通关' }));
    expect(await screen.findByRole('heading', { name: '今天先做这一项' })).toBeTruthy();
    expect(screen.getByText(/诊断通过 · 已记录掌握/)).toBeTruthy();
    const saved = JSON.parse(window.localStorage.getItem('ninegrid.learning.v1') ?? '{}');
    expect(saved.progress['numpy-read-shape'].status).toBe('completed');
    expect(saved.progress['numpy-read-shape'].verification).toBe('self');
    expect(saved.progress['numpy-v3-foundation-m15'].status).toBe('idle');
    expect(saved.campaign.stages[0].gateTaskIds).toEqual(['numpy-v3-foundation-m15']);
    expect(saved.progress['numpy-read-shape'].evidence).toBe(diagnostic);
    expect(saved.attempts['numpy-read-shape'].at(-1)).toMatchObject({ answer: diagnostic, verification: 'none', passed: true });
    expect(saved.rewardLedger.find((entry: { kind: string }) => entry.kind === 'mission').reward.items).toEqual([]);
  });
});

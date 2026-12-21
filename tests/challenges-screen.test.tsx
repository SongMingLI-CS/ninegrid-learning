// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CHALLENGES, poolExpectedRecovery } from '../shared/economy';
import { ChallengesScreen } from '../src/components/ChallengesScreen';

const plans = Object.entries(CHALLENGES).map(([id, value]) => ({
  id, ...value, rewardExpectedRecovery: poolExpectedRecovery(value.pool),
}));

function season(id: string, ids: string[], lifecycleStatus = 'active') {
  const tasks = ids.map(key => ({
    id: key, title: '任务' + key, brief: '练习' + key, minutes: 12, prerequisites: [],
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
  render(<ChallengesScreen account="" onExit={() => {}} onLogout={() => {}} onNavigate={() => {}} />);
  return entries;
}

const confirmEntry = () => screen.getByRole<HTMLButtonElement>('button', { name: /确认参加/ });
const selectTask = () => screen.getByLabelText<HTMLSelectElement>('选择已解锁任务');
const selectSeason = () => screen.getByLabelText<HTMLSelectElement>('参加赛季');

describe('challenge entry', () => {
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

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

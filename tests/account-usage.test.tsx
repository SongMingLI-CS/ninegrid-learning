// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccountUsage } from '../src/components/AccountUsage';

const row = { attempts: 3, active: 1, unverified: 2, inputTokens: '41', outputTokens: '18' };
const reply = (calls: unknown[], dailyLimit: number | null = 15) => Response.json({ period: 'UTC', dailyLimit, calls });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('account model usage', () => {
  it('shows only verified usage alongside outstanding attempts and personal limits', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(reply([row, { ...row, attempts: 1,
      active: 0, unverified: 1, inputTokens: null, outputTokens: null }]));
    vi.stubGlobal('fetch', fetcher);
    render(<AccountUsage userId="one" />);
    await screen.findByText('已登记 4 次请求');
    screen.getByText(/个人每日上限 15 次/);
    screen.getByText(/已核对 59 个/);
    screen.getByText(/3 次用量待核对/);
    screen.getByText(/1 次正在等待/);
    expect(fetcher.mock.calls[0][0]).toBe('/api/ai/usage');
    expect(fetcher.mock.calls[0][1].cache).toBe('no-store');
    expect(fetcher.mock.calls[0][1].headers.get('x-expected-user-id')).toBe('one');
  });

  it('never presents incomplete, unsafe or cross-account data as zero and can refresh', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(new Response('', { status: 409 }))
      .mockResolvedValueOnce(reply([{ ...row, inputTokens: null }]))
      .mockResolvedValueOnce(reply([{ ...row, outputTokens: '9007199254740993' }]))
      .mockResolvedValueOnce(reply([{ ...row, unverified: 3 }]))
      .mockResolvedValueOnce(reply([], null));
    vi.stubGlobal('fetch', fetcher);
    render(<AccountUsage userId="one" />);
    for (let i = 0; i < 4; i++) {
      await screen.findByText(/暂时无法核对/);
      expect(screen.queryByText(/已登记/)).toBeNull();
      fireEvent.click(screen.getByText('刷新用量'));
    }
    await screen.findByText('已登记 0 次请求');
    expect(screen.queryByText(/个人每日上限|已核对 0 个/)).toBeNull();
  });

  it('discards results that arrive after an account change', async () => {
    let complete!: (response: Response) => void;
    const fetcher = vi.fn().mockReturnValueOnce(new Promise<Response>(resolve => { complete = resolve; }))
      .mockResolvedValueOnce(reply([], 0));
    vi.stubGlobal('fetch', fetcher);
    const view = render(<AccountUsage userId="one" />);
    view.rerender(<AccountUsage userId="two" />);
    await screen.findByText('已登记 0 次请求');
    expect(fetcher.mock.calls[1][1].headers.get('x-expected-user-id')).toBe('two');
    await act(async () => { complete(reply([row])); });
    screen.getByText('已登记 0 次请求');
    expect(screen.queryByText(/已核对 59/)).toBeNull();
  });
});

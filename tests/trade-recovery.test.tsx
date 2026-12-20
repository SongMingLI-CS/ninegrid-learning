// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BOXES, ECONOMY_VERSION, poolExpectedRecovery, rarityBoxItem } from '../shared/economy';
import { COLLECTION_CATALOG } from '../shared/catalog';
import { ShopScreen } from '../src/components/ShopScreen';
import { WarehouseScreen } from '../src/components/WarehouseScreen';
import { newTrade, readTrade, reserveTrade, tradeKey, type PendingTrade } from '../src/lib/trade';

const userId = 'synthetic-user';
const common = { userId, account: '合成账号', onExit() {}, onLogout() {}, onNavigate() {} };
const shop = <ShopScreen {...common}/>;
const warehouse = <WarehouseScreen {...common}/>;
const item = COLLECTION_CATALOG[0];
const box = rarityBoxItem('small-safe');
const purchase = { kind: 'purchase', boxId: 'small-safe', quantity: 1, expectedTotal: 200000 } as const;
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const missing = () => json({ error: 'OPERATION_NOT_FOUND' }, 404);
const confirmedAt = '2026-10-10T04:00:00.000Z';
function result(op: PendingTrade) {
  if (op.kind === 'purchase') return { operationId: op.operationId, version: op.economyVersion, title: box.name,
    quantity: op.quantity, boxId: op.boxId, itemId: box.itemId, unitPrice: 200000, total: op.expectedTotal };
  if (op.kind === 'sale') return { operation_id: op.operationId, economy_version: op.economyVersion, coins: String(op.expectedTotal),
    items: op.items.map(row => ({ ...row, unitPrice: item.sellPrice, total: item.sellPrice * row.quantity })) };
  const drop = { itemId: item.id, rarity: item.rarity, quantity: 1, name: item.name };
  return { operationId: op.operationId, boxId: op.boxId, quantity: op.quantity,
    results: [{ opening: 1, item: drop, audit: { ...drop, version: op.economyVersion } }] };
}
const receipt = (op: PendingTrade) => json({ kind: op.kind, operationId: op.operationId, economyVersion: op.economyVersion,
  result: result(op), confirmedAt });

function serve() {
  const posts: PendingTrade[] = [], lookups: string[] = [];
  const api = {
    failRead: false, posts, lookups,
    stops: [] as Array<{ path: string; body: unknown }>,
    stop: async (): Promise<Response> => json({}, 503),
    lookup: async (): Promise<Response> => missing(),
    post: async (_op: PendingTrade): Promise<Response> => { throw new Error('lost response'); },
  };
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path === '/api/status') return json({ accounts: true });
    if (path === '/api/auth/csrf') return json({ token: 'synthetic' });
    if (path.endsWith('/cancel')) {
      expect(init?.method).toBe('POST');
      api.stops.push({ path, body: JSON.parse(String(init?.body)) });
      return api.stop();
    }
    if (path.startsWith('/api/operations/')) {
      expect(init?.method ?? 'GET').toBe('GET');
      lookups.push(path);
      return api.lookup();
    }
    if (init?.method === 'POST') {
      const op = JSON.parse(String(init.body));
      posts.push(op);
      expect(readTrade(userId)).toEqual(op);
      return api.post(op);
    }
    if (api.failRead) throw new Error('refresh failed');
    if (path === '/api/shop') return json({ version: ECONOMY_VERSION, balance: 2000000, boxes: Object.values(BOXES)
      .map(b => ({ ...b, expectedRecovery: poolExpectedRecovery(b.pool) })) });
    if (path === '/api/inventory') return json({ items: [item, box].map(definition => ({
      item_id: definition.id, quantity: 1, definition, sources: [], acquired_at: confirmedAt, is_locked: false, is_showcased: false,
    })) });
    if (path === '/api/wallet') return json({ wallets: [] });
    if (path === '/api/profile') return json({});
    if (path === '/api/seasons') return json({ seasons: [] });
    throw new Error('unexpected route');
  }));
  return api;
}

async function buy() {
  fireEvent.click((await screen.findAllByRole('button', { name: /购买 ×1/ }))[0]);
  const dialog = screen.getByRole('dialog');
  fireEvent.click(within(dialog).getByRole('button', { name: '确认扣币并购买' }));
}
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); localStorage.clear(); });

describe('recovering an interrupted trade', () => {
  it('keeps the original request after a lost response, reopens with a read only and confirms once', async () => {
    const api = serve();
    const page = render(shop);
    await buy();
    await screen.findByRole('button', { name: '核对交易' });
    expect(api.posts).toHaveLength(1);
    expect(readTrade(userId)).toMatchObject({ ...purchase, expectedUserId: userId });
    page.unmount();
    api.lookup = async () => receipt(api.posts[0]);
    render(shop);
    await screen.findByText(/已购买 小保险/);
    expect(api.lookups).toEqual(['/api/operations/' + api.posts[0].operationId + '?kind=purchase']);
    expect(api.posts).toHaveLength(1);
    expect(readTrade(userId)).toBeNull();
  });

  it('only retries after two explicit missing receipts, with the original quantity, price and operation ID', async () => {
    const api = serve();
    const op = newTrade(userId, { ...purchase, quantity: 2, expectedTotal: 400000 });
    reserveTrade(op);
    api.post = async request => json({ purchase: result(request), idempotent: true });
    render(shop);
    const retry = await screen.findByRole('button', { name: '用原操作号重试' });
    expect(api.posts).toHaveLength(0);
    expect(screen.getByText(/暂未查到/)).toBeTruthy();
    fireEvent.click(retry);
    fireEvent.click(retry);
    await screen.findByText(/已购买 小保险 ×2/);
    expect(api.lookups).toHaveLength(2);
    expect(api.posts).toEqual([op]);
    expect(readTrade(userId)).toBeNull();
  });

  it('does not retry when a late receipt arrives between the first lookup and user action', async () => {
    const api = serve();
    const op = newTrade(userId, purchase);
    reserveTrade(op);
    render(warehouse);
    const retry = await screen.findByRole('button', { name: '用原操作号重试' });
    api.lookup = async () => receipt(op);
    fireEvent.click(retry);
    await screen.findByText(/已购买 小保险/);
    expect(api.posts).toHaveLength(0);
    expect(readTrade(userId)).toBeNull();
  });

  it('keeps an invalid receipt pending across changes of account and never offers a blind retry', async () => {
    const api = serve();
    const op = newTrade(userId, purchase);
    reserveTrade(op);
    api.lookup = async () => receipt(newTrade(userId, purchase));
    const page = render(shop);
    await screen.findByRole('button', { name: '核对交易' });
    expect(screen.queryByRole('button', { name: '用原操作号重试' })).toBeNull();
    page.unmount();
    render(<ShopScreen {...common} userId="second-user"/>);
    await screen.findAllByRole('button', { name: /购买 ×1/ });
    expect(screen.queryByRole('button', { name: '核对交易' })).toBeNull();
    expect(api.lookups).toHaveLength(1);
    expect(readTrade(userId)).toEqual(op);
    expect(api.posts).toHaveLength(0);
  });

  it('refuses to spend when local confirmation cannot be saved', async () => {
    const api = serve();
    render(shop);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('storage blocked'); });
    await buy();
    await screen.findByText(/未发起交易/);
    expect(api.posts).toHaveLength(0);
    expect(readTrade(userId)).toBeNull();
  });

  it('does not overwrite an unreadable pending record or send it to the server', async () => {
    const api = serve();
    localStorage.setItem(tradeKey(userId), 'broken');
    render(shop);
    await screen.findByText(/无法读取交易记录/);
    const buttons = await screen.findAllByRole('button', { name: /购买 ×1/ });
    expect(buttons.every(button => button.hasAttribute('disabled'))).toBe(true);
    expect(localStorage.getItem(tradeKey(userId))).toBe('broken');
    expect(api.lookups).toHaveLength(0);
    expect(api.posts).toHaveLength(0);
  });

  it('refresh failure after a verified purchase never changes settlement to pending', async () => {
    const api = serve();
    api.post = async request => {
      api.failRead = true;
      return json({ purchase: result(request), idempotent: false }, 201);
    };
    render(shop);
    await buy();
    await screen.findByText(/已购买 小保险/);
    await screen.findByText(/商城连接失败/);
    expect(readTrade(userId)).toBeNull();
    expect(api.posts).toHaveLength(1);
    expect(screen.queryByRole('button', { name: '用原操作号重试' })).toBeNull();
  });

  it('does not silently release a trade on session failure and releases on a definite business rejection', async () => {
    const api = serve();
    api.post = async () => json({ error: 'ACCOUNT_CHANGED' }, 409);
    render(shop);
    await buy();
    fireEvent.click(await screen.findByRole('button', { name: '核对交易' }));
    expect(readTrade(userId)).toEqual(api.posts[0]);
    api.post = async () => json({ error: 'INSUFFICIENT_BALANCE' }, 409);
    fireEvent.click(await screen.findByRole('button', { name: '用原操作号重试' }));
    await screen.findByText(/余额不足，请刷新/);
    expect(readTrade(userId)).toBeNull();
    expect(api.posts[1]).toEqual(api.posts[0]);
  });

  it.each(['sale', 'open', 'shop-open'])('preserves and verifies %s even across page changes', async kind => {
    const api = serve();
    const page = render(kind === 'shop-open' ? shop : warehouse);
    if (kind === 'sale') {
      fireEvent.click(await screen.findByRole('checkbox', { name: '选择' + item.name + '出售' }));
      fireEvent.click(screen.getByRole('button', { name: /出售已选/ }));
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '确认出售' }));
    } else if (kind === 'open') {
      fireEvent.click(await screen.findByRole('button', { name: '查看小保险详情' }));
      fireEvent.click(screen.getByRole('button', { name: /开启一个/ }));
    } else fireEvent.click(await screen.findByRole('button', { name: /立即开启/ }));
    await screen.findByRole('button', { name: '核对交易' });
    expect(readTrade(userId)).toMatchObject(kind === 'sale'
      ? { kind, items: [{ itemId: item.id, quantity: 1 }], expectedTotal: item.sellPrice }
      : { kind: 'open', boxId: box.id.split('-').slice(1, 3).join('-'), quantity: 1 });
    page.unmount();
    api.lookup = async () => receipt(api.posts[0]);
    render(kind === 'shop-open' ? warehouse : shop);
    await screen.findByText(kind === 'sale' ? /已入账/ : /获得|服务器已完成开箱/);
    expect(readTrade(userId)).toBeNull();
    expect(api.posts).toHaveLength(1);
  });

  it('only observes a cross-tab change and ignores a late result for a replaced operation', async () => {
    const api = serve();
    const old = newTrade(userId, purchase);
    const next = newTrade(userId, { ...purchase, quantity: 2, expectedTotal: 400000 });
    let finish!: (value: Response) => void;
    api.lookup = () => new Promise(resolve => { finish = resolve; });
    render(shop);
    await screen.findAllByRole('button', { name: /购买 ×1/ });
    const change = (op: PendingTrade) => {
      localStorage.setItem(tradeKey(userId), JSON.stringify(op));
      window.dispatchEvent(new StorageEvent('storage', { key: tradeKey(userId) }));
    };
    act(() => change(old));
    await waitFor(() => expect(api.lookups).toHaveLength(1));
    api.lookup = async () => missing();
    await act(async () => { change(next); finish(receipt(old)); });
    await screen.findByRole('button', { name: '用原操作号重试' });
    expect(screen.queryByText(/已购买 小保险/)).toBeNull();
    expect(readTrade(userId)).toEqual(next);
    expect(api.posts).toHaveLength(0);
  });
});

describe('cancelling a trade with an unknown outcome', () => {
  const cancelled = (op: PendingTrade) => json({ operationId: op.operationId, kind: op.kind, status: 'cancelled', cancelledAt: confirmedAt });
  it('disables replay of an expired quote but allows a confirmed stop even across upgrades', async () => {
    const api = serve();
    const op = { ...newTrade(userId, purchase), economyVersion: 'previous' };
    reserveTrade(op);
    api.stop = async () => cancelled(op);
    render(shop);
    const cancel = await screen.findByRole('button', { name: '取消未成交交易' });
    expect(screen.queryByRole('button', { name: '用原操作号重试' })).toBeNull();
    fireEvent.click(cancel);
    expect(api.stops).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: '确认取消未成交交易' }));
    await screen.findByText(/交易已取消/);
    expect(api.stops).toEqual([{ path: '/api/operations/' + op.operationId + '/cancel', body: { expectedUserId: userId, kind: 'purchase' } }]);
    expect(api.posts).toHaveLength(0);
    expect(readTrade(userId)).toBeNull();
  });
  it('reports the original settlement if the trade finishes before the stop', async () => {
    const api = serve();
    const op = newTrade(userId, purchase);
    reserveTrade(op);
    render(warehouse);
    fireEvent.click(await screen.findByRole('button', { name: '取消未成交交易' }));
    api.stop = async () => receipt(op);
    fireEvent.click(screen.getByRole('button', { name: '确认取消未成交交易' }));
    await screen.findByText(/已购买 小保险/);
    expect(screen.queryByText(/交易已取消/)).toBeNull();
    expect(readTrade(userId)).toBeNull();
    expect(api.posts).toHaveLength(0);
  });
  it('retains the slot after a bad cancellation and recovers with a verified GET after reload', async () => {
    const api = serve();
    const op = newTrade(userId, purchase);
    reserveTrade(op);
    const page = render(shop);
    fireEvent.click(await screen.findByRole('button', { name: '取消未成交交易' }));
    api.stop = async () => cancelled(newTrade(userId, purchase));
    fireEvent.click(screen.getByRole('button', { name: '确认取消未成交交易' }));
    await screen.findByRole('button', { name: '核对交易' });
    expect(readTrade(userId)).toEqual(op);
    page.unmount();
    api.lookup = async () => cancelled(op);
    render(shop);
    await screen.findByText(/交易已取消/);
    expect(api.stops).toHaveLength(1);
    expect(api.posts).toHaveLength(0);
    expect(readTrade(userId)).toBeNull();
  });
});

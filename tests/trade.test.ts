import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ECONOMY_VERSION } from '../shared/economy';
import { checkTrade, clearTrade, newTrade, readTrade, reserveTrade, sendTrade } from '../src/lib/trade';

const owner = 'synthetic-user';
const draft = { kind: 'purchase', boxId: 'small-safe', quantity: 2, expectedTotal: 400000 } as const;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
let persisted = new Map<string, string>();
function server(reply: Response) {
  const fetcher = vi.fn(async (input: RequestInfo | URL) => {
    if (String(input) === '/api/status') return json({ accounts: true });
    if (String(input) === '/api/auth/csrf') return json({ token: 'synthetic-check' });
    return reply;
  });
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}
function purchase(id: string) {
  return { operationId: id, version: ECONOMY_VERSION, itemId: 'box-small-safe-' + ECONOMY_VERSION,
    boxId: 'small-safe', quantity: 2, total: 400000, unitPrice: 200000, balance: 600000, title: '小保险' };
}
beforeEach(() => {
  persisted = new Map();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => persisted.get(k) ?? null,
    setItem: (k: string, v: string) => persisted.set(k, v),
    removeItem: (k: string) => persisted.delete(k),
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('recoverable purchases, openings and sales', () => {
  it('separates accounts and refuses to replace or clear another operation', () => {
    const op = newTrade(owner, draft);
    reserveTrade(op);
    expect(readTrade(owner)).toEqual(op);
    expect(readTrade('second')).toBeNull();
    const next = newTrade(owner, draft);
    expect(() => reserveTrade(next)).toThrow();
    expect(() => clearTrade(next)).toThrow();
    expect(readTrade(owner)).toEqual(op);
    clearTrade(op);
    reserveTrade(next);
    expect(() => clearTrade(op)).toThrow();
    expect(readTrade(owner)).toEqual(next);
  });
  it('retains incompatible records without sending or treating them as a new trade', async () => {
    const op = newTrade(owner, draft);
    reserveTrade(op);
    const [key] = persisted.keys();
    const http = server(json({}));
    for (const change of [{ kind: 'unknown' }, { quantity: 0 }, { expectedUserId: 'different' },
      { expectedTotal: 0 }, { operationId: 'invalid' }, { boxId: 'unknown' }, { economyVersion: '' }]) {
      const raw = JSON.stringify({ ...op, ...change });
      persisted.set(key, raw);
      expect(() => readTrade(owner)).toThrow();
      expect(() => reserveTrade(newTrade(owner, draft))).toThrow();
      expect(persisted.get(key)).toBe(raw);
    }
    expect(http).not.toHaveBeenCalled();
  });
  it('looks up only the authenticated operation, with no resend on missing or unavailable results', async () => {
    const op = newTrade(owner, draft);
    reserveTrade(op);
    const get = server(json({ error: 'OPERATION_NOT_FOUND' }, 404));
    expect(await checkTrade(op)).toBeNull();
    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0][0]).toBe('/api/operations/' + op.operationId + '?kind=purchase');
    for (const status of [401, 404, 409, 500]) {
      server(json({ error: 'UNRELATED' }, status));
      await expect(checkTrade(op)).rejects.toThrow();
      expect(readTrade(owner)).toEqual(op);
    }
  });
  it('requires the same operation, item, quantity, price and accepted version before clearing', async () => {
    const op = newTrade(owner, draft);
    reserveTrade(op);
    const result = purchase(op.operationId);
    const receipt = { operationId: op.operationId, kind: 'purchase', economyVersion: ECONOMY_VERSION, result, confirmedAt: '2026-01-01T00:00:00Z' };
    for (const change of [{ kind: 'sale' }, { operationId: crypto.randomUUID() }, { economyVersion: 'other' },
      { result: { ...result, quantity: 5 } }, { result: { ...result, unitPrice: 1 } }, { result: { ...result, total: 0 } },
      { result: { ...result, boxId: 'large-safe' } }, { result: { ...result, operationId: crypto.randomUUID() } }]) {
      server(json({ ...receipt, ...change }));
      await expect(checkTrade(op)).rejects.toThrow();
      expect(readTrade(owner)).toEqual(op);
    }
    server(json(receipt));
    expect(await checkTrade(op)).toMatchObject({ kind: 'purchase', total: 400000 });
    clearTrade(op);
    expect(readTrade(owner)).toBeNull();
  });
  it('only sends a persisted identity and never accepts an incomplete success', async () => {
    const op = newTrade(owner, draft);
    const before = server(json({}));
    await expect(sendTrade(op)).rejects.toThrow();
    expect(before).not.toHaveBeenCalled();
    reserveTrade(op);
    server(json({ purchase: { total: 400000 }, idempotent: false }, 201));
    await expect(sendTrade(op)).rejects.toThrow();
    expect(readTrade(owner)).toEqual(op);
    server(json({ purchase: purchase(op.operationId), idempotent: true }));
    expect(await sendTrade(op)).toMatchObject({ kind: 'purchase', total: 400000 });
  });
  it('binds each drop and refuses a partial or inconsistent opening', async () => {
    const op = newTrade(owner, { kind: 'open', quantity: 1, boxId: 'small-safe' });
    reserveTrade(op);
    const item = { itemId: 'small-purple-01', name: '合成物品', rarity: 'small-purple', quantity: 1 };
    const row = { opening: 1, item, audit: { itemId: item.itemId, version: ECONOMY_VERSION, rarity: item.rarity, quantity: 1 } };
    const opening = { operationId: op.operationId, boxId: 'small-safe', quantity: 1, results: [row] };
    for (const results of [[], [row, row], [{ ...row, opening: 2 }], [{ ...row, item: { ...item, quantity: 2 } }]]) {
      server(json({ opening: { ...opening, results }, idempotent: false }, 201));
      await expect(sendTrade(op)).rejects.toThrow();
    }
    server(json({ opening, idempotent: false }, 201));
    expect(await sendTrade(op)).toMatchObject({ kind: 'open', items: [item] });
  });
  it('matches the exact sale lines and the confirmed whole-coin sum', async () => {
    const items = [{ itemId: 'small-purple-01', quantity: 2 }];
    const op = newTrade(owner, { kind: 'sale', items, expectedTotal: 26000 });
    reserveTrade(op);
    const line = { ...items[0], name: '合成物品', unitPrice: 13000, total: 26000 };
    const sale = { operation_id: op.operationId, economy_version: ECONOMY_VERSION, items: [line], coins: '26000' };
    for (const patch of [{ coins: '00' }, { coins: '2.6e4' }, { coins: '1' }, { items: [{ ...line, quantity: 1 }] },
      { items: [{ ...line, total: 100 }] }, { items: [{ ...line, itemId: 'other' }] }]) {
      server(json({ sale: { ...sale, ...patch }, idempotent: false }));
      await expect(sendTrade(op)).rejects.toThrow();
      expect(readTrade(owner)).toEqual(op);
    }
    server(json({ sale, idempotent: true }));
    expect(await sendTrade(op)).toMatchObject({ kind: 'sale', total: 26000 });
  });
});

import { operationId, requestSignal } from './browserSupport';
import { z } from 'zod';
import { BOXES, ECONOMY_VERSION } from '../../shared/economy';
import { accountRequest } from './accountRequest';

const id = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
const owner = z.string().regex(/^[a-zA-Z0-9-]{1,64}$/);
const positive = z.number().int().positive().safe();
const label = z.string().min(1).max(160);
const box = z.enum(['small-safe', 'large-safe']);
const base = { operationId: id, expectedUserId: owner, economyVersion: label };
const line = z.object({ itemId: label, quantity: positive.max(10000) }).strict();
const record = z.discriminatedUnion('kind', [
  z.object({ ...base, kind: z.literal('purchase'), boxId: box, quantity: positive.max(20), expectedTotal: positive }).strict(),
  z.object({ ...base, kind: z.literal('open'), boxId: box, quantity: positive.max(10) }).strict(),
  z.object({ ...base, kind: z.literal('sale'), items: z.array(line).min(1).max(155), expectedTotal: positive }).strict(),
]).refine(value => value.kind !== 'sale' || new Set(value.items.map(row => row.itemId)).size === value.items.length);
export type PendingTrade = z.infer<typeof record>;
type WithoutIdentity<T> = T extends PendingTrade ? Omit<T, keyof typeof base> : never;
export type TradeQuote = WithoutIdentity<PendingTrade>;

export function tradeKey(userId: string) {
  return 'ninegrid.trade.pending.v1.' + owner.parse(userId);
}

export function newTrade(userId: string, quote: TradeQuote): PendingTrade {
  return record.parse({ ...quote, operationId: operationId(), expectedUserId: userId, economyVersion: ECONOMY_VERSION });
}

export function readTrade(userId: string): PendingTrade | null {
  const raw = localStorage.getItem(tradeKey(userId));
  if (raw === null) return null;
  const saved = record.parse(JSON.parse(raw));
  if (saved.expectedUserId !== userId) throw new Error('交易账号不匹配');
  return saved;
}

const same = (left: PendingTrade | null, right: PendingTrade) => JSON.stringify(left) === JSON.stringify(right);

function requireCurrent(op: PendingTrade) {
  if (!same(readTrade(op.expectedUserId), op)) throw new Error('待核对的交易已变化，请重新读取。');
}

// Only a user-confirmed trade can enter this slot. Do not persist identity
// credentials, account names, inventory metadata or the outcome of a draw.
export function reserveTrade(op: PendingTrade) {
  const checked = record.parse(op);
  const previous = readTrade(checked.expectedUserId);
  if (previous && !same(previous, checked)) throw new Error('请先核对上一笔交易');
  localStorage.setItem(tradeKey(checked.expectedUserId), JSON.stringify(checked));
  requireCurrent(checked);
}

export function clearTrade(op: PendingTrade) {
  requireCurrent(op);
  localStorage.removeItem(tradeKey(op.expectedUserId));
}

const drop = z.object({ itemId: label, name: label, rarity: label, quantity: positive });
const opening = z.object({
  operationId: id, boxId: box, quantity: positive,
  results: z.array(z.object({
    opening: positive, item: drop, audit: z.object({ version: label, itemId: label, rarity: label, quantity: positive }),
  })).min(1).max(10),
});
const purchase = z.object({
  operationId: id, version: label, boxId: box, itemId: label, title: label,
  quantity: positive, unitPrice: positive, total: positive,
});
const sale = z.object({
  operation_id: id, economy_version: label, coins: z.union([positive, z.string().regex(/^[1-9]\d{0,15}$/)]),
  items: z.array(z.object({ itemId: label, quantity: positive, total: positive, unitPrice: positive })).min(1).max(155),
});

export type TradeResult =
  | { kind: 'purchase'; title: string; quantity: number; total: number }
  | { kind: 'open'; items: z.infer<typeof drop>[]; version: string }
  | { kind: 'sale'; total: number };

function verify(op: PendingTrade, value: unknown): TradeResult {
  if (op.kind === 'purchase') {
    const p = purchase.parse(value);
    if (p.operationId === op.operationId && p.version === op.economyVersion && p.boxId === op.boxId &&
        p.itemId === 'box-' + p.boxId + '-' + p.version && p.quantity === op.quantity &&
        p.total === op.expectedTotal && p.unitPrice * p.quantity === p.total)
      return { kind: 'purchase', title: p.title, quantity: p.quantity, total: p.total };
  } else if (op.kind === 'open') {
    const opened = opening.parse(value);
    if (opened.operationId === op.operationId && opened.boxId === op.boxId && opened.quantity === op.quantity &&
        opened.results.length === op.quantity && opened.results.every(({ opening, item, audit }, index) =>
          opening === index + 1 && audit.version === op.economyVersion && audit.itemId === item.itemId &&
          audit.rarity === item.rarity && audit.quantity === item.quantity))
      return { kind: 'open', items: opened.results.map(entry => entry.item), version: op.economyVersion };
  } else {
    const sold = sale.parse(value);
    const byId = new Map(sold.items.map(row => [row.itemId, row]));
    if (sold.operation_id === op.operationId && sold.economy_version === op.economyVersion &&
        Number(sold.coins) === op.expectedTotal && sold.items.length === op.items.length &&
        sold.items.reduce((sum, row) => sum + row.total, 0) === op.expectedTotal &&
        op.items.every(item => {
          const row = byId.get(item.itemId);
          return row && row.quantity === item.quantity && row.quantity * row.unitPrice === row.total;
        })) return { kind: 'sale', total: op.expectedTotal };
  }
  throw new Error('交易回执与原请求不一致');
}

const routes = { purchase: '/api/shop/purchase', open: '/api/inventory/open', sale: '/api/inventory/sell' };
const rejected = new Map([
  ['INSUFFICIENT_BALANCE', '余额不足，请刷新后重新选择数量。'],
  ['INSUFFICIENT_BOXES', '保险箱数量不足，请刷新仓库。'],
  ['ITEM_LOCKED', '锁定中的收藏不能出售。'],
  ['INSUFFICIENT_ITEM_QUANTITY', '库存数量已变化，请刷新后重新选择。'],
  ['ITEM_NOT_SELLABLE', '选择中包含不能出售的物品。'],
  ['INVENTORY_LIMIT', '库存已达上限。'],
  ['WALLET_LIMIT', '余额已达上限。'],
  ['QUOTE_CHANGED', '成交金额已变化，请刷新后重新确认。'],
  ['ECONOMY_CHANGED', '计价规则已变化，请刷新后重新确认。'],
]);

export class TradeRejected extends Error {}

export async function sendTrade(op: PendingTrade): Promise<TradeResult> {
  requireCurrent(op);
  if (op.economyVersion !== ECONOMY_VERSION ||
      (op.kind === 'purchase' && op.expectedTotal !== op.quantity * BOXES[op.boxId].price))
    throw new Error('报价已过期，请先核对原交易');
  const response = await accountRequest(op.expectedUserId, routes[op.kind], {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(op),
    signal: requestSignal(20000),
  });
  const body = await response.json();
  if (!response.ok) {
    const message = rejected.get(body?.error);
    if (message && (response.status === 409 || response.status === 422)) throw new TradeRejected(message);
    throw new Error('未能核对交易状态');
  }
  if (typeof body?.idempotent !== 'boolean') throw new Error('交易回执不完整');
  return verify(op, body[op.kind === 'open' ? 'opening' : op.kind]);
}

type Outcome = TradeResult | { kind: 'cancelled' };
const cancelled = z.object({ operationId: id, kind: z.enum(['purchase', 'open', 'sale']),
  status: z.literal('cancelled'), cancelledAt: z.string().datetime() }).strict();

function verifiedOutcome(op: PendingTrade, value: unknown): Outcome {
  const cancellation = cancelled.safeParse(value);
  if (cancellation.success && cancellation.data.kind === op.kind && cancellation.data.operationId === op.operationId)
    return { kind: 'cancelled' };
  const receipt = z.object({ operationId: id, kind: z.literal(op.kind), economyVersion: label,
    confirmedAt: z.string().datetime(), result: z.unknown() }).strict().parse(value);
  if (receipt.operationId !== op.operationId || receipt.economyVersion !== op.economyVersion)
    throw new Error('无法核对这笔交易');
  return verify(op, receipt.result);
}

export async function cancelTrade(op: PendingTrade): Promise<Outcome> {
  requireCurrent(op);
  const response = await accountRequest(op.expectedUserId, '/api/operations/' + op.operationId + '/cancel', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: requestSignal(20000),
    body: JSON.stringify({ expectedUserId: op.expectedUserId, kind: op.kind }),
  });
  if (!response.ok) throw new Error('无法确认取消结果');
  return verifiedOutcome(op, await response.json());
}

export async function checkTrade(op: PendingTrade, signal?: AbortSignal): Promise<Outcome | null> {
  const response = await accountRequest(op.expectedUserId, '/api/operations/' + op.operationId + '?kind=' + op.kind, {
    cache: 'no-store', signal: requestSignal(12000, signal),
  });
  const body = await response.json();
  if (response.status === 404 && body?.error === 'OPERATION_NOT_FOUND') return null;
  if (!response.ok) throw new Error('无法核对这笔交易');
  return verifiedOutcome(op, body);
}

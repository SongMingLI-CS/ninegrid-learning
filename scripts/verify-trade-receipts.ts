import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { COLLECTION_CATALOG } from '../shared/catalog';
import { BOXES, ECONOMY_VERSION, rarityBoxItem } from '../shared/economy';

type Send = (session: 0 | 1 | 'other', method: 'POST' | 'GET', path: string, body?: Record<string, unknown>) =>
  Promise<{ status: number; body: any }>;

type Kind = 'purchase' | 'open' | 'sale';

// Called only by the disposable PostgreSQL verifier. Both sessions represent
// the same owner. Deliberately exercise retries even when the first reply is lost.
export async function verifyTradeReceipts(pool: Pool, owner: string, send: Send) {
  const boxId = 'small-safe';
  const price = BOXES[boxId].price;
  const quantity = 2;
  const quote = { expectedUserId: owner, economyVersion: ECONOMY_VERSION };
  const purchase = { ...quote, boxId, quantity, expectedTotal: price * quantity, operationId: randomUUID() };
  const routes = { purchase: '/api/shop/purchase', open: '/api/inventory/open', sale: '/api/inventory/sell' };
  const receipt = (id: string, kind: Kind) => '/api/operations/' + id + '?kind=' + kind;
  const cancel = (id: string, kind: Kind) => send(1, 'POST', '/api/operations/' + id + '/cancel', { kind, expectedUserId: owner });
  const counts = async () => {
    const result = await pool.query(`SELECT
      (SELECT balance FROM wallets WHERE user_id=$1 AND currency='learning-coin') AS balance,
      (SELECT quantity FROM inventory_items WHERE user_id=$1 AND item_id=$2) AS boxes,
      (SELECT count(*) FROM economy_operations WHERE user_id=$1 AND kind='purchase') AS purchases,
      (SELECT count(*) FROM economy_operations WHERE user_id=$1 AND kind='open') AS openings,
      (SELECT count(*) FROM inventory_sales WHERE user_id=$1) AS sales,
      (SELECT count(*) FROM trade_cancellations WHERE user_id=$1) AS cancellations`,
    [owner, rarityBoxItem(boxId).itemId]);
    const row = result.rows[0];
    return { balance: Number(row.balance), boxes: Number(row.boxes ?? 0), purchases: Number(row.purchases),
      openings: Number(row.openings), sales: Number(row.sales), cancellations: Number(row.cancellations) };
  };
  const competing = async (kind: Kind, body: { operationId: string }) => {
    const { operationId } = body;
    const path = receipt(operationId, kind);
    assert.equal((await send(0, 'GET', path)).status, 404);
    const attempts = await Promise.all(([0, 1] as const).map(i => send(i, 'POST', routes[kind], body)));
    assert.deepEqual(attempts.map(r => r.status).sort(), kind === 'sale' ? [200, 200] : [200, 201]);
    assert.deepEqual(attempts.map(r => r.body.idempotent).sort(), [false, true]);
    const confirmed = await send(1, 'GET', path);
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.body.operationId, operationId);
    assert.equal(confirmed.body.kind, kind);
    assert.equal(confirmed.body.economyVersion, ECONOMY_VERSION);
    for (const attempt of attempts) {
      assert.deepEqual(attempt.body[kind === 'open' ? 'opening' : kind], confirmed.body.result);
    }
    assert.equal((await send('other', 'GET', path)).status, 404);
    const cancelled = await cancel(operationId, kind);
    assert.equal(cancelled.status, 200);
    assert.deepEqual(cancelled.body, confirmed.body);
    return confirmed.body.result;
  };

  await pool.query(`UPDATE wallets SET balance=balance+$2 WHERE user_id=$1 AND currency='learning-coin'`,
    [owner, price * (quantity + 1)]);
  const before = await counts();
  const bought = await competing('purchase', purchase);
  assert.equal(bought.total, purchase.expectedTotal);
  assert.deepEqual(await counts(), { ...before, balance: before.balance - purchase.expectedTotal,
    boxes: before.boxes + quantity, purchases: before.purchases + 1 });
  assert.equal((await send(1, 'POST', routes.open, { ...quote, operationId: purchase.operationId, boxId, quantity: 1 })).status, 409);

  const opening = { ...quote, boxId, quantity: 1, operationId: randomUUID() };
  const afterPurchase = await counts();
  const opened = await competing('open', opening);
  assert.equal(opened.results.length, 1);
  assert.deepEqual(await counts(), { ...afterPurchase, boxes: afterPurchase.boxes - 1, openings: afterPurchase.openings + 1 });

  const itemId: string = opened.results[0].item.itemId;
  const sale = { ...quote, items: [{ itemId, quantity: 1 }], operationId: randomUUID() };
  const afterOpen = await counts();
  const sold = await competing('sale', sale);
  const catalogItem = COLLECTION_CATALOG.find(item => item.id === itemId);
  assert.ok(catalogItem);
  assert.ok(Number.isSafeInteger(sold.coins) && sold.coins > 0);
  assert.equal(sold.coins, catalogItem.sellPrice);
  assert.deepEqual(Object.keys(sold).sort(), ['coins', 'created_at', 'economy_version', 'items', 'operation_id']);
  const inventory = await send(1, 'GET', '/api/inventory');
  assert.equal(inventory.status, 200);
  const byOperation = (row: { operation_id?: string }) => row.operation_id === sale.operationId;
  assert.deepEqual(inventory.body.sales.filter(byOperation), [sold]);
  assert.deepEqual(inventory.body.transactions.filter(byOperation), [{ ...sold, kind: 'sale' }]);
  assert.deepEqual(await counts(), { ...afterOpen, balance: afterOpen.balance + sold.coins, sales: afterOpen.sales + 1 });
  assert.equal((await send(1, 'POST', routes.purchase, { ...purchase, operationId: sale.operationId })).status, 409);

  const stopped = { ...purchase, operationId: randomUUID() };
  const afterSale = await counts();
  const stop = await cancel(stopped.operationId, 'purchase');
  assert.equal(stop.status, 200);
  assert.equal(stop.body.status, 'cancelled');
  assert.deepEqual((await cancel(stopped.operationId, 'purchase')).body, stop.body);
  assert.equal((await send(0, 'POST', routes.purchase, stopped)).body.error, 'OPERATION_CANCELLED');
  assert.deepEqual(await counts(), { ...afterSale, cancellations: afterSale.cancellations + 1 });

  const race = { ...purchase, operationId: randomUUID(), quantity: 1, expectedTotal: price };
  const prior = await counts();
  const [submitted, cancelled] = await Promise.all([
    send(0, 'POST', routes.purchase, race), cancel(race.operationId, 'purchase'),
  ]);
  const outcome = await send(1, 'GET', receipt(race.operationId, 'purchase'));
  assert.equal(outcome.status, 200);
  assert.equal(cancelled.status, 200);
  assert.deepEqual(outcome.body, cancelled.body);
  if (outcome.body.status === 'cancelled') {
    assert.equal(submitted.status, 409);
    assert.equal(submitted.body.error, 'OPERATION_CANCELLED');
    assert.deepEqual(await counts(), { ...prior, cancellations: prior.cancellations + 1 });
  } else {
    assert.equal(submitted.status, 201);
    assert.deepEqual(outcome.body.result, submitted.body.purchase);
    assert.deepEqual(await counts(), { ...prior, purchases: prior.purchases + 1, boxes: prior.boxes + 1, balance: prior.balance - price });
  }
}

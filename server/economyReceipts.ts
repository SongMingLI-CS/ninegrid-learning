import type { Express, Request } from 'express';
import type { Pool, PoolClient } from 'pg';
import { ECONOMY_VERSION } from '../shared/economy';

export type TradeKind = 'purchase' | 'open' | 'sale';
const operation = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Old clients do not send a quote or an expected owner. Neither value grants
// access. Spend only from the authenticated session, at the server's own price.
export function tradeMismatch(body: { expectedUserId?: unknown; economyVersion?: unknown; expectedTotal?: unknown },
  owner: string | undefined, amount?: number): string | null {
  if (!owner || (body.expectedUserId !== undefined && body.expectedUserId !== owner)) return 'ACCOUNT_CHANGED';
  if (body.economyVersion !== undefined && body.economyVersion !== ECONOMY_VERSION) return 'ECONOMY_CHANGED';
  if (body.expectedTotal !== undefined && body.expectedTotal !== amount) return 'QUOTE_CHANGED';
  return null;
}

const validKind = (kind: unknown): kind is TradeKind => kind === 'purchase' || kind === 'open' || kind === 'sale';

// Each writer and the cancellation endpoint take the same users row lock.
// Read-only lookups never grant permission to resubmit an operation as new.
export async function tradeConflict(client: PoolClient, owner: string | undefined, id: string, kind: TradeKind) {
  const stopped = await client.query('SELECT kind FROM trade_cancellations WHERE user_id=$1 AND operation_id=$2', [owner, id]);
  if (stopped.rows.length) return 'OPERATION_CANCELLED';
  const other = kind === 'sale'
    ? await client.query('SELECT operation_id FROM economy_operations WHERE user_id=$1 AND operation_id=$2', [owner, id])
    : await client.query('SELECT operation_id FROM inventory_sales WHERE user_id=$1 AND operation_id=$2', [owner, id]);
  return other.rows.length ? 'IDEMPOTENCY_KEY_REUSED' : null;
}

type SaleRow = {
  operation_id: string;
  items: unknown;
  coins: unknown;
  economy_version: string;
  created_at: Date | string;
};

// PostgreSQL int8 is normally text. Convert only positive, exact sale amounts,
// and publish the same fields on initial commit, recovery and inventory reads.
export function publicSale(row: SaleRow) {
  const raw = row.coins;
  const coins = typeof raw === 'bigint' || (typeof raw === 'string' && /^[1-9][0-9]{0,15}$/.test(raw))
    ? Number(raw) : raw;
  if (typeof coins !== 'number' || !Number.isSafeInteger(coins) || coins <= 0) {
    throw new RangeError('INVALID_SALE_AMOUNT');
  }
  return { operation_id: row.operation_id, items: row.items, coins,
    economy_version: row.economy_version, created_at: row.created_at };
}

type Outcome = { status: 200 | 409; body: Record<string, unknown> };

async function lookup(db: Pool | PoolClient, owner: string, operationId: string, kind: TradeKind): Promise<Outcome | null> {
  const args = [owner, operationId];
  const boxes = await db.query('SELECT kind,result,pool_version,created_at FROM economy_operations WHERE user_id=$1 AND operation_id=$2', args);
  const sales = await db.query('SELECT operation_id,items,coins,economy_version,created_at FROM inventory_sales WHERE user_id=$1 AND operation_id=$2', args);
  const stops = await db.query('SELECT kind,cancelled_at FROM trade_cancellations WHERE user_id=$1 AND operation_id=$2', args);
  const [box, sale, stop] = [boxes.rows[0], sales.rows[0], stops.rows[0]];
  if (!box && !sale && !stop) return null;
  // Older installations may have used one ID in both tables.
  if ([box, sale, stop].filter(Boolean).length !== 1 || (sale ? 'sale' : (box ?? stop).kind) !== kind)
    return { status: 409, body: { error: 'IDEMPOTENCY_KEY_REUSED' } };
  if (stop) return { status: 200, body: { operationId, kind, status: 'cancelled', cancelledAt: stop.cancelled_at } };
  return { status: 200, body: { operationId, kind, result: sale ? publicSale(sale) : box.result, economyVersion: sale?.economy_version ?? box.pool_version,
    confirmedAt: sale?.created_at ?? box.created_at } };
}

export function mountEconomyReceipts(app: Express, pool: Pool, ownerOf: (req: Request) => string | undefined) {
  app.get('/api/operations/:operationId', async (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    const owner = ownerOf(req);
    const { operationId } = req.params;
    const kind = req.query.kind;
    if (!owner) { res.status(401).json({ error: 'AUTH_REQUIRED' }); return; }
    if (!operation.test(operationId) || !validKind(kind)) { res.status(400).json({ error: 'INVALID_OPERATION' }); return; }
    try {
      const found = await lookup(pool, owner, operationId, kind);
      if (!found) { res.status(404).json({ error: 'OPERATION_NOT_FOUND' }); return; }
      res.status(found.status).json(found.body);
    } catch (error) { next(error); }
  });

  app.post('/api/operations/:operationId/cancel', async (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    const owner = ownerOf(req);
    const { operationId } = req.params;
    const kind = req.body?.kind;
    if (!owner) { res.status(401).json({ error: 'AUTH_REQUIRED' }); return; }
    if (!operation.test(operationId) || !validKind(kind)) { res.status(400).json({ error: 'INVALID_OPERATION' }); return; }
    if (req.body.expectedUserId !== owner) { res.status(409).json({ error: 'ACCOUNT_CHANGED' }); return; }
    let client: PoolClient | undefined;
    try {
      client = await pool.connect();
      await client.query('BEGIN');
      const user = await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [owner]);
      if (!user.rows.length) {
        await client.query('ROLLBACK');
        res.status(401).json({ error: 'AUTH_REQUIRED' });
        return;
      }
      const found = await lookup(client, owner, operationId, kind);
      if (found) {
        await client.query('COMMIT');
        res.status(found.status).json(found.body);
        return;
      }
      const { rows } = await client.query(
        'INSERT INTO trade_cancellations(user_id,operation_id,kind) VALUES($1,$2,$3) RETURNING cancelled_at',
        [owner, operationId, kind]);
      await client.query('COMMIT');
      res.json({ operationId, kind, status: 'cancelled', cancelledAt: rows[0].cancelled_at });
    } catch (error) {
      if (client) await client.query('ROLLBACK').catch(() => {});
      next(error);
    } finally { client?.release(); }
  });
}

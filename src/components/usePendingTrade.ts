import { useEffect, useRef, useState } from 'react';
import {
  TradeRejected, cancelTrade, checkTrade, clearTrade, newTrade, readTrade, reserveTrade, sendTrade, tradeKey,
  type PendingTrade, type TradeQuote, type TradeResult,
} from '../lib/trade';

type State =
  | { phase: 'ready' }
  | { phase: 'blocked'; message: string }
  | { phase: 'checking' | 'sending' | 'cancelling' | 'unknown' | 'missing'; op: PendingTrade };
const blocked: State = { phase: 'blocked', message: '无法读取交易记录。请检查浏览器存储权限或先核对服务器账单，原记录已保留。' };
const ready: State = { phase: 'ready' };

function load(userId: string): State {
  try {
    const op = readTrade(userId);
    return op ? { phase: 'checking', op } : ready;
  } catch {
    return blocked;
  }
}

// Serialize only the short local mutation. A slow network should never prevent
// a second tab from reading a receipt. Every settlement rechecks the whole slot.
async function exclusive(userId: string, change: () => void) {
  if (navigator.locks) await navigator.locks.request(tradeKey(userId), change);
  else change();
}

type Callbacks = {
  refresh: () => Promise<void>;
  confirmed: (result: TradeResult) => void;
  rejected: (message: string) => void;
  invalidate: () => void;
};

export function usePendingTrade(userId: string, callbacks: Callbacks) {
  const [state, setState] = useState<State>(() => load(userId));
  const current = useRef(callbacks);
  useEffect(() => { current.current = callbacks; });
  const active = useRef<AbortController | null>(null);
  const running = useRef(false);

  async function run(action: 'read' | 'retry' | 'new' | 'cancel', previous?: PendingTrade, quote?: TradeQuote) {
    if (running.current) return;
    running.current = true;
    const task = new AbortController();
    active.current = task;
    const live = () => !task.signal.aborted;
    let op: PendingTrade | undefined;
    let settled: TradeResult | { kind: 'cancelled' } | TradeRejected | undefined;
    try {
      if (action === 'new' && quote) {
        const fresh = newTrade(userId, quote);
        await exclusive(userId, () => {
          if (live()) reserveTrade(fresh);
        });
        if (!live()) return;
        op = fresh;
      } else {
        const stored = readTrade(userId);
        if (!stored) {
          setState(ready);
          return;
        }
        op = stored;
        const cancelling = action === 'cancel' && JSON.stringify(stored) === JSON.stringify(previous);
        setState({ phase: cancelling ? 'cancelling' : 'checking', op });
        const result = cancelling ? await cancelTrade(op) : await checkTrade(op, task.signal);
        if (!live()) return;
        if (result) settled = result;
        else if (action !== 'retry' || JSON.stringify(stored) !== JSON.stringify(previous)) {
          setState({ phase: 'missing', op });
          return;
        }
      }
      if (!settled) {
        setState({ phase: 'sending', op });
        try { settled = await sendTrade(op); }
        catch (error) {
          if (!(error instanceof TradeRejected)) throw error;
          settled = error;
        }
      }
      if (!live()) return;
      const verified = op;
      await exclusive(userId, () => {
        if (live()) clearTrade(verified);
      });
    } catch {
      if (!live()) return;
      const latest = load(userId);
      if ('op' in latest) setState({ phase: 'unknown', op: latest.op });
      else if (latest.phase === 'blocked') setState(blocked);
      else if (!op && action === 'new') setState({ phase: 'blocked',
        message: '未发起交易。请允许网站保存交易记录，并检查商品数量与报价。' });
      else {
        setState(ready);
        void current.current.refresh();
      }
      return;
    } finally {
      if (live()) running.current = false;
    }
    if (!live() || !settled) return;
    setState(ready);
    if (settled instanceof TradeRejected) current.current.rejected(settled.message);
    else if (settled.kind === 'cancelled') current.current.rejected('交易已取消，未扣除余额或物品。');
    else current.current.confirmed(settled);
    // Refresh failure cannot turn a verified result into another debit.
    void current.current.refresh();
  }

  useEffect(() => {
    function stop() {
      active.current?.abort();
      running.current = false;
    }
    function sync(fromPeer: boolean) {
      stop();
      if (fromPeer) current.current.invalidate();
      const latest = load(userId);
      setState(latest);
      if ('op' in latest) void run('read');
      else if (fromPeer) void current.current.refresh();
    }
    function changed(event: StorageEvent) {
      if (event.key === null || event.key === tradeKey(userId)) sync(true);
    }
    function restore(event: PageTransitionEvent) { if (event.persisted) sync(true); }
    let mounted = true;
    queueMicrotask(() => { if (mounted && !running.current) sync(false); });
    window.addEventListener('storage', changed);
    window.addEventListener('pageshow', restore);
    return () => {
      mounted = false;
      stop();
      window.removeEventListener('storage', changed);
      window.removeEventListener('pageshow', restore);
    };
  }, [userId]);

  return {
    state, busy: state.phase !== 'ready',
    submit: (quote: TradeQuote) => state.phase === 'ready' && void run('new', undefined, quote),
    check: () => void run('read'),
    cancel: () => state.phase === 'missing' && void run('cancel', state.op),
    retry: () => state.phase === 'missing' && void run('retry', state.op),
  };
}

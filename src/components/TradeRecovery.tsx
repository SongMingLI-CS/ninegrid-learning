import { useState } from 'react';
import { BOXES, ECONOMY_VERSION, formatHafverCoins } from '../../shared/economy';
import type { PendingTrade } from '../lib/trade';
import type { usePendingTrade } from './usePendingTrade';
import './TradeRecovery.css';

function description(op: PendingTrade) {
  if (op.kind === 'sale') return '出售 ' + op.items.length + ' 种收藏，合计 ' + formatHafverCoins(op.expectedTotal) + ' 币';
  const boxes = BOXES[op.boxId].title + ' ×' + op.quantity;
  return op.kind === 'purchase' ? '购买 ' + boxes + '，共 ' + formatHafverCoins(op.expectedTotal) + ' 币' : '开启 ' + boxes;
}

function CancelTrade({ cancel }: { cancel: () => void }) {
  const [confirm, setConfirm] = useState(false);
  return confirm ? <>
    <span>只取消尚未成交的请求。若已成交，将显示实际结果。</span>
    <button onClick={() => setConfirm(false)}>返回核对</button>
    <button onClick={cancel}>确认取消未成交交易</button>
  </> : <button onClick={() => setConfirm(true)}>取消未成交交易</button>;
}

export function TradeRecovery({ trade }: { trade: ReturnType<typeof usePendingTrade> }) {
  const { state } = trade;
  if (state.phase === 'ready') return null;
  if (state.phase === 'blocked') return <section className="trade-recovery" role="alert">
    <p>{state.message}</p><button onClick={trade.check}>重新读取</button>
  </section>;
  const pending = state.phase === 'cancelling' || state.phase === 'checking' || state.phase === 'sending';
  const current = state.op.economyVersion === ECONOMY_VERSION;
  return <section className="trade-recovery" aria-label="交易核对" aria-live="polite">
    <strong>{description(state.op)}</strong>
    <p>{state.phase === 'cancelling' ? '正在确认能否取消…' : state.phase === 'checking' ? '正在核对交易…' : state.phase === 'sending' ? '正在提交交易…'
      : state.phase === 'missing' ? '暂未查到回执，原请求可能仍在处理。页面不会自动重试。'
      : '交易结果尚未确认。请在原账号核对，避免重复购买、开箱或出售。'}</p>
    <small>操作号 {state.op.operationId}</small>
    {!pending && <div>
      <button onClick={trade.check}>核对交易</button>
      {state.phase === 'missing' && (current
        ? <button onClick={trade.retry}>用原操作号重试</button>
        : <span>计价规则已更新，旧报价无法重试。</span>)}
      {state.phase === 'missing' && <CancelTrade key={state.op.operationId} cancel={trade.cancel}/>}
    </div>}
  </section>;
}

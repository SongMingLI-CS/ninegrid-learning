import './AccountUsage.css';
import { useEffect, useState } from 'react';
import { apiFetch } from '../lib/api';
import { requestSignal } from '../lib/browserSupport';

type Totals = { attempts: number; pending: number; active: number; daily: number | null; tokens: number | null };
const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

function summarize(data: { period: string; calls: {
  attempts: number; active: number; unverified: number; inputTokens: string | null; outputTokens: string | null;
}[]; dailyLimit: number | null }): Totals {
  if (data.period !== 'UTC' || !Array.isArray(data.calls) ||
    (data.dailyLimit !== null && !count(data.dailyLimit))) throw Error();
  const totals: Totals = { attempts: 0, pending: 0, active: 0, daily: data.dailyLimit, tokens: null };
  for (const row of data.calls) {
    if (!count(row.attempts) || !count(row.unverified) || !count(row.active) ||
        row.unverified > row.attempts || row.active > row.unverified) throw Error();
    totals.attempts += row.attempts;
    totals.pending += row.unverified;
    totals.active += row.active;
    if (!count(totals.attempts) || !count(totals.pending) || !count(totals.active)) throw Error();
    if (row.attempts === row.unverified) {
      if (row.inputTokens === null && row.outputTokens === null) continue;
      throw Error();
    }
    if (typeof row.inputTokens !== 'string' || !/^\d+$/.test(row.inputTokens) ||
        typeof row.outputTokens !== 'string' || !/^\d+$/.test(row.outputTokens)) throw Error();
    totals.tokens = (totals.tokens ?? 0) + Number(row.inputTokens) + Number(row.outputTokens);
    if (!count(totals.tokens)) throw Error();
  }
  return totals;
}

export function AccountUsage({ userId }: { userId: string }) {
  return <UsageForAccount key={userId} userId={userId} />;
}

function UsageForAccount({ userId }: { userId: string }) {
  const [usage, setUsage] = useState<Totals | 'error' | null>(null);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setUsage(null);
    void (async () => {
      try {
        const response = await apiFetch('/api/ai/usage', {
          cache: 'no-store', signal: requestSignal(8000, controller.signal), headers: { 'x-expected-user-id': userId },
        });
        if (!response.ok) throw Error();
        const totals = summarize(await response.json());
        if (!controller.signal.aborted) setUsage(totals);
      } catch { if (!controller.signal.aborted) setUsage('error'); }
    })();
    return () => controller.abort();
  }, [revision, userId]);
  return <section aria-label="今日模型用量" className="account-usage">
    <h3>今日模型用量 <small>按 UTC 日期统计</small></h3>
    <div role="status">
      {!usage ? '正在核对用量…' : usage === 'error' ? '暂时无法核对用量，请稍后刷新。' : <>
        <strong>已登记 {usage.attempts.toLocaleString('zh-CN')} 次请求</strong>
        {usage.daily !== null && <p>个人每日上限 {usage.daily} 次，其他服务限额仍可能生效。</p>}
        {usage.tokens !== null && <p>已核对 {usage.tokens.toLocaleString('zh-CN')} 个输入和输出 token。</p>}
        {usage.active > 0 && <p>{usage.active} 次正在等待模型返回。</p>}
        {usage.pending > 0 && <p>{usage.pending} 次用量待核对，不能据此判断实际费用。</p>}
      </>}
    </div>
    <button type="button" className="text-button" disabled={!usage} onClick={() => setRevision(value => value + 1)}>刷新用量</button>
  </section>;
}

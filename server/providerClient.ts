import type { CallSpec, ProviderUsage } from './providerUsage';

const MAX_UPSTREAM_BYTES = 1_000_000;
type Envelope = {
  usage?: unknown;
  choices?: Array<{ finish_reason?: string; message?: { content?: unknown } }>;
};
type Failure = {
  ok: false;
  status: number;
  code: 'AI_DISABLED' | 'AI_DAILY_LIMIT' | 'AI_CONCURRENCY_LIMIT' | 'AI_ACCOUNTING_UNAVAILABLE' | 'RATE_LIMITED' |
    'PROVIDER_AUTH' | 'PROVIDER_RATE_LIMIT' | 'PROVIDER_UNAVAILABLE' | 'PROVIDER_ERROR' | 'INVALID_AI_OUTPUT';
  retryAfter?: number;
};
type Result = { ok: true; envelope: Envelope } | Failure;

export function retryDelay(header: string | null, now = Date.now()) {
  const value = header?.trim();
  if (!value) return;
  const seconds = /^\d+$/.test(value) ? Number(value)
    : /^[A-Z][a-z]{2}, /.test(value) ? Math.ceil((Date.parse(value) - now) / 1000) : NaN;
  return Number.isSafeInteger(seconds) && seconds >= 0 ? Math.max(1, seconds) : undefined;
}

async function readEnvelope(response: Response): Promise<Envelope | undefined> {
  const reader = response.body?.getReader();
  if (!reader) return;
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_UPSTREAM_BYTES) {
      await reader.cancel().catch(() => undefined);
      return;
    }
    chunks.push(value);
  }
  try {
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch { /* Invalid bytes or JSON carry no verifiable usage. */ }
}

// The caller owns the timeout, cancellation and business validation. A received
// envelope says nothing about course quality or whether a challenge passed.
export async function requestProvider(
  meter: ProviderUsage | undefined, spec: CallSpec, signal: AbortSignal, send: () => Promise<Response>,
): Promise<Result> {
  let id: string | undefined;
  let outcome: 'received' | 'refused' | 'unknown' = 'unknown';
  let usage: unknown;
  signal.throwIfAborted();
  if (meter) {
    try {
      const slot = await meter.reserve(spec);
      if (!slot.allowed) return { ok: false, status: 429, code: slot.code, retryAfter: slot.retryAfter };
      id = slot.id;
    } catch {
      return { ok: false, status: 503, code: 'AI_ACCOUNTING_UNAVAILABLE' };
    }
  }
  try {
    signal.throwIfAborted();
    const response = await send();
    if (!response.ok) {
      outcome = 'refused';
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 401 || response.status === 403) return { ok: false, status: 502, code: 'PROVIDER_AUTH' };
      if (response.status === 429) return {
        ok: false, status: 429, code: 'PROVIDER_RATE_LIMIT', retryAfter: retryDelay(response.headers.get('retry-after')),
      };
      return { ok: false, status: 502, code: response.status >= 500 ? 'PROVIDER_UNAVAILABLE' : 'PROVIDER_ERROR' };
    }
    const envelope = await readEnvelope(response);
    if (!envelope) return { ok: false, status: 502, code: 'INVALID_AI_OUTPUT' };
    outcome = 'received';
    usage = envelope.usage;
    return { ok: true, envelope };
  } finally {
    // Do not ask a provider to repeat a possibly billable operation when the
    // ledger write fails. The pending row remains counted and ages to unknown.
    if (id && meter) await meter.finish(id, outcome, usage).catch(() =>
      console.warn('Provider usage settlement unavailable. Reservation retained.'));
  }
}

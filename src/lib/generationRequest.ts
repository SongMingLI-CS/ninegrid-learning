import { checkActive } from './browserSupport';

function pause(signal: AbortSignal, seconds: number) {
  checkActive(signal);
  return new Promise<void>((resolve, reject) => {
    const cancel = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new DOMException('已取消', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel);
      resolve();
    }, seconds * 1000);
    signal.addEventListener('abort', cancel, { once: true });
  });
}

// A timeout or broken connection can hide a completed, billable operation.
// Only an explicit throttling response gets one bounded automatic retry.
export async function requestGenerationBatch(
  send: () => Promise<Response>, signal: AbortSignal, onWait: (seconds: number) => void,
) {
  for (let attempt = 0; ; attempt++) {
    checkActive(signal);
    let response: Response;
    try { response = await send(); }
    catch (error) {
      checkActive(signal);
      if (error instanceof TypeError) throw Error('连接中断，无法确认本次调用结果。请核对用量后再继续');
      throw error;
    }
    checkActive(signal);
    let result;
    try { result = await response.json(); }
    catch { checkActive(signal); throw Error('未收到完整回执。请核对草稿和用量后再继续'); }
    checkActive(signal);
    if (response.ok) return result;
    const code = result?.code ?? 'PROVIDER_ERROR';
    if (code === 'AI_DISABLED') throw Error('服务端已暂停模型调用，请稍后再试');
    if (code === 'AI_DAILY_LIMIT') throw Error('今日模型调用额度已用完。额度按 UTC 日期更新');
    if (code === 'AI_ACCOUNTING_UNAVAILABLE') throw Error('无法核对调用额度，本次未请求模型');
    if (code === 'ACCOUNT_CHANGED' || response.status === 401) throw Error('登录状态已变更，请用原账号重新登录');
    if (response.status === 429 && ['RATE_LIMITED', 'AI_CONCURRENCY_LIMIT', 'PROVIDER_RATE_LIMIT'].includes(code)) {
      const value = response.headers.get('Retry-After');
      const seconds = value !== null && /^\d+$/.test(value) ? Math.max(1, Number(value)) : Infinity;
      if (attempt === 0 && seconds <= 60) {
        onWait(seconds);
        await pause(signal, seconds);
        continue;
      }
      throw Error(Number.isSafeInteger(seconds) ? '请求过于频繁，请在 ' + seconds + ' 秒后再继续' : '请求过于频繁，请稍后继续');
    }
    if (code === 'PROVIDER_UNAVAILABLE' || code === 'REQUEST_TIMEOUT') {
      throw Error('模型暂时无法返回结果，已停止自动重试。请核对用量后再继续');
    }
    throw Object.assign(new Error(result?.error ?? '课程生成失败'), { code, status: response.status });
  }
}

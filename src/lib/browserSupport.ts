// Some WebViews implement AbortController but lack the newer AbortSignal helpers.
export function requestSignal(timeoutMs: number, parent?: AbortSignal): AbortSignal {
  if (parent?.aborted) return parent;
  if (typeof AbortSignal.timeout === 'function' && (!parent || typeof AbortSignal.any === 'function')) {
    const timeout = AbortSignal.timeout(timeoutMs);
    return parent ? AbortSignal.any([parent, timeout]) : timeout;
  }

  const controller = new AbortController();
  const cancel = () => {
    clearTimeout(timer);
    controller.abort(parent?.reason);
  };
  const timer = setTimeout(() => {
    parent?.removeEventListener('abort', cancel);
    controller.abort(new DOMException('请求超时', 'TimeoutError'));
  }, timeoutMs);
  parent?.addEventListener('abort', cancel, { once: true });
  return controller.signal;
}

export function checkActive(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? new DOMException('请求已取消', 'AbortError');
}

// Keep operation IDs cryptographically random even on older secure WebViews.
export function operationId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  if (globalThis.isSecureContext === false) throw new Error('请使用安全连接后再试。');
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

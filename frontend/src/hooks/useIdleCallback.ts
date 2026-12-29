type IdleWindow = Window & {
  requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
  cancelIdleCallback?: (handle: number) => void;
};

/**
 * Run `callback` when the browser is idle, with a timeout and a setTimeout fallback
 * for browsers without requestIdleCallback. Returns a cancel function.
 */
export function scheduleIdleCallback(
  callback: () => void,
  options: { timeout: number; fallbackDelay?: number },
): () => void {
  const idleWindow = window as IdleWindow;
  const idleId = idleWindow.requestIdleCallback?.(callback, { timeout: options.timeout });
  const timeoutId = idleId === undefined
    ? window.setTimeout(callback, options.fallbackDelay ?? options.timeout)
    : undefined;
  return () => {
    if (idleId !== undefined) idleWindow.cancelIdleCallback?.(idleId);
    if (timeoutId !== undefined) window.clearTimeout(timeoutId);
  };
}

/**
 * The one idle scheduler both post-startup deferrals share (POO-420 round 2
 * B4 — it was duplicated in `App.tsx` for the Sentry chunk load and in
 * `main.tsx` for the pinyin preload): the first `requestIdleCallback` when the
 * browser offers one, a 2 s timeout fallback when it does not (the same shape
 * both call sites carried).
 */
export function scheduleIdleWork(callback: () => void): void {
  const scheduleIdle = window.requestIdleCallback?.bind(window)
    ?? ((task: () => void) => window.setTimeout(task, 2000))
  scheduleIdle(callback)
}

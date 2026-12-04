/**
 * Browser control gate (POO-265 U3a, plan decision E「U3a 服务端」).
 *
 * The user's take-over / stop authority over the assistant's browser use
 * lives in the SERVER. `SessionManager` owns one `browserControl` state per
 * managed session (`{ mode, abort }`); this module wraps the session's
 * `BrowserPaneFns` record (and the browser-fast suggest fn) so that:
 *
 * - while `mode !== 'none'`, every wrapped call throws a `BrowserControlError`
 *   carrying a stable code (`BROWSER_AGENT_TAKEN_OVER` / `BROWSER_AGENT_STOPPED`)
 *   whose message is written for the model — the `browser_tool` turns it into
 *   an `isError: true` result and the TURN CONTINUES (no cancelProcessing, no
 *   `browserFastAbortController` touch — the text answer is unaffected);
 * - an in-flight call races the epoch's `abort` signal: the mode transition
 *   aborts the outgoing epoch AFTER installing the new one, so the call
 *   rejects promptly with the NEW mode instead of completing half-noticed.
 *
 * The wrapped record is handed to `guardManagedCallbackRecord` AFTER gating
 * (gate inside, trusted-scope guard outside). `assertExecutionCallbackAllowed`
 * is untouched.
 */

import type {
  AgentBrowserControlCommand,
  AgentBrowserControlErrorCode,
  AgentBrowserControlMode,
} from '@polo-ai/shared/agent/browser-tools'

/** Stable, model-visible error codes for the two blocking modes. */
export const BROWSER_AGENT_TAKEN_OVER: AgentBrowserControlErrorCode = 'BROWSER_AGENT_TAKEN_OVER'
export const BROWSER_AGENT_STOPPED: AgentBrowserControlErrorCode = 'BROWSER_AGENT_STOPPED'

/**
 * Messages are read by the model through the `browser_tool` error result
 * (`Error: <message>`). They explain the situation and the turn-scoped scope
 * of the block, and carry the bracketed code tag (repo convention, cf.
 * `[BROWSER_NAVIGATE_BLOCKED]` / `[BROWSER_PRE_DISPATCH]`).
 */
const BLOCKING_MESSAGES: Record<AgentBrowserControlCommand, string> = {
  taken_over:
    `[${BROWSER_AGENT_TAKEN_OVER}] The user has taken over the browser. ` +
    'Do not operate the browser for the rest of this turn — continue with your text answer. ' +
    'The user may hand the browser back to you.',
  stopped:
    `[${BROWSER_AGENT_STOPPED}] The user stopped the browser operation. ` +
    'The browser is unavailable for the rest of this turn — continue with your text answer.',
}

/**
 * Coded error thrown by the gate while the user holds the browser. Not a
 * `CodedError`: it never crosses the wire — it becomes the `browser_tool`
 * error text via its `message`.
 */
export class BrowserControlError extends Error {
  readonly code: AgentBrowserControlErrorCode
  readonly mode: AgentBrowserControlCommand

  constructor(mode: AgentBrowserControlCommand) {
    super(BLOCKING_MESSAGES[mode])
    this.name = 'BrowserControlError'
    this.code = mode === 'taken_over' ? BROWSER_AGENT_TAKEN_OVER : BROWSER_AGENT_STOPPED
    this.mode = mode
  }
}

/** One control epoch: the mode plus the abort that kills its in-flight calls. */
export interface BrowserControlState {
  mode: AgentBrowserControlMode
  abort: AbortController
}

/** Shape of `ManagedSession` the gate needs — keeps this module decoupled. */
export interface BrowserControlGateTarget {
  browserControl?: BrowserControlState | undefined
}

/** Absent state ≡ `none`: sessions that never entered a control transition. */
export function browserControlModeOf(managed: BrowserControlGateTarget | null | undefined): AgentBrowserControlMode {
  return managed?.browserControl?.mode ?? 'none'
}

function currentBlockingMode(managed: BrowserControlGateTarget): AgentBrowserControlCommand {
  const mode = managed.browserControl?.mode
  return mode === 'stopped' ? 'stopped' : 'taken_over'
}

/**
 * Run `run()` racing the CURRENT epoch's abort: if the control mode changes
 * while the call is in flight, the epoch abort fires and the call rejects
 * with a `BrowserControlError` for the NEW mode (the transition installs the
 * new state before aborting the outgoing epoch). Non-promise results and
 * gate targets without an epoch pass through untouched; settled calls detach
 * the listener via `finally`, so a later transition never rejects them.
 */
function raceWithControlAbort<T>(managed: BrowserControlGateTarget, run: () => T): T {
  const control = managed.browserControl
  const result = run()
  if (!control || !result || typeof (result as { then?: unknown }).then !== 'function') return result
  const signal = control.abort.signal
  if (signal.aborted) return result
  let onAbort!: () => void
  const raced = new Promise<never>((_, reject) => {
    onAbort = () => reject(new BrowserControlError(currentBlockingMode(managed)))
  })
  const cleanup = () => signal.removeEventListener('abort', onAbort)
  signal.addEventListener('abort', onAbort, { once: true })
  return Promise.race([
    (result as unknown as Promise<unknown>).finally(cleanup),
    raced,
  ]) as T
}

/**
 * The single-call gate: throws `BrowserControlError` while `mode !== 'none'`,
 * otherwise runs the fn and races it against the epoch abort.
 */
export function gateBrowserControlFn<Args extends unknown[], R>(
  managed: BrowserControlGateTarget,
  fn: (...args: Args) => R,
): (...args: Args) => R {
  return (...args: Args): R => {
    const mode = browserControlModeOf(managed)
    if (mode !== 'none') throw new BrowserControlError(mode)
    return raceWithControlAbort(managed, () => fn(...args))
  }
}

/**
 * Gate a whole `BrowserPaneFns` record in place. Functions are replaced,
 * non-function entries (none today) pass through unchanged. SessionManager
 * applies this BEFORE `guardManagedCallbackRecord` so the trusted-scope guard
 * stays the outermost wrapper and the inventory names stay stable.
 */
export function gateBrowserPaneFns<F extends Record<string, ((...args: any[]) => any) | undefined>>(
  managed: BrowserControlGateTarget,
  fns: F,
): F {
  const gated = Object.fromEntries(
    Object.entries(fns).map(([key, value]) => [
      key,
      typeof value === 'function'
        ? (gateBrowserControlFn(managed, value as (...args: unknown[]) => unknown) as unknown)
        : value,
    ]),
  ) as F
  return gated
}

/**
 * POO-379: infer whether a persisted tool result text represents a FAILURE.
 *
 * Pi sub-processes put the main-process failure marker into the tool result's
 * `details`; the Pi SDK tool result itself has no top-level error bit, so the
 * event adapter only reads `event.isError`. The SessionManager side therefore
 * infers the failure state from the text:
 *
 * 1. `event.isError === true` — an explicit error bit always wins.
 * 2. The legacy text prefixes `[ERROR]` / `Error:` / `error:` (existing
 *    behavior, kept verbatim).
 * 3. POO-379: the compact JSON failure shape
 *    `{"error":"<lowercase_snake_code>","message":"…"` — exactly what the
 *    host tools return through `toolFailure` (`JSON.stringify`, no spaces,
 *    at the very start of the text). The regex is deliberately narrow
 *    (lowercase snake_case code, `message` key next, NO whitespace) so
 *    arbitrary or pretty-printed JSON — e.g. a `cat` of a formatted file —
 *    is NEVER misread as a failure.
 */

/** Legacy failure prefixes (kept verbatim from the previous inline check). */
const ERROR_PREFIX_PATTERN = /^\s*(\[ERROR\]|Error:|error:)/;

/** Compact host-tool failure JSON: `{"error":"<code>","message":"…` with no whitespace. */
const ERROR_JSON_PATTERN = /^\{"error":"[a-z0-9_]+","message":"/;

/**
 * True when the tool result should be displayed (and persisted) as a failure
 * rather than a completion. Pure — no I/O, no session state.
 */
export function inferToolResultError(eventIsError: unknown, resultText: string): boolean {
  return eventIsError === true
    || ERROR_PREFIX_PATTERN.test(resultText)
    || ERROR_JSON_PATTERN.test(resultText);
}

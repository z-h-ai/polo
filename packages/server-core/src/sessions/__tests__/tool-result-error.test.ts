/**
 * POO-379 — failure inference for persisted tool result texts.
 *
 * Covered:
 * - the legacy text prefixes (`[ERROR]` / `Error:` / `error:`) still infer a
 *   failure (previous inline behavior in SessionManager, kept verbatim);
 * - the compact host-tool failure JSON `{"error":"<code>","message":"…"`
 *   infers a failure (POO-379: host-tool failures were previously displayed
 *   as "completed");
 * - other JSON shapes (`{"error":null,…}`, unrelated keys, `{"error":"x"}`
 *   without a message) do NOT infer a failure;
 * - an explicit `event.isError === true` wins regardless of the text, while
 *   `undefined` / `false` leave the decision to the text.
 */

import { describe, expect, test } from 'bun:test'
import { inferToolResultError } from '../tool-result-error'

describe('inferToolResultError', () => {
  test('legacy prefixes still infer a failure', () => {
    expect(inferToolResultError(undefined, '[ERROR] something broke')).toBe(true)
    expect(inferToolResultError(undefined, 'Error: something broke')).toBe(true)
    expect(inferToolResultError(undefined, 'error: something broke')).toBe(true)
    // Leading whitespace is tolerated (the legacy pattern allows it).
    expect(inferToolResultError(undefined, '  Error: indented')).toBe(true)
  })

  test('compact host-tool failure JSON infers a failure', () => {
    expect(inferToolResultError(undefined, '{"error":"publish_project_dir_required","message":"x"}')).toBe(true)
    expect(inferToolResultError(undefined, '{"error":"working_directory_unavailable","message":"session has no working directory"}')).toBe(true)
    // Exactly the JSON.stringify shape: no whitespace anywhere in the prefix.
    expect(inferToolResultError(undefined, '{"error":"image_failed","message":"nope"}')).toBe(true)
  })

  test('non-failure JSON shapes stay completions', () => {
    expect(inferToolResultError(undefined, '{"error":null,"data":1}')).toBe(false)
    expect(inferToolResultError(undefined, '{"projectId":"p"}')).toBe(false)
    // A code without the `message` key is not the failure shape.
    expect(inferToolResultError(undefined, '{"error":"x"}')).toBe(false)
    // A code with uppercase characters is not the failure shape.
    expect(inferToolResultError(undefined, '{"error":"X","message":"y"}')).toBe(false)
    // Whitespace breaks the compact shape (POO-379 review: host tools emit
    // JSON.stringify — a pretty-printed `cat`, with spaces or newlines, is
    // model content and must not be misread as a failure).
    expect(inferToolResultError(undefined, '{ "error": "x", "message": "y" }')).toBe(false)
    expect(inferToolResultError(undefined, '{\n  "error": "x",\n  "message": "y"\n}')).toBe(false)
    expect(inferToolResultError(undefined, '  {"error":"x","message":"y"}')).toBe(false)
  })

  test('explicit event.isError === true wins regardless of the text', () => {
    expect(inferToolResultError(true, 'ok')).toBe(true)
  })

  test('event.isError undefined or false defers to the text', () => {
    expect(inferToolResultError(undefined, 'ok')).toBe(false)
    expect(inferToolResultError(false, 'ok')).toBe(false)
    expect(inferToolResultError(undefined, '{"error":"publish_project_dir_required","message":"x"}')).toBe(true)
    expect(inferToolResultError(false, '{"error":"publish_project_dir_required","message":"x"}')).toBe(true)
  })
})

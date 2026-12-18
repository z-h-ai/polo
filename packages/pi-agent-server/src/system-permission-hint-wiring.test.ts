/**
 * POO-425 (U7, spec rule 11): session-server.ts wiring for the macOS
 * system-permission hint inside `wrapSingleTool`.
 *
 * The decision logic itself (`buildSystemPermissionHint`) is a pure function
 * in `packages/shared/src/agent/core/system-permission-hint.ts` and is unit
 * tested there. The wiring below is asserted structurally against the source,
 * because session-server.ts runs main() at module load and cannot be imported
 * by a test (same pattern as active-session-tools.test.ts).
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SESSION_SERVER_SOURCE = readFileSync(join(import.meta.dir, 'session-server.ts'), 'utf-8');

/** Extract the source of a top-level function up to the next declaration. */
function extractFunctionSource(source: string, signature: string): string {
  const start = source.indexOf(signature);
  expect(start).toBeGreaterThanOrEqual(0);
  const rest = source.slice(start + signature.length);
  let end = rest.length;
  for (const marker of ['\nasync function ', '\nfunction ', '\nconst ', '\n// ====']) {
    const index = rest.indexOf(marker);
    if (index > 0) end = Math.min(end, index);
  }
  // Drop line comments so comment prose can't be mistaken for code tokens.
  return rest
    .slice(0, end)
    .split('\n')
    .map(line => {
      const commentIndex = line.indexOf('//');
      return commentIndex >= 0 ? line.slice(0, commentIndex) : line;
    })
    .join('\n');
}

describe('system-permission hint wiring in wrapSingleTool (structural, source-level)', () => {
  const body = extractFunctionSource(SESSION_SERVER_SOURCE, 'function wrapSingleTool(');

  it('the subprocess imports the pure hint module from shared', () => {
    expect(SESSION_SERVER_SOURCE).toContain("from '../../shared/src/agent/core/system-permission-hint.ts'");
    expect(SESSION_SERVER_SOURCE).toContain('buildSystemPermissionHint');
  });

  it('a thrown tool error is rethrown with the hint appended to the ORIGINAL message', () => {
    const catchIndex = body.indexOf('} catch (error) {');
    expect(catchIndex).toBeGreaterThanOrEqual(0);

    const originalIndex = body.indexOf('await originalExecute(');
    expect(originalIndex).toBeGreaterThanOrEqual(0);
    expect(catchIndex).toBeGreaterThan(originalIndex);

    // The hint is built from the error message and rethrown WITH it — the
    // original message stays, output is never rewritten, no retry.
    const buildIndex = body.indexOf('buildSystemPermissionHint(sdkToolName, inputObj, message,');
    const rethrowIndex = body.indexOf('throw new Error(`${message}\\n\\n${hint}`)');
    expect(buildIndex).toBeGreaterThan(catchIndex);
    expect(rethrowIndex).toBeGreaterThan(buildIndex);

    // Misses rethrow the original error untouched.
    expect(body.indexOf('throw error;', catchIndex)).toBeGreaterThan(rethrowIndex);
  });

  it('a returned error result gets the hint appended AFTER the large-response handling', () => {
    const largeResponseIndex = body.indexOf('handleLargeResponse(');
    expect(largeResponseIndex).toBeGreaterThanOrEqual(0);

    const appendIndex = body.indexOf("buildSystemPermissionHint(sdkToolName, inputObj, resultText,");
    expect(appendIndex).toBeGreaterThan(largeResponseIndex);

    // Append happens at the normal return: a new text item is pushed onto the
    // ORIGINAL content array, and the untouched result is still the fallback.
    const appendReturnIndex = body.indexOf("content: [...result.content, { type: 'text', text: hint }]");
    expect(appendReturnIndex).toBeGreaterThan(appendIndex);
    expect(body.indexOf('return result;', appendReturnIndex)).toBeGreaterThan(appendReturnIndex);
  });

  it('a normal return is judged ONLY when the result is failure-marked (review r2 中-2)', () => {
    const appendIndex = body.indexOf("buildSystemPermissionHint(sdkToolName, inputObj, resultText,");
    expect(appendIndex).toBeGreaterThanOrEqual(0);

    // The repo's failure-mark convention (`details: { isError: true }` — set
    // by proxy tools / makeErrorResult) gates the scan: normal stdout/stderr
    // of a SUCCESSFUL command is never scanned, so output that merely
    // mentions "permission denied" cannot hint.
    const gateIndex = body.indexOf('details?.isError === true');
    expect(gateIndex).toBeGreaterThanOrEqual(0);
    expect(gateIndex).toBeLessThan(appendIndex);

    // The gate sits inside the app-sandbox guard, not before it.
    const GUARD = "initConfig?.toolExecutionPolicy !== 'app-sandbox'";
    const guardIndex = body.lastIndexOf(GUARD, gateIndex);
    expect(guardIndex).toBeGreaterThan(0);
    expect(guardIndex).toBeLessThan(gateIndex);
  });

  it('app-sandbox policy skips the hint on BOTH paths', () => {
    const GUARD = "initConfig?.toolExecutionPolicy !== 'app-sandbox'";
    const catchIndex = body.indexOf('} catch (error) {');
    const appendIndex = body.indexOf("buildSystemPermissionHint(sdkToolName, inputObj, resultText,");

    // Throw path: a guard sits between the catch and the hint build.
    const throwGuardIndex = body.indexOf(GUARD, catchIndex);
    expect(throwGuardIndex).toBeGreaterThan(catchIndex);
    expect(throwGuardIndex).toBeLessThan(body.indexOf('buildSystemPermissionHint(sdkToolName, inputObj, message,'));

    // Append path: a guard sits immediately before the append build (the
    // pre-tool-use approval also carries this guard — it predates this
    // feature and is not asserted here).
    const appendGuardIndex = body.lastIndexOf(GUARD, appendIndex);
    expect(appendGuardIndex).toBeGreaterThan(0);
    expect(appendGuardIndex).toBeLessThan(appendIndex);
  });
});

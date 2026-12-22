/**
 * POO-479 — leaf indirection for the turn runtime's diagnostic events.
 *
 * The pi worker (packages/pi-agent-server) must be able to record
 * `turn_runtime_hook_failed` (a poisoning observer hook is a bug worth one
 * line) WITHOUT statically importing `diag-log.ts`: that module's import
 * graph runs admin client → config/storage → credentials manager → the
 * native `koffi` module, which is main-process-only and would break the
 * worker's single-file bundle contract (host-production-bundle.test.ts
 * forbids non-builtin imports).
 *
 * Contract:
 *  - Wherever the diag log IS enabled (Electron main, via `enableDiagLog`),
 *    the real writer is installed and events land in diag.log — the same
 *    channel as invocation-credential-proxy's rejection logs.
 *  - Everywhere else (the worker process) the events go to stderr
 *    UNCONDITIONALLY — deliberately NOT gated behind POLO_TURN_RUNTIME_DEBUG
 *    (review round: a hook bug must never be silently droppable; the
 *    per-request issued/end logs keep that gate). The JSONL protocol lives on
 *    stdout, so stderr is safe.
 *  - Never throws; a missing sink or a failing write is swallowed.
 */

export interface TurnRuntimeDiagEvent {
  event: 'turn_runtime_hook_failed';
  /** Fixed machine token: the hook name (e.g. `onProviderEvent`). */
  hook: string;
  /** Bounded scrubbed error summary — machine categories, never payloads. */
  reason: string;
}

type TurnRuntimeDiagWriter = (event: TurnRuntimeDiagEvent) => void;

let writer: TurnRuntimeDiagWriter | null = null;

/** Installed by `enableDiagLog` so the events reach diag.log. */
export function setTurnRuntimeDiagWriter(installed: TurnRuntimeDiagWriter | null): void {
  writer = installed;
}

// --- stderr sink (review P3): consecutive same-kind events merge into ONE
// line with a count. A poisoned hook fails once per provider event, which
// would otherwise flood stderr with thousands of identical lines; a streak is
// held and flushed when a different line arrives, at a 100-event cap, or at
// process exit ('exit' also fires after an uncaught crash, so a streak is
// never silently droppable). A normal turn has no hook failures → zero
// lines. ---

const STDERR_MERGE_CAP = 100;
let pendingLine: string | null = null;
let pendingCount = 0;
let exitFlushInstalled = false;

/** Writes the held streak (with its count); exported for the exit handlers and tests. */
export function flushTurnRuntimeDiagStderr(): void {
  if (pendingLine === null) return;
  const line = pendingCount > 1
    ? `${pendingLine.slice(0, -1)} (x${pendingCount})\n`
    : pendingLine;
  pendingLine = null;
  pendingCount = 0;
  try {
    process.stderr.write(line);
  } catch {
    // stderr itself may be gone — drop.
  }
}

function installExitFlush(): void {
  if (exitFlushInstalled) return;
  exitFlushInstalled = true;
  process.once('beforeExit', flushTurnRuntimeDiagStderr);
  process.once('exit', flushTurnRuntimeDiagStderr);
}

function writeStderrHookFailure(event: TurnRuntimeDiagEvent): void {
  installExitFlush();
  const line = `[turn-runtime] hook failed: ${event.hook}: ${event.reason}\n`;
  if (pendingLine === line) {
    pendingCount += 1;
    if (pendingCount >= STDERR_MERGE_CAP) flushTurnRuntimeDiagStderr();
    return;
  }
  flushTurnRuntimeDiagStderr();
  pendingLine = line;
  pendingCount = 1;
}

export function writeTurnRuntimeDiagEvent(event: TurnRuntimeDiagEvent): void {
  if (writer) {
    try {
      writer(event);
    } catch {
      // A failing diagnostic write must never surface to the request path.
    }
    return;
  }
  // No diag log in this process: stderr, always on (no environment gate).
  writeStderrHookFailure(event);
}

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

/** POO-479: a poisoning observer hook is a bug worth one line. */
export interface TurnRuntimeHookFailedDiagEvent {
  event: 'turn_runtime_hook_failed';
  /** Fixed machine token: the hook name (e.g. `onProviderEvent`). */
  hook: string;
  /** Bounded scrubbed error summary — machine categories, never payloads. */
  reason: string;
}

/**
 * POO-568 A3: the request-time microcompact transform failed unexpectedly.
 * It falls back to the untouched request context (never breaks the request),
 * but the failure is a bug worth one line — same policy as hook failures.
 */
export interface MicrocompactFailedDiagEvent {
  event: 'microcompact_failed';
  /** Bounded scrubbed error summary — machine categories, never payloads. */
  reason: string;
}

/**
 * POO-568 review P1-1: the pressure reading had NO assistant usage to
 * calibrate against (first request / usage-less history) and fell back to
 * the pure message-copy estimate. Bounded: only requests before the first
 * valid usage can emit it.
 */
export interface MicrocompactEstimateFallbackDiagEvent {
  event: 'microcompact_estimate_fallback';
  /** Bounded machine summary: which fallback and the token numbers. */
  reason: string;
}

/**
 * POO-568 review P1-1: the self-calibration took effect for the FIRST time
 * on this session (fixed overhead added to the message estimate) — one line
 * per install for the acceptance ledger.
 */
export interface MicrocompactEstimateCalibratedDiagEvent {
  event: 'microcompact_estimate_calibrated';
  /** Bounded machine summary: the calibration value and its two inputs. */
  reason: string;
}

/**
 * POO-569 B2: the approved-plan reinjection SKIPPED this turn's plan section
 * — the contextPin path failed containment (realpath outside plans/) or the
 * file went missing. One line per skip; the injection lifecycle must stay
 * observable (越界或缺失跳过记事件, plan B2).
 */
export interface ReinjectPlanSkippedDiagEvent {
  event: 'reinject_plan_skipped';
  /** Bounded machine summary: which check failed and with which path. */
  reason: string;
}

export type TurnRuntimeDiagEvent =
  | TurnRuntimeHookFailedDiagEvent
  | MicrocompactFailedDiagEvent
  | MicrocompactEstimateFallbackDiagEvent
  | MicrocompactEstimateCalibratedDiagEvent
  | ReinjectPlanSkippedDiagEvent;

type TurnRuntimeDiagWriter = (event: TurnRuntimeDiagEvent) => void;

let writer: TurnRuntimeDiagWriter | null = null;

/** Installed by `enableDiagLog` so the events reach diag.log. */
export function setTurnRuntimeDiagWriter(installed: TurnRuntimeDiagWriter | null): void {
  writer = installed;
}

// --- stderr sink (review P3; N4 re-merge): the FIRST occurrence of a line
// writes DIRECTLY — a worker killed by SIGKILL runs no exit handler, so a
// held line would be lost; a single failure must reach stderr immediately.
// Only CONSECUTIVE DUPLICATES are held and merged into one "(xN)" count line
// (N = occurrences after the first), flushed when a different line arrives,
// at a 100-duplicate cap, or at process exit ('exit' also fires after an
// uncaught crash, so a held duplicate count is never silently droppable). A
// poisoned hook failing once per provider event still cannot flood stderr,
// and a normal turn has no hook failures → zero lines. ---

const STDERR_MERGE_CAP = 100;
let pendingLine: string | null = null;
/** Duplicates of `pendingLine` held since its first DIRECT write. */
let pendingDuplicates = 0;
let exitFlushInstalled = false;

function writeStderrLine(line: string): void {
  try {
    process.stderr.write(line);
  } catch {
    // stderr itself may be gone — drop.
  }
}

/** Writes the held duplicate count (if any); exported for the exit handlers and tests. */
export function flushTurnRuntimeDiagStderr(): void {
  if (pendingLine === null || pendingDuplicates === 0) return;
  writeStderrLine(`${pendingLine.slice(0, -1)} (x${pendingDuplicates})\n`);
  pendingDuplicates = 0;
}

function installExitFlush(): void {
  if (exitFlushInstalled) return;
  exitFlushInstalled = true;
  process.once('beforeExit', flushTurnRuntimeDiagStderr);
  process.once('exit', flushTurnRuntimeDiagStderr);
}

function writeStderrHookFailure(event: TurnRuntimeDiagEvent): void {
  installExitFlush();
  const line = event.event === 'turn_runtime_hook_failed'
    ? `[turn-runtime] hook failed: ${event.hook}: ${event.reason}\n`
    : `[turn-runtime] ${event.event}: ${event.reason}\n`;
  if (pendingLine === line) {
    pendingDuplicates += 1;
    if (pendingDuplicates >= STDERR_MERGE_CAP) flushTurnRuntimeDiagStderr();
    return;
  }
  flushTurnRuntimeDiagStderr(); // the previous streak's duplicate count
  pendingLine = line;
  pendingDuplicates = 0;
  writeStderrLine(line); // the FIRST occurrence goes out immediately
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

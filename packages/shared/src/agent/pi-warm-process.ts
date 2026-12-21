/**
 * POO-438: single-slot warm pool for the Pi agent-server subprocess.
 *
 * Entering a project's new-conversation page pre-spawns ONE assistant
 * subprocess (prewarmPiSubprocess) so the first send can adopt it
 * (acquirePiSubprocess) instead of paying the cold process start. The pool
 * is deliberately dumb:
 *   - ONE slot — the same moment usually has one new conversation open;
 *   - the child is handed over only when the caller's fingerprint matches
 *     the prewarmed one AND the process is still alive; the slot is cleared
 *     on handover (exactly-once adoption);
 *   - an unused child is killed after a 10 minute TTL and on app quit.
 *
 * The fingerprint covers cwd, nodePath, args and env MINUS session-specific
 * entries (POLO_AI_SESSION_DIR is the only one — it is derived from the
 * session id, and an adopted child is re-bound to the real session directory
 * by the init handshake) plus an explicit `profile` tag so differently-shaped
 * spawns (managed desktop vs custom endpoint vs CLI) can never adopt each
 * other's children even when their environments coincide. cwd IS part of the
 * fingerprint on purpose (POO-438 review): Bun auto-loads `.env*` and
 * `bunfig.toml` from the process cwd at STARTUP — a warm child started in a
 * different directory than the session's spawn cwd would behave differently
 * from a cold child in ways no init-time chdir can undo, so it must never be
 * adopted.
 *
 * The adopted child behaves exactly like a freshly spawned one from the
 * caller's point of view: it was spawned with the SAME executable, args and
 * environment fingerprint, no init has been sent yet (the child sits in its
 * JSONL read loop), and the caller attaches its own readline/exit wiring and
 * sends `init` as usual — the init handler re-binds the session directory
 * and working directory (session-server handleInit).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';

/**
 * Env entries that describe ONE session and must never split the fingerprint.
 * Deliberately only session-ID-derived keys: `POLO_AI_WORKSPACE_PATH` (project
 * directory) and `ANTHROPIC_DEFAULT_HAIKU_MODEL` (connection-derived mini
 * model) are NOT session-specific — they are part of the prewarm spec, and
 * the SessionManager builds both sides from ONE shared helper
 * (SessionManager.buildManagedSessionEnvOverrides) so this list and the real
 * session env can never drift again (the POO-438 review HIGH).
 */
const SESSION_SPECIFIC_ENV_KEYS: ReadonlySet<string> = new Set([
  'POLO_AI_SESSION_DIR',
]);

/** Profile tag a managed-desktop prewarm/spawn pair shares (POO-438). */
export const WARM_PI_PROFILE_MANAGED_DESKTOP = 'managed-desktop';

/** How long an unclaimed warm child may live. */
export const WARM_PI_TTL_MS = 10 * 60_000;

export interface WarmPiSpawnSpec {
  nodePath: string;
  args: string[];
  /** The directory the child is spawned in — for the managed-desktop prewarm
   *  this is the project directory of the new-conversation page. Part of the
   *  fingerprint (see the header comment: Bun loads .env files and
   *  bunfig.toml from the startup cwd; the init handshake's chdir cannot
   *  retrofit that). */
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Spawn-shape discriminator (e.g. WARM_PI_PROFILE_MANAGED_DESKTOP). Two
   *  spawns with different profiles never adopt each other's child. */
  profile?: string;
}

export interface PrewarmPiSubprocessOptions {
  /** Test hook — shrinks the TTL so expiry can be observed quickly. */
  ttlMs?: number;
}

interface WarmSlot {
  child: ChildProcess;
  fingerprint: string;
  ttlTimer: NodeJS.Timeout;
  exitListener: () => void;
  errorListener: () => void;
}

let slot: WarmSlot | null = null;

function stableStringifyEnv(env: NodeJS.ProcessEnv | undefined): Array<[string, string]> {
  return Object.entries(env ?? {})
    .filter(([key]) => !SESSION_SPECIFIC_ENV_KEYS.has(key))
    .map(([key, value]) => [key, String(value)] as [string, string])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Stable fingerprint over the spawn spec: profile + cwd + nodePath + args +
 * env minus session-specific entries. Same spec → same hash; a changed proxy,
 * credential-stripping shape, override or runtime path → a different hash.
 *
 * KNOWN LIMITATION (POO-438 review, accepted): the env side covers the MAIN
 * process's entire `process.env` (that is what buildPiSubprocessEnvironment
 * starts from), and the main process mutates its own env at runtime (login
 * shell env refresh, Windows CLAUDE_CODE_GIT_BASH_PATH detection). One such
 * refresh after the prewarm silently invalidates the slot — the next send's
 * fingerprint mismatches and a cold child is spawned. That direction is SAFE
 * (never a wrong adoption), only a lower hit rate; narrowing the hashed env
 * to the keys that actually reach the child is a deliberate future decision,
 * not a fix.
 */
export function computeWarmPiFingerprint(spec: WarmPiSpawnSpec): string {
  const payload = JSON.stringify({
    profile: spec.profile ?? 'default',
    cwd: spec.cwd,
    nodePath: spec.nodePath,
    args: [...spec.args],
    env: stableStringifyEnv(spec.env),
  });
  return createHash('sha256').update(payload).digest('hex');
}

function clearSlot(): void {
  if (!slot) return;
  clearTimeout(slot.ttlTimer);
  slot.child.removeListener('exit', slot.exitListener);
  slot.child.removeListener('error', slot.errorListener);
  slot = null;
}

function isChildAlive(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null && !child.killed;
}

/**
 * Pre-spawn ONE warm child for the given spec. Any child already in the slot
 * is disposed first (single slot). Best-effort: a spawn failure clears the
 * slot; the next real spawn simply takes the cold path. The child starts in
 * spec.cwd — the SAME directory a cold spawn of the adopting session would
 * use, so Bun's startup-time .env files and bunfig.toml loading matches.
 */
export function prewarmPiSubprocess(spec: WarmPiSpawnSpec, options?: PrewarmPiSubprocessOptions): ChildProcess | null {
  disposeWarmPiSubprocess();
  let child: ChildProcess;
  try {
    child = spawn(spec.nodePath, spec.args, {
      cwd: spec.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...spec.env },
    });
  } catch {
    return null;
  }

  const exitListener = () => {
    // A warm child that died on its own frees the slot for the next prewarm.
    if (slot?.child === child) clearSlot();
  };
  const errorListener = () => {
    // Spawn failures (ENOENT, …) leave an unusable child in the slot.
    if (slot?.child === child) clearSlot();
  };
  child.once('exit', exitListener);
  child.once('error', errorListener);

  const ttlTimer = setTimeout(() => disposeWarmPiSubprocess(), options?.ttlMs ?? WARM_PI_TTL_MS);
  // Never hold the app's event loop open for the pool.
  ttlTimer.unref?.();

  slot = { child, fingerprint: computeWarmPiFingerprint(spec), ttlTimer, exitListener, errorListener };
  return child;
}

/** Whether the slot currently holds a LIVE child with exactly this fingerprint. */
export function hasWarmPiSubprocess(spec: WarmPiSpawnSpec): boolean {
  return slot !== null
    && slot.fingerprint === computeWarmPiFingerprint(spec)
    && isChildAlive(slot.child);
}

/**
 * POO-438 final arbitration (de-silencing): whether the slot currently holds
 * a LIVE child whose fingerprint does NOT match this spec — a differently
 * shaped warm child occupies the single slot. Read-only diagnostic probe for
 * the adopter (pi-agent): an EMPTY slot and a slot held by another shape are
 * different refusal reasons on `agent_warm_adopted`. Never a claim; the
 * mismatched child stays put for its own shape.
 */
export function hasMismatchedWarmPiSubprocess(spec: WarmPiSpawnSpec): boolean {
  return slot !== null
    && slot.fingerprint !== computeWarmPiFingerprint(spec)
    && isChildAlive(slot.child);
}

/**
 * Test-only probe (the M14 pin): whether the live slot's TTL timer is
 * unref'd — i.e. never holds the host's event loop open for the pool's
 * 10-minute lifetime. Null when the slot is empty. A process-level probe
 * cannot observe this: while the warm child lives, its stdio pipes keep the
 * loop alive regardless of the timer's ref state.
 */
export function warmPiSlotTtlTimerIsUnrefForTests(): boolean | null {
  if (!slot) return null;
  return slot.ttlTimer.hasRef?.() === false;
}

/**
 * Adopt the warm child when the spec's fingerprint matches. The slot is
 * cleared on handover (exactly-once); a mismatch returns null and leaves the
 * decision (keep retrying later / spawn fresh) to the caller. A mismatched
 * child STAYS in the slot — the prewarmed profile may still be claimed by its
 * own shape, and the TTL collects it otherwise.
 *
 * No liveness re-check here, deliberately (POO-438 review nit): the exit/error
 * listeners attached at prewarm time clear the slot the moment a death is
 * OBSERVED, so a child sitting in the slot is alive as far as this module can
 * know. A child that died within the un-dispatched-event window is handed to
 * the adopter — whose init handshake detects the death and cold-starts
 * (pi-agent spawnSubprocess), so the caller never hangs on it.
 */
export function acquirePiSubprocess(spec: WarmPiSpawnSpec): ChildProcess | null {
  if (!slot) return null;
  if (slot.fingerprint !== computeWarmPiFingerprint(spec)) return null;
  const child = slot.child;
  clearSlot();
  return child;
}

/** Kill the warm child and free the slot. Idempotent; safe on app quit. */
export function disposeWarmPiSubprocess(): void {
  if (!slot) return;
  const { child } = slot;
  clearSlot();
  try {
    child.kill();
  } catch {
    // A child that is already gone must not break the dispose path.
  }
}

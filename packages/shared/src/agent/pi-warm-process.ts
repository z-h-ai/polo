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
 * The fingerprint covers nodePath, args and env MINUS session-specific
 * entries (POLO_AI_SESSION_DIR — an adopted child is redirected to the real
 * session directory by the init handshake) plus an explicit `profile` tag so
 * differently-shaped spawns (managed desktop vs custom endpoint vs CLI) can
 * never adopt each other's children even when their environments coincide.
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

/** Env entries that describe ONE session and must never split the fingerprint. */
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
 * Stable fingerprint over the spawn spec: profile + nodePath + args + env
 * minus session-specific entries. Same spec → same hash; a changed proxy,
 * credential-stripping shape, override or runtime path → a different hash.
 */
export function computeWarmPiFingerprint(spec: WarmPiSpawnSpec): string {
  const payload = JSON.stringify({
    profile: spec.profile ?? 'default',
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
 * slot; the next real spawn simply takes the cold path.
 */
export function prewarmPiSubprocess(spec: WarmPiSpawnSpec, options?: PrewarmPiSubprocessOptions): ChildProcess | null {
  disposeWarmPiSubprocess();
  let child: ChildProcess;
  try {
    child = spawn(spec.nodePath, spec.args, {
      // The spawner's cwd is a placeholder — an adopted child is redirected
      // by the init handshake (session-server handleInit chdir). cwd is
      // deliberately NOT part of the fingerprint.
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
 * Adopt the warm child when the spec's fingerprint matches and the process
 * is alive. The slot is cleared on handover (exactly-once); a mismatch or a
 * dead child returns null and leaves the decision (keep retrying later /
 * spawn fresh) to the caller. A mismatched child STAYS in the slot — the
 * prewarmed profile may still be claimed by its own shape, and the TTL
 * collects it otherwise.
 */
export function acquirePiSubprocess(spec: WarmPiSpawnSpec): ChildProcess | null {
  if (!slot) return null;
  if (slot.fingerprint !== computeWarmPiFingerprint(spec)) return null;
  if (!isChildAlive(slot.child)) {
    // Dead weight: free the slot so the next prewarm is not blocked by it.
    clearSlot();
    return null;
  }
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

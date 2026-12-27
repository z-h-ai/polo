/**
 * POO-223 (OBS-LOG-02): desktop wiring for the always-on diagnostic log.
 *
 * The writer lives in `@polo-ai/shared/diagnostics`; this module is the only
 * place that turns it on and feeds it the events only the Electron main process
 * can see: app start (version, build channel, OS, architecture), how the
 * previous run ended, the startup credential health check, update stage
 * transitions and the clean-shutdown marker.
 *
 * POO-224 (OBS-SRV-01): the same version/OS/arch triple is also what the
 * desktop declares on every admin request, so the identity injection lives here
 * next to the `app_start` record instead of a second wiring point.
 *
 * Everything here is best-effort: the writer never throws and logging must not
 * influence any feature.
 */
import { app } from 'electron'
import { arch, platform, release } from 'os'
import { isAbsolute, relative } from 'path'
import type { EventSink } from '@polo-ai/server-core/transport'
import { classifyAdminClientIdentity, setAdminClientIdentity } from '@polo-ai/shared/admin'
import {
  endDiagRun,
  startDiagRun,
  writeDiagEvent,
  type DiagAppInfo,
  type DiagPrevRunExit,
} from '@polo-ai/shared/diagnostics'
import { RPC_CHANNELS, type UpdateInfo } from '../shared/types'
import { consumeCompileCacheHandoff } from './compile-cache'

let lastUpdateStage: string | null = null

export interface DiagRunStart {
  prevRunExit: DiagPrevRunExit
  lastStartAt?: string
}

/**
 * Enable the log and write the `app_start` record. Called once at module load,
 * before `whenReady`, so the run marker exists before anything can crash and
 * an abnormal previous exit is recorded before the UI comes up.
 */
export function initDiagEvents(): DiagRunStart {
  return startDiagRun(currentDiagAppInfo())
}

/**
 * POO-573 (BOOT-04): no future version may boot into a silent dead chain
 * again. The watchdog arms at `app_start` and, unless the boot chain walks to
 * its end (`completeBootWatchdog`), records `boot_watchdog_fired` — a
 * machine-readable "this run never finished starting" marker in diag.log,
 * where POO-573 only showed a run stopping after `credential_check`.
 * Best-effort by construction: writeDiagEvent never throws.
 */
const BOOT_WATCHDOG_TIMEOUT_MS = 60_000
let bootWatchdogTimer: ReturnType<typeof setTimeout> | null = null
let bootWatchdogFired = false
let bootCompleted = false

export function armBootWatchdog(timeoutMs = BOOT_WATCHDOG_TIMEOUT_MS): void {
  if (bootWatchdogTimer) clearTimeout(bootWatchdogTimer)
  bootWatchdogFired = false
  bootWatchdogTimer = setTimeout(() => {
    bootWatchdogTimer = null
    bootWatchdogFired = true
    writeDiagEvent({ event: 'boot_watchdog_fired', stage: 'whenready_pending' })
  }, timeoutMs)
  bootWatchdogTimer.unref?.()
}

/**
 * The whenReady chain reached its end (success or handled failure — both are
 * "the chain walked through", a hang is the only failure mode this guards).
 * Late completions after a fired watchdog still record, with `late: true`.
 */
export function completeBootWatchdog(): void {
  if (bootWatchdogTimer) {
    clearTimeout(bootWatchdogTimer)
    bootWatchdogTimer = null
  }
  if (bootCompleted) return
  bootCompleted = true
  writeDiagEvent({ event: 'boot_completed', late: bootWatchdogFired })
}

/** Test seam: reset the watchdog so an isolated test can arm it again. */
export function resetBootWatchdogForTests(): void {
  if (bootWatchdogTimer) clearTimeout(bootWatchdogTimer)
  bootWatchdogTimer = null
  bootWatchdogFired = false
  bootCompleted = false
}

/**
 * POO-413 review (L10): the diagnostic log must not carry an absolute cache
 * directory (it contains the account name). A directory UNDER the user data
 * directory is recorded relative to it (`node-compile-cache/<v8-tag>`,
 * `instance-N/node-compile-cache/…`); anything else — or an unavailable data
 * directory — drops the field entirely, leaving the status code to tell the
 * outcome.
 */
function userDataRelativeDir(dir: string): string | undefined {
  try {
    const rel = relative(app.getPath('userData'), dir)
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return undefined
    return rel
  } catch {
    return undefined
  }
}

/**
 * POO-413 (PERF-M1): the bootstrap entry (dist/entry.cjs) enabled the V8
 * compile cache BEFORE the main bundle could load — the outcome crossed the
 * bundle boundary as an in-process handoff (see compile-cache.ts), because
 * the diagnostic-log writer is only usable from here (after
 * `initDiagEvents`) and cannot fit the entry's size budget. Consumes the
 * handoff and writes the whitelisted `compile_cache_status` record — the
 * status code, the data-directory-relative cache directory (L10) and, on a
 * failure, the errno reason code only (never the raw message, N4) — never
 * any other content.
 */
export function recordStartupCompileCacheStatus(): void {
  const handoff = consumeCompileCacheHandoff()
  if (!handoff) return
  writeDiagEvent({
    event: 'compile_cache_status',
    status: handoff.status,
    dir: handoff.dir === undefined ? undefined : userDataRelativeDir(handoff.dir),
    // The handoff's reason is already a bare errno code; the key is omitted
    // entirely when there is none, like `dir` above.
    ...(handoff.reason === undefined ? {} : { reason: handoff.reason }),
  })
}

/**
 * POO-226 (OBS-FB-05): the same version / build channel / OS triple the
 * diagnostics page shows, read fresh so a dev reload or an update is
 * reflected. Also fills `clientVersion`/`clientPlatform` of the feedback
 * package so the server sees the same identity the log recorded.
 */
export function getDiagAppInfo(): DiagAppInfo {
  return currentDiagAppInfo()
}

function currentDiagAppInfo(): DiagAppInfo {
  return {
    version: app.getVersion(),
    build: buildIdentifier(),
    os: platform(),
    osRelease: release(),
    arch: arch(),
    packaged: app.isPackaged,
  }
}

/**
 * The build identity of this run. Development builds are `dev`. A packaged
 * app carries the build-time provenance (POO-222 K4: the CI run number and
 * git sha, injected as esbuild defines); when neither is present (a build
 * from before the defines existed) it falls back to the bare channel name.
 */
function buildIdentifier(): string {
  if (!app.isPackaged) return 'dev'
  const build = process.env.SENTRY_ELECTRON_BUILD_NUMBER
  const sha = process.env.SENTRY_ELECTRON_GIT_SHA
  if (!build && !sha) return 'packaged'
  return ['packaged', build, sha].filter(Boolean).join(' ')
}

/**
 * POO-224 K5: declare the desktop identity (`x-polo-client` + `User-Agent`) on
 * every admin request so polo-admin records the real version and platform
 * instead of `node`. Uses Node's `process.platform` / `process.arch` vocabulary
 * (darwin/arm64, win32/x64) which is exactly what the server's pattern accepts.
 * `setAdminClientIdentity` rejects a malformed value outright rather than
 * letting a header the server would discard go on the wire.
 *
 * A refusal would otherwise be invisible: every request of the whole run loses
 * the headers and the server records `node` with no local trace. So it is
 * recorded as a diag event carrying the refused segment category only — the
 * version value itself is in `app_start` and is not repeated here.
 * `writeDiagEvent` is inert while the log is disabled and never throws, so a
 * refusal cannot affect startup either way.
 */
export function initAdminClientIdentity(): void {
  const identity = {
    version: app.getVersion(),
    os: process.platform,
    arch: process.arch,
  }
  if (setAdminClientIdentity(identity)) return
  const rejection = classifyAdminClientIdentity(identity)
  // Always non-null here (the same check just refused the identity); the guard
  // only narrows the type.
  if (rejection !== null) {
    writeDiagEvent({ event: 'admin_client_identity_rejected', reason: rejection })
  }
}

/** Startup credential health check: only issue types, never messages or paths. */
export function recordCredentialCheck(healthy: boolean, issueTypes: readonly string[]): void {
  writeDiagEvent({ event: 'credential_check', healthy, issueTypes })
}

/**
 * Wrap the RPC event sink so every update broadcast is mirrored into the log
 * as a stage transition (available → downloading → ready → installing | error).
 * Repeated broadcasts of the same stage are collapsed to one line.
 */
export function withDiagUpdateEvents(sink: EventSink): EventSink {
  return (channel, target, ...args) => {
    if (channel === RPC_CHANNELS.update.AVAILABLE) recordUpdateStage(args[0])
    sink(channel, target, ...args)
  }
}

function recordUpdateStage(payload: unknown): void {
  if (!payload || typeof payload !== 'object') return
  const info = payload as UpdateInfo
  const stage = updateStageOf(info)
  if (!stage || stage === lastUpdateStage) return
  lastUpdateStage = stage
  writeDiagEvent({
    event: 'app_update',
    stage,
    currentVersion: info.currentVersion,
    latestVersion: info.latestVersion ?? undefined,
  })
}

function updateStageOf(info: UpdateInfo): string | null {
  switch (info.downloadState) {
    case 'error': return 'error'
    case 'installing': return 'installing'
    case 'ready': return 'ready'
    case 'downloading': return 'downloading'
    default: return info.available ? 'available' : null
  }
}

/**
 * Record the clean shutdown and clear the run marker. `reason` distinguishes a
 * user quit from an update install in the log.
 */
export function shutdownDiagEvents(reason: string): void {
  endDiagRun(reason)
}

/**
 * POO-223 (OBS-LOG-02): desktop wiring for the always-on diagnostic log.
 *
 * The writer lives in `@polo-ai/shared/diagnostics`; this module is the only
 * place that turns it on and feeds it the events only the Electron main process
 * can see: app start (version, build channel, OS, architecture), how the
 * previous run ended, the startup credential health check, update stage
 * transitions and the clean-shutdown marker.
 *
 * Everything here is best-effort: the writer never throws and logging must not
 * influence any feature.
 */
import { app } from 'electron'
import { arch, platform, release } from 'os'
import type { EventSink } from '@polo-ai/server-core/transport'
import {
  endDiagRun,
  startDiagRun,
  writeDiagEvent,
  type DiagPrevRunExit,
} from '@polo-ai/shared/diagnostics'
import { RPC_CHANNELS, type UpdateInfo } from '../shared/types'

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
  return startDiagRun({
    version: app.getVersion(),
    build: buildIdentifier(),
    os: platform(),
    osRelease: release(),
    arch: arch(),
    packaged: app.isPackaged,
  })
}

/**
 * The packaged app carries no CI build number (version in package.json is the
 * release identity), so the build field records the channel instead of
 * inventing an identifier.
 */
function buildIdentifier(): string {
  return app.isPackaged ? 'packaged' : 'dev'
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

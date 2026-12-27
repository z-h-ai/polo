/**
 * POO-573 (BOOT-04) — the boot watchdog: a boot that never finishes must
 * leave a machine-readable diag record instead of silence.
 *
 * `armBootWatchdog` starts a timer at app_start; `completeBootWatchdog` marks
 * the whenReady chain's end. The tests prove:
 * 1. an armed watchdog that never completes writes `boot_watchdog_fired`;
 * 2. a completing boot writes `boot_completed` with `late: false`;
 * 3. a boot completing AFTER the watchdog fired writes `boot_completed`
 *    with `late: true` (slow but eventually-completing stays visible).
 */

import { describe, it, expect, afterEach, mock } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

mock.module('electron', () => ({
  app: { getVersion: () => '0.0.0-poo573-test', isPackaged: false },
}))

const {
  armBootWatchdog,
  completeBootWatchdog,
  resetBootWatchdogForTests,
} = await import('../diag-events')
const {
  disableDiagLog,
  enableDiagLog,
} = await import('@polo-ai/shared/diagnostics')

let tempDir: string | null = null

function eventsInLog(): Array<Record<string, unknown>> {
  if (!tempDir) return []
  const logPath = join(tempDir, 'diag.log')
  if (!existsSync(logPath)) return []
  return readFileSync(logPath, 'utf8')
    .split('\n')
    .filter(line => line.trim() !== '')
    .map(line => JSON.parse(line) as Record<string, unknown>)
}

function bootEvents(): Array<Record<string, unknown>> {
  return eventsInLog().filter(e => e.event === 'boot_completed' || e.event === 'boot_watchdog_fired')
}

afterEach(() => {
  disableDiagLog()
  resetBootWatchdogForTests()
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true })
    tempDir = null
  }
})

describe('boot watchdog (POO-573 BOOT-04)', () => {
  it('records boot_watchdog_fired when the boot chain never completes', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'polo-diag-watchdog-'))
    enableDiagLog({ filePath: join(tempDir, 'diag.log') })

    armBootWatchdog(30)
    await new Promise(resolve => setTimeout(resolve, 120))

    const events = bootEvents()
    expect(events.length).toBe(1)
    expect(events[0]!.event).toBe('boot_watchdog_fired')
    expect(events[0]!.stage).toBe('whenready_pending')
  })

  it('records boot_completed without a watchdog firing on a normal boot', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'polo-diag-watchdog-'))
    enableDiagLog({ filePath: join(tempDir, 'diag.log') })

    armBootWatchdog(5_000)
    completeBootWatchdog()

    const events = bootEvents()
    expect(events.length).toBe(1)
    expect(events[0]!.event).toBe('boot_completed')
    expect(events[0]!.late).toBe(false)
  })

  it('marks a late completion after the watchdog already fired', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'polo-diag-watchdog-'))
    enableDiagLog({ filePath: join(tempDir, 'diag.log') })

    armBootWatchdog(30)
    await new Promise(resolve => setTimeout(resolve, 120))
    completeBootWatchdog()

    const events = bootEvents()
    expect(events.length).toBe(2)
    expect(events[0]!.event).toBe('boot_watchdog_fired')
    expect(events[1]!.event).toBe('boot_completed')
    expect(events[1]!.late).toBe(true)
  })

  it('never double-records boot_completed', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'polo-diag-watchdog-'))
    enableDiagLog({ filePath: join(tempDir, 'diag.log') })

    armBootWatchdog(5_000)
    completeBootWatchdog()
    completeBootWatchdog()
    completeBootWatchdog()

    const completed = bootEvents().filter(e => e.event === 'boot_completed')
    expect(completed.length).toBe(1)
  })
})

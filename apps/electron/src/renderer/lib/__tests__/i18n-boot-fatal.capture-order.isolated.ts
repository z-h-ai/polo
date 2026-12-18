/**
 * POO-420 review item 2 — both renderer boot failure sites must capture the
 * error with the `errorSource: i18n-boot` tag BEFORE they console.error it.
 *
 * Sentry's console integration promotes every `console.error(Error)` into its
 * own exception event and marks that error object captured synchronously, so
 * a capture issued after the console call is dropped by the SDK as "already
 * captured" and only the untagged console-mechanism event would ship. This is
 * the same root cause commit 3c397cc54 fixed for InputErrorBoundary (same
 * test style: the order is pinned on a shared sequence counter across the
 * mocked facade and a spied console).
 *
 * The sites live in `./lib/i18n-boot-fatal` (extracted from main.tsx so they
 * are importable in a bun test — main.tsx's module scope starts the whole app
 * graph and the Tailwind CSS entry).
 *
 * Harness family: components/app-shell/input/__tests__/InputErrorBoundary.capture-order.isolated.ts
 * (happy-dom globals + bun mock.module). Run per-file:
 * `bun test ./apps/electron/src/renderer/lib/__tests__/i18n-boot-fatal.capture-order.isolated.ts`
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') GlobalRegistrator.register()

/** One recorded facade or console call, in a shared monotonic order. */
interface RecordedCall {
  seq: number
  kind: 'capture' | 'console'
  tags?: Record<string, string>
  args?: unknown[]
}

const calls: RecordedCall[] = []
let seqCounter = 0

mock.module('../error-reporting', () => ({
  captureException: (error: unknown, hints?: { tags?: Record<string, string> }) => {
    calls.push({ seq: seqCounter++, kind: 'capture', tags: hints?.tags })
    return error
  },
}))

const { renderFatalI18nBootError, reportPostSettleBootFailure } = await import('../i18n-boot-fatal')

const realConsoleError = console.error
beforeEach(() => {
  calls.length = 0
  seqCounter = 0
  document.body.textContent = ''
  document.body.innerHTML = '<div id="_boot_splash"></div><div id="root"></div>'
  console.error = (...args: unknown[]) => {
    calls.push({ seq: seqCounter++, kind: 'console', args })
  }
})

afterEach(() => {
  document.body.innerHTML = ''
  console.error = realConsoleError
})

describe('i18n-boot fatal failure capture order (POO-420 review item 2)', () => {
  it('renderFatalI18nBootError captures with the errorSource: i18n-boot tag BEFORE the console call', () => {
    const error = new Error('fatal i18n boot marker')

    renderFatalI18nBootError(error)

    const capture = calls.find((call) => call.kind === 'capture')
    const consoleLine = calls.find(
      (call) => call.kind === 'console' && String(call.args?.[0]).includes('[main] the UI language packs failed to load'),
    )
    expect(capture).toBeDefined()
    expect(consoleLine).toBeDefined()
    expect(capture!.tags).toEqual({ errorSource: 'i18n-boot' })
    expect(capture!.seq).toBeLessThan(consoleLine!.seq)
    // Exactly one capture for one failure.
    expect(calls.filter((call) => call.kind === 'capture')).toHaveLength(1)
  })

  it('renderFatalI18nBootError still renders the bilingual fatal page', () => {
    renderFatalI18nBootError(new Error('fatal i18n boot marker'))

    expect(document.getElementById('_boot_splash')).toBeNull() // the splash is gone
    const page = document.querySelector('#root > div')
    expect(page).toBeTruthy()
    expect(page!.textContent).toContain('应用界面文件加载失败')
    expect(page!.textContent).toContain('Please reinstall Polo')
  })

  it('reportPostSettleBootFailure captures with the errorSource: i18n-boot tag BEFORE the console call', () => {
    const error = new Error('post-settle boot failure marker')

    reportPostSettleBootFailure(error)

    const capture = calls.find((call) => call.kind === 'capture')
    const consoleLine = calls.find(
      (call) =>
        call.kind === 'console' && String(call.args?.[0]).includes('[main] the renderer boot failed after the i18n setup'),
    )
    expect(capture).toBeDefined()
    expect(consoleLine).toBeDefined()
    expect(capture!.tags).toEqual({ errorSource: 'i18n-boot' })
    expect(capture!.seq).toBeLessThan(consoleLine!.seq)
    expect(calls.filter((call) => call.kind === 'capture')).toHaveLength(1)
  })
})

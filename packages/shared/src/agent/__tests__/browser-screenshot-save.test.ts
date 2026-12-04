/**
 * POO-286 U6 tests: `browser_tool screenshot --save <path.png>`.
 *
 * Covers the plan's red line — WITHOUT `--save` the screenshot command's
 * request shape and output are byte-for-byte unchanged — plus the `--save`
 * parse rules, forced PNG + viewport metadata, session-saver hand-off
 * (no fallback write location), the three-line result text, batch-mode
 * "last saved wins", and the `image-preview` fence shape used by pi-agent.
 */

import { describe, it, expect } from 'bun:test'
import {
  executeBrowserToolCommand,
  formatScreenshotSavedPreview,
  type SaveScreenshotFn,
} from '../browser-tool-runtime'
import type { BrowserPaneFns, BrowserScreenshotArgs, BrowserScreenshotResult } from '../browser-tools'

interface ScreenshotCall {
  args: BrowserScreenshotArgs
  result: BrowserScreenshotResult
}

interface SaveCall {
  rawPath: string
  data: Buffer
  mimeType: 'image/png'
}

interface Fixture {
  fns: BrowserPaneFns
  screenshotCalls: ScreenshotCall[]
  saveCalls: SaveCall[]
  saver: SaveScreenshotFn
  /** Override the capture result for the next test. */
  nextScreenshotResult: (result: BrowserScreenshotResult) => void
  /** Override the saver outcome for the next test. */
  nextSaveOutcome: (outcome: SaveScreenshotFn | { error: Error }) => void
}

function createFixture(initialCapture?: Partial<BrowserScreenshotResult>): Fixture {
  const screenshotCalls: ScreenshotCall[] = []
  const saveCalls: SaveCall[] = []

  let captureResult: BrowserScreenshotResult = {
    imageBuffer: Buffer.from('fake-png-data'),
    imageFormat: 'png',
    ...initialCapture,
  }
  let saverOverride: SaveScreenshotFn | { error: Error } | undefined

  const saver: SaveScreenshotFn = async (rawPath, image) => {
    // Record the attempt BEFORE invoking the override so failing savers are
    // still observable in saveCalls.
    saveCalls.push({ rawPath, data: image.data, mimeType: image.mimeType })
    if (saverOverride && 'error' in saverOverride) throw saverOverride.error
    const active = saverOverride ?? (async (path: string, img: { data: Buffer }) => ({
      path,
      absolutePath: `/workdir/${path}`,
      bytes: img.data.length,
    })) as SaveScreenshotFn
    return active(rawPath, image)
  }

  const fns = {
    screenshot: async (args?: BrowserScreenshotArgs) => {
      const result = captureResult
      screenshotCalls.push({ args: args ?? {}, result })
      return result
    },
    screenshotRegion: async () => captureResult,
    listWindows: async () => [],
  } as unknown as BrowserPaneFns

  return {
    fns,
    screenshotCalls,
    saveCalls,
    saver,
    nextScreenshotResult(result) {
      captureResult = result
    },
    nextSaveOutcome(outcome) {
      saverOverride = outcome
    },
  }
}

function run(command: string | string[], fixture: Fixture, extra?: { saveScreenshot?: SaveScreenshotFn }) {
  return executeBrowserToolCommand({
    command,
    fns: fixture.fns,
    sessionId: 'test-session',
    saveScreenshot: extra?.saveScreenshot === undefined ? fixture.saver : extra.saveScreenshot,
  })
}

// ============================================================================
// Regression: without --save behavior is unchanged (byte-for-byte)
// ============================================================================

describe('screenshot without --save (regression red line)', () => {
  it('sends the legacy screenshot request with NO includeMetadata key', async () => {
    const f = createFixture()
    await run('screenshot', f)
    expect(f.screenshotCalls).toHaveLength(1)
    // Exact request shape: no includeMetadata (metadata must stay absent), no png.
    expect(f.screenshotCalls[0]!.args).toEqual({ annotate: false, format: 'jpeg' })
    expect(f.saveCalls).toHaveLength(0)
  })

  it('produces the exact legacy two-line output and inline image, no saved field', async () => {
    const f = createFixture()
    const result = await run('screenshot', f)
    // Byte-for-byte shape (capture time is the only dynamic part).
    expect(result.output).toMatch(/^Screenshot captured \(13 B PNG\)\nCapture time: \d+ms$/)
    expect(result.appendReleaseHint).toBe(true)
    expect(result.image).toEqual({
      data: Buffer.from('fake-png-data').toString('base64'),
      mimeType: 'image/png',
      sizeBytes: 13,
    })
    expect(result.saved).toBeUndefined()
    expect(result.output).not.toContain('Saved to:')
    expect(result.output).not.toContain('Screenshot saved')
    expect(result.output).not.toContain('Viewport:')
    expect(result.output).not.toContain('Metadata:')
  })

  it('keeps legacy --annotated and --png behavior', async () => {
    const f = createFixture()
    const annotated = await run('screenshot --annotated', f)
    expect(f.screenshotCalls[0]!.args).toEqual({ annotate: true, format: 'jpeg' })
    expect(annotated.output).toMatch(
      /^Annotated screenshot captured \(13 B PNG\) — element refs \(@eN\) are overlaid on interactive elements\nCapture time: \d+ms$/,
    )

    const png = await run('screenshot --png', f)
    expect(f.screenshotCalls[1]!.args).toEqual({ annotate: false, format: 'png' })
    expect(png.output).toMatch(/^Screenshot captured \(13 B PNG\)\nCapture time: \d+ms$/)
  })

  it('does not call the saver for legacy commands', async () => {
    const f = createFixture()
    await run('screenshot --annotated', f)
    await run('screenshot --png', f)
    expect(f.saveCalls).toHaveLength(0)
  })

  it('still ignores unknown flags silently (existing behavior)', async () => {
    const f = createFixture()
    const result = await run('screenshot --bogus-flag', f)
    expect(result.output).toMatch(/^Screenshot captured \(13 B PNG\)\nCapture time: \d+ms$/)
  })
})

// ============================================================================
// --save parse rules
// ============================================================================

describe('screenshot --save parsing', () => {
  it('appends .png when the extension is missing', async () => {
    const f = createFixture()
    await run('screenshot --save shots/page', f)
    expect(f.saveCalls[0]!.rawPath).toBe('shots/page.png')
  })

  it('keeps an explicit .png path and resolves quoted values with spaces', async () => {
    const f = createFixture()
    await run('screenshot --save "my shot.png"', f)
    expect(f.saveCalls[0]!.rawPath).toBe('my shot.png')
  })

  it('rejects a missing value', async () => {
    const f = createFixture()
    await expect(run('screenshot --save', f)).rejects.toThrow('--save requires a file path')
    expect(f.screenshotCalls).toHaveLength(0)
    expect(f.saveCalls).toHaveLength(0)
  })

  it('rejects a repeated --save', async () => {
    const f = createFixture()
    await expect(run('screenshot --save a.png --save b.png', f)).rejects.toThrow('more than once')
    expect(f.screenshotCalls).toHaveLength(0)
  })

  it('rejects --save together with --annotated or -a', async () => {
    const f = createFixture()
    await expect(run('screenshot --save a.png --annotated', f)).rejects.toThrow('cannot be combined with --annotated')
    await expect(run('screenshot --save a.png -a', f)).rejects.toThrow('cannot be combined with --annotated')
    expect(f.screenshotCalls).toHaveLength(0)
    expect(f.saveCalls).toHaveLength(0)
  })

  it('rejects non-.png extensions', async () => {
    const f = createFixture()
    await expect(run('screenshot --save shot.jpg', f)).rejects.toThrow('requires a .png path')
    await expect(run('screenshot --save shot.jpeg', f)).rejects.toThrow('requires a .png path')
    await expect(run('screenshot --save shot.', f)).rejects.toThrow('requires a .png path')
    expect(f.screenshotCalls).toHaveLength(0)
    expect(f.saveCalls).toHaveLength(0)
  })

  it('does not add --save to screenshot-region', async () => {
    const f = createFixture({ imageBuffer: Buffer.from('region') })
    // screenshot-region has no --save; unknown flags stay silently ignored.
    const result = await run('screenshot-region 0 0 10 10 --save x.png', f)
    expect(f.saveCalls).toHaveLength(0)
    expect(result.saved).toBeUndefined()
    expect(result.image).toBeDefined()
    expect(result.output).toContain('Region screenshot captured')
  })
})

// ============================================================================
// --save behavior: forced PNG + metadata, session saver, three-line text
// ============================================================================

describe('screenshot --save behavior', () => {
  it('forces png + includeMetadata:true and hands the raw bytes to the saver', async () => {
    const f = createFixture({
      imageBuffer: Buffer.from('png-bytes'),
      metadata: { viewport: { width: 1440, height: 900, dpr: 2, scrollX: 0, scrollY: 0 } },
    })
    const result = await run('screenshot --png --save shots/page', f)
    expect(f.screenshotCalls[0]!.args).toEqual({ annotate: false, format: 'png', includeMetadata: true })
    expect(f.saveCalls).toHaveLength(1)
    expect(f.saveCalls[0]!.rawPath).toBe('shots/page.png')
    expect(f.saveCalls[0]!.data.toString()).toBe('png-bytes')
    expect(f.saveCalls[0]!.mimeType).toBe('image/png')
    expect(result.image).toBeUndefined()
  })

  it('returns the exact three-line text and saved info', async () => {
    const f = createFixture({
      metadata: { viewport: { width: 1440, height: 900, dpr: 2 } },
    })
    const result = await run('screenshot --save shot.png', f)
    expect(result.output).toBe([
      'Screenshot saved (13 B)',
      'Saved to: shot.png',
      'Viewport: 1440x900 @ DPR 2',
    ].join('\n'))
    expect(result.saved).toEqual({
      relativePath: 'shot.png',
      absolutePath: '/workdir/shot.png',
      bytes: 13,
      viewport: { width: 1440, height: 900, dpr: 2 },
    })
    expect(result.output).not.toContain('Metadata:')
    expect(result.appendReleaseHint).toBe(true)
  })

  it('defaults dpr to 1 when metadata omits it', async () => {
    const f = createFixture({ metadata: { viewport: { width: 390, height: 844 } } })
    const result = await run('screenshot --save shot.png', f)
    expect(result.output).toContain('Viewport: 390x844 @ DPR 1')
    expect(result.saved?.viewport).toEqual({ width: 390, height: 844, dpr: 1 })
  })

  it('writes Viewport: unknown when metadata is missing', async () => {
    const f = createFixture()
    const result = await run('screenshot --save shot.png', f)
    expect(result.output).toBe([
      'Screenshot saved (13 B)',
      'Saved to: shot.png',
      'Viewport: unknown',
    ].join('\n'))
    expect(result.saved?.viewport).toBeNull()
  })

  it('fails with an explicit error when no saver is wired (no working directory)', async () => {
    const f = createFixture()
    await expect(
      executeBrowserToolCommand({ command: 'screenshot --save shot.png', fns: f.fns, sessionId: 's' }),
    ).rejects.toThrow('当前会话没有工作目录，无法保存；请在设置了工作目录的会话里使用 --save')
    // The screenshot must not even be captured — fail before any write.
    expect(f.screenshotCalls).toHaveLength(0)
  })

  it('fails the whole command when the saver rejects — no fallback write', async () => {
    const f = createFixture()
    f.nextSaveOutcome({ error: new Error('path is outside the session working directory') })
    await expect(run('screenshot --save ../escape.png', f)).rejects.toThrow(
      'path is outside the session working directory',
    )
    expect(f.screenshotCalls).toHaveLength(1)
    // Raw path is passed through unchanged — boundary enforcement lives in the saver.
    expect(f.saveCalls[0]!.rawPath).toBe('../escape.png')
  })
})

// ============================================================================
// Batch mode: last saved result wins
// ============================================================================

describe('screenshot --save in batch mode', () => {
  it('carries the saved info of the LAST saved screenshot', async () => {
    const f = createFixture()
    const result = await run('screenshot --save first.png; screenshot --save second.png', f)
    expect(f.saveCalls.map((c) => c.rawPath)).toEqual(['first.png', 'second.png'])
    expect(result.saved?.relativePath).toBe('second.png')
    expect(result.saved?.absolutePath).toBe('/workdir/second.png')
    expect(result.output).toContain('Saved to: first.png')
    expect(result.output).toContain('Saved to: second.png')
  })

  it('keeps saved info when the save is not the final batch command', async () => {
    const f = createFixture()
    const result = await run('screenshot --save shot.png; windows', f)
    expect(result.saved?.relativePath).toBe('shot.png')
  })

  it('never lets a legacy inline image override the saved info (adapter precedence)', async () => {
    const f = createFixture()
    const result = await run('screenshot; screenshot --save shot.png', f)
    expect(result.saved?.relativePath).toBe('shot.png')
    // Batch keeps the last legacy image by existing contract (`lastImage`);
    // the pi-agent branch gives `saved` precedence, so the fence points at the
    // saved file and the inline image is ignored there.
    expect(result.image?.data).toBe(Buffer.from('fake-png-data').toString('base64'))
  })
})

// ============================================================================
// image-preview fence shape (used by the pi-agent browser branch)
// ============================================================================

describe('formatScreenshotSavedPreview', () => {
  it('renders the image-preview fence pointing at the saved absolute path', () => {
    const preview = formatScreenshotSavedPreview({ absolutePath: '/workdir/shots/page.png' })
    expect(preview).toBe([
      '',
      '```image-preview',
      JSON.stringify({ src: '/workdir/shots/page.png', title: 'Browser Screenshot' }, null, 2),
      '```',
    ].join('\n'))
  })
})

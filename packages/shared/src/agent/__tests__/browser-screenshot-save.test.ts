/**
 * POO-286 U6 tests: `browser_tool screenshot --save <path.png>`.
 *
 * Covers the plan's red line — WITHOUT `--save` the screenshot command's
 * request shape and output are byte-for-byte unchanged — plus the `--save`
 * parse rules, clean PNG capture + CSS/PNG-derived viewport (addendum B2),
 * session-saver hand-off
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
  evaluateCalls: string[]
  saver: SaveScreenshotFn
  /** Override the capture result for the next test. */
  nextScreenshotResult: (result: BrowserScreenshotResult) => void
  /** Override the page metrics the `evaluate` probe returns for the next test. */
  nextEvaluateResult: (result: unknown) => void
  /** Override the saver outcome for the next test. */
  nextSaveOutcome: (outcome: SaveScreenshotFn | { error: Error }) => void
}

/** Minimal PNG: signature + IHDR width/height at bytes 16–23 (addendum B2). */
function makePng(width: number, height: number): Buffer {
  const buf = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function createFixture(initialCapture?: Partial<BrowserScreenshotResult>): Fixture {
  const screenshotCalls: ScreenshotCall[] = []
  const saveCalls: SaveCall[] = []
  const evaluateCalls: string[] = []

  let captureResult: BrowserScreenshotResult = {
    imageBuffer: Buffer.from('fake-png-data'),
    imageFormat: 'png',
    ...initialCapture,
  }
  // Null = the page probe fails (CSS viewport unavailable).
  let evaluateResult: unknown = null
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
    evaluate: async (expression: string) => {
      evaluateCalls.push(expression)
      if (evaluateResult === null) throw new Error('evaluate unavailable')
      return evaluateResult
    },
  } as unknown as BrowserPaneFns

  return {
    fns,
    screenshotCalls,
    saveCalls,
    evaluateCalls,
    saver,
    nextScreenshotResult(result) {
      captureResult = result
    },
    nextEvaluateResult(result) {
      evaluateResult = result
    },
    nextSaveOutcome(outcome) {
      saverOverride = outcome
    },
  }
}

function run(command: string | string[], fixture: Fixture, extra?: {
  saveScreenshot?: SaveScreenshotFn
  resolveSavePath?: (savePath: string) => Promise<unknown>
}) {
  return executeBrowserToolCommand({
    command,
    fns: fixture.fns,
    sessionId: 'test-session',
    saveScreenshot: extra?.saveScreenshot === undefined ? fixture.saver : extra.saveScreenshot,
    resolveSavePath: extra?.resolveSavePath,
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

  it('rejects the --save=path.png spelling with an explicit error (not silently ignored)', async () => {
    const f = createFixture()
    await expect(run('screenshot --save=shot.png', f)).rejects.toThrow('Separate the flag and the path with a space')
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
// --save behavior: clean PNG capture, CSS/PNG-derived viewport, three-line text
// ============================================================================

describe('screenshot --save behavior', () => {
  it('captures a CLEAN png (no includeMetadata) and hands the raw bytes to the saver', async () => {
    const f = createFixture({ imageBuffer: Buffer.from('png-bytes') })
    const result = await run('screenshot --png --save shots/page', f)
    // Addendum B2: includeMetadata must NOT be sent — the manager never put a
    // viewport in that metadata, and it would draw an overlay onto the image.
    expect(f.screenshotCalls[0]!.args).toEqual({ annotate: false, format: 'png' })
    expect(f.saveCalls).toHaveLength(1)
    expect(f.saveCalls[0]!.rawPath).toBe('shots/page.png')
    expect(f.saveCalls[0]!.data.toString()).toBe('png-bytes')
    expect(f.saveCalls[0]!.mimeType).toBe('image/png')
    expect(result.image).toBeUndefined()
  })

  it('derives the viewport from the CSS page metrics and the PNG header: DPR 2 case', async () => {
    const f = createFixture({ imageBuffer: makePng(1440, 900) })
    f.nextEvaluateResult({ viewportWidth: 720, viewportHeight: 450 })
    const result = await run('screenshot --save shot.png', f)
    expect(result.output).toBe([
      'Screenshot saved (24 B)',
      'Saved to: shot.png',
      'Viewport: 720x450 @ DPR 2',
    ].join('\n'))
    expect(result.saved).toEqual({
      relativePath: 'shot.png',
      absolutePath: '/workdir/shot.png',
      bytes: 24,
      viewport: { width: 720, height: 450, dpr: 2 },
    })
    expect(result.output).not.toContain('Metadata:')
    expect(result.appendReleaseHint).toBe(true)
  })

  it('rounds a fractional dpr to two decimals', async () => {
    const f = createFixture({ imageBuffer: makePng(911, 568) })
    f.nextEvaluateResult({ viewportWidth: 609, viewportHeight: 380 })
    const result = await run('screenshot --save shot.png', f)
    // 911/609 ≈ 1.4959; 568/380 ≈ 1.4947 — same within the 2% window.
    expect(result.output).toContain('Viewport: 609x380 @ DPR 1.5')
    expect(result.saved?.viewport).toEqual({ width: 609, height: 380, dpr: 1.5 })
  })

  it('reports PNG pixels when the CSS viewport is unavailable', async () => {
    const f = createFixture({ imageBuffer: makePng(1440, 900) })
    // evaluate stays null → no CSS size.
    const result = await run('screenshot --save shot.png', f)
    expect(result.output).toContain('Viewport: 1440x900 px (CSS size unavailable)')
    expect(result.saved?.viewport).toBeUndefined()
  })

  it('writes Viewport: unknown when neither CSS nor PNG size is available', async () => {
    const f = createFixture()
    const result = await run('screenshot --save shot.png', f)
    expect(result.output).toBe([
      'Screenshot saved (13 B)',
      'Saved to: shot.png',
      'Viewport: unknown',
    ].join('\n'))
    expect(result.saved?.viewport).toBeUndefined()
  })

  it('trusts the PNG pixels and notes css-mismatch when the ratios disagree beyond 2%', async () => {
    const f = createFixture({ imageBuffer: makePng(1440, 1000) })
    f.nextEvaluateResult({ viewportWidth: 720, viewportHeight: 450 })
    const result = await run('screenshot --save shot.png', f)
    // width ratio 2.0 vs height ratio ≈2.222 → >2% apart.
    expect(result.output).toContain('Viewport: 1440x1000 @ DPR 2 (CSS size mismatch)')
    expect(result.saved?.viewport).toEqual({ width: 1440, height: 1000, dpr: 2 })
    expect(result.saved?.viewportNote).toBe('css-mismatch')
  })

  it('fails with an explicit error when no saver is wired (no working directory)', async () => {
    const f = createFixture()
    await expect(
      executeBrowserToolCommand({ command: 'screenshot --save shot.png', fns: f.fns, sessionId: 's' }),
    ).rejects.toThrow('--save requires a session working directory; use it in a session that has a working directory set.')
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

  it('prevalidates the save path BEFORE the capture and rethrows the boundary error verbatim (R3)', async () => {
    const f = createFixture()
    await expect(
      run('screenshot --png --save ../escape.png', f, {
        resolveSavePath: async () => {
          throw new Error('[path_outside_working_directory] relative path escapes the working directory: ../escape.png')
        },
      }),
    ).rejects.toThrow('[path_outside_working_directory] relative path escapes the working directory: ../escape.png')
    // The whole point: an escaping path never burns a screenshot.
    expect(f.screenshotCalls).toHaveLength(0)
    expect(f.saveCalls).toHaveLength(0)
  })

  it('calls resolveSavePath with the parsed (png-suffixed) path before capturing, then saves normally (R3)', async () => {
    const f = createFixture()
    const resolved: string[] = []
    const result = await run('screenshot --save shots/page', f, {
      resolveSavePath: async (savePath) => {
        resolved.push(savePath)
        return { relativePath: savePath, absolutePath: `/workdir/${savePath}` }
      },
    })
    expect(resolved).toEqual(['shots/page.png'])
    expect(f.screenshotCalls).toHaveLength(1)
    expect(f.saveCalls).toHaveLength(1)
    expect(result.saved?.relativePath).toBe('shots/page.png')
  })

  it('skips prevalidation when no resolver is wired (older hosts) and still saves (R3)', async () => {
    const f = createFixture()
    const result = await run('screenshot --save shot.png', f, { resolveSavePath: undefined })
    expect(f.screenshotCalls).toHaveLength(1)
    expect(result.saved?.relativePath).toBe('shot.png')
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

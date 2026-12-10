/**
 * Electron platform factory — creates PlatformServices from Electron APIs.
 *
 * Extracted from main/index.ts so it can be injected into bootstrapServer()
 * without duplicating construction logic.
 */

import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PlatformServices } from '../runtime/platform'

export interface ElectronPlatformOptions {
  app: Electron.App
  nativeImage: typeof import('electron').nativeImage
  shell: typeof import('electron').shell
  nativeTheme: typeof import('electron').nativeTheme
  logger: PlatformServices['logger']
  isDebugMode: boolean
  getLogFilePath?: () => string | undefined
  captureError?: (error: Error) => void
  /**
   * POO-304 (D9): the OS-level transcode for images Chromium's decoder
   * cannot read (HEIC/HEIF/TIFF). Default implementation: macOS `sips` (the
   * system binary — no bundled dependency; it FAILS on a corrupt file, so the
   * coded refusal keeps its meaning). Windows/Linux ship no default — such
   * inputs keep the plain refusal and the renderer shows the localized
   * unsupported face. Injected in tests.
   */
  transcodeToJpeg?: (input: string, maxPixels: number, quality: number) => Promise<Buffer>
}

/** The macOS default: `sips -s format jpeg` into a temp file, read back.
 * Returns ONLY when the conversion truly succeeded — a corrupt/undecodable
 * input exits non-zero and the promise rejects. */
function defaultTranscodeToJpeg(input: string, maxPixels: number, quality: number): Promise<Buffer> {
  const out = join(mkdtempSync(join(tmpdir(), 'polo-transcode-')), 'out.jpg')
  return new Promise<Buffer>((resolve, reject) => {
    execFile('/usr/bin/sips', [
      '-s', 'format', 'jpeg',
      '-s', 'formatOptions', String(quality),
      '-Z', String(maxPixels),
      input, '--out', out,
    ], (error) => {
      if (error) {
        rmSync(out, { force: true })
        reject(error)
        return
      }
      readFile(out)
        .then(
          (buffer) => { rmSync(out, { force: true }); resolve(buffer) },
          (readError) => { rmSync(out, { force: true }); reject(readError) },
        )
    })
  })
}

export function createElectronPlatform(opts: ElectronPlatformOptions): PlatformServices {
  const { app, nativeImage, shell, nativeTheme, logger } = opts
  // POO-304 (D9): an injected transcoder wins; otherwise macOS gets the sips
  // default and other platforms none (the refusal path stays honest there).
  const transcodeToJpeg = opts.transcodeToJpeg
    ?? (process.platform === 'darwin' ? defaultTranscodeToJpeg : undefined)

  return {
    appRootPath: app.isPackaged ? app.getAppPath() : process.cwd(),
    resourcesPath: process.resourcesPath,
    isPackaged: app.isPackaged,
    appVersion: app.getVersion(),
    openExternal: (url) => shell.openExternal(url),
    openPath: (p) => shell.openPath(p).then(() => {}),
    showItemInFolder: (p) => shell.showItemInFolder(p),
    quit: () => app.quit(),
    systemDarkMode: () => nativeTheme.shouldUseDarkColors,
    imageProcessor: {
      async getMetadata(buffer) {
        const img = nativeImage.createFromBuffer(buffer)
        if (img.isEmpty()) return null
        const { width, height } = img.getSize()
        return (width && height) ? { width, height } : null
      },
      async process(input, processOpts = {}) {
        const img = typeof input === 'string'
          ? nativeImage.createFromPath(input)
          : nativeImage.createFromBuffer(input)
        // POO-304 (D9 修复): nativeImage's regular decoder has NO HEIC/HEIF/
        // TIFF codec (measured on this repo's Electron: createFromPath returns
        // an empty image for both), so the file:readDataUrl transcode branch —
        // and every other consumer of the platform image processor — refused
        // EVERY legal transcode-only image. Fall back to the OS transcoder for
        // JPEG requests on PATH inputs; a failed conversion falls through to
        // the same plain refusal as before (buffer inputs never transcode —
        // the OS tools take paths only).
        if (img.isEmpty() && transcodeToJpeg && typeof input === 'string' && processOpts.format === 'jpeg') {
          try {
            return await transcodeToJpeg(input, processOpts.resize?.width ?? 4096, processOpts.quality ?? 90)
          } catch (transcodeError) {
            logger.warn?.(`imageProcessor: OS transcode failed for ${input}:`, transcodeError instanceof Error ? transcodeError.message : String(transcodeError))
          }
        }
        if (img.isEmpty()) throw new Error('Invalid image input')

        let result = img
        if (processOpts.resize) {
          const { width: tw, height: th } = processOpts.resize
          const fit = processOpts.fit ?? 'inside'
          if (fit === 'inside') {
            const { width: sw, height: sh } = result.getSize()
            const scale = Math.min(tw / sw, th / sh, 1)
            result = result.resize({
              width: Math.round(sw * scale),
              height: Math.round(sh * scale),
            })
          } else {
            result = result.resize({ width: tw, height: th })
          }
        }
        return (processOpts.format === 'jpeg')
          ? result.toJPEG(processOpts.quality ?? 90)
          : result.toPNG()
      },
    },
    logger,
    isDebugMode: opts.isDebugMode,
    getLogFilePath: opts.getLogFilePath,
    captureError: opts.captureError,
  }
}

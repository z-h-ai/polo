/**
 * POO-304 (D9 修复) — the platform image processor's transcode-only image
 * fallback (HEIC/HEIF/TIFF).
 *
 * Defect (measured on this repo's Electron): nativeImage's regular decoder
 * has NO HEIC/HEIF/TIFF codec — `createFromPath`/`createFromBuffer` return an
 * EMPTY image for both — so `file:readDataUrl`'s transcode branch
 * (server-core files.ts → platform.imageProcessor.process) refused EVERY
 * legal transcode-only image and the tab showed the 「无法显示」 face for
 * perfectly fine files.
 *
 * The fix routes PATH inputs whose regular decode came back empty through an
 * OS transcoder (default: macOS `sips`, a system binary that FAILS on a
 * corrupt file — keeping the coded refusal honest; the renderer maps it onto
 * the localized unsupported face). Two earlier candidates were measured and
 * rejected: Quick Look thumbnails (`nativeImage.createThumbnailFromPath`)
 * succeed on CORRUPT bytes too (they return a generic-icon bitmap), and
 * Chromium has no HEIC decoder at all. Buffer inputs never transcode, and a
 * JPEG-only gate keeps other consumers' behavior unchanged.
 *
 * Fixed-behavior tests over the injected `transcodeToJpeg` seam — no real
 * Electron, no spawned processes.
 */

import { describe, it, expect } from 'bun:test'
import { createElectronPlatform, type ElectronPlatformOptions } from '../platform'
import type { NativeImage } from 'electron'

interface FakeImage {
  empty: boolean
  width: number
  height: number
  jpegCalls: number
  pngCalls: number
  resizedTo: Array<{ width: number; height: number }>
}

function fakeImage(empty: boolean, width = 100, height = 80): NativeImage & { __fake: FakeImage } {
  const fake: FakeImage = { empty, width, height, jpegCalls: 0, pngCalls: 0, resizedTo: [] }
  return {
    __fake: fake,
    isEmpty: () => fake.empty,
    getSize: () => ({ width: fake.width, height: fake.height }),
    resize: (options: { width?: number; height?: number }) => {
      fake.resizedTo.push({ width: options.width ?? 0, height: options.height ?? 0 })
      return fakeImage(false, options.width ?? fake.width, options.height ?? fake.height) as unknown as NativeImage
    },
    toJPEG: () => { fake.jpegCalls += 1; return Buffer.from('jpeg-bytes') },
    toPNG: () => { fake.pngCalls += 1; return Buffer.from('png-bytes') },
  } as unknown as NativeImage & { __fake: FakeImage }
}

const APP_STUB = {
  isPackaged: false,
  getAppPath: () => '/app',
  getVersion: () => '0.0.0-test',
}

function buildPlatform(extra?: Partial<ElectronPlatformOptions>) {
  return createElectronPlatform({
    app: APP_STUB as unknown as Electron.App,
    nativeImage: {
      createFromPath: () => fakeImage(true),
      createFromBuffer: () => fakeImage(true),
    } as unknown as typeof import('electron').nativeImage,
    shell: {} as typeof import('electron').shell,
    nativeTheme: { shouldUseDarkColors: false } as typeof import('electron').nativeTheme,
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    isDebugMode: true,
    ...extra,
  })
}

const JPEG_PROCESS = {
  resize: { width: 4096, height: 4096 },
  fit: 'inside' as const,
  format: 'jpeg' as const,
  quality: 90,
}

describe('platform imageProcessor — transcode-only image fallback (POO-304 D9)', () => {
  it('routes an undecodable PATH input through the OS transcoder for JPEG requests', async () => {
    const calls: Array<{ path: string; maxPixels: number; quality: number }> = []
    const platform = buildPlatform({
      transcodeToJpeg: async (input, maxPixels, quality) => {
        calls.push({ path: input, maxPixels, quality })
        return Buffer.from('os-jpeg-bytes')
      },
    })

    const jpeg = await platform.imageProcessor.process('/photos/IMG_0001.heic', JPEG_PROCESS)
    expect(jpeg.toString()).toBe('os-jpeg-bytes')
    expect(calls).toEqual([{ path: '/photos/IMG_0001.heic', maxPixels: 4096, quality: 90 }])
  })

  it('refuses (never transcodes) for non-JPEG targets', async () => {
    let calls = 0
    const platform = buildPlatform({
      transcodeToJpeg: async () => { calls += 1; return Buffer.from('x') },
    })
    expect(platform.imageProcessor.process('/photos/IMG_0001.heic', { format: 'png' })).rejects.toThrow('Invalid image input')
    expect(calls).toBe(0)
  })

  it('never transcodes buffer inputs (OS tools take paths only)', async () => {
    let calls = 0
    const platform = buildPlatform({
      transcodeToJpeg: async () => { calls += 1; return Buffer.from('x') },
    })
    expect(platform.imageProcessor.process(Buffer.from('heic-bytes'), JPEG_PROCESS)).rejects.toThrow('Invalid image input')
    expect(calls).toBe(0)
  })

  it('falls through to the plain refusal when the OS transcode fails (corrupt file)', async () => {
    const platform = buildPlatform({
      transcodeToJpeg: async () => { throw new Error('sips exited non-zero') },
    })
    // server-core's file:readDataUrl maps THIS message onto the coded
    // image-format-unsupported refusal → the localized unsupported face.
    expect(platform.imageProcessor.process('/photos/损坏图片.heic', JPEG_PROCESS)).rejects.toThrow('Invalid image input')
  })

  it('keeps the regular decoder path untouched when it succeeds', async () => {
    const direct = fakeImage(false)
    const platform = createElectronPlatform({
      app: APP_STUB as unknown as Electron.App,
      nativeImage: {
        createFromPath: () => direct,
        createFromBuffer: () => fakeImage(true),
      } as unknown as typeof import('electron').nativeImage,
      shell: {} as typeof import('electron').shell,
      nativeTheme: { shouldUseDarkColors: false } as typeof import('electron').nativeTheme,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      isDebugMode: true,
      transcodeToJpeg: async () => { throw new Error('must not be called') },
    })
    const png = await platform.imageProcessor.process('/photos/shot.png', { format: 'png' })
    expect(png.toString()).toBe('png-bytes')
    expect(direct.__fake.pngCalls).toBe(1)
  })

  it('applies the requested resize to the regularly decoded image (unchanged contract)', async () => {
    const direct = fakeImage(false, 4032, 3024)
    const platform = createElectronPlatform({
      app: APP_STUB as unknown as Electron.App,
      nativeImage: {
        createFromPath: () => direct,
        createFromBuffer: () => fakeImage(true),
      } as unknown as typeof import('electron').nativeImage,
      shell: {} as typeof import('electron').shell,
      nativeTheme: { shouldUseDarkColors: false } as typeof import('electron').nativeTheme,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      isDebugMode: true,
      transcodeToJpeg: async () => { throw new Error('must not be called') },
    })
    await platform.imageProcessor.process('/photos/big.jpg', {
      resize: { width: 2048, height: 2048 },
      fit: 'inside',
      format: 'jpeg',
    })
    const scale = Math.min(2048 / 4032, 2048 / 3024, 1)
    const last = direct.__fake.resizedTo.at(-1)!
    expect(last.width).toBe(Math.round(4032 * scale))
    expect(last.height).toBe(Math.round(3024 * scale))
  })
})

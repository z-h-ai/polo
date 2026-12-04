import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AppSdkImageError, AppSdkImageService, type ImageGenerateDispatcher } from '../app-sdk-image'
import { AppSdkStorage } from '../app-sdk-storage'
import type { AppSdkPublishPort } from '../app-sdk-bridge'
import {
  capturePreviewWithElectron,
  cropPngPureNode,
  decodeRgbaPng,
  encodeRgbaPng,
  executeHostProxyTool,
  selectHostProxyToolDefs,
  startSandboxStaticServer,
  type HostSessionToolsContext,
} from '../app-sdk-session-tools'

const ONE_PIXEL_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeFixture(projectDir = 'projects/demo') {
  const outer = mkdtempSync(join(tmpdir(), 'polo-session-tools-'))
  dirs.push(outer)
  const realOuter = realpathSync(outer)
  const storageRoot = join(realOuter, 'sdk-storage')
  const storage = new AppSdkStorage({ root: storageRoot })
  const projectRootDir = projectDir ? join(storageRoot, projectDir) : storageRoot
  mkdirSync(projectRootDir, { recursive: true })
  return { outer: realOuter, storageRoot, projectRootDir, projectDir, storage }
}

describe('POO-242: app-sdk-session-tools (5 host proxy tools)', () => {
  test('selectHostProxyToolDefs maps AppSandboxHostToolName to exact polo_* tool names', () => {
    expect(selectHostProxyToolDefs().map(t => t.name)).toEqual([
      'polo_image_generate',
      'polo_image_batch',
      'polo_image_crop',
      'polo_preview_screenshot',
      'polo_publish_airdrop',
    ])
    expect(selectHostProxyToolDefs(['file_sandbox', 'image_batch', 'publish_airdrop']).map(t => t.name)).toEqual([
      'polo_image_batch',
      'polo_publish_airdrop',
    ])
  })

  test('polo_image_generate and polo_image_batch scope paths inside projectDir, enforce sandbox bounds, and never retry', async () => {
    const { projectRootDir, projectDir, storage } = makeFixture('projects/landing')
    await storage.writeBytes('projects/landing/refs/style.png', Buffer.from(ONE_PIXEL_PNG_B64, 'base64'))

    const attempts = new Map<string, number>()
    const dispatchImage: ImageGenerateDispatcher = async input => {
      attempts.set(input.prompt, (attempts.get(input.prompt) ?? 0) + 1)
      if (input.prompt === 'bad-one') throw new AppSdkImageError('image_failed', 'upstream fail')
      return {
        requestId: crypto.randomUUID(),
        images: [{ b64Json: ONE_PIXEL_PNG_B64, mimeType: 'image/png' }],
        settlement: 'confirmed',
      }
    }

    const ctx: HostSessionToolsContext = {
      accountId: 'acc-1',
      projectDir,
      projectRootDir,
      storage,
      imageService: new AppSdkImageService(),
      dispatchImage,
    }
    const signal = new AbortController().signal

    // 1. Single generate with referenceImagePaths + custom outputDir
    const genRes = await executeHostProxyTool(
      'polo_image_generate',
      { prompt: 'Hero banner', referenceImagePaths: ['refs/style.png'], outputDir: 'design' },
      ctx,
      signal,
    )
    expect(genRes.ok).toBe(true)
    const genJson = JSON.parse(genRes.content)
    expect(genJson.path.startsWith('design/img-')).toBe(true)
    expect(genJson.settlement).toBe('confirmed')
    expect(existsSync(join(projectRootDir, genJson.path))).toBe(true)

    // 2. Path escape rejected
    const escaped = await executeHostProxyTool(
      'polo_image_generate',
      { prompt: 'Escape', referenceImagePaths: ['../../secret.png'] },
      ctx,
      signal,
    )
    expect(escaped.ok).toBe(false)
    expect(JSON.parse(escaped.content).error).toBe('storage_path_invalid')

    // 3. Batch isolates partial failure without retrying
    const batchRes = await executeHostProxyTool(
      'polo_image_batch',
      {
        model: 'doubao-seedream-5-0-flash-260915',
        items: [
          { prompt: 'ok-1', outputDir: 'assets' },
          { prompt: 'bad-one', outputDir: 'assets' },
          { prompt: 'ok-2', outputDir: 'assets' },
        ],
      },
      ctx,
      signal,
    )
    expect(batchRes.ok).toBe(true)
    const batchJson = JSON.parse(batchRes.content)
    expect(batchJson.results).toHaveLength(3)
    expect(batchJson.results[0]).toMatchObject({ index: 0, ok: true })
    expect(batchJson.results[0].path.startsWith('assets/img-')).toBe(true)
    expect(batchJson.results[1]).toEqual({ index: 1, ok: false, code: 'image_failed' })
    expect(batchJson.results[2]).toMatchObject({ index: 2, ok: true })
    expect(attempts.get('bad-one')).toBe(1)
  })

  test('polo_image_crop performs real pixel-exact PNG cropping & scaling inside sandbox and blocks path escape', async () => {
    const { projectRootDir, projectDir, storage } = makeFixture('projects/crop-test')
    // Build a 4x4 RGBA PNG where top-left 2x2 is red (255,0,0,255) and bottom-right 2x2 is blue (0,0,255,255).
    const rgba = new Uint8Array(4 * 4 * 4)
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < 4; x++) {
        const idx = (y * 4 + x) * 4
        if (x >= 2 && y >= 2) {
          rgba[idx] = 0; rgba[idx + 1] = 0; rgba[idx + 2] = 255; rgba[idx + 3] = 255
        } else {
          rgba[idx] = 255; rgba[idx + 1] = 0; rgba[idx + 2] = 0; rgba[idx + 3] = 255
        }
      }
    }
    const sourcePng = encodeRgbaPng(4, 4, rgba)
    await storage.writeBytes('projects/crop-test/design/full.png', sourcePng)

    const ctx: HostSessionToolsContext = {
      accountId: 'acc-1',
      projectDir,
      projectRootDir,
      storage,
      imageService: new AppSdkImageService(),
      cropImage: cropPngPureNode,
    }
    const signal = new AbortController().signal

    // Crop bottom-right 2x2 blue quadrant and scale 2x -> 4x4 pure blue PNG.
    const res = await executeHostProxyTool(
      'polo_image_crop',
      { srcPath: 'design/full.png', box: { x: 2, y: 2, width: 2, height: 2 }, outPath: 'assets/blue-crop.png', scale: 2 },
      ctx,
      signal,
    )
    expect(res.ok).toBe(true)
    const parsed = JSON.parse(res.content)
    expect(parsed).toMatchObject({ path: 'assets/blue-crop.png', mimeType: 'image/png', width: 4, height: 4 })

    const diskBytes = readFileSync(join(projectRootDir, 'assets/blue-crop.png'))
    const decoded = decodeRgbaPng(diskBytes)
    expect(decoded.width).toBe(4)
    expect(decoded.height).toBe(4)
    // Every pixel in cropped region must be blue (0,0,255,255).
    expect([decoded.rgba[0], decoded.rgba[1], decoded.rgba[2], decoded.rgba[3]]).toEqual([0, 0, 255, 255])
    expect([decoded.rgba[60], decoded.rgba[61], decoded.rgba[62], decoded.rgba[63]]).toEqual([0, 0, 255, 255])

    // Path escape rejected.
    const bad = await executeHostProxyTool(
      'polo_image_crop',
      { srcPath: '../escape.png', box: { x: 0, y: 0, width: 1, height: 1 }, outPath: 'assets/out.png' },
      ctx,
      signal,
    )
    expect(bad.ok).toBe(false)
    expect(JSON.parse(bad.content).error).toBe('storage_path_invalid')
  })

  test('polo_preview_screenshot writes PNG, enforces viewport sizes, reports errors, and static server blocks symlinks/escapes', async () => {
    const { outer, projectRootDir, projectDir, storage } = makeFixture('projects/site')
    await storage.write('projects/site/index.html', '<!doctype html><html><body>Hello</body></html>')
    const secretFile = join(outer, 'secret.txt')
    writeFileSync(secretFile, 'DO_NOT_SERVE')
    symlinkSync(secretFile, join(projectRootDir, 'leak.txt'))

    // Verify loopback static server directly.
    const srv = await startSandboxStaticServer(projectRootDir)
    try {
      const okRes = await fetch(`${srv.origin}/index.html`)
      expect(okRes.status).toBe(200)
      expect(await okRes.text()).toContain('Hello')
      const symlinkRes = await fetch(`${srv.origin}/leak.txt`)
      expect(symlinkRes.status).toBe(403)
      const hiddenRes = await fetch(`${srv.origin}/.env`)
      expect(hiddenRes.status).toBe(403)
    } finally {
      await srv.close()
    }

    const seenRequests: any[] = []
    const dummyPng = encodeRgbaPng(2, 2, new Uint8Array(16).fill(128))
    const ctx: HostSessionToolsContext = {
      accountId: 'acc-1',
      projectDir,
      projectRootDir,
      storage,
      imageService: new AppSdkImageService(),
      capturePreview: async req => {
        seenRequests.push(req)
        return {
          pngBytes: dummyPng,
          consoleErrors: ['TypeError: sample'],
          pageErrors: [],
          failedRequests: ['blocked external request: https://evil.example/tracker.js'],
          horizontalOverflow: req.viewport === 'mobile',
        }
      },
    }
    const signal = new AbortController().signal

    const desktop = await executeHostProxyTool('polo_preview_screenshot', { viewport: 'desktop' }, ctx, signal)
    expect(desktop.ok).toBe(true)
    const dJson = JSON.parse(desktop.content)
    expect(dJson).toMatchObject({
      path: 'verify/preview-desktop.png',
      viewport: 'desktop',
      width: 1440,
      height: 900,
      consoleErrors: ['TypeError: sample'],
      failedRequests: ['blocked external request: https://evil.example/tracker.js'],
      horizontalOverflow: false,
    })
    expect(existsSync(join(projectRootDir, 'verify/preview-desktop.png'))).toBe(true)

    const mobile = await executeHostProxyTool('polo_preview_screenshot', { viewport: 'mobile' }, ctx, signal)
    expect(mobile.ok).toBe(true)
    expect(JSON.parse(mobile.content)).toMatchObject({
      path: 'verify/preview-mobile.png',
      viewport: 'mobile',
      width: 390,
      height: 844,
      horizontalOverflow: true,
    })
    expect(seenRequests.map(r => [r.width, r.height])).toEqual([[1440, 900], [390, 844]])
  })

  test('polo_publish_airdrop skips design/ and verify/ by default, bundles binary images via storagePath, and passes verifyUrl', async () => {
    const { projectRootDir, projectDir, storage } = makeFixture('projects/webapp')
    await storage.write('projects/webapp/index.html', '<h1>Ship</h1><img src="./assets/hero.png">')
    await storage.write('projects/webapp/app.js', 'console.log(1)')
    await storage.writeBytes('projects/webapp/assets/hero.png', Buffer.from(ONE_PIXEL_PNG_B64, 'base64'))
    await storage.writeBytes('projects/webapp/design/01-hero.png', Buffer.from(ONE_PIXEL_PNG_B64, 'base64'))
    await storage.writeBytes('projects/webapp/verify/preview-desktop.png', Buffer.from(ONE_PIXEL_PNG_B64, 'base64'))

    const deployedPayloads: Array<{ accountId: string; input: any; readPaths: string[] }> = []
    const publish: AppSdkPublishPort = {
      status: async () => ({ bound: true, provider: 'airdrop', account: { id: 'u1', name: 'Maker' } }),
      bind: async () => ({ bound: true, provider: 'airdrop', account: { id: 'u1', name: 'Maker' } }),
      bindWithToken: async () => ({ bound: true, provider: 'airdrop', account: { id: 'u1', name: 'Maker' } }),
      deploy: async (accountId, input, options) => {
        const readPaths: string[] = []
        for (const f of input.files) {
          if ('storagePath' in f && options?.readStorageFile) {
            const bytes = await options.readStorageFile(f.storagePath)
            expect(bytes.byteLength).toBeGreaterThan(0)
            readPaths.push(f.storagePath)
          }
        }
        deployedPayloads.push({ accountId, input, readPaths })
        return {
          provider: 'airdrop',
          projectId: input.projectId ?? 'proj-new-1',
          slug: 'webapp-demo',
          url: 'https://airdrop.z-h-ai.com/p/webapp-demo',
          version: 2,
          isPublic: true,
          verified: true,
          verifyStatus: 200,
        }
      },
      setVisibility: async () => ({ provider: 'airdrop', projectId: 'p1', isPublic: true }),
      forget: async () => ({ bound: false }),
    }

    const ctx: HostSessionToolsContext = {
      accountId: 'acc-99',
      projectDir,
      projectRootDir,
      storage,
      imageService: new AppSdkImageService(),
      publish,
    }
    const res = await executeHostProxyTool(
      'polo_publish_airdrop',
      { name: 'webapp-demo', projectId: 'proj-existing', verifyUrl: true },
      ctx,
      new AbortController().signal,
    )
    expect(res.ok).toBe(true)
    const parsed = JSON.parse(res.content)
    expect(parsed).toEqual({
      provider: 'airdrop',
      projectId: 'proj-existing',
      slug: 'webapp-demo',
      url: 'https://airdrop.z-h-ai.com/p/webapp-demo',
      version: 2,
      isPublic: true,
      verified: true,
      verifyStatus: 200,
    })

    expect(deployedPayloads).toHaveLength(1)
    const sentFiles = deployedPayloads[0]!.input.files.map((f: any) => f.path).sort()
    expect(sentFiles).toEqual(['app.js', 'assets/hero.png', 'index.html'])
    expect(deployedPayloads[0]!.input.verifyUrl).toBe(true)
    expect(deployedPayloads[0]!.readPaths).toContain('projects/webapp/assets/hero.png')
  })

  test('capturePreviewWithElectron denies window.open, blocks cross-origin navigation, and aborts immediately on signal', async () => {
    const { projectRootDir, storage } = makeFixture('projects/preview-abort')
    await storage.write('projects/preview-abort/index.html', '<!doctype html><html><body>Hi</body></html>')

    let windowOpenHandler: (() => { action: string }) | undefined
    const listeners = new Map<string, Array<(...args: any[]) => void>>()
    let destroyed = false
    let loadStarted!: () => void
    const loadStartedPromise = new Promise<void>(r => { loadStarted = r })

    class FakeBrowserWindow {
      webContents = {
        session: {
          webRequest: {
            onBeforeRequest: () => {},
            onCompleted: () => {},
            onErrorOccurred: () => {},
          },
        },
        setWindowOpenHandler: (handler: () => { action: string }) => { windowOpenHandler = handler },
        on: (event: string, fn: (...args: any[]) => void) => {
          const list = listeners.get(event) ?? []
          list.push(fn)
          listeners.set(event, list)
        },
        executeJavaScript: () => new Promise(() => {}),
        capturePage: () => new Promise(() => {}),
      }
      isDestroyed() { return destroyed }
      destroy() { destroyed = true }
      loadURL() {
        loadStarted()
        // Intentionally hang forever until signal aborts.
        return new Promise<void>(() => {})
      }
    }

    const controller = new AbortController()
    const capturePromise = capturePreviewWithElectron(
      {
        projectRootDir,
        entryPath: 'index.html',
        viewport: 'desktop',
        width: 1440,
        height: 900,
        signal: controller.signal,
      },
      { BrowserWindow: FakeBrowserWindow as any },
    )

    await loadStartedPromise
    // Verify window.open handler denies popups.
    expect(windowOpenHandler?.()).toEqual({ action: 'deny' })

    // Verify will-navigate prevents cross-origin navigation.
    const willNavigateHandlers = listeners.get('will-navigate') ?? []
    expect(willNavigateHandlers.length).toBeGreaterThanOrEqual(1)
    let prevented = false
    willNavigateHandlers[0]!({ preventDefault: () => { prevented = true } }, 'https://evil.example/phish')
    expect(prevented).toBe(true)

    // Abort signal must destroy window and reject immediately without waiting for hung loadURL.
    const t0 = Date.now()
    controller.abort()
    await expect(capturePromise).rejects.toThrow('request_cancelled')
    expect(Date.now() - t0).toBeLessThan(500)
    expect(destroyed).toBe(true)

    // Already-aborted signal rejects immediately before creating a window.
    const preAborted = new AbortController()
    preAborted.abort()
    let constructed = false
    class ShouldNotConstruct {
      constructor() { constructed = true }
    }
    await expect(
      capturePreviewWithElectron(
        {
          projectRootDir,
          entryPath: 'index.html',
          viewport: 'desktop',
          width: 1440,
          height: 900,
          signal: preAborted.signal,
        },
        { BrowserWindow: ShouldNotConstruct as any },
      ),
    ).rejects.toThrow('request_cancelled')
    expect(constructed).toBe(false)
  })
})

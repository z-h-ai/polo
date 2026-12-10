/**
 * IMG-01 — 转码型图片（HEIC/TIFF，无 Chromium 解码器）：
 * - 合法 heic / tiff（macOS sips 从 png 转换；失败降级到系统壁纸 heic，
 *   方法记入 fixtureNotes.transcodeMethod）→ readFileDataUrl 返回
 *   data:image/jpeg（真实设备转码）；
 * - 损坏 heic（随机字节）→ 转码拒绝抛 coded image-format-unsupported →
 *   页签显示 browser-area-file-image-unsupported 本地面。
 *
 * 实现单元：U4/D9（IMG-01，Plan Proof 表）。
 */
import type { Scenario } from './types'
import { harness, until, closeAllTabs } from './helpers'

export const img01: Scenario = {
  id: 'IMG-01',
  title: 'HEIC/TIFF 真实转码（data:image/jpeg）+ 损坏文件 → image-unsupported 面',
  unit: 'U4',
  status: 'implemented',
  async run(ctx) {
    const { host } = ctx
    const { hostJs } = harness(host)
    const heicPath = `${ctx.workspace}/fixtures/照片.heic`
    const tiffPath = `${ctx.workspace}/fixtures/照片.tiff`

    const heicUrl = await hostJs<string>(`window.electronAPI.readFileDataUrl(${JSON.stringify(heicPath)})`)
    ctx.check('合法 heic → readFileDataUrl 返回 data:image/jpeg', typeof heicUrl === 'string' && heicUrl.startsWith('data:image/jpeg;base64,'), { prefix: String(heicUrl).slice(0, 40) })
    const tiffUrl = await hostJs<string>(`window.electronAPI.readFileDataUrl(${JSON.stringify(tiffPath)})`)
    ctx.check('合法 tiff → readFileDataUrl 返回 data:image/jpeg', typeof tiffUrl === 'string' && tiffUrl.startsWith('data:image/jpeg;base64,'), { prefix: String(tiffUrl).slice(0, 40) })

    const corruptPath = `${ctx.workspace}/fixtures/损坏图片.heic`
    const rejected = await hostJs<{ ok: boolean; message: string }>(`window.electronAPI.readFileDataUrl(${JSON.stringify(corruptPath)}).then(() => ({ ok: true, message: '' })).catch((error) => ({ ok: false, message: String(error && error.message || error) }))`)
    ctx.check('损坏 heic → readFileDataUrl 抛 coded image-format-unsupported', !rejected.ok && rejected.message.includes('image-format-unsupported'), rejected)

    // The tab-level face: opening the corrupt image must flip the shared
    // transcode guard and render the localized unsupported face.
    const opened = await hostJs<{ status?: string; tabId?: string }>(`window.__harness.openFile({ path: ${JSON.stringify(corruptPath)} })`)
    ctx.check('损坏 heic → 打开页签（image 分类）', opened?.status === 'opened', opened)
    await until(async () => (await hostJs<boolean>('window.__harness.fileDom().imageUnsupported')), 20000)
    const dom = await hostJs<{ imageUnsupported: boolean; testids: string[] }>('window.__harness.fileDom()')
    ctx.check('页签渲染 browser-area-file-image-unsupported 面', dom.imageUnsupported && dom.testids.includes('browser-area-file-image-unsupported'), dom)

    await ctx.capture('IMG-01-corrupt-heic-face', 'host')
    await ctx.evidence('IMG-01', { heicPrefix: String(heicUrl).slice(0, 40), tiffPrefix: String(tiffUrl).slice(0, 40), rejected, dom })
    await closeAllTabs(ctx)
  },
}

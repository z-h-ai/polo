/**
 * LINK-01..03 — 会话文件链接的生产分流（createChatFileLinkOpener →
 * browserArea.openFile）：
 * - LINK-01：中文 + 空格路径的 docx 正常开页签并渲染 office-preview；
 * - LINK-02：.cmd 脚本 → browser-area-file-no-preview 面（本地化文案，
 *   面内无英文文案）；
 * - LINK-03：Windows 风格盘符路径（`C:\…`）→ Main 判 invalid-path →
 *   FILE_FALLBACK 广播 → 生产消费方只弹本地化 toast；不打开任何系统入口
 *   （openUrl/openFile/showInFolder 记录为 0），也不开页签。
 *
 * 实现单元：U4/D2/D9（LINK-01..03，Plan Proof 表）。
 */
import type { Scenario } from './types'
import { awaitOfficeReady, harness, until, closeAllTabs } from './helpers'

export const link01: Scenario = {
  id: 'LINK-01',
  title: '中文+空格路径 docx：文件链接 → 页签 + office-preview 渲染',
  unit: 'U4',
  status: 'implemented',
  async run(ctx) {
    const { host } = ctx
    const { hostJs, state } = harness(host)
    const fileName = 'POO304 中文 空格 测试文档.docx'
    const path = `${ctx.workspace}/fixtures/${fileName}`
    const outcome = await hostJs<'opened' | 'preview'>(`window.__harness.openFileLink(${JSON.stringify(path)})`)
    ctx.check('openFileLink 结果 opened（走 area 页签）', outcome === 'opened', { outcome })

    const dom = await awaitOfficeReady(host)
    ctx.check('office-docx-content 渲染', dom.content.docx === 1, dom)
    await until(async () => {
      const current = await state()
      return current.tabs.length === 1 && current.tabs[0]!.title === fileName
    }, 15000)
    const tabs = (await state()).tabs
    ctx.check('页签标题正确携带中文名', tabs[0]!.title === fileName, tabs)

    await ctx.capture('LINK-01-chinese-space-docx', 'host')
    await ctx.evidence('LINK-01', { outcome, dom, tabs })
    await closeAllTabs(ctx)
  },
}

export const link02: Scenario = {
  id: 'LINK-02',
  title: '.cmd 脚本：browser-area-file-no-preview 面，面内文案无英文',
  unit: 'U4',
  status: 'implemented',
  async run(ctx) {
    const { host } = ctx
    const { hostJs } = harness(host)
    const path = `${ctx.workspace}/fixtures/安装脚本.cmd`
    const outcome = await hostJs<'opened' | 'preview'>(`window.__harness.openFileLink(${JSON.stringify(path)})`)
    ctx.check('openFileLink 结果 opened（Main 开页签）', outcome === 'opened', { outcome })

    await until(async () => (await hostJs<string | null>('window.__harness.fileDom().noPreviewText')) !== null, 20000)
    const dom = await hostJs<{ noPreviewText: string | null; testids: string[] }>('window.__harness.fileDom()')
    ctx.check('browser-area-file-no-preview 面渲染', dom.testids.includes('browser-area-file-no-preview'), dom)
    // 「Finder」 is the CORRECT darwin platform word (getFileManagerName()) —
    // the no-English rule targets UI copy, not platform nouns.
    const englishWords = (dom.noPreviewText ?? '').match(/[A-Za-z]{2,}/g) ?? []
    const unexpectedEnglish = englishWords.filter(word => word !== 'Finder')
    ctx.check('面内文案无英文（本地化完整；Finder 为 darwin 平台词）', unexpectedEnglish.length === 0, { noPreviewText: dom.noPreviewText, unexpectedEnglish })

    await ctx.capture('LINK-02-cmd-no-preview', 'host')
    await ctx.evidence('LINK-02', { outcome, dom })
    await closeAllTabs(ctx)
  },
}

export const link03: Scenario = {
  id: 'LINK-03',
  title: 'Windows 盘符路径：invalid-path fallback toast；零系统调用、零页签',
  unit: 'U4',
  status: 'implemented',
  async run(ctx) {
    const { host } = ctx
    const { hostJs, state } = harness(host)
    const winPath = 'C:\\Users\\alice\\报表.docx'
    const outcome = await hostJs<'opened' | 'preview'>(`window.__harness.openFileLink(${JSON.stringify(winPath)})`)
    ctx.check('openFileLink 结果 preview（Main fallback）', outcome === 'preview', { outcome })

    await until(async () => ctx.guestConsoleErrors().length >= 0 && (await hostJs<unknown[]>('window.__harness.fileFallbacks()')).length > 0, 15000)
    const fallbacks = await hostJs<Array<Record<string, unknown>>>('window.__harness.fileFallbacks()')
    ctx.check('FILE_FALLBACK 广播 reason=invalid-path', fallbacks.some(f => f.reason === 'invalid-path' && f.path === winPath), fallbacks)

    // The invalid-path toast is the localized consumer line — assert it.
    const toastText = await hostJs<string>('(() => { const t = document.querySelector("[data-sonner-toast]"); return t ? t.textContent : "" })()')
    ctx.check('本地化 invalid-path toast 出现（无英文、无原始路径）', toastText.length > 0 && !/[A-Za-z]{2,}/.test(toastText) && !toastText.includes('C:'), { toastText })

    ctx.check('零 OS 系统调用（openUrl/openFile/showInFolder/openExternal）', ctx.osOpens().length === 0, { osOpens: ctx.osOpens() })
    ctx.check('渲染侧平台动作 0 次（onOpenFileExternal/onRevealInFinder）', (await hostJs<number>('window.__harness.osActionCount()')) === 0)
    ctx.check('不开页签（area 保持为空）', (await state()).tabs.length === 0, await state())

    await ctx.capture('LINK-03-windows-path-invalid', 'host')
    await ctx.evidence('LINK-03', { outcome, fallbacks, toastText, osOpens: ctx.osOpens() })
    await closeAllTabs(ctx)
  },
}

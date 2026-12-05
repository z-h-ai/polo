/**
 * BROWSER-13 — 界面与 toast 中不再出现「对象已保留」「结束浏览器」「工作空间浏览器」「加入：」。
 *
 * Copy-scan scope (Spec D4 / Plan decision K / U9): the right pane (tab strip
 * + nav row chrome), the standalone window (the U6 carrier), the conversation
 * header entry, the input toolbar (ToolbarStatusSlot — untouched, but IN
 * scope), toasts, and the native confirm dialog. Both en AND zh-Hans are
 * scanned (dispatch) — the host boots zh-Hans, the en pass flips the renderer
 * i18n AND the Main-side i18n via electronAPI.changeLanguage.
 *
 * The four phrases lived in the keys U9 deleted (browserPane.sidebar.* 13 +
 * ended / reopen / toast.failedToTerminateBrowser); the scan asserts the real
 * surfaces never render their copy in either language.
 * 实现单元：U9。
 */
import type { Scenario } from './types'
import { hostStateReader, until, delay, waitLoaded, closeAllTabs, lastInstanceId } from './helpers'

/** zh-Hans forbidden copy (Spec BROWSER-13 verbatim) plus the en originals of the same deleted strings. */
const FORBIDDEN: Record<string, string[]> = {
  'zh-Hans': ['对象已保留', '结束浏览器', '工作空间浏览器', '加入：'],
  en: ['object is preserved', 'End browser', 'Workspace browser', 'Joining:'],
}

export const browser13: Scenario = {
  id: 'BROWSER-13',
  title: "界面与 toast 中不再出现「对象已保留」「结束浏览器」「工作空间浏览器」「加入：」（en + zh-Hans 扫描）",
  unit: 'U9',
  status: 'implemented',
  async run(ctx) {
    const { host, manager, fixtureServer } = ctx
    const { hostJs } = hostStateReader(host)

    const bodyText = () => hostJs<string>(`document.body.innerText`)
    const toastText = () => hostJs<string | null>(`document.querySelector('[data-sonner-toast]')?.textContent ?? null`)
    // Language passes use the hot `changeLanguage` (renderer via __harness +
    // Main via the fixture stub). NOTE (U9 report): on a LONG-LIVED host tree
    // that has already run other scenarios, the production build can hit a
    // React #185 update loop during the switch (solo runs and dev builds
    // never reproduce it) — a pre-existing race the scan refuses to paper
    // over; the flake analysis lives in the U9 report.

    const scanText = (where: string, text: string | null | undefined, lang: string) => {
      const found = FORBIDDEN[lang].filter(phrase => (text ?? '').includes(phrase))
      ctx.check(`${where} [${lang}]: no retired copy`, found.length === 0, { found, scanned: (text ?? '').slice(0, 400) })
    }

    /** Open a tab, scan the whole host surface (right pane chrome + header entry + input toolbar), toast included. */
    const scanHostWithArea = async (lang: string) => {
      const linksUrl = fixtureServer.url('/links.html')
      await hostJs(`window.__harness.openLink(${JSON.stringify(linksUrl)})`)
      await until(() => manager.listInstances().length > 0)
      const tabId = lastInstanceId(manager)
      await waitLoaded(manager.getInstance(tabId)!.pageView.webContents, linksUrl)
      await until(async () => ((await bodyText()).length ?? 0) > 0)
      scanText('host surface with an open area (right pane + header entry + input toolbar)', await bodyText(), lang)

      // A toast: arm the element picker on the tab, then navigate the SAME
      // tab — the production cancellation toast
      // (browserPane.elementPicker.cancelledNavigation) fires via the
      // ELEMENT_PICKER_EVENT → useBrowserPaneEvents path.
      await hostJs(`window.electronAPI.browserPane.setElementPicking(${JSON.stringify(tabId)}, true)`).catch(() => {})
      await hostJs(`window.electronAPI.browserPane.navigate(${JSON.stringify(tabId)}, ${JSON.stringify(fixtureServer.url('/form.html'))})`).catch(() => {})
      await until(async () => (await toastText()) !== null, 15000)
      scanText('toast (element-picker cancelled-navigation path)', await toastText(), lang)
      await ctx.capture(`browser-13-${lang}-host`, 'host')
      // Disarm the picker so it never leaks into later steps.
      await hostJs(`window.electronAPI.browserPane.setElementPicking(${JSON.stringify(tabId)}, false)`).catch(() => {})
    }

    /** Scan the U6 standalone-window carrier's document. */
    const scanCarrier = async (lang: string) => {
      await hostJs(`window.electronAPI.browserArea.popOut({ sessionId: ${JSON.stringify(ctx.session)}, manual: true })`)
      await until(() => ctx.browserArea.getPopoutWindows().length > 0)
      const carrier = ctx.browserArea.getPopoutWindows()[0]!
      await until(async () => {
        try { return !(carrier.webContents.isDestroyed()) && !(carrier.webContents.isLoading()) } catch { return false }
      })
      const text = (await carrier.webContents.executeJavaScript('document.body.innerText')) as string
      scanText('standalone-window carrier document', text, lang)
      await ctx.capture(`browser-13-${lang}-carrier`, carrier.webContents)
      await hostJs(`window.electronAPI.browserArea.returnToSidebar({ sessionId: ${JSON.stringify(ctx.session)} })`)
      await until(() => ctx.browserArea.getPopoutWindows().length === 0)
    }

    /** Pop the native close-confirm (assistant holds the tab) and scan its recorded copy. */
    const scanNativeDialog = async (lang: string) => {
      ctx.setDialogResponse(0) // production cancelId — the dialog must NEVER close destructively in automation
      const agentId = manager.getOrCreateForSession(ctx.session, { workspaceId: ctx.workspaceId })
      manager.setAgentControl(ctx.session, { displayName: 'Browser', intent: 'copy-scan' }, { workspaceId: ctx.workspaceId })
      await until(() => manager.getInstance(agentId)?.agentControl?.active === true)
      await hostJs(`window.electronAPI.browserArea.closeTab({ sessionId: ${JSON.stringify(ctx.session)}, tabId: ${JSON.stringify(agentId)} })`).catch(() => {})
      await until(() => ctx.dialogs().length > 0)
      const dialog = ctx.dialogs()[ctx.dialogs().length - 1]!
      const copy = [dialog.title, dialog.message, dialog.detail, ...(Array.isArray(dialog.buttons) ? dialog.buttons as string[] : [])].join('\n')
      scanText('native confirm dialog (assistant-held tab close)', copy, lang)
      ctx.check(`native confirm dialog title is common.close [${lang}]`, dialog.title === (lang === 'zh-Hans' ? '关闭' : 'Close'), { title: dialog.title })
      // The cancelled close kept the tab; disarm and close it so the next
      // pass starts from a clean strip. U2's area-path confirm pops for ANY
      // agent tab (the stopped exemption lives in BPM.requestDestroy only) —
      // answer CLOSE for this fixture close, then restore the safe default.
      manager.setAgentControlState(ctx.session, 'stopped')
      await until(() => manager.getInstance(agentId)?.agentControl?.mode === 'stopped')
      ctx.setDialogResponse(1)
      await hostJs(`window.electronAPI.browserArea.closeTab({ sessionId: ${JSON.stringify(ctx.session)}, tabId: ${JSON.stringify(agentId)} })`).catch(() => {})
      await until(() => manager.getInstance(agentId) === undefined, 10000)
      ctx.setDialogResponse(0)
    }

    try {
      // ── zh-Hans pass (the host boots zh-Hans; Main synced into zh) ──
      await hostJs(`window.electronAPI.changeLanguage('zh-Hans')`).catch(() => {})
      scanText('host surface, empty pane', await bodyText(), 'zh-Hans')
      await scanHostWithArea('zh-Hans')
      await scanCarrier('zh-Hans')
      await scanNativeDialog('zh-Hans')

      // ── en pass (renderer i18n + Main i18n via changeLanguage) ──────────
      await closeAllTabs(host, ctx.session, manager)
      await until(() => manager.listInstances().length === 0, 10000)
      await hostJs(`window.__harness.setLanguage('en')`)
      await hostJs(`window.electronAPI.changeLanguage('en')`).catch(() => {})
      await delay(400) // let the renderer re-render in en
      scanText('host surface, empty pane', await bodyText(), 'en')
      await scanHostWithArea('en')
      await scanCarrier('en')
      await scanNativeDialog('en')
    } finally {
      manager.setAgentControlState(ctx.session, 'stopped')
      // The dialog step leaves an AGENT tab (closeAllTabs deliberately skips
      // agent tabs); with the control stopped it closes without a prompt.
      const agentTabs = manager.listInstances().filter(i => (i as unknown as { role?: string }).role === 'agent')
      for (const tab of agentTabs) {
        await hostJs(`window.electronAPI.browserArea.closeTab({ sessionId: ${JSON.stringify(ctx.session)}, tabId: ${JSON.stringify(tab.id)} })`).catch(() => {})
      }
      await closeAllTabs(host, ctx.session, manager)
      await until(() => manager.listInstances().length === 0, 10000)
      // The area may already be gone (last tab closed) — requireArea throws
      // SYNCHRONOUSLY on the manager call, so .catch on the result is not enough.
      try { ctx.browserArea.returnToSidebar({ sessionId: ctx.session, workspaceId: ctx.workspaceId }) } catch { /* area already deleted */ }
      // Restore the boot language so later scenarios (and the evidence
      // screenshots) stay zh-Hans.
      await hostJs(`window.__harness.setLanguage('zh-Hans')`)
      await hostJs(`window.electronAPI.changeLanguage('zh-Hans')`).catch(() => {})
      ctx.setDialogResponse(0)
    }
  },
}

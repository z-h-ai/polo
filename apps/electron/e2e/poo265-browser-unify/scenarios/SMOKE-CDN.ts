/**
 * SMOKE-CDN — 联网冒烟（U8b）：文件标签页在真实 CDN 白名单主机上加载
 * script / style / esm 模块嵌套依赖（Plan 决策 F「白名单内 script/style/
 * img/font 与 CDN 模块嵌套依赖图能加载」的真实网络一半；假域名替身在
 * browser-file-protocol.test.ts）。
 *
 * 状态 'smoke'：不进默认运行集（默认只跑 'implemented'），显式
 * POO265_SCENARIOS=SMOKE-CDN 时运行；失败记录进 runtime.json 但不计入
 * 退出码（U8 派工单：「真实 CDN 的联网冒烟写成单独场景，失败不阻塞验收」
 * ——CDN 抖动不应让一轮离线回归变红）。
 *
 * U8 r2（B-m4）：断网与产品回归必须区分——先经 Chromium 网络栈
 * （electron net.fetch，跟随系统代理）探一个白名单主机，不通则整场景记
 * skipped（evidence `skipped:true` + 一条通过的 skip check），不算失败；
 * 网络可达但某个资源没到才如实记红。白名单外泄漏探针是真实的：外泄
 * img 必须客户端被拦（naturalWidth 0 + guest console ERR_BLOCKED/CSP
 * 证据），不依赖网络是否可达。
 *
 * 资源（全部白名单 11 主机，版本钉死）：
 * - script：https://cdnjs.cloudflare.com/ajax/libs/jquery/3.7.1/jquery.min.js
 * - style ：https://unpkg.com/normalize.css@8.0.1/normalize.css（body margin → 0px）
 * - 模块图：import 'https://esm.sh/react@18.3.1'（esm.sh 内部再 import 自己的
 *   依赖 —— 白名单 origin referrer 的嵌套依赖图，P5 S11/S12 的真实网络版）
 * - 白名单外泄漏：https://example.com/poo265-leak.png（不在 11 主机内，
 *   必须被 CSP / webRequest 过滤器客户端拦截）
 */
import { join } from 'node:path'
import { net } from 'electron'
import type { Scenario } from './types'
import { delay, until, untilValue, waitLoaded, closeAllTabs } from './helpers'

const CDN_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>POO265 CDN 冒烟</title>
  <link rel="stylesheet" href="https://unpkg.com/normalize.css@8.0.1/normalize.css">
  <script src="https://cdnjs.cloudflare.com/ajax/libs/jquery/3.7.1/jquery.min.js"></script>
</head>
<body>
  <h1>CDN 冒烟</h1>
  <p id="status">加载中…</p>
  <img src="https://example.com/poo265-leak.png" alt="白名单外泄漏探针" id="leak-img" width="24" height="24">
  <script type="module">
    try {
      const react = await import('https://esm.sh/react@18.3.1')
      window.__cdnModule = { react: typeof react.createElement }
    } catch (error) {
      window.__cdnModule = { error: String(error) }
    }
  </script>
  <script>
    window.__cdnJquery = typeof window.jQuery === 'function' ? jQuery.fn.jquery : null
    document.getElementById('status').textContent = 'ready'
  </script>
</body>
</html>
`

/** Chromium-stack reachability probe against a whitelist host (follows the
 * system proxy like the page loads do). Resolves true only on an HTTP
 * response within the budget. */
async function cdnReachable(ms = 10000): Promise<{ ok: boolean; detail: string }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ms)
  try {
    const response = await net.fetch('https://unpkg.com/normalize.css@8.0.1/normalize.css', {
      method: 'HEAD',
      signal: controller.signal,
      bypassCustomProtocolHandlers: true,
    } as RequestInit)
    clearTimeout(timer)
    return { ok: response.ok, detail: `HTTP ${response.status}` }
  } catch (error) {
    clearTimeout(timer)
    return { ok: false, detail: error instanceof Error ? error.message : String(error) }
  }
}

export const smokeCdn: Scenario = {
  id: 'SMOKE-CDN',
  title: '联网冒烟：真实 CDN 白名单主机 script/style 与 esm.sh 模块嵌套依赖能加载；白名单外泄漏被客户端拦截（断网记 skipped，失败不阻塞验收）',
  unit: 'U8',
  status: 'smoke',
  async run(ctx) {
    const { manager, workspace } = ctx
    const cdnPath = join(workspace, 'fixtures', 'local-html', 'cdn-smoke.html')
    const { writeFileSync } = await import('node:fs')
    writeFileSync(cdnPath, CDN_HTML)

    try {
      // 可达性探测（U8 r2 B-m4）：白名单主机不通 → 整场景 skipped（不算
      // 失败）。探测走 electron net.fetch（Chromium 网络栈，跟随系统代理），
      // 与页面加载同一网络栈，不会出现「主进程直连不通而页面能到」的误判
      // 方向——探测只用于放行/跳过，误跳过的代价小于误红。
      const reachable = await cdnReachable()
      if (!reachable.ok) {
        ctx.check('CDN reachability probe — SKIPPED (offline / unreachable)', true, { skipped: true, probe: reachable.detail })
        ctx.evidence('smoke-cdn', { skipped: true, reason: `whitelist host unreachable: ${reachable.detail}` })
        return
      }
      ctx.check('CDN reachability probe (whitelist host answers)', reachable.ok, { probe: reachable.detail })

      const opened = await ctx.browserArea.openFile({ workspaceId: ctx.workspaceId, sessionId: ctx.session, path: cdnPath })
      if (opened.status !== 'opened') throw new Error(`openFile did not open (${opened.status})`)
      const instance = await untilValue(async () => manager.getInstance(opened.tabId) ?? null)
      const page = instance.pageView.webContents
      await waitLoaded(page, 'polo-file://')

      // 网络资源给足预算；哪个没到就如实记哪个（smoke 失败不阻塞）。
      await until(async () => await page.executeJavaScript(
        "(typeof window.jQuery === 'function') && Boolean(window.__cdnModule) && document.getElementById('status').textContent === 'ready'",
      ), 30000)
      await delay(500) // the out-of-whitelist img settles (blocked → error event)

      const result = await page.executeJavaScript(`(() => ({
        jquery: window.__cdnJquery ?? null,
        bodyMargin: getComputedStyle(document.body).margin,
        module: window.__cdnModule ?? null,
        // 白名单外泄漏探针（U8 r2 B-m4：真实检查，不再是占位）——拦截是
        // 客户端行为，不依赖网络可达。
        leak: (() => {
          const img = document.getElementById('leak-img')
          return { complete: img.complete, naturalWidth: img.naturalWidth }
        })(),
      }))()`) as {
        jquery: string | null
        bodyMargin: string
        module: { react?: string; error?: string } | null
        leak: { complete: boolean; naturalWidth: number }
      }

      ctx.check('CDN script loads from a whitelist host (cdnjs jquery)', typeof result.jquery === 'string' && result.jquery.startsWith('3.7'), result.jquery)
      ctx.check('CDN stylesheet applies (normalize → body margin 0px)', result.bodyMargin === '0px', result.bodyMargin)
      ctx.check('esm.sh module graph loads (nested dependency, createElement function)', result.module?.react === 'function', result.module)
      const leakConsole = ctx.guestConsoleErrors().filter(e => e.message.includes('poo265-leak') || e.message.includes('example.com') || e.message.includes('ERR_BLOCKED') || e.message.includes('Content Security Policy'))
      ctx.check('out-of-whitelist leak img is blocked client-side (broken, never loads)', result.leak.complete === true && result.leak.naturalWidth === 0 && leakConsole.length > 0, { leak: result.leak, console: leakConsole.slice(0, 3).map(e => e.message.slice(0, 160)) })

      await ctx.capture('smoke-cdn-file-tab-page', page)
      ctx.evidence('smoke-cdn', result)
    } finally {
      await closeAllTabs(ctx.host, ctx.session, manager)
      await until(() => manager.listInstances().length === 0, 10000)
    }
  },
}

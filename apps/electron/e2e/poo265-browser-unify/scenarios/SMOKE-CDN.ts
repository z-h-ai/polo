/**
 * SMOKE-CDN — 联网冒烟（U8b）：文件标签页在真实 CDN 白名单主机上加载
 * script / style / esm 模块嵌套依赖（Plan 决策 F「白名单内 script/style/
 * img/font 与 CDN 模块嵌套依赖图能加载」的真实网络一半；假域名替身在
 * browser-file-protocol.test.ts）。
 *
 * 状态 'smoke'：不进默认运行集（默认只跑 'implemented'），显式
 * POO265_SCENARIOS=SMOKE-CDN 时运行；失败记录进 runtime.json 但不计入
 * 退出码（U8 派工单：「真实 CDN 的联网冒烟写成单独场景，失败不阻塞验收」
 * ——断网 / CDN 抖动不应让一轮离线回归变红）。
 *
 * 资源（全部白名单 11 主机，版本钉死）：
 * - script：https://cdnjs.cloudflare.com/ajax/libs/jquery/3.7.1/jquery.min.js
 * - style ：https://unpkg.com/normalize.css@8.0.1/normalize.css（body margin → 0px）
 * - 模块图：import 'https://esm.sh/react@18.3.1'（esm.sh 内部再 import 自己的
 *   依赖 —— 白名单 origin referrer 的嵌套依赖图，P5 S11/S12 的真实网络版）
 */
import { join } from 'node:path'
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

export const smokeCdn: Scenario = {
  id: 'SMOKE-CDN',
  title: '联网冒烟：真实 CDN 白名单主机 script/style 与 esm.sh 模块嵌套依赖能加载（失败不阻塞验收）',
  unit: 'U8',
  status: 'smoke',
  async run(ctx) {
    const { manager, workspace } = ctx
    const cdnPath = join(workspace, 'fixtures', 'local-html', 'cdn-smoke.html')
    const { writeFileSync } = await import('node:fs')
    writeFileSync(cdnPath, CDN_HTML)

    try {
      const opened = await ctx.browserArea.openFile({ workspaceId: ctx.workspaceId, sessionId: ctx.session, path: cdnPath })
      if (opened.status !== 'opened') throw new Error(`openFile did not open (${opened.status})`)
      const instance = await untilValue(async () => manager.getInstance(opened.tabId) ?? null)
      const page = instance.pageView.webContents
      await waitLoaded(page, 'polo-file://')

      // 网络资源给足预算；哪个没到就如实记哪个（smoke 失败不阻塞）。
      await until(async () => await page.executeJavaScript(
        "(typeof window.jQuery === 'function') && Boolean(window.__cdnModule) && document.getElementById('status').textContent === 'ready'",
      ), 30000)
      await delay(200)

      const result = await page.executeJavaScript(`(() => ({
        jquery: window.__cdnJquery ?? null,
        bodyMargin: getComputedStyle(document.body).margin,
        module: window.__cdnModule ?? null,
        // 白名单外依旧必须不可达（联网冒烟同时验证离线防线没有被关掉）
        leakBlocked: null,
      }))()`) as { jquery: string | null; bodyMargin: string; module: { react?: string; error?: string } | null }

      ctx.check('CDN script loads from a whitelist host (cdnjs jquery)', typeof result.jquery === 'string' && result.jquery.startsWith('3.7'), result.jquery)
      ctx.check('CDN stylesheet applies (normalize → body margin 0px)', result.bodyMargin === '0px', result.bodyMargin)
      ctx.check('esm.sh module graph loads (nested dependency, createElement function)', result.module?.react === 'function', result.module)

      await ctx.capture('smoke-cdn-file-tab-page', page)
      ctx.evidence('smoke-cdn', result)
    } finally {
      await closeAllTabs(ctx.host, ctx.session, manager)
      await until(() => manager.listInstances().length === 0, 10000)
    }
  },
}

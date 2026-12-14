/**
 * BRFE-03 — 真实 browser-area openFile 的旧分支回退（旧分支形状：手造空
 * data/ + header 带 branchFromSessionPath；真实 BrowserAreaManager，页签
 * 由生产 browser-area carrier 页在真实 Electron 窗口渲染）：
 *  - 分支缺失文件 + 祖先持有 → 页签打开且指向祖先 realpath（file-html）；
 *  - 无处持有的缺失文件 → missing 页签（找不到文件面）；
 *  - 敏感 .env（祖先侧存在）→ missing 页签，回退永不放宽授权。
 */
import { mkdirSync, writeFileSync, existsSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import type { Scenario, ScenarioContext } from './types'
import { until } from './helpers'

interface TabLike {
  id: string
  kind?: string
  url?: string
  file?: { state?: string; requestedPath?: string }
}

function findTab(result: { status?: string; tabId?: string; area?: { tabs?: TabLike[] } }, tabId?: string): TabLike | null {
  const tabs = result.area?.tabs ?? []
  return tabs.find(t => t.id === (tabId ?? result.tabId)) ?? null
}

export const brfe03: Scenario = {
  id: 'BRFE-03',
  title: '真实 browser-area openFile：祖先页签指向祖先 realpath / missing 页签 / 敏感拒绝',
  unit: 'BRF-05/06 (browser-area 面)',
  status: 'implemented',
  async run(ctx) {
    // 旧分支形状：手造 pair（不走 createSession——POO-359 修复前创建的分支
    // 就是这个形状：session.jsonl 带 branchFromSessionPath，data/ 是空的）。
    const workspaceRoot = ctx.makeTestRoot('ws03')
    const parentDir = join(workspaceRoot, 'sessions', 'sess-parent03')
    const branchDir = join(workspaceRoot, 'sessions', 'sess-branch03')
    mkdirSync(join(parentDir, 'data'), { recursive: true })
    mkdirSync(join(branchDir, 'data'), { recursive: true })
    writeFileSync(join(branchDir, 'session.jsonl'), `${JSON.stringify({ id: 'sess-branch03', branchFromSessionPath: parentDir })}\n`)
    writeFileSync(join(parentDir, 'session.jsonl'), `${JSON.stringify({ id: 'sess-parent03' })}\n`)
    const ancestorMd = join(parentDir, 'data', 'md_1219_策划.md')
    writeFileSync(ancestorMd, '# 祖先的策划\n\nPOO359 BRFE-03 祖先文件内容\n')
    writeFileSync(join(parentDir, 'data', '.env'), 'SECRET=1\n')
    const sessionId = 'sess-branch03'
    ctx.configureArea({ sessionId, sessionDir: branchDir, workspaceRoot })

    // ── face 1: 缺失分支文件 + 祖先持有 → 真页签，指向祖先 realpath ──
    const requested = join(branchDir, 'data', 'md_1219_策划.md')
    const opened = ctx.browserArea.openFile({ workspaceId: ctx.workspaceId, sessionId, path: requested }) as unknown as {
      status?: string
      tabId?: string
      area?: { tabs?: TabLike[] }
    }
    ctx.check('openFile 返回 opened（回退命中祖先）', opened.status === 'opened', opened.status)
    const tab1 = findTab(opened)
    ctx.check('页签是 file-html（真文件页签，不是 missing 面）', tab1?.kind === 'file-html', tab1?.kind)
    ctx.check('页签 url 指向祖先文件 realpath', tab1?.url === realpathSync(ancestorMd), { url: tab1?.url, expected: realpathSync(ancestorMd) })
    ctx.check('页签不是 missing 态', tab1?.file?.state === undefined || tab1.file.state === null || tab1.file.state === undefined, tab1?.file?.state)

    await popOutAndCapture(ctx, sessionId, 'BRFE-03-ancestor-tab-carrier')

    // ── face 2: 无处持有 → missing 页签 ──
    await ctx.resetArea(sessionId)
    ctx.configureArea({ sessionId, sessionDir: branchDir, workspaceRoot })
    const goneName = `绝无仅有-${Date.now().toString(36)}.md`
    const gonePath = join(branchDir, 'data', goneName)
    ctx.note('goneFileName', goneName)
    const openedGone = ctx.browserArea.openFile({ workspaceId: ctx.workspaceId, sessionId, path: gonePath }) as unknown as {
      status?: string
      tabId?: string
      area?: { tabs?: TabLike[] }
    }
    ctx.check('无处持有的文件也返回 opened（missing 页签是打开的页签）', openedGone.status === 'opened', openedGone.status)
    const tab2 = findTab(openedGone)
    ctx.check('页签 file.state = missing', tab2?.file?.state === 'missing', tab2?.file?.state)
    ctx.check('missing 页签记录原始请求路径', tab2?.file?.requestedPath === gonePath, tab2?.file?.requestedPath)

    await popOutAndCapture(ctx, sessionId, 'BRFE-03-missing-face-carrier')

    // ── face 3: 敏感 .env（祖先侧存在）→ missing 页签 ──
    await ctx.resetArea(sessionId)
    ctx.configureArea({ sessionId, sessionDir: branchDir, workspaceRoot })
    const envPath = join(branchDir, 'data', '.env')
    ctx.check('前置：祖先侧确实有 data/.env', existsSync(join(parentDir, 'data', '.env')), null)
    const openedEnv = ctx.browserArea.openFile({ workspaceId: ctx.workspaceId, sessionId, path: envPath }) as unknown as {
      status?: string
      tabId?: string
      area?: { tabs?: TabLike[] }
    }
    ctx.check('敏感路径返回 opened（missing 页签）', openedEnv.status === 'opened', openedEnv.status)
    const tab3 = findTab(openedEnv)
    ctx.check('敏感路径页签是 missing 态（祖先候选被拒）', tab3?.file?.state === 'missing', tab3?.file?.state)

    await ctx.evidence('BRFE-03', {
      workspaceRoot,
      parentDir,
      branchDir,
      face1: { requested, tab: tab1, ancestorRealpath: realpathSync(ancestorMd) },
      face2: { requested: gonePath, tab: tab2 },
      face3: { requested: envPath, tab: tab3 },
    })
    await ctx.resetArea(sessionId)
  },
}

/** Pop the area into a real carrier window (production renderer page) and
 * capture it — the page face of the fallback decision. Best effort: the
 * structured tab assertions above are the hard checks; a carrier/capture
 * problem is recorded as a note, not a failure. */
async function popOutAndCapture(ctx: ScenarioContext, sessionId: string, captureName: string): Promise<void> {
  try {
    ctx.popOut(sessionId)
    const carrier = await waitForCarrier(ctx, sessionId)
    if (!carrier) {
      ctx.note(`carrierCapture:${captureName}`, 'carrier window never appeared')
      return
    }
    await until(async () => {
      const root = await probeCarrier(carrier)
      return root.viewerChildren >= 0 && root.mounted
    }, 20000)
    await ctx.capture(captureName, carrier.webContents)
    ctx.note(`carrierCapture:${captureName}`, carrier.webContents.getURL())
  } catch (error) {
    ctx.note(`carrierCapture:${captureName}`, String((error as Error)?.message ?? error))
  }
}

async function waitForCarrier(ctx: ScenarioContext, sessionId: string): Promise<Electron.BrowserWindow | null> {
  try {
    await until(() => !!ctx.carrierWindow(sessionId), 20000)
    return ctx.carrierWindow(sessionId)
  } catch {
    return null
  }
}

async function probeCarrier(carrier: Electron.BrowserWindow): Promise<{ mounted: boolean; viewerChildren: number }> {
  try {
    const out = await carrier.webContents.executeJavaScript(`(() => {
      const viewer = document.querySelector('[data-testid="browser-area-file-viewer"]')
      const content = document.querySelector('[data-testid="browser-area-content-file"]')
      return { mounted: !!content, viewerChildren: viewer ? viewer.childElementCount : -1 }
    })()`) as { mounted: boolean; viewerChildren: number } | undefined
    return out ?? { mounted: false, viewerChildren: -1 }
  } catch {
    return { mounted: false, viewerChildren: -1 }
  }
}

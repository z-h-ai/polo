/**
 * REALDOC-01..05 — 真实办公软件保存的文档还原度走查（外部归档目录，不入库）。
 *
 * 文件来源：环境变量 `POO304_REALDOC_DIR` 指向仓库外的归档目录。场景按扩展
 * 名在该目录内排序取第 N 份，五个槽位 = docx×2 + xlsx×2 + pptx×1，覆盖不同
 * 办公软件来源（同一扩展名的两份可以来自不同软件）。目录里的文件不拷贝进
 * 仓库、不进 fixtures——这是隐私边界，不是便利取舍。
 *
 * 跳过语义：未设置 POO304_REALDOC_DIR（或目录/槽位缺文件）时场景按前置跳过
 * 处理（记一条 PASS check 后返回），默认全量运行保持绿；只有显式带环境变量
 * 的运行才产出走查断言与截图。
 *
 * 每份文档的契约与 OFFICE 组同款（生产链路 browserArea.openFile → 文件页签
 * office 分发 → OfficeDocumentView → 懒加载渲染器）：
 * - office-preview 出现且 pending（含 xlsx 的引擎/网格二级 pending）消失，
 *   内容根（office-{kind}-content）渲染；
 * - 头部左侧无类型徽标/文件名/路径、右侧只有缩放 + 适合宽度 + 关闭
 *   （复用 OFFICE 组的 assertOfficeHeader）；
 * - 控制台 0 error（production 面）。
 * 渲染失败不是 harness 失败：断言退回链正确落位——文字版（提示条 + 「用默认
 * 应用打开」 + 正文非空）或 cannot-preview 状态面——并按 SEC 组的纪律
 * claim 本场景 console error（如实记入 runtime.json）。
 *
 * 证据：每份全景（host 全窗）+ 内容区特写（office-preview-scroll 等元素
 * 区域裁剪）各一张 PNG + .capture.json；pptx 追加缩放全览特写（内容包装层
 * 临时 zoom 0.4 让整份 deck 落进可见区——宿主布局的 office 容器可能高于
 * 窗口且无滚动溢出，物理「滚到底」不可达）、docx 追加首个表格元素特写
 * （命中与否本身就是还原度事实）；还原度探针（页/图片/表格/页签/帧等
 * 通用计数）与页签镜像记入场景 JSON——探针只记结构与计数，不提取正文。
 */
import { readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Scenario } from './types'
import { assertOfficeHeader } from './OFFICE'
import { harness, closeAllTabs, delay, type OfficeDom } from './helpers'

type RealDocKind = 'docx' | 'xlsx' | 'pptx'

/** The REALDOC dir from the environment (~ expanded); null when absent/invalid. */
function realDocDir(): string | null {
  const raw = process.env.POO304_REALDOC_DIR?.trim()
  if (!raw) return null
  const expanded = raw === '~' || raw.startsWith('~/') ? join(homedir(), raw.slice(1)) : raw
  try {
    return statSync(expanded).isDirectory() ? expanded : null
  } catch {
    return null
  }
}

/** The slot-th file of `kind` in `dir` (name-sorted, deterministic). */
function pickRealDoc(dir: string, kind: RealDocKind, slot: number): string | null {
  let names: string[] = []
  try {
    names = readdirSync(dir).filter(name => name.toLowerCase().endsWith(`.${kind}`)).sort()
  } catch {
    return null
  }
  const name = names[slot - 1]
  if (!name) return null
  const path = join(dir, name)
  try {
    return statSync(path).isFile() ? path : null
  } catch {
    return null
  }
}

/** A terminal fallback shape: the text version or the cannot-preview face. */
interface RealDocFallback {
  cannotPreview: boolean
  notice: boolean
  openExternal: boolean
  bodyChars: number
}

export interface RealDocOutcome {
  mode: 'office' | 'text' | 'cannot-preview'
  dom: OfficeDom | null
  fallback: RealDocFallback | null
}

/**
 * Wait for a TERMINAL outcome of the office tab: the rendered document
 * (office-preview ready — the Suspense spinner gone AND the xlsx engine /
 * grid secondary pendings gone), the text version with a non-empty body, or
 * the cannot-preview face. The spinner intermediates
 * (`browser-area-file-office-{,text-}loading`) keep the loop waiting.
 */
async function awaitRealDocOutcome(hostWindow: Parameters<Scenario['run']>[0]['host'], ms = 75000): Promise<RealDocOutcome> {
  const { hostJs } = harness(hostWindow)
  const end = Date.now() + ms
  let lastDom: OfficeDom | null = null
  while (Date.now() < end) {
    const dom = await hostJs<OfficeDom | null>('window.__harness.officeDom()').catch(() => null)
    lastDom = dom
    const fallback = await hostJs<RealDocFallback | null>(`(() => {
      const tv = document.querySelector('[data-testid="office-text-version"]')
      const cp = document.querySelector('[data-testid="browser-area-file-office-cannot-preview"]')
      if (!tv && !cp) return null
      const body = document.querySelector('[data-testid="office-text-version-body"]')
      return {
        cannotPreview: Boolean(cp) && !tv,
        notice: Boolean(document.querySelector('[data-testid="office-text-version-notice"]')),
        openExternal: Boolean(document.querySelector('[data-testid="office-text-version-open-external"]')),
        bodyChars: (body?.textContent ?? '').length,
      }
    })()`).catch(() => null)
    const settled = await hostJs<boolean>(`(() => {
      const preview = document.querySelector('[data-testid="office-preview"]')
      if (!preview || document.querySelector('[data-testid="office-preview-pending"]')) return false
      const root = document.querySelector('[data-testid="office-docx-content"], [data-testid="office-xlsx-content"], [data-testid="office-pptx-content"]')
      if (!root || root.childElementCount === 0) return false
      // xlsx 渲染两级：内容根挂载（引擎就绪）之后网格 worker 还在
      // office-xlsx-pending 上转——它不消失，画布尚未出格子。
      if (preview.getAttribute('data-office-kind') === 'xlsx'
        && (document.querySelector('[data-testid="office-xlsx-engine-pending"]')
          || document.querySelector('[data-testid="office-xlsx-pending"]'))) return false
      return true
    })()`).catch(() => false)
    if (fallback && (fallback.cannotPreview || fallback.bodyChars > 0)) {
      return { mode: fallback.cannotPreview ? 'cannot-preview' : 'text', dom, fallback }
    }
    if (settled && dom?.present && !dom.pending) {
      return { mode: 'office', dom, fallback: null }
    }
    await delay(300)
  }
  throw new Error(`REALDOC: outcome timeout after ${ms}ms — last officeDom: ${JSON.stringify(lastDom)}`)
}

/**
 * Fidelity probe: STRUCTURE COUNTS ONLY (pages / images / tables / sheet
 * tabs / slide frames / canvas count / text volume as a char count). No
 * document text is extracted — the walkthrough evidence stays structural.
 */
async function fidelityProbe(hostWindow: Parameters<Scenario['run']>[0]['host']): Promise<Record<string, unknown> | null> {
  const { hostJs } = harness(hostWindow)
  return hostJs<Record<string, unknown> | null>(`(() => {
    const preview = document.querySelector('[data-testid="office-preview"]')
    const root = document.querySelector('[data-testid="office-preview-content"]')
    if (!preview || !root) return null
    const count = (sel) => root.querySelectorAll(sel).length
    const frames = root.querySelectorAll('.polo-pptx-frame')
    let framesRendered = 0
    frames.forEach((f) => { if (f.childElementCount > 0) framesRendered += 1 })
    return {
      kind: preview.getAttribute('data-office-kind'),
      textChars: (root.textContent ?? '').length,
      images: count('img'),
      tables: count('table'),
      canvases: count('canvas'),
      svgs: count('svg'),
      docxSections: count('section'),
      xlsxSheetTabs: document.querySelectorAll('[data-testid="office-xlsx-sheet-tabs"] button').length,
      pptxSlides: frames.length,
      pptxSlidesRendered: framesRendered,
    }
  })()`).catch(() => null)
}

/**
 * PPTX slides materialize ON DEMAND (IntersectionObserver, no prefetch
 * guarantee) — step-scroll the office scroll container so every frame gets
 * drawn, wait for the rendered-frame count to stabilize, then return to the
 * top so the captures show slide 1.
 */
async function settlePptxSlides(hostWindow: Parameters<Scenario['run']>[0]['host']): Promise<void> {
  const { hostJs } = harness(hostWindow)
  for (let guard = 0; guard < 60; guard++) {
    const atBottom = await hostJs<boolean>(`(() => {
      const s = document.querySelector('[data-testid="office-preview-scroll"]')
      if (!s || s.scrollHeight <= s.clientHeight + 1) return true
      s.scrollTop = s.scrollTop + s.clientHeight * 0.8
      return s.scrollTop + s.clientHeight >= s.scrollHeight - 1
    })()`).catch(() => true)
    await delay(400)
    if (atBottom) break
  }
  let previous = -1
  for (let guard = 0; guard < 20; guard++) {
    const rendered = await hostJs<number>(`(() => {
      let rendered = 0
      document.querySelectorAll('[data-testid="office-pptx-content"] .polo-pptx-frame')
        .forEach((f) => { if (f.childElementCount > 0) rendered += 1 })
      return rendered
    })()`).catch(() => 0)
    if (rendered === previous) break
    previous = rendered
    await delay(400)
  }
  await hostJs(`(() => {
    const s = document.querySelector('[data-testid="office-preview-scroll"]')
    if (s) s.scrollTop = 0
    return true
  })()`).catch(() => {})
  await delay(600)
}

/** The per-kind content region each close-up crops to. */
function contentSelector(mode: 'office' | 'text' | 'cannot-preview'): string {
  if (mode === 'office') return '[data-testid="office-preview-scroll"]'
  if (mode === 'text') return '[data-testid="office-text-version"]'
  return '[data-testid="browser-area-file-office-cannot-preview"]'
}

/** Build one REALDOC scenario for a (kind, slot) walk-through position. */
function makeRealDocScenario(id: string, kind: RealDocKind, slot: number): Scenario {
  const label = `${kind}#${slot}`
  return {
    id,
    title: `真实文档走查 ${label}（POO304_REALDOC_DIR）：office 渲染或正确退回 + 头部/控制台边界`,
    unit: 'walkthrough',
    status: 'implemented',
    async run(ctx) {
      const dir = realDocDir()
      if (!dir) {
        ctx.check('前置：未设置 POO304_REALDOC_DIR → 跳过（默认全量运行不含真实文档）', true)
        return
      }
      const path = pickRealDoc(dir, kind, slot)
      ctx.check(`前置：目录含第 ${slot} 份 .${kind}`, Boolean(path), { dir, slot, ext: kind })
      if (!path) return

      const { hostJs, state } = harness(ctx.host)
      const opened = await hostJs<{ status?: string; tabId?: string }>(`window.__harness.openFile({ path: ${JSON.stringify(path)} })`)
      ctx.check('browserArea.openFile 返回 opened', opened?.status === 'opened', opened)

      const outcome = await awaitRealDocOutcome(ctx.host)
      const dom = outcome.dom

      if (outcome.mode === 'office') {
        ctx.check(`${label}: office-preview 就绪（pending 已消失）`, Boolean(dom?.present) && !dom!.pending, dom)
        ctx.check(`${label}: 正文根 office-${kind}-content 渲染`, dom!.content[kind] === 1, dom!.content)
        await assertOfficeHeader(ctx, dom!, label)
        if (kind === 'xlsx') {
          // 单表工作簿没有页签条（SheetTabs 只在 >1 表时渲染）——这是文档的
          // 属性，不是缺陷；多表则断言页签条真的在。计数进还原度探针。
          ctx.check(`${label}: 工作簿页签条与表数一致（单表为 null 属正常）`,
            dom!.content.sheetTabs === null || dom!.content.sheetTabs >= 2, dom!.content)
        }
      } else if (outcome.mode === 'text') {
        ctx.check(`${label}: 渲染退回文字版且正文非空（有效结果）`, (outcome.fallback?.bodyChars ?? 0) > 0, outcome.fallback)
        ctx.check(`${label}: 文字版带提示条与「用默认应用打开」`, Boolean(outcome.fallback?.notice) && Boolean(outcome.fallback?.openExternal), outcome.fallback)
        ctx.claimConsoleErrors()
      } else {
        ctx.check(`${label}: cannot-preview 状态面（有效结果）`, Boolean(outcome.fallback?.cannotPreview), outcome.fallback)
        ctx.claimConsoleErrors()
      }

      const consoleErrors = ctx.consoleErrors()
      if (outcome.mode === 'office') {
        ctx.check(`${label}: 控制台 0 error（production 面）`, consoleErrors.length === 0, {
          count: consoleErrors.length,
          messages: consoleErrors.map(e => e.message.slice(0, 200)),
        })
      } else {
        ctx.check(`${label}: 退回分支 console error 已 claim（${consoleErrors.length} 条记入 runtime.json）`, true, { count: consoleErrors.length })
      }
      const guests = ctx.guestConsoleErrors()
      ctx.check(`${label}: guest 页控制台 0 error`, guests.length === 0, { count: guests.length })

      if (outcome.mode === 'office' && kind === 'pptx') {
        await settlePptxSlides(ctx.host)
      }
      const full = await ctx.capture(`${id}-${label}-full`, 'host')
      const region = await ctx.captureRegion(`${id}-${label}-content`, contentSelector(outcome.mode))
      ctx.check(`${label}: 全景截图`, Boolean(full), { full })
      ctx.check(`${label}: 内容区特写`, Boolean(region), { region })

      // 还原度探针先跑：docx 表格特写需要按探针的表格数门控（没有表格的
      // 文档记 null 是事实，不是失败）。
      const fidelity = outcome.mode === 'office' ? await fidelityProbe(ctx.host) : null

      // 针对性补充特写：懒渲染的 pptx 到底（页面物化后的下半份），docx 的
      // 首个表格元素（表格边框/合并单元格的还原度证据）。仅命中时才有文件，
      // 未命中记 null——是否命中本身就是还原度事实。
      const extras: Array<{ name: string; path: string | null; expected: boolean }> = []
      let pptxScrollDiag: Record<string, unknown> | null = null
      if (outcome.mode === 'office' && kind === 'pptx') {
        // 诊断 + 取景。实测宿主布局里 office 容器可能高于窗口（diag:
        // scrollHeight == clientHeight == 1449 > 841 视口、文档不滚动、
        // Electron 39/macOS 上 setContentSize/setSize 实测静默无效）——
        // 窗口底缘之下的页面不可达。所以「下半份」用产品自己的缩放语义
        // 取景：内容包装层临时 zoom 0.4，整份 deck 落进可见区拍全览，拍完
        // 恢复。诊断数字记入证据（还原度/布局观察用）。
        pptxScrollDiag = await hostJs<Record<string, unknown> | null>(`(() => {
          const s = document.querySelector('[data-testid="office-preview-scroll"]')
          const frames = document.querySelectorAll('[data-testid="office-pptx-content"] .polo-pptx-frame')
          if (!s) return null
          const first = frames[0]
          return {
            frames: frames.length,
            scrollHeight: s.scrollHeight,
            clientHeight: s.clientHeight,
            scrollTop: s.scrollTop,
            docScrollHeight: document.documentElement.scrollHeight,
            firstFrameWidth: first ? first.getBoundingClientRect().width : null,
            scrollerRectWidth: s.getBoundingClientRect().width,
          }
        })()`).catch(() => null)
        await hostJs(`(() => {
          const wrapper = document.querySelector('[data-testid="office-preview-content"]')
          if (!wrapper) return false
          wrapper.style.zoom = 0.4
          return true
        })()`).catch(() => false)
        await delay(800)
        extras.push({ name: 'content-overview', path: await ctx.captureRegion(`${id}-${label}-content-overview`, contentSelector('office')), expected: true })
        await hostJs(`(() => {
          const wrapper = document.querySelector('[data-testid="office-preview-content"]')
          if (wrapper) wrapper.style.zoom = 1
          return true
        })()`).catch(() => {})
        await delay(400)
      }
      if (outcome.mode === 'office' && kind === 'docx') {
        const hasTable = Number(fidelity?.tables ?? 0) > 0
        let tableShot: string | null = null
        if (hasTable) {
          // capturePage 只截视口：表格在首屏之外时元素矩形在视口下方，裁剪
          // 会被钳成无意义的边条——先把表格滚进视口中央再截，截完回顶部。
          const scrolled = await hostJs<boolean>(`(() => {
            const t = document.querySelector('[data-testid="office-docx-content"] table')
            if (!t) return false
            t.scrollIntoView({ block: 'center' })
            return true
          })()`).catch(() => false)
          await delay(600)
          if (scrolled) {
            tableShot = await ctx.captureRegion(`${id}-${label}-content-table`, '[data-testid="office-docx-content"] table')
          }
          await hostJs(`(() => {
            const s = document.querySelector('[data-testid="office-preview-scroll"]')
            if (s) s.scrollTop = 0
            return true
          })()`).catch(() => {})
          await delay(300)
        }
        extras.push({ name: 'content-table', path: tableShot, expected: hasTable })
      }
      for (const extra of extras) {
        ctx.check(`${label}: 补充特写 ${extra.name}${extra.expected ? '' : '（文档无表格，null 属正常）'}`,
          extra.expected ? Boolean(extra.path) : extra.path === null, { path: extra.path })
      }

      const tabs = (await state()).tabs.map(tab => ({
        kind: tab.kind,
        role: tab.role,
        title: tab.title,
        sizeBytes: tab.sizeBytes ?? null,
        file: tab.file,
      }))
      await ctx.evidence(id, {
        ext: kind,
        slot,
        dir,
        path,
        outcome: outcome.mode,
        opened,
        dom,
        fallback: outcome.fallback,
        fidelity,
        pptxScrollDiag,
        consoleErrors,
        guestConsoleErrors: guests,
        tabs,
        captures: { full, region, extras },
      })
      await closeAllTabs(ctx)
    },
  }
}

export const realdoc01 = makeRealDocScenario('REALDOC-01', 'docx', 1)
export const realdoc02 = makeRealDocScenario('REALDOC-02', 'docx', 2)
export const realdoc03 = makeRealDocScenario('REALDOC-03', 'xlsx', 1)
export const realdoc04 = makeRealDocScenario('REALDOC-04', 'xlsx', 2)
export const realdoc05 = makeRealDocScenario('REALDOC-05', 'pptx', 1)

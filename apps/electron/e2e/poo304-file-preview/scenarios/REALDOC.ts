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
 * 临时 zoom 按 deck 自然高度动态计算、上限 0.4，让整份 deck 落进可见区，拍
 * 完恢复——POO-321 高度链修复后真实滚动容器已可滚，全览特写保留为还原度
 * 取景，不再承担可达性证明；POO-321 复查 P1 修后帧按真实面板宽定尺寸，固定
 * 0.4 已不再能让多页 deck 一屏看全，故改动态）、
 * docx 追加首个表格元素特写（命中与否本身就是还原度事实）；还原度探针
 * （页/图片/表格/页签/帧等通用计数）与页签镜像记入场景 JSON——探针只记
 * 结构与计数，不提取正文。
 *
 * POO-321 (OFFSZ) 断言：
 * - REALDOC-05 (pptx)：OFFSZ-01 首帧宽度自适应（帧宽 ≈ office-pptx-content
 *   的 clientWidth − 32（GAP×2），容差 4px，≥400px，绝非 200px 钳制值）；
 *   OFFSZ-02 滚动可达（office-preview-scroll scrollHeight > clientHeight 且
 *   步进滚动 scrollTop 到达 max——高度链修复后与 docx 同款可滚）；OFFSZ-03
 *   面板重算跟随（驱动 RightSidebarPane 分隔条键盘步进 = 与拖拽同一条
 *   setWidthRatio 路径的原子宽度变化，断言 ResizeObserver 触发后帧宽跟随
 *   新面板宽度重算）。pptxScrollDiag 保留并补充首帧/容器几何。
 *   POO-321 复查修复轮新增：
 *   - P1 缩放契约（真机断言）：驱动头部真实缩放按钮（POO-449 U6b 后为合并式
 *     ZoomControl 的稳定 testid：viewer-zoom-out / viewer-zoom-in /
 *     viewer-zoom-menu-toggle，重置 = 菜单点 viewer-zoom-preset-100）——缩小
 *     到 ~57% 帧视觉宽 ≈ 576×percent（±10）且小于面板宽、无横向溢出；重置后
 *     放大到 ≥240% 帧视觉宽 ≈ 576×percent（±30）且 scrollWidth > clientWidth；
 *     重置回 ≈576（±4）。修前 zoom 会被自观察的 ResizeObserver 重算抵消
 *     （57% 帧反而 602px、245% 反而 485px）。
 *   - 懒渲染物化齐全（11/11 帧真实渲染，判据 = 帧 host 内有渲染产物；
 *     修前 `childElementCount > 0` 恒真）升级为真断言。
 *   - OFFSZ-01/03 读数前有界等待帧宽收敛到期望几何（根 clientWidth − 32
 *     ±4）——就绪判据在根挂载即成立，单次读数可能落在定尺寸阶梯中途。
 * - REALDOC-01 (docx) 作对照：高度行为不回退——内容超高时（scrollHeight >
 *   clientHeight）步进滚动仍可达底部。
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
    // POO-321 复查 (P2-3): every frame is BORN with its host child, so a bare
    // childElementCount check was always true — a frame counts as rendered
    // only when the HOST holds render output (the SVG subtree).
    frames.forEach((f) => { if ((f.firstElementChild?.childElementCount ?? 0) > 0) framesRendered += 1 })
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
 * 逐帧步进滚到 office-preview-scroll 的底部（每步 0.8 视口、间隔 400ms 给
 * 懒渲染留出挂载时间），到底后回顶部让后续截图落在第一页。返回滚动几何与
 * 「是否真的可达底部」——POO-321 高度链修复后这是 OFFSZ-02 的核心证据
 * （修复前 pptx 的 scrollHeight == clientHeight，文档整体不可滚）。
 */
interface ScrollReach {
  reachedBottom: boolean
  scrollWidth: number | null
  scrollClientWidth: number | null
  scrollClientHeight: number | null
  scrollScrollHeight: number | null
  scrollTopAtBottom: number | null
}

async function stepScrollToBottom(hostWindow: Parameters<Scenario['run']>[0]['host']): Promise<ScrollReach> {
  const { hostJs } = harness(hostWindow)
  let reachedBottom = false
  let scrollTopAtBottom: number | null = null
  for (let guard = 0; guard < 60; guard++) {
    const atBottom = await hostJs<boolean>(`(() => {
      const s = document.querySelector('[data-testid="office-preview-scroll"]')
      if (!s) return true
      if (s.scrollHeight <= s.clientHeight + 1) return true
      s.scrollTop = s.scrollTop + s.clientHeight * 0.8
      return s.scrollTop + s.clientHeight >= s.scrollHeight - 1
    })()`).catch(() => true)
    await delay(400)
    if (atBottom) {
      reachedBottom = true
      scrollTopAtBottom = await hostJs<number | null>(`(() => {
        const s = document.querySelector('[data-testid="office-preview-scroll"]')
        return s ? s.scrollTop : null
      })()`).catch(() => null)
      break
    }
  }
  const geometry = await hostJs<Partial<ScrollReach>>(`(() => {
    const s = document.querySelector('[data-testid="office-preview-scroll"]')
    if (!s) return {}
    return {
      scrollWidth: s.scrollWidth,
      scrollClientWidth: s.clientWidth,
      scrollClientHeight: s.clientHeight,
      scrollScrollHeight: s.scrollHeight,
    }
  })()`).catch((): Partial<ScrollReach> => ({}))
  await hostJs(`(() => {
    const s = document.querySelector('[data-testid="office-preview-scroll"]')
    if (s) s.scrollTop = 0
    return true
  })()`).catch(() => {})
  await delay(600)
  return {
    reachedBottom,
    scrollTopAtBottom,
    scrollWidth: geometry.scrollWidth ?? null,
    scrollClientWidth: geometry.scrollClientWidth ?? null,
    scrollClientHeight: geometry.scrollClientHeight ?? null,
    scrollScrollHeight: geometry.scrollScrollHeight ?? null,
  }
}

/**
 * OFFSZ-01 首帧几何：帧宽相对「自身根（office-pptx-content）的 clientWidth −
 * GAP×2」判定——这正是 OfficePptxContent layout 函数读取的同一个数（帧宽 =
 * Math.round(根 clientWidth − 32)，±1px 取整；POO-321 复查 P1 后根 clientWidth
 * 在 zoom=1 与外层 sizing 来源数值一致），外层 scroll 容器几何一并记入诊断。
 * zoom=1 时 getBoundingClientRect 与本地坐标一致。
 */
async function pptxFirstFrameGeometry(hostWindow: Parameters<Scenario['run']>[0]['host']): Promise<{
  pptxClientWidth: number | null
  firstFrameWidth: number | null
  firstFrameHeight: number | null
} | null> {
  const { hostJs } = harness(hostWindow)
  return hostJs<{
    pptxClientWidth: number | null
    firstFrameWidth: number | null
    firstFrameHeight: number | null
  } | null>(`(() => {
    const root = document.querySelector('[data-testid="office-pptx-content"]')
    const frame = document.querySelector('[data-testid="office-pptx-content"] .polo-pptx-frame')
    if (!root || !frame) return null
    const rect = frame.getBoundingClientRect()
    return {
      pptxClientWidth: root.clientWidth,
      firstFrameWidth: rect.width,
      firstFrameHeight: rect.height,
    }
  })()`).catch(() => null)
}

/**
 * POO-321 复查 (P2-4)：OFFSZ-01 的就绪判据在 pptx 根挂载即成立，单次读数可能
 * 落在定尺寸阶梯中途（慢机器上 ResizeObserver/rAF 链还没走完 → 误判）。有界
 * 等待「帧宽 == 期望几何（根 clientWidth − 32，容差 ±4）」收敛后才返回读数；
 * 超时返回最后一次读数——让 OFFSZ-01 断言用真实数字失败，而不是等待原语抛错。
 */
async function waitPptxFrameGeometry(hostWindow: Parameters<Scenario['run']>[0]['host'], ms = 12000): Promise<{
  pptxClientWidth: number | null
  firstFrameWidth: number | null
  firstFrameHeight: number | null
} | null> {
  const end = Date.now() + ms
  let last: Awaited<ReturnType<typeof pptxFirstFrameGeometry>> = null
  while (Date.now() < end) {
    last = await pptxFirstFrameGeometry(hostWindow)
    const expected = last?.pptxClientWidth != null ? last.pptxClientWidth - 32 : null
    if (last && expected != null && last.firstFrameWidth != null
      && Math.abs(last.firstFrameWidth - expected) <= 4) return last
    await delay(200)
  }
  return last
}

/**
 * PPTX slides materialize ON DEMAND (IntersectionObserver, no prefetch
 * guarantee) — step-scroll the office scroll container so every frame gets
 * drawn, wait for the rendered-frame count to stabilize, then return to the
 * top so the captures show slide 1.
 */
async function settlePptxSlides(hostWindow: Parameters<Scenario['run']>[0]['host']): Promise<{ reach: ScrollReach; rendered: number }> {
  const { hostJs } = harness(hostWindow)
  const reach = await stepScrollToBottom(hostWindow)
  let previous = -1
  let rendered = 0
  for (let guard = 0; guard < 20; guard++) {
    rendered = await hostJs<number>(`(() => {
      let rendered = 0
      document.querySelectorAll('[data-testid="office-pptx-content"] .polo-pptx-frame')
        .forEach((f) => { if ((f.firstElementChild?.childElementCount ?? 0) > 0) rendered += 1 })
      return rendered
    })()`).catch(() => 0)
    if (rendered === previous) break
    previous = rendered
    await delay(400)
  }
  return { reach, rendered }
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
        if (kind === 'pptx') {
          // POO-321 (OFFSZ-01)：首帧宽度自适应——帧宽跟随 office-pptx-content
          // 的真实 clientWidth（layout 函数读的同一个数），646px 面板下
          // ≥400px，绝不出现旧实现的 200px 钳制值，也不允许零宽挂死。
          // POO-321 复查 (P2-4)：读数前先有界等待帧宽收敛到期望几何——
          // 就绪判据在根挂载即成立，单次读数可能落在定尺寸阶梯中途。
          const geometry = await waitPptxFrameGeometry(ctx.host)
          const expected = geometry?.pptxClientWidth != null ? geometry.pptxClientWidth - 32 : null
          ctx.check(`${label}: OFFSZ-01 首帧宽度自适应（≈ 根 clientWidth − 32、≥400px、非 200px 钳制）`,
            Boolean(geometry)
              && (geometry!.firstFrameWidth ?? 0) >= 400
              && expected != null && Math.abs(geometry!.firstFrameWidth! - expected) <= 4
              && Math.abs(geometry!.firstFrameWidth! - 200) > 4,
            { ...geometry, expectedFirstFrameWidth: expected })
        }
        if (kind === 'docx') {
          // POO-321 对照（OFFSZ-02 的 docx 半边）：docx 高度行为不回退——
          // 内容超高（scrollHeight > clientHeight）时步进滚动仍可达底部。
          const docxScroll = await stepScrollToBottom(ctx.host)
          ctx.check(`${label}: OFFSZ 对照 docx 高度不回退（超高内容仍可滚到底）`,
            (docxScroll.scrollScrollHeight ?? 0) <= (docxScroll.scrollClientHeight ?? 0) + 1 || docxScroll.reachedBottom,
            docxScroll)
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

      let pptxSettle: { reach: ScrollReach; rendered: number } | null = null
      if (outcome.mode === 'office' && kind === 'pptx') {
        pptxSettle = await settlePptxSlides(ctx.host)
        // POO-321 (OFFSZ-02)：滚动可达——高度链修复后 office-preview-scroll 被
        // 钳在面板高度内且真实滚动（修复前 scrollHeight == clientHeight ==
        // 1449 > 841 视口、文档不滚），pptx 对齐 docx 的可滚行为。
        ctx.check(`${label}: OFFSZ-02 滚动容器钳制在面板内且溢出可滚（scrollHeight > clientHeight）`,
          (pptxSettle.reach.scrollScrollHeight ?? 0) > (pptxSettle.reach.scrollClientHeight ?? 0),
          pptxSettle.reach)
        ctx.check(`${label}: OFFSZ-02 步进滚动可达最后一页（scrollTop 到 max）`,
          pptxSettle.reach.reachedBottom
            && (pptxSettle.reach.scrollTopAtBottom ?? 0) + (pptxSettle.reach.scrollClientHeight ?? 0)
              >= (pptxSettle.reach.scrollScrollHeight ?? 0) - 2,
          pptxSettle.reach)
      }
      const full = await ctx.capture(`${id}-${label}-full`, 'host')
      const region = await ctx.captureRegion(`${id}-${label}-content`, contentSelector(outcome.mode))
      ctx.check(`${label}: 全景截图`, Boolean(full), { full })
      ctx.check(`${label}: 内容区特写`, Boolean(region), { region })

      // 还原度探针先跑：docx 表格特写需要按探针的表格数门控（没有表格的
      // 文档记 null 是事实，不是失败）。
      const fidelity = outcome.mode === 'office' ? await fidelityProbe(ctx.host) : null
      if (outcome.mode === 'office' && kind === 'pptx' && fidelity) {
        // POO-321 复查 (P2-3)：物化判据修正后（帧的 host 内有渲染产物才算），
        // 「全部页物化」从纯证据升级为真断言——步进滚动 + 稳定等待后，帧必须
        // 全部真实渲染（真实文档 11/11），settlePptxSlides 的稳定等待随之
        // 恢复意义。
        const slidesTotal = Number(fidelity.pptxSlides ?? 0)
        const slidesRendered = Number(fidelity.pptxSlidesRendered ?? 0)
        ctx.check(`${label}: OFFSZ pptx 懒渲染物化齐全（${slidesRendered}/${slidesTotal} 帧真实渲染）`,
          slidesTotal > 0 && slidesRendered === slidesTotal,
          { pptxSlides: fidelity.pptxSlides, pptxSlidesRendered: fidelity.pptxSlidesRendered, settleRendered: pptxSettle?.rendered ?? null })
      }

      // 针对性补充特写：懒渲染的 pptx 到底（页面物化后的下半份），docx 的
      // 首个表格元素（表格边框/合并单元格的还原度证据）。仅命中时才有文件，
      // 未命中记 null——是否命中本身就是还原度事实。
      const extras: Array<{ name: string; path: string | null; expected: boolean }> = []
      let pptxScrollDiag: Record<string, unknown> | null = null
      let pptxZoomProbe: Record<string, unknown> | null = null
      let overviewZoom: Record<string, unknown> | null = null
      if (outcome.mode === 'office' && kind === 'pptx') {
        // 诊断 + 取景。POO-321 后滚动可达性由 OFFSZ-02 的真实步进滚动证明；
        // 缩放全览特写（zoom 动态、上限 0.4）保留为还原度取景（整份 deck
        // 一屏看全，拍完恢复 zoom）。诊断数字（首帧/容器几何）记入证据
        // （还原度/布局观察用）。
        pptxScrollDiag = await hostJs<Record<string, unknown> | null>(`(() => {
          const s = document.querySelector('[data-testid="office-preview-scroll"]')
          const root = document.querySelector('[data-testid="office-pptx-content"]')
          const frames = document.querySelectorAll('[data-testid="office-pptx-content"] .polo-pptx-frame')
          if (!s) return null
          const first = frames[0]
          return {
            frames: frames.length,
            framesRendered: [...frames].filter((f) => (f.firstElementChild?.childElementCount ?? 0) > 0).length,
            scrollHeight: s.scrollHeight,
            clientHeight: s.clientHeight,
            clientWidth: s.clientWidth,
            scrollTop: s.scrollTop,
            docScrollHeight: document.documentElement.scrollHeight,
            firstFrameWidth: first ? first.getBoundingClientRect().width : null,
            firstFrameOffsetWidth: first ? first.offsetWidth : null,
            pptxClientWidth: root ? root.clientWidth : null,
            scrollerRectWidth: s.getBoundingClientRect().width,
          }
        })()`).catch(() => null)
        // POO-321 复查（全览取景适配）：zoom 按 deck 自然高度动态计算（上限
        // 仍 0.4）。P1 修后帧按真实面板宽定尺寸（638px 面板 → 574px），固定
        // 0.4 只能让 ~5 页落进 682px 可视 crop；要整份 deck 一屏看全（11 页），
        // 需要 zoom ≈ 可视高 ÷ deck 自然高。基线归档 PNG 之所以 11 页全见，
        // 是旧 200px 钳制缺陷把每页缩小了——取景目的（全览）恢复，常数 0.4
        // 不再适应修后的真实几何。P1 保证 zoom 变化不再触发重算。
        overviewZoom = await hostJs<Record<string, unknown> | null>(`(() => {
          const wrapper = document.querySelector('[data-testid="office-preview-content"]')
          const scroller = document.querySelector('[data-testid="office-preview-scroll"]')
          if (!wrapper || !scroller) return null
          const natural = wrapper.getBoundingClientRect().height / ((Number(wrapper.style.zoom) || 1))
          const visible = scroller.clientHeight
          const zoom = natural > 0 && visible > 0 ? Math.min(0.4, (visible / natural) * 0.96) : 0.4
          wrapper.style.zoom = zoom
          return { zoom, natural, visible }
        })()`).catch(() => null)
        await delay(800)
        await delay(800)
        extras.push({ name: 'content-overview', path: await ctx.captureRegion(`${id}-${label}-content-overview`, contentSelector('office')), expected: true })
        await hostJs(`(() => {
          const wrapper = document.querySelector('[data-testid="office-preview-content"]')
          if (wrapper) wrapper.style.zoom = 1
          return true
        })()`).catch(() => {})
        await delay(400)
        // POO-321 (OFFSZ-03)：拖拽跟随——驱动 RightSidebarPane 分隔条的键盘
        // 步进（ArrowLeft ×3，每步 2.5% 行宽：与指针拖拽走同一条
        // setWidthRatio 路径的原子宽度变化；向左收窄避开 max-ratio 钳制的
        // 死区），等 spring 收敛后断言 ResizeObserver 触发的重算——帧宽跟随
        // 新面板宽度（根 clientWidth − 32），然后 ArrowRight ×3 还原宽度。
        const resizeFollow = await hostJs<Record<string, unknown>>(`(async () => {
          const pane = document.querySelector('[data-right-sidebar-pane="true"]')
          const sep = pane ? pane.querySelector('[role="separator"]') : null
          const root = document.querySelector('[data-testid="office-pptx-content"]')
          const frame = document.querySelector('[data-testid="office-pptx-content"] .polo-pptx-frame')
          const measure = () => ({
            paneRectWidth: pane ? Math.round(pane.getBoundingClientRect().width) : null,
            ratioNow: sep ? Number(sep.getAttribute('aria-valuenow')) : null,
            rowClientWidth: document.body.clientWidth,
            pptxClientWidth: root ? root.clientWidth : null,
            firstFrameWidth: frame ? frame.getBoundingClientRect().width : null,
          })
          // 等 spring 收敛：pane 宽度连续两次读数差 <1px 才算稳定（上界 6s）。
          const waitStable = async () => {
            let previous = -1
            for (let i = 0; i < 30; i++) {
              const width = pane ? pane.getBoundingClientRect().width : -1
              if (Math.abs(width - previous) < 1) return true
              previous = width
              await new Promise((resolve) => setTimeout(resolve, 200))
            }
            return false
          }
          // POO-321 复查 (P2-4)：pane 宽度稳定 ≠ 帧宽已重算——ResizeObserver
          // → rAF → style 还有一步。有界等待「帧宽 == 根 clientWidth − 32
          // （±4）」收敛后再取读数，before/after 都不再可能落在阶梯中途
          // （上界 8s）。
          const waitFrameFollow = async () => {
            for (let i = 0; i < 40; i++) {
              const m = measure()
              if (m.pptxClientWidth != null && m.firstFrameWidth != null
                && Math.abs(m.firstFrameWidth - (m.pptxClientWidth - 32)) <= 4) return true
              await new Promise((resolve) => setTimeout(resolve, 200))
            }
            return false
          }
          if (!sep) return { dispatched: 0, paneCount: document.querySelectorAll('[data-right-sidebar-pane="true"]').length, before: measure(), after: measure() }
          await waitStable()
          const followBefore = await waitFrameFollow()
          const before = measure()
          for (let i = 0; i < 3; i++) {
            sep.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }))
            await new Promise((resolve) => setTimeout(resolve, 60))
          }
          await waitStable()
          const followAfter = await waitFrameFollow()
          const after = measure()
          for (let i = 0; i < 3; i++) {
            sep.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
            await new Promise((resolve) => setTimeout(resolve, 60))
          }
          await waitStable()
          const followRestore = await waitFrameFollow()
          return { dispatched: 3, paneCount: document.querySelectorAll('[data-right-sidebar-pane="true"]').length, frameFollow: { before: followBefore, after: followAfter, restore: followRestore }, before, after }
        })()`).catch(() => null)
        const beforeWidth = Number((resizeFollow?.before as { pptxClientWidth?: number } | undefined)?.pptxClientWidth ?? 0)
        const beforeFrame = Number((resizeFollow?.before as { firstFrameWidth?: number } | undefined)?.firstFrameWidth ?? 0)
        const afterWidth = Number((resizeFollow?.after as { pptxClientWidth?: number } | undefined)?.pptxClientWidth ?? 0)
        const afterFrame = Number((resizeFollow?.after as { firstFrameWidth?: number } | undefined)?.firstFrameWidth ?? 0)
        const expectedAfter = afterWidth > 0 ? afterWidth - 32 : null
        ctx.check(`${label}: OFFSZ-03 面板宽度真的变化（分隔条键盘步进生效）`,
          Boolean(resizeFollow?.dispatched) && Math.abs(afterWidth - beforeWidth) >= 1,
          resizeFollow)
        // POO-321 复查 (P2-4)：before 读数也曾可能落在定尺寸阶梯中途——
        // 收敛等待后它必须同样满足期望几何（帧宽 == 旧面板宽 − 32）。
        ctx.check(`${label}: OFFSZ-03 before 读数已收敛（帧宽 ≈ 旧宽度 − 32）`,
          beforeWidth > 0 && Math.abs(beforeFrame - (beforeWidth - 32)) <= 4,
          { beforeFrame, expectedBefore: beforeWidth > 0 ? beforeWidth - 32 : null, beforeWidth })
        ctx.check(`${label}: OFFSZ-03 面板重算跟随（ResizeObserver 触发后帧宽 ≈ 新宽度 − 32）`,
          expectedAfter != null && Math.abs(afterFrame - expectedAfter) <= 4 && afterFrame !== beforeWidth - 32,
          { afterFrame, expectedAfter, beforeWidth, afterWidth, frameFollow: resizeFollow?.frameFollow ?? null })

        // POO-321 复查 (P1 验收)：缩放契约——驱动头部真实缩放按钮，zoom 子树
        // 内的帧本地宽度必须保持恒定（缩放只改视觉，不触发重算）。修前实测：
        // 100% 帧 576px → 缩到 57% 帧反而 602px、放到 245% 帧反而 485px（无法
        // 放大看细节）；修后契约：− 到 ~57% 帧视觉宽 ≈ 576×0.57（±10）且小于
        // 面板宽、无横向溢出；重置后 + 到 ~245% 帧视觉宽 ≈ 576×scale（±30）
        // 且横向溢出（scrollWidth > clientWidth）；重置回 576。
        // POO-449 (U6b)：头部换成合并式 ZoomControl——按钮/中键/预设都有稳定
        // testid（viewer-zoom-out / viewer-zoom-menu-toggle / viewer-zoom-in /
        // viewer-zoom-preset-<p>），定位不再依赖 title 文案；重置 = 打开菜单点
        // 100% 预设；百分位读数从中键「N%」文本取，期望值随真实 scale 计算。
        pptxZoomProbe = await hostJs<Record<string, unknown> | null>(`(async () => {
          const preview = document.querySelector('[data-testid="office-preview"]')
          const scroller = document.querySelector('[data-testid="office-preview-scroll"]')
          const byTestId = (id) => preview?.querySelector('[data-testid="' + id + '"]') ?? null
          const zoomOut = byTestId('viewer-zoom-out')
          const zoomIn = byTestId('viewer-zoom-in')
          const menuToggle = byTestId('viewer-zoom-menu-toggle')
          const frame = document.querySelector('[data-testid="office-pptx-content"] .polo-pptx-frame')
          const percent = () => {
            const label = menuToggle ? (menuToggle.textContent ?? '').trim() : ''
            return /^\\d+%$/.test(label) ? Number(label.replace('%', '')) : null
          }
          const clickPreset100 = async () => {
            if (!menuToggle) return false
            menuToggle.click()
            await new Promise((r) => setTimeout(r, 120))
            const preset = byTestId('viewer-zoom-preset-100')
            if (!preset) return false
            preset.click()
            await new Promise((r) => setTimeout(r, 120))
            return true
          }
          const snap = () => ({
            percent: percent(),
            frameVisualWidth: frame ? frame.getBoundingClientRect().width : null,
            scrollerClientWidth: scroller ? scroller.clientWidth : null,
            scrollerScrollWidth: scroller ? scroller.scrollWidth : null,
          })
          if (!zoomOut || !zoomIn || !menuToggle || !frame) {
            return { present: false, zoomOut: Boolean(zoomOut), zoomIn: Boolean(zoomIn), menuToggle: Boolean(menuToggle) }
          }
          const click = async (b) => { b.click(); await new Promise((r) => setTimeout(r, 120)) }
          const steps = {}
          steps.start = snap()
          for (let i = 0; i < 3; i++) await click(zoomOut)
          await new Promise((r) => setTimeout(r, 300))
          steps.out = snap()
          await clickPreset100()
          await new Promise((r) => setTimeout(r, 300))
          steps.reset1 = snap()
          for (let i = 0; i < 8; i++) {
            await click(zoomIn)
            await new Promise((r) => setTimeout(r, 120))
            if ((percent() ?? 0) >= 240) break
          }
          await new Promise((r) => setTimeout(r, 300))
          steps.in = snap()
          await clickPreset100()
          await new Promise((r) => setTimeout(r, 300))
          steps.reset2 = snap()
          return { present: true, steps }
        })()`).catch(() => null)
        const zoomSteps = (pptxZoomProbe?.steps ?? null) as Record<string, {
          percent?: number | null
          frameVisualWidth?: number | null
          scrollerClientWidth?: number | null
          scrollerScrollWidth?: number | null
        } | undefined> | undefined
        const out = zoomSteps?.out
        const zin = zoomSteps?.in
        const reset2 = zoomSteps?.reset2
        const expectedOut = out?.percent != null ? 576 * (out.percent / 100) : null
        const expectedIn = zin?.percent != null ? 576 * (zin.percent / 100) : null
        ctx.check(`${label}: P1 缩放契约 缩小（~57%）：帧视觉宽 ≈ 576×percent（±10）且小于面板宽、无横向溢出`,
          Boolean(out?.percent) && expectedOut != null
            && (out!.frameVisualWidth ?? 0) > 0
            && Math.abs(out!.frameVisualWidth! - expectedOut) <= 10
            && out!.frameVisualWidth! < (out!.scrollerClientWidth ?? 0)
            && (out!.scrollerScrollWidth ?? 0) <= (out!.scrollerClientWidth ?? 0) + 1,
          { expectedFromPercent: expectedOut, ...out })
        ctx.check(`${label}: P1 缩放契约 放大（~245%）：帧视觉宽 ≈ 576×percent（±30）且横向溢出`,
          Boolean(zin?.percent) && (zin!.percent ?? 0) >= 240 && expectedIn != null
            && (zin!.frameVisualWidth ?? 0) > 0
            && Math.abs(zin!.frameVisualWidth! - expectedIn) <= 30
            && (zin!.scrollerScrollWidth ?? 0) > (zin!.scrollerClientWidth ?? 0),
          { expectedFromPercent: expectedIn, ...zin })
        ctx.check(`${label}: P1 缩放契约 重置：帧视觉宽回到 ≈ 576（±4）、percent 回 100%`,
          reset2?.percent === 100 && (reset2?.frameVisualWidth ?? 0) > 0
            && Math.abs(reset2!.frameVisualWidth! - 576) <= 4,
          reset2)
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
        pptxZoomProbe,
        overviewZoom,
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

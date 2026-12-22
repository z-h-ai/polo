/**
 * UEE-06-DIAG — checkbox-collapse liability diagnosis (explicit-run only:
 * POO450_SCENARIOS=UEE-06-DIAG; status 'manual' keeps it OUT of the default
 * set — it is evidence gathering for EVIDENCE §2.1, not an acceptance gate).
 *
 * The staging acceptance and the first harness run both observed: clicking
 * the SECOND checkbox in the review checklist sometimes folds the result
 * card + checklist all the way back to the quiet marker. Static reading
 * says a trusted click cannot do that — the panel lives inside
 * `[data-file-editor-ai-card]` (the outside-pointerdown guard exempts it)
 * and `toggle` is pure local state — so the suspicion is a harness
 * ARTIFACT: the coordinate click's landing point drifting outside the
 * panel and triggering the by-design「点外面收起」. This scenario assigns
 * the liability with two injections against the SAME assembly UEE-06 uses
 * (applyAndInject six places → result card → quiet marker opens the
 * checklist):
 *
 *   Leg C — REAL coordinate click (clickVisibleSelectorReal's exact
 *           arithmetic) on the 2nd checkbox. Before: the clicked point,
 *           the checkbox's getBoundingClientRect, the panel root rect and
 *           the document.elementFromPoint(x,y) ancestor chain (is it the
 *           checkbox? is it inside the panel?). After: elementFromPoint at
 *           the SAME point + is the checklist still mounted.
 *   Leg T — trusted DOM click (el.click()) on the 2nd checkbox, same
 *           before/after forensics (el.click() fires no pointer events, so
 *           the outside-pointerdown guard is out of the picture entirely).
 *
 * Verdict rule (recorded in the evidence JSON + EVIDENCE.md):
 *   C folds, T does not → harness artifact (coordinate drift), no product
 *   defect — the pointerdown target chain in the instrumentation proves
 *   where the real click actually landed;
 *   T folds too → product defect suspect — the window-level capture
 *   instrumentation (armed for the WHOLE scenario: pointerdown/mousedown/
 *   click/keydown with isTrusted/defaultPrevented/target chain) provides
 *   the collapse-instant target chain (the task's「加 instrumentation 再跑
 *   一次」is satisfied up front: the record-only listeners do not alter
 *   event flow, so one run carries both legs and the chain);
 *   neither folds → not reproducible in the current harness (also a
 *   finding — the first-run observation would then have been a transient
 *   of the brittle first-run sequence).
 *
 * Checks are outcome-INDEPENDENT by design (any verdict is a valid
 * diagnosis result; a failed diag must mean broken forensics, not a
 * particular product behavior).
 *
 * Run: POO450_SCENARIOS=UEE-06-DIAG bun apps/electron/e2e/poo450-universal-editor/run.mjs
 */
import type { Scenario } from './types'
import {
  FIXTURE_RULE_MD,
  openFileTab,
  waitFor,
  waitForFileTab,
  domText,
  domCount,
  clickSelectorReal,
  clickVisibleSelectorReal,
  clickAt,
  settle,
  translate,
  applyAndInject,
} from './helpers'
import type { FileEditOp } from '@polo-ai/shared/protocol'

const WORDS = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot']

function sixPlaceEdits(): FileEditOp[] {
  return WORDS.map((word, index) => ({
    anchor: { kind: 'whole-file' },
    find: word,
    set: { text: `${word}-${index + 1}` },
    point: `point-${index + 1}`,
  })) as unknown as FileEditOp[]
}

type Ctx = Parameters<Scenario['run']>[0]

/** One link of a target ancestor chain, as the diagnostics read it. */
interface ChainLink {
  tag: string
  testid: string | null
  aiCard: boolean
  aiLayer: boolean
  quietMarker: boolean
  classes: string
}

interface PointForensics {
  point: { x: number; y: number } | null
  rect: { x: number; y: number; width: number; height: number } | null
  panelRect: { x: number; y: number; width: number; height: number } | null
  fromPointChain: ChainLink[]
  fromPointInCard: boolean
  fromPointInPanel: boolean
  fromPointIsCheckbox: boolean
}

interface SurfaceState {
  reviewPanel: number
  aiCard: number
  quietMarker: number
  resultCard: number
  unchecked: number | null
  secondChecked: boolean | null
  fromPointChain: ChainLink[]
  fromPointInCard: boolean
}

interface DiagEvent {
  type: string
  t: number
  isTrusted: boolean
  defaultPrevented: boolean
  chain: ChainLink[]
  inCard: boolean
}

const chainJs = `(() => {
  const link = (el) => el instanceof Element ? {
    tag: el.tagName,
    testid: el.getAttribute('data-testid'),
    aiCard: el.hasAttribute('data-file-editor-ai-card'),
    aiLayer: el.hasAttribute('data-file-editor-ai-layer'),
    quietMarker: el.hasAttribute('data-file-editor-quiet-marker'),
    classes: (el.className && typeof el.className === 'string' ? el.className : '').slice(0, 80),
  } : { tag: String(el), testid: null, aiCard: false, aiLayer: false, quietMarker: false, classes: '' }
  window.__uee06DiagChain = (el) => {
    const chain = []
    let node = el
    for (let i = 0; node && node instanceof Element && i < 8; i++) {
      chain.push(link(node))
      node = node.parentElement
    }
    return chain
  }
  return true
})()`

const armInstrumentation = (ctx: Ctx) =>
  ctx.js<boolean>(`(() => {
    ${chainJs}
    if (window.__uee06DiagArmed) { window.__uee06DiagEvents = []; return true }
    window.__uee06DiagArmed = true
    window.__uee06DiagEvents = []
    const record = (event) => {
      const events = window.__uee06DiagEvents
      if (!events || events.length > 400) return
      const target = event.target
      events.push({
        type: event.type,
        t: Math.round(performance.now()),
        isTrusted: event.isTrusted,
        defaultPrevented: event.defaultPrevented,
        chain: window.__uee06DiagChain(target),
        inCard: target instanceof Element && target.closest('[data-file-editor-ai-card]') !== null,
      })
    }
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'keydown']) {
      window.addEventListener(type, record, { capture: true, passive: true })
    }
    return true
  })()`)

/** Forensics for the 2nd visible checkbox: its point, rect and the element
 * chain actually sitting under that point at read time. */
const pointForensics = (ctx: Ctx) =>
  ctx.js<PointForensics>(`(() => {
    ${chainJs}
    const list = Array.from(document.querySelectorAll('[data-testid="file-editor-ai-review-check"]'))
    let seen = -1
    let el = null
    for (const node of list) {
      const r = node.getBoundingClientRect()
      const cs = window.getComputedStyle(node)
      if (!(r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden')) continue
      seen += 1
      if (seen < 1) continue
      el = node
      break
    }
    const panel = document.querySelector('[data-testid="file-editor-ai-review-panel"]')
    if (!el) return { point: null, rect: null, panelRect: null, fromPointChain: [], fromPointInCard: false, fromPointInPanel: false, fromPointIsCheckbox: false }
    const r = el.getBoundingClientRect()
    const point = { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
    const under = document.elementFromPoint(point.x, point.y)
    const panelRect = panel ? panel.getBoundingClientRect() : null
    return {
      point,
      rect: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
      panelRect: panelRect ? { x: Math.round(panelRect.x), y: Math.round(panelRect.y), width: Math.round(panelRect.width), height: Math.round(panelRect.height) } : null,
      fromPointChain: window.__uee06DiagChain(under),
      fromPointInCard: under instanceof Element && under.closest('[data-file-editor-ai-card]') !== null,
      fromPointInPanel: under instanceof Element && panel ? panel.contains(under) : false,
      fromPointIsCheckbox: under === el || (under instanceof Element && el.contains(under)),
    }
  })()`)

const surfaceState = (ctx: Ctx, x: number | null, y: number | null) =>
  ctx.js<SurfaceState>(`(() => {
    ${chainJs}
    const checks = Array.from(document.querySelectorAll('[data-testid="file-editor-ai-review-check"]'))
    let seen = -1
    let second = null
    for (const node of checks) {
      const r = node.getBoundingClientRect()
      const cs = window.getComputedStyle(node)
      if (!(r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden')) continue
      seen += 1
      if (seen < 1) continue
      second = node
      break
    }
    const under = (${JSON.stringify(x)} !== null && ${JSON.stringify(y)} !== null) ? document.elementFromPoint(${JSON.stringify(x)}, ${JSON.stringify(y)}) : null
    return {
      reviewPanel: document.querySelectorAll('[data-testid="file-editor-ai-review-panel"]').length,
      aiCard: document.querySelectorAll('[data-file-editor-ai-card]').length,
      quietMarker: document.querySelectorAll('[data-testid="file-editor-quiet-marker"]').length,
      resultCard: document.querySelectorAll('[data-testid="file-editor-ai-result-card"]').length,
      unchecked: checks.length === 0 ? null : checks.filter(b => b.getAttribute('aria-checked') === 'false').length,
      secondChecked: second ? second.getAttribute('aria-checked') === 'true' : null,
      fromPointChain: under ? window.__uee06DiagChain(under) : [],
      fromPointInCard: under instanceof Element && under.closest('[data-file-editor-ai-card]') !== null,
    }
  })()`)

/** Instrumentation records for one leg: the events between two clocks. */
const diagEventsBetween = (ctx: Ctx, fromT: number, toT: number) =>
  ctx.js<DiagEvent[]>(`(() => {
    const events = window.__uee06DiagEvents ?? []
    return events.filter(e => e.t >= ${fromT} && e.t <= ${toT})
  })()`)

const nowT = (ctx: Ctx) => ctx.js<number>('Math.round(performance.now())')

async function openFreshChecklist(ctx: Ctx): Promise<void> {
  // Fold any live surface (「没问题」 / the ✕ both collapse without touching
  // the file — the local unchecked state dies with the panel unmount, so the
  // next open starts from all-checked again).
  if ((await domCount(ctx, '[data-testid="file-editor-ai-review-panel"]')) > 0) {
    await clickVisibleSelectorReal(ctx, '[data-testid="file-editor-ai-review-ok"]').catch(() => false)
    await ctx.until(async () => (await domCount(ctx, '[data-testid="file-editor-ai-review-panel"]')) === 0, 8000).catch(async () => {
      await clickVisibleSelectorReal(ctx, '[data-testid="file-editor-ai-review-close"]').catch(() => false)
      await ctx.until(async () => (await domCount(ctx, '[data-testid="file-editor-ai-review-panel"]')) === 0, 8000)
    })
    await settle(ctx, 500)
  }
  await ctx.until(async () => (await domCount(ctx, '[data-testid="file-editor-quiet-marker"]')) > 0, 8000)
  await clickSelectorReal(ctx, '[data-testid="file-editor-quiet-marker"]')
  await ctx.until(async () => (await domCount(ctx, '[data-testid="file-editor-ai-review-panel"]')) > 0, 8000)
  await ctx.until(async () => (await domCount(ctx, '[data-testid="file-editor-ai-review-row"]')) === 6, 8000)
}

/** One injection leg against the 2nd checkbox, with full forensics. */
async function runLeg(ctx: Ctx, leg: 'coordinate' | 'trusted') {
  await openFreshChecklist(ctx)
  await settle(ctx, 400)
  const before = await pointForensics(ctx)
  const t0 = await nowT(ctx)
  let clicked = false
  if (leg === 'coordinate') {
    // clickVisibleSelectorReal's exact arithmetic (the visible-nth point),
    // then the same real click pipeline.
    if (!before.point) {
      clicked = false
    } else {
      await clickAt(ctx, before.point.x, before.point.y)
      clicked = true
    }
  } else {
    clicked = await ctx.js<boolean>(`(() => {
      const nodes = Array.from(document.querySelectorAll('[data-testid="file-editor-ai-review-check"]'))
      let seen = -1
      for (const node of nodes) {
        const r = node.getBoundingClientRect()
        const cs = window.getComputedStyle(node)
        if (!(r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden')) continue
        seen += 1
        if (seen < 1) continue
        node.click()
        return true
      }
      return false
    })()`)
  }
  // The fade-out is 300ms — settle past it before reading the outcome.
  await settle(ctx, 900)
  const t1 = await nowT(ctx)
  const after = await surfaceState(ctx, before.point?.x ?? null, before.point?.y ?? null)
  const events = await diagEventsBetween(ctx, t0, t1)
  const folded = after.reviewPanel === 0
  return { leg, clicked, before, after, events, folded }
}

export const CHECKLIST_COLLAPSE_DIAG: Scenario = {
  id: 'UEE-06-DIAG',
  title: '诊断：清单第二个勾选框点击折叠定责（坐标点击 vs 可信 DOM click，elementFromPoint + window 捕获层目标链取证）',
  unit: 'U14-DIAG',
  status: 'manual',
  async run(ctx) {
    const path = `${ctx.workspace}/fixtures/${FIXTURE_RULE_MD}`
    await openFileTab(ctx, path)
    await waitForFileTab(ctx, FIXTURE_RULE_MD)
    await waitFor(ctx, '[data-testid="markdown-file-editor"]')

    // The UEE-06 assembly: real engine applies the 6 whole-file edits, the
    // real records ride the injected event, the result card + quiet marker
    // render from production truth.
    const event = await applyAndInject(ctx, path, sixPlaceEdits(), { note: 'UEE-06-DIAG 六处注入' }) as { status?: string; changes?: unknown[] }
    ctx.check('UEE-06-DIAG 前置：applyAndInject applied × 6', event?.status === 'applied' && Array.isArray(event.changes) && event.changes.length === 6, { status: event?.status, count: event?.changes?.length })
    await ctx.until(async () => (await domCount(ctx, '[data-testid="file-editor-ai-result-card"]')) > 0)
    const wantQuiet6 = await translate(ctx, 'fileEditor.quiet.label', { count: 6 })
    await ctx.until(async () => (await domText(ctx, '[data-testid="file-editor-quiet-marker-label"]')) === wantQuiet6, 10000)
    ctx.check('UEE-06-DIAG 前置：结果卡 + 安静标记 6', true)

    // Arm the window-level capture instrumentation BEFORE any interaction:
    // record-only listeners (passive, capture) — they do not alter event
    // flow, so both legs run in this one session and the collapse-instant
    // target chain is available whichever leg folds (the task's step-3
    // instrumentation, armed up front).
    ctx.check('UEE-06-DIAG 步骤：挂 window 捕获层 instrumentation', await armInstrumentation(ctx), null)

    // ── Leg C: the REAL coordinate click (clickVisibleSelectorReal arithmetic) ──
    const legC = await runLeg(ctx, 'coordinate')
    await ctx.capture(legC.folded ? 'UEE-06-DIAG-coord-folded' : 'UEE-06-DIAG-coord-kept')
    ctx.evidence('UEE-06-DIAG-leg-coordinate', {
      folded: legC.folded,
      clicked: legC.clicked,
      before: legC.before,
      after: legC.after,
      events: legC.events,
    })
    ctx.check('UEE-06-DIAG：坐标点击已发出（nth=1 勾选框坐标非空）', legC.clicked && Boolean(legC.before.point), { point: legC.before.point })
    ctx.check('UEE-06-DIAG：坐标腿点击前 elementFromPoint 落在勾选框（点击点=读到的中心）', legC.before.fromPointIsCheckbox, { chain: legC.before.fromPointChain.slice(0, 3), inPanel: legC.before.fromPointInPanel })
    ctx.check('UEE-06-DIAG：坐标腿前后取证齐备（after 状态可读）', Boolean(legC.after) && (legC.after.reviewPanel > 0 || legC.after.quietMarker > 0), { panel: legC.after.reviewPanel, quiet: legC.after.quietMarker })

    // ── Leg T: the trusted DOM click (el.click() — no pointer events) ──────
    const legT = await runLeg(ctx, 'trusted')
    await ctx.capture(legT.folded ? 'UEE-06-DIAG-trusted-folded' : 'UEE-06-DIAG-trusted-kept')
    ctx.evidence('UEE-06-DIAG-leg-trusted', {
      folded: legT.folded,
      clicked: legT.clicked,
      before: legT.before,
      after: legT.after,
      events: legT.events.filter(e => e.type !== 'keydown'),
    })
    ctx.check('UEE-06-DIAG：可信 DOM click 已发出', legT.clicked, null)
    ctx.check('UEE-06-DIAG：可信腿前后取证齐备（after 状态可读）', Boolean(legT.after) && (legT.after.reviewPanel > 0 || legT.after.quietMarker > 0), { panel: legT.after.reviewPanel, quiet: legT.after.quietMarker })

    // ── Verdict ────────────────────────────────────────────────────────────
    const firstPointerdown = (leg: typeof legC) => leg.events.find(e => e.type === 'pointerdown') ?? null
    const coordPointerdown = firstPointerdown(legC)
    const verdict = !legC.folded && !legT.folded
      ? {
          liability: 'not-reproducible-in-harness',
          basis: '两腿均未折叠：当前 harness 装配下第二个勾选框点击不触发整面收起——首跑观察是脆弱序列/旧口径的瞬态，产品无缺陷证据。',
        }
      : legC.folded && !legT.folded
        ? {
            liability: 'harness-artifact-coordinate-drift',
            basis: `坐标点击折叠、可信 DOM click 不折叠 → 坐标漂移伪影（harness 伪影），产品无缺陷。pointerdown 实落点 inCard=${String(coordPointerdown?.inCard)}，目标链首环=${JSON.stringify(coordPointerdown?.chain?.[0] ?? null)}——实落点在面板外即证实漂移触发的是设计内「点外面收起」。`,
          }
        : {
            liability: legT.folded ? 'product-defect-suspect' : 'harness-artifact-partial',
            basis: `可信 DOM click ${legT.folded ? '同样折叠' : '未折叠'}${legT.folded ? ' → 产品缺陷嫌疑：el.click() 不产生 pointerdown，outside-pointerdown 保护与此无关，折叠必有其他通路（见 window 捕获层折叠瞬间的目标链与 defaultPrevented）' : ' → 坐标腿折叠但可信腿未折叠（见坐标腿 pointerdown 目标链）'}。`,
          }
    ctx.evidence('UEE-06-DIAG-verdict', {
      liability: verdict.liability,
      basis: verdict.basis,
      coordinateFolded: legC.folded,
      trustedFolded: legT.folded,
      coordinatePointerdown: coordPointerdown,
      trustedPointerdown: firstPointerdown(legT),
      note: '定责规则：坐标折叠+可信不折叠=harness 伪影（坐标漂移）；可信也折叠=产品缺陷嫌疑（附捕获层目标链）；两腿均不折叠=当前 harness 不可复现。',
    })
    ctx.check('UEE-06-DIAG：定责结论已产出', ['not-reproducible-in-harness', 'harness-artifact-coordinate-drift', 'product-defect-suspect', 'harness-artifact-partial'].includes(verdict.liability), verdict)
    // Instrumentation在场证明：坐标腿必须捕到 pointerdown（真实管线），
    // 可信腿必须捕到 click 且无任何 pointer 事件——el.click() 是脚本直发的
    // click（isTrusted=false，UA 事件才是 true），只发 click、不发
    // pointerdown/mousedown。这正是「可信 DOM click 绕开 outside-pointerdown
    // 保护」的机制本身：若该腿折叠，折叠只能来自 click 之后的 React 通路。
    const trustedClick = legT.events.find(e => e.type === 'click') ?? null
    const trustedPointer = legT.events.find(e => e.type === 'pointerdown' || e.type === 'mousedown') ?? null
    ctx.check('UEE-06-DIAG：坐标腿捕获到真实 pointerdown（instrumentation 在场）', Boolean(coordPointerdown && coordPointerdown.isTrusted), { coordinate: coordPointerdown ? { isTrusted: coordPointerdown.isTrusted, inCard: coordPointerdown.inCard } : null })
    ctx.check('UEE-06-DIAG：可信腿捕获 el.click() 的 click（无 pointer 事件路径）', Boolean(trustedClick) && !trustedPointer, { trusted: trustedClick ? { isTrusted: trustedClick.isTrusted, inCard: trustedClick.inCard } : null, pointerEvents: trustedPointer ? 1 : 0 })
  },
}

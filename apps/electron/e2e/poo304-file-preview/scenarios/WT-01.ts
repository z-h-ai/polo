/**
 * WT-01 (poo318-wt01-big-xlsx) — POO-318 真机探针场景：真实 27MB+ xlsx 在真
 * Electron 里走文字版的全部期间，主进程的其它 RPC 响应正常（无数秒停摆）。
 *
 * 文件来源：环境变量 `POO318_WT01_FILE` 指向仓库外的绝对路径（~ 会展开）。
 * 未设置 / 文件缺失 / 非 .xlsx / 未超 25 MiB 库上限（26,214,400 字节，不足
 * 以强制走文字版）时，场景记一条前置跳过检查后返回——默认全量运行保持绿，
 * 与 REALDOC 组同款纪律。大样例永不拷入仓库/fixtures。
 *
 * 落位：生产的 openFile 预览包含域是 homedir() ∪ os.tmpdir() ∪
 * session/workspace（`resolvePreviewableFilePath` 对 realpath 后的路径比较
 * ——macOS 上 /tmp realpath 成 /private/tmp，既不在 home 也不在每用户
 * os.tmpdir() 下，任意的 /tmp 环境变量路径会被生产边界如实拒为
 * outside-scope；REALDOC 能直开是因为归档目录在 ~/reports 下）。场景因此把
 * 环境变量指向的样例 HARD-LINK 进 harness 工作区的 fixtures 目录（同
 * inode、零内容拷贝；跨卷 EXDEV 时回退 copy），再对落位路径走完整生产
 * 链路。落位文件不进仓库/fixtures，随 `poo304-test-*` 工作区收尾删除，
 * /tmp 原件不动。
 *
 * 契约与 TEXT-01/REALDOC 同款（生产链路 browserArea.openFile → 生产 Main 侧
 * 预览范围判定 → 文件页签 → OfficeDocumentView）：
 * - >25MiB xlsx 在 OfficeDocumentView 挂载前就判进 text phase（sizeBytes 门
 *   先于任何读取），转换期间是 office-text-loading spinner，全程不应出现
 *   office-preview（MutationObserver 采样）；
 * - 文字版就绪 = notice + 「用默认应用打开」 + 正文非空；若 markitdown 对该
 *   合成文件失败（worker 回 {ok:false}），正文断言按实际 outcome 收窄为
 *   cannot-preview 状态面出现——探针段仍然有效，最终 outcome 如实记进 JSON。
 *
 * 探针段（本场景的核心，POO-318 验收）：从打开页签开始到文字版就绪（或
 * cannot-preview / office 终态）为止，探针循环在 HOST renderer 内以
 * ~25ms 间隔调用一个便宜的 electronAPI 查询（fixture-stub `getAppTheme`：
 * 无副作用、不依赖会话状态，每次调用都是 renderer→main→renderer 的真实
 * IPC 往返，由主进程事件循环受理——markitdown-js 的同步 xlsx 解析段阻塞的
 * 正是这条循环）。修复前 27.84MiB 同步转换阻塞主循环 ~3.45s，探针必采到
 * ≥3s 样本；修复后转换在 worker 线程里，主循环不应有任何多秒停摆。断言：
 * 单次往返 max < 1000ms（给足余量又仍有判别力）。采样循环自判终态并结束，
 * harness 侧没有并发的等待轮询，轮询开销不会混进样本。
 *
 * 同时：转换总耗时入证据（不设上限断言——20s 预算由单元测试管）；console
 * 0 error 纪律照旧（文字版/cannot-preview 分支都不产生 renderer console
 * error——抽取失败走关闭状态集，reason 只落主进程日志）。
 *
 * 证据：全景 + 内容区特写各一张 PNG + .capture.json；rpcProbe
 * （samples/maxMs/avgMs/p95Ms/channel + interval/duration）、最终 outcome、
 * bodyChars、转换耗时与页签镜像记入场景 JSON（字段名对齐 REALDOC 的 diag
 * 风格）。
 */
import { copyFileSync, linkSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Scenario, ScenarioContext } from './types'
import { harness, closeAllTabs, until } from './helpers'

/** react-xlsx 的 25 MiB 拒绝阈值——超过它的 xlsx 不经任何渲染尝试，直接落
 * 文字版（OfficeDocumentView 在挂载前按 sizeBytes 判 text phase）。 */
const OFFICE_XLSX_LIBRARY_MAX_BYTES = 26_214_400

/** 探针通道：fixture-stub 的 getAppTheme——版本/主题查询类，无副作用、不依赖
 * 会话状态；preload 把它编译成 `ipcRenderer.invoke('fixture-stub', name)`，
 * 由 harness main 的事件循环受理。 */
const PROBE_CHANNEL = 'getAppTheme'
/** 探针采样间隔与总期限（转换 20s 预算超时会 terminate → cannot-preview，
 * 探针在真机上远早于期限自判终态结束）。 */
const PROBE_INTERVAL_MS = 25
const PROBE_DEADLINE_MS = 90_000
/** POO-318 断言阈值：修复前 27.84MiB 同步阻塞 ~3.45s 必然采到 ≥3s 样本；
 * 1000ms 给足余量又仍有判别力。 */
const PROBE_MAX_MS_LIMIT = 1000

/** The WT-01 sample file from the environment (~ expanded); null when absent/invalid. */
function wt01File(): string | null {
  const raw = process.env.POO318_WT01_FILE?.trim()
  if (!raw) return null
  const expanded = raw === '~' || raw.startsWith('~/') ? join(homedir(), raw.slice(1)) : raw
  try {
    return statSync(expanded).isFile() ? expanded : null
  } catch {
    return null
  }
}

/**
 * Stage the env-pointed sample INTO the harness workspace's fixtures dir —
 * the production preview containment (homedir() ∪ os.tmpdir() ∪
 * session/workspace, judged on the REALPATHED file) rejects arbitrary /tmp
 * spellings on macOS (realpath → /private/tmp), so the scenario opens the
 * staged path through the unmodified production chain instead. Hard-link
 * first — SAME bytes, zero copy — falling back to a copy across devices
 * (EXDEV). Nothing enters the repo/fixtures; the staged file dies with the
 * `poo304-test-*` workspace teardown and the original is never touched.
 */
function stageSampleIntoWorkspace(ctx: ScenarioContext, source: string): { stagedPath: string; stagedVia: 'hardlink' | 'copy' } {
  const fixturesDir = join(ctx.workspace, 'fixtures')
  mkdirSync(fixturesDir, { recursive: true })
  const stagedPath = join(fixturesDir, 'wt01-big-xlsx.xlsx')
  rmSync(stagedPath, { force: true })
  try {
    linkSync(source, stagedPath)
    return { stagedPath, stagedVia: 'hardlink' }
  } catch {
    copyFileSync(source, stagedPath)
    return { stagedPath, stagedVia: 'copy' }
  }
}

/** The probe's RPC round-trip summary — field names follow the REALDOC diag
 * style (flat numbers beside the channel identity). */
interface RpcProbe {
  samples: number
  maxMs: number
  avgMs: number
  p95Ms: number
  channel: string
  intervalMs: number
  durationMs: number
}

/** What the renderer-side probe loop reports when it stops sampling. */
interface Wt01Probe {
  outcome: 'text' | 'cannot-preview' | 'office' | 'timeout'
  bodyChars: number
  fallback: { notice: boolean; openExternal: boolean } | null
  rpcProbe: RpcProbe
}

/**
 * The probe loop, evaluated ONCE inside the host renderer: every iteration
 * measures one full renderer→main→renderer round trip of the cheap query
 * channel, then checks the file-tab DOM for a TERMINAL outcome (the text
 * version with a non-empty body, the cannot-preview face, or a settled
 * office render — the terminal shapes mirror REALDOC's awaitRealDocOutcome).
 * The loop IS the wait: no harness-side polling runs concurrently, so none of
 * the harness's own scheduling can leak into the samples.
 */
const WT01_PROBE_EXPRESSION = `(async () => {
  const channel = ${JSON.stringify(PROBE_CHANNEL)}
  const intervalMs = ${PROBE_INTERVAL_MS}
  const deadlineMs = ${PROBE_DEADLINE_MS}
  const samples = []
  const started = performance.now()
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const terminal = () => {
    const body = document.querySelector('[data-testid="office-text-version-body"]')
    if (body && (body.textContent ?? '').length > 0) {
      return {
        outcome: 'text',
        bodyChars: body.textContent.length,
        fallback: {
          notice: Boolean(document.querySelector('[data-testid="office-text-version-notice"]')),
          openExternal: Boolean(document.querySelector('[data-testid="office-text-version-open-external"]')),
        },
      }
    }
    if (document.querySelector('[data-testid="browser-area-file-office-cannot-preview"]')) {
      return { outcome: 'cannot-preview', bodyChars: 0, fallback: null }
    }
    const preview = document.querySelector('[data-testid="office-preview"]')
    if (preview && !document.querySelector('[data-testid="office-preview-pending"]')) {
      const root = document.querySelector('[data-testid="office-docx-content"], [data-testid="office-xlsx-content"], [data-testid="office-pptx-content"]')
      const xlsxSettled = preview.getAttribute('data-office-kind') !== 'xlsx'
        || (!document.querySelector('[data-testid="office-xlsx-engine-pending"]') && !document.querySelector('[data-testid="office-xlsx-pending"]'))
      if (root && root.childElementCount > 0 && xlsxSettled) return { outcome: 'office', bodyChars: 0, fallback: null }
    }
    return null
  }
  const summarize = () => {
    const sorted = [...samples].sort((a, b) => a - b)
    const avg = samples.length > 0 ? samples.reduce((sum, v) => sum + v, 0) / samples.length : 0
    return {
      samples: samples.length,
      maxMs: samples.length > 0 ? sorted[sorted.length - 1] : 0,
      avgMs: avg,
      p95Ms: samples.length > 0 ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] : 0,
      channel,
      intervalMs,
      durationMs: performance.now() - started,
    }
  }
  while (performance.now() - started < deadlineMs) {
    const t0 = performance.now()
    // A refused answer still measured a full main-loop round trip — record it.
    try { await window.electronAPI[channel]() } catch {}
    samples.push(performance.now() - t0)
    const term = terminal()
    if (term) return { outcome: term.outcome, bodyChars: term.bodyChars, fallback: term.fallback, rpcProbe: summarize() }
    const spent = performance.now() - t0
    if (spent < intervalMs) await sleep(intervalMs - spent)
  }
  return { outcome: 'timeout', bodyChars: 0, fallback: null, rpcProbe: summarize() }
})()`

/** The content region each outcome's close-up crops to (REALDOC's mapping). */
function contentSelector(outcome: Wt01Probe['outcome']): string {
  if (outcome === 'office') return '[data-testid="office-preview-scroll"]'
  if (outcome === 'text') return '[data-testid="office-text-version"]'
  return '[data-testid="browser-area-file-office-cannot-preview"]'
}

export const wt01: Scenario = {
  id: 'poo318-wt01-big-xlsx',
  title: 'POO-318 WT-01 真机探针（POO318_WT01_FILE）：真实 27MB+ xlsx 走文字版期间主进程其它 RPC 无数秒停摆（单次往返 max < 1000ms）',
  unit: 'walkthrough',
  status: 'implemented',
  async run(ctx) {
    const path = wt01File()
    const sizeBytes = path != null ? (statSync(path).size) : null
    const valid = path != null
      && /\.xlsx$/i.test(path)
      && typeof sizeBytes === 'number'
      && sizeBytes > OFFICE_XLSX_LIBRARY_MAX_BYTES
    if (!valid) {
      ctx.check('前置：未设置 POO318_WT01_FILE（或文件缺失/非 .xlsx/未超 25MiB 库上限）→ 跳过（默认全量运行不含真机大样例）', true, {
        file: path,
        sizeBytes,
        libraryCapBytes: OFFICE_XLSX_LIBRARY_MAX_BYTES,
      })
      return
    }
    ctx.check('前置：POO318_WT01_FILE 大样例在位（.xlsx，>25MiB 库上限必走文字版）', true, {
      path,
      sizeBytes,
      libraryCapBytes: OFFICE_XLSX_LIBRARY_MAX_BYTES,
    })
    // 落位进预览域（见 stageSampleIntoWorkspace）：生产 openFile 对落位路径
    // 走完整判定；stagedVia=hardlink 时与原件同 inode，零内容拷贝。
    const { stagedPath, stagedVia } = stageSampleIntoWorkspace(ctx, path)
    ctx.check(`大样例已落位 harness 工作区（${stagedVia}，内容不进仓库/fixtures）`,
      statSync(stagedPath).size === sizeBytes, { sourcePath: path, stagedPath, stagedVia, sizeBytes })

    const { hostJs, state } = harness(ctx.host)
    // The watch must arm on a CLEAN slate: a previous scenario's office
    // preview may still be mounted while its teardown broadcast is in flight
    // (TEXT-01's discipline — "office-preview never appeared" becomes a
    // whole-run fact, not a sampling artifact).
    await until(async () => !(await hostJs<boolean>(`Boolean(document.querySelector('[data-testid="office-preview"]'))`)), 15000)
    await hostJs('window.__harness.watchOfficePreview()')

    const opened = await hostJs<{ status?: string; tabId?: string }>(`window.__harness.openFile({ path: ${JSON.stringify(stagedPath)} })`)
    ctx.check('browserArea.openFile 返回 opened（落位路径过生产预览范围判定）', opened?.status === 'opened', opened)

    // 探针段：开页签 → 终态为止的独立采样循环（见 WT01_PROBE_EXPRESSION）。
    const probeStartedAt = Date.now()
    const probe = await hostJs<Wt01Probe>(WT01_PROBE_EXPRESSION)
    const probeElapsedMs = Date.now() - probeStartedAt
    ctx.check(`探针循环按终态结束（outcome=${probe.outcome}，采样 ${probe.rpcProbe.durationMs.toFixed(0)}ms）`,
      probe.outcome !== 'timeout', { outcome: probe.outcome, elapsedMs: probeElapsedMs })

    // 核心断言（POO-318 验收）：转换期间主进程其它 RPC 无数秒停摆。
    ctx.check(`主进程 RPC 探针：单次往返 max < ${PROBE_MAX_MS_LIMIT}ms（修复前 27.84MiB 同步阻塞 ~3.45s 必采到 ≥3s 样本）`,
      probe.rpcProbe.maxMs < PROBE_MAX_MS_LIMIT, probe.rpcProbe)
    ctx.check(`主进程 RPC 探针：样本量充分（≥20 @ ~${PROBE_INTERVAL_MS}ms 间隔，转换全程被覆盖）`,
      probe.rpcProbe.samples >= 20, { samples: probe.rpcProbe.samples })
    ctx.check(`转换总耗时入证据（不设上限断言；20s 预算由单元测试管）：${(probe.rpcProbe.durationMs / 1000).toFixed(2)}s`,
      true, { conversionMs: probe.rpcProbe.durationMs, probeElapsedMs })

    if (probe.outcome === 'text') {
      ctx.check('文字版正文非空（有效结果）', probe.bodyChars > 0, { bodyChars: probe.bodyChars })
      ctx.check('文字版带提示条与「用默认应用打开」', Boolean(probe.fallback?.notice) && Boolean(probe.fallback?.openExternal), probe.fallback)
      // >25MiB xlsx 不经任何渲染尝试——office-preview 全程未出现。
      ctx.check('office-preview 全程未出现（MutationObserver 采样）', !(await hostJs<boolean>('window.__harness.officePreviewSeen()')))
    } else if (probe.outcome === 'cannot-preview') {
      // markitdown 对该合成文件失败时的有效结果——探针段仍然有效，outcome
      // 如实入证据；正文断言收窄为状态面出现（上面已按终态结束判定）。
      ctx.check('cannot-preview 状态面出现（markitdown 对该合成文件失败时的有效结果）', true, { bodyChars: probe.bodyChars })
    } else if (probe.outcome === 'office') {
      // 34MiB 应必走文字版：mirror sizeBytes 门先于任何读取判 text phase。
      ctx.check('未预期：>25MiB xlsx 走了 office 渲染（sizeBytes 门失效？）——探针数字仍有效', false, { outcome: probe.outcome })
    }

    const mirrorTab = (await state()).tabs.find(tab => tab.url === stagedPath)
    ctx.check('mirror 页签携带 >25MiB 的 sizeBytes（文字版门的事实来源）',
      typeof mirrorTab?.sizeBytes === 'number' && mirrorTab.sizeBytes > OFFICE_XLSX_LIBRARY_MAX_BYTES,
      { sizeBytes: mirrorTab?.sizeBytes ?? null, url: mirrorTab?.url ?? null })

    // console 纪律：文字版/cannot-preview 分支都不产生 renderer console
    // error（抽取失败走关闭状态集，reason 只落主进程日志）。
    const consoleErrors = ctx.consoleErrors()
    ctx.check('控制台 0 error（production 面）', consoleErrors.length === 0, {
      count: consoleErrors.length,
      messages: consoleErrors.map(e => e.message.slice(0, 200)),
    })
    const guests = ctx.guestConsoleErrors()
    ctx.check('guest 页控制台 0 error', guests.length === 0, { count: guests.length })

    const full = await ctx.capture('WT-01-big-xlsx-full', 'host')
    const region = await ctx.captureRegion('WT-01-big-xlsx-content', contentSelector(probe.outcome))
    ctx.check('全景截图', Boolean(full), { full })
    ctx.check('内容区特写', Boolean(region), { region })

    const tabs = (await state()).tabs.map(tab => ({
      kind: tab.kind,
      role: tab.role,
      title: tab.title,
      sizeBytes: tab.sizeBytes ?? null,
      file: tab.file,
    }))
    await ctx.evidence('WT-01', {
      id: 'poo318-wt01-big-xlsx',
      sourcePath: path,
      stagedPath,
      stagedVia,
      sizeBytes,
      libraryCapBytes: OFFICE_XLSX_LIBRARY_MAX_BYTES,
      outcome: probe.outcome,
      bodyChars: probe.bodyChars,
      fallback: probe.fallback,
      rpcProbe: probe.rpcProbe,
      probeMaxMsLimit: PROBE_MAX_MS_LIMIT,
      probeIntervalMs: PROBE_INTERVAL_MS,
      opened,
      consoleErrors,
      guestConsoleErrors: guests,
      tabs,
      captures: { full, region },
    })
    await closeAllTabs(ctx)
  },
}

#!/usr/bin/env bun
/**
 * POO-544 — 用户 Chrome 遗留验收页清理：列出/关闭 polo 验收桌面登录确认页标签。
 *
 * 背景：POO-544 之前，验收 journey 点登录卡「浏览器登录」会把 polo-admin
 * /desktop-login?flow=… 页经 shell.openExternal 真开进系统默认浏览器（用户的
 * Google Chrome）且无人关闭。本工具清理这些存量遗留页；新验收实例已由 launch
 * wrapper 拦成「录制不真开」（记录在实例 run/open-external.jsonl），不再产生新遗留页。
 *
 * 用法：
 *   bun scripts/close-acceptance-chrome-tabs.ts            # 默认 dry-run：只列出匹配标签页，不关闭
 *   bun scripts/close-acceptance-chrome-tabs.ts --close    # 显式关闭匹配标签页（关前重读 URL 复验）
 *
 * 匹配器（matchesAcceptanceTab）：URL 主机名精确等于 staging.admin.z-h-ai.com（裸域、
 * 其他子域、生产 admin 与后缀伪装域都不匹配——只关 staging 验收遗留页）且 pathname
 * 以 /desktop-login 开头且带非空 flow 参数；解析失败不匹配。
 *
 * 输出 JSON：{ mode, chrome_running, matches: [{window, tab, url, title, closed?}] }。
 * 退出码：dry-run 恒 0；--close 有任何一条没关成（复验不匹配/关闭失败）→ 1。
 * Chrome 未运行（用户日常 Chrome；journey 起的 headless 实例不算）→
 * {"chrome_running":false,"matches":[]} 退出 0。
 * 首次运行 macOS 可能弹「自动化」授权框（允许终端控制 Google Chrome），授权后重跑。
 */

import { spawnSync } from 'node:child_process'

// ------------------------------------------------------------------ 匹配器（纯函数，单测覆盖）

/**
 * 是否是验收遗留的桌面登录确认页：host 精确等于 staging.admin.z-h-ai.com（审查收窄——
 * 裸域、其他子域、生产 admin 与后缀伪装域都不匹配，工具只关 staging 验收遗留页），
 * pathname 以 /desktop-login 开头、带非空 flow 参数。URL 解析失败返回 false。
 */
export function matchesAcceptanceTab(url: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  if (parsed.hostname.toLowerCase() !== 'staging.admin.z-h-ai.com') return false
  if (!parsed.pathname.startsWith('/desktop-login')) return false
  if (!parsed.searchParams.get('flow')) return false
  return true
}

/** 关闭项：窗口/标签下标（osascript 的 1 起下标）与页面信息；--close 时附 closed 结果。 */
export interface AcceptanceTabMatch {
  window: number
  tab: number
  url: string
  title: string
  closed?: boolean
  /** closed=false 时的一句话原因（复验不匹配 / 关闭失败）。 */
  note?: string
}

/**
 * 关闭顺序：窗口/标签下标大的先关——关掉高下标的标签不会移动低下标标签的位次，
 * 关掉整窗（最后一个标签）也不会影响编号更小的窗口。
 */
export function closeOrder(matches: AcceptanceTabMatch[]): AcceptanceTabMatch[] {
  return [...matches].sort((a, b) => (b.window - a.window) || (b.tab - a.tab))
}

/**
 * 退出码：--close 时有任何 closed=false（复验不匹配 / osascript 关闭失败）→ 1，
 * 全部关成（或本就无匹配项）→ 0；dry-run 无论结果恒 0（只列出，不算失败）。
 */
export function closeExitCode(results: AcceptanceTabMatch[], mode: 'dry-run' | 'close'): number {
  if (mode !== 'close') return 0
  return results.some((entry) => entry.closed !== true) ? 1 : 0
}

// ------------------------------------------------------------------ osascript（JXA）

/** 列 Google Chrome 全部窗口/标签的 index/url/title（JSON 数组字符串）。 */
const JXA_LIST_SOURCE = `(() => {
  const chrome = Application('Google Chrome');
  const out = [];
  const windows = chrome.windows;
  for (let w = 0; w < windows.length; w++) {
    const tabs = windows[w].tabs;
    for (let t = 0; t < tabs.length; t++) {
      out.push({ window: w + 1, tab: t + 1, url: String(tabs[t].url()), title: String(tabs[t].title()) });
    }
  }
  return JSON.stringify(out);
})()`

interface OsaResult { ok: boolean; stdout: string; stderrTail: string }

function runOsaScript(source: string): OsaResult {
  const result = spawnSync('osascript', ['-l', 'JavaScript', '-e', source], { encoding: 'utf8', timeout: 30000 })
  if (result.error) return { ok: false, stdout: '', stderrTail: String(result.error) }
  return {
    ok: result.status === 0,
    stdout: (result.stdout ?? '').trim(),
    stderrTail: (result.stderr ?? '').trim().slice(0, 300),
  }
}

/**
 * ps 命令行行是否是「用户日常 Chrome」的主二进制进程（reviewer 配方）：
 * 只认 argv[0] 锚定主二进制 `Google Chrome.app/Contents/MacOS/Google Chrome`（后面是
 * 空白或行尾）——chrome_crashpad_handler（Contents/Library 下，不带 headless 标志）、
 * Helper 子进程（argv[0] 是 `…MacOS/Google Chrome Helper`）、以及只是提到 "Google
 * Chrome" 字样的无关进程（awk/zsh 等）都不算；主二进制再排除 --headless 与
 * --user-data-dir=（journey 的一次性 profile 实例）。
 */
export function isUserChromeCommandLine(line: string): boolean {
  const match = /^.*?Google Chrome\.app\/Contents\/MacOS\/Google Chrome(?:\s+(.*))?$/.exec(line.trim())
  if (!match) return false
  const args = match[1] ?? ''
  return !args.startsWith('Helper') && !/--headless/.test(args) && !/--user-data-dir=/.test(args)
}

/** 用户日常 Chrome 是否在运行。 */
function chromeRunning(): boolean {
  const result = spawnSync('ps', ['-axo', 'command='], { encoding: 'utf8' })
  for (const line of (result.stdout ?? '').split('\n')) {
    if (isUserChromeCommandLine(line)) return true
  }
  return false
}

/** 关前复验：重读指定窗口/标签的 URL；读不到（下标失效/窗口已关）返回 null。 */
function readTabUrl(window: number, tab: number): string | null {
  const source = `(() => { try { return JSON.stringify({ url: String(Application('Google Chrome').windows[${window - 1}].tabs[${tab - 1}].url()) }) } catch (e) { return 'null' } })()`
  const result = runOsaScript(source)
  if (!result.ok) return null
  try {
    const parsed = JSON.parse(result.stdout) as { url?: string } | null
    return parsed && typeof parsed.url === 'string' ? parsed.url : null
  } catch {
    return null
  }
}

/** 关闭指定窗口/标签；返回是否成功。 */
function closeTab(window: number, tab: number): boolean {
  const source = `(() => { try { Application('Google Chrome').windows[${window - 1}].tabs[${tab - 1}].close(); return 'ok' } catch (e) { return 'error' } })()`
  const result = runOsaScript(source)
  return result.ok && result.stdout === 'ok'
}

// ------------------------------------------------------------------ CLI 入口

function main(): void {
  const close = process.argv.slice(2).includes('--close')
  const mode = close ? 'close' : 'dry-run'

  // Chrome 没运行就没有遗留页可清理，友好退出。
  if (!chromeRunning()) {
    console.log(JSON.stringify({ mode, chrome_running: false, matches: [] }))
    process.exitCode = 0
    return
  }

  const listed = runOsaScript(JXA_LIST_SOURCE)
  if (!listed.ok) {
    const error = `osascript 列标签页失败：${listed.stderrTail || '(无 stderr)'}（首次运行需在系统设置授权自动化控制 Google Chrome）`
    console.error(`[close-acceptance-chrome-tabs] ${error}`)
    console.log(JSON.stringify({ mode, chrome_running: true, matches: [], error }))
    process.exitCode = 1
    return
  }
  let tabs: AcceptanceTabMatch[] = []
  try {
    tabs = JSON.parse(listed.stdout) as AcceptanceTabMatch[]
  } catch {
    const error = `osascript 输出不是合法 JSON，无法解析标签清单（stdout 前 200 字符：${listed.stdout.slice(0, 200)}）`
    console.error(`[close-acceptance-chrome-tabs] ${error}`)
    console.log(JSON.stringify({ mode, chrome_running: true, matches: [], error }))
    process.exitCode = 1
    return
  }

  const matches = tabs.filter((entry) => matchesAcceptanceTab(entry.url))
  if (!close) {
    console.log(JSON.stringify({ mode, chrome_running: true, matches }))
    process.exitCode = 0
    return
  }

  // --close：按窗口/标签下标降序逐条关闭，关前重读 URL 复验匹配（不匹配就不关——
  // 下标可能已被此前的关闭移动，或页面已导航走）。
  const results: AcceptanceTabMatch[] = []
  for (const target of closeOrder(matches)) {
    const currentUrl = readTabUrl(target.window, target.tab)
    if (currentUrl === null || !matchesAcceptanceTab(currentUrl)) {
      results.push({ ...target, closed: false, note: '复验不匹配（下标失效或页面已不是验收页），未关闭' })
      continue
    }
    const closed = closeTab(target.window, target.tab)
    results.push(closed ? { ...target, closed: true } : { ...target, closed: false, note: 'osascript 关闭失败' })
  }
  console.log(JSON.stringify({ mode, chrome_running: true, matches: results }))
  // --close 有任何一条没关成（复验不匹配 / 关闭失败）→ 退出码 1；dry-run 恒 0。
  process.exitCode = closeExitCode(results, mode)
}

if (import.meta.main) main()

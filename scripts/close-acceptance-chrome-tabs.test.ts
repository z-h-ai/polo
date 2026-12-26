// POO-544：close-acceptance-chrome-tabs.ts 匹配器的形状钉子——验收遗留页
// （staging.admin.z-h-ai.com 精确域 + /desktop-login 路径 + flow 参数）正反例、
// 关闭顺序与 --close 退出码。
// 不真跑 osascript / 不碰本机 Chrome：只测纯函数。

import { describe, expect, it } from 'bun:test'

import { closeExitCode, closeOrder, isUserChromeCommandLine, matchesAcceptanceTab, type AcceptanceTabMatch } from './close-acceptance-chrome-tabs'

describe('matchesAcceptanceTab（验收遗留页匹配器）', () => {
  it('正例：staging 的 /desktop-login?flow=…', () => {
    expect(matchesAcceptanceTab('https://staging.admin.z-h-ai.com/desktop-login?flow=x')).toBe(true)
  })

  it('正例：带端口、http、路径子段与额外参数都不误杀', () => {
    expect(matchesAcceptanceTab('https://staging.admin.z-h-ai.com:8443/desktop-login?flow=x')).toBe(true)
    expect(matchesAcceptanceTab('http://staging.admin.z-h-ai.com/desktop-login/step?flow=x')).toBe(true)
    expect(matchesAcceptanceTab('https://staging.admin.z-h-ai.com/desktop-login?flow=x&lang=zh')).toBe(true)
  })

  it('反例：同源但无 flow 参数 / flow 为空', () => {
    expect(matchesAcceptanceTab('https://staging.admin.z-h-ai.com/desktop-login')).toBe(false)
    expect(matchesAcceptanceTab('https://staging.admin.z-h-ai.com/desktop-login?flow=')).toBe(false)
  })

  it('反例：裸域、其他子域、生产 admin（匹配器只认 staging.admin，只关验收遗留页）', () => {
    expect(matchesAcceptanceTab('https://z-h-ai.com/desktop-login?flow=x')).toBe(false)
    expect(matchesAcceptanceTab('https://admin.z-h-ai.com/desktop-login?flow=x')).toBe(false)
    expect(matchesAcceptanceTab('https://polo-admin.z-h-ai.com/desktop-login?flow=x')).toBe(false)
  })

  it('反例：他域 /desktop-login（含 z-h-ai.com 后缀伪装域）', () => {
    expect(matchesAcceptanceTab('https://evil.example.com/desktop-login?flow=x')).toBe(false)
    expect(matchesAcceptanceTab('https://evilz-h-ai.com/desktop-login?flow=x')).toBe(false)
    expect(matchesAcceptanceTab('https://z-h-ai.com.evil.example.com/desktop-login?flow=x')).toBe(false)
  })

  it('反例：非 desktop-login 路径（首页、其他带 flow 的页）', () => {
    expect(matchesAcceptanceTab('https://staging.admin.z-h-ai.com/?flow=x')).toBe(false)
    expect(matchesAcceptanceTab('https://staging.admin.z-h-ai.com/some/page?flow=x')).toBe(false)
  })

  it('反例：解析失败与非字符串形态', () => {
    expect(matchesAcceptanceTab('不是 URL 的一段话')).toBe(false)
    expect(matchesAcceptanceTab('')).toBe(false)
  })
})

describe('closeOrder（--close 的关闭顺序）', () => {
  it('窗口/标签下标大的先关（关高不动低）', () => {
    const matches: AcceptanceTabMatch[] = [
      { window: 1, tab: 2, url: 'https://staging.admin.z-h-ai.com/desktop-login?flow=1', title: 'a' },
      { window: 3, tab: 1, url: 'https://staging.admin.z-h-ai.com/desktop-login?flow=2', title: 'b' },
      { window: 2, tab: 5, url: 'https://staging.admin.z-h-ai.com/desktop-login?flow=3', title: 'c' },
    ]
    expect(closeOrder(matches).map((m) => [m.window, m.tab])).toEqual([[3, 1], [2, 5], [1, 2]])
  })

  it('不改动原数组（返回副本）', () => {
    const matches: AcceptanceTabMatch[] = [
      { window: 1, tab: 3, url: 'https://staging.admin.z-h-ai.com/desktop-login?flow=1', title: 'a' },
      { window: 1, tab: 1, url: 'https://staging.admin.z-h-ai.com/desktop-login?flow=2', title: 'b' },
    ]
    closeOrder(matches)
    expect(matches.map((m) => m.tab)).toEqual([3, 1])
  })
})

describe('isUserChromeCommandLine（chromeRunning 的主二进制判定）', () => {
  const BIN = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

  it('正例：真 GUI 主进程（裸起 / 带常规参数）算', () => {
    expect(isUserChromeCommandLine(BIN)).toBe(true)
    expect(isUserChromeCommandLine(`${BIN} --restore-last-session`)).toBe(true)
  })

  it('反例：chrome_crashpad_handler 不算（argv[0] 不是主二进制，且不带 headless 标志也不蒙混）', () => {
    expect(
      isUserChromeCommandLine(
        '/Applications/Google Chrome.app/Contents/Library/chrome_crashpad_handler --database=/Users/x/Library/Application Support/Google/Crashpad',
      ),
    ).toBe(false)
  })

  it('反例：Helper 子进程不算（argv[0] 是 …MacOS/Google Chrome Helper）', () => {
    expect(isUserChromeCommandLine(`${BIN} Helper (Renderer) --type=renderer`)).toBe(false)
  })

  it('反例：journey 的 headless / 一次性 profile 实例不算', () => {
    expect(isUserChromeCommandLine(`${BIN} --headless=new --user-data-dir=/tmp/browser-login-real-chrome-x about:blank`)).toBe(false)
    expect(isUserChromeCommandLine(`${BIN} --user-data-dir=/tmp/browser-login-real-chrome-x about:blank`)).toBe(false)
  })

  it('反例：只是提到 Google Chrome 字样的无关进程不算', () => {
    expect(isUserChromeCommandLine(`awk '/Google Chrome/ {print}' notes.md`)).toBe(false)
    expect(isUserChromeCommandLine(`vim "/Applications/Google Chrome.app/README"`)).toBe(false)
  })
})

describe('closeExitCode（--close 退出码）', () => {
  const match = (closed?: boolean, note?: string): AcceptanceTabMatch => ({
    window: 1,
    tab: 1,
    url: 'https://staging.admin.z-h-ai.com/desktop-login?flow=1',
    title: 'a',
    ...(closed !== undefined ? { closed } : {}),
    ...(note ? { note } : {}),
  })

  it('dry-run 恒 0（无论结果形态）', () => {
    expect(closeExitCode([], 'dry-run')).toBe(0)
    expect(closeExitCode([match()], 'dry-run')).toBe(0)
    expect(closeExitCode([match(false, '复验不匹配')], 'dry-run')).toBe(0)
  })

  it('--close：全部关成（含无匹配项）→ 0；有任何 closed=false → 1', () => {
    expect(closeExitCode([], 'close')).toBe(0)
    expect(closeExitCode([match(true), match(true)], 'close')).toBe(0)
    expect(closeExitCode([match(true), match(false, 'osascript 关闭失败')], 'close')).toBe(1)
  })
})

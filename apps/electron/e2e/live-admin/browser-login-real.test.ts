// POO-430：browser-login-real.ts 纯函数的形状钉子——剪贴板 authorizeUrl 校验
// （同源 + /desktop-login 路径 + flow 参数）与 consent 账号标签的处置（末四位断言；
// 默认「非空即放行」，--strict-account-label 恢复严格断言）。
// POO-544 补 open-external 录制断言的纯逻辑：readOpenExternalRecords 解析、
// approve 记录匹配、deny 恰 1 条收尾断言。
// POO-547 补 browser.json 证据组装（入口起的 Chrome for Testing 与关闭回执）的形状钉。
// 不起实例、不开浏览器：只测 journey 用来决策的纯函数。

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'bun:test'

import { readOpenExternalRecords } from './launch.ts'
import {
  accountLabelMatchesIdentifier,
  acceptanceBrowserStartOptions,
  buildBrowserEvidence,
  checkDenyOpenExternalRecord,
  clipboardAuthorizeUrl,
  decideAccountLabel,
  openExternalRecorded,
} from './browser-login-real.ts'

const STAGING_ORIGIN = 'https://staging.admin.z-h-ai.com'

describe('clipboardAuthorizeUrl（剪贴板 authorizeUrl 识别）', () => {
  it('认同源 /desktop-login 且带 flow 参数的链接', () => {
    const url = `${STAGING_ORIGIN}/desktop-login?flow=f_abc123&lang=zh`
    expect(clipboardAuthorizeUrl(url, STAGING_ORIGIN)).toBe(url)
  })

  it('路径前缀匹配即可（authorize 路径变化不误杀）', () => {
    expect(clipboardAuthorizeUrl(`${STAGING_ORIGIN}/desktop-login/sub?flow=f1`, STAGING_ORIGIN)).toBe(
      `${STAGING_ORIGIN}/desktop-login/sub?flow=f1`,
    )
  })

  it('拒异源链接（防把确认点去别的部署）', () => {
    expect(clipboardAuthorizeUrl('https://evil.example.com/desktop-login?flow=f1', STAGING_ORIGIN)).toBeNull()
  })

  it('拒同源但无 flow 参数 / 无路径的链接', () => {
    expect(clipboardAuthorizeUrl(`${STAGING_ORIGIN}/?flow=f1`, STAGING_ORIGIN)).toBeNull()
    expect(clipboardAuthorizeUrl(`${STAGING_ORIGIN}/desktop-login`, STAGING_ORIGIN)).toBeNull()
    expect(clipboardAuthorizeUrl(`${STAGING_ORIGIN}/desktop-login?flow=`, STAGING_ORIGIN)).toBeNull()
  })

  it('拒非 http(s) 与非 URL 文本、空串', () => {
    expect(clipboardAuthorizeUrl('ftp://x/desktop-login?flow=f1', STAGING_ORIGIN)).toBeNull()
    expect(clipboardAuthorizeUrl('随便一段话', STAGING_ORIGIN)).toBeNull()
    expect(clipboardAuthorizeUrl('', STAGING_ORIGIN)).toBeNull()
  })

  it('容忍首尾空白（pbpaste 常带换行）', () => {
    const url = `${STAGING_ORIGIN}/desktop-login?flow=f_abc123`
    expect(clipboardAuthorizeUrl(`  ${url}\n`, STAGING_ORIGIN)).toBe(url)
  })

  it('端口与协议参与 origin 比较', () => {
    expect(clipboardAuthorizeUrl('http://127.0.0.1:3000/desktop-login?flow=f1', 'http://127.0.0.1:3000')).toBe(
      'http://127.0.0.1:3000/desktop-login?flow=f1',
    )
    expect(clipboardAuthorizeUrl('http://127.0.0.1:3000/desktop-login?flow=f1', 'http://127.0.0.1:3001')).toBeNull()
  })
})

describe('accountLabelMatchesIdentifier（consent 账号标签末四位断言）', () => {
  it('打码手机号 +86****5678 与 E.164 identifier 末四位一致', () => {
    expect(accountLabelMatchesIdentifier('+86****5678', '+8613800005678')).toBe(true)
  })

  it('displayName 与手机号末四位不一致时报否', () => {
    expect(accountLabelMatchesIdentifier('验收小组', '+8613800005678')).toBe(false)
  })

  it('空标签或空 identifier 报否', () => {
    expect(accountLabelMatchesIdentifier('', '+8613800005678')).toBe(false)
    expect(accountLabelMatchesIdentifier('+86****5678', '')).toBe(false)
  })

  it('identifier 不足四位时按全串比对', () => {
    expect(accountLabelMatchesIdentifier('ab', 'ab')).toBe(true)
    expect(accountLabelMatchesIdentifier('abc', 'ab')).toBe(false)
  })
})

describe('decideAccountLabel（consent 账号标签处置：默认非空放行 / strict 拒）', () => {
  it('末四位一致：两种模式都 pass，不附加字段', () => {
    expect(decideAccountLabel('+86****5678', '+8613800005678', false)).toEqual({ action: 'pass' })
    expect(decideAccountLabel('+86****5678', '+8613800005678', true)).toEqual({ action: 'pass' })
  })

  it('displayName 非空但末四位不匹配：默认 accept（记录标签），strict 仍拒', () => {
    expect(decideAccountLabel('验收企业账号', '+8613800005678', false)).toEqual({
      action: 'accept',
      accountLabel: '验收企业账号',
    })
    expect(decideAccountLabel('验收企业账号', '+8613800005678', true)).toEqual({
      action: 'fail',
      reason: 'strict-mismatch',
    })
  })

  it('空标签：默认与 strict 都拒（无法核对账号）', () => {
    expect(decideAccountLabel('', '+8613800005678', false)).toEqual({ action: 'fail', reason: 'empty-label' })
    expect(decideAccountLabel('', '+8613800005678', true)).toEqual({ action: 'fail', reason: 'empty-label' })
  })
})

describe('readOpenExternalRecords（open-external.jsonl 解析，POO-544）', () => {
  const authorizeUrl = `${STAGING_ORIGIN}/desktop-login?flow=f_abc123`

  it('逐行解析 {ts,url}；空行与坏行跳过；缺字段行不算记录', () => {
    const dir = mkdtempSync(join(tmpdir(), 'browser-login-real-openext-'))
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const log = join(dir, 'open-external.jsonl')
      writeFileSync(log, [
        JSON.stringify({ ts: '2026-12-25T00:00:00.000Z', url: authorizeUrl }),
        '',
        '不是 JSON 的一行',
        JSON.stringify({ ts: '2026-12-25T00:00:01.000Z' }), // 缺 url
        JSON.stringify({ ts: '2026-12-25T00:00:02.000Z', url: `${STAGING_ORIGIN}/desktop-login?flow=f_other` }),
      ].join('\n'), { mode: 0o600 })
      expect(readOpenExternalRecords(log)).toEqual([
        { ts: '2026-12-25T00:00:00.000Z', url: authorizeUrl },
        { ts: '2026-12-25T00:00:02.000Z', url: `${STAGING_ORIGIN}/desktop-login?flow=f_other` },
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('缺文件返回空数组（journey 据此继续轮询而不是炸掉）', () => {
    expect(readOpenExternalRecords(join(tmpdir(), 'browser-login-real-no-such', 'open-external.jsonl'))).toEqual([])
  })
})

describe('openExternalRecorded 与 deny 增量恰 1 条断言（POO-544）', () => {
  const authorizeUrl = `${STAGING_ORIGIN}/desktop-login?flow=f_abc123`
  const prevFlowUrl = `${STAGING_ORIGIN}/desktop-login?flow=f_prev`
  const otherFlowUrl = `${STAGING_ORIGIN}/desktop-login?flow=f_other`
  const record = (url: string): { ts: string; url: string } => ({ ts: '2026-12-25T00:00:00.000Z', url })

  it('approve 匹配：存在同 URL 记录为真；异 flow、空记录为假', () => {
    expect(openExternalRecorded([record(authorizeUrl)], authorizeUrl)).toBe(true)
    expect(openExternalRecorded([record(otherFlowUrl)], authorizeUrl)).toBe(false)
    expect(openExternalRecorded([], authorizeUrl)).toBe(false)
  })

  it('deny 基线 0、新增恰 1 条且 URL 一致：通过', () => {
    expect(checkDenyOpenExternalRecord([record(authorizeUrl)], authorizeUrl, 0)).toEqual({ ok: true })
  })

  it('deny 同实例重试（基线 1、本次新增 1 条一致）：通过，不误报上一轮记录', () => {
    expect(checkDenyOpenExternalRecord([record(prevFlowUrl), record(authorizeUrl)], authorizeUrl, 1)).toEqual({ ok: true })
  })

  it('deny 本次新增多条（重试又点了一次开始）：拒绝且原因带基线/增量', () => {
    const verdict = checkDenyOpenExternalRecord([record(prevFlowUrl), record(authorizeUrl), record(otherFlowUrl)], authorizeUrl, 1)
    expect(verdict.ok).toBe(false)
    if (!verdict.ok) {
      expect(verdict.reason).toContain('新增 2 条')
      expect(verdict.reason).toContain('基线 1')
    }
  })

  it('deny 新增 0 条（文件被动过/回退）与 URL 对不上：都拒绝', () => {
    const zeroAdded = checkDenyOpenExternalRecord([record(authorizeUrl)], authorizeUrl, 1)
    expect(zeroAdded.ok).toBe(false)
    if (!zeroAdded.ok) expect(zeroAdded.reason).toContain('新增 0 条')
    const mismatch = checkDenyOpenExternalRecord([record(otherFlowUrl)], authorizeUrl, 0)
    expect(mismatch.ok).toBe(false)
    if (!mismatch.ok) expect(mismatch.reason).toContain('URL 一致 0 条')
  })
})

describe('buildBrowserEvidence（browser.json 证据，POO-547）', () => {
  it('形状：二进制/版本/bundle id/关闭方式与耗时/退出与否/归属记录路径', () => {
    const evidence = buildBrowserEvidence(
      {
        binary: '/Users/x/Library/Caches/polo-acceptance/chrome-for-testing/159.0.8154.112/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
        version: '159.0.8154.112',
        bundleId: 'com.google.chrome.for.testing',
        recordPath: '/tmp/polo-acceptance-browser-abc.json',
      },
      { via: 'browser-close', elapsed_ms: 812, exited: true },
    )
    expect(evidence).toEqual({
      binary: '/Users/x/Library/Caches/polo-acceptance/chrome-for-testing/159.0.8154.112/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
      version: '159.0.8154.112',
      bundle_id: 'com.google.chrome.for.testing',
      close_via: 'browser-close',
      close_elapsed_ms: 812,
      exited: true,
      record_path: '/tmp/polo-acceptance-browser-abc.json',
    })
  })

  it('升级关闭（sigkill）也如实记录', () => {
    const evidence = buildBrowserEvidence(
      { binary: '/bin/x', version: '1', bundleId: 'com.google.chrome.for.testing', recordPath: '/tmp/r.json' },
      { via: 'sigkill', elapsed_ms: 15300, exited: false },
    )
    expect(evidence.close_via).toBe('sigkill')
    expect(evidence.exited).toBe(false)
  })
})

describe('acceptanceBrowserStartOptions（传给验收浏览器入口的启动参数，POO-547）', () => {
  it('进程内调用带 ownerPid=本进程：启动方退出后下一次 sweep 立刻收', () => {
    const options = acceptanceBrowserStartOptions(0)
    expect(options.ownerPid).toBe(process.pid)
    expect(options.extraArgs).toEqual(['--disable-gpu'])
  })

  it('固定调试端口原样透传给入口', () => {
    expect(acceptanceBrowserStartOptions(9222).port).toBe(9222)
    expect(acceptanceBrowserStartOptions(0).port).toBe(0)
  })
})

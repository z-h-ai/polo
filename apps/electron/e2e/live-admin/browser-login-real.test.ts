// POO-430：browser-login-real.ts 纯函数的形状钉子——剪贴板 authorizeUrl 校验
// （同源 + /desktop-login 路径 + flow 参数）与 consent 账号标签的处置（末四位断言；
// 默认「非空即放行」，--strict-account-label 恢复严格断言）。
// 不起实例、不开 Chrome：只测 journey 用来决策的三个纯函数。

import { describe, expect, it } from 'bun:test'

import { accountLabelMatchesIdentifier, clipboardAuthorizeUrl, decideAccountLabel } from './browser-login-real.ts'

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

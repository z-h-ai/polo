import { afterEach, describe, expect, it } from 'bun:test'
import { VIEWER_URL, getViewerUrl } from '../branding.ts'

// POO-432 (BUG-001): the share-service base URL may only be overridden for
// non-packaged runs against a LOOPBACK origin (explicit port required) —
// acceptance drives the revoke-retry queue against a local stub. Anything
// else (packaged builds, non-loopback hosts, non-http, no port, paths,
// garbage) must fall back to the production VIEWER_URL constant so a
// packaged client can never be pointed at a non-production share service.

describe('getViewerUrl', () => {
  const ORIGINAL_ENV = {
    POLO_AI_IS_PACKAGED: process.env.POLO_AI_IS_PACKAGED,
    POLO_AI_VIEWER_URL: process.env.POLO_AI_VIEWER_URL,
  }

  afterEach(() => {
    if (ORIGINAL_ENV.POLO_AI_IS_PACKAGED === undefined) delete process.env.POLO_AI_IS_PACKAGED
    else process.env.POLO_AI_IS_PACKAGED = ORIGINAL_ENV.POLO_AI_IS_PACKAGED
    if (ORIGINAL_ENV.POLO_AI_VIEWER_URL === undefined) delete process.env.POLO_AI_VIEWER_URL
    else process.env.POLO_AI_VIEWER_URL = ORIGINAL_ENV.POLO_AI_VIEWER_URL
  })

  it('默认返回生产常量 VIEWER_URL', () => {
    delete process.env.POLO_AI_IS_PACKAGED
    delete process.env.POLO_AI_VIEWER_URL
    expect(getViewerUrl()).toBe(VIEWER_URL)
  })

  it('未打包且覆盖为 127.0.0.1 回环地址时使用覆盖值', () => {
    delete process.env.POLO_AI_IS_PACKAGED
    process.env.POLO_AI_VIEWER_URL = 'http://127.0.0.1:8787'
    expect(getViewerUrl()).toBe('http://127.0.0.1:8787')
  })

  it('未打包且覆盖为 localhost 回环地址时使用覆盖值', () => {
    delete process.env.POLO_AI_IS_PACKAGED
    process.env.POLO_AI_VIEWER_URL = 'http://localhost:8787'
    expect(getViewerUrl()).toBe('http://localhost:8787')
  })

  it('未打包且覆盖为 [::1] 回环地址时使用覆盖值', () => {
    delete process.env.POLO_AI_IS_PACKAGED
    process.env.POLO_AI_VIEWER_URL = 'http://[::1]:8787'
    expect(getViewerUrl()).toBe('http://[::1]:8787')
  })

  it("POLO_AI_IS_PACKAGED='true' 时忽略覆盖", () => {
    process.env.POLO_AI_IS_PACKAGED = 'true'
    process.env.POLO_AI_VIEWER_URL = 'http://127.0.0.1:8787'
    expect(getViewerUrl()).toBe(VIEWER_URL)
  })

  it("POLO_AI_IS_PACKAGED='1' 时忽略覆盖", () => {
    process.env.POLO_AI_IS_PACKAGED = '1'
    process.env.POLO_AI_VIEWER_URL = 'http://127.0.0.1:8787'
    expect(getViewerUrl()).toBe(VIEWER_URL)
  })

  // 打包判定是失败方向安全的：只有未设置/空串/'0'/'false'（不分大小写、
  // 可带空白）算未打包；其余任何取值一律按打包处理、忽略覆盖。
  it("POLO_AI_IS_PACKAGED 取 'TRUE'/'True'/'yes'/' 1' 等未知值时一律按打包、忽略覆盖", () => {
    process.env.POLO_AI_VIEWER_URL = 'http://127.0.0.1:8787'
    for (const value of ['TRUE', 'True', 'yes', ' 1', 'TRUE ', 'on', 'packaged']) {
      process.env.POLO_AI_IS_PACKAGED = value
      expect(getViewerUrl()).toBe(VIEWER_URL)
    }
  })

  it("POLO_AI_IS_PACKAGED 为空串/'0'/'false'（不分大小写）视为未打包，回环覆盖生效", () => {
    process.env.POLO_AI_VIEWER_URL = 'http://127.0.0.1:8787'
    for (const value of ['', '0', 'false', 'FALSE', 'False', ' false ']) {
      process.env.POLO_AI_IS_PACKAGED = value
      expect(getViewerUrl()).toBe('http://127.0.0.1:8787')
    }
  })

  it('非回环主机名忽略覆盖', () => {
    delete process.env.POLO_AI_IS_PACKAGED
    process.env.POLO_AI_VIEWER_URL = 'https://app.polo.z-h-ai.com'
    expect(getViewerUrl()).toBe(VIEWER_URL)
    process.env.POLO_AI_VIEWER_URL = 'http://10.0.0.5:8787'
    expect(getViewerUrl()).toBe(VIEWER_URL)
    process.env.POLO_AI_VIEWER_URL = 'http://internal-stub.lan:8787'
    expect(getViewerUrl()).toBe(VIEWER_URL)
  })

  it('回环地址不带端口时忽略覆盖', () => {
    delete process.env.POLO_AI_IS_PACKAGED
    process.env.POLO_AI_VIEWER_URL = 'http://127.0.0.1'
    expect(getViewerUrl()).toBe(VIEWER_URL)
  })

  it('覆盖值带路径时忽略覆盖（只收 origin）', () => {
    delete process.env.POLO_AI_IS_PACKAGED
    process.env.POLO_AI_VIEWER_URL = 'http://127.0.0.1:8787/subpath'
    expect(getViewerUrl()).toBe(VIEWER_URL)
  })

  it('非 http 协议的覆盖值忽略', () => {
    delete process.env.POLO_AI_IS_PACKAGED
    process.env.POLO_AI_VIEWER_URL = 'https://127.0.0.1:8787'
    expect(getViewerUrl()).toBe(VIEWER_URL)
  })

  it('无法解析的覆盖值忽略', () => {
    delete process.env.POLO_AI_IS_PACKAGED
    process.env.POLO_AI_VIEWER_URL = 'not a url'
    expect(getViewerUrl()).toBe(VIEWER_URL)
  })
})

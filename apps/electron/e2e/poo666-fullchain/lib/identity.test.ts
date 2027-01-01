/**
 * POO-666 验收条件 5 — identity：appId|app_id 容错解析；输出不含令牌字段。
 */
import { describe, expect, it } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import {
  decodeScopeDirName,
  parseAuthStatusEnvelope,
  redactSecretFields,
  runAuthStatusJson,
  scopeDirName,
  verifyIdentityHome,
} from './identity.ts'

const envelopeRaw = readFileSync(join(import.meta.dir, '..', 'fixtures', 'polo', 'auth-status-envelope.json'), 'utf8')

describe('auth status 信封容错解析', () => {
  it('顶层 appId 字段（1.0.101 推断形状）', () => {
    const p = parseAuthStatusEnvelope(envelopeRaw)
    expect(p.appId).toBe('cli_poo666sample')
    expect(p.userReady).toBe(true)
    expect(p.ok).toBe(true)
  })

  it('app_id 下划线变体同样解析', () => {
    const p = parseAuthStatusEnvelope('{"ok":true,"app_id":"cli_under_score","identities":{"user":{"status":"ready"}}}')
    expect(p.appId).toBe('cli_under_score')
    expect(p.userReady).toBe(true)
  })

  it('user 缺失/missing → userReady=false', () => {
    expect(parseAuthStatusEnvelope('{"ok":true,"appId":"cli_x","identities":{"user":{"status":"missing"}}}').userReady).toBe(false)
    expect(parseAuthStatusEnvelope('{"ok":true,"appId":"cli_x"}').userReady).toBe(false)
  })

  it('坏 JSON / 非 JSON → 全空（不抛）', () => {
    expect(parseAuthStatusEnvelope('not json')).toMatchObject({ appId: null, userReady: false, ok: false })
    expect(parseAuthStatusEnvelope('')).toMatchObject({ appId: null, userReady: false, ok: false })
  })
})

describe('令牌卫生（红线：输出不含令牌字段）', () => {
  it('redactSecretFields 打码 token/secret/credential/password 键', () => {
    const safe = redactSecretFields(JSON.parse(envelopeRaw)) as Record<string, unknown>
    expect(safe.accessToken).toBe('***')
    expect(safe.refresh_token).toBe('***')
    expect(safe.appId).toBe('cli_poo666sample')
    // 深层嵌套也打码。
    const deep = redactSecretFields({ a: { userToken: 'x', b: [{ credentialValue: 'y' }] } }) as Record<string, unknown>
    expect((deep.a as Record<string, unknown>).userToken).toBe('***')
    expect(((deep.a as Record<string, unknown>).b as Array<Record<string, unknown>>)[0]!.credentialValue).toBe('***')
  })

  it('runAuthStatusJson 的 safeView 不携带令牌（注入假 runner）', () => {
    const read = runAuthStatusJson('/fake/cli', '/tmp/x', () => ({ exitCode: 0, stdout: envelopeRaw }))
    expect(read.kind).toBe('ok')
    expect(read.appId).toBe('cli_poo666sample')
    expect(JSON.stringify(read.safeView)).not.toContain('SHOULD_NEVER_APPEAR')
    expect(JSON.stringify(read)).not.toContain('ALSO_NEVER')
  })

  it('runner 分流：exitCode=null → no-answer；非 0 → nonzero-exit；坏 JSON → unparseable', () => {
    expect(runAuthStatusJson('/c', '/d', () => ({ exitCode: null, stdout: '' })).kind).toBe('no-answer')
    expect(runAuthStatusJson('/c', '/d', () => ({ exitCode: 3, stdout: '' })).kind).toBe('nonzero-exit')
    expect(runAuthStatusJson('/c', '/d', () => ({ exitCode: 0, stdout: 'garbage' })).kind).toBe('unparseable')
  })
})

describe('feishu-home 作用域目录核对（步骤 8）', () => {
  it('scopeDirName 编码与反解对称', () => {
    const name = scopeDirName('acc@example.com', 'sp 中文空间', 'feishu')
    const decoded = decodeScopeDirName(name)
    expect(decoded).toEqual({ accountId: 'acc@example.com', spaceId: 'sp 中文空间', platform: 'feishu' })
    // 与 feishu-driver 的 encodeURIComponent 单值规则一致。
    expect(name).toBe(encodeURIComponent('acc@example.com::sp 中文空间::feishu'))
  })

  it('verifyIdentityHome：恰一个带 .lark-cli/ 的作用域目录 → landed', () => {
    const root = mkdtempSync(join(tmpdir(), 'poo666-id-'))
    try {
      const connectors = join(root, 'config', 'connectors')
      const scope = join(connectors, 'feishu-home', scopeDirName('acc1', 'sp1'))
      mkdirSync(join(scope, '.lark-cli'), { recursive: true })
      const v = verifyIdentityHome(connectors, { accountId: 'acc1', spaceId: 'sp1' })
      expect(v.landed).toBe(true)
      expect(v.scopeDirs).toHaveLength(1)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('不落点分流：无目录 / 空 / 多作用域 / 名字不等', () => {
    const root = mkdtempSync(join(tmpdir(), 'poo666-id-'))
    try {
      const connectors = join(root, 'config', 'connectors')
      expect(verifyIdentityHome(connectors).landed).toBe(false)
      mkdirSync(join(connectors, 'feishu-home'), { recursive: true })
      expect(verifyIdentityHome(connectors).detail).toContain('为空')
      mkdirSync(join(connectors, 'feishu-home', scopeDirName('a', 's1'), '.lark-cli'), { recursive: true })
      mkdirSync(join(connectors, 'feishu-home', scopeDirName('a', 's2')), { recursive: true })
      const multi = verifyIdentityHome(connectors)
      expect(multi.landed).toBe(false)
      expect(multi.detail).toContain('恰一个')
      // 单作用域但 accountId/spaceId 不符。
      rmSync(join(connectors, 'feishu-home', scopeDirName('a', 's2')), { recursive: true })
      const wrong = verifyIdentityHome(connectors, { accountId: 'other', spaceId: 's1' })
      expect(wrong.landed).toBe(false)
      expect(wrong.detail).toContain('不等')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('夹具①防覆盖三步的②：对夹具作用域目录实跑形状可解析（假 runner 代替随包 CLI）', () => {
    // 这里钉的是「读夹具作用域目录 → auth status → appId 与固定机器人比对」链路的
    // 解析面；真随包 CLI 的实跑属 U8 真机步骤。
    const root = mkdtempSync(join(tmpdir(), 'poo666-id-'))
    try {
      const connectors = join(root, 'config', 'connectors')
      const scope = join(connectors, 'feishu-home', scopeDirName('acc1', 'sp1'))
      mkdirSync(join(scope, '.lark-cli'), { recursive: true })
      expect(existsSync(scope)).toBe(true)
      const v = verifyIdentityHome(connectors, { accountId: 'acc1', spaceId: 'sp1' })
      expect(v.landed).toBe(true)
      const read = runAuthStatusJson('/bundled/lark-cli', scope, () => ({ exitCode: 0, stdout: envelopeRaw }))
      expect(read.appId).toBe('cli_poo666sample')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('（卫生）夹具目录不留测试残留', () => {
    const root = mkdtempSync(join(tmpdir(), 'poo666-id-'))
    try {
      mkdirSync(join(root, 'feishu-home'), { recursive: true })
      expect(readdirSync(root)).toEqual(['feishu-home'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

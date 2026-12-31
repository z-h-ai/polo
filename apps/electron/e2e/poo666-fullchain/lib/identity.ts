/**
 * POO-666 — 身份目录落点核对（Plan 步骤 8）：随包 lark-cli `auth status --json` 容错
 * 解析、appId 提取（**不回显令牌**）、feishu-home 作用域目录的落点核对。
 *
 * 输出卫生：本模块产出的任何对象都不携带 CLI 信封里的令牌/密钥字段（键名命中
 * token/secret/credential/password 一律打码）。三源核对用 appId：身份目录（本模块）、
 * 创建后授权窗 URL（feishu-admin-cleanup.appIdFromAuthUrl）、后台清单 id（H05）。
 */

import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { identityEnv } from '../../live-admin/connector-identity-recapture.ts'

/** 与预检第 7 项同款：auth status 的一次运行上限 30s（超时 killSignal 兜底挂死）。 */
export const AUTH_STATUS_TIMEOUT_MS = 30_000

export type AuthStatusRunner = (cmd: string[], env: Record<string, string>, timeoutMs: number) => { exitCode: number | null; stdout: string }

export interface AuthStatusRead {
  kind: 'ok' | 'no-answer' | 'nonzero-exit' | 'unparseable'
  /** 容错字段：顶层 appId 或 app_id（CLI 1.0.101 实际字段名属开工前实测项）。 */
  appId: string | null
  /** identities.user 就绪（存在且 status 不是 missing）。 */
  userReady: boolean
  exitCode: number | null
  /** 打码后的安全视图（不含任何令牌字段），kind=ok 才有。 */
  safeView?: { appId: string | null; userReady: boolean; ok: boolean }
}

/** 递归打码：键名命中 token/secret/credential/password 的字符串值一律替换为 ***。 */
export function redactSecretFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactSecretFields)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = /token|secret|credential|password/i.test(k) ? '***' : redactSecretFields(v)
    }
    return out
  }
  return value
}

/** `auth status --json` stdout 容错解析：appId 取顶层 appId|app_id；user 就绪判定。 */
export function parseAuthStatusEnvelope(stdout: string): { appId: string | null; userReady: boolean; ok: boolean } {
  let parsed: unknown
  try { parsed = JSON.parse(stdout) } catch { return { appId: null, userReady: false, ok: false } }
  if (!parsed || typeof parsed !== 'object') return { appId: null, userReady: false, ok: false }
  const envelope = parsed as Record<string, unknown>
  const appIdRaw = envelope.appId ?? envelope.app_id
  const appId = typeof appIdRaw === 'string' && appIdRaw.length > 0 ? appIdRaw : null
  const identities = envelope.identities as Record<string, unknown> | undefined
  const user = identities && typeof identities === 'object' ? (identities.user as Record<string, unknown> | undefined) : undefined
  const userReady = user !== undefined && user !== null && user.status !== 'missing'
  return { appId, userReady, ok: envelope.ok === true }
}

/** 跑随包 CLI 的 auth status --json（HOME/XDG_CONFIG_HOME 指身份目录）。 */
export function runAuthStatusJson(
  cliPath: string,
  identityDir: string,
  runner: AuthStatusRunner = defaultRunner,
): AuthStatusRead {
  const run = runner([cliPath, 'auth', 'status', '--json'], identityEnv(identityDir) as Record<string, string>, AUTH_STATUS_TIMEOUT_MS)
  if (run.exitCode === null) return { kind: 'no-answer', appId: null, userReady: false, exitCode: null }
  if (run.exitCode !== 0) return { kind: 'nonzero-exit', appId: null, userReady: false, exitCode: run.exitCode }
  const parsed = parseAuthStatusEnvelope(run.stdout)
  if (!parsed.ok && parsed.appId === null && !parsed.userReady) {
    return { kind: 'unparseable', appId: null, userReady: false, exitCode: run.exitCode }
  }
  return {
    kind: 'ok',
    appId: parsed.appId,
    userReady: parsed.userReady,
    exitCode: run.exitCode,
    safeView: { appId: parsed.appId, userReady: parsed.userReady, ok: parsed.ok },
  }
}

function defaultRunner(cmd: string[], env: Record<string, string>, timeoutMs: number): { exitCode: number | null; stdout: string } {
  // 延迟 import：保持模块零副作用（单测注入 runner，不真跑 CLI）。
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { spawnSync } = require('node:child_process') as typeof import('node:child_process')
  const res = spawnSync(cmd[0], cmd.slice(1), { env, encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL' })
  if (res.error) return { exitCode: null, stdout: '' }
  return { exitCode: res.status, stdout: res.stdout ?? '' }
}

// ---------------------------------------------------------------------------
// feishu-home 作用域目录
// ---------------------------------------------------------------------------

/**
 * 作用域目录名：`<encodeURIComponent(accountId::spaceId::feishu)>`
 * （feishu-driver.ts 的实例身份目录规则——旅程不写它，只读它核对落点）。
 */
export function scopeDirName(accountId: string, spaceId: string, platform = 'feishu'): string {
  return encodeURIComponent(`${accountId}::${spaceId}::${platform}`)
}

/** 反解作用域目录名（坏名返回 null）。 */
export function decodeScopeDirName(name: string): { accountId: string; spaceId: string; platform: string } | null {
  try {
    const decoded = decodeURIComponent(name)
    const parts = decoded.split('::')
    if (parts.length !== 3) return null
    return { accountId: parts[0]!, spaceId: parts[1]!, platform: parts[2]! }
  } catch {
    return null
  }
}

/**
 * 步骤 8 核对：`<实例目录>/config/connectors/feishu-home/` 下恰一个作用域目录且带
 * `.lark-cli/`。返回目录清单与判定（identity_dir_landed）。
 */
export function verifyIdentityHome(configConnectorsDir: string, opts: { accountId?: string; spaceId?: string; platform?: string } = {}): {
  landed: boolean
  scopeDirs: string[]
  detail: string
} {
  const platform = opts.platform ?? 'feishu'
  const homeDir = join(configConnectorsDir, `${platform}-home`)
  if (!existsSync(homeDir)) {
    return { landed: false, scopeDirs: [], detail: `无 ${platform}-home 目录：${homeDir}` }
  }
  const scopeDirs = readdirSync(homeDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)
  const withCli = scopeDirs.filter((name) => existsSync(join(homeDir, name, '.lark-cli')))
  if (scopeDirs.length === 0) {
    return { landed: false, scopeDirs: [], detail: `${platform}-home 为空` }
  }
  if (scopeDirs.length !== 1 || withCli.length !== 1) {
    return { landed: false, scopeDirs, detail: `${platform}-home 作用域目录数=${scopeDirs.length}，带 .lark-cli 的=${withCli.length}（期望恰一个）` }
  }
  if (opts.accountId !== undefined && opts.spaceId !== undefined) {
    const expect = scopeDirName(opts.accountId, opts.spaceId, platform)
    if (scopeDirs[0] !== expect) {
      return { landed: false, scopeDirs, detail: `作用域目录名 ${scopeDirs[0]} 与期望 ${expect} 不等` }
    }
  }
  return { landed: true, scopeDirs, detail: `作用域目录 ${scopeDirs[0]} 已落且带 .lark-cli/` }
}

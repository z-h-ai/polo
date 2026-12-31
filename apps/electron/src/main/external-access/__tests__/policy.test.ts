/**
 * POO-668 C1 · AC-C1-2 / AC-C1-14 — 调用方策略表逐格单测（补丁 19 全表）。
 *
 * 逐格：冻结清单+cliManaged.*、主进程内部三通道、extAccess 预授权/管理/
 * invoke/revokePair、其余通道（配对调 pm:createProject 被拒——外部写操作
 * 全部走唯一可审计入口；未配对 CLI 同通道得 EXT_ACCESS_PAIR_REQUIRED；
 * remote 渲染类专属拒、其余放行=今日行为）。
 */

import { describe, expect, it } from 'bun:test'
import { createCallerPolicyAuthorizer, MAIN_PROCESS_INTERNAL_CHANNELS } from '../policy'
import { CLI_FROZEN_CHANNEL_SET } from '@polo-ai/shared/protocol/cli-frozen-channels'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol/channels'

const authorizer = createCallerPolicyAuthorizer()

const callers = {
  renderer: { kind: 'renderer' as const },
  browser: { kind: 'browser' as const },
  paired: { kind: 'paired' as const, pairId: 'pair-1' },
  legacy: { kind: 'legacy-cli' as const },
  remote: { kind: 'remote' as const },
}

const CH = RPC_CHANNELS.extAccess
const FROZEN = [...CLI_FROZEN_CHANNEL_SET]
const INTERNAL = [...MAIN_PROCESS_INTERNAL_CHANNELS]

function expectOk(caller: { kind: string }, channel: string): void {
  const verdict = authorizer(caller as never, channel)
  expect(`${channel}:${caller.kind}→${verdict.ok ? 'ok' : verdict.code}`).toBe(`${channel}:${caller.kind}→ok`)
}

function expectDeny(caller: { kind: string }, channel: string, code: string): void {
  const verdict = authorizer(caller as never, channel)
  expect(verdict.ok).toBe(false)
  if (!verdict.ok) expect(verdict.code).toBe(code)
}

describe('调用方策略表（补丁 19 全表）— AC-C1-2/14', () => {
  it('行 1：冻结清单 + cliManaged.* —— 全类放行（既有 CLI 命令零变化）', () => {
    for (const channel of FROZEN) {
      for (const caller of Object.values(callers)) expectOk(caller, channel)
    }
    for (const channel of ['cliManaged.attachRuntime', 'cliManaged.heartbeat', 'cliManaged.begin', 'cliManaged.context', 'cliManaged.finish']) {
      for (const caller of Object.values(callers)) expectOk(caller, channel)
    }
  })

  it('行 2：主进程内部三通道 —— 全类放行（零放宽）', () => {
    expect(INTERNAL.sort()).toEqual(['admin:validate', 'onboarding:getAuthState', 'sessions:browserControl'].sort())
    for (const channel of INTERNAL) {
      for (const caller of Object.values(callers)) expectOk(caller, channel)
    }
  })

  it('行 3：extAccess 预授权三通道 —— 本地类放行（legacy 仅回环=分类构造），remote 拒', () => {
    for (const channel of [CH.PAIR_REQUEST, CH.PAIR_STATUS, CH.CAPABILITIES]) {
      expectOk(callers.renderer, channel)
      expectOk(callers.browser, channel)
      expectOk(callers.paired, channel)
      expectOk(callers.legacy, channel)
      expectDeny(callers.remote, channel, 'EXT_ACCESS_CHANNEL_NOT_ALLOWED')
    }
  })

  it('行 4：extAccess:invoke —— paired 允许；legacy PAIR_REQUIRED；renderer/browser/remote 拒', () => {
    expectOk(callers.paired, CH.INVOKE)
    expectDeny(callers.legacy, CH.INVOKE, 'EXT_ACCESS_PAIR_REQUIRED')
    expectDeny(callers.renderer, CH.INVOKE, 'EXT_ACCESS_CHANNEL_NOT_ALLOWED')
    expectDeny(callers.browser, CH.INVOKE, 'EXT_ACCESS_CHANNEL_NOT_ALLOWED')
    expectDeny(callers.remote, CH.INVOKE, 'EXT_ACCESS_CHANNEL_NOT_ALLOWED')
  })

  it('行 5：extAccess:revokePair —— renderer 任意、paired（仅自身=handler 复核）、legacy RENDERER_REQUIRED、remote 拒', () => {
    expectOk(callers.renderer, CH.REVOKE_PAIR)
    expectOk(callers.paired, CH.REVOKE_PAIR)
    expectDeny(callers.legacy, CH.REVOKE_PAIR, 'EXT_ACCESS_RENDERER_REQUIRED')
    expectDeny(callers.remote, CH.REVOKE_PAIR, 'EXT_ACCESS_CHANNEL_NOT_ALLOWED')
  })

  it('行 6：extAccess 其余管理通道 —— renderer 允许；paired/legacy RENDERER_REQUIRED；remote 拒', () => {
    for (const channel of [CH.PAIR_RESPOND, CH.LIST_PAIRS, CH.SET_ENABLED, CH.CONFIRM_RESPOND, CH.AUDIT_TAIL]) {
      expectOk(callers.renderer, channel)
      expectDeny(callers.paired, channel, 'EXT_ACCESS_RENDERER_REQUIRED')
      expectDeny(callers.legacy, channel, 'EXT_ACCESS_RENDERER_REQUIRED')
      expectDeny(callers.remote, channel, 'EXT_ACCESS_CHANNEL_NOT_ALLOWED')
    }
  })

  it('行 7：其余全部 —— 配对调 pm:createProject 被拒（须走 cap）；未配对 CLI 同通道 PAIR_REQUIRED；renderer/browser/remote 放行', () => {
    const channel = 'pm:createProject'
    expectDeny(callers.paired, channel, 'EXT_ACCESS_CHANNEL_NOT_ALLOWED')
    expectDeny(callers.legacy, channel, 'EXT_ACCESS_PAIR_REQUIRED')
    expectOk(callers.renderer, channel)
    expectOk(callers.browser, channel)
    expectOk(callers.remote, channel)
    // 其余原始通道同格（pc:*/connectors:* 等）。
    expectDeny(callers.paired, 'pc:uploadFile', 'EXT_ACCESS_CHANNEL_NOT_ALLOWED')
    expectDeny(callers.paired, 'connectors:CONNECT', 'EXT_ACCESS_CHANNEL_NOT_ALLOWED')
    expectOk(callers.remote, 'pc:uploadFile')
  })
})

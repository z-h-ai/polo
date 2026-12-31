import { describe, expect, it } from 'bun:test'
import { isErrorCode, KNOWN_ERROR_CODES } from '../types'
import { SUB_AGENTS_ERROR_CODES, type SubAgentErrorCode } from '../sub-agent-codes'
import { RPC_CHANNELS } from '../channels'
import { isLocalOnly, isRemoteEligible, LOCAL_ONLY_CHANNELS, REMOTE_ELIGIBLE_CHANNELS } from '../routing'

/**
 * POO-612 (C5a): the sub-agents settings channels' boundary codes ride the
 * SAME transport whitelist as every other coded family — a member missing
 * from KNOWN_ERROR_CODES is silently rewritten to HANDLER_ERROR on the wire
 * and the renderer's per-code recovery copy (C5b) never branches (same
 * lock-step discipline as brain-library-error-codes.test.ts). The channels
 * themselves are pinned LOCAL_ONLY: the device-level user store
 * (~/.polo-ai/user-sub-agents.json) and the effective official roster both
 * live on this machine and the handler derives no scope, so none of the four
 * may ever be proxied to a workspace server. Expected values here are
 * hand-written (词表类测试期望独立手写), not derived from the family.
 */
describe('sub-agent error codes and channels (POO-612)', () => {
  it('the family is exactly the six hand-written system-class codes', () => {
    const expected: SubAgentErrorCode[] = [
      'SUB_AGENTS_INVALID_REQUEST',
      'SUB_AGENTS_NOT_FOUND',
      'SUB_AGENTS_REVISION_CONFLICT',
      'SUB_AGENTS_STORE_UNUSABLE',
      'SUB_AGENTS_WRITE_FAILED',
      'SUB_AGENTS_OFFLINE_READ_ONLY',
    ]
    expect([...SUB_AGENTS_ERROR_CODES]).toEqual(expected)
  })

  it('every sub-agent code is a known transport code (lock-step with KNOWN_ERROR_CODES)', () => {
    expect(SUB_AGENTS_ERROR_CODES.length).toBeGreaterThan(0)
    for (const code of SUB_AGENTS_ERROR_CODES) {
      expect(isErrorCode(code)).toBe(true)
      expect(KNOWN_ERROR_CODES.has(code)).toBe(true)
    }
  })

  it('a code outside the family stays unknown', () => {
    expect(isErrorCode('SUB_AGENTS_MADE_UP')).toBe(false)
    expect(isErrorCode('BRAIN_LIBRARY_MADE_UP')).toBe(false)
  })

  it('all four sub-agents channels are LOCAL_ONLY (device-local data, no scope derivation)', () => {
    for (const channel of [RPC_CHANNELS.subAgents.LIST, RPC_CHANNELS.subAgents.SAVE, RPC_CHANNELS.subAgents.SET_ENABLED, RPC_CHANNELS.subAgents.DELETE]) {
      expect(LOCAL_ONLY_CHANNELS.has(channel)).toBe(true)
      expect(isLocalOnly(channel)).toBe(true)
      // 不在远端路由名单：不在 REMOTE_ELIGIBLE_CHANNELS，远端路由判定同源为假。
      expect(REMOTE_ELIGIBLE_CHANNELS.has(channel)).toBe(false)
      expect(isRemoteEligible(channel)).toBe(false)
    }
    // POO-612 审查 R6：brainLibrary.LIST 的 LOCAL_ONLY 断言不在这里——旧族
    // 退役（R1 删 LOCAL_ONLY_CHANNELS 成员）时会让本卡测试连带报错；本文件
    // 只钉 sub-agents 四通道，远端路由名单不含四通道的判定另有协议测试钉。
  })
})

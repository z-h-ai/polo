/**
 * POO-668 C1 · AC-C1-1 — 五类调用方分类单测（补丁 16 表逐格）。
 *
 * 分类只消费传输事实（loopback / hasOrigin / token 身份 / 自报
 * webContentsId）；关键负例：
 * - 回环无 Origin 自报 webContentsId 一律 legacy-cli（CLI 冒充窗口 id
 *   不升级为 renderer）；
 * - cookie 认证（identity=null）不铸 renderer；
 * - 非回环 / 带 Origin 的 pair 身份不在此判定——传输层握手即拒
 *   （AUTH_FAILED，AC-C1-13 在 server 集成测试覆盖）。
 */

import { describe, expect, it } from 'bun:test'
import { classifyRpcCaller } from '../caller'
import type { TokenIdentity } from '../types'

const SERVER: TokenIdentity = { kind: 'server' }
const PAIR: TokenIdentity = { kind: 'pair', pairId: 'pair-1' }

function classify(identity: TokenIdentity | null, loopback: boolean, hasOrigin: boolean, webContentsId: number | null) {
  return classifyRpcCaller({ identity, loopback, hasOrigin, webContentsId })
}

describe('classifyRpcCaller — 补丁 16 五类分类表', () => {
  it('回环+有 Origin+server 身份+自报 webContentsId → renderer（打包与 dev Origin 同格）', () => {
    expect(classify(SERVER, true, true, 42)).toEqual({ kind: 'renderer' })
  })

  it('有 Origin+无 webContentsId → browser（WebUI；cookie 与 server 身份同格）', () => {
    expect(classify(SERVER, true, true, null)).toEqual({ kind: 'browser' })
    expect(classify(null, false, true, null)).toEqual({ kind: 'browser' })
  })

  it('回环+无 Origin+pair 身份 → paired（携带 pairId）', () => {
    expect(classify(PAIR, true, false, null)).toEqual({ kind: 'paired', pairId: 'pair-1' })
  })

  it('回环+无 Origin+server 身份 → legacy-cli（自报 webContentsId 仍判 legacy-cli）', () => {
    expect(classify(SERVER, true, false, null)).toEqual({ kind: 'legacy-cli' })
    expect(classify(SERVER, true, false, 7)).toEqual({ kind: 'legacy-cli' })
  })

  it('其余 → remote：cookie 认证自报 webContentsId、非回环 Origin+窗口 id、无身份回环', () => {
    expect(classify(null, true, true, 42)).toEqual({ kind: 'remote' })
    expect(classify(SERVER, false, true, 42)).toEqual({ kind: 'remote' })
    expect(classify(null, true, false, null)).toEqual({ kind: 'remote' })
    expect(classify(null, false, false, null)).toEqual({ kind: 'remote' })
    // 带 Origin 的 pair 身份在握手即被传输层拒（AUTH_FAILED，AC-C1-13），
    // 分类层看不到该组合；此处仅核对纯函数对不合法输入落 remote 表尾。
    expect(classify(PAIR, false, true, 42)).toEqual({ kind: 'remote' })
  })

  it('webContentsId=0 是合法窗口 id（不按 falsy 吞掉）', () => {
    expect(classify(SERVER, true, true, 0)).toEqual({ kind: 'renderer' })
  })
})

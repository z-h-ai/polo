import { describe, expect, it } from 'bun:test'
import {
  ATTACHMENT_STORE_RPC_TIMEOUT_MS,
  getRpcRequestTimeoutMs,
  LONG_RUNNING_REQUEST_TIMEOUT_MS,
  PROJECT_FILE_UPLOAD_RPC_TIMEOUT_MS,
  REQUEST_TIMEOUT_MS,
  TOOL_CONNECTOR_RPC_TIMEOUT_MS,
} from '../types'

/**
 * 传输层视角（POO-637 评审修复 P0）：WS 传输层的两端都查这张表——
 * server-core transport/client.ts:188（渲染端请求计时器，超时即
 * "Request timeout: <channel>"）与 transport/server.ts:679（主进程
 * handler 看门狗）。handlers/*.isolated 的 `h.call` 直调 handler 函数，
 * 完全绕过这条 WS 链路——connectors:startToolOAuth 的 30 秒截断正因此
 * 在 isolated 泳道里不可复现（盲区成因），只有本文件这层传输常量测试
 * 能钉住它。
 */
describe('getRpcRequestTimeoutMs', () => {
  it('returns the relaxed ceiling for the project-file upload channel (POO-329)', () => {
    expect(getRpcRequestTimeoutMs('pc:uploadFile', REQUEST_TIMEOUT_MS)).toBe(
      PROJECT_FILE_UPLOAD_RPC_TIMEOUT_MS,
    )
    expect(PROJECT_FILE_UPLOAD_RPC_TIMEOUT_MS).toBe(10 * 60 * 1000)
  })

  it('keeps the existing local-apps install relaxation unchanged', () => {
    expect(getRpcRequestTimeoutMs('local-apps:install', REQUEST_TIMEOUT_MS)).toBe(
      LONG_RUNNING_REQUEST_TIMEOUT_MS,
    )
    expect(getRpcRequestTimeoutMs('file:storeAttachmentByPath', REQUEST_TIMEOUT_MS)).toBe(
      ATTACHMENT_STORE_RPC_TIMEOUT_MS,
    )
  })

  it('keeps the 30s default for an ordinary channel', () => {
    expect(REQUEST_TIMEOUT_MS).toBe(30_000)
    expect(getRpcRequestTimeoutMs('admin:login', REQUEST_TIMEOUT_MS)).toBe(REQUEST_TIMEOUT_MS)
    expect(getRpcRequestTimeoutMs('admin:login', 45_000)).toBe(45_000)
  })

  it('relaxes connectors:startToolOAuth past PoloOAuth\'s 5-minute watchdog (POO-637 评审修复 P0)', () => {
    // The handler awaits the USER's authorization; PoloOAuth gives the flow
    // 300s. The transport ceiling must strictly exceed that or the renderer
    // fails the wizard while the grant is still pending.
    expect(getRpcRequestTimeoutMs('connectors:startToolOAuth', REQUEST_TIMEOUT_MS)).toBe(
      TOOL_CONNECTOR_RPC_TIMEOUT_MS,
    )
    expect(TOOL_CONNECTOR_RPC_TIMEOUT_MS).toBe(10 * 60 * 1000)
    expect(TOOL_CONNECTOR_RPC_TIMEOUT_MS).toBeGreaterThan(300_000)
  })

  it('relaxes connectors:connectTool for the cold-install probe (POO-637 评审修复 P0)', () => {
    // A cold `npx`/`uvx` stdio probe routinely runs past 30s; an HTTP probe's
    // worst case stacks to ~120s. Both must fit under the ceiling.
    expect(getRpcRequestTimeoutMs('connectors:connectTool', REQUEST_TIMEOUT_MS)).toBe(
      TOOL_CONNECTOR_RPC_TIMEOUT_MS,
    )
    expect(TOOL_CONNECTOR_RPC_TIMEOUT_MS).toBeGreaterThan(120_000)
  })

  it('relaxes only the exact channel strings (close cousins keep the default)', () => {
    expect(getRpcRequestTimeoutMs('connectors:cancelToolOAuth', REQUEST_TIMEOUT_MS)).toBe(
      REQUEST_TIMEOUT_MS,
    )
    expect(getRpcRequestTimeoutMs('connectors:get', REQUEST_TIMEOUT_MS)).toBe(REQUEST_TIMEOUT_MS)
  })
})

import { describe, expect, it } from 'bun:test'
import {
  ATTACHMENT_STORE_RPC_TIMEOUT_MS,
  getRpcRequestTimeoutMs,
  LONG_RUNNING_REQUEST_TIMEOUT_MS,
  PROJECT_FILE_UPLOAD_RPC_TIMEOUT_MS,
  REQUEST_TIMEOUT_MS,
} from '../types'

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
})

import { describe, expect, it } from 'bun:test'
import { classifyProjectFailure } from '../failure-class.ts'

/**
 * POO-383 U5 — one test per classifier RULE (the first-hit-wins contract).
 * The `code` on the verdict is diagnostics-only; copy layers must never
 * render it (enforced structurally: the copy maps branch on `class` alone).
 */

function coded(code: string, status?: number): Error {
  return Object.assign(new Error(`boom: ${code}`), { code, ...(status !== undefined ? { status } : {}) })
}

describe('classifyProjectFailure — one example per rule', () => {
  it('rule 1 signinRequired: pc domain contract code', () => {
    expect(classifyProjectFailure(coded('pc_signin_required'), 'pc')).toEqual({
      class: 'signinRequired',
      code: 'pc_signin_required',
    })
  })

  it('rule 1 signinRequired: pm domain contract code', () => {
    expect(classifyProjectFailure(coded('pm_signin_required'), 'pm')).toEqual({
      class: 'signinRequired',
      code: 'pm_signin_required',
    })
  })

  it('rule 1 signinRequired: prj spelling in either domain', () => {
    expect(classifyProjectFailure(coded('prj_signin_required'), 'pm').class).toBe('signinRequired')
    expect(classifyProjectFailure(coded('prj_signin_required'), 'pc').class).toBe('signinRequired')
  })

  it('rule 1 signinRequired: legacy uppercase admin codes + lowercase aliases', () => {
    for (const code of ['UNAUTHORIZED', 'TOKEN_EXPIRED', 'TOKEN_REVOKED', 'INVALID_TOKEN', 'ACCOUNT_DISABLED']) {
      expect(classifyProjectFailure(coded(code), 'pc').class).toBe('signinRequired')
      expect(classifyProjectFailure(coded(code.toLowerCase()), 'pm').class).toBe('signinRequired')
    }
  })

  it('rule 1 signinRequired: a definitive HTTP 401 with no recognizable code', () => {
    expect(classifyProjectFailure({ status: 401 }, 'pc')).toEqual({ class: 'signinRequired', code: null })
  })

  it('rule 2 forbidden: contract + legacy spellings + HTTP 403', () => {
    expect(classifyProjectFailure(coded('pc_forbidden'), 'pc').class).toBe('forbidden')
    expect(classifyProjectFailure(coded('prj_forbidden'), 'pm').class).toBe('forbidden')
    expect(classifyProjectFailure(coded('MEMBERSHIP_REMOVED'), 'pm').class).toBe('forbidden')
    expect(classifyProjectFailure(coded('membership_suspended'), 'pm').class).toBe('forbidden')
    expect(classifyProjectFailure({ status: 403 }, 'pm').class).toBe('forbidden')
  })

  it('rule 3 contextNotReady: the workspace gate code', () => {
    expect(classifyProjectFailure(coded('PRODUCT_SPACE_CONTEXT_REQUIRED'), 'pc')).toEqual({
      class: 'contextNotReady',
      code: 'PRODUCT_SPACE_CONTEXT_REQUIRED',
    })
    expect(classifyProjectFailure(coded('workspace_context_mismatch'), 'pm').class).toBe('contextNotReady')
  })

  it('rule 4 offline: the new online codes + transport loss — but NOT a 5xx', () => {
    expect(classifyProjectFailure(coded('pc_network_unreachable'), 'pc').class).toBe('offline')
    expect(classifyProjectFailure(coded('pm_network_unreachable'), 'pm').class).toBe('offline')
    expect(classifyProjectFailure(coded('NETWORK_ERROR'), 'pc').class).toBe('offline')
    expect(classifyProjectFailure(coded('TIMEOUT'), 'pm').class).toBe('offline')
    expect(classifyProjectFailure(coded('CLIENT_DISCONNECTED'), 'pc').class).toBe('offline')
    expect(classifyProjectFailure(coded('CLIENT_REQUEST_TIMEOUT'), 'pc').class).toBe('offline')
    // PFR-49: a server-side 5xx is NOT 「连不上服务器」.
    expect(classifyProjectFailure(coded('SERVER_ERROR', 503), 'pc').class).toBe('serviceUnavailable')
  })

  it('rule 5 serviceUnavailable: service codes, SERVER_ERROR and any 5xx status', () => {
    expect(classifyProjectFailure(coded('pc_service_unavailable'), 'pc').class).toBe('serviceUnavailable')
    expect(classifyProjectFailure(coded('pm_service_unavailable'), 'pm').class).toBe('serviceUnavailable')
    expect(classifyProjectFailure(coded('prj_service_unavailable'), 'pm').class).toBe('serviceUnavailable')
    expect(classifyProjectFailure(coded('SERVER_ERROR'), 'pc').class).toBe('serviceUnavailable')
    expect(classifyProjectFailure({ status: 503 }, 'pc')).toEqual({ class: 'serviceUnavailable', code: null })
    expect(classifyProjectFailure({ status: 500 }, 'pm').class).toBe('serviceUnavailable')
  })

  it('rule 6 fileTooLarge: contract + payload spellings + HTTP 413', () => {
    expect(classifyProjectFailure(coded('pc_upload_too_large'), 'pc').class).toBe('fileTooLarge')
    expect(classifyProjectFailure(coded('pc_payload_too_large'), 'pc').class).toBe('fileTooLarge')
    expect(classifyProjectFailure({ status: 413 }, 'pc').class).toBe('fileTooLarge')
  })

  it('rule 7 fileUnreadable: the new local-file boundary code', () => {
    expect(classifyProjectFailure(coded('pc_file_unreadable'), 'pc')).toEqual({
      class: 'fileUnreadable',
      code: 'pc_file_unreadable',
    })
  })

  it('rule 8 uploadCancelled: the new cancellation code', () => {
    expect(classifyProjectFailure(coded('pc_upload_cancelled'), 'pc')).toEqual({
      class: 'uploadCancelled',
      code: 'pc_upload_cancelled',
    })
  })

  it('rule 9 formatUnsupported: the forward-compatible format codes', () => {
    expect(classifyProjectFailure(coded('pc_format_unsupported'), 'pc').class).toBe('formatUnsupported')
    expect(classifyProjectFailure(coded('pc_unsupported_format'), 'pc').class).toBe('formatUnsupported')
  })

  it('rule 10 fileNotReady: still parsing / library preparing', () => {
    expect(classifyProjectFailure(coded('pc_content_not_indexed'), 'pc').class).toBe('fileNotReady')
    expect(classifyProjectFailure(coded('pc_library_not_ready'), 'pc').class).toBe('fileNotReady')
  })

  it('rule 11 fileIndexFailed: the forward-compatible index-failure codes', () => {
    expect(classifyProjectFailure(coded('pc_index_failed'), 'pc').class).toBe('fileIndexFailed')
    expect(classifyProjectFailure(coded('pc_file_index_failed'), 'pc').class).toBe('fileIndexFailed')
  })

  it('rule 12 fileNotFound: the addressed file is gone', () => {
    expect(classifyProjectFailure(coded('pc_not_found'), 'pc')).toEqual({
      class: 'fileNotFound',
      code: 'pc_not_found',
    })
  })

  it('rule 13 localSaveFailed: the device-side save/download boundary codes', () => {
    expect(classifyProjectFailure(coded('pc_local_file_failed'), 'pc').class).toBe('localSaveFailed')
    expect(classifyProjectFailure(coded('pc_download_failed'), 'pc').class).toBe('localSaveFailed')
  })

  it('rule 14 unknown: anything unmatched (validation errors included)', () => {
    expect(classifyProjectFailure(coded('pc_validation_error'), 'pc')).toEqual({
      class: 'unknown',
      code: 'pc_validation_error',
    })
    expect(classifyProjectFailure(new Error('no code at all'), 'pm')).toEqual({ class: 'unknown', code: null })
  })

  it('first hit wins: signin beats forbidden beats offline for a multi-shape failure', () => {
    // A 401-carrying error whose code also reads offline-ish must stay signin.
    expect(classifyProjectFailure(coded('TIMEOUT', 401), 'pc').class).toBe('signinRequired')
    // Forbidden beats service codes.
    expect(classifyProjectFailure(coded('prj_forbidden', 500), 'pm').class).toBe('forbidden')
  })

  it('the hint wins over the error own code (renderer pre-decodes the bridge marker)', () => {
    expect(classifyProjectFailure(coded('irrelevant'), 'pc', 'pc_network_unreachable')).toEqual({
      class: 'offline',
      code: 'pc_network_unreachable',
    })
  })
})

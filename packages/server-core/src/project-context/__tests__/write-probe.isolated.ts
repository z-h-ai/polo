import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { AdminError } from '@polo-ai/shared/admin'
import type { RequestContext } from '@polo-ai/server-core/transport'
import type { TrustedProductSpaceSummary } from '@polo-ai/shared/product-spaces'
import {
  chatTransferUploadOneFile,
  invalidateProjectFilesWritable,
  PC_WRITE_PROBE_FAILURE_TTL_MS,
  probeProjectFilesWritable,
  resetProjectContextActiveProductSpaceReaderForTests,
  resetProjectContextAdminForTests,
  resetProjectFilesWritableProbeForTests,
  setProjectContextActiveProductSpaceReaderForTests,
  setProjectContextAdminForTests,
  setProjectWriteProbeWaitCapForTests,
} from '../service'
import type { HandlerDeps } from '../../handlers/handler-deps'
import type { ISessionManager } from '../../handlers/session-manager-interface'
import {
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
} from '../../runtime/product-space-executions'
import {
  setSyncTrustedProductSpaceAccountId,
  setTrustedProductSpaceAccountProvider,
} from '../../handlers/rpc/trusted-product-space-account'

/**
 * POO-358 (POL-379 rules 11/17/18) — the trusted process's project WRITE
 * probe and the chat-upload policy refusal mapping:
 *
 * - `probeProjectFilesWritable` shares ONE admin capabilities answer per
 *   (space, project) for the TTL, answers "writable" on ANY probe failure
 *   (never cached), and `invalidateProjectFilesWritable` drops the verdict;
 * - `chatTransferUploadOneFile` maps a `pc_forbidden` refusal onto the fixed
 *   `no_write_permission` reason (rule 18: the result line says 没有权限,
 *   never 服务不可用) and invalidates the probe so the NEXT turn's tool
 *   visibility follows the new policy.
 */

const ACCOUNT_ID = 'account-probe'
const SPACE_ID = 'space-probe'
const PROJECT_ID = 'project-probe'
const WORKSPACE_ID = 'ws-probe'

const ENTERPRISE_SPACE = {
  id: SPACE_ID,
  kind: 'enterprise',
  enterpriseId: 'ent-probe',
  name: 'Probe Project',
  role: 'member',
  accessMode: 'active',
  payer: { kind: 'enterprise', enterpriseId: 'ent-probe' },
} as unknown as TrustedProductSpaceSummary

function makeDeps(): HandlerDeps<ISessionManager> {
  return {
    sessionManager: {
      getWorkspaces: () => [{ id: WORKSPACE_ID }],
    },
    platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
  } as unknown as HandlerDeps<ISessionManager>
}

const ctx = (): RequestContext => ({ clientId: 'c1', workspaceId: WORKSPACE_ID, webContentsId: null })

const CAPS_BASE = {
  featureEnabled: true,
  role: 'member',
  canManage: false,
  library: { status: 'ready' },
  limits: { maxUploadBytes: 100, downloadUrlTtlSeconds: 60 },
}

beforeEach(() => {
  setRuntimeActiveProductSpace(SPACE_ID, 'enterprise')
  setRuntimeActiveProductSpaceAccount(ACCOUNT_ID)
  setSyncTrustedProductSpaceAccountId(ACCOUNT_ID)
  setTrustedProductSpaceAccountProvider(async () => ACCOUNT_ID)
  setProjectContextActiveProductSpaceReaderForTests((accountId, productSpaceId) => {
    if (accountId !== ACCOUNT_ID || productSpaceId !== SPACE_ID) return null
    return ENTERPRISE_SPACE
  })
})

afterEach(() => {
  setProjectWriteProbeWaitCapForTests(null)
  resetProjectContextActiveProductSpaceReaderForTests()
  resetProjectContextAdminForTests()
  resetProjectFilesWritableProbeForTests()
  setRuntimeActiveProductSpace(null)
  setSyncTrustedProductSpaceAccountId(null)
  setTrustedProductSpaceAccountProvider(async () => null)
})

describe('probeProjectFilesWritable (POO-358 rule 17)', () => {
  it('answers caps.canShare: managers-only member not writable, manager writable, personal writable', async () => {
    let canShare = false
    let calls = 0
    setProjectContextAdminForTests({
      capabilities: async () => {
        calls += 1
        return { ...CAPS_BASE, canShare }
      },
    } as never)

    // A plain member under 仅管理员可编辑.
    expect(await probeProjectFilesWritable(SPACE_ID, PROJECT_ID)).toBe(false)
    // The manager of the same project (canShare = policy everyone OR manage).
    canShare = true
    invalidateProjectFilesWritable(SPACE_ID, PROJECT_ID)
    expect(await probeProjectFilesWritable(SPACE_ID, PROJECT_ID)).toBe(true)
    expect(calls).toBe(2)
  })

  it('caches ONE wire read per (space, project) for the TTL; invalidation forces a fresh read', async () => {
    let calls = 0
    setProjectContextAdminForTests({
      capabilities: async () => {
        calls += 1
        return { ...CAPS_BASE, canShare: true }
      },
    } as never)

    expect(await probeProjectFilesWritable(SPACE_ID, PROJECT_ID)).toBe(true)
    // Same key again: the cached verdict answers without a second wire call.
    expect(await probeProjectFilesWritable(SPACE_ID, PROJECT_ID)).toBe(true)
    expect(calls).toBe(1)

    invalidateProjectFilesWritable(SPACE_ID, PROJECT_ID)
    expect(await probeProjectFilesWritable(SPACE_ID, PROJECT_ID)).toBe(true)
    expect(calls).toBe(2)

    // A DIFFERENT project never shares the answer.
    expect(await probeProjectFilesWritable(SPACE_ID, 'project-other')).toBe(true)
    expect(calls).toBe(3)
  })

  it('a probe FAILURE answers WRITABLE with a SHORT negative cache (review fix m3); recovery lands the real verdict', async () => {
    let fail = true
    let calls = 0
    setProjectContextAdminForTests({
      capabilities: async () => {
        calls += 1
        if (fail) throw new Error('admin down')
        return { ...CAPS_BASE, canShare: false }
      },
    } as never)

    // Time shim for the negative-cache TTL arithmetic (restored below).
    const realNow = Date.now
    let clockSkewMs = 0
    Date.now = () => realNow() + clockSkewMs

    try {
      // Fail-open at the visibility layer: the admin re-judges every call.
      expect(await probeProjectFilesWritable(SPACE_ID, PROJECT_ID)).toBe(true)
      // Review fix (m3): within the SHORT failure TTL the fail-open verdict
      // is shared — a burst of sends while the admin is down pays ONE
      // timeout, not one per turn.
      expect(await probeProjectFilesWritable(SPACE_ID, PROJECT_ID)).toBe(true)
      expect(calls).toBe(1)

      // Past the failure TTL the negative cache is gone: the outage answer
      // never hardened into a long-lived verdict, the wire is re-asked (and
      // still fails → still writable, re-cached for another short TTL).
      clockSkewMs = PC_WRITE_PROBE_FAILURE_TTL_MS + 1
      expect(await probeProjectFilesWritable(SPACE_ID, PROJECT_ID)).toBe(true)
      expect(calls).toBe(2)

      // Recovery lands the real verdict.
      fail = false
      clockSkewMs = 2 * (PC_WRITE_PROBE_FAILURE_TTL_MS + 1)
      expect(await probeProjectFilesWritable(SPACE_ID, PROJECT_ID)).toBe(false)
      expect(await probeProjectFilesWritable(SPACE_ID, PROJECT_ID)).toBe(false)
      expect(calls).toBe(3)
    } finally {
      Date.now = realNow
    }
  })

  // POO-358 review fix (m1): the probe cache partitions per account — a
  // second account in the same trusted process never adopts the first one's
  // still-fresh verdict.
  it('the cache is keyed per ACCOUNT: another account re-reads', async () => {
    let calls = 0
    setProjectContextAdminForTests({
      capabilities: async () => {
        calls += 1
        return { ...CAPS_BASE, canShare: false }
      },
    } as never)

    expect(await probeProjectFilesWritable(SPACE_ID, PROJECT_ID, ACCOUNT_ID)).toBe(false)
    expect(await probeProjectFilesWritable(SPACE_ID, PROJECT_ID, ACCOUNT_ID)).toBe(false)
    expect(calls).toBe(1)
    // A different account is a different key: one fresh wire read.
    expect(await probeProjectFilesWritable(SPACE_ID, PROJECT_ID, 'account-other')).toBe(false)
    expect(calls).toBe(2)
  })
})

/**
 * POO-496 B2 — the probe's own wait cap. The send path awaits this probe
 * before every project turn; a hanging or slow capabilities read (or the
 * admin client's retry budget behind it) must never stall the send. The
 * wait is capped: the underlying request still flies and fills the cache
 * normally, a capped caller answers from the LAST KNOWN cache conclusion
 * (even expired) or — with no conclusion at all — the fail-open `true`,
 * and NO cache entry is written by the cap path itself.
 */
describe('probeProjectFilesWritable wait cap (POO-496 B2)', () => {
  it('capabilities never settle: the probe answers fail-open true within the cap, and the next call is capped the same way', async () => {
    let calls = 0
    setProjectContextAdminForTests({
      capabilities: () => {
        calls += 1
        return new Promise<never>(() => {})
      },
    } as never)

    // The test seam shortens the cap (150ms) instead of burning the 3s
    // default per call.
    setProjectWriteProbeWaitCapForTests(150)
    const startedAt = Date.now()
    expect(await probeProjectFilesWritable(SPACE_ID, PROJECT_ID)).toBe(true)
    const firstElapsed = Date.now() - startedAt
    expect(firstElapsed).toBeLessThan(2_000)

    // The underlying request is still in flight: the next caller is capped
    // the same way (never bound to a sibling's unbounded request promise).
    const secondStartedAt = Date.now()
    expect(await probeProjectFilesWritable(SPACE_ID, PROJECT_ID)).toBe(true)
    expect(Date.now() - secondStartedAt).toBeLessThan(2_000)
    expect(calls).toBe(1)
  })

  it('a pc_feature_disabled refusal answers writable and costs exactly one read (deterministic failure)', async () => {
    let calls = 0
    setProjectContextAdminForTests({
      capabilities: async () => {
        calls += 1
        throw new AdminError('feature disabled', 'pc_feature_disabled', { status: 503 })
      },
    } as never)

    // The deterministic refusal surfaces after ONE attempt (the AdminClient
    // layer owns the no-retry rule; the probe answers fail-open) and the
    // failure negative cache dedupes the immediate retry behind it.
    expect(await probeProjectFilesWritable(SPACE_ID, PROJECT_ID)).toBe(true)
    expect(await probeProjectFilesWritable(SPACE_ID, PROJECT_ID)).toBe(true)
    expect(calls).toBe(1)
  })

  it('after a capped wait the still-flying request fills the cache; the next probe is exact and free', async () => {
    let calls = 0
    setProjectContextAdminForTests({
      capabilities: () => new Promise(resolve => {
        calls += 1
        // Slower than the shortened cap: the first caller caps out, the
        // request keeps flying and lands the REAL verdict into the cache.
        setTimeout(() => resolve({ ...CAPS_BASE, canShare: false }), 400)
      }),
    } as never)

    setProjectWriteProbeWaitCapForTests(120)
    // Capped: fail-open true, nothing verdict-bearing cached by the cap path.
    expect(await probeProjectFilesWritable(SPACE_ID, PROJECT_ID)).toBe(true)
    // The real answer lands after the cap and fills the cache normally.
    await new Promise(resolve => setTimeout(resolve, 500))
    // Next probe: the exact verdict straight from the cache — no second read.
    expect(await probeProjectFilesWritable(SPACE_ID, PROJECT_ID)).toBe(false)
    expect(calls).toBe(1)
  })
})

describe('chatTransferUploadOneFile policy refusal (POO-358 rule 18)', () => {
  it('maps pc_forbidden onto no_write_permission and invalidates the cached write verdict', async () => {
    let canShare = true
    const capabilityCalls = 0
    setProjectContextAdminForTests({
      capabilities: async () => {
        void capabilityCalls
        return { ...CAPS_BASE, canShare }
      },
      createAsset: async () => {
        // The policy gate on the wire: a 403 with the pc code.
        throw new AdminError('policy refuses', 'pc_forbidden', { status: 403 })
      },
    } as never)

    // Warm the probe with the STALE everyone-editable verdict — under the
    // trusted account's key, exactly like the per-turn production probe
    // (review fix m1).
    expect(await probeProjectFilesWritable(SPACE_ID, PROJECT_ID, ACCOUNT_ID)).toBe(true)
    canShare = false
    // ...the upload is refused with the precise reason...
    const result = await chatTransferUploadOneFile(makeDeps(), ctx(), {
      workspaceId: WORKSPACE_ID,
      productSpaceId: SPACE_ID,
      projectId: PROJECT_ID,
      filePath: '/tmp/poo358-nonexistent-upload.bin',
      name: 'refused.bin',
      sizeBytes: 3,
      checksumSha256: 'aa'.repeat(32),
      mode: 'create',
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toBe('no_write_permission')
    }
    // ...and the stale verdict is gone: the next probe reads the NEW policy.
    expect(await probeProjectFilesWritable(SPACE_ID, PROJECT_ID, ACCOUNT_ID)).toBe(false)
  })

  it('a pc_validation_error refusal keeps the generic service_unavailable mapping', async () => {
    setProjectContextAdminForTests({
      capabilities: async () => ({ ...CAPS_BASE, canShare: true }),
      createAsset: async () => {
        throw new AdminError('bad payload', 'pc_validation_error', { status: 422 })
      },
    } as never)

    const result = await chatTransferUploadOneFile(makeDeps(), ctx(), {
      workspaceId: WORKSPACE_ID,
      productSpaceId: SPACE_ID,
      projectId: PROJECT_ID,
      filePath: '/tmp/poo358-nonexistent-upload.bin',
      name: 'broken.bin',
      sizeBytes: 3,
      checksumSha256: 'aa'.repeat(32),
      mode: 'create',
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toBe('service_unavailable')
    }
  })
})

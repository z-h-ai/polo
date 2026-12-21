/**
 * POO-450 (U7, mechanism 1) — the capability matrix as a TOTAL pure function,
 * verified over the FULL input cross product plus targeted matrix cells.
 *
 * Run per-file: `bun test ./apps/electron/src/renderer/components/file-editor/__tests__/editability.isolated.ts`
 */

import { describe, expect, it } from 'bun:test'
import { resolveFileEditorPolicy, MARKDOWN_SOURCE_ONLY_BYTES, FILE_EDITOR_READONLY_BYTES } from '../editability'
import type { FileEditorPolicy, FileEditorPolicyInput } from '../editability'
import type { FileEditorFormat } from '../file-selection'

const FORMATS: FileEditorFormat[] = ['markdown', 'text', 'pptx', 'docx', 'xlsx', 'pdf', 'other']

const SIZES = [
  0,
  100,
  MARKDOWN_SOURCE_ONLY_BYTES,
  MARKDOWN_SOURCE_ONLY_BYTES + 1,
  FILE_EDITOR_READONLY_BYTES,
  FILE_EDITOR_READONLY_BYTES + 1,
]

/** project × asset-state combos (undefined project = session/local file). */
const PROJECTS: FileEditorPolicyInput['project'][] = [
  undefined,
  { fileEditPolicy: 'everyone', myRole: 'member', assetStatus: 'active' },
  { fileEditPolicy: 'everyone', myRole: 'owner', assetStatus: 'active' },
  { fileEditPolicy: 'managers', myRole: 'manager', assetStatus: 'active' },
  { fileEditPolicy: 'managers', myRole: 'member', assetStatus: 'active' },
  { fileEditPolicy: 'managers', assetStatus: 'archived' },
  { fileEditPolicy: 'everyone', myRole: 'member', trashedAt: '2026-01-01T00:00:00Z' },
  { fileEditPolicy: 'everyone', myRole: 'member', assetStatus: 'archived' },
]

const LEASES: FileEditorPolicyInput['lease'][] = [
  null,
  { availability: 'available' },
  { availability: 'available', heldByOther: true },
  { availability: 'unavailable' },
  { availability: 'unknown' },
]

const WRITE_SCOPES: FileEditorPolicyInput['writeScope'][] = ['own', 'external', 'blocked']
const NOT_UTF8 = [false, true]
const OFFICE_FALLBACK = [false, true]
const PLAN_MODES = [false, true]

function policyOf(input: FileEditorPolicyInput): FileEditorPolicy {
  return resolveFileEditorPolicy(input)
}

/** Structural invariants that must hold over EVERY combination. */
function assertInvariants(input: FileEditorPolicyInput, policy: FileEditorPolicy): void {
  const isOffice = input.format === 'pptx' || input.format === 'docx' || input.format === 'xlsx'
  const isTextFamily = input.format === 'markdown' || input.format === 'text'
  const overCap = (input.sizeBytes ?? 0) > FILE_EDITOR_READONLY_BYTES
  const assetGone = input.project?.trashedAt != null
    || (input.project?.assetStatus !== undefined && input.project.assetStatus !== 'active')
  const policyForbidden = input.project?.fileEditPolicy === 'managers'
    && input.project.myRole !== 'owner' && input.project.myRole !== 'manager'
  const leaseHeld = input.lease?.availability === 'available' && input.lease.heldByOther === true
  const leaseDegraded = !input.lease || input.lease.availability !== 'available'

  // Affordance/mode consistency + a reason whenever an affordance is blocked.
  expect(policy.directEditMode === 'none').toBe(!policy.directEdit)
  if (!policy.directEdit) expect(policy.directEditBlockedReason).toBeDefined()
  if (!policy.pointAndSay) expect(policy.pointAndSayBlockedReason).toBeDefined()

  // Location wiring.
  expect(policy.writeGrantRequired).toBe(input.writeScope === 'external')
  expect(policy.writeBlocked).toBe(input.writeScope === 'blocked')
  if (policy.writeBlocked) expect(policy.directEdit).toBe(false)

  // Plan mode only flips the assistant-write expectation.
  expect(policy.planModeOnly).toBe(input.planMode === true)

  // Project-asset read-only state blocks everything.
  if (assetGone) {
    expect(policy.directEdit).toBe(false)
    expect(policy.pointAndSay).toBe(false)
    expect(policy.selectionAllowed).toBe(false)
  }

  // managers-only policy blocks the member affordances; it never touches the
  // selection affordance itself (compare against the same input under an
  // open policy).
  if (policyForbidden && !assetGone) {
    expect(policy.directEdit).toBe(false)
    expect(policy.pointAndSay).toBe(false)
    expect(policy.selectionAllowed).toBe(
      policyOf({ ...input, project: { ...input.project, fileEditPolicy: 'everyone' } }).selectionAllowed,
    )
  }

  // Lease held by another closes direct edit but never point-and-say.
  if (leaseHeld && !assetGone && !policyForbidden) {
    expect(policy.directEdit).toBe(false)
    expect(policy.pointAndSay).toBe(
      policyOf({ ...input, lease: { availability: 'available' } }).pointAndSay,
    )
  }
  // Degraded lease layer must be indistinguishable from no lease (UEE-34).
  if (leaseDegraded) {
    expect(policyOf({ ...input, lease: null })).toEqual(policy)
  }

  // Per-format capability cells.
  if (input.format === 'other') {
    expect(policy.directEdit).toBe(false)
    expect(policy.pointAndSay).toBe(false)
    expect(policy.selectionAllowed).toBe(false)
  }
  if (!isTextFamily) expect(policy.directEdit).toBe(false)
  if (input.format === 'pdf') {
    expect(policy.pointAndSayMode).toBe('reference')
  } else {
    expect(policy.pointAndSayMode).toBe('in-place')
  }
  if (isOffice && !assetGone && !policyForbidden) {
    expect(policy.pointAndSay).toBe(!input.officeRenderFallback)
    expect(policy.selectionAllowed).toBe(!input.officeRenderFallback)
  }
  if (input.format === 'markdown' && !assetGone && !policyForbidden && !leaseHeld) {
    if (overCap || input.writeScope === 'blocked') {
      expect(policy.directEdit).toBe(false)
    } else {
      expect(policy.directEdit).toBe(true)
      expect(policy.directEditMode).toBe(
        (input.sizeBytes ?? 0) > MARKDOWN_SOURCE_ONLY_BYTES ? 'source' : 'wysiwyg',
      )
    }
  }
  if (input.format === 'text' && !assetGone && !policyForbidden && !leaseHeld) {
    if (input.notUtf8) {
      expect(policy.directEdit).toBe(false)
      expect(policy.pointAndSay).toBe(false)
      expect(policy.selectionAllowed).toBe(false)
    } else if (!overCap && input.writeScope !== 'blocked') {
      expect(policy.directEdit).toBe(true)
      expect(policy.directEditMode).toBe('plain-text')
    }
  }
}

describe('POO-450 U7 capability matrix: full input cross product', () => {
  it('holds every invariant for all 40,320 combinations', () => {
    let count = 0
    for (const format of FORMATS) {
      for (const sizeBytes of SIZES) {
        for (const project of PROJECTS) {
          for (const lease of LEASES) {
            for (const writeScope of WRITE_SCOPES) {
              for (const notUtf8 of NOT_UTF8) {
                for (const officeRenderFallback of OFFICE_FALLBACK) {
                  for (const planMode of PLAN_MODES) {
                    const input: FileEditorPolicyInput = {
                      format,
                      sizeBytes,
                      notUtf8,
                      officeRenderFallback,
                      planMode,
                      lease,
                      writeScope,
                      ...(project ? { project } : {}),
                    }
                    assertInvariants(input, policyOf(input))
                    count += 1
                  }
                }
              }
            }
          }
        }
      }
    }
    expect(count).toBe(7 * 6 * 8 * 5 * 3 * 2 * 2 * 2)
  })
})

describe('POO-450 U7 capability matrix: the pinned cells (mechanism 1 table)', () => {
  const base: FileEditorPolicyInput = { format: 'markdown', sizeBytes: 100, writeScope: 'own' }

  it('markdown: wysiwyg ≤512KB, source-only beyond, read-only >10MiB', () => {
    expect(policyOf(base)).toMatchObject({ directEdit: true, directEditMode: 'wysiwyg', pointAndSay: true, selectionAllowed: true })
    expect(policyOf({ ...base, sizeBytes: MARKDOWN_SOURCE_ONLY_BYTES + 1 })).toMatchObject({ directEdit: true, directEditMode: 'source' })
    expect(policyOf({ ...base, sizeBytes: FILE_EDITOR_READONLY_BYTES + 1 })).toMatchObject({
      directEdit: false, directEditBlockedReason: 'file-too-large', pointAndSay: false, selectionAllowed: false,
    })
  })

  it('text: plain text; non-UTF-8 is read-only', () => {
    expect(policyOf({ ...base, format: 'text' })).toMatchObject({ directEdit: true, directEditMode: 'plain-text', pointAndSay: true })
    expect(policyOf({ ...base, format: 'text', notUtf8: true })).toMatchObject({
      directEdit: false, directEditBlockedReason: 'not-utf8', pointAndSay: false, pointAndSayBlockedReason: 'not-utf8', selectionAllowed: false,
    })
  })

  it('office: no direct edit; point-and-say unless the text version fell back', () => {
    expect(policyOf({ ...base, format: 'xlsx' })).toMatchObject({
      directEdit: false, directEditBlockedReason: 'format-not-supported', pointAndSay: true, selectionAllowed: true,
    })
    expect(policyOf({ ...base, format: 'docx', officeRenderFallback: true })).toMatchObject({
      pointAndSay: false, pointAndSayBlockedReason: 'office-render-fallback', selectionAllowed: false,
    })
  })

  it('pdf: reference-only point-and-say, never direct edit', () => {
    expect(policyOf({ ...base, format: 'pdf' })).toMatchObject({
      directEdit: false, pointAndSay: true, pointAndSayMode: 'reference', selectionAllowed: true,
    })
  })

  it('html/image (other): nothing at all', () => {
    expect(policyOf({ ...base, format: 'other' })).toMatchObject({
      directEdit: false, pointAndSay: false, selectionAllowed: false, pointAndSayBlockedReason: 'format-not-supported',
    })
  })

  it('lease held by another: direct edit off, point-and-say still on', () => {
    const held = policyOf({ ...base, lease: { availability: 'available', heldByOther: true } })
    expect(held.directEdit).toBe(false)
    expect(held.directEditBlockedReason).toBe('lease-held-by-other')
    expect(held.pointAndSay).toBe(true)
  })

  it('lease backend unavailable: never blocks (UEE-34 degradation)', () => {
    for (const availability of ['unavailable', 'unknown'] as const) {
      expect(policyOf({ ...base, lease: { availability } })).toEqual(policyOf(base))
    }
  })

  it('plan mode: sendable, assistant writes nothing', () => {
    const policy = policyOf({ ...base, planMode: true })
    expect(policy.pointAndSay).toBe(true)
    expect(policy.planModeOnly).toBe(true)
  })

  it('managers-only policy: member blocked, manager/owner fine', () => {
    const member = policyOf({ ...base, project: { fileEditPolicy: 'managers', myRole: 'member', assetStatus: 'active' } })
    expect(member.directEditBlockedReason).toBe('policy-forbidden')
    expect(member.pointAndSayBlockedReason).toBe('policy-forbidden')
    expect(member.selectionAllowed).toBe(true)
    expect(policyOf({ ...base, project: { fileEditPolicy: 'managers', myRole: 'manager', assetStatus: 'active' } }).pointAndSay).toBe(true)
  })

  it('project asset not active / trashed: fully read-only, no selection', () => {
    expect(policyOf({ ...base, project: { fileEditPolicy: 'everyone', myRole: 'owner', assetStatus: 'archived' } })).toMatchObject({
      directEdit: false, directEditBlockedReason: 'asset-not-active', pointAndSay: false, selectionAllowed: false,
    })
    expect(policyOf({ ...base, project: { fileEditPolicy: 'everyone', myRole: 'owner', trashedAt: '2026-01-01T00:00:00Z' } })).toMatchObject({
      directEditBlockedReason: 'asset-trashed', pointAndSay: false, selectionAllowed: false,
    })
  })

  it('location wiring: external needs a grant, blocked kills direct edit and point-and-say', () => {
    expect(policyOf({ ...base, writeScope: 'external' })).toMatchObject({ writeGrantRequired: true, writeBlocked: false, directEdit: true })
    expect(policyOf({ ...base, writeScope: 'blocked' })).toMatchObject({
      writeBlocked: true, directEdit: false, directEditBlockedReason: 'location-blocked', pointAndSay: false, pointAndSayBlockedReason: 'location-blocked',
    })
    // PDF reference mode does not touch the original — the blocked scope does
    // not gate the send.
    expect(policyOf({ format: 'pdf', writeScope: 'blocked' }).pointAndSay).toBe(true)
  })
})

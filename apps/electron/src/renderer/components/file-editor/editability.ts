/**
 * POO-450 (U7, mechanism 1): the capability matrix as ONE pure function.
 *
 * 可编辑性 = 格式能力 × 项目策略（fileEditPolicy+角色，服务端写门仍是权威）
 *          × 租约 × 计划模式 × 后台降级 × 资产只读 × 位置授权。
 *
 * Every input that a later unit wires (lease — U3/U12; external grant — U12;
 * project policy fields — U8/U12) is expressed as a local type here so the
 * matrix is fully testable before those contracts land. The verdict of THIS
 * function only gates the editor surface's affordances; the trusted-side write
 * pipeline (U2) re-checks scope, grants and rev on every actual write.
 */

import type { FileEditorFormat } from './file-selection'

/** Markdown beyond this size edits as source only (mechanism 1). */
export const MARKDOWN_SOURCE_ONLY_BYTES = 512 * 1024
/** Nothing is editable beyond this size (mechanism 1; matches the 10 MiB write cap). */
export const FILE_EDITOR_READONLY_BYTES = 10 * 1024 * 1024

/** Why the surface blocks an affordance. First blocker wins per affordance. */
export type FileEditorBlockReason =
  | 'format-not-supported'
  | 'policy-forbidden'
  | 'asset-not-active'
  | 'asset-trashed'
  | 'lease-held-by-other'
  | 'file-too-large'
  | 'not-utf8'
  | 'office-render-fallback'
  | 'location-blocked'

/**
 * Edit-lease state, expressed locally until U3/U12 wire the real contract.
 * `null` = the lease layer is not wired in this surface — behaves exactly like
 * a degraded backend (UEE-34: never blocks).
 */
export interface FileEditorLeaseInput {
  /** 'unavailable'/'unknown' never blocks (backend degradation / not wired yet). */
  availability: 'available' | 'unavailable' | 'unknown'
  /** Someone else holds the lease → direct edit off, point-and-say still on. */
  heldByOther?: boolean
}

export interface FileEditorPolicyInput {
  format: FileEditorFormat
  /** File size in bytes; 0/undefined when unknown (size gates then don't fire). */
  sizeBytes?: number
  /** Text-family file does not decode as UTF-8 (describe/readText verdict). */
  notUtf8?: boolean
  /** Office viewer fell back to the extracted-text version (no selection/input). */
  officeRenderFallback?: boolean
  /** Project asset context — absent for session/local files. */
  project?: {
    fileEditPolicy?: 'everyone' | 'managers'
    myRole?: 'owner' | 'manager' | 'member'
    /** Admin asset status; anything but 'active' is read-only (裁决 2). */
    assetStatus?: string
    /** Recycle-bin marker — read-only regardless of status. */
    trashedAt?: string | null
  }
  /** Session is in plan (safe) mode: point-and-say sends, the assistant writes nothing. */
  planMode?: boolean
  /** Edit-lease layer; null = not wired (degrades open, UEE-34). */
  lease?: FileEditorLeaseInput | null
  /** Location verdict from `file:edit describe` (U2). */
  writeScope?: 'own' | 'external' | 'blocked'
}

export interface FileEditorPolicy {
  /** User can edit the file directly (markdown WYSIWYG/source or plain text). */
  directEdit: boolean
  /** How direct editing renders ('none' when directEdit is false). */
  directEditMode: 'wysiwyg' | 'source' | 'plain-text' | 'none'
  /** User can point-and-say (mini input on a selection / rule instruction). */
  pointAndSay: boolean
  /** What a point-and-say instruction does to the file. */
  pointAndSayMode: 'in-place' | 'reference'
  /** Viewer adapters may offer selection capture (opt-in; no context = no DOM). */
  selectionAllowed: boolean
  /** First blocker for direct edit, when directEdit is false. */
  directEditBlockedReason?: FileEditorBlockReason
  /** First blocker for point-and-say, when pointAndSay is false. */
  pointAndSayBlockedReason?: FileEditorBlockReason
  /** Assistant writes are suppressed (plan mode) — the send still goes out. */
  planModeOnly: boolean
  /** Writes land only after an external-location grant (U12 card). */
  writeGrantRequired: boolean
  /** Nothing can ever be written from this surface (blocked territory). */
  writeBlocked: boolean
}

/** POO-450 (U12): why a project ASSET is read-only right now (回收站 /
 * 非 active — 裁决 2), null when writable. Exported for the tab-surface
 * notice (ProjectFileTabContent top bar) and its direct unit tests. */
export function projectAssetReadOnlyReason(project: FileEditorPolicyInput['project']): FileEditorBlockReason | null {
  if (!project) return null
  if (project.trashedAt) return 'asset-trashed'
  if (project.assetStatus !== undefined && project.assetStatus !== 'active') return 'asset-not-active'
  return null
}

/** POO-450 (U12): why the project POLICY blocks this role (managers 策略下
 * 非管理员), null when the role may edit. Exported for the tab-surface
 * notice and its direct unit tests. */
export function projectPolicyBlockedReason(project: FileEditorPolicyInput['project']): FileEditorBlockReason | null {
  if (!project) return null
  if (project.fileEditPolicy !== 'managers') return null
  return project.myRole === 'owner' || project.myRole === 'manager' ? null : 'policy-forbidden'
}

function leaseBlocksDirectEdit(lease: FileEditorPolicyInput['lease']): boolean {
  return !!lease && lease.availability === 'available' && lease.heldByOther === true
}

/**
 * Resolve the capability matrix. Pure; total over the input space; every
 * blocked affordance carries the FIRST reason in a fixed precedence
 * (asset state → project policy → lease → per-format limits → location).
 */
export function resolveFileEditorPolicy(input: FileEditorPolicyInput): FileEditorPolicy {
  const { format } = input
  const sizeBytes = input.sizeBytes ?? 0
  const overReadOnlyCap = sizeBytes > FILE_EDITOR_READONLY_BYTES
  const markdownSourceOnly = format === 'markdown' && sizeBytes > MARKDOWN_SOURCE_ONLY_BYTES
  const writeGrantRequired = input.writeScope === 'external'
  const writeBlocked = input.writeScope === 'blocked'

  const assetReason = projectAssetReadOnlyReason(input.project)
  const policyReason = projectPolicyBlockedReason(input.project)
  const leaseHeld = leaseBlocksDirectEdit(input.lease)

  // ---- point-and-say ----
  let pointAndSay: boolean
  let pointAndSayBlockedReason: FileEditorBlockReason | undefined
  if (assetReason) {
    pointAndSay = false
    pointAndSayBlockedReason = assetReason
  } else if (policyReason) {
    pointAndSay = false
    pointAndSayBlockedReason = policyReason
  } else if (format === 'other') {
    pointAndSay = false
    pointAndSayBlockedReason = 'format-not-supported'
  } else if (format === 'pptx' || format === 'docx' || format === 'xlsx') {
    if (input.officeRenderFallback) {
      pointAndSay = false
      pointAndSayBlockedReason = 'office-render-fallback'
    } else {
      pointAndSay = true
    }
  } else if (format === 'pdf') {
    // Reference-only: the assistant forks a new file, the original stays put —
    // the original's write scope does not gate the send.
    pointAndSay = true
  } else if (overReadOnlyCap) {
    pointAndSay = false
    pointAndSayBlockedReason = 'file-too-large'
  } else if (input.notUtf8) {
    pointAndSay = false
    pointAndSayBlockedReason = 'not-utf8'
  } else if (writeBlocked) {
    pointAndSay = false
    pointAndSayBlockedReason = 'location-blocked'
  } else {
    pointAndSay = true
  }

  // ---- direct edit ----
  let directEdit: boolean
  let directEditMode: FileEditorPolicy['directEditMode']
  let directEditBlockedReason: FileEditorBlockReason | undefined
  if (assetReason) {
    directEdit = false
    directEditMode = 'none'
    directEditBlockedReason = assetReason
  } else if (policyReason) {
    directEdit = false
    directEditMode = 'none'
    directEditBlockedReason = policyReason
  } else if (leaseHeld) {
    directEdit = false
    directEditMode = 'none'
    directEditBlockedReason = 'lease-held-by-other'
  } else if (format === 'markdown') {
    if (overReadOnlyCap) {
      directEdit = false
      directEditMode = 'none'
      directEditBlockedReason = 'file-too-large'
    } else if (writeBlocked) {
      directEdit = false
      directEditMode = 'none'
      directEditBlockedReason = 'location-blocked'
    } else {
      directEdit = true
      directEditMode = markdownSourceOnly ? 'source' : 'wysiwyg'
    }
  } else if (format === 'text') {
    if (overReadOnlyCap) {
      directEdit = false
      directEditMode = 'none'
      directEditBlockedReason = 'file-too-large'
    } else if (input.notUtf8) {
      directEdit = false
      directEditMode = 'none'
      directEditBlockedReason = 'not-utf8'
    } else if (writeBlocked) {
      directEdit = false
      directEditMode = 'none'
      directEditBlockedReason = 'location-blocked'
    } else {
      directEdit = true
      directEditMode = 'plain-text'
    }
  } else {
    // pptx/docx/xlsx/pdf/other are never direct-editable on this surface.
    directEdit = false
    directEditMode = 'none'
    directEditBlockedReason = 'format-not-supported'
  }

  // ---- selection capture ----
  let selectionAllowed: boolean
  if (assetReason) {
    selectionAllowed = false
  } else if (format === 'other') {
    selectionAllowed = false
  } else if (format === 'pptx' || format === 'docx' || format === 'xlsx') {
    selectionAllowed = !input.officeRenderFallback
  } else if (format === 'pdf') {
    selectionAllowed = true
  } else {
    selectionAllowed = !overReadOnlyCap && !input.notUtf8
  }

  return {
    directEdit,
    directEditMode,
    pointAndSay,
    pointAndSayMode: format === 'pdf' ? 'reference' : 'in-place',
    selectionAllowed,
    ...(directEditBlockedReason ? { directEditBlockedReason } : {}),
    ...(pointAndSayBlockedReason ? { pointAndSayBlockedReason } : {}),
    planModeOnly: input.planMode === true,
    writeGrantRequired,
    writeBlocked,
  }
}

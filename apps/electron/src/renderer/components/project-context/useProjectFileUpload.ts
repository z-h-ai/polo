import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import type { PcAssetDto, PcAssetListResponse } from '@polo-ai/shared/protocol'
import { PC_LIST_LIMIT_DEFAULT } from '@polo-ai/shared/protocol'
import type { FileAttachment } from '../../../shared/types'
import { AssetUploadPrepError, basenameOfPath, prepareAssetUploadFile } from './asset-upload-prep'
import { projectContextUploadErrorKey, uploadCopyInterpolation } from './AssetUploadDialog'
import { fileCopyInterpolation } from './project-failure-copy'
import { type PcScope } from './useProjectAssets'

/**
 * POO-367 unit 1/3 — the upload controller behind「保存到项目文件」
 * (POO-455: 一键直存 — direct save, no naming dialog).
 *
 * ONE place that knows the whole flow, so the entry points (turn footer,
 * markdown-preview card header, link context menu, right-pane tab menu —
 * later units) stay thin callbacks:
 *
 *   1. exact same-name dedupe against the CURRENT project library
 *      (`pcListAssets` view:'active' — the trash-excluding posture the files
 *      page itself uses);
 *   2. no conflict → `pcUploadFile({mode:'create'})`;
 *   3. conflict → the host (SaveToProjectDialogs) raises Q5-A and the user
 *      picks: 「更新为新版本」→ `mode:'replace'` with the assetId +
 *      expectedRevision the caller saw (CAS, protocol :157-175);
 *      「保留两份」→ an auto `-2` suffix (`-3`, `-4`, … on repeated clashes)
 *      followed by a create; 取消 → nothing. POO-455: this same-name gate is
 *      the ONLY dialog a save can raise;
 *   4. success → sonner toast whose「查看」action opens the asset in the
 *      conversation's RIGHT PANE (the library row's browserArea.openFile
 *      channel — the conversation view itself never jumps, POO-327 posture;
 *      the files view stays the fallback when no scope/browser area is
 *      live); failure → toast with a retry action and the status record
 *      removed, so no half state survives.
 *
 * Text artifacts have no file on disk: they are written through the existing
 * sanctioned attachment store (`storeAttachment` — the same channel the
 * removed POO-196 S-01 dialog used) because the upload RPC takes a PATH.
 * `beginTextSave` saves DIRECTLY under the derived name (reply heading /
 * first line) — the Q4-A naming dialog no longer opens (POO-455 Q3-B; the
 * dialog machinery stays mounted for the SaveToProjectDialogs host).
 * Metadata is always `source:{kind:'session'}` (Q4 备注: no source note —
 * the files page shows no provenance UI).
 *
 * The per-entry green state (Q6-B) lives in a module-level Map keyed by
 * `(projectId, originKey)` — a window-session memory, never persisted
 * (PFU-11: after a restart entries are idle again and a re-upload walks the
 * conflict dialog into a version bump).
 */

/* ------------------------------------------------------------------ */
/* Pure helpers (exported for the unit tests)                          */
/* ------------------------------------------------------------------ */

/** Characters the desktop filesystems reject in a file name. Control
 * characters are stripped separately by the sanitizer. */
const ILLEGAL_NAME_CHARS = /[/\\:*?"<>|]/g
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g

/** Cap for a name derived from reply text (a heading can be arbitrarily
 * long; a file name should not be). */
export const SAVE_TO_PROJECT_STEM_MAX = 80
/** General cap for any name this controller puts on the wire. */
export const SAVE_TO_PROJECT_NAME_MAX = 120

/** Cleans a raw display string into a legal cross-platform file name:
 * control characters out, illegal characters to `_`, whitespace collapsed,
 * leading/trailing dots and spaces stripped (Windows invalidates names that
 * begin or end with them), then length-capped. */
export function sanitizeFileName(raw: string, maxLength = SAVE_TO_PROJECT_NAME_MAX): string {
  const cleaned = raw
    .replace(CONTROL_CHARS, ' ')
    .replace(ILLEGAL_NAME_CHARS, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+/, '')
    .replace(/[.\s]+$/, '')
  if (cleaned.length <= maxLength) return cleaned
  return cleaned.slice(0, maxLength).replace(/[\s.]+$/, '')
}

/** Text saves are always Markdown: an existing `.md`/`.markdown` suffix is
 * kept (case-insensitive), any OTHER trailing extension is replaced — a
 * conversation artifact named 「方案.txt」 lands as 「方案.md」 — and a bare
 * stem gains `.md`. */
export function withMarkdownExtension(name: string): string {
  const trimmed = name.trim().replace(/\.+$/, '')
  if (/\.md$/i.test(trimmed)) return trimmed
  return `${trimmed.replace(/\.[a-z0-9]{1,12}$/i, '')}.md`
}

/**
 * The Q4-A default name: the reply's FIRST Markdown heading (setext-style
 * `#` ATX only), falling back to the first non-empty line. Styling
 * characters (emphasis, links, quotes) are stripped before sanitizing.
 * Returns '' when the text has nothing usable — the caller substitutes its
 * localized fallback.
 */
export function suggestedNameFromText(text: string): string {
  const lines = text.split(/\r?\n/)
  // Bound the scan: chat replies are short, and a pathological paste must
  // not make the dialog open crawl.
  const scanLimit = Math.min(lines.length, 200)
  let firstNonEmpty: string | null = null
  for (let index = 0; index < scanLimit; index++) {
    const trimmed = lines[index]?.trim() ?? ''
    if (!trimmed) continue
    if (firstNonEmpty === null) firstNonEmpty = trimmed
    const heading = /^#{1,6}\s+(.+)$/.exec(trimmed)
    if (heading) return sanitizeFileName(stripInlineMarkdown(heading[1]), SAVE_TO_PROJECT_STEM_MAX)
  }
  return firstNonEmpty ? sanitizeFileName(stripInlineMarkdown(firstNonEmpty), SAVE_TO_PROJECT_STEM_MAX) : ''
}

/** Removes the inline-markdown dressing a heading may carry: emphasis and
 * code markers, blockquote marks, images (dropped) and links (kept label). */
function stripInlineMarkdown(line: string): string {
  return line
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[#*_~`>]+/g, '')
}

/** Exact same-name match over an already-fetched asset page set. */
export function findExistingAsset(assets: readonly PcAssetDto[], name: string): PcAssetDto | null {
  return assets.find((asset) => asset.name === name) ?? null
}

const KEEP_BOTH_START = 2
const KEEP_BOTH_MAX = 99
/** A stem ending in a keep-both suffix THIS flow produced (`-2`, `-3`, …). */
const KEEP_BOTH_SUFFIX_RE = /-(\d+)$/

/**
 * 「保留两份」 naming for the user's ORIGINAL name: `-2` inserted before the
 * extension (`纪要-1214.md` → `纪要-1214-2.md`; `数据-11.md` → `数据-11-2.md`
 * — a trailing -N in the ORIGINAL name is just part of the name, never
 * bumped). Search upward (`-3`, `-4`, …) when a candidate is taken; a hard
 * cap falls back to a timestamped name so the loop cannot spin.
 */
export function keepBothName(originalName: string, takenNames: ReadonlySet<string>): string {
  // The caller only lands here on a clash, but stay honest: a name that is
  // not taken IS the answer.
  if (!takenNames.has(originalName)) return originalName
  const dot = originalName.lastIndexOf('.')
  const stem = dot > 0 ? originalName.slice(0, dot) : originalName
  const ext = dot > 0 ? originalName.slice(dot) : ''
  for (let n = KEEP_BOTH_START; n <= KEEP_BOTH_MAX; n++) {
    const candidate = `${stem}-${n}${ext}`
    if (!takenNames.has(candidate)) return candidate
  }
  return `${stem}-${Date.now()}${ext}`
}

/**
 * 「保留两份」 re-check for a name THIS flow produced (the previous round's
 * `-N` candidate lost the race between the scan and the upload): bump the
 * NUMERIC suffix we appended (`方案-2.md` taken → `方案-3.md`), never
 * nesting (`方案-2-2.md`). A name without our suffix shape is returned as-is
 * when free.
 */
export function bumpKeepBothSuffix(suffixedName: string, takenNames: ReadonlySet<string>): string {
  if (!takenNames.has(suffixedName)) return suffixedName
  const dot = suffixedName.lastIndexOf('.')
  const stem = dot > 0 ? suffixedName.slice(0, dot) : suffixedName
  const ext = dot > 0 ? suffixedName.slice(dot) : ''
  const existingSuffix = KEEP_BOTH_SUFFIX_RE.exec(stem)
  const baseStem = existingSuffix ? stem.slice(0, stem.length - existingSuffix[0].length) : stem
  const start = existingSuffix
    ? Math.max(KEEP_BOTH_START, Number(existingSuffix[1]) + 1)
    : KEEP_BOTH_START
  for (let n = start; n <= KEEP_BOTH_MAX; n++) {
    const candidate = `${baseStem}-${n}${ext}`
    if (!takenNames.has(candidate)) return candidate
  }
  return `${baseStem}-${Date.now()}${ext}`
}

/* ------------------------------------------------------------------ */
/* Exact-name scan over the current library                            */
/* ------------------------------------------------------------------ */

/** The exact-dedupe walk follows list pages; this bounds it
 * (100 × PC_LIST_LIMIT_DEFAULT rows per sweep) so a pathological library
 * cannot turn one click into an endless scan. */
export const SAVE_TO_PROJECT_SCAN_MAX_PAGES = 100

export interface AssetNameScan {
  /** The asset whose name equals the candidate exactly, when present. */
  exact: PcAssetDto | null
  /** Every name seen on the scanned pages — the taken set for keep-both. */
  names: string[]
  /** True when a sweep hit the page cap with more pages left. */
  truncated: boolean
}

type ListAssetsFn = (input: {
  workspaceId: string
  productSpaceId: string
  projectId: string
  view: 'active'
  q?: string
  limit?: number
  cursor?: string
}) => Promise<PcAssetListResponse>

/**
 * One paged sweep of the active list. `q` narrows the WIRE call when given;
 * `exactName` drives the CLIENT-side exact comparison (the one authoritative
 * check) and is kept separate so the no-q full-roster fallback still knows
 * which name it is hunting.
 */
async function sweepAssetNames(
  scope: PcScope,
  q: string | undefined,
  exactName: string | undefined,
  listAssets: ListAssetsFn,
): Promise<AssetNameScan> {
  const names = new Set<string>()
  let exact: PcAssetDto | null = null
  let cursor: string | undefined
  for (let page = 0; page < SAVE_TO_PROJECT_SCAN_MAX_PAGES; page++) {
    const response = await listAssets({
      workspaceId: scope.workspaceId,
      productSpaceId: scope.productSpaceId,
      projectId: scope.projectId,
      view: 'active',
      ...(q !== undefined ? { q } : {}),
      limit: PC_LIST_LIMIT_DEFAULT,
      cursor,
    })
    for (const asset of response.assets) {
      names.add(asset.name)
      if (!exact && asset.name === exactName) exact = asset
    }
    cursor = response.nextCursor
    if (!cursor) return { exact, names: [...names], truncated: false }
  }
  return { exact, names: [...names], truncated: true }
}

/**
 * Same-name dedupe against the CURRENT library (view:'active' — the same
 * trash-excluding posture as the files page), mirroring the facade's D5
 * posture: `q` narrows first; when the q sweep truncates without an exact
 * match, the FULL roster (no q) is swept as the fallback so a server-side q
 * quirk can never silently hide a same-name file.
 *
 * P2-4 (final review round): NO client-side roster cache — caching a
 * mutable library snapshot risks stale absence answers; the fallback sweep
 * is the whole correctness story. When even the full sweep truncates
 * (>5000 assets, the extreme library), the upload is NOT blocked: it
 * proceeds with the exact hit unset and a console.warn notes the residual
 * risk. Closing that hole for real needs a server-side exact-same-name
 * lookup (an admin API that filters `name = $1` server-side) — registered
 * as a follow-up on the card.
 */
export async function scanProjectAssetNames(
  scope: PcScope,
  name: string,
  listAssets: ListAssetsFn = (input) => window.electronAPI.pcListAssets(input),
): Promise<AssetNameScan> {
  const sweep = await sweepAssetNames(scope, name, name, listAssets)
  if (sweep.exact || !sweep.truncated) return sweep

  // Fallback: the full no-q roster sweep (the facade's D5 posture).
  const full = await sweepAssetNames(scope, undefined, name, listAssets)
  if (full.truncated) {
    // >5000-asset library: even the full sweep hit the cap. Not blocking —
    // a same-name file below the cut line could be missed (duplicate create).
    // Real closure: a server-side exact-name lookup; follow-up registered.
    console.warn(`[saveToProject] same-name scan truncated after ${SAVE_TO_PROJECT_SCAN_MAX_PAGES} pages for "${name}" — an older same-name asset may have been missed`)
  }
  return {
    exact: full.exact,
    names: [...new Set([...sweep.names, ...full.names])],
    truncated: full.truncated,
  }
}

/* ------------------------------------------------------------------ */
/* Status store — window-session memory, keyed (projectId, originKey)  */
/* ------------------------------------------------------------------ */

export type UploadStatusPhase = 'uploading' | 'done'

export interface UploadStatusRecord {
  phase: UploadStatusPhase
  name: string
  /** Set when `done`; null while `uploading`. */
  assetId: string | null
  mode: 'create' | 'replace' | null
}

/** `file:<path>` for direct file uploads; text saves carry the caller's
 * turn identity when it exists, else fall back to the file name. */
export function defaultOriginKey(request: SaveToProjectRequest, name: string): string {
  return request.kind === 'file' ? `file:${request.filePath}` : `text:${name}`
}

export function uploadStatusKey(projectId: string, originKey: string): string {
  return `${projectId}::${originKey}`
}

const uploadStatuses = new Map<string, UploadStatusRecord>()
const uploadStatusListeners = new Set<() => void>()
let uploadStatusVersion = 0

function notifyUploadStatuses(): void {
  uploadStatusVersion += 1
  for (const listener of uploadStatusListeners) listener()
}

export function getUploadStatus(projectId: string, originKey: string): UploadStatusRecord | null {
  return uploadStatuses.get(uploadStatusKey(projectId, originKey)) ?? null
}

export function subscribeUploadStatus(listener: () => void): () => void {
  uploadStatusListeners.add(listener)
  return () => {
    uploadStatusListeners.delete(listener)
  }
}

/** Snapshot for `useSyncExternalStore` (records are read imperatively). */
export function getUploadStatusVersion(): number {
  return uploadStatusVersion
}

/** idle → uploading. */
export function beginUploadStatus(projectId: string, originKey: string, name: string): void {
  uploadStatuses.set(uploadStatusKey(projectId, originKey), {
    phase: 'uploading',
    name,
    assetId: null,
    mode: null,
  })
  notifyUploadStatuses()
}

/** uploading → done (the green 已上传 state). */
export function completeUploadStatus(
  projectId: string,
  originKey: string,
  assetId: string,
  mode: 'create' | 'replace',
): void {
  const key = uploadStatusKey(projectId, originKey)
  const previous = uploadStatuses.get(key)
  if (!previous) return
  uploadStatuses.set(key, { ...previous, phase: 'done', assetId, mode })
  notifyUploadStatuses()
}

/** uploading → idle: the record is REMOVED so a failed run leaves no half
 * state (PFU-12) and the entry is clickable again. */
export function failUploadStatus(projectId: string, originKey: string): void {
  if (uploadStatuses.delete(uploadStatusKey(projectId, originKey))) notifyUploadStatuses()
}

/* ------------------------------------------------------------------ */
/* Bridge for surfaces OUTSIDE the ChatPage subtree (POO-367 Q3-B)     */
/* ------------------------------------------------------------------ */

/**
 * The right-pane browser area mounts OUTSIDE the ChatPage React subtree
 * (AppShell sibling), so the SaveToProjectContext provider cannot reach
 * BrowserAreaNavRow. The chat host instead publishes the active session's
 * controller here (a plain module slot — apps/electron-internal, no
 * packages/ui involvement): the tab menu reads it for the 「上传到项目文件」
 * item and everything stays gated by whether a project-scoped controller is
 * currently live (personal sessions / popout windows publish nothing).
 */
export interface SaveToProjectBridge {
  uploadFile(filePath: string): Promise<UploadOutcome>
  statusOf(originKey: string): UploadStatusRecord | null
  subscribe(listener: () => void): () => void
  getVersion(): number
}

const saveToProjectBridgeRef: { current: SaveToProjectBridge | null } = { current: null }

/** Publishes (or clears) the live controller bridge. */
export function setSaveToProjectBridge(bridge: SaveToProjectBridge | null): void {
  saveToProjectBridgeRef.current = bridge
}

export function getSaveToProjectBridge(): SaveToProjectBridge | null {
  return saveToProjectBridgeRef.current
}

/* ------------------------------------------------------------------ */
/* Right-pane opener slot (POO-455 Q3-B — the folded design-leaf bridge) */
/* ------------------------------------------------------------------ */

/**
 * POO-455 (Q3-B): 「存完再点一下」opens the saved file in the CONVERSATION's
 * right pane — the same `browserArea.openFile` channel the library page's
 * row click rides (ProjectFileLibrary handlePreview). The hook knows the
 * session id + project scope; surfaces outside the hook (the entry-actions
 * adapter's green-state navigation) reach it through this plain module slot
 * (apps/electron-internal — packages/ui never touches electronAPI). The hook
 * publishes the opener on mount and clears it on unmount; no live opener or
 * scope → `openProjectAssetInSidebar` returns false and the caller falls
 * back to the files-view navigation.
 */
type SaveToProjectSidebarOpener = (assetId: string) => boolean

const saveToProjectSidebarOpenerRef: { current: SaveToProjectSidebarOpener | null } = { current: null }

/** Publishes (or clears) the live right-pane opener. */
export function setSaveToProjectSidebarOpener(opener: SaveToProjectSidebarOpener | null): void {
  saveToProjectSidebarOpenerRef.current = opener
}

/** Opens a library asset in the conversation's right pane. Returns false
 * when no project-scoped opener is live (the caller then falls back to the
 * host's files-view navigation). */
export function openProjectAssetInSidebar(assetId: string): boolean {
  return saveToProjectSidebarOpenerRef.current?.(assetId) ?? false
}

/* ------------------------------------------------------------------ */
/* The controller hook                                                 */
/* ------------------------------------------------------------------ */

export type SaveToProjectRequest =
  | { kind: 'file'; filePath: string; originKey?: string }
  | { kind: 'text'; textContent: string; suggestedName?: string; originKey?: string }

export type UploadOutcome =
  | { status: 'uploaded'; asset: PcAssetDto; mode: 'create' | 'replace' }
  | { status: 'cancelled' }
  | { status: 'failed'; errorKey: string }
  /** No project scope — the caller's gate failed; nothing was attempted. */
  | { status: 'unavailable' }
  /** P2-3: the same originKey is already uploading — the duplicate call was
   * ignored (idempotent re-entry, e.g. a double click). */
  | { status: 'in_flight' }

export type ConflictChoice = 'replace' | 'keep-both' | 'cancel'

/** Q4-A naming dialog state (text saves only). */
export interface NamingDialogState {
  textContent: string
  defaultName: string
  originKey: string | null
  submitting: boolean
}

/** Q5-A conflict dialog state. */
export interface ConflictDialogState {
  existing: PcAssetDto
  /** The name the new copy would take (what the user asked for). */
  proposedName: string
  /** A replace/keep-both upload is in flight — dialog buttons lock. */
  busy: boolean
}

export interface UseProjectFileUploadOptions {
  scope: PcScope | null
  /** Text saves write their temp file through this session's attachment store. */
  sessionId: string
  /** POO-455: the FALLBACK navigation for「查看」/ green-state clicks when
   * the right-pane opener cannot serve (no scope/browser area): opens the
   * files view highlighting the asset. */
  onViewAsset?: (assetId: string) => void
  /**
   * POO-358 × POO-367 merge integration: the host's write-refusal classifier
   * (the same judgment the files page applies to its own upload/replace
   * writes). A `pc_forbidden` WRITE failure is handed over with the caller's
   * fallback key; the classifier invalidates the shared capability store
   * unconditionally, AWAITS the refreshed answer (the write-through flips
   * these very entries via the gate hook), and returns the judged copy key —
   * the precise 仅管理员可编辑 text only for member+!canShare on a writable
   * space, else the fallback. Absent/omitted → the fallback key is used
   * unchanged (the pre-integration posture).
   */
  onWriteForbidden?: (error: unknown, fallbackKey: string) => Promise<string>
}

export interface UseProjectFileUploadResult {
  /** Dialog states for the SaveToProjectDialogs host. POO-455: the naming
   * dialog stays DORMANT — beginTextSave saves directly and never opens it
   * (the machinery remains for the host's dialog contract). */
  naming: NamingDialogState | null
  conflict: ConflictDialogState | null
  /** One-click direct upload of a local file (Q1/Q2/Q3 entries). */
  uploadFile(input: { filePath: string; originKey?: string }): Promise<UploadOutcome>
  /** POO-455 (Q3-B): saves a text artifact DIRECTLY under its derived name
   * (heading / first line → the localized fallback) — no naming dialog. */
  beginTextSave(input: { textContent: string; suggestedName?: string; originKey?: string }): void
  /** Q4-A submit (Enter / 保存): sanitizes, then runs the flow. Dormant —
   * the naming dialog no longer opens (POO-455). */
  confirmTextName(rawName: string): void
  /** Q4-A cancel / Esc. */
  cancelTextSave(): void
  /** Q5-A choice (the host's three buttons). */
  resolveConflict(choice: ConflictChoice): void
  /** The green-state lookup for one entry identity. */
  statusOf(originKey: string): UploadStatusRecord | null
  /** Version counter of the status store (reactive re-render support). */
  statusVersion: number
}

interface ConflictGate {
  resolve: (choice: ConflictChoice) => void
}

/**
 * POO-463: the module-level registry of ARMED conflict gates, keyed by the
 * run's status-store identity (`projectId::originKey`). The hook-instance
 * ref stays the primary delivery path; the registry is the backstop that
 * makes `resolveConflict` reach the gate-holding closure even when the
 * dialog host and the flow no longer share one live hook instance (a
 * remount between arming and the user's choice must never strand the flow
 * behind a dead ref — the one-click save contract). Entries live exactly
 * for the armed window: registered when the gate arms, deleted when the
 * flow settles (every settle path passes the runFlow `finally`).
 */
const armedConflictGates = new Map<string, ConflictGate>()

export function useProjectFileUpload({ scope, sessionId, onViewAsset, onWriteForbidden }: UseProjectFileUploadOptions): UseProjectFileUploadResult {
  const { t } = useTranslation()
  const [naming, setNaming] = React.useState<NamingDialogState | null>(null)
  const [conflict, setConflict] = React.useState<ConflictDialogState | null>(null)

  // Latest-value holders: the async flow reads these through refs so the
  // chain never needs re-binding on re-render (the useProjectAssets style).
  const scopeRef = React.useRef(scope)
  scopeRef.current = scope
  const sessionIdRef = React.useRef(sessionId)
  sessionIdRef.current = sessionId
  const onViewAssetRef = React.useRef(onViewAsset)
  onViewAssetRef.current = onViewAsset
  const onWriteForbiddenRef = React.useRef(onWriteForbidden)
  onWriteForbiddenRef.current = onWriteForbidden
  const tRef = React.useRef(t)
  tRef.current = t
  const namingRef = React.useRef(naming)
  namingRef.current = naming

  // One save session at a time: a second click while a dialog/upload runs
  // queues behind the first (entries disable themselves while uploading,
  // but the serialization also protects direct double clicks).
  const chainRef = React.useRef<Promise<unknown>>(Promise.resolve())
  const enqueue = React.useCallback(<T,>(task: () => Promise<T>): Promise<T> => {
    const run = chainRef.current.then(task, task)
    chainRef.current = run.then(() => undefined, () => undefined)
    return run
  }, [])

  // POO-455 (Q3-B): the right-pane opener — the library row's
  // `browserArea.openFile` channel with THIS session + scope (null version =
  // latest). Registered into the module slot on mount so the entry-actions
  // adapter's green-state navigation opens the conversation's right pane,
  // and the success toast's「查看」rides the same opener directly. Without a
  // live scope or browser area it returns false and the callers fall back to
  // the files-view navigation.
  const openAssetInSidebar = React.useCallback((assetId: string): boolean => {
    const currentScope = scopeRef.current
    if (!currentScope) return false
    const browserArea = window.electronAPI?.browserArea
    if (!browserArea?.openFile) return false
    // E2E fix (POO-455): mirror the library row's POO-304 preview call —
    // the tab TITLE and the version line need the asset's name and CURRENT
    // version; a bare ref opened a uuid-titled tab with no version and no
    // preview resolution.
    void (async () => {
      try {
        const result = await window.electronAPI.pcGetAsset({
          workspaceId: currentScope.workspaceId,
          productSpaceId: currentScope.productSpaceId,
          projectId: currentScope.projectId,
          assetId,
        })
        const asset = result.asset
        const version = asset?.current?.version ?? null
        await browserArea.openFile({
          sessionId: sessionIdRef.current,
          ref: {
            type: 'project-file',
            id: assetId,
            version,
            refVersion: version,
            productSpaceId: currentScope.productSpaceId,
            projectId: currentScope.projectId,
          },
          ...(asset?.name ? { title: asset.name } : {}),
        })
      } catch (error: unknown) {
        console.error('[saveToProject] failed to open the project file in the right pane:', error)
      }
    })()
    return true
  }, [])

  React.useEffect(() => {
    setSaveToProjectSidebarOpener(openAssetInSidebar)
    return () => {
      setSaveToProjectSidebarOpener(null)
    }
  }, [openAssetInSidebar])

  // The conflict gate: the flow awaits the user's Q5-A choice through this
  // promise; resolveConflict() completes it from the host.
  const conflictGateRef = React.useRef<ConflictGate | null>(null)
  const lastRunRef = React.useRef<{ request: SaveToProjectRequest; name: string } | null>(null)
  // Synchronous re-entry fence for the Q4-A submit: a second Enter inside
  // the same frame (before the submitting state re-renders) must not queue a
  // duplicate upload. Cleared when the flow settles.
  const textSubmitGuardRef = React.useRef(false)
  // P2-3: SYNCHRONOUS in-flight keys. enqueue defers runFlow to a microtask,
  // so a rapid second click would queue behind the first and pass the
  // (done-by-then) status-store guard — the claim/deadline here closes that
  // window at call time. Project-scoped exactly like the status store.
  const inFlightKeysRef = React.useRef(new Set<string>())

  // Unmount with a dialog open must not strand the chain: the pending gate
  // resolves as 取消 and every dialog state dies with the component. The
  // registry entry (if any) is dropped by the flow's own finally, which
  // always runs once this cancel resolution resumes the closure.
  React.useEffect(() => () => {
    conflictGateRef.current?.resolve('cancel')
    conflictGateRef.current = null
  }, [])

  const statusVersion = React.useSyncExternalStore(subscribeUploadStatus, getUploadStatusVersion)

  const statusOf = React.useCallback((originKey: string): UploadStatusRecord | null => {
    const currentScope = scopeRef.current
    return currentScope ? getUploadStatus(currentScope.projectId, originKey) : null
  }, [])

  /** Prepares what the upload RPC needs from a request: a PATH (local file
   * rides the existing main-process direct stream; text lands through the
   * attachment store first), size, mime, integrity digest — and the POO-385
   * control token (progress + cancel) when the engine registered one. */
  const prepareRequestFile = React.useCallback(async (
    flowScope: PcScope,
    request: SaveToProjectRequest,
    name: string,
  ): Promise<{ filePath: string; sizeBytes: number; mime: string; digestSha256: string; uploadToken?: string }> => {
    const capabilities = await window.electronAPI.pcListCapabilities({
      workspaceId: flowScope.workspaceId,
      productSpaceId: flowScope.productSpaceId,
      projectId: flowScope.projectId,
    })
    let filePath: string
    if (request.kind === 'file') {
      filePath = request.filePath
    } else {
      const text = request.textContent
      const attachment: FileAttachment = {
        type: 'text',
        path: '',
        name,
        mimeType: 'text/markdown',
        text,
        size: new TextEncoder().encode(text).byteLength,
      }
      const stored = await window.electronAPI.storeAttachment(sessionIdRef.current, attachment)
      filePath = stored.storedPath
    }
    const prepared = await prepareAssetUploadFile(filePath, capabilities.limits.maxUploadBytes)
    return {
      filePath: prepared.filePath,
      sizeBytes: prepared.sizeBytes,
      mime: prepared.mime,
      digestSha256: prepared.digestSha256,
      uploadToken: prepared.uploadToken,
    }
  }, [])

  const runFlow = React.useCallback(async (request: SaveToProjectRequest, name: string): Promise<UploadOutcome> => {
    const flowScope = scopeRef.current
    if (!flowScope) return { status: 'unavailable' }
    const projectId = flowScope.projectId
    const originKey = request.originKey ?? defaultOriginKey(request, name)
    // P2-3: same-originKey idempotence — a re-entry while THIS key is still
    // uploading is ignored outright (a queued duplicate would otherwise
    // start after the first completes and walk into a conflict dialog).
    if (getUploadStatus(projectId, originKey)?.phase === 'uploading') {
      return { status: 'in_flight' }
    }
    lastRunRef.current = { request, name }
    beginUploadStatus(projectId, originKey, name)
    textSubmitGuardRef.current = true
    // P2-1: THIS run's identity, captured in the closure so the failure
    // toast's 重试 always re-runs exactly the attempt that failed — never a
    // newer run that happened to start while the user was reading the toast
    // (A fails → B succeeds → A's retry must run A again).
    const thisRun = { request, name }
    // The armed gate's registry key — nulled once the gate disarms; the
    // finally below uses it as the settle-path backstop so an armed entry
    // can never outlive its flow.
    let armedGateKey: string | null = null
    try {
      // 1. exact same-name dedupe (view:'active' — trash excluded).
      const scan = await scanProjectAssetNames(flowScope, name)

      // 2. POO-463 (Q1-A): ONE prepare pass, BEFORE the conflict gate — the
      // integrity digest the upload would write is also the content-identity
      // answer that decides whether the user is disturbed at all. The
      // prepared file rides unchanged into every path below (replace keeps
      // the exact name; keep-both only renames the WIRE name — the bytes,
      // size, mime and digest are identical). No-conflict saves keep the
      // previous order (scan → prepare → upload) with no extra RPC.
      const prepared = await prepareRequestFile(flowScope, request, name)

      // 3. conflict → the host's Q5-A; the promise resolves on user choice.
      let effectiveName = name
      let replaceTarget: PcAssetDto | null = scan.exact
      if (scan.exact) {
        // Q1-A (LIB-RESAVE-01): the library's current version already carries
        // the EXACT bytes this save would write — both digests come from the
        // main-process sha256 — so the save is a no-op: no dialog, no
        // pcUploadFile, no version bump. The status store flips the entry to
        // its saved face in place and a light toast says the library is up
        // to date. A null/missing checksum (an older asset the server never
        // hashed) falls back to the existing three-choice dialog.
        const existingChecksum = scan.exact.current?.checksumSha256
        if (
          typeof existingChecksum === 'string' && existingChecksum.length > 0
          && existingChecksum.toLowerCase() === prepared.digestSha256.toLowerCase()
        ) {
          completeUploadStatus(projectId, originKey, scan.exact.id, 'replace')
          toast.success(tRef.current('projectContext.saveToProject.toast.alreadyLatest'))
          return { status: 'uploaded', asset: scan.exact, mode: 'replace' }
        }
        setConflict({ existing: scan.exact, proposedName: name, busy: false })
        const choice = await new Promise<ConflictChoice>((resolve) => {
          // POO-463: the gate arms into BOTH holders — the instance ref (the
          // primary delivery path) and the module registry keyed by the run's
          // identity, so a remount between arming and the user's choice can
          // never strand the flow behind a dead ref (resolveConflict's
          // registry backstop).
          armedGateKey = uploadStatusKey(projectId, originKey)
          armedConflictGates.set(armedGateKey, { resolve })
          conflictGateRef.current = { resolve }
        })
        conflictGateRef.current = null
        if (armedGateKey !== null) armedConflictGates.delete(armedGateKey)
        if (choice === 'cancel') {
          failUploadStatus(projectId, originKey)
          return { status: 'cancelled' }
        }
        // Both decided paths lock the dialog with the busy face while the
        // upload (or the keep-both re-check sweep) is in flight.
        setConflict((previous) => (previous ? { ...previous, busy: true } : previous))
        if (choice === 'keep-both') {
          // 「保留两份」: `-2` before the extension. The suffixed name could
          // itself be taken (raced or long history) — re-check and bump the
          // NUMERIC suffix until the name is free (bounded).
          replaceTarget = null
          effectiveName = keepBothName(name, new Set(scan.names))
          for (let recheck = 0; recheck < 5; recheck++) {
            const suffixedScan = await scanProjectAssetNames(flowScope, effectiveName)
            if (!suffixedScan.exact) break
            // Our own -N candidate lost the race — bump OUR suffix (P2-2).
            effectiveName = bumpKeepBothSuffix(effectiveName, new Set(suffixedScan.names))
          }
        }
      }

      // 4. upload (the RPC contract: create gets no assetId/expectedRevision,
      // replace carries both — CAS against the revision the caller saw). The
      // single pre-gate prepare pass feeds this call unchanged.
      const uploaded = await window.electronAPI.pcUploadFile({
        workspaceId: flowScope.workspaceId,
        productSpaceId: flowScope.productSpaceId,
        projectId,
        mode: replaceTarget ? 'replace' : 'create',
        filePath: prepared.filePath,
        name: replaceTarget ? replaceTarget.name : effectiveName,
        tags: [],
        source: { kind: 'session' },
        sizeBytes: prepared.sizeBytes,
        mime: prepared.mime,
        checksumSha256: prepared.digestSha256,
        // POO-385: the prep-registered control token — progress events and
        // cancel ride it (absent when an older main process answered).
        ...(prepared.uploadToken ? { uploadToken: prepared.uploadToken } : {}),
        ...(replaceTarget ? { assetId: replaceTarget.id, expectedRevision: replaceTarget.revision } : {}),
      })
      const mode: 'create' | 'replace' = replaceTarget ? 'replace' : 'create'
      completeUploadStatus(projectId, originKey, uploaded.asset.id, mode)

      // 5. Q6-B / POO-455: the toast is the confirmation; the conversation
      // view never jumps (POO-327 posture). The「查看」action opens THIS
      // asset in the conversation's RIGHT PANE (the library row's
      // browserArea.openFile channel); the files-view navigation stays the
      // fallback when no project scope / browser area is live.
      const currentT = tRef.current
      toast.success(mode === 'replace'
        ? currentT('projectContext.saveToProject.toast.updated', { name: uploaded.asset.name })
        : currentT('projectContext.saveToProject.toast.saved', { name: uploaded.asset.name }), {
        action: {
          label: currentT('projectContext.saveToProject.toast.viewFiles'),
          onClick: () => {
            if (!openAssetInSidebar(uploaded.asset.id)) onViewAssetRef.current?.(uploaded.asset.id)
          },
        },
      })
      return { status: 'uploaded', asset: uploaded.asset, mode }
    } catch (error) {
      // No half state: the status record is removed so the entry is idle and
      // clickable again, and the toast offers the retry.
      failUploadStatus(projectId, originKey)
      // P3: a local read failure has no「重新选择」exit on this entry — the
      // honest copy points at the file still existing + the retry action.
      // POO-358 × POO-367: a pc_forbidden write rides the host's classifier
      // (invalidate + await the refreshed verdict; the judged policy copy for
      // member+!canShare on a writable space) — the same precise copy + 翻面
      // treatment as the files page's own upload/replace refusals.
      const fallbackKey = error instanceof AssetUploadPrepError && error.failure === 'read_failed'
        ? 'projectContext.saveToProject.readFailed'
        : projectContextUploadErrorKey(error)
      const errorKey = onWriteForbiddenRef.current
        ? await onWriteForbiddenRef.current(error, fallbackKey)
        : fallbackKey
      const currentT = tRef.current
      // POO-383 (PFR-51): the oversized copy interpolates the numeric limit
      // the prep refusal was judged against (`limitBytes` on the error).
      const limitBytes = (error as { limitBytes?: unknown } | null)?.limitBytes
      const limitParams = typeof limitBytes === 'number' && limitBytes > 0
        ? uploadCopyInterpolation(currentT, limitBytes)
        : undefined
      // POO-383: the file-family class copy names the file — the run's own
      // name is in scope, so {{name}}/{{format}} ride alongside the limit.
      const errorParams = { ...(limitParams ?? {}), ...fileCopyInterpolation(name) }
      toast.error(currentT('projectContext.saveToProject.toast.failed', {
        name,
        reason: currentT(errorKey, errorParams),
      }), {
        action: {
          label: currentT('projectContext.saveToProject.toast.retry'),
          // P2-1: re-runs THIS failed attempt, not whatever started last.
          onClick: () => void enqueue(() => runFlow(thisRun.request, thisRun.name)),
        },
      })
      return { status: 'failed', errorKey }
    } finally {
      conflictGateRef.current = null
      // POO-463: an armed registry entry never outlives its flow — every
      // settle path (uploaded / cancelled / failed) passes here.
      if (armedGateKey !== null) armedConflictGates.delete(armedGateKey)
      textSubmitGuardRef.current = false
      setConflict(null)
      setNaming(null)
    }
  }, [prepareRequestFile, enqueue, openAssetInSidebar])

  const uploadFile = React.useCallback((input: { filePath: string; originKey?: string }): Promise<UploadOutcome> => {
    const name = basenameOfPath(input.filePath)
    const projectId = scopeRef.current?.projectId ?? null
    const originKey = input.originKey ?? defaultOriginKey({ kind: 'file', filePath: input.filePath }, name)
    const claimKey = projectId !== null ? `${projectId}::${originKey}` : null
    if (claimKey !== null && inFlightKeysRef.current.has(claimKey)) {
      return Promise.resolve({ status: 'in_flight' })
    }
    if (claimKey !== null) inFlightKeysRef.current.add(claimKey)
    return enqueue(() => runFlow({ kind: 'file', filePath: input.filePath, originKey: input.originKey }, name))
      .finally(() => {
        if (claimKey !== null) inFlightKeysRef.current.delete(claimKey)
      })
  }, [enqueue, runFlow])

  const beginTextSave = React.useCallback((input: { textContent: string; suggestedName?: string; originKey?: string }): void => {
    if (!scopeRef.current || !input.textContent.trim()) return
    const currentT = tRef.current
    const stem = sanitizeFileName(input.suggestedName ?? suggestedNameFromText(input.textContent))
      || currentT('projectContext.saveToProject.unnamedFile')
    // POO-455 (Q3-B): a text-only reply saves DIRECTLY under its derived
    // name (document heading, else the reply's first line; the localized
    // fallback when nothing derives) — the Q4-A naming dialog no longer
    // opens. The Q5-A same-name conflict dialog still applies (the flow's
    // own gate), and 取消 leaves nothing behind. The synchronous claim keeps
    // the double-click fence the naming submit had.
    const name = withMarkdownExtension(stem)
    const request: SaveToProjectRequest = {
      kind: 'text',
      textContent: input.textContent,
      originKey: input.originKey ?? undefined,
    }
    const projectId = scopeRef.current?.projectId ?? null
    const claimKey = projectId !== null
      ? `${projectId}::${input.originKey ?? defaultOriginKey(request, name)}`
      : null
    if (claimKey !== null && inFlightKeysRef.current.has(claimKey)) return
    if (claimKey !== null) inFlightKeysRef.current.add(claimKey)
    void enqueue(() => runFlow(request, name)).finally(() => {
      if (claimKey !== null) inFlightKeysRef.current.delete(claimKey)
    })
  }, [enqueue, runFlow])

  const confirmTextName = React.useCallback((rawName: string): void => {
    const current = namingRef.current
    if (!current || current.submitting || textSubmitGuardRef.current) return
    const currentT = tRef.current
    const stem = sanitizeFileName(rawName) || currentT('projectContext.saveToProject.unnamedFile')
    const name = withMarkdownExtension(stem)
    setNaming((previous) => (previous ? { ...previous, submitting: true } : previous))
    const request: SaveToProjectRequest = {
      kind: 'text',
      textContent: current.textContent,
      originKey: current.originKey ?? undefined,
    }
    const projectId = scopeRef.current?.projectId ?? null
    const claimKey = projectId !== null
      ? `${projectId}::${current.originKey ?? defaultOriginKey(request, name)}`
      : null
    if (claimKey !== null && inFlightKeysRef.current.has(claimKey)) return
    if (claimKey !== null) inFlightKeysRef.current.add(claimKey)
    void enqueue(() => runFlow(request, name)).finally(() => {
      if (claimKey !== null) inFlightKeysRef.current.delete(claimKey)
    })
  }, [enqueue, runFlow])

  const cancelTextSave = React.useCallback((): void => {
    setNaming(null)
  }, [])

  const resolveConflict = React.useCallback((choice: ConflictChoice): void => {
    // Primary path: THIS instance armed the gate the dialog belongs to.
    const gate = conflictGateRef.current
    if (gate) {
      gate.resolve(choice)
      return
    }
    // POO-463 backstop: a remount between arming and the choice leaves the
    // armed closure behind a dead ref — deliver through the module registry
    // so the user's pick always reaches the flow. Strictly single-entry:
    // with several gates armed (never under the current single-mount
    // wiring) the choice is dropped rather than mis-delivered.
    if (armedConflictGates.size === 1) {
      const [armed] = armedConflictGates.values()
      armed?.resolve(choice)
      return
    }
    if (armedConflictGates.size > 1) {
      console.warn(`[saveToProject] resolveConflict dropped: ${armedConflictGates.size} gates armed, no instance gate`)
    }
  }, [])

  return {
    naming,
    conflict,
    uploadFile,
    beginTextSave,
    confirmTextName,
    cancelTextSave,
    resolveConflict,
    statusOf,
    statusVersion,
  }
}

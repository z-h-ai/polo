/**
 * POO-286 U4: session-scoped orchestration for the main-assistant host tools
 * (`polo_image_generate`, `polo_image_batch`, `polo_publish_airdrop`).
 *
 * This module is the SessionManager-side half of the host-tool execution path
 * (plan D2): the adapters hand the three backend tools to
 * `executeAssistantHostTool` (shared, U1), which reads the session's
 * `executeHostTool` callback — the one built here and registered by
 * SessionManager. Everything session-scoped happens BEFORE the desktop
 * executor is ever touched:
 *
 * 1. `scope()` — the managed trusted scope, resolved at call time; null fails
 *    closed (`host_auth_failed`).
 * 2. `openHostToolRoot(deps)` — the strict root boundary (plan D7, POO-379).
 *    A non-empty working directory is used as-is (a MISSING one still fails
 *    with `working_directory_unavailable` — no fallback); an EMPTY one falls
 *    back to the session's own STORE directory (POO-379 rule 01: project and
 *    enterprise sessions have no working directory by design). There is still
 *    deliberately NO fallback to the workspace root, anything outside the
 *    session's own directories, home or tmp, and `validateFilePath` (which
 *    allows the whole home directory and /tmp) is never used.
 * 3. Local per-item prevalidation — paths are grammar-checked (SDK storage
 *    grammar, 8 segments / 512 chars) and contained inside the workdir. In a
 *    batch, one bad item fails ALONE (`{index, ok:false, code}`) and the
 *    other items still run (HOST-IMG-02).
 * 4. `resolveSpaceConnection` — must return the ProductSpace's own
 *    `polo-space-<id>` connection with `managedBy === 'admin'`, else
 *    `host_configuration_unavailable` (same contract as the assistant compute
 *    path in SessionManager).
 * 5. `billingFor` — managed billing hooks; absent means NO metered path, which
 *    fails closed rather than generating unmetered paid images.
 * 6. Only then the desktop executor (U5) runs the request.
 *
 * Publish (plan D12): status → auto-bind with the logged-in account (no
 * retry) → collect files (500 files / 20 MiB per file / 50 MiB total, dot
 * entries skipped, symlinks counted not followed, `design`/`verify`/
 * `node_modules` skipped at the top level unless listed in `includeDirs`) →
 * NEW projects go through the confirmation gate (D11) → after approval the
 * files are RE-collected and compared by digest; any change fails with
 * `publish_failed` and asks the caller to retry → `deployFiles`. Updates
 * carrying `projectId` skip the confirmation entirely (HOST-PUB-04). A
 * decline, timeout, abort or scope change NEVER reaches deploy. Tokens never
 * appear in events, results or model text — only the executor holds them.
 *
 * Results mirror the app-side host proxy tool shapes
 * (`app-sdk-session-tools.ts`) with `path` being workdir-relative, plus
 * `absolutePath` and an `image-preview` fence per generated file (plan D9).
 * Image bytes never enter the model context — the model must `read` a file to
 * see it.
 */

import { createHash, randomUUID } from 'node:crypto'
import { readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { i18n } from '@polo-ai/shared/i18n'
import {
  collectSessionWorkdirFiles,
  openSessionWorkdir,
  readSessionWorkdirFile,
  resolveSessionWorkdirPath,
  SessionWorkdirError,
  writeSessionWorkdirFile,
  type ResolvedSessionWorkdirPath,
  type SessionWorkdir,
} from '@polo-ai/shared/agent/session-workdir'
import type {
  AssistantImageItemResult,
  HostToolText,
  SessionFileSaveResult,
} from '@polo-ai/shared/agent/assistant-host-tools'
import { messageCarriesMeteringHint, meteringUnconfirmedHint, PublishFileReadError } from '@polo-ai/shared/agent/assistant-host-tools'
import type { ManagedBillingHooks } from '@polo-ai/shared/credentials/managed-billing-observation'
import {
  AssistantImageBatchSchema,
  AssistantImageGenerateSchema,
  AssistantPublishAirdropSchema,
} from '@polo-ai/session-tools-core'
import { isSessionRuntimeInternalFile } from '../project-context/session-dir-containment'
import { getAssistantHostToolExecutor } from '../runtime/host-tools'

// ============================================================
// Limits (plan D9 / D12 — mirror the app-side publish contract)
// ============================================================

/** SDK storage path grammar (`@polo-ai/sdk` protocol.ts): 8 segments, 512 chars. */
const IMAGE_MAX_PATH_LENGTH = 512
const IMAGE_MAX_PATH_SEGMENTS = 8
const IMAGE_MAX_SEGMENT_LENGTH = 128
const IMAGE_PATH_CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/
const IMAGE_PATH_FORBIDDEN_CHARACTERS = /[\\/:*?"<>|]/

/** Publish deploy grammar (plan D12): no 8-segment limit, but ≤ 1024 chars. */
const PUBLISH_MAX_DEPLOY_PATH_LENGTH = 1024
const PUBLISH_MAX_FILES = 500
const PUBLISH_MAX_FILE_BYTES = 20 * 1024 * 1024
const PUBLISH_MAX_TOTAL_BYTES = 50 * 1024 * 1024

/** Top-level directories skipped when collecting publish files (plan D12). */
export const PUBLISH_TOP_LEVEL_SKIP_DIRS: ReadonlySet<string> = new Set(['design', 'verify', 'node_modules'])

/**
 * The reservation judgment over an ABSOLUTE path known to sit inside the
 * session store root (POO-379 review round 2, P2-1): judged on the FIRST
 * store-root-relative segment ONLY. Runtime state lives exclusively at the
 * store ROOT — the agent runtime's own hidden directories `.pi-sessions/`
 * (the conversation transcript) and `.pi-agent/` (runtime settings), the
 * session's record files and their atomic-write sidecars (`session.jsonl*`,
 * `tool-metadata.json*`, `api-error.json*`), the exact host files `notes.md`,
 * `audit.jsonl`, `browser-action-audit.jsonl`, and the host-owned subtrees
 * `attachments/`, `downloads/`, `long_responses/`, `tmp/`, `meta/`. A dot
 * entry DEEPER down is the model's OWN artifact — `site/.vitepress/dist`,
 * `hwd01-site/.gitignore`, `data/.cache.json` — exactly like for sessions
 * WITH a working directory, where no guard applies at all; refusing those
 * was a regression of the previous draft that reused POO-373's any-depth
 * hidden-segment rule (that rule is fine for the upload-confirm exemption,
 * where the cost is one extra confirmation — fatal as a hard publish/save
 * refusal).
 *
 * It still DERIVES from POO-373's authoritative `isSessionRuntimeInternalFile`
 * (`project-context/session-dir-containment.ts`) — there is deliberately NO
 * second list here, so the two can never drift. The first segment is folded
 * through the authority twice: as a bare top-level name it answers the
 * record/host FILE names (`session.jsonl*`, `notes.md`, …), and as
 * `<segment>/x` it answers the host SUBTREE ROOTS (`attachments/…`). One
 * extension on top, derived WITHOUT a new list: those subtree roots
 * themselves refuse (the authority answers per FILE — the bare `attachments`
 * directory is not "a file inside it" — but `projectDir: 'attachments'` or
 * `--save attachments` must refuse exactly like their contents). A NEW host
 * writer must be registered in `session-dir-containment.ts` — never here.
 *
 * Fail closed: an empty store root and a path that lexically ESCAPES the
 * root (`..`-led relative segment) are both reserved. Purely lexical and
 * CASE-INSENSITIVE (macOS folds case; `Attachments` is the reserved entry).
 */
function isRuntimeInternalSessionStorePath(sessionStoreRoot: string, absolutePath: string): boolean {
  if (sessionStoreRoot.length === 0) return true
  // The FIRST segment, computed lexically over case-FOLDED paths —
  // `path.relative` itself is case-sensitive and would answer `..`-led
  // segments for a spelling that only differs in case.
  const relative = path.relative(sessionStoreRoot.toLowerCase(), path.resolve(absolutePath).toLowerCase())
  const top = relative.split(path.sep)[0] ?? ''
  if (top === '') {
    // The store root itself: not a reserved ENTRY (the whole-root publish and
    // write layers refuse it in their own terms), unlike an escape.
    return false
  }
  // An escape (`../…`) fails closed to reserved.
  if (top === '..') return true
  // Hidden runtime state lives at the store root — first segment only.
  if (top.startsWith('.')) return true
  // Derived, list-free: the authority answers the record/host FILE names for
  // a bare top-level segment, and the host SUBTREE ROOTS for segment + child.
  return isSessionRuntimeInternalFile(path.join(sessionStoreRoot, top), sessionStoreRoot)
    || isSessionRuntimeInternalFile(path.join(sessionStoreRoot, top, 'x'), sessionStoreRoot)
}

/**
 * POO-379 (rule 03, acceptance hotfix): true when `relativePath`
 * (store-root-relative, `/`-separated) lands on one of the session STORE
 * directory's RUNTIME-INTERNAL positions — the places the host or the agent
 * runtime itself writes, never site files. Judged on the FIRST segment only
 * (see `isRuntimeInternalSessionStorePath`): `site/.vitepress/dist` and
 * `data/.cache.json` are the model's own artifacts and stay publishable,
 * while `.pi-sessions/…`, `session.jsonl*`, `notes.md` and the host subtree
 * roots `attachments/` etc. are reserved. The comparison is CASE-INSENSITIVE
 * (macOS folds case), so `Attachments` is judged reserved even where it is a
 * distinct spelling on disk. The store root itself (`''`, `.`, `./`) is not a
 * reserved entry; an EMPTY store root and an escape (`site/../.pi-sessions`
 * folds to one) fail closed (refuse rather than guess).
 */
export function isReservedSessionStorePath(sessionStoreRoot: string, relativePath: string): boolean {
  if (relativePath === '' || relativePath === '.' || relativePath === './') return false
  if (sessionStoreRoot.length === 0) return true
  // The call sites speak `/`-separated store-root-relative paths; splitting
  // into segments and resolving over them keeps Windows separators right.
  return isRuntimeInternalSessionStorePath(sessionStoreRoot, path.resolve(sessionStoreRoot, ...relativePath.split('/')))
}

/**
 * Sensitive-file NAME patterns (basename, case-insensitive) that a root
 * publish must not ride along (review P2-5): key/certificate material and
 * credential/secret conventions.
 */
const CREDENTIAL_FILENAME_PATTERNS: ReadonlyArray<RegExp> = [
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /\.keystore$/i,
  /\.jks$/i,
  /^id_rsa/i,
  /^id_ed25519/i,
  /service-account/i,
  /credentials/i,
  /secret/i,
]

/** Shared never-aborted signal for hosts that have no per-turn abort source. */
const NEVER_ABORTED_SIGNAL = new AbortController().signal

// ============================================================
// Injected dependencies
// ============================================================

/** The managed trusted scope shape (`SessionManager.managedTrustedScope`). */
export interface AssistantHostToolScope {
  accountId: string
  productSpaceId: string
  workspaceId: string
  projectId?: string
}

/** Minimal connection view the orchestration needs (never credentials). */
export interface AssistantSpaceConnection {
  slug: string
  /** Present only when the connection is admin-managed (mirrors LlmConnection). */
  managedBy?: 'admin'
}

export interface AssistantHostToolCallbackDeps {
  /** Current trusted scope at CALL time; null/undefined fails closed. */
  scope: () => AssistantHostToolScope | null
  /** Managed billing hooks for an admin-managed connection; undefined = no metered path. */
  billingFor: (connection: AssistantSpaceConnection) => ManagedBillingHooks | undefined
  /** Resolve the ProductSpace's open connection via the admin session owner. */
  resolveSpaceConnection: (scope: AssistantHostToolScope) => Promise<AssistantSpaceConnection | null>
  /** Live session working directory — read per call, never cached (plan D7). */
  workingDirectory: () => string | null | undefined
  /**
   * POO-379: the session's STORE directory (where `session.jsonl`,
   * `attachments/`, … live) — read per call, never cached. Consulted ONLY when
   * the working directory is empty (project/enterprise sessions) so the host
   * tools keep a session-scoped root. Optional for older hosts and test
   * doubles.
   */
  sessionStoreDirectory?: () => string | null | undefined
  /** Per-turn abort signal getter; undefined means "no abort source". */
  signal: () => AbortSignal | undefined
  /**
   * FIRST-publish confirmation (plan D11). Resolves true only when the user
   * approved AND the session scope is still current. Throws
   * `PublishConfirmationUnavailableError` when there is no interactive
   * confirmation surface (non-desktop turn source / hidden session).
   */
  confirmPublish: (request: { requestId: string; description: string; detail: string }) => Promise<boolean>
}

/**
 * Thrown by `deps.confirmPublish` when no interactive confirmation card can be
 * shown (non-desktop interactive source, hidden session, destroyed surface).
 * Mapped to `publish_confirmation_unavailable` — distinct from a user denial.
 */
export class PublishConfirmationUnavailableError extends Error {
  constructor(detail: string) {
    super(detail)
    this.name = 'PublishConfirmationUnavailableError'
  }
}

// ============================================================
// Small helpers
// ============================================================

/** Failure tool text: `{error, message}` JSON, isError (plan D9/D10). */
function toolFailure(error: string, message: string): HostToolText {
  return { content: JSON.stringify({ error, message }), isError: true }
}

/** True when `value` fits the SDK storage path grammar (plan D9). */
export function validAssistantImagePath(value: string): boolean {
  if (typeof value !== 'string' || value.length === 0 || value.length > IMAGE_MAX_PATH_LENGTH) return false
  const segments = value.split('/')
  if (segments.length > IMAGE_MAX_PATH_SEGMENTS) return false
  return segments.every(segment => segment.length >= 1 && segment.length <= IMAGE_MAX_SEGMENT_LENGTH
    && !IMAGE_PATH_CONTROL_CHARACTERS.test(segment) && !IMAGE_PATH_FORBIDDEN_CHARACTERS.test(segment)
    && !segment.startsWith('.'))
}

/**
 * Publish deploy path grammar (plan D12): segments non-empty, no `..`, ≤ 1024.
 * Backslashes and control characters (including newlines) are rejected so the
 * grammar matches the app-side `validStoragePath` at least on the characters
 * that can smuggle separators or line breaks (review P3).
 */
export function validAssistantDeployPath(value: string): boolean {
  if (typeof value !== 'string' || value.length === 0 || value.length > PUBLISH_MAX_DEPLOY_PATH_LENGTH) return false
  if (value.includes('\\') || IMAGE_PATH_CONTROL_CHARACTERS.test(value)) return false
  return value.split('/').every(segment => segment.length >= 1 && segment !== '..')
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** At most this many top-level entries are listed on the confirmation card. */
const PUBLISH_MAX_LISTED_TOP_LEVEL_ENTRIES = 20

/**
 * Compose the FIRST-publish confirmation copy from the i18n keys
 * `publishConfirmation.*` (plan D11): description with the project name,
 * detail box with the public-visibility warning FIRST (it must survive the
 * collapsed detail box), then account, directory, file count, and the
 * top-level entries of the scan root (names only, capped at
 * `PUBLISH_MAX_LISTED_TOP_LEVEL_ENTRIES` with an "+N more" line) so the user
 * can see WHAT is about to be published (review P2-5). No token and no
 * absolute path ever enters this text.
 */
export function buildPublishConfirmationText(facts: {
  accountName: string
  directory: string
  projectName: string
  fileCount: number
  totalBytes: number
  topLevelEntries: ReadonlyArray<string>
}): { description: string; detail: string } {
  const listed = facts.topLevelEntries.slice(0, PUBLISH_MAX_LISTED_TOP_LEVEL_ENTRIES)
  const overflow = facts.topLevelEntries.length - listed.length
  const lines = [
    `${i18n.t('publishConfirmation.field.visibility')}: ${i18n.t('publishConfirmation.value.public')}`,
    `${i18n.t('publishConfirmation.field.account')}: ${facts.accountName}`,
    `${i18n.t('publishConfirmation.field.directory')}: ${facts.directory}`,
    `${i18n.t('publishConfirmation.field.files')}: ${facts.fileCount} (${formatBytes(facts.totalBytes)})`,
  ]
  if (listed.length > 0) {
    lines.push(`${i18n.t('publishConfirmation.field.topLevel')}: ${listed.join(', ')}`)
    if (overflow > 0) {
      lines.push(i18n.t('publishConfirmation.value.moreEntries', { count: overflow }))
    }
  }
  return {
    description: i18n.t('publishConfirmation.description', { name: facts.projectName }),
    detail: lines.join('\n'),
  }
}

/** Stable digest over the collected publish set (path + size + content hash). */
function publishSetDigest(files: ReadonlyArray<PublishCollectedFile>): string {
  const hash = createHash('sha256')
  for (const file of [...files].sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0))) {
    hash.update(file.relativePath)
    hash.update('\0')
    hash.update(String(file.bytes))
    hash.update('\0')
    hash.update(file.contentDigest)
    hash.update('\n')
  }
  return hash.digest('hex')
}

function appendImagePreviewFence(content: string, files: ReadonlyArray<{ path: string }>): string {
  if (files.length === 0) return content
  const fences = files.map(file => [
    '',
    '```image-preview',
    JSON.stringify({ src: file.path, title: 'Generated image' }, null, 2),
    '```',
  ].join('\n'))
  return content + fences.join('')
}

/**
 * Collect every generated file's ABSOLUTE path from one result row for the
 * fences (review P1-1): the renderer reads `src` through `validateFilePath`,
 * which only accepts absolute paths (the U6 screenshot fence already uses
 * `absolutePath`). The result JSON keeps its workdir-relative `path` — the
 * skill depends on it; only the fence `src` must be absolute.
 */
function collectFenceFiles(row: Record<string, unknown>, into: Array<{ path: string }>): void {
  if (typeof row.absolutePath === 'string' && row.absolutePath !== '') {
    into.push({ path: row.absolutePath })
  }
  if (Array.isArray(row.allImages)) {
    for (const image of row.allImages) {
      const absolutePath = (image as { absolutePath?: unknown }).absolutePath
      if (typeof absolutePath === 'string' && absolutePath !== '') {
        into.push({ path: absolutePath })
      }
    }
  }
}

/** The host-tool root plus whether it fell back to the session store directory. */
interface HostToolRoot {
  workdir: SessionWorkdir
  /** True only when the root IS the session store directory (POO-379 rule 03). */
  isSessionStoreRoot: boolean
}

/**
 * Open the host-tool root (POO-379, rule 01): the session working directory
 * when one exists (a MISSING one still fails with the original error — no
 * fallback), otherwise the session's own store directory, otherwise the
 * verbatim `working_directory_unavailable` failure. The caller learns whether
 * the root IS the session store so publish can guard conversation records and
 * attachments (rule 03) and failures can point at the folder (rule 05).
 */
async function openHostToolRoot(deps: AssistantHostToolCallbackDeps): Promise<HostToolRoot> {
  const workingDirectory = deps.workingDirectory()
  if (typeof workingDirectory === 'string' && workingDirectory.trim() !== '') {
    return { workdir: await openSessionWorkdir(workingDirectory), isSessionStoreRoot: false }
  }
  const sessionStoreDirectory = deps.sessionStoreDirectory?.()
  if (typeof sessionStoreDirectory === 'string' && sessionStoreDirectory.trim() !== '') {
    try {
      return { workdir: await openSessionWorkdir(sessionStoreDirectory), isSessionStoreRoot: true }
    } catch (error) {
      // POO-379 review: name the ACTUAL folder that is missing in the
      // fallback branch — "working directory" would mislead the model. The
      // working-directory branch above keeps its original text untouched.
      if (error instanceof SessionWorkdirError && error.code === 'working_directory_unavailable') {
        const missing = /working directory is missing \(([^)]+)\)/.exec(error.message)
        if (missing) {
          throw new SessionWorkdirError('working_directory_unavailable', `session folder is missing (${missing[1]}): ${sessionStoreDirectory}`)
        }
        if (error.message.includes('working directory path is not a directory')) {
          throw new SessionWorkdirError('working_directory_unavailable', `session folder path is not a directory: ${sessionStoreDirectory}`)
        }
      }
      throw error
    }
  }
  throw new SessionWorkdirError('working_directory_unavailable', 'session has no working directory')
}

/**
 * POO-379 review: refuse a WRITE whose RESOLVED path lands on a runtime-
 * internal session-store entry (first segment only — conversation records,
 * host files, host subtrees and the store root's hidden agent-runtime
 * entries; deeper dot entries are the model's own and stay writable).
 * Resolution goes through the strict boundary first, so symlinks pointing at
 * internal entries, absolute paths, trailing slashes and case variants all
 * normalize to the on-disk spelling before the judgment. The judgment itself
 * is `isRuntimeInternalSessionStorePath` fed the REALPATH-RESOLVED native
 * path together with the store root, so existing-segment casing is the
 * on-disk casing. Writing the root itself is refused by the write layer.
 */
async function assertNotReservedSessionStorePath(workdir: SessionWorkdir, rawPath: string): Promise<void> {
  const resolved = await resolveSessionWorkdirPath(workdir, rawPath, { mustExist: false, kind: 'file' })
  if (isRuntimeInternalSessionStorePath(workdir.root, resolved.absolutePath)) {
    throw new SessionWorkdirError('path_outside_working_directory', `refusing to write a reserved session-store entry: ${resolved.relativePath}`)
  }
}

/** The `Session folder: <root>` line appended to fallback-root failure texts (POO-379 rule 05). */
function sessionFolderLine(workdir: SessionWorkdir): string {
  return `Session folder: ${workdir.root}`
}

/** Append the session-folder hint line when present; the message otherwise stays byte-identical. */
function appendSessionFolderHint(message: string, hint: string | undefined): string {
  return hint === undefined ? message : `${message}\n${hint}`
}

/**
 * Path error codes whose TOP-LEVEL failure text carries the session-folder
 * hint (POO-379 rule 05). Failures unrelated to paths —
 * `working_directory_unavailable`, `host_auth_failed`, … — never get it.
 */
const SESSION_FOLDER_HINT_ERROR_CODES: ReadonlySet<string> = new Set(['path_not_found', 'path_outside_working_directory'])

/** Map an orchestration error to a tool failure text. */
function orchestrationFailure(
  error: unknown,
  fallbackCode: string,
  fallbackMessage: string,
  sessionFolderHint?: string,
): HostToolText {
  if (error instanceof SessionWorkdirError) {
    const message = sessionFolderHint !== undefined && SESSION_FOLDER_HINT_ERROR_CODES.has(error.code)
      ? appendSessionFolderHint(error.message, sessionFolderHint)
      : error.message
    return toolFailure(error.code, message)
  }
  if (error instanceof Error && error.name === 'PublishConfirmationUnavailableError') {
    return toolFailure('publish_confirmation_unavailable', error.message)
  }
  const message = error instanceof Error ? error.message : String(error)
  return toolFailure(fallbackCode, `${fallbackMessage}: ${message}`)
}

// ============================================================
// Image tool path (HOST-IMG-*)
// ============================================================

interface PrevalidatedImageItem {
  prompt: string
  model?: string
  size?: string
  n?: number
  referenceImagePaths?: string[]
  outputDir: string
}

/**
 * Prevalidate ONE image item entirely locally (grammar + workdir containment).
 * Returns the executor-ready item, or the failure code plus a model-facing
 * message (`Image request rejected: <code>` plus the concrete reason when one
 * is available — review R3: the skill promises a per-item explanation, so a
 * bare `{ok:false,code}` row is not enough). Never touches the network and
 * never throws for caller-facing callers.
 */
async function prevalidateImageItem(
  workdir: SessionWorkdir,
  rawItem: { prompt: string; model?: string; size?: string; n?: number; referenceImagePaths?: string[]; outputDir?: string },
  isSessionStoreRoot: boolean,
): Promise<{ ok: true; item: PrevalidatedImageItem } | { ok: false; code: string; message: string }> {
  const outputDirRaw = typeof rawItem.outputDir === 'string' && rawItem.outputDir.trim() !== '' ? rawItem.outputDir : 'assets'
  const rejection = (code: string, detail?: string): { ok: false; code: string; message: string } =>
    ({ ok: false, code, message: detail ? `Image request rejected: ${code} (${detail})` : `Image request rejected: ${code}` })
  try {
    const outputDirResolved = await resolveSessionWorkdirPath(workdir, outputDirRaw, { mustExist: false, kind: 'dir' })
    if (!validAssistantImagePath(outputDirResolved.relativePath)) {
      return rejection('image_invalid_input', `outputDir "${outputDirRaw}" is not a valid output path`)
    }
    // POO-379 review: under a session-store root the outputDir is a WRITE,
    // so it must never land on a runtime-internal session-store entry
    // (first-segment rule — conversation records, host state and the store
    // root's hidden agent-runtime entries; deeper dot entries are the
    // model's own). Reference-image reads are not affected. The wording
    // matches the publish refusal (review round 2 P3-4).
    if (isSessionStoreRoot && isReservedSessionStorePath(workdir.root, outputDirResolved.relativePath)) {
      return rejection('image_invalid_input', `outputDir "${outputDirRaw}" is an internal or hidden entry of the session folder (${outputDirResolved.relativePath})`)
    }
    // Cheap local prevalidation (review P3): an outputDir that already exists
    // as a regular file can never receive images — reject BEFORE any paid
    // dispatch instead of failing after payment inside the executor.
    try {
      const outputDirStat = await stat(outputDirResolved.absolutePath)
      if (!outputDirStat.isDirectory()) {
        return rejection('image_invalid_input', `outputDir "${outputDirRaw}" exists but is not a directory`)
      }
    } catch {
      // Missing outputDir is fine — the executor creates it.
    }
    const referenceImagePaths: string[] = []
    for (const rawReference of rawItem.referenceImagePaths ?? []) {
      const resolved = await resolveSessionWorkdirPath(workdir, rawReference, { mustExist: true, kind: 'file' })
      if (!validAssistantImagePath(resolved.relativePath)) {
        return rejection('image_invalid_input', `reference image "${rawReference}" is not a valid path`)
      }
      referenceImagePaths.push(resolved.relativePath)
    }
    return {
      ok: true,
      item: {
        prompt: rawItem.prompt,
        ...(rawItem.model !== undefined ? { model: rawItem.model } : {}),
        ...(rawItem.size !== undefined ? { size: rawItem.size } : {}),
        ...(rawItem.n !== undefined ? { n: rawItem.n } : {}),
        ...(referenceImagePaths.length > 0 ? { referenceImagePaths } : {}),
        outputDir: outputDirResolved.relativePath,
      },
    }
  } catch (error) {
    if (error instanceof SessionWorkdirError) {
      // error.message already carries `[code] <detail>` — keep it verbatim.
      return { ok: false, code: error.code, message: `Image request rejected: ${error.message}` }
    }
    throw error
  }
}

function formatImageItemResult(index: number, result: AssistantImageItemResult): Record<string, unknown> {
  if (!result.ok) {
    // Review R3: every failed row carries a readable reason — the executor's
    // own message when it diagnosed the cause, the shared fallback otherwise.
    return { index, ok: false, code: result.code, message: result.message ?? `Image request rejected: ${result.code}` }
  }
  const [main] = result.files
  if (!main) {
    return { index, ok: false, code: 'no_output', message: 'Image request rejected: no_output' }
  }
  return {
    index,
    ok: true,
    requestId: result.requestId,
    settlement: result.settlement,
    path: main.path,
    absolutePath: main.absolutePath,
    mimeType: main.mimeType,
    bytes: main.bytes,
    ...(main.width !== undefined ? { width: main.width } : {}),
    ...(main.height !== undefined ? { height: main.height } : {}),
    ...(result.files.length > 1 ? {
      allImages: result.files.map(file => ({
        path: file.path,
        absolutePath: file.absolutePath,
        mimeType: file.mimeType,
        bytes: file.bytes,
        ...(file.width !== undefined ? { width: file.width } : {}),
        ...(file.height !== undefined ? { height: file.height } : {}),
      })),
    } : {}),
  }
}

// POO-286 §10 (reserved): per-turn admitted-image counter. The plan reserves
// THIS exact spot — right after admission succeeded — for a future per-turn
// image cap (default 30 admitted images per turn, enforced locally before the
// next dispatch). It is deliberately a documented NO-OP on this card; do not
// wire it up here without its own card.
const noteAdmittedImagesForTurn = (_admittedImageCount: number): void => {}

async function executeImageTool(
  deps: AssistantHostToolCallbackDeps,
  rawArgs: Record<string, unknown>,
  batch: boolean,
): Promise<HostToolText> {
  const scope = deps.scope()
  if (!scope) {
    return toolFailure('host_auth_failed', 'The assistant session scope is unavailable or stale; sign in and retry.')
  }
  // POO-379 rule 05: when the root fell back to the session store directory,
  // TOP-LEVEL path failures name that folder so the model knows where to
  // place files. Undefined until the root opens — `working_directory_unavailable`
  // and other path-unrelated failures keep their text unchanged. Per-item
  // prevalidation rows stay unchanged.
  let sessionFolderHint: string | undefined
  try {
    const { workdir, isSessionStoreRoot } = await openHostToolRoot(deps)
    if (isSessionStoreRoot) sessionFolderHint = sessionFolderLine(workdir)
    const formatIssues = (error: { issues: Array<{ path: PropertyKey[]; message: string }> }): string =>
      error.issues.map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ')
    // Local per-item prevalidation (plan U4). A batch item that is out of
    // bounds or invalid fails ALONE; the other items still run (HOST-IMG-02).
    let rawItems: Array<{ prompt: string; model?: string; size?: string; n?: number; referenceImagePaths?: string[]; outputDir?: string }>
    let batchModel: string | undefined
    if (batch) {
      const parsed = AssistantImageBatchSchema.safeParse(rawArgs)
      if (!parsed.success) {
        return toolFailure('image_invalid_input', `Invalid image tool arguments: ${formatIssues(parsed.error)}`)
      }
      rawItems = [...parsed.data.items]
      batchModel = parsed.data.model || undefined
    } else {
      const parsed = AssistantImageGenerateSchema.safeParse(rawArgs)
      if (!parsed.success) {
        return toolFailure('image_invalid_input', `Invalid image tool arguments: ${formatIssues(parsed.error)}`)
      }
      rawItems = [parsed.data]
    }
    const validated: Array<{ index: number; item: PrevalidatedImageItem }> = []
    const failed: Array<{ index: number; ok: false; code: string; message: string }> = []
    for (const [index, rawItem] of rawItems.entries()) {
      const candidate = {
        ...rawItem,
        ...(batch && !rawItem.model && batchModel ? { model: batchModel } : {}),
      }
      const outcome = await prevalidateImageItem(workdir, candidate, isSessionStoreRoot)
      if (outcome.ok) {
        validated.push({ index, item: outcome.item })
      } else if (batch) {
        failed.push({ index, ok: false, code: outcome.code, message: outcome.message })
      } else {
        // Single call: the item's failure IS the top-level failure text, so a
        // path failure under a session-store root names the folder (POO-379
        // rule 05); non-path codes and batch rows stay unchanged.
        const code = outcome.code === 'image_invalid_input' ? 'image_invalid_input' : outcome.code
        return toolFailure(code, appendSessionFolderHint(
          outcome.message,
          SESSION_FOLDER_HINT_ERROR_CODES.has(code) ? sessionFolderHint : undefined,
        ))
      }
    }

    // ProductSpace connection: must be the space's own admin-managed open
    // connection (same contract as the assistant compute path).
    const connection = await deps.resolveSpaceConnection(scope)
    if (!connection || connection.slug !== `polo-space-${scope.productSpaceId}` || connection.managedBy !== 'admin') {
      return toolFailure('host_configuration_unavailable', 'The ProductSpace image connection is not configured or not admin-managed.')
    }
    let billing: ManagedBillingHooks | undefined
    try {
      billing = deps.billingFor(connection)
    } catch (error) {
      // D10: a throwing billing hook is a configuration problem, not an image
      // failure — never surface it as `image_failed` (review P3).
      return toolFailure('host_configuration_unavailable', `The metered billing path is unavailable: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (!billing) {
      // Fail closed: an unmetered paid call is never acceptable.
      return toolFailure('host_configuration_unavailable', 'The metered billing path for the ProductSpace connection is unavailable.')
    }
    const executor = getAssistantHostToolExecutor()
    if (!executor) {
      return toolFailure('host_configuration_unavailable', 'The desktop host executor is not installed.')
    }

    if (validated.length === 0) {
      return {
        content: JSON.stringify({
          results: failed.map(entry => ({ ...entry })),
        }),
        isError: false,
      }
    }

    const results = await executor.image({
      connectionSlug: connection.slug,
      billing,
      signal: deps.signal() ?? NEVER_ABORTED_SIGNAL,
      workdir,
      items: validated.map(entry => entry.item),
    })

    const admittedImages = results.reduce((total, item) => item.ok
      ? total + item.files.length
      : total, 0)
    noteAdmittedImagesForTurn(admittedImages)

    if (batch) {
      const byOrder = new Map<number, AssistantImageItemResult>()
      let cursor = 0
      for (const entry of validated) {
        byOrder.set(entry.index, results[cursor++]!)
      }
      const resultRows: Array<Record<string, unknown>> = []
      const fenceFiles: Array<{ path: string }> = []
      for (const [index] of rawItems.entries()) {
        const failedEntry = failed.find(entry => entry.index === index)
        if (failedEntry) {
          resultRows.push({ index, ok: false, code: failedEntry.code, message: failedEntry.message })
          continue
        }
        const row = formatImageItemResult(index, byOrder.get(index)!)
        resultRows.push(row)
        collectFenceFiles(row, fenceFiles)
      }
      return {
        content: appendImagePreviewFence(JSON.stringify({ results: resultRows }), fenceFiles),
        isError: false,
      }
    }

    const single = results[0]
    if (!single || !single.ok) {
      const code = single && !single.ok ? single.code : 'image_failed'
      // Review R3: metering_unconfirmed must not read as a billing outage.
      // This layer has NO admission error, so the specific category text —
      // admin unreachable vs refused model — is the dispatcher's job: when it
      // rode the row, surface that row verbatim (it names the real cause).
      // Otherwise stay strictly neutral (never "the model has no route").
      const rowMessage = single && !single.ok ? single.message : undefined
      const message = code === 'metering_unconfirmed'
        ? messageCarriesMeteringHint(rowMessage)
          ? rowMessage!
          : `Image generation failed: ${code}${meteringUnconfirmedHint('unclassified')}`
        : `Image generation failed: ${code}`
      return toolFailure(code, message)
    }
    const row = formatImageItemResult(0, single)
    const fenceFiles: Array<{ path: string }> = []
    collectFenceFiles(row, fenceFiles)
    return {
      content: appendImagePreviewFence(JSON.stringify(row), fenceFiles),
      isError: false,
    }
  } catch (error) {
    return orchestrationFailure(error, 'image_failed', 'Image generation failed', sessionFolderHint)
  }
}

// ============================================================
// Publish tool path (HOST-PUB-*)
// ============================================================

interface PublishCollectedFile {
  /** Workdir-relative path — the read path through the session boundary. */
  relativePath: string
  absolutePath: string
  /** Scan-root-relative path — what gets deployed to the site root (review P0-1). */
  deployPath: string
  bytes: number
  /** sha256 over the content as read at collection time (review P2-3). */
  contentDigest: string
}

interface PublishCollection {
  files: PublishCollectedFile[]
  skippedSymlinks: number
  digest: string
}

/** At most this many publishable subdirectories are listed on the projectDir-required refusal. */
const PUBLISH_MAX_LISTED_SESSION_SUBDIRECTORIES = 20

/**
 * POO-379 (rule 03): the publishable top-level subdirectories of the session
 * store root for the refusal text. Exclusion uses the SAME predicate that
 * guards `projectDir` (`isReservedSessionStorePath` over the store root), so
 * what is listed is exactly what is allowed — runtime-internal entries
 * (host subtrees, and hidden agent-runtime directories such as
 * `.pi-sessions` / `.pi-agent`) never appear. Sorted by name, capped, each
 * with a trailing `/`. Best effort: a failing listing counts as empty (same
 * as the confirmation card).
 */
async function listPublishableSessionSubdirectories(root: string): Promise<string[]> {
  try {
    return (await readdir(root, { withFileTypes: true }))
      .filter(entry => entry.isDirectory()
        && !entry.name.startsWith('.')
        && !isReservedSessionStorePath(root, entry.name))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      .slice(0, PUBLISH_MAX_LISTED_SESSION_SUBDIRECTORIES)
      .map(entry => `${entry.name}/`)
  } catch {
    return []
  }
}

/**
 * Refusal text for a whole-root publish against a session STORE directory
 * (POO-379 rule 03): the session folder also holds conversation records and
 * attachments, so it can never be published as a whole.
 */
function buildSessionStoreRootPublishRefusal(workdir: SessionWorkdir, subdirectories: ReadonlyArray<string>): string {
  const available = subdirectories.length > 0 ? subdirectories.join(', ') : '(none yet) - create one first.'
  return [
    'Nothing was deployed: this session has no working directory, so the publish root is the session folder, which also holds conversation records and attachments and cannot be published as a whole.',
    'Put the site files in one subdirectory of the session folder, then call polo_publish_airdrop again with projectDir set to it.',
    'If no subdirectory holds the site files yet, create a new one that contains only the site files.',
    `Subdirectories available: ${available}`,
    sessionFolderLine(workdir),
  ].join('\n')
}

/**
 * Refusal text for a projectDir landing on a reserved session-store entry
 * (POO-379 rule 03, acceptance hotfix; wording per review round 2 P3-1).
 * Names the refused store-root-relative path and describes the CATEGORY —
 * the entry list itself lives only in `session-dir-containment.ts` and is
 * deliberately NOT enumerated here (a second list would drift).
 */
function buildReservedSessionStorePathRefusal(workdir: SessionWorkdir, relativePath: string): string {
  return [
    `Nothing was deployed: \`${relativePath}\` is an internal or hidden entry of the session folder (the conversation's own records, user uploads, host state or the agent runtime's files) — these are never site files and are never published.`,
    'Pick a different subdirectory of the session folder that holds only the site files, then call polo_publish_airdrop again with projectDir set to it.',
    sessionFolderLine(workdir),
  ].join('\n')
}

/**
 * Collect the publishable file set under `scanRootRelative`. Exported for
 * tests: the runtime-internal-entry skip (POO-379 rule 03, judged by the
 * POO-373-derived `isReservedSessionStorePath` against the STORE root) is
 * only reachable here — the scan-root guards keep real publishes outside
 * the internal entries, so the file-level and directory-level skips below
 * are pure defense.
 */
export async function collectPublishFiles(
  workdir: SessionWorkdir,
  scanRootRelative: string,
  includeDirs: ReadonlySet<string>,
  excludeReservedEntries: boolean,
): Promise<PublishCollection> {
  const collected = await collectSessionWorkdirFiles(workdir, scanRootRelative, {
    includeDir: (relativeDir, isTopLevel) => {
      if (!isTopLevel || relativeDir === '') return true
      // POO-379 (rule 03, defensive): runtime-internal session-store entries
      // are never descended into when the guard is on. `relativeDir` is
      // relative to the COLLECTION root, but reservation is judged against
      // the STORE root — otherwise a publishable site's own top-level
      // `attachments/` or `downloads/` (under scanRoot `site`) would be
      // silently dropped.
      if (excludeReservedEntries && isReservedSessionStorePath(workdir.root, scanRootRelative === '' ? relativeDir : `${scanRootRelative}/${relativeDir}`)) return false
      // Only top-level names are consulted (plan D12).
      if (PUBLISH_TOP_LEVEL_SKIP_DIRS.has(relativeDir) && !includeDirs.has(relativeDir)) return false
      return true
    },
    maxFiles: PUBLISH_MAX_FILES,
    maxFileBytes: PUBLISH_MAX_FILE_BYTES,
    maxTotalBytes: PUBLISH_MAX_TOTAL_BYTES,
  })
  // `relativePath` is relative to the WORKING DIRECTORY root, but the deployed
  // path must be relative to the SCAN ROOT (same contract as the app-side tool
  // in app-sdk-session-tools.ts) — otherwise `projectDir: 'dist'` publishes
  // `dist/…`-prefixed paths and the site root has no `index.html` (review P0-1).
  const rootPrefix = scanRootRelative === '' ? '' : `${scanRootRelative}/`
  const files: PublishCollectedFile[] = []
  for (const file of collected.files) {
    // POO-379 (rule 03, defensive): files under runtime-internal session-
    // store entries (session.jsonl, hidden agent-runtime state,
    // attachments/…) never reach the deploy set. The scan-root guards
    // already keep the root outside the internal entries — this is the
    // second layer.
    if (excludeReservedEntries && isReservedSessionStorePath(workdir.root, file.relativePath)) continue
    const deployPath = file.relativePath.startsWith(rootPrefix)
      ? file.relativePath.slice(rootPrefix.length)
      : file.relativePath
    if (!validAssistantDeployPath(deployPath)) {
      throw new SessionWorkdirError('path_outside_working_directory', `publish path is not deployable: ${file.relativePath}`)
    }
    // Read each file ONCE now to fingerprint its content; `deployFiles` still
    // reads lazily through the session boundary (plan D12 / review P2-3 — a
    // same-size rewrite between collect and deploy must not pass the digest).
    const content = await readSessionWorkdirFile(workdir, file.relativePath, PUBLISH_MAX_FILE_BYTES)
    files.push({
      relativePath: file.relativePath,
      absolutePath: file.absolutePath,
      deployPath,
      bytes: file.bytes,
      contentDigest: createHash('sha256').update(content.data).digest('hex'),
    })
  }
  return { files, skippedSymlinks: collected.skippedSymlinks, digest: publishSetDigest(files) }
}

async function executePublishTool(
  deps: AssistantHostToolCallbackDeps,
  rawArgs: Record<string, unknown>,
): Promise<HostToolText> {
  const scope = deps.scope()
  if (!scope) {
    return toolFailure('host_auth_failed', 'The assistant session scope is unavailable or stale; sign in and retry.')
  }
  try {
    const { workdir, isSessionStoreRoot } = await openHostToolRoot(deps)
    // POO-379 rule 05: failures under a session-store root name the folder.
    const sessionFolderHint = isSessionStoreRoot ? sessionFolderLine(workdir) : undefined
    const parsed = AssistantPublishAirdropSchema.safeParse(rawArgs)
    if (!parsed.success) {
      return toolFailure('publish_invalid_input', `Invalid publish arguments: ${parsed.error.issues.map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ')}`)
    }
    const executor = getAssistantHostToolExecutor()
    if (!executor) {
      return toolFailure('publish_unavailable', 'The desktop host executor is not installed.')
    }

    const name = parsed.data.name.trim()
    const projectId = parsed.data.projectId?.trim() || undefined
    const verifyUrl = parsed.data.verifyUrl !== false
    const includeDirs = new Set<string>(
      (parsed.data.includeDirs ?? [])
        .map(dir => dir.replace(/^\/+|\/+$/g, ''))
        .filter(dir => dir !== ''),
    )

    // The scan root is the working directory by default; `projectDir` must be
    // an EXISTING subdirectory inside it (plan D12). An outside or missing
    // directory is invalid publish input (HOST-PUB-06).
    const projectDirRaw = parsed.data.projectDir?.trim() ?? ''
    const projectDir = projectDirRaw === '' || projectDirRaw === '.' || projectDirRaw === './' ? '' : projectDirRaw.replace(/^\.\//, '').replace(/\/+$/, '')
    let collection: PublishCollection
    let scanRoot: ResolvedSessionWorkdirPath
    try {
      scanRoot = await resolveSessionWorkdirPath(workdir, projectDir, { mustExist: true, kind: 'dir' })
      // POO-379 (rule 03): when the root IS the session store directory, a
      // whole-root publish would ship conversation records and user
      // attachments — refuse it BEFORE any collection, binding, confirmation
      // or deploy, and likewise a projectDir inside a reserved entry.
      // Sessions WITH a working directory are untouched by these guards.
      if (isSessionStoreRoot && scanRoot.relativePath === '') {
        return toolFailure('publish_project_dir_required',
          buildSessionStoreRootPublishRefusal(workdir, await listPublishableSessionSubdirectories(workdir.root)))
      }
      if (isSessionStoreRoot && isReservedSessionStorePath(workdir.root, scanRoot.relativePath)) {
        return toolFailure('publish_invalid_input', buildReservedSessionStorePathRefusal(workdir, scanRoot.relativePath))
      }
      collection = await collectPublishFiles(workdir, scanRoot.relativePath, includeDirs, isSessionStoreRoot)
    } catch (error) {
      if (error instanceof SessionWorkdirError
        && (error.code === 'path_outside_working_directory' || error.code === 'path_not_found')) {
        // POO-379 rule 05: under a session-store root the failure names the
        // folder so the model knows where to place the projectDir.
        return toolFailure('publish_invalid_input', appendSessionFolderHint(
          `projectDir must be an existing subdirectory of the session working directory: ${error.message}`,
          sessionFolderHint,
        ))
      }
      if (error instanceof SessionWorkdirError && error.code === 'path_too_large') {
        return toolFailure('publish_invalid_input', error.message)
      }
      throw error
    }
    if (collection.files.length === 0) {
      return toolFailure('publish_invalid_input', 'No publishable files found in the project directory.')
    }

    // Consent quality (review P2-5): publishing the WORKING DIRECTORY ROOT
    // makes the user's real project directory public. A credential-looking
    // file must never ride along — refuse and point at `projectDir` (an
    // explicit build-output directory is the escape hatch). Review R2: the
    // decision follows the RESOLVED scan root — `x/..`, `./.` or `a/..` all
    // land on the root even though the raw string is non-empty, and a
    // symlink pointing at the root resolves the same way.
    if (scanRoot.relativePath === '') {
      const credentialFiles = collection.files
        .filter(file => CREDENTIAL_FILENAME_PATTERNS.some(pattern => pattern.test(file.relativePath.split('/').pop() ?? '')))
      if (credentialFiles.length > 0) {
        return toolFailure('publish_invalid_input', [
          'Publishing the working directory root was refused: it contains credential-looking files:',
          ...credentialFiles.map(file => `- ${file.deployPath}`),
          'Pass a projectDir pointing at the build output directory, or remove these files.',
        ].join('\n'))
      }
    }

    // Top-level entries of the scan root for the confirmation card (review
    // P2-5). Names only — never absolute paths. Best effort: if the listing
    // races with a concurrent writer, the card simply omits it (the collector
    // above already proved the directory is listable).
    let topLevelEntries: string[] = []
    try {
      topLevelEntries = (await readdir(scanRoot.absolutePath, { withFileTypes: true }))
        .filter(entry => !entry.name.startsWith('.'))
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        .map(entry => (entry.isDirectory() ? `${entry.name}/` : entry.name))
    } catch {
      topLevelEntries = []
    }

    // AirDrop binding: automatically bind with the logged-in account when not
    // bound yet (HOST-PUB-01). Never retried beyond this single attempt.
    let accountName: string | undefined
    const status = await executor.airdrop.status(scope.accountId)
    if (status.bound) {
      accountName = status.account?.name ?? scope.accountId
    } else {
      const bound = await executor.airdrop.bind(scope.accountId)
      if (!bound.ok) {
        // POO-379: the executor's detail (when present) names the real cause
        // without ever carrying a token.
        return toolFailure(bound.code, `AirDrop binding failed: ${bound.code}${bound.detail ? ` (${bound.detail})` : ''}`)
      }
      accountName = bound.account.name
    }

    // FIRST publish of a NEW project goes through the confirmation gate
    // (plan D11). Updates carrying projectId are never re-confirmed
    // (HOST-PUB-04). A decline, timeout, abort or post-approval scope change
    // resolves to `allowed === false` — and NOTHING is deployed.
    if (!projectId) {
      const confirmation = buildPublishConfirmationText({
        accountName: accountName ?? scope.accountId,
        // Review R2: the label follows the resolved scan root too — `x/..`
        // publishing the root shows '.' instead of a misleading subdirectory.
        directory: scanRoot.relativePath === '' ? '.' : projectDir,
        projectName: name,
        fileCount: collection.files.length,
        totalBytes: collection.files.reduce((total, file) => total + file.bytes, 0),
        topLevelEntries,
      })
      let allowed: boolean
      try {
        allowed = await deps.confirmPublish({
          requestId: `publish-confirm-${randomUUID()}`,
          description: confirmation.description,
          detail: confirmation.detail,
        })
      } catch (error) {
        if (error instanceof PublishConfirmationUnavailableError) throw error
        throw new Error(`Publish confirmation failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (!allowed) {
        return toolFailure('publish_declined', 'The AirDrop publish was not confirmed; nothing was published.')
      }
      // Re-collect after approval and compare digests (plan D12): files that
      // changed during the wait MUST NOT be published silently. Every failure
      // past the approval is a `publish_*` outcome (review P3) — the caller
      // has already agreed, so leaking an `io_failed`/`path_not_found` code
      // here would mislead prefix-matching skill scripts.
      let rechecked: PublishCollection
      try {
        const recheckScanRoot = await resolveSessionWorkdirPath(workdir, projectDir, { mustExist: true, kind: 'dir' })
        // POO-379 review: replay the session-store guards — the scan root can
        // CHANGE while the user reads the card (e.g. `site/` replaced by a
        // symlink pointing at the folder root), and approval was given for
        // the directory that was scanned BEFORE the wait.
        if (isSessionStoreRoot && recheckScanRoot.relativePath === '') {
          return toolFailure('publish_project_dir_required',
            buildSessionStoreRootPublishRefusal(workdir, await listPublishableSessionSubdirectories(workdir.root)))
        }
        if (isSessionStoreRoot && isReservedSessionStorePath(workdir.root, recheckScanRoot.relativePath)) {
          return toolFailure('publish_invalid_input', buildReservedSessionStorePathRefusal(workdir, recheckScanRoot.relativePath))
        }
        rechecked = await collectPublishFiles(workdir, recheckScanRoot.relativePath, includeDirs, isSessionStoreRoot)
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        return toolFailure('publish_failed', `The project could not be re-read after confirmation; nothing was published. Retry polo_publish_airdrop. (${reason})`)
      }
      if (rechecked.digest !== collection.digest) {
        return toolFailure('publish_failed', 'The project files changed while waiting for confirmation; call polo_publish_airdrop again to publish the current state.')
      }
      collection = rechecked
    }

    let deployed: Awaited<ReturnType<typeof executor.airdrop.deployFiles>>
    try {
      deployed = await executor.airdrop.deployFiles(
        scope.accountId,
        { name, ...(projectId ? { projectId } : {}), verifyUrl },
      collection.files.map(file => ({
        // Deploy path relative to the SCAN ROOT (review P0-1); reads keep
        // using the workdir-relative path through the session boundary.
        path: file.deployPath,
        read: async () => {
          // The sha256 digest proven at (re-)collection time is the LAST
          // gate: a file swapped between the recheck and the actual upload —
          // e.g. replaced by a symlink, or rewritten in place — must never
          // reach deploy. (There is deliberately no reserved-entry check
          // here: collection already filtered the set by the same predicate,
          // and the judgment is lexical on the stored path, so it cannot
          // change after collection — a swap is caught by the digest.)
          let content: Awaited<ReturnType<typeof readSessionWorkdirFile>>
          try {
            content = await readSessionWorkdirFile(workdir, file.relativePath, PUBLISH_MAX_FILE_BYTES)
          } catch {
            // Removed, replaced or otherwise unreadable — the typed,
            // content-free error is what the desktop executor maps into the
            // model-facing detail (P2-2); no path, no bytes.
            throw new PublishFileReadError('unreadable')
          }
          const digest = createHash('sha256').update(content.data).digest('hex')
          if (digest !== file.contentDigest) {
            throw new PublishFileReadError('changed_after_prepare')
          }
          return content.data
        },
      })),
      )
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      return toolFailure('publish_failed', `AirDrop deploy failed while reading the approved files: ${reason}`)
    }
    if (!deployed.ok) {
      return toolFailure(deployed.code, `AirDrop deploy failed: ${deployed.code}${deployed.detail ? ` (${deployed.detail})` : ''}`)
    }
    return {
      content: JSON.stringify({
        provider: deployed.provider,
        projectId: deployed.projectId,
        slug: deployed.slug,
        url: deployed.url,
        version: deployed.version,
        isPublic: deployed.isPublic,
        ...(deployed.verified !== undefined ? { verified: deployed.verified } : {}),
        ...(deployed.verifyStatus !== undefined ? { verifyStatus: deployed.verifyStatus } : {}),
      }),
      isError: false,
    }
  } catch (error) {
    return orchestrationFailure(error, 'publish_failed', 'AirDrop publish failed')
  }
}

// ============================================================
// Entry points
// ============================================================

/**
 * Build the session-scoped `executeHostTool` / `saveSessionFile` /
 * `resolveSavePath` callbacks. Pure dependency injection — SessionManager
 * wires the managed session's scope/billing/working-directory/abort sources;
 * tests inject fakes.
 */
export function createAssistantHostToolCallbacks(deps: AssistantHostToolCallbackDeps): {
  executeHostTool: (toolName: string, args: Record<string, unknown>) => Promise<HostToolText>
  saveSessionFile: (rawPath: string, bytes: Uint8Array, options?: { maxBytes?: number }) => Promise<SessionFileSaveResult>
  resolveSavePath: (rawPath: string) => Promise<unknown>
} {
  return {
    executeHostTool: async (toolName, args) => {
      switch (toolName) {
        case 'polo_image_generate':
          return executeImageTool(deps, args ?? {}, false)
        case 'polo_image_batch':
          return executeImageTool(deps, args ?? {}, true)
        case 'polo_publish_airdrop':
          return executePublishTool(deps, args ?? {})
        default:
          return toolFailure('invalid_tool_call', `Unknown host tool: ${toolName}`)
      }
    },
    saveSessionFile: async (rawPath, bytes, options) => {
      try {
        const { workdir, isSessionStoreRoot } = await openHostToolRoot(deps)
        // POO-379 review: under a session-store root a save is a WRITE into
        // the folder that holds the conversation records and attachments —
        // a resolved path landing on a reserved entry is refused outright
        // (otherwise `screenshot --save session.jsonl` could overwrite the
        // transcript). Sessions with a working directory are unaffected.
        if (isSessionStoreRoot) {
          await assertNotReservedSessionStorePath(workdir, rawPath)
        }
        const written = await writeSessionWorkdirFile(workdir, rawPath, bytes, { maxBytes: options?.maxBytes })
        return { ok: true, path: written.relativePath, absolutePath: written.absolutePath, bytes: written.bytes }
      } catch (error) {
        if (error instanceof SessionWorkdirError) {
          return { ok: false, code: error.code, message: error.message }
        }
        return { ok: false, code: 'io_failed', message: `Failed to save file: ${error instanceof Error ? error.message : String(error)}` }
      }
    },
    // Review R3: `browser_tool screenshot --save` resolves the path through
    // the SAME strict boundary BEFORE capturing, so an escaping or invalid
    // path fails up front (`SessionWorkdirError` propagates verbatim) instead
    // of after a wasted screenshot.
    resolveSavePath: async rawPath => {
      const { workdir, isSessionStoreRoot } = await openHostToolRoot(deps)
      // Same write-guard as `saveSessionFile` (POO-379 review): the screenshot
      // --save prevalidation must refuse reserved entries up front, with the
      // verbatim SessionWorkdirError.
      if (isSessionStoreRoot) {
        await assertNotReservedSessionStorePath(workdir, rawPath)
      }
      return resolveSessionWorkdirPath(workdir, rawPath, { mustExist: false, kind: 'file' })
    },
  }
}

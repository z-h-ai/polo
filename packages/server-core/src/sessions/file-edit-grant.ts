/**
 * POO-450 (U6): the per-turn named-file grant and the `edit_file_at` /
 * `open_file_in_sidebar` tool facade.
 *
 * PER-TURN GRANT (机制 6 / interface B): a send that carries
 * `SendMessageOptions.fileEdit` arms EXACTLY ONE file for THIS turn — the
 * grant stores the named path's REALPATH + project identity + the turn
 * generation it was registered on. A tool call in another turn, or for any
 * other path, is refused `not_the_named_file`. The answer to a needsReply
 * card re-carries the same target, so the next turn re-registers the grant
 * (续上) — nothing is ever granted across turns implicitly.
 *
 * THE FACADE: every judgment the STC handler delegates lives here —
 *   ① the named-file grant (above),
 *   ② the per-turn write-policy verdict (managers-policy members blocked),
 *   ③ the edit-lease acquire for project files (U3 client; 409 → deferred;
 *      unavailable/forbidden degrades to proceeding, UEE-34),
 *   ④ the U4/U2 applyEdits dispatch — ALL writes ride the one pipeline,
 *   ⑤ forkOnWrite: clone to `<stem>（助手的版本）.<ext>` and edit THAT file
 *      (the pipeline's own pre-change snapshot records the clone as the
 *      fork's initial history entry); the original is never touched,
 *   ⑥ the change-set store record,
 *   ⑦ the immediate project publish for project files (ai-edit),
 *   ⑧ the two transient session events (file_edit_result /
 *      open_file_in_sidebar) and the deferred-queue handoff.
 *
 * Every expected outcome is a STRUCTURED return, never a throw with details.
 */

import { createHash } from 'crypto'
import { copyFileSync, existsSync, readFileSync, realpathSync, statSync } from 'fs'
import { basename, dirname, extname, join } from 'path'
import type { HandlerDeps } from '../handlers/handler-deps'
import type { ISessionManager } from '../handlers/session-manager-interface'
import type {
  FileEditApplyResult,
  FileEditChangeRecord,
  FileEditOp,
} from '@polo-ai/shared/protocol'
import type {
  FileEditApplyInput,
  FileEditAtFacade,
  FileEditAtOutcome,
  FileEditNamedTarget,
  FileEditSidebarInput,
} from '@polo-ai/session-tools-core'
import { applyEditsTo } from '../file-edit/apply-edits'
import { DEFERRED_FILE_EDIT_LIMITS, enqueueDeferredFileEdit, type DeferredFileEditEntry } from '../file-edit/deferred-queue'
import { recordChangeSet } from '../file-edit/change-set-store'
import { publishProjectFileEdit } from '../file-edit/project-sync'
import { pcFetchProjectFile } from '../project-context/service'
import { checkWriteGrantFor, describeFile, type WritePipelineContext } from '../file-edit/write-pipeline'
import type { RequestContext } from '../transport/types'
import type { PermissionMode } from '@polo-ai/shared/agent/mode-types'

/* ------------------------------------------------------------------ */
/* the per-turn named-file grant store                                 */
/* ------------------------------------------------------------------ */

export interface FileEditTurnGrant extends FileEditNamedTarget {
  /** The processing generation the grant was registered on — the ONLY turn
   * that may consume it. A newer generation invalidates it. */
  turnGeneration: number
  /** The send's forkOnWrite intent (the tool may omit it per call). */
  forkOnWrite?: boolean
}

/** sessionId → THIS turn's grant (runtime-only; a restart clears it). */
const turnGrants = new Map<string, FileEditTurnGrant>()

export function registerFileEditTurnGrant(sessionId: string, grant: FileEditTurnGrant): void {
  turnGrants.set(sessionId, grant)
}

export function getFileEditTurnGrant(sessionId: string): FileEditTurnGrant | null {
  return turnGrants.get(sessionId) ?? null
}

export function clearFileEditTurnGrant(sessionId: string): void {
  turnGrants.delete(sessionId)
}

/** Test isolation seam. */
export function resetFileEditTurnGrantsForTests(): void {
  turnGrants.clear()
}

/** realpath with a non-throwing fallback (missing file → the raw path). */
function realpathSafe(p: string): string {
  try {
    return realpathSync.native(p)
  } catch {
    return p
  }
}

export type FileEditGrantVerdict =
  | { ok: true; grant: FileEditTurnGrant; realPath: string }
  | { ok: false; reason: 'not_the_named_file'; detail: string }

/**
 * THE named-file check: the tool's `file` must realpath-resolve to EXACTLY
 * the path this turn named (checked against the CURRENT generation — a grant
 * from an earlier turn never validates a later one).
 */
export function checkFileEditNamedFile(
  sessionId: string,
  file: string,
  turnGeneration: number,
): FileEditGrantVerdict {
  const grant = turnGrants.get(sessionId)
  if (!grant || grant.turnGeneration !== turnGeneration) {
    return {
      ok: false,
      reason: 'not_the_named_file',
      detail: 'this turn did not name a file to edit',
    }
  }
  const realPath = realpathSafe(file)
  if (realPath !== grant.realPath) {
    return {
      ok: false,
      reason: 'not_the_named_file',
      detail: 'only the file the user named this turn may be edited',
    }
  }
  return { ok: true, grant, realPath }
}

/* ------------------------------------------------------------------ */
/* the <file_edit_target> reminder block (interface C — never persisted) */
/* ------------------------------------------------------------------ */

export interface FileEditTargetReminderInput {
  target: { path: string; fileName: string; project?: { productSpaceId: string; projectId: string; assetId: string } }
  forkOnWrite?: boolean
  /** The persisted selection snapshots riding the same send (≤500 chars). */
  fileSelectionReferences?: Array<{
    anchor: unknown
    text: string
    locate: { page?: number; sheet?: string; range?: string; shapeName?: string; line?: number; paragraph?: number }
  }>
  permissionMode: PermissionMode
  /** POO-565: the plan overlay selects the plan-mode variant (propose, never write). */
  planMode?: boolean
}

const FILE_EDIT_RULES = [
  '1. Edit this file ONLY with edit_file_at, passing exactly the `file` path above. Never modify it with Write/Edit/Bash — those bypass the change records, the undo list and the live view update.',
  '2. Every edit is validated against its anchor BEFORE anything is written; a place that no longer matches is reported back per-place, never guessed.',
  '3. Carry each instruction point in the op\'s `point` field so the result card can group what changed; put what you want the user to read into `note` (and needsReply: true when you need their answer).',
  '4. The user sees the result in the sidebar automatically — do not re-read the file to verify, and do not repeat the changes as text unless asked.',
]

const FILE_EDIT_RULES_PLAN_MODE = [
  '1. Current mode is PLAN (safe) mode: you must NOT write files. Do not call edit_file_at.',
  '2. Work out the concrete edit plan and write it as text in your reply: which places change, from what to what.',
  '3. Reference the selected place below so the user knows exactly what you would change.',
  '4. When the user switches out of plan mode, the same selection can be edited with edit_file_at.',
]

/**
 * POO-450 review P3: card/context text must never close — or forge
 * structure inside — the reminder frame. Same discipline as
 * SessionManager's `sanitizeGenUiWidgetContext` / `sanitizeModelContextBlock`:
 * the delimiter text itself is stripped; single-line fields additionally
 * collapse line breaks. The length only shrinks.
 */
function sanitizeReminderText(text: string, collapseLines: boolean): string {
  const stripped = text.replace(/file_edit_target/gi, '')
  return collapseLines ? stripped.replace(/\r\n?|\n/g, ' ') : stripped
}

/**
 * The one-shot `<file_edit_target>` reminder block appended to the turn's
 * model input at the effectiveMessage assembly point. TRANSIENT — the user
 * message record NEVER carries this block (the persisted snapshot is the
 * `fileSelectionReferences` field); the block rides the send chain only.
 * Content: the target file, the selected position (JSON) + selected text,
 * and the four rules (with the plan-mode variant in safe mode).
 */
export function buildFileEditTargetReminder(input: FileEditTargetReminderInput): string {
  const lines: string[] = ['<file_edit_target>']
  lines.push(`file: ${sanitizeReminderText(input.target.path, true)}`)
  lines.push(`name: ${sanitizeReminderText(input.target.fileName, true)}`)
  if (input.target.project) {
    lines.push(`project: ${input.target.project.productSpaceId}/${input.target.project.projectId}/assets/${input.target.project.assetId}`)
  }
  if (input.forkOnWrite) {
    lines.push('fork: the user asked the changes to land in a NEW file ("助手的版本"); the original file must stay untouched')
  }
  const selection = input.fileSelectionReferences?.[0]
  if (selection) {
    lines.push('selection_position: ' + sanitizeReminderText(JSON.stringify({ anchor: selection.anchor, locate: selection.locate }), true))
    const text = selection.text.length > 0 ? sanitizeReminderText(selection.text, false) : '(no text captured for this selection)'
    lines.push('selected_text:')
    for (const line of text.split('\n')) lines.push(`  ${line}`)
  } else {
    lines.push('selection: none — the instruction is about the whole file (rule edit)')
  }
  lines.push('rules:')
  // POO-565: the overlay (not the base mode) selects the plan variant.
  const rules = input.planMode === true ? FILE_EDIT_RULES_PLAN_MODE : FILE_EDIT_RULES
  for (const rule of rules) lines.push(rule)
  lines.push('</file_edit_target>')
  return lines.join('\n')
}

/* ------------------------------------------------------------------ */
/* the deferred retry runner (courtesy queue → applyEdits → publish)    */
/* ------------------------------------------------------------------ */

export interface RunDeferredFileEditRetryInput {
  deps: HandlerDeps<ISessionManager>
  /** The SAME territory/mode pipeline context the live facade would build. */
  pipelineContext: WritePipelineContext
  requestContext: RequestContext
  entry: DeferredFileEditEntry
  /** Review P1-6: re-acquire the project edit lease BEFORE the retry write
   * (held-by-other keeps the entry queued). Absent = skip (degrade open). */
  acquireEditLease?: AcquireEditLeaseHook
  /** Review P1-6: THIS turn's managers-policy verdict, re-checked. */
  projectFilesWritable?: boolean
  /**
   * R5 H4 (G4-b): the deferred retry's fire-and-forget publish reports its
   * settled outcome through this seam (the same pure receipt the live path
   * emits — status 'applied' reused, no card payload). Absent = the retry
   * publish stays silent (the old logger-only behavior).
   */
  emitPublishReceipt?: (receipt: { toolUseId: string; path: string; publishOutcome: 'published' | 'retry' | 'conflict'; publishedChecksumSha256?: string }) => void
  logger?: { warn?: (...args: unknown[]) => void; error?: (...args: unknown[]) => void }
}

/**
 * One courtesy-queue retry. Review P1-6: the retry re-judges everything the
 * live call judged — safe mode and the managers-policy verdict (a session
 * that switched to plan mode or lost write policy must NOT land its queued
 * edit), and the edit lease for project files (still held-by-other → keep
 * waiting). Only then does it re-run the applyEdits dispatch WITHOUT a
 * baseRev (拉最新 revision 后重跑 — the read picks up the latest bytes and
 * the anchor validation re-decides), record the change set and publish.
 * A forkOnWrite entry clones AT RETRY TIME (never edits the original);
 * the queued entry never carries a path that would overwrite it.
 */
export async function runDeferredFileEditRetry(input: RunDeferredFileEditRetryInput): Promise<FileEditAtOutcome> {
  const { entry } = input

  // ② the per-turn policy verdicts, re-checked NOW (review P1-6).
  // POO-565: the plan overlay blocks the queued edit — a session that
  // switched to plan mode must not land it. (The legacy 'safe' spelling never
  // reaches this layer: both producers hand over the runtime PermissionMode,
  // review P2-1 — the dead `=== 'safe'` arm is gone.)
  if (input.pipelineContext.sessionPlanMode === true) {
    return { status: 'blocked', reason: 'policy_forbidden', detail: 'the session switched to plan mode before the queued edit could land' }
  }
  if (input.projectFilesWritable === false) {
    return { status: 'blocked', reason: 'policy_forbidden', detail: 'this project only allows managers to edit files' }
  }

  // ③ the edit lease, re-acquired for project files (review P1-6).
  if (entry.project && input.acquireEditLease) {
    try {
      const lease = await input.acquireEditLease({
        workspaceId: entry.workspaceId,
        productSpaceId: entry.project.productSpaceId,
        projectId: entry.project.projectId,
        assetId: entry.project.assetId,
      })
      if (lease.status === 'held-by-other') {
        // Still held — keep the entry queued for the next tick.
        return {
          status: 'deferred',
          ...(lease.holderName !== undefined ? { heldBy: lease.holderName } : {}),
          retryAt: Date.now() + DEFERRED_FILE_EDIT_LIMITS.retryIntervalMs,
        }
      }
      // 'held' and 'proceed-anyway' both fall through to the write.
    } catch (error) {
      input.logger?.warn?.('[file-edit] deferred retry lease re-acquire failed; proceeding (UEE-34):', error instanceof Error ? error.message : String(error))
    }
  }

  // Review R3 #2 (mechanism 6 verbatim): the deferred retry for a PROJECT
  // file pulls the LATEST server version into the local copy FIRST —
  // applying the queued edit on a stale copy would silently replace a
  // colleague's newer version once the publish went through. The pcFetch
  // chain refreshes the registered local copy in place (same-version
  // fetches reuse it untouched). A fetch failure keeps the entry queued
  // for the next tick — never an in-place apply on unverified bytes.
  if (entry.project) {
    try {
      const fetched = await pcFetchProjectFile(input.deps, input.requestContext, {
        workspaceId: entry.workspaceId,
        productSpaceId: entry.project.productSpaceId,
        projectId: entry.project.projectId,
        ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
        assetId: entry.project.assetId,
      })
      if ('needsConfirm' in fetched) {
        // The latest version exceeds the size a background retry may pull —
        // nobody is there to confirm. Terminal and honest, never an apply on
        // the stale bytes.
        input.logger?.warn?.('[file-edit] deferred retry fetch-latest needs confirm (>50 MB); giving up')
        return { status: 'failed', reason: 'needs-confirm', detail: 'the latest version needs a size confirmation the retry cannot ask for' }
      }
    } catch (error) {
      input.logger?.warn?.('[file-edit] deferred retry fetch-latest failed; keeping the entry queued:', error instanceof Error ? error.message : String(error))
      return { status: 'deferred', retryAt: Date.now() + DEFERRED_FILE_EDIT_LIMITS.retryIntervalMs }
    }
  }

  // ⑤ forkOnWrite at RETRY time (review P1-6): the queue entry pointed at
  // the ORIGINAL file (deferred on a lease hit, before any clone) — the
  // clone happens now, once, and the original stays untouched. A clone
  // failure is a terminal `failed` — never an in-place edit.
  let targetPath = entry.realPath
  if (entry.forkOnWrite) {
    if (entry.forkedPath && existsSync(entry.forkedPath)) {
      targetPath = entry.forkedPath
    } else {
      try {
        const st = statSync(entry.realPath)
        if (!st.isFile()) return { status: 'failed', reason: 'fork-failed', detail: 'the named file is gone' }
        const forked = forkPathFor(entry.realPath)
        copyFileSync(entry.realPath, forked)
        entry.forkedPath = forked
        targetPath = forked
      } catch (error) {
        input.logger?.warn?.('[file-edit] deferred fork clone failed:', error instanceof Error ? error.message : String(error))
        return { status: 'failed', reason: 'fork-failed', detail: error instanceof Error ? error.message : String(error) }
      }
    }
  }

  // Review R3 #2: the publish baseline — the target bytes BEFORE the queued
  // edit lands. After the fetch-latest above these ARE the server's current
  // bytes, so the no-CAS publish validates cleanly; a moved server turns the
  // publish into a structured conflict instead of a silent overwrite.
  let baselineChecksumSha256: string | undefined
  if (entry.project) {
    try {
      baselineChecksumSha256 = createHash('sha256').update(readFileSync(targetPath)).digest('hex')
    } catch {
      // Unreadable → the apply below fails anyway; the publish then fails
      // closed (no baseline → never blind).
    }
  }

  const result = await applyEditsTo(
    {
      op: 'applyEdits',
      path: targetPath,
      edits: entry.edits,
      reason: 'ai-edit',
      origin: { kind: 'assistant', toolUseId: entry.toolUseId },
    },
    input.pipelineContext,
  )

  if (result.status === 'applied' || result.status === 'partial' || result.status === 'nothing-to-do') {
    if (result.changes.length > 0) {
      recordChangeSet({
        realPath: targetPath,
        toolUseId: entry.toolUseId,
        records: result.changes,
        note: entry.note,
        needsReply: entry.needsReply,
      })
    }
    // Review R4: never publish a fork clone as the ORIGINAL asset's version.
    if (entry.project && !entry.forkOnWrite && result.changes.length > 0) {
      void publishProjectFileEdit({
        realPath: targetPath,
        productSpaceId: entry.project.productSpaceId,
        projectId: entry.project.projectId,
        assetId: entry.project.assetId,
        ...(baselineChecksumSha256 !== undefined ? { baselineChecksumSha256 } : {}),
        reason: 'ai-edit',
      }, { deps: input.deps, ctx: input.requestContext }).then((published) => {
        // R5 H4 (G4-b): the receipt — same shape as the live path's. R7 H4:
        // the published receipt carries the uploaded bytes' checksum so the
        // renderer can gate its knowledge advances on 「written bytes ===
        // published bytes」.
        input.emitPublishReceipt?.({
          toolUseId: entry.toolUseId,
          path: targetPath,
          publishOutcome: published.status === 'published' ? 'published' : published.status === 'conflict' ? 'conflict' : 'retry',
          ...(published.status === 'published' ? { publishedChecksumSha256: published.checksumSha256 } : {}),
        })
      }).catch(() => {
        // The journal entry stays (enqueuePendingUpload inside publish);
        // syncPending owns the retry — never a silent overwrite.
        input.emitPublishReceipt?.({ toolUseId: entry.toolUseId, path: targetPath, publishOutcome: 'retry' })
      })
    }
    return {
      status: result.status,
      rev: result.rev,
      changes: result.changes,
      notDone: result.notDone,
      ...(entry.forkedPath !== undefined ? { forkedPath: entry.forkedPath } : {}),
    }
  }
  if (result.status === 'conflict') {
    // Still held (or edited again) — keep it queued for the next tick.
    return { status: 'deferred', retryAt: Date.now() + DEFERRED_FILE_EDIT_LIMITS.retryIntervalMs }
  }
  if (result.status === 'grant-required') {
    return { status: 'blocked', reason: 'grant-required' }
  }
  if (result.status === 'refused') {
    return { status: 'failed', reason: `refused:${result.reason}` }
  }
  if (result.status === 'io-error') {
    return { status: 'failed', reason: `io-error:${result.operation}`, ...(result.errno ? { detail: result.errno } : {}) }
  }
  if (result.status === 'failed') {
    return { status: 'failed', reason: result.reason }
  }
  // Type-ghost leftover: FileEditApplyResult's static union carries a
  // `written` member (a zod `.options.find()` inference artifact from U2 —
  // the dispatcher never returns it at runtime). Answer it honestly.
  return { status: 'failed', reason: 'apply:unexpected-status' }
}

/* ------------------------------------------------------------------ */
/* the tool facade                                                     */
/* ------------------------------------------------------------------ */

/** The session state the facade reads PER CALL (never cached). */
export interface FileEditTurnContext {
  workingDirectory?: string
  /** The session's store dir (own territory + the attachments source). */
  sessionDir: string
  permissionMode: PermissionMode
  /** THIS turn's managers-policy verdict (probe-backed; false = blocked). */
  projectFilesWritable: boolean
  /** The CURRENT processing generation (grant binding). */
  turnGeneration: number
}

/** Lease acquire hook (wired from the U3 `pcEditLease` service). */
export type AcquireEditLeaseHook = (input: {
  workspaceId: string
  productSpaceId: string
  projectId: string
  assetId: string
}) => Promise<{ status: 'held' } | { status: 'held-by-other'; holderName?: string } | { status: 'proceed-anyway' }>

export interface FileEditAtToolFacadeInput {
  deps: HandlerDeps<ISessionManager>
  sessionId: string
  workspaceId: string
  resolveTurnContext: () => FileEditTurnContext
  /** Live-session-guarded transient event seams (SessionManager). */
  emitFileEditEvent: (event: {
    toolUseId: string
    path: string
    status: 'applied' | 'partial' | 'nothing-to-do' | 'deferred' | 'blocked' | 'failed'
    /** POO-450 review P2: WHY blocked/failed — the renderer's failure card
     * maps it to the specific copy (非点名文件/需位置授权/仅管理员可改). */
    reason?: string
    changes?: FileEditChangeRecord[]
    notDone?: import('@polo-ai/shared/protocol').FileEditNotDone[]
    note?: string
    needsReply?: boolean
    points?: { point: string; done: number; notDone: number }[]
    rev?: string
    heldBy?: string
    appliedAfterWait?: boolean
    forkedPath?: string
    /** POO-450 R5 H4 (G4-b): the fire-and-forget project publish's settled
     * outcome rides back as a pure RECEIPT (status reused 'applied', no card
     * payload) so the renderer can advance its sync knowledge — the
     * publish-knowledge loop no longer depends on the 60s recheck alone. */
    publishOutcome?: 'published' | 'retry' | 'conflict'
    /** POO-450 R7 H4: a 'published' receipt carries the sha256 of the bytes
     * the upload ACTUALLY landed — the renderer's knowledge-advance gate
     * (writtenRev === publishedChecksumSha256). Absent on retry/conflict. */
    publishedChecksumSha256?: string
  }) => void
  emitOpenFileInSidebar: (event: { path: string; title?: string; toolUseId?: string }) => void
  /**
   * POO-450 review P0: resolves the session's project LOCAL COPY dir (own
   * territory for the write scope). Without it a project-file edit answered
   * `blocked`/`refused:out-of-scope` — the pipeline never knew the project
   * copies were the session's own.
   */
  resolveProjectLocalDir?: () => Promise<string | null>
  /** Optional lease acquire (project files only; absent = skip). */
  acquireEditLease?: AcquireEditLeaseHook
  logger?: { warn?: (...args: unknown[]) => void; error?: (...args: unknown[]) => void }
}

/** `<stem>（助手的版本）.<ext>`, de-duplicated with `（助手的版本 2）`… */
export function forkPathFor(realPath: string): string {
  const ext = extname(realPath)
  const stem = basename(realPath, ext)
  const dir = dirname(realPath)
  let candidate = join(dir, `${stem}（助手的版本）${ext}`)
  let n = 2
  while (existsSync(candidate)) {
    candidate = join(dir, `${stem}（助手的版本 ${n}）${ext}`)
    n += 1
  }
  return candidate
}

/** Group the ops' points and the applied/not-done outcomes into the
 * change-set's per-point tally (interface B: 结果带 points). */
function tallyPoints(
  ops: FileEditOp[],
  changes: FileEditChangeRecord[],
  notDone: import('@polo-ai/shared/protocol').FileEditNotDone[],
): { point: string; done: number; notDone: number }[] {
  const tally = new Map<string, { done: number; notDone: number }>()
  const ensure = (point: string) => {
    let t = tally.get(point)
    if (!t) {
      t = { done: 0, notDone: 0 }
      tally.set(point, t)
    }
    return t
  }
  // A point is "present" if any op (or any notDone entry) declares it.
  for (const op of ops) if (op.point !== undefined) ensure(op.point)
  for (const entry of notDone) if (entry.point !== undefined) ensure(entry.point)
  // notDone entries per point.
  for (const entry of notDone) {
    if (entry.point !== undefined) ensure(entry.point).notDone += 1
  }
  // done per point: ops whose point exists and produced ≥1 record. Records
  // carry their input-op's point only through the op metadata, so count
  // per-point DONE from the ops that did not end in notDone: an op with a
  // point contributes done when its own notDone count for that point is
  // lower than the number of ops declaring it… records do not carry point,
  // so apportion applied records to points op-by-op is not recoverable here.
  // The dispatcher re-attaches `point` to notDone entries only; for done we
  // attribute each op that is not accounted for in notDone.
  const notDoneByPoint = new Map<string, number>()
  for (const entry of notDone) {
    if (entry.point === undefined) continue
    notDoneByPoint.set(entry.point, (notDoneByPoint.get(entry.point) ?? 0) + 1)
  }
  const opsByPoint = new Map<string, number>()
  for (const op of ops) {
    if (op.point === undefined) continue
    opsByPoint.set(op.point, (opsByPoint.get(op.point) ?? 0) + 1)
  }
  for (const [point, opCount] of opsByPoint) {
    const missed = notDoneByPoint.get(point) ?? 0
    ensure(point).done = Math.max(0, opCount - missed)
  }
  return [...tally].map(([point, t]) => ({ point, done: t.done, notDone: t.notDone }))
}

function facadeRequestContext(workspaceId: string): RequestContext {
  return { clientId: 'session-tool-file-edit', workspaceId, webContentsId: null }
}

function leaseHolderName(lease: unknown): string | undefined {
  const candidate = (lease as { holderDisplayName?: unknown; holderDeviceName?: unknown; holderUserId?: unknown } | null)?.holderDisplayName
    ?? (lease as { holderDeviceName?: unknown } | null)?.holderDeviceName
    ?? (lease as { holderUserId?: unknown } | null)?.holderUserId
  return typeof candidate === 'string' && candidate.length > 0 ? candidate : undefined
}

/**
 * Build the per-session facade. Constructed fresh per CALL by the host's
 * factory (like createProjectContextToolFacade) — nothing is cached here.
 */
export function createFileEditAtToolFacade(input: FileEditAtToolFacadeInput): FileEditAtFacade {
  const { deps, sessionId, workspaceId, resolveTurnContext, emitFileEditEvent, emitOpenFileInSidebar } = input

  const pipelineContext = async (): Promise<WritePipelineContext> => {
    const turn = resolveTurnContext()
    let projectLocalDir: string | undefined
    if (input.resolveProjectLocalDir) {
      try {
        projectLocalDir = (await input.resolveProjectLocalDir()) ?? undefined
      } catch (error) {
        input.logger?.warn?.('[file-edit] project local dir resolution failed:', error instanceof Error ? error.message : String(error))
      }
    }
    return {
      workspaceId,
      sessionDir: turn.sessionDir,
      workingDirectory: turn.workingDirectory,
      sessionPermissionMode: turn.permissionMode,
      sessionId,
      ...(projectLocalDir !== undefined ? { projectLocalDir } : {}),
      logger: {
        warn: (...args: unknown[]) => deps.platform.logger.warn?.(...args),
        error: (...args: unknown[]) => deps.platform.logger.error?.(...args),
      },
    }
  }

  const deferredEntryFor = (req: FileEditApplyInput, grant: FileEditTurnGrant, realPath: string, heldBy?: string): DeferredFileEditEntry => {
    return enqueueDeferredFileEdit({
      sessionId,
      workspaceId,
      realPath,
      ...(grant.project ? { project: grant.project } : {}),
      edits: req.edits,
      scope: req.scope,
      ...(req.note !== undefined ? { note: req.note } : {}),
      ...(req.needsReply !== undefined ? { needsReply: req.needsReply } : {}),
      ...(req.forkOnWrite ?? grant.forkOnWrite ? { forkOnWrite: true } : {}),
      toolUseId: req.toolUseId,
      ...(heldBy !== undefined ? { heldBy } : {}),
    })
  }

  return {
    async applyEdits(req: FileEditApplyInput): Promise<FileEditAtOutcome> {
      const turn = resolveTurnContext()

      // ① the named-file grant (realpath equality, current generation).
      const verdict = checkFileEditNamedFile(sessionId, req.file, turn.turnGeneration)
      if (!verdict.ok) {
        const outcome: FileEditAtOutcome = { status: 'blocked', reason: verdict.reason, detail: verdict.detail }
        emitFileEditEvent({ toolUseId: req.toolUseId, path: req.file, status: 'blocked', reason: verdict.reason, ...(req.note !== undefined ? { note: req.note } : {}), ...(req.needsReply !== undefined ? { needsReply: req.needsReply } : {}) })
        return outcome
      }
      const { grant, realPath } = verdict

      // ② the per-turn write-policy verdict (managers-policy member).
      if (!turn.projectFilesWritable) {
        const outcome: FileEditAtOutcome = { status: 'blocked', reason: 'policy_forbidden', detail: 'this project only allows managers to edit files' }
        emitFileEditEvent({ toolUseId: req.toolUseId, path: realPath, status: 'blocked', reason: 'policy_forbidden', ...(req.note !== undefined ? { note: req.note } : {}), ...(req.needsReply !== undefined ? { needsReply: req.needsReply } : {}) })
        return outcome
      }

      // ③ the edit lease (project files with identity; degrade open).
      if (grant.project && input.acquireEditLease) {
        try {
          const lease = await input.acquireEditLease({
            workspaceId,
            productSpaceId: grant.project.productSpaceId,
            projectId: grant.project.projectId,
            assetId: grant.project.assetId,
          })
          if (lease.status === 'held-by-other') {
            const holderName = lease.holderName
            const entry = deferredEntryFor(req, grant, realPath, holderName)
            const retryAt = Date.now() + DEFERRED_FILE_EDIT_LIMITS.retryIntervalMs
            const outcome: FileEditAtOutcome = { status: 'deferred', ...(holderName !== undefined ? { heldBy: holderName } : {}), retryAt }
            emitFileEditEvent({
              toolUseId: req.toolUseId,
              path: realPath,
              status: 'deferred',
              ...(holderName !== undefined ? { heldBy: holderName } : {}),
              ...(req.note !== undefined ? { note: req.note } : {}),
              ...(req.needsReply !== undefined ? { needsReply: req.needsReply } : {}),
            })
            void entry
            return outcome
          }
          // 'held' and 'proceed-anyway' both fall through to the write.
        } catch (error) {
          input.logger?.warn?.('[file-edit] lease acquire failed; proceeding (UEE-34):', error instanceof Error ? error.message : String(error))
        }
      }

      // ⑤ forkOnWrite: clone the named file, edit the CLONE, original
      // untouched. Review P1-6: the scope/grant verdict is checked BEFORE
      // the clone (a refused write must not leave an orphan copy beside the
      // file), and a CLONE FAILURE is a terminal `failed` — the old
      // edit-in-place fallback violated 「原文件不动」.
      let targetPath = realPath
      let forkedPath: string | undefined
      if (req.forkOnWrite ?? grant.forkOnWrite) {
        const toolCtx = await pipelineContext()
        const described = await describeFile(realPath, toolCtx)
        if (described.writeScope === 'blocked') {
          const outcome: FileEditAtOutcome = { status: 'failed', reason: 'refused:out-of-scope', detail: 'the file is not writable from this session' }
          emitFileEditEvent({ toolUseId: req.toolUseId, path: realPath, status: 'failed', reason: 'refused:out-of-scope', ...(req.note !== undefined ? { note: req.note } : {}), ...(req.needsReply !== undefined ? { needsReply: req.needsReply } : {}) })
          return outcome
        }
        if (described.writeScope === 'external') {
          // Review R3 #5: judge by the ASSISTANT origin + the session's mode —
          // the hardcoded user origin mis-blocked an external fork in
          // allow-all mode (the in-place assistant write needs no grant there).
          const grantState = await checkWriteGrantFor(realPath, toolCtx, sessionId, { kind: 'assistant' })
          if (grantState.required && !grantState.granted) {
            const outcome: FileEditAtOutcome = { status: 'blocked', reason: 'grant-required', detail: 'the file is outside the session territory and needs the user\'s location approval' }
            emitFileEditEvent({ toolUseId: req.toolUseId, path: realPath, status: 'blocked', reason: 'grant-required', ...(req.note !== undefined ? { note: req.note } : {}), ...(req.needsReply !== undefined ? { needsReply: req.needsReply } : {}) })
            return outcome
          }
        }
        try {
          const st = statSync(realPath)
          if (!st.isFile()) throw new Error('the named file is not a regular file')
          forkedPath = forkPathFor(realPath)
          copyFileSync(realPath, forkedPath)
          targetPath = forkedPath
        } catch (error) {
          input.logger?.warn?.('[file-edit] fork clone failed:', error instanceof Error ? error.message : String(error))
          const outcome: FileEditAtOutcome = { status: 'failed', reason: 'fork-failed', detail: error instanceof Error ? error.message : String(error) }
          emitFileEditEvent({ toolUseId: req.toolUseId, path: realPath, status: 'failed', reason: 'fork-failed', ...(req.note !== undefined ? { note: req.note } : {}), ...(req.needsReply !== undefined ? { needsReply: req.needsReply } : {}) })
          return outcome
        }
      }

      // Review R3 #2: the publish baseline — the target bytes BEFORE the
      // assistant's change lands. The no-CAS publish (ai-edit) validates the
      // server's current checksum against it: a stale local copy turns the
      // publish into a structured conflict (three-option) instead of
      // silently replacing a colleague's newer version.
      let baselineChecksumSha256: string | undefined
      if (grant.project) {
        try {
          baselineChecksumSha256 = createHash('sha256').update(readFileSync(targetPath)).digest('hex')
        } catch {
          // Unreadable → the apply below fails anyway; the publish then
          // fails closed (no baseline → never blind).
        }
      }

      // ④ THE dispatch — every write rides the U4/U2 pipeline.
      const result = await applyEditsTo(
        {
          op: 'applyEdits',
          path: targetPath,
          edits: req.edits,
          reason: 'ai-edit',
          origin: { kind: 'assistant', toolUseId: req.toolUseId },
        },
        await pipelineContext(),
      )

      if (result.status === 'conflict') {
        // The courtesy queue takes over: retried every 60s (the retry runs
        // WITHOUT the stale rev — the anchor validation re-decides), max 2h.
        deferredEntryFor(req, grant, targetPath)
        const retryAt = Date.now() + DEFERRED_FILE_EDIT_LIMITS.retryIntervalMs
        const outcome: FileEditAtOutcome = { status: 'deferred', retryAt }
        emitFileEditEvent({
          toolUseId: req.toolUseId,
          path: targetPath,
          status: 'deferred',
          ...(req.note !== undefined ? { note: req.note } : {}),
          ...(req.needsReply !== undefined ? { needsReply: req.needsReply } : {}),
          ...(forkedPath !== undefined ? { forkedPath } : {}),
        })
        return outcome
      }

      if (result.status === 'applied' || result.status === 'partial' || result.status === 'nothing-to-do') {
        const points = tallyPoints(req.edits, result.changes, result.notDone)
        // ⑥ the change-set record (quiet badge / ⌘Z rebuild / file:edit list).
        if (result.changes.length > 0) {
          recordChangeSet({
            realPath: targetPath,
            toolUseId: req.toolUseId,
            records: result.changes,
            note: req.note,
            needsReply: req.needsReply,
            ...(points.length > 0 ? { points } : {}),
          })
        }
        // ⑦ immediate project publish for project files (ai-edit).
        // Review R4: a forkOnWrite clone is a NEW local file — publishing it
        // as a new version of the ORIGINAL asset would replace the original
        // (tool contract: "leaving the original untouched").
        if (grant.project && forkedPath === undefined && result.changes.length > 0) {
          void publishProjectFileEdit({
            realPath: targetPath,
            productSpaceId: grant.project.productSpaceId,
            projectId: grant.project.projectId,
            assetId: grant.project.assetId,
            ...(baselineChecksumSha256 !== undefined ? { baselineChecksumSha256 } : {}),
            reason: 'ai-edit',
          }, { deps, ctx: facadeRequestContext(workspaceId) }).then((published) => {
            if (published.status === 'conflict') {
              // The journal entry stays; syncPending + the renderer's
              // three-option card own the decision (UEE-26). Never silently
              // overwrite.
              input.logger?.warn?.('[file-edit] project publish conflict (journal keeps the entry):', targetPath)
            }
            // R5 H4 (G4-b): the settled outcome rides back as a pure receipt
            // (status 'applied' reused, no card payload — the renderer's
            // intake advances ONLY the sync knowledge; the result card and
            // queue semantics are untouched). R7 H4: a 'published' receipt
            // carries the uploaded bytes' checksum — the renderer gates the
            // knowledge advances on 「written bytes === published bytes」 so
            // a self-save that settled inside the receipt window is never
            // certified by a receipt about OLDER bytes.
            emitFileEditEvent({
              toolUseId: req.toolUseId,
              path: targetPath,
              status: 'applied',
              publishOutcome: published.status === 'published' ? 'published' : published.status === 'conflict' ? 'conflict' : 'retry',
              ...(published.status === 'published' ? { publishedChecksumSha256: published.checksumSha256 } : {}),
            })
          }).catch((error) => {
            input.logger?.warn?.('[file-edit] project publish failed (journal keeps the entry):', error instanceof Error ? error.message : String(error))
            emitFileEditEvent({
              toolUseId: req.toolUseId,
              path: targetPath,
              status: 'applied',
              publishOutcome: 'retry',
            })
          })
        }
        const outcome: FileEditAtOutcome = {
          status: result.status,
          rev: result.rev,
          changes: result.changes,
          notDone: result.notDone,
          ...(forkedPath !== undefined ? { forkedPath } : {}),
        }
        emitFileEditEvent({
          toolUseId: req.toolUseId,
          path: targetPath,
          status: result.status,
          changes: result.changes,
          notDone: result.notDone,
          ...(req.note !== undefined ? { note: req.note } : {}),
          ...(req.needsReply !== undefined ? { needsReply: req.needsReply } : {}),
          ...(points.length > 0 ? { points } : {}),
          rev: result.rev,
          ...(forkedPath !== undefined ? { forkedPath } : {}),
        })
        return outcome
      }

      // refused / grant-required / io-error / failed → honest failure.
      let failure: FileEditAtOutcome
      if (result.status === 'grant-required') {
        failure = { status: 'blocked', reason: 'grant-required', detail: 'the file is outside the session territory and needs the user\'s location approval' }
      } else if (result.status === 'refused') {
        failure = { status: 'failed', reason: `refused:${result.reason}` }
      } else if (result.status === 'io-error') {
        failure = { status: 'failed', reason: `io-error:${result.operation}`, ...(result.errno ? { detail: result.errno } : {}) }
      } else if (result.status === 'failed') {
        failure = { status: 'failed', reason: result.reason }
      } else {
        // Type-ghost leftover (`written` rides FileEditApplyResult's static
        // union via a zod `.options.find()` inference artifact; the
        // dispatcher never returns it at runtime) + unreachable leftovers.
        failure = { status: 'failed', reason: 'apply:unexpected-status' }
      }
      const outcome: FileEditAtOutcome = failure
      emitFileEditEvent({
        toolUseId: req.toolUseId,
        path: targetPath,
        status: outcome.status === 'blocked' ? 'blocked' : 'failed',
        ...(outcome.status === 'blocked' || outcome.status === 'failed' ? { reason: outcome.reason } : {}),
        ...(req.note !== undefined ? { note: req.note } : {}),
        ...(req.needsReply !== undefined ? { needsReply: req.needsReply } : {}),
        ...(forkedPath !== undefined ? { forkedPath } : {}),
      })
      return outcome
    },

    async openInSidebar(req: FileEditSidebarInput): Promise<{ ok: true } | { ok: false; error: string }> {
      // Read-only: resolve and emit. The named-file rule does NOT bind here
      // (the tool legitimately opens files the turn produced), but the path
      // must at least exist to be worth opening.
      const realPath = realpathSafe(req.path)
      if (!existsSync(realPath)) {
        return { ok: false, error: 'file not found' }
      }
      emitOpenFileInSidebar({
        path: realPath,
        ...(req.title !== undefined ? { title: req.title } : {}),
        ...(req.toolUseId !== undefined ? { toolUseId: req.toolUseId } : {}),
      })
      return { ok: true }
    },
  }
}

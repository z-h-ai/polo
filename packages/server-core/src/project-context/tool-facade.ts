import { randomUUID } from 'node:crypto'
import type {
  ProjectContextFacade,
  ProjectContextReadResult,
  ProjectContextSearchHit,
  ProposeProjectSkillDraftInput,
  ProposeProjectSkillResult,
  ProposeProjectPromptDraftInput,
  ProposeProjectPromptResult,
  ProjectSkillInspectResult,
  ProjectSkillInstallResult,
} from '@polo-ai/session-tools-core'
import type {
  PcEntryMutationResponse,
  PcReadPageResponse,
  PcScopedSearchResponse,
} from '@polo-ai/shared/admin/project-context-contract'
import type { ProjectPromptDraftProposedEvent, ProjectSkillDraftProposedEvent } from '@polo-ai/shared/protocol'
import { CreateProjectPromptInputSchema, PROJECT_PROMPT_BODY_MAX_BYTES, deriveProjectPromptDescription } from '@polo-ai/shared/protocol'
import type { RequestContext } from '@polo-ai/server-core/transport'
import type { AppDecisionRequest } from '@polo-ai/session-tools-core'
import {
  APP_DECISION_NOTE_MAX_CHARS,
  APP_DECISION_RENAME_MAX_CHARS,
  APP_DECISION_SKILL_CONFLICT_OPTIONS,
} from '@polo-ai/session-tools-core'
import { randomUUID as randomDecisionId } from 'node:crypto'
import type { HandlerDeps } from '../handlers/handler-deps'
import type { ISessionManager } from '../handlers/session-manager-interface'
import { validateFilePath } from '../handlers/utils'
import {
  isProjectSessionAuthorizedNow,
  pcFetchProjectFile,
  pcGetEntry,
  pcReadAsset,
  pcSearchAssets,
} from './service'
import {
  installProjectSkillFromLocal,
  inspectLocalSkillPackageSummary,
  stageProjectSkillDraft,
  type ProjectSkillChatInstallInput,
} from '../project-skills/service'
import { registerAppDecisionToken } from '../project-skills/decision-registry'

/**
 * POO-196 — the per-call re-authorized facade the session tools ride.
 *
 * The factory runs the cheap SYNCHRONOUS session-authorization pre-check once
 * (session exists + bound to a project + that project IS the committed active
 * space for the trusted account + the session carries its immutable projectId
 * binding, POO-205) and returns null otherwise — the host then never
 * registers the tools' backing facade. EVERY search/read re-runs the FULL
 * `requireProjectContextScope` gate (fresh trusted token, fence binding,
 * account resolution, workspace binding, requested-space equality) plus the
 * post-call scope CAS — no cached authorization anywhere (D7). Failures never
 * throw through: search degrades to "no hits", read reports a stable pc_*
 * error the handler relays verbatim.
 */

/** The stable pc_* codes a read failure may report — nothing else escapes. */
type PcReadErrorCode = 'pc_not_found' | 'pc_content_not_indexed' | 'pc_service_unavailable' | 'pc_signin_required' | 'pc_local_file_failed'

function stableReadErrorCode(error: unknown): PcReadErrorCode {
  const code = (error as { code?: unknown } | null)?.code
  if (code === 'pc_not_found') return 'pc_not_found'
  if (code === 'pc_content_not_indexed') return 'pc_content_not_indexed'
  if (code === 'pc_signin_required') return 'pc_signin_required'
  // POO-261 C6: the original-file fetch's own local boundary (D10) — the
  // model gets the honest "could not save to this device" outcome.
  if (code === 'pc_local_file_failed') return 'pc_local_file_failed'
  // Everything else — lost fence, revoked membership, workspace mismatch,
  // admin outage, scope CAS drift — collapses to the generic unavailable code.
  // Fail closed: never leak WHICH fence condition failed.
  return 'pc_service_unavailable'
}

/**
 * Minimal RequestContext for the service path: `currentWorkspaceId(ctx, deps)`
 * only reads `ctx.workspaceId` when set, so a workspace-bound facade needs no
 * renderer client. The workspace binding itself is still verified against the
 * session manager (`getBoundWorkspace`).
 */
function facadeRequestContext(workspaceId: string): RequestContext {
  return { clientId: 'session-tool-project-context', workspaceId, webContentsId: null }
}

/**
 * POO-205: the immutable project binding the runtime session record carries
 * (stamped by the SessionManager at creation). Read structurally until the
 * protocol Session DTO catches up with the SessionManager wiring.
 */
type ProjectBoundSessionRecord = {
  id: string
  productSpaceId?: string
  projectId?: string
  origin?: string
  /** POO-205: the committed project identity snapshot (name at minimum). */
  projectContext?: { name?: string }
}

export interface ProjectContextToolFacadeInput {
  deps: HandlerDeps<ISessionManager>
  sessionId: string
  workspaceId: string
  /**
   * POO-253: host-owned event emitter for `propose_project_skill` drafts.
   * Ephemeral — sends the structured draft to the renderer without writing
   * to disk or DB.
   */
  emitProjectSkillDraft?: (draft: ProjectSkillDraftProposedEvent) => void
  /**
   * POO-305: host-owned event emitter for `propose_project_prompt` drafts
   * (CMD-06) — same ephemeral discipline.
   */
  emitProjectPromptDraft?: (draft: ProjectPromptDraftProposedEvent) => void
}

/**
 * Builds the per-session project context facade for session tools, or null
 * when the session is not (or no longer) an authorized project session. The
 * host (SessionManager) closes over its HandlerDeps and calls this per agent
 * construction; the returned facade re-authorizes on every call.
 */

/**
 * POO-331 S2: map a thrown pskill/path error into the tools' structured
 * failure. The raw message keeps its human head but loses the machine
 * `[pskill-import …]` detail tail and any stack — the model never sees raw
 * server error innards (D8).
 */
function skillToolFailure(error: unknown): { ok: false; error: string; message?: string } {
  const code = (error as { code?: unknown } | null)?.code
  const raw = error instanceof Error ? error.message : String(error)
  const markerIndex = raw.lastIndexOf('[pskill-import ')
  const message = (markerIndex >= 0 ? raw.slice(0, markerIndex) : raw).trim()
  return {
    ok: false,
    error: typeof code === 'string' && code.length > 0 ? code : 'source_path_rejected',
    ...(message ? { message } : {}),
  }
}
export function createProjectContextToolFacade(input: ProjectContextToolFacadeInput): ProjectContextFacade | null {
  const { deps, sessionId, workspaceId } = input

  // Synchronous fail-closed pre-check (cheap; the authoritative gate re-runs
  // inside every pcSearchAssets/pcReadAsset call below).
  const session = deps.sessionManager
    .getSessions()
    .find(candidate => candidate.id === sessionId) as ProjectBoundSessionRecord | undefined
  if (!isProjectSessionAuthorizedNow({
    workspaceId,
    sessionProductSpaceId: session?.productSpaceId ?? null,
    sessionProjectId: session?.projectId ?? null,
  })) {
    return null
  }

  return {
    async search({ query, scope, limit }): Promise<{ degraded: boolean; hits: ProjectContextSearchHit[] }> {
      try {
        // Re-read the session so a rebinding mid-turn is honored: the space +
        // project addressed are the session's CURRENT bindings, and the
        // service gate (`assertRequestedSpace`) refuses anything but the
        // committed active space.
        const current = deps.sessionManager
          .getSessions()
          .find(candidate => candidate.id === sessionId) as ProjectBoundSessionRecord | undefined
        const productSpaceId = current?.productSpaceId
        const projectId = current?.projectId
        if (!productSpaceId || !projectId) return { degraded: true, hits: [] }
        const result = await pcSearchAssets(deps, facadeRequestContext(workspaceId), {
          workspaceId,
          productSpaceId,
          projectId,
          q: query,
          scope,
          limit,
        }) as PcScopedSearchResponse
        return {
          degraded: result.degraded === true,
          hits: result.hits.map((hit) => hit.kind === 'asset'
            ? {
              kind: 'asset',
              id: hit.assetId,
              version: hit.version,
              name: hit.name,
              layer: hit.layer,
              text: hit.snippet,
              score: hit.score,
            }
            : {
              kind: 'entry',
              id: hit.entryId,
              version: hit.version,
              name: hit.title,
              layer: 'fact' as const,
              text: hit.body,
              score: hit.score,
            }),
        }
      } catch (error) {
        // Search has no error channel — every failure (gate, outage, scope
        // CAS) degrades to an empty, explicitly degraded result. Never throw
        // through, never fabricate hits.
        deps.platform.logger?.warn(
          `PC_TOOL_SEARCH: ${error instanceof Error ? error.message : String(error)}`,
        )
        return { degraded: true, hits: [] }
      }
    },

    async read({ assetId, entryId, version, offset, original }): Promise<ProjectContextReadResult> {
      try {
        const current = deps.sessionManager
          .getSessions()
          .find(candidate => candidate.id === sessionId) as ProjectBoundSessionRecord | undefined
        const productSpaceId = current?.productSpaceId
        const projectId = current?.projectId
        if (!productSpaceId || !projectId) return { ok: false, error: 'pc_service_unavailable' }
        const ctx = facadeRequestContext(workspaceId)

        // Fact entry: the database is the authority — title/body/source ride
        // the entry DTO verbatim (no parsed text involved).
        if (entryId) {
          const result = await pcGetEntry(deps, ctx, {
            workspaceId,
            productSpaceId,
            projectId,
            entryId,
          }) as PcEntryMutationResponse
          return {
            ok: true,
            kind: 'entry',
            version: result.entry.version,
            title: result.entry.title,
            body: result.entry.body,
            source: result.entry.source,
            // POO-261 review fix (F7): lifecycle state rides to the handler —
            // active reads normally, archived reads with a mark, trashed is
            // refused outright.
            status: result.entry.status,
          }
        }

        // Explicit original fetch, or the automatic fallback when the parsed
        // text cannot be served at all (unsupported/failed/processing → the
        // stable pc_content_not_indexed code). POO-304 (D5): the tool ALWAYS
        // passes `largeFileConfirmed: true` — the Agent read must never
        // stall on the renderer's size dialog (the >50 MB gate rides the
        // row-menu / tab flows only).
        const fetchOriginal = async (textUnavailable: boolean): Promise<ProjectContextReadResult> => {
          const fetched = await pcFetchProjectFile(deps, ctx, {
            workspaceId,
            productSpaceId,
            projectId,
            sessionId,
            assetId: assetId as string,
            largeFileConfirmed: true,
          })
          // Unreachable while `largeFileConfirmed: true` (the needsConfirm
          // branch only fires on an unconfirmed oversized grant) — narrowed
          // defensively so the union stays honest at the type level.
          if ('needsConfirm' in fetched) return { ok: false, error: 'pc_local_file_failed' }
          return {
            ok: true,
            kind: 'original',
            version: fetched.version,
            name: fetched.name,
            layer: fetched.layer,
            path: fetched.path,
            reused: fetched.reused,
            ...(textUnavailable ? { textUnavailable: true } : {}),
          }
        }
        if (original) return await fetchOriginal(false)

        try {
          // ALWAYS page (offset defaults to 0): the paged response carries the
          // name/layer/nextOffset the tool output needs — the legacy read
          // shape answers only when offset is absent, which the tool never
          // sends.
          const result = await pcReadAsset(deps, ctx, {
            workspaceId,
            productSpaceId,
            projectId,
            assetId: assetId as string,
            version,
            offset: offset ?? 0,
          }) as PcReadPageResponse
          return {
            ok: true,
            kind: 'text',
            version: result.version,
            name: result.name,
            layer: result.layer,
            content: result.content,
            nextOffset: result.nextOffset,
          }
        } catch (error) {
          if (stableReadErrorCode(error) !== 'pc_content_not_indexed') throw error
          // 文字拿不到 → 自动改给原文件并附说明 (D10). A failed original
          // fetch keeps its own code through the outer catch below.
          return await fetchOriginal(true)
        }
      } catch (error) {
        deps.platform.logger?.warn(
          `PC_TOOL_READ: ${error instanceof Error ? error.message : String(error)}`,
        )
        return { ok: false, error: stableReadErrorCode(error) }
      }
    },

    // POO-215 U1: the suggestion gate performs NO admin call and NO write —
    // the entries travel to the renderer via the tool_result for the user to
    // confirm (Q5). The gate re-reads the session's CURRENT bindings so a
    // mid-turn rebinding or a lost fence answers not-okay instead of raising
    // a suggestion card for a session that left the project.
    async suggest(): Promise<{ ok: true } | { ok: false; error: string }> {
      const current = deps.sessionManager
        .getSessions()
        .find(candidate => candidate.id === sessionId) as ProjectBoundSessionRecord | undefined
      if (!isProjectSessionAuthorizedNow({
        workspaceId,
        sessionProductSpaceId: current?.productSpaceId ?? null,
        sessionProjectId: current?.projectId ?? null,
      })) {
        return { ok: false, error: 'not_authorized' }
      }
      return { ok: true }
    },

    // POO-331 S2: read-only local package inspection. Re-verifies the
    // session's CURRENT project authorization, runs the shared path
    // validation (allowed dirs + sensitive list), then loads and validates
    // the package with the exact page-import gates. ZERO writes; the result
    // carries paths and sizes only, never file contents.
    async inspectProjectSkillPackage(input: { sourcePath: string }): Promise<ProjectSkillInspectResult> {
      const current = deps.sessionManager
        .getSessions()
        .find(candidate => candidate.id === sessionId) as ProjectBoundSessionRecord | undefined
      if (!isProjectSessionAuthorizedNow({
        workspaceId,
        sessionProductSpaceId: current?.productSpaceId ?? null,
        sessionProjectId: current?.projectId ?? null,
      })) {
        return { ok: false, error: 'not_authorized' }
      }
      try {
        await validateFilePath(input.sourcePath)
        const summary = await inspectLocalSkillPackageSummary(input.sourcePath)
        return {
          ok: true,
          name: summary.name,
          description: summary.description,
          ...(summary.icon ? { icon: summary.icon } : {}),
          files: summary.files,
          totalBytes: summary.totalBytes,
        }
      } catch (error) {
        return skillToolFailure(error)
      }
    },

    // POO-331 S2/S3: install a local skill package into the session's project.
    // Re-verifies authorization, runs the shared path validation, then rides
    // the chat-install orchestration (fresh/rename import mirrors the page
    // import). A same-slug skill is NOT an error and NOT an install: the
    // facade registers a decision token (D6 — session/space/project bound,
    // exact manifest, allowed options, one-shot, 24h) and returns the
    // DATA-ONLY AppDecisionRequest; the handler hands it to the host callback
    // and the app asks the user in the input box.
    // POO-331 S3 / D13 #12: Edit-Popover sessions are refused outright — the
    // popover's ChatDisplay can never render the result row's jump callback.
    async installProjectSkill(input: { sourcePath: string }): Promise<ProjectSkillInstallResult> {
      const current = deps.sessionManager
        .getSessions()
        .find(candidate => candidate.id === sessionId) as ProjectBoundSessionRecord | undefined
      const productSpaceId = current?.productSpaceId
      const projectId = current?.projectId
      if (current?.origin === 'edit-popover') {
        return { ok: false, error: 'popover_session_unsupported', message: '技能安装不支持在划词编辑浮层会话中使用' }
      }
      if (!isProjectSessionAuthorizedNow({
        workspaceId,
        sessionProductSpaceId: productSpaceId ?? null,
        sessionProjectId: projectId ?? null,
      }) || !productSpaceId || !projectId) {
        return { ok: false, error: 'not_authorized' }
      }
      try {
        await validateFilePath(input.sourcePath)
      } catch (error) {
        return skillToolFailure(error)
      }
      const installInput: ProjectSkillChatInstallInput = {
        workspaceId,
        productSpaceId,
        projectId,
        sourcePath: input.sourcePath,
      }
      try {
        const result = await installProjectSkillFromLocal(deps, facadeRequestContext(workspaceId), installInput)
        if (result.status === 'conflict') {
          const transferId = `dt-${randomDecisionId()}`
          // D6: the token — session + workspace + space + project + EXACT
          // manifest (source path, content hash, file count) + allowed
          // options + creation time. The model/renderer only ever see the
          // opaque transferId.
          registerAppDecisionToken({
            transferId,
            kind: 'skill_conflict',
            sessionId,
            workspaceId,
            productSpaceId,
            projectId,
            existingSkillId: result.existing.skillId,
            existingSkillVersion: result.existing.version,
            suggestedSlug: result.suggestedSlug,
            canDirectEdit: result.existing.canDirectEdit,
            allowedOptionIds: APP_DECISION_SKILL_CONFLICT_OPTIONS,
            manifest: {
              sourcePath: input.sourcePath,
              contentHash: result.contentHash,
              fileCount: result.fileCount,
              totalBytes: result.totalBytes,
              name: result.incomingName,
            },
            createdAt: Date.now(),
            expiresAt: Date.now() + 24 * 60 * 60 * 1000,
          })
          const decision: AppDecisionRequest = {
            appDecisionVersion: 1,
            kind: 'skill_conflict',
            transferId,
            projectName: current?.projectContext?.name || projectId,
            manifest: {
              kind: 'skill_package',
              name: result.incomingName,
              fileCount: result.fileCount,
              totalBytes: result.totalBytes,
            },
            allowedOptionIds: [...APP_DECISION_SKILL_CONFLICT_OPTIONS],
            canDirectEdit: result.existing.canDirectEdit,
            existingSkillName: result.existing.name,
            existingSkillVersion: result.existing.version,
            suggestedSlug: result.suggestedSlug,
            followUp: {
              // D13 #8: rename asks for a new display name (contract name cap);
              // a member without direct-edit rights must also fill a change
              // note for the pending proposal (page "submit local copy" rule).
              rename: { required: true, maxChars: APP_DECISION_RENAME_MAX_CHARS },
              ...(result.existing.canDirectEdit ? {} : { note: { required: true, maxChars: APP_DECISION_NOTE_MAX_CHARS } }),
            },
          }
          return {
            ok: true,
            status: 'conflict',
            skillName: result.incomingName,
            fileCount: result.fileCount,
            existingSkillName: result.existing.name,
            existingSkillVersion: result.existing.version,
            canDirectEdit: result.existing.canDirectEdit,
            suggestedSlug: result.suggestedSlug,
            decision,
          }
        }
        return { ok: true, status: 'installed', skillName: result.skill.name, fileCount: result.fileCount }
      } catch (error) {
        return skillToolFailure(error)
      }
    },

    // POO-253 / POO-331 S6: stage a project skill draft from a LOCAL package.
    // Re-verifies the session's current project authorization, runs the shared
    // path validation, loads and validates the package with the exact
    // page-import gates (structural validation moved here from the tool
    // layer), registers the draft in main-process memory (24h), and emits the
    // draft event — paths + sizes and a bounded SKILL.md preview, never bytes.
    // NO DB write and NO disk write.
    async stageSkillDraft(draft: ProposeProjectSkillDraftInput): Promise<ProposeProjectSkillResult> {
      const current = deps.sessionManager
        .getSessions()
        .find(candidate => candidate.id === sessionId) as ProjectBoundSessionRecord | undefined
      const productSpaceId = current?.productSpaceId
      const projectId = current?.projectId
      if (!isProjectSessionAuthorizedNow({
        workspaceId,
        sessionProductSpaceId: productSpaceId ?? null,
        sessionProjectId: projectId ?? null,
      }) || !productSpaceId || !projectId) {
        return { ok: false, error: 'not_authorized' }
      }
      if (typeof input.emitProjectSkillDraft !== 'function') {
        return { ok: false, error: 'draft_channel_unavailable' }
      }
      try {
        await validateFilePath(draft.sourcePath)
      } catch (error) {
        return skillToolFailure(error)
      }
      let staged: Awaited<ReturnType<typeof stageProjectSkillDraft>>
      try {
        staged = await stageProjectSkillDraft({
          sessionId,
          workspaceId,
          productSpaceId,
          projectId,
          sourcePath: draft.sourcePath,
          name: draft.name,
          description: draft.description,
          ...(draft.icon ? { icon: draft.icon } : {}),
        })
      } catch (error) {
        return skillToolFailure(error)
      }
      const event: ProjectSkillDraftProposedEvent = {
        draftId: staged.draftId,
        sessionId,
        workspaceId,
        productSpaceId,
        projectId,
        name: draft.name,
        description: draft.description,
        ...(draft.icon ? { icon: draft.icon } : {}),
        skillMdPreview: staged.skillMdPreview,
        files: staged.files,
        createdAt: new Date().toISOString(),
      }
      input.emitProjectSkillDraft(event)
      return { ok: true, draftId: staged.draftId }
    },

    // POO-305 (CMD-06): emit a structured project prompt draft to the
    // renderer. NO DB write. The generated contract's field rules (name
    // pattern/length/reserved, description, body, NUL guard, UTF-8 byte
    // ceiling) re-validate here — server-core owns the contract import; the
    // dependency-free session-tools-core only carries the structural shape.
    async proposePrompt(draft: ProposeProjectPromptDraftInput): Promise<ProposeProjectPromptResult> {
      const current = deps.sessionManager
        .getSessions()
        .find(candidate => candidate.id === sessionId) as ProjectBoundSessionRecord | undefined
      const productSpaceId = current?.productSpaceId
      const projectId = current?.projectId
      if (!isProjectSessionAuthorizedNow({
        workspaceId,
        sessionProductSpaceId: productSpaceId ?? null,
        sessionProjectId: projectId ?? null,
      }) || !productSpaceId || !projectId) {
        return { ok: false, error: 'not_authorized' }
      }
      if (typeof input.emitProjectPromptDraft !== 'function') {
        return { ok: false, error: 'draft_channel_unavailable' }
      }

      // POO-324: the description is no longer required — an absent one
      // is derived from the body's first non-blank line (the same rule as
      // every other write path), then rides the contract check and the event.
      // An EXPLICIT blank/whitespace description falls back to the derivation
      // too (the tool schema trims; `''` would otherwise fail the contract's
      // nonBlank check where the old `.min(1)` used to reject it up front).
      const description = draft.description?.trim() || deriveProjectPromptDescription(draft.body)
      // A blank-only body derives an EMPTY description — the contract check
      // would name the description field ("Too small"), which reads as if the
      // optional description were the problem. Fail with a body reason first.
      if (draft.body.trim().length === 0) {
        return { ok: false, error: 'pprompt_validation_error: body must contain non-blank text — the summary is derived from its first line' }
      }
      const contractCheck = CreateProjectPromptInputSchema.safeParse({
        name: draft.name,
        description,
        body: draft.body,
      })
      if (!contractCheck.success) {
        const issue = contractCheck.error.issues[0]
        return { ok: false, error: `pprompt_validation_error: ${issue?.message ?? 'invalid prompt draft'}` }
      }
      if (new TextEncoder().encode(draft.body).byteLength > PROJECT_PROMPT_BODY_MAX_BYTES) {
        return { ok: false, error: 'pprompt_validation_error: body exceeds the 100KB byte ceiling' }
      }

      const draftId = randomUUID()
      const event: ProjectPromptDraftProposedEvent = {
        draftId,
        sessionId,
        workspaceId,
        productSpaceId,
        projectId,
        name: draft.name,
        description,
        body: draft.body,
        createdAt: new Date().toISOString(),
      }
      input.emitProjectPromptDraft(event)
      return { ok: true, draftId }
    },
  }
}

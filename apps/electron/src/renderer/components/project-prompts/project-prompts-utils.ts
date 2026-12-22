/**
 * POO-305 D5 — pure helpers for the project prompts page. Same discipline as
 * project-skills-utils: the view state reduces in ONE pure function (desktop
 * default-selects the first prompt, compact never selects), and the stable
 * `pprompt_*` wire codes map to copy keys in one place.
 */
import type { TFunction } from 'i18next'

export interface ProjectPromptsViewScope {
  workspaceId: string
  productSpaceId: string
  projectId: string
}

export interface ProjectPromptRef {
  id: string
}

export interface ResolvedProjectPromptsSelection {
  promptId: string | null
}

/** POO-305 D5: the prompts-view selection reduces here — desktop
 * default-selects the FIRST prompt (an empty or unavailable list answers
 * null), compact never selects (the navigator list stays the tappable
 * surface), and a selection that vanished from the list falls back to the
 * first prompt instead of stranding the view on the wrong empty state. */
export function resolveProjectPromptsSelection(params: {
  isCompact: boolean
  viewOpen: boolean
  selectedPromptId: string | null
  prompts: readonly ProjectPromptRef[]
}): ResolvedProjectPromptsSelection {
  if (!params.viewOpen) return { promptId: null }
  if (params.isCompact) return { promptId: null }

  const live = params.selectedPromptId != null
    && params.prompts.some(prompt => prompt.id === params.selectedPromptId)
  if (live) return { promptId: params.selectedPromptId }

  const first = params.prompts[0]
  return { promptId: first ? first.id : null }
}

/**
 * POO-393 U3: what ONE Esc press does in the project prompts view — the view
 * exits one layer at a time:
 *
 * - 'close-create-editor' — the create editor dialog (defensive layer: while
 *   it is up the shell's overlay gate disables this action and Radix owns the
 *   key; the branch keeps the handler total);
 * - 'back-to-detail'      — the review main area returns to the detail (same
 *   reduce as the review panel's own 返回按钮);
 * - 'back-to-list'        — COMPACT detail: the selection clears and the
 *   navigator list becomes the foreground ('hidden' overlay state — the same
 *   reduce as the detail page's own 返回列表). DESKTOP has no list-only state
 *   (the selection reducer auto-picks the first prompt), so a desktop detail
 *   resolves straight to 'close-view' (the detail page's own 返回对话);
 * - 'close-view'          — everything else: leave the view back to the
 *   conversation.
 *
 * Pure so the layering stays unit-testable without an AppShell mount.
 */
export type ProjectPromptsEscapeTarget =
  | 'close-create-editor'
  | 'back-to-detail'
  | 'back-to-list'
  | 'close-view'

export function resolveProjectPromptsEscapeTarget(params: {
  isCompact: boolean
  createEditorOpen: boolean
  main: 'detail' | 'review'
  overlayState: 'closed' | 'review' | 'detail' | 'hidden' | 'empty'
}): ProjectPromptsEscapeTarget {
  if (params.createEditorOpen) return 'close-create-editor'
  if (params.main === 'review') return 'back-to-detail'
  if (params.isCompact && params.overlayState === 'detail') return 'back-to-list'
  return 'close-view'
}

/**
 * POO-453 复审（BUG-048 闭环）: may the prompts view's desktop 'empty'
 * overlay face render? The face (还没有常用提示词 + 新建) is only truthful
 * when the directory ACTUALLY loaded and came back — the atom's `loadFailed`
 * alone cannot tell "never loaded" from "loaded clean" (both answer
 * `loadFailed: false` on the idle/first-paint state), so the gate also
 * requires a non-zero `loadedAt` (projectPrompts.ts: the IDLE state carries
 * `loadedAt: 0`; a failed refresh keeps the previous `loadedAt` and raises
 * `loadFailed`).
 *
 * - loading (first paint, in-flight):       { false, 0 }    → false
 * - load failed (retry face in the list):   { true,  any }  → false
 * - loaded clean (真空 or non-empty):       { false, >0 }   → true
 *
 * Pure so the three-state contract stays unit-testable without an AppShell
 * mount (same discipline as resolveProjectPromptsEscapeTarget).
 */
export function isProjectPromptsDirectoryReady(params: {
  loadFailed: boolean
  loadedAt: number
}): boolean {
  return !params.loadFailed && params.loadedAt > 0
}

/** The stable `pprompt_*` wire codes this client maps to dedicated copy —
 * anything else (and the future-code case) falls back to the generic line. */
const PPROMPT_ERROR_KEYS: Record<string, string> = {
  pprompt_validation_error: 'projectPrompts.error.validation',
  pprompt_name_conflict: 'projectPrompts.error.nameConflict',
  pprompt_not_found: 'projectPrompts.error.notFound',
  pprompt_forbidden: 'projectPrompts.error.forbidden',
  pprompt_version_conflict: 'projectPrompts.error.versionConflict',
  pprompt_unavailable_in_personal: 'projectPrompts.error.unavailableInPersonal',
  pprompt_signin_required: 'projectPrompts.error.signinRequired',
  pprompt_service_unavailable: 'projectPrompts.error.serviceUnavailable',
}

/** Pull the stable `pprompt_*` code out of a thrown AdminError-ish shape
 * (the AdminClient lands passthrough codes on `errorCode`; IPC rejections
 * carry `message`). Mirrors extractProjectSkillErrorCode. */
export function extractPpromptErrorCode(error: unknown): string | null {
  if (error == null || typeof error !== 'object') return null
  const candidate = error as { errorCode?: unknown; message?: unknown }
  if (typeof candidate.errorCode === 'string' && candidate.errorCode.startsWith('pprompt_')) {
    return candidate.errorCode
  }
  if (typeof candidate.message === 'string') {
    const match = /pprompt_[a-z_]+/.exec(candidate.message)
    if (match) return match[0]
  }
  return null
}

/** Localized line for a failed prompt mutation — unknown codes keep the
 * generic copy so a future wire code never renders raw. */
export function getPpromptErrorMessage(error: unknown, t: TFunction): string {
  const code = extractPpromptErrorCode(error)
  if (code && PPROMPT_ERROR_KEYS[code]) return t(PPROMPT_ERROR_KEYS[code])
  return t('projectPrompts.error.generic')
}

// ============================================================================
// Renderer-local bus — the composer's 「新建常用提示词…」 (CMD-12) opens the
// prompts view straight into create mode. Same shape as the skills view bus.
// ============================================================================

export interface OpenProjectPromptsViewBusEvent {
  projectId: string
  /** True when the entry asked for the create editor directly (CMD-12). */
  create?: boolean
  /** Select this prompt right after opening (draft card's 查看常用提示词). */
  selectPromptId?: string
}

const openProjectPromptsViewBus: Array<(event: OpenProjectPromptsViewBusEvent) => void> = []

export function publishOpenProjectPromptsView(event: OpenProjectPromptsViewBusEvent): void {
  for (const listener of openProjectPromptsViewBus) listener(event)
}

export function subscribeOpenProjectPromptsView(
  listener: (event: OpenProjectPromptsViewBusEvent) => void,
): () => void {
  openProjectPromptsViewBus.push(listener)
  return () => {
    const index = openProjectPromptsViewBus.indexOf(listener)
    if (index >= 0) openProjectPromptsViewBus.splice(index, 1)
  }
}

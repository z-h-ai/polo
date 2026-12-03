import { formatDistanceToNowStrict } from 'date-fns'
import {
  PROJECT_SKILL_SLUG_MAX_CHARS,
  PROJECT_SKILL_SLUG_PATTERN,
  type ProjectRole,
  type ProjectSkill,
  type ProjectSkillEnablement,
  type ProjectSkillRefKind,
} from '@polo-ai/shared/protocol'
import { decodeRpcErrorCodeFromMessage } from '../../../shared/rpc-error-bridge'
import { shortTimeLocale } from '@/utils/session'

export interface ProjectSkillsScope {
  workspaceId: string
  productSpaceId: string
  projectId: string
}

export interface SpaceSkillRow {
  slug: string
  name: string
  description: string
  icon?: string
  /** SKILL.md body (frontmatter stripped) for the read-only space-skill preview. */
  content?: string
}

/**
 * Resolve personal enablement for a project or space skill in the active project.
 * Absent enablement row defaults to enabled (true) so newly created/shared skills
 * are active until the user explicitly turns them off.
 */
export function resolveProjectSkillEnabled(
  enablements: readonly ProjectSkillEnablement[],
  skillRefKind: ProjectSkillRefKind,
  skillRefId: string,
  defaultEnabled = true,
): boolean {
  const match = enablements.find(
    (entry) => entry.skillRefKind === skillRefKind && entry.skillRefId === skillRefId,
  )
  return match ? match.enabled : defaultEnabled
}

/**
 * Count how many project skills are currently enabled for the viewer.
 */
export function countEnabledProjectSkills(
  skills: readonly ProjectSkill[],
  enablements: readonly ProjectSkillEnablement[],
): number {
  return skills.filter((skill) => resolveProjectSkillEnabled(enablements, 'project', skill.id, true)).length
}

/**
 * Upsert a single project skill into an existing list (by `id`).
 * Used by AppShell to update the sidebar badge immediately when a draft card
 * saves a skill even if the Skills panel is closed.
 */
export function upsertProjectSkill(
  skills: readonly ProjectSkill[],
  next: ProjectSkill,
): ProjectSkill[] {
  const idx = skills.findIndex((entry) => entry.id === next.id)
  if (idx >= 0) {
    const copy = skills.slice()
    copy[idx] = next
    return copy
  }
  return [next, ...skills]
}

/**
 * Upsert a single enablement row into an existing list (by `skillRefKind` + `skillRefId`).
 */
export function upsertProjectSkillEnablement(
  enablements: readonly ProjectSkillEnablement[],
  next: ProjectSkillEnablement,
): ProjectSkillEnablement[] {
  const idx = enablements.findIndex(
    (entry) => entry.skillRefKind === next.skillRefKind && entry.skillRefId === next.skillRefId,
  )
  if (idx >= 0) {
    const copy = enablements.slice()
    copy[idx] = next
    return copy
  }
  return [...enablements, next]
}

/**
 * Filter workspace skills to enterprise space skills only (excluding bundled
 * built-in skills that lack a `canonicalInstallation` record).
 */
export function selectEnterpriseSpaceSkills<
  T extends {
    slug: string
    metadata: { name: string; description: string; icon?: string }
    content?: string
    canonicalInstallation?: unknown
  },
>(skills: readonly T[]): SpaceSkillRow[] {
  return skills
    .filter((s) => Boolean(s.canonicalInstallation))
    .map((s) => ({
      slug: s.slug,
      name: s.metadata.name,
      description: s.metadata.description,
      icon: s.metadata.icon,
      ...(s.content !== undefined ? { content: s.content } : {}),
    }))
}

/**
 * POO-253 v2: compact relative time for skill rows / history / review cards
 * (same localized compact locale as the session list: "2小时" / "2h").
 * Returns the raw ISO string as a fallback for invalid dates.
 */
export function formatSkillRelativeTime(iso: string, now: Date = new Date()): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  try {
    return formatDistanceToNowStrict(date, {
      locale: shortTimeLocale as never,
      roundingMethod: 'floor',
      addSuffix: false,
    })
  } catch {
    return iso
  }
}

/**
 * Compute PanelHeader title & session filter visibility when the enterprise
 * project tab's dedicated Skills view is open.
 */
export function resolveProjectSkillsNavigatorState(params: {
  isEnterpriseProjectTab: boolean
  projectSkillsViewOpen: boolean
  isSessionsNav: boolean
  defaultTitle: string
  projectSkillsTitle: string
}): {
  title: string
  showSessionListFilter: boolean
} {
  const active = params.isEnterpriseProjectTab && params.projectSkillsViewOpen
  return {
    title: active ? params.projectSkillsTitle : params.defaultTitle,
    showSessionListFilter: params.isSessionsNav && !active,
  }
}

/**
 * Open the enterprise project Skills list view from the sidebar entry.
 * Restores the collapsed/overlay navigator column when `navigatorAsOverlay` is true.
 */
export function activateProjectSkillsNav(params: {
  navigatorAsOverlay: boolean
  setProjectSkillsViewOpen: (open: boolean) => void
  clearSelectedProjectSkill: () => void
  onRestoreSessionList: () => void
}): void {
  params.setProjectSkillsViewOpen(true)
  params.clearSelectedProjectSkill()
  if (params.navigatorAsOverlay) {
    params.onRestoreSessionList()
  }
}

/**
 * Delete authority: creator, project owner, or project manager.
 */
export function canDeleteProjectSkill(
  skill: Pick<ProjectSkill, 'createdByAccountId'>,
  viewerAccountId: string | null | undefined,
  viewerRole: ProjectRole | null | undefined,
): boolean {
  if (viewerRole === 'owner' || viewerRole === 'manager') return true
  if (viewerAccountId && skill.createdByAccountId === viewerAccountId) return true
  return false
}

/**
 * Extract a `pskill_*` error code from an RPC error if present.
 */
export function extractProjectSkillErrorCode(err: unknown): string | null {
  if (!err) return null
  if (typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string') {
    return (err as { code: string }).code
  }
  const message = err instanceof Error ? err.message : String(err)
  const decoded = decodeRpcErrorCodeFromMessage(message)
  if (decoded) return decoded
  const match = message.match(/\b(pskill_[a-z_]+)\b/)
  return match ? match[1] : null
}

/**
 * POO-253 v2 (core-review fix): map a pskill wire error to a LOCALIZED,
 * user-safe toast message. The AdminClient forwards admin errors with fixed
 * English text, so raw `err.message` must never reach the user — every code
 * below resolves through i18n, anything unknown falls back to a generic line.
 */
export function getProjectSkillErrorMessage(
  err: unknown,
  t: (key: string) => string,
): string {
  const code = extractProjectSkillErrorCode(err)
  switch (code) {
    case 'pskill_revision_conflict':
      return t('projectSkills.errorRevisionConflict')
    case 'pskill_note_required':
      return t('projectSkills.errorNoteRequired')
    case 'pskill_validation_error':
      return t('projectSkills.errorValidationError')
    case 'pskill_service_unavailable':
      return t('projectSkills.errorServiceUnavailable')
    case 'pskill_slug_conflict':
      return t('projectSkills.draft.slugConflict')
    default:
      return t('projectSkills.errorGeneric')
  }
}

/**
 * Format file size in bytes for the package file manifest.
 */
export function formatSkillFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * Strip leading YAML frontmatter from raw SKILL.md for clean markdown preview.
 */
export function stripSkillFrontmatter(raw: string): string {
  const match = raw.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/)
  if (!match) return raw
  return raw.slice(match[0].length).replace(/^\r?\n+/, '')
}

/**
 * Decode a base64 string into UTF-8 text safely in browser/renderer runtimes.
 */
export function decodeBase64Utf8(base64: string): string {
  try {
    const binary = atob(base64)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i)
    }
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes)
  } catch {
    return ''
  }
}

function fnv1aHex(value: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

/**
 * Derive a valid kebab-case slug (`PROJECT_SKILL_SLUG_PATTERN`) from a display
 * name. When non-ASCII characters are stripped or the ASCII remainder is empty,
 * very short (< 3 chars), or purely numeric, appends a deterministic 6-char
 * FNV-1a hash (`${normalized || 'skill'}-${hash}`) so distinct names never collide.
 */
export function deriveProjectSkillSlug(name: string, fallbackSeed = 'draft'): string {
  const trimmed = name.trim()
  const normalized = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, PROJECT_SKILL_SLUG_MAX_CHARS)
    .replace(/-+$/g, '')
  const hadNonAscii = /[^\x20-\x7E]/.test(trimmed)
  const isTooShortOrNumeric = !normalized || normalized.length < 3 || /^\d+$/.test(normalized)
  if (normalized && !hadNonAscii && !isTooShortOrNumeric && PROJECT_SKILL_SLUG_PATTERN.test(normalized)) {
    return normalized
  }
  const seed = trimmed || fallbackSeed
  const suffix = fnv1aHex(seed).slice(0, 6)
  const prefixMax = PROJECT_SKILL_SLUG_MAX_CHARS - suffix.length - 1
  const prefix = (normalized || 'skill').slice(0, prefixMax).replace(/-+$/g, '') || 'skill'
  return `${prefix}-${suffix}`
}

// ---------------------------------------------------------------------------
// Lightweight renderer-local pub/sub bus between ChatPage draft cards and
// AppShell's project skills list / detail view.
// ---------------------------------------------------------------------------

export interface ProjectSkillSavedBusEvent {
  projectId: string
  skill: ProjectSkill
}

export interface OpenProjectSkillDetailBusEvent {
  projectId: string
  skill: ProjectSkill
  tab: 'preview' | 'source'
}

const skillSavedListeners = new Set<(event: ProjectSkillSavedBusEvent) => void>()
const openDetailListeners = new Set<(event: OpenProjectSkillDetailBusEvent) => void>()

export function publishProjectSkillSaved(projectId: string, skill: ProjectSkill): void {
  const event: ProjectSkillSavedBusEvent = { projectId, skill }
  for (const listener of skillSavedListeners) listener(event)
}

export function subscribeProjectSkillSaved(
  listener: (event: ProjectSkillSavedBusEvent) => void,
): () => void {
  skillSavedListeners.add(listener)
  return () => { skillSavedListeners.delete(listener) }
}

export function publishOpenProjectSkillDetail(
  projectId: string,
  skill: ProjectSkill,
  tab: 'preview' | 'source' = 'preview',
): void {
  const event: OpenProjectSkillDetailBusEvent = { projectId, skill, tab }
  for (const listener of openDetailListeners) listener(event)
}

export function subscribeOpenProjectSkillDetail(
  listener: (event: OpenProjectSkillDetailBusEvent) => void,
): () => void {
  openDetailListeners.add(listener)
  return () => { openDetailListeners.delete(listener) }
}

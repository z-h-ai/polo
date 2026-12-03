import type {
  ProjectSkill,
  ProjectSkillEnablement,
  ProjectSkillRefKind,
} from '@polo-ai/shared/protocol'
import type { ProjectRole } from '@polo-ai/shared/protocol'
import { decodeRpcErrorCodeFromMessage } from '../../../shared/rpc-error-bridge'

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
 * Format file size in bytes for the package file manifest.
 */
export function formatSkillFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

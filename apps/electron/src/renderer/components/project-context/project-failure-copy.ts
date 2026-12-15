import type { ProjectFailureClass, ProjectFailureDomain } from '@polo-ai/shared/admin/failure-class'

/**
 * POO-383 U5 — the ONE 「class → i18n keys」 map for the converged failure
 * model. The classifier (`classifyProjectFailure`) decides the class; THIS
 * module decides the copy. Every key follows the fixed three-part structure
 * (发生了什么 / 文件或状态是否安全 / 下一步) plus the single-line `message`
 * the toasts and banners render. The matched wire code never appears in any
 * copy value — it stays in the classifier verdict for diagnostics only.
 *
 * Business-rule keys (名称冲突 / 个人不可用 / 不在组织 / 最后管理员 / 条目类 /
 * forbidden 家族 / notFound / scopeChanged / spaceRequired) are checked BEFORE
 * this map by the thin wrappers — they keep their established keys and copy.
 */

/** The four copy keys every class exposes. */
export interface ProjectFailureCopyKeys {
  titleKey: string
  bodyKey: string
  actionKey: string
  messageKey: string
}

/** The classes the pm surface can classify to. `forbidden` and the file
 * families stay on the established business-rule keys for pm (失权即清数据
 * copy, entry/file specifics), so no pm entries exist for them. */
const PM_FAILURE_CLASSES = [
  'signinRequired',
  'contextNotReady',
  'offline',
  'serviceUnavailable',
  'unknown',
] as const satisfies readonly ProjectFailureClass[]

/** All 14 classes exist for the pc surface. */
const PC_FAILURE_CLASSES = [
  'signinRequired',
  'forbidden',
  'contextNotReady',
  'offline',
  'serviceUnavailable',
  'fileTooLarge',
  'fileUnreadable',
  'uploadCancelled',
  'formatUnsupported',
  'fileNotReady',
  'fileIndexFailed',
  'fileNotFound',
  'localSaveFailed',
  'unknown',
] as const satisfies readonly ProjectFailureClass[]

function keysOf(namespace: string, failureClass: ProjectFailureClass): ProjectFailureCopyKeys {
  const base = `${namespace}.failure.${failureClass}`
  return {
    titleKey: `${base}.title`,
    bodyKey: `${base}.body`,
    actionKey: `${base}.action`,
    messageKey: `${base}.message`,
  }
}

function buildTable(namespace: string, classes: readonly ProjectFailureClass[]): Record<ProjectFailureClass, ProjectFailureCopyKeys> {
  const table = {} as Record<ProjectFailureClass, ProjectFailureCopyKeys>
  for (const failureClass of classes) table[failureClass] = keysOf(namespace, failureClass)
  return table
}

const PC_TABLE = buildTable('projectContext', PC_FAILURE_CLASSES)
const PM_TABLE = buildTable('projectMembers', PM_FAILURE_CLASSES)

/**
 * The copy keys for one classified failure. `null` when the domain has no
 * copy for the class (the pm surface never classifies those — the wrappers
 * keep them on the business-rule keys).
 */
export function projectFailureCopyKeys(domain: ProjectFailureDomain, failureClass: ProjectFailureClass): ProjectFailureCopyKeys | null {
  const table = domain === 'pc' ? PC_TABLE : PM_TABLE
  return table[failureClass] ?? null
}

/** Convenience: just the single-line message key (toast / banner faces). */
export function projectFailureMessageKey(domain: ProjectFailureDomain, failureClass: ProjectFailureClass): string | null {
  return projectFailureCopyKeys(domain, failureClass)?.messageKey ?? null
}

/**
 * POO-383: the per-file interpolation params for the file-family class copy —
 * `{{name}}` is the file name and `{{format}}` the lowercased extension (the
 * literal 该 when the name carries none, per the copy owner's ruling). Call
 * sites with the file in hand pass the real name; banner-level faces without
 * a single-file context pass the empty name (`fileCopyInterpolation('')`).
 */
export function fileCopyInterpolation(name: string): { name: string; format: string } {
  const dot = name.lastIndexOf('.')
  const format = dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : '该'
  return { name, format }
}

/**
 * POO-383: code-specific copy overrides — codes whose recovery sentence is
 * more specific than their class's generic one. Checked by the wrappers
 * AFTER the business rules and BEFORE the class copy. This is what turns the
 * five `pc_stage_*` keys (POO-210) from dead i18n into live copy.
 */
const CODE_COPY_OVERRIDES: Record<string, string> = {
  pc_stage_zip_too_large: 'projectContext.errors.stageZipTooLarge',
  pc_stage_zip_bomb: 'projectContext.errors.stageZipBomb',
  pc_stage_zip_invalid: 'projectContext.errors.stageZipInvalid',
  pc_stage_read_failed: 'projectContext.errors.stageReadFailed',
  pc_stage_write_failed: 'projectContext.errors.stageWriteFailed',
  // POO-383 review F2: the ~/Downloads flow keeps its own dedicated sentence —
  // the localSaveFailed class copy names the PROJECT folder, which does not
  // fit a download that failed at the Downloads-folder boundary.
  pc_download_failed: 'projectContext.errors.downloadFailed',
  // POO-383 review F9 (product ruling): codes whose dedicated sentence carries
  // recovery guidance the classifier's generic class copy would lose. The
  // classifier keeps folding them (no new classes); only the COPY gets the
  // specific sentence back. pc_replace_not_uploader is retired (no producer).
  pc_read_only: 'projectContext.errors.readOnly',
  pc_validation_error: 'projectContext.errors.validation',
  VALIDATION_ERROR: 'projectContext.errors.validation',
  pc_feature_disabled: 'projectContext.errors.featureDisabled',
  pc_upload_expired: 'projectContext.errors.uploadExpired',
  pc_upload_not_found: 'projectContext.errors.uploadNotFound',
  pc_confirmed_required: 'projectContext.errors.confirmedRequired',
  pc_upload_failed: 'projectContext.errors.uploadFailed',
}

/** The override key for a specific wire code, when one exists. */
export function projectFailureCodeCopyOverride(code: string | null): string | null {
  if (!code) return null
  return CODE_COPY_OVERRIDES[code] ?? null
}

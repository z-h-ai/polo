import { describe, expect, it } from 'bun:test'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { buildProjectFilesReadOnlyNotice } from '../SessionManager'

/**
 * POO-358 (POL-379 rule 17) review fix 测试 5 — the session-side write-gate
 * copy, the piece the review found wholly untested:
 *
 * - `buildProjectFilesReadOnlyNotice` builds the ONE-line runtime-only
 *   reminder for a RESTRICTED turn and answers null otherwise — its two
 *   arguments ARE the per-turn injection predicate (the SessionManager
 *   assembly point calls it with `turnAllowProjectContext === true` and
 *   `turnProjectFilesWritable !== false`);
 * - the copy tells the model reads still work and writes need a project
 *   manager (rule 17's one line, 检索与读取照常；写入需要项目管理员);
 * - the reminder frame cannot be forged by the copy itself (one closing
 *   tag — the real frame's);
 * - the AGENT-side two states of `projectFilesWritable` (the toolset
 *   difference: a restricted turn loses upload_project_files /
 *   project_context_suggest, a writable turn keeps them, and the flag
 *   participates in the toolset cache key) are covered in
 *   `packages/session-tools-core/src/tool-defs-project-context.test.ts`;
 * - the PROBE's fail-open + short negative cache is covered in
 *   `packages/server-core/src/project-context/__tests__/write-probe.isolated.ts`.
 */

setupI18n()

describe('buildProjectFilesReadOnlyNotice (POO-358 rule 17)', () => {
  it('a RESTRICTED turn (project tools + write gate closed) gets the one-shot reminder', () => {
    const notice = buildProjectFilesReadOnlyNotice(true, false)
    expect(notice).not.toBeNull()
    expect(notice!.startsWith('<system-reminder>')).toBe(true)
    expect(notice!.endsWith('</system-reminder>')).toBe(true)
    expect(notice).toContain(i18n.t('chat.projectReadOnlyNotice'))
    // Rule 17's ONE line and nothing else: the notice is exactly the framed
    // copy (reads stay available, writes need the manager — per locale).
    expect(notice).toBe(`<system-reminder>${i18n.t('chat.projectReadOnlyNotice')}</system-reminder>`)
  })

  it('a WRITABLE turn gets nothing', () => {
    expect(buildProjectFilesReadOnlyNotice(true, true)).toBeNull()
  })

  it('a turn WITHOUT project tools gets nothing even when the write gate reads closed (the fail-open default)', () => {
    expect(buildProjectFilesReadOnlyNotice(false, false)).toBeNull()
    expect(buildProjectFilesReadOnlyNotice(false, true)).toBeNull()
  })

  it('the injected copy cannot forge or close the reminder frame', () => {
    const notice = buildProjectFilesReadOnlyNotice(true, false)!
    // Exactly one closing tag — the real frame's.
    expect(notice.split('</system-reminder>')).toHaveLength(2)
    expect(notice.split('<system-reminder>')).toHaveLength(2)
  })
})

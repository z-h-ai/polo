import { describe, expect, it } from 'bun:test'
import { isErrorCode } from '../types'
import {
  SESSION_PROJECT_ERROR_CODES,
  SESSION_PROJECT_ERROR_MESSAGES,
  type SessionProjectErrorCode,
} from '../session-project'
import zhHans from '../../i18n/locales/zh-Hans.json'
import en from '../../i18n/locales/en.json'
import de from '../../i18n/locales/de.json'
import es from '../../i18n/locales/es.json'
import hu from '../../i18n/locales/hu.json'
import ja from '../../i18n/locales/ja.json'
import pl from '../../i18n/locales/pl.json'

/**
 * POO-205 C6: the session project-binding refusal codes ride the SAME
 * transport whitelist as the C1 project codes — a member missing from
 * KNOWN_ERROR_CODES is silently rewritten to HANDLER_ERROR on the wire and
 * the renderer's per-code recovery copy never branches.
 */
describe('session project error codes (POO-205 C6)', () => {
  it('every session project code is a known transport code', () => {
    for (const code of SESSION_PROJECT_ERROR_CODES) {
      expect(isErrorCode(code)).toBe(true)
    }
  })

  it('codes outside the set stay unknown', () => {
    expect(isErrorCode('BRANCH_PROJECT_MISMATCH')).toBe(true)
    expect(isErrorCode('TOTALLY_MADE_UP')).toBe(false)
  })

  it('every code has canonical zh-Hans copy for gateway replies and automation records', () => {
    for (const code of SESSION_PROJECT_ERROR_CODES) {
      expect(typeof SESSION_PROJECT_ERROR_MESSAGES[code as SessionProjectErrorCode]).toBe('string')
      expect((SESSION_PROJECT_ERROR_MESSAGES[code as SessionProjectErrorCode] ?? '').length).toBeGreaterThan(0)
    }
  })

  it('the renderer locale copy agrees with the canonical messages per key', () => {
    // zh-Hans is the canonical surface (server messages + default locale).
    expect(zhHans['errors.projectContextRequired']).toBe(SESSION_PROJECT_ERROR_MESSAGES.PROJECT_CONTEXT_REQUIRED)
    expect(zhHans['errors.branchProjectMismatch']).toBe(SESSION_PROJECT_ERROR_MESSAGES.BRANCH_PROJECT_MISMATCH)
    expect(zhHans['errors.projectBindingRejectedInPersonalSpace'])
      .toBe(SESSION_PROJECT_ERROR_MESSAGES.PROJECT_BINDING_REJECTED_IN_PERSONAL_SPACE)
    // POO-269 D2: the personal-reachable copy is space-neutral in BOTH the
    // canonical constant and the zh-Hans locale.
    expect(zhHans['errors.enterprisePersonalContextBlocked'])
      .toBe(SESSION_PROJECT_ERROR_MESSAGES.ENTERPRISE_PERSONAL_CONTEXT_BLOCKED)
    // POO-240: the migration-window refusal rides the same table + locale copy.
    expect(zhHans['errors.sessionMigrating']).toBe(SESSION_PROJECT_ERROR_MESSAGES.SESSION_MIGRATING)
    // EVERY locale (all seven) must at least carry all three keys plus the popover tooltip.
    for (const locale of [zhHans, en, de, es, hu, ja, pl] as Array<Record<string, unknown>>) {
      expect(typeof locale['errors.projectContextRequired']).toBe('string')
      expect(typeof locale['errors.branchProjectMismatch']).toBe('string')
      expect(typeof locale['errors.projectBindingRejectedInPersonalSpace']).toBe('string')
      expect(typeof locale['editPopover.enterpriseUnsupported']).toBe('string')
    }
  })

  it('the personal-reachable canonical copy is space-neutral (POO-269 D2)', () => {
    // The gateway reply and automation records print these verbatim; a
    // personal caller must not read "enterprise space" in an error that
    // applies to their own space.
    expect(SESSION_PROJECT_ERROR_MESSAGES.PROJECT_CONTEXT_REQUIRED).not.toContain('企业空间')
    expect(SESSION_PROJECT_ERROR_MESSAGES.ENTERPRISE_PERSONAL_CONTEXT_BLOCKED).not.toContain('企业空间')
    // The retired-in-this-repo code keeps its slot and its copy (an old
    // remote workspace server still raises it, for which the text is exact).
    expect(SESSION_PROJECT_ERROR_MESSAGES.PROJECT_BINDING_REJECTED_IN_PERSONAL_SPACE).toBe('个人空间不支持项目会话')
    expect(isErrorCode('PROJECT_BINDING_REJECTED_IN_PERSONAL_SPACE')).toBe(true)
    // Every locale carries a space-neutral copy of the personal-reachable
    // code (POO-269 U9 wrote all seven; POO-240 U1 added the key check for
    // the five beyond zh-Hans/en). Only zh-Hans mirrors the canonical text.
    for (const locale of [zhHans, en, de, es, hu, ja, pl] as Array<Record<string, unknown>>) {
      const copy = locale['errors.enterprisePersonalContextBlocked']
      expect(typeof copy).toBe('string')
      expect((copy as string).length).toBeGreaterThan(0)
      expect(copy).not.toContain('企业')
    }
  })

  it('POO-240: SESSION_MIGRATING carries the canonical copy and every locale carries the migration notice key', () => {
    expect(SESSION_PROJECT_ERROR_MESSAGES.SESSION_MIGRATING).toBe('这条对话正在整理，请稍后重试')
    // EVERY locale (all seven), not just zh-Hans and en.
    for (const locale of [zhHans, en, de, es, hu, ja, pl] as Array<Record<string, unknown>>) {
      expect(typeof locale['project.historyMigration.lossyResumeNotice']).toBe('string')
      expect((locale['project.historyMigration.lossyResumeNotice'] as string).length).toBeGreaterThan(0)
    }
  })
})


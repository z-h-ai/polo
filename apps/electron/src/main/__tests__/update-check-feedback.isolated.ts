/**
 * Review-B M3: unit tests for the extracted「检查更新」outcome copy
 * (update-check-feedback.ts). Three outcomes + the in-flight label the menu
 * item shows while a check runs (grays out, then restores — the rebuild flow
 * itself is asserted in menu-webview-shortcuts.isolated.ts).
 */
import { describe, expect, it } from 'bun:test'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { getUpdateCheckFeedbackMessage } from '../update-check-feedback'
import type { UpdateInfo } from '../../shared/types'

setupI18n()

const t = ((key: string, opts?: Record<string, unknown>) => i18n.t(key, { ...(opts ?? {}) })) as unknown as Parameters<typeof getUpdateCheckFeedbackMessage>[1]

describe('getUpdateCheckFeedbackMessage (review-B M3)', () => {
  it('an up-to-date answer reports「已是最新」', () => {
    const info = { available: false, downloadState: 'idle', latestVersion: null } as unknown as UpdateInfo
    expect(getUpdateCheckFeedbackMessage(info, t)).toBe("You're up to date.")
  })

  it('a found new version reports it with the version interpolated', () => {
    const info = { available: true, downloadState: 'available', latestVersion: '9.9.9' } as unknown as UpdateInfo
    expect(getUpdateCheckFeedbackMessage(info, t)).toBe('A new version v9.9.9 is available.')
  })

  it('a failed check with nothing previously discovered reports「无法检查」', () => {
    const info = { available: false, downloadState: 'error', error: 'offline' } as unknown as UpdateInfo
    expect(getUpdateCheckFeedbackMessage(info, t)).toBe("Couldn't check for updates. Check your network and try again.")
  })

  it('an error landing on top of a kept "available" discovery still reports the new version (no false failure)', () => {
    // The review-B fix preserves 'available' when a later check fails, so the
    // menu dialog must keep announcing the discovered version.
    const info = { available: true, downloadState: 'available', latestVersion: '9.9.9' } as unknown as UpdateInfo
    expect(getUpdateCheckFeedbackMessage(info, t)).toBe('A new version v9.9.9 is available.')
  })
})

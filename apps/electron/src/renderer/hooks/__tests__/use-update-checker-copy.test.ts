/**
 * Focused coverage for the update-failure copy mapping (ux-error-feedback).
 *
 * Known network-shaped errors must map to the "check your connection"
 * guidance; anything unknown must degrade to the generic retry-later copy —
 * never leak the raw error message into toast text.
 */
import { describe, expect, it } from 'bun:test'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { classifyUpdateFailure, resolveManualCheckOutcome } from '../useUpdateChecker'
import type { UpdateInfo } from '../../../shared/types'

setupI18n()

function makeInfo(overrides: Partial<UpdateInfo>): UpdateInfo {
  return {
    available: false,
    currentVersion: '0.81.0',
    latestVersion: null,
    downloadState: 'idle',
    downloadProgress: 0,
    ...overrides,
  }
}

describe('classifyUpdateFailure — network errors map to the connection hint', () => {
  const networkMessages = [
    'Fetch failed: getaddrinfo ENOTFOUND updates.example.com',
    'Error: socket hang up',
    'request timed out after 30000ms',
    'ECONNREFUSED 127.0.0.1:443',
    'network connection lost',
  ]

  for (const action of ['check', 'install'] as const) {
    for (const message of networkMessages) {
      it(`${action}: "${message}" → updateNetworkFailedDesc`, () => {
        const copy = classifyUpdateFailure(new Error(message), action)
        expect(copy.isNetwork).toBe(true)
        expect(copy.descKey).toBe('toast.updateNetworkFailedDesc')
        expect(copy.titleKey).toBe(action === 'check' ? 'toast.failedToCheckUpdates' : 'toast.failedToInstallUpdate')
        expect(i18n.t(copy.descKey)).not.toContain('toast.updateNetworkFailedDesc')
      })
    }
  }
})

describe('classifyUpdateFailure — unknown errors degrade to generic retry copy', () => {
  it('check failure → updateCheckFailedDesc', () => {
    const copy = classifyUpdateFailure(new Error('EACCES: permission denied'), 'check')
    expect(copy.isNetwork).toBe(false)
    expect(copy.descKey).toBe('toast.updateCheckFailedDesc')
    expect(copy.titleKey).toBe('toast.failedToCheckUpdates')
  })

  it('install failure → updateInstallFailedDesc', () => {
    const copy = classifyUpdateFailure(new Error(' Signature verification failed'), 'install')
    expect(copy.isNetwork).toBe(false)
    expect(copy.descKey).toBe('toast.updateInstallFailedDesc')
    expect(copy.titleKey).toBe('toast.failedToInstallUpdate')
  })

  it('non-Error rejections are handled too', () => {
    const copy = classifyUpdateFailure('some plain rejection', 'check')
    expect(copy.titleKey).toBe('toast.failedToCheckUpdates')
    expect(copy.descKey).toBe('toast.updateCheckFailedDesc')
  })
})

describe('classifyUpdateFailure — copy keys resolve in every locale', () => {
  for (const language of ['en', 'zh-Hans', 'de', 'es', 'hu', 'ja', 'pl']) {
    it(`${language}: toast copy exists and never leaks a key`, () => {
      const t = i18n.getFixedT(language)
      for (const key of [
        'toast.failedToCheckUpdates',
        'toast.failedToInstallUpdate',
        'toast.updateNetworkFailedDesc',
        'toast.updateCheckFailedDesc',
        'toast.updateInstallFailedDesc',
      ]) {
        const value = t(key)
        expect(value).not.toBe(key)
        expect(value.length).toBeGreaterThan(5)
      }
    })
  }
})

describe('resolveManualCheckOutcome (POO-391 U6) — failure is decided before availability', () => {
  it('a failed check is NOT mis-reported as up to date (the F4 fix)', () => {
    // The main process swallows check errors into state 'error' with
    // available=false — the old `!available → 已是最新版本` branch lied here.
    const copy = resolveManualCheckOutcome(makeInfo({ downloadState: 'error' }))
    expect(copy?.titleKey).toBe('toast.checkUpdatesFailed')
  })

  it('a found update whose download failed points at the retry-later copy', () => {
    const copy = resolveManualCheckOutcome(
      makeInfo({ available: true, latestVersion: '9.9.9', downloadState: 'error' }),
    )
    // The download-failure toast already fired from the broadcast path —
    // the manual-check outcome must not duplicate it.
    expect(copy).toBeNull()
  })

  it('a successful check with no update toasts toast.checkUpdatesUpToDate', () => {
    const copy = resolveManualCheckOutcome(makeInfo({ downloadState: 'idle' }))
    expect(copy?.titleKey).toBe('toast.checkUpdatesUpToDate')
  })

  it('a found update that is downloading/ready leaves the feedback to the page rows', () => {
    expect(resolveManualCheckOutcome(
      makeInfo({ available: true, latestVersion: '9.9.9', downloadState: 'downloading' }),
    )).toBeNull()
    expect(resolveManualCheckOutcome(
      makeInfo({ available: true, latestVersion: '9.9.9', downloadState: 'ready' }),
    )).toBeNull()
    // And the off-state found update ('available') likewise.
    expect(resolveManualCheckOutcome(
      makeInfo({ available: true, latestVersion: '9.9.9', downloadState: 'available' }),
    )).toBeNull()
  })
})

describe('POO-391 U6 copy keys — resolve in every locale', () => {
  for (const language of ['en', 'zh-Hans', 'de', 'es', 'hu', 'ja', 'pl']) {
    it(`${language}: up-to-date / check-failed / download-failed / corner notice exist and never leak a key`, () => {
      const t = i18n.getFixedT(language)
      for (const key of [
        'toast.checkUpdatesUpToDate',
        'toast.checkUpdatesFailed',
        'toast.updateDownloadFailed',
        'settings.about.updateAvailableNotice',
      ]) {
        const value = t(key)
        expect(value).not.toBe(key)
        expect(value.length).toBeGreaterThan(5)
      }
    })
  }

  it('the corner notice names the page and interpolates the version in zh-Hans', () => {
    const value = i18n.getFixedT('zh-Hans')('settings.about.updateAvailableNotice', { version: '9.9.9' })
    expect(value).toContain('9.9.9')
    expect(value).toContain('关于与帮助')
  })
})

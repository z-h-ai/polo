/**
 * AboutSettingsPage (POO-391 U6) — 「关于与帮助」.
 *
 * Four sections, top to bottom (spec §3.9 / USET-16):
 * 1. 版本与更新 — current version, the「自动更新」toggle (on: today's flow
 *    verbatim; off: found updates stay 'available' with a「下载并安装」
 *    button), check for updates, and the restart-to-update row when ready.
 * 2. 隐私 — the「发送错误报告」toggle, moved verbatim from the old
 *    diagnostics page (same keys, copy and facade sync).
 * 3. 帮助 — help docs, report a problem (works signed-out), terms and
 *    privacy policy under the configured service address (hidden when no
 *    service is configured).
 * 4. 诊断信息 — the old diagnostics page's three fact sections, collapsed by
 *    default; a `settingsRevealAtom` of { about, diagnostics } (old
 *    `poloai://settings/diagnostics` deep links) lands here expanded.
 *
 * Reachable without an account (no `requiresAdminLogin` in the registry).
 *
 * Loaded lazily via React.lazy from settings-pages.ts (never through the
 * settings index barrel) so the code stays out of the renderer's first-screen
 * closure.
 */

import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useAtomValue, useSetAtom } from 'jotai'
import { ChevronDown, ChevronUp } from 'lucide-react'
import { toast } from 'sonner'
import { PanelHeader } from '@/components/app-shell/PanelHeader'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Button } from '@/components/ui/button'
import { Spinner } from '@polo-ai/ui'
import type { DetailsPageMeta } from '@/lib/navigation-registry'
import {
  SettingsSection,
  SettingsCard,
  SettingsRow,
  SettingsToggle,
} from '@/components/settings'
import { ReportProblemDialog } from '@/components/support/ReportProblemDialog'
import { syncErrorReportingToggle } from '@/lib/error-reporting'
import {
  isDiagnosticsAvailable,
  isErrorReportingToggleAvailable,
  isReportProblemAvailable,
} from '@/components/support/availability'
import type { SupportDiagnosticsInfo } from '@polo-ai/shared/support'
import { settingsRevealAtom } from '@/atoms/settings-navigation'
import { useUpdateChecker } from '@/hooks/useUpdateChecker'
import DiagnosticsInfoSections from './diagnostics/DiagnosticsInfoSections'

export const meta: DetailsPageMeta = {
  navigator: 'settings',
  slug: 'about',
}

const SMALL_BUTTON_CLASS = 'h-6 text-[14px] px-2'
const HELP_DOCS_URL = 'https://app.polo.z-h-ai.com/docs'

export default function AboutSettingsPage() {
  const { t } = useTranslation()
  // Update surfaces (check/download/install) are Electron-only; the page
  // itself renders everywhere (version row at minimum).
  const isElectron = window.electronAPI.getRuntimeEnvironment() === 'electron'
  const updateChecker = useUpdateChecker()
  const [isCheckingForUpdates, setIsCheckingForUpdates] = useState(false)

  const handleCheckForUpdates = useCallback(async () => {
    setIsCheckingForUpdates(true)
    try {
      await updateChecker.checkForUpdates()
    } finally {
      setIsCheckingForUpdates(false)
    }
  }, [updateChecker])

  // ── 自动更新 toggle ────────────────────────────────────────────────────────
  // Null until the stored state arrives; the switch then reads what is
  // actually configured (default on — the same default the config store uses).
  const [autoUpdateEnabled, setAutoUpdateEnabled] = useState<boolean | null>(null)

  useEffect(() => {
    if (!isElectron) return
    window.electronAPI.getAutoUpdateEnabled().then(setAutoUpdateEnabled).catch(() => {})
  }, [isElectron])

  // Generic save-failure copy reused from the existing locale keys (POO-391
  // adds no keys): the settings-surface "save failed; reverted" wording —
  // same precedent as the notifications page.
  const saveFailedText = t('settings.permissions.mode.saveFailed')

  // Optimistic flip, reverted when the write fails: the switch never shows a
  // state that is not (or was not) persisted. A download already in flight is
  // not canceled by turning the toggle off — quit-install just disarms.
  const changeAutoUpdateEnabled = useCallback(async (enabled: boolean) => {
    const previous = autoUpdateEnabled
    setAutoUpdateEnabled(enabled)
    try {
      await window.electronAPI.setAutoUpdateEnabled(enabled)
    } catch {
      setAutoUpdateEnabled(previous)
      toast.error(saveFailedText)
    }
  }, [autoUpdateEnabled, saveFailedText])

  // ── 隐私：发送错误报告（从旧诊断页逐字搬来） ─────────────────────────────
  const reportingToggleAvailable = isErrorReportingToggleAvailable()
  // OBS-RPT-02: the "send error reports" toggle, default on. Null until the
  // stored state arrives; the switch then reads what is actually configured.
  const [reportingEnabled, setReportingEnabled] = useState<boolean | null>(null)

  const loadReportingEnabled = useCallback(async () => {
    if (!isErrorReportingToggleAvailable()) return
    try {
      setReportingEnabled(await window.electronAPI.getErrorReportingEnabled())
    } catch {
      // The switch stays in its last state; the next open re-reads.
    }
  }, [])

  // Optimistic flip, reverted when the write fails: the switch never shows a
  // state that is not (or was not) persisted.
  const changeReportingEnabled = async (enabled: boolean) => {
    const previous = reportingEnabled
    setReportingEnabled(enabled)
    try {
      await window.electronAPI.setErrorReportingEnabled(enabled)
      // POO-420 round 2 A4: the renderer error-reporting facade's pre-SDK
      // queue obeys the same toggle — turning reporting off drops whatever
      // had queued before the SDK loaded (the main process's transport gate
      // alone cannot see it), turning it back on re-opens the facade.
      syncErrorReportingToggle(enabled)
    } catch {
      setReportingEnabled(previous)
      toast.error(t('settings.diagnostics.errorReportingChangeFailed'))
    }
  }

  useEffect(() => {
    void loadReportingEnabled()
  }, [loadReportingEnabled])

  // ── 帮助：报告问题 ─────────────────────────────────────────────────────────
  // POO-226: the one-click report entry; the dialog stays mounted so a kept
  // draft survives closing it. Works without an account.
  const reportProblemAvailable = isReportProblemAvailable()
  const [reportOpen, setReportOpen] = useState(false)

  // ── 帮助：用户协议 / 隐私政策（当前服务地址下） ───────────────────────────
  // The service address comes from the same diagnostics probe the
  // 诊断信息 section uses; no address configured → the two rows stay hidden.
  const [adminUrl, setAdminUrl] = useState<string | null>(null)

  // ── 诊断信息（可折叠，默认收起） ──────────────────────────────────────────
  const supported = isDiagnosticsAvailable()
  const [info, setInfo] = useState<SupportDiagnosticsInfo | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [checking, setChecking] = useState(false)
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false)

  const load = useCallback(async () => {
    try {
      const next = await window.electronAPI.supportDiagnosticsInfo()
      setInfo(next)
      setLoadFailed(false)
      // For the help section's terms/privacy rows (address itself is never
      // rendered anywhere on this page).
      setAdminUrl(next.adminUrl ?? null)
    } catch {
      setLoadFailed(true)
    }
  }, [])

  useEffect(() => {
    if (supported) void load()
  }, [supported, load])

  // The probe runs on every call, so "check again" is an honest re-check.
  const recheck = useCallback(async () => {
    setChecking(true)
    try {
      await load()
    } finally {
      setChecking(false)
    }
  }, [load])

  // One-shot reveal: old `settings/diagnostics` deep links land on this page
  // with { subpage: 'about', section: 'diagnostics' } — expand once, then
  // clear the intent so a later visit starts collapsed again.
  const reveal = useAtomValue(settingsRevealAtom)
  const setReveal = useSetAtom(settingsRevealAtom)
  useEffect(() => {
    if (reveal?.subpage === 'about' && reveal.section === 'diagnostics') {
      setDiagnosticsOpen(true)
      setReveal(null)
    }
  }, [reveal, setReveal])

  return (
    <div className="flex flex-col h-full">
      <PanelHeader title={t('settings.about.title')} />
      <ScrollArea className="flex-1">
        <div className="px-5 py-7 max-w-3xl mx-auto space-y-5">
          {/* 1. 版本与更新 */}
          <div data-testid="about-section-update">
            <SettingsSection title={t('settings.about.sectionUpdate')}>
              <SettingsCard>
                <SettingsRow label={t('settings.about.version')}>
                  <div className="flex items-center gap-2">
                    <span className="text-muted-foreground">
                      {updateChecker.updateInfo?.currentVersion ?? t('common.loading')}
                    </span>
                    {isElectron && updateChecker.isDownloading && updateChecker.updateInfo?.latestVersion && (
                      <div className="flex items-center gap-2 text-muted-foreground text-sm">
                        <Spinner className="w-3 h-3" />
                        <span>{t('settings.about.downloading', { version: updateChecker.updateInfo.latestVersion, percent: updateChecker.downloadProgress })}</span>
                      </div>
                    )}
                  </div>
                </SettingsRow>
                {isElectron && (
                  <div data-testid="about-auto-update-toggle">
                    <SettingsToggle
                      label={t('settings.about.autoUpdate')}
                      description={t('settings.about.autoUpdateDesc')}
                      checked={autoUpdateEnabled ?? true}
                      disabled={autoUpdateEnabled === null}
                      onCheckedChange={(checked) => { void changeAutoUpdateEnabled(checked) }}
                    />
                    <p className="px-4 pb-3.5 -mt-1.5 text-xs text-muted-foreground">
                      {t('settings.about.autoUpdateOffNote')}
                    </p>
                  </div>
                )}
                {isElectron && (
                  <SettingsRow label={t('settings.about.checkForUpdates')}>
                    <Button
                      variant="outline"
                      size="sm"
                      data-testid="about-check-updates"
                      onClick={handleCheckForUpdates}
                      disabled={isCheckingForUpdates}
                    >
                      {isCheckingForUpdates ? (
                        <>
                          <Spinner className="mr-1.5" />
                          {t('common.checking')}
                        </>
                      ) : (
                        t('settings.about.checkNow')
                      )}
                    </Button>
                  </SettingsRow>
                )}
                {isElectron && updateChecker.updateInfo?.downloadState === 'available' && updateChecker.updateInfo.latestVersion && (
                  <SettingsRow label={t('settings.about.updateAvailable', { version: updateChecker.updateInfo.latestVersion })}>
                    <div data-testid="about-update-available">
                      <Button
                        size="sm"
                        data-testid="about-download-install"
                        onClick={() => { void updateChecker.downloadUpdate() }}
                        disabled={(updateChecker.updateInfo?.downloadState as string | undefined) === 'downloading'}
                      >
                        {t('settings.about.downloadAndInstall')}
                      </Button>
                    </div>
                  </SettingsRow>
                )}
                {isElectron && updateChecker.isReadyToInstall && updateChecker.updateInfo?.latestVersion && (
                  <SettingsRow label={t('settings.about.updateReady')}>
                    <Button
                      size="sm"
                      onClick={updateChecker.installUpdate}
                    >
                      {t('settings.about.restartToUpdate', { version: updateChecker.updateInfo.latestVersion })}
                    </Button>
                  </SettingsRow>
                )}
              </SettingsCard>
            </SettingsSection>
          </div>

          {/* 2. 隐私 */}
          <div data-testid="about-section-privacy">
            <SettingsSection title={t('settings.about.sectionPrivacy')}>
              <SettingsCard>
                {reportingToggleAvailable ? (
                  <div data-testid="diagnostics-error-reporting">
                    <SettingsToggle
                      label={t('settings.diagnostics.errorReporting')}
                      description={t('settings.diagnostics.errorReportingDesc')}
                      checked={reportingEnabled ?? true}
                      disabled={reportingEnabled === null}
                      onCheckedChange={(checked) => { void changeReportingEnabled(checked) }}
                    />
                  </div>
                ) : null}
              </SettingsCard>
            </SettingsSection>
          </div>

          {/* 3. 帮助 */}
          <div data-testid="about-section-help">
            <SettingsSection title={t('settings.about.sectionHelp')}>
              <SettingsCard>
                <SettingsRow label={t('settings.about.helpDocs')}>
                  <Button
                    variant="outline"
                    size="sm"
                    className={SMALL_BUTTON_CLASS}
                    data-testid="about-help-docs"
                    onClick={() => { void window.electronAPI.openUrl(HELP_DOCS_URL) }}
                  >
                    {t('common.open')}
                  </Button>
                </SettingsRow>
                {reportProblemAvailable && (
                  <SettingsRow
                    label={t('settings.diagnostics.help')}
                    description={t('settings.diagnostics.reportProblemHint')}
                  >
                    <Button
                      variant="outline"
                      size="sm"
                      className={SMALL_BUTTON_CLASS}
                      data-testid="settings-about-report-problem"
                      onClick={() => setReportOpen(true)}
                    >
                      {t('settings.diagnostics.reportProblem')}
                    </Button>
                  </SettingsRow>
                )}
                {adminUrl !== null && (
                  <SettingsRow label={t('settings.about.terms')}>
                    <Button
                      variant="outline"
                      size="sm"
                      className={SMALL_BUTTON_CLASS}
                      data-testid="about-terms"
                      onClick={() => { void window.electronAPI.openUrl(`${adminUrl.replace(/\/+$/, '')}/terms`) }}
                    >
                      {t('common.open')}
                    </Button>
                  </SettingsRow>
                )}
                {adminUrl !== null && (
                  <SettingsRow label={t('settings.about.privacyPolicy')}>
                    <Button
                      variant="outline"
                      size="sm"
                      className={SMALL_BUTTON_CLASS}
                      data-testid="about-privacy-policy"
                      onClick={() => { void window.electronAPI.openUrl(`${adminUrl.replace(/\/+$/, '')}/privacy`) }}
                    >
                      {t('common.open')}
                    </Button>
                  </SettingsRow>
                )}
              </SettingsCard>
            </SettingsSection>
          </div>

          {/* 4. 诊断信息（可折叠，默认收起；旧诊断深链经 reveal 展开一次） */}
          <div data-testid="about-section-diagnostics" className="space-y-3">
            <button
              type="button"
              data-testid="about-diagnostics-toggle"
              aria-expanded={diagnosticsOpen}
              onClick={() => setDiagnosticsOpen((open) => !open)}
              className="flex w-full items-center justify-between gap-4 pl-1 text-left"
            >
              <span className="text-base font-semibold">{t('settings.about.sectionDiagnostics')}</span>
              <span className="flex items-center gap-2 text-sm text-muted-foreground">
                {diagnosticsOpen ? t('settings.about.hideDiagnostics') : t('settings.about.showDiagnostics')}
                {diagnosticsOpen
                  ? <ChevronUp className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  : <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />}
              </span>
            </button>
            {diagnosticsOpen && (
              <div data-testid="about-diagnostics-body">
                <DiagnosticsInfoSections
                  supported={supported}
                  info={info}
                  loadFailed={loadFailed}
                  checking={checking}
                  onRecheck={() => { void recheck() }}
                />
              </div>
            )}
          </div>
        </div>
      </ScrollArea>
      {reportProblemAvailable && <ReportProblemDialog open={reportOpen} onOpenChange={setReportOpen} />}
    </div>
  )
}

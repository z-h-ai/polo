/**
 * DiagnosticsSettingsPage (POO-226 K3 · OBS-FB-05)
 *
 * Read-only facts about this device and its service: version and build
 * channel (the packaged app carries no build number), system, service URL
 * with a live connectivity probe, credential file state and where the
 * diagnostic log lives. Nothing here changes state except the
 * "check again" probe and the folder reveal — and the report entry, which
 * opens the one-click dialog with these facts already in the package.
 *
 * Reachable without an account (no `requiresAdminLogin` in the registry) so a
 * user who cannot log in can still see what the client sees and report it.
 */

import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { Check, CircleAlert, Copy, Minus } from 'lucide-react'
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
import {
  isDiagnosticsAvailable,
  isErrorReportingToggleAvailable,
  isReportProblemAvailable,
} from '@/components/support/availability'
import type { SupportConnectivityResult, SupportDiagnosticsInfo } from '@polo-ai/shared/support'

export const meta: DetailsPageMeta = {
  navigator: 'settings',
  slug: 'diagnostics',
}

const CODE_CLASS = 'text-xs font-mono text-muted-foreground bg-muted px-2 py-0.5 rounded'
const SMALL_BUTTON_CLASS = 'h-6 text-[14px] px-2'
const NOTICE_CLASS = 'flex items-start gap-2 px-3 py-2 rounded-lg border border-info/20 bg-info/10 text-xs text-info-text'

function connectivityText(result: SupportConnectivityResult, checking: boolean, t: TFunction): string {
  if (checking) return t('settings.diagnostics.connectivityChecking')
  switch (result.status) {
    case 'reachable':
      return t('settings.diagnostics.connectivityReachable', { latencyMs: result.latencyMs })
    case 'unreachable':
      return t('settings.diagnostics.connectivityUnreachable', { code: result.httpStatus ?? result.errorCode })
    case 'not_configured':
      return t('settings.diagnostics.connectivityNotConfigured')
  }
}

function ConnectivityIcon({ result, checking }: { result: SupportConnectivityResult; checking: boolean }) {
  if (checking) return <Spinner className="h-3 w-3" />
  switch (result.status) {
    case 'reachable':
      return <Check className="h-3.5 w-3.5 shrink-0 text-success" aria-hidden="true" />
    case 'unreachable':
      return <CircleAlert className="h-3.5 w-3.5 shrink-0 text-destructive" aria-hidden="true" />
    case 'not_configured':
      return <Minus className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
  }
}

export default function DiagnosticsSettingsPage() {
  const { t } = useTranslation()
  const supported = isDiagnosticsAvailable()
  const reportAvailable = isReportProblemAvailable()
  const reportingToggleAvailable = isErrorReportingToggleAvailable()
  const [info, setInfo] = useState<SupportDiagnosticsInfo | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [checking, setChecking] = useState(false)
  const [reportOpen, setReportOpen] = useState(false)
  // OBS-RPT-02: the "send error reports" toggle, default on. Null until the
  // stored state arrives; the switch then reads what is actually configured.
  const [reportingEnabled, setReportingEnabled] = useState<boolean | null>(null)

  const load = useCallback(async () => {
    try {
      const next = await window.electronAPI.supportDiagnosticsInfo()
      setInfo(next)
      setLoadFailed(false)
    } catch {
      setLoadFailed(true)
    }
  }, [])

  const loadReportingEnabled = useCallback(async () => {
    if (!isErrorReportingToggleAvailable()) return
    try {
      setReportingEnabled(await window.electronAPI.getErrorReportingEnabled())
    } catch {
      // The switch stays in its last state; the next open re-reads.
    }
  }, [])

  useEffect(() => {
    if (supported) void load()
    void loadReportingEnabled()
  }, [supported, load, loadReportingEnabled])

  // The probe runs on every call, so "check again" is an honest re-check.
  const recheck = useCallback(async () => {
    setChecking(true)
    try {
      await load()
    } finally {
      setChecking(false)
    }
  }, [load])

  // Only a completed write is "copied": without a clipboard bridge, or on a
  // refused write, the toast says so instead of promising a copy.
  const copyUrl = async (url: string) => {
    if (!navigator.clipboard) {
      toast.error(t('toast.copyFailed'))
      return
    }
    try {
      await navigator.clipboard.writeText(url)
      toast.success(t('common.copied'))
    } catch {
      toast.error(t('toast.copyFailed'))
    }
  }

  const showLogFolder = () => {
    void window.electronAPI.supportOpenDiagLogFolder()
  }

  // Optimistic flip, reverted when the write fails: the switch never shows a
  // state that is not (or was not) persisted.
  const changeReportingEnabled = async (enabled: boolean) => {
    const previous = reportingEnabled
    setReportingEnabled(enabled)
    try {
      await window.electronAPI.setErrorReportingEnabled(enabled)
    } catch {
      setReportingEnabled(previous)
      toast.error(t('settings.diagnostics.errorReportingChangeFailed'))
    }
  }

  if (supported && info === null && !loadFailed) {
    return (
      <div className="flex items-center justify-center h-full">
        <Spinner />
      </div>
    )
  }

  const credentialStoreText = info
    ? info.credentialStore.status === 'absent'
      ? t('settings.diagnostics.credentialStore.absent')
      : info.credentialStore.status === 'ready'
        ? t('settings.diagnostics.credentialStore.ready')
        : t('settings.diagnostics.credentialStore.unreadable', { reason: info.credentialStore.reason })
    : ''
  const adminUrl = info?.adminUrl ?? null
  const logPath = info?.diagLog.enabled ? info.diagLog.path : null

  return (
    <div className="flex flex-col h-full">
      <PanelHeader title={t('settings.diagnostics.title')} />
      <ScrollArea className="flex-1">
        <div className="px-5 py-7 max-w-3xl mx-auto space-y-5">
          {reportingToggleAvailable ? (
            <SettingsSection title={t('settings.diagnostics.errorReportingSection')}>
              <SettingsCard>
                <div data-testid="diagnostics-error-reporting">
                  <SettingsToggle
                    label={t('settings.diagnostics.errorReporting')}
                    description={t('settings.diagnostics.errorReportingDesc')}
                    checked={reportingEnabled ?? true}
                    disabled={reportingEnabled === null}
                    onCheckedChange={(checked) => { void changeReportingEnabled(checked) }}
                  />
                </div>
              </SettingsCard>
            </SettingsSection>
          ) : null}

          {!supported ? (
            <div className={NOTICE_CLASS} role="status" data-testid="diagnostics-unsupported">
              <CircleAlert className="h-3.5 w-3.5 shrink-0 mt-0.5" />
              <span>{t('settings.diagnostics.unsupported')}</span>
            </div>
          ) : loadFailed ? (
            <SettingsSection title={t('settings.diagnostics.title')}>
              <SettingsCard>
                <SettingsRow
                  label={t('settings.diagnostics.loadFailed')}
                  action={
                    <Button variant="outline" size="sm" className={SMALL_BUTTON_CLASS} onClick={() => { void load() }}>
                      {t('common.retry')}
                    </Button>
                  }
                />
              </SettingsCard>
            </SettingsSection>
          ) : info ? (
            <>
              <SettingsSection title={t('settings.diagnostics.appSection')}>
                <SettingsCard>
                  <SettingsRow label={t('settings.diagnostics.version')}>
                    <code className={CODE_CLASS} data-testid="diagnostics-version">{info.app.version}</code>
                  </SettingsRow>
                  <SettingsRow label={t('settings.diagnostics.build')}>
                    <code className={CODE_CLASS} data-testid="diagnostics-build">{info.app.build}</code>
                  </SettingsRow>
                  <SettingsRow label={t('settings.diagnostics.system')}>
                    <span className="text-xs text-muted-foreground" data-testid="diagnostics-system">
                      {info.app.os} {info.app.osRelease} · {info.app.arch}
                    </span>
                  </SettingsRow>
                </SettingsCard>
              </SettingsSection>

              <SettingsSection title={t('settings.diagnostics.serviceSection')}>
                <SettingsCard>
                  <SettingsRow label={t('settings.diagnostics.adminUrl')}>
                    {adminUrl === null ? (
                      <span className="text-xs text-muted-foreground" data-testid="diagnostics-admin-url-unset">
                        {t('settings.diagnostics.adminUrlUnset')}
                      </span>
                    ) : (
                      <div className="flex items-center gap-1.5 min-w-0">
                        <code className={`${CODE_CLASS} truncate max-w-[260px]`} title={adminUrl} data-testid="diagnostics-admin-url">
                          {adminUrl}
                        </code>
                        <Button variant="ghost" size="sm" className="h-6 w-6 p-0" onClick={() => { void copyUrl(adminUrl) }} aria-label={t('common.copy')}>
                          <Copy className="h-3 w-3" />
                        </Button>
                      </div>
                    )}
                  </SettingsRow>
                  <SettingsRow
                    label={t('settings.diagnostics.connectivity')}
                    description={adminUrl === null ? undefined : t('settings.diagnostics.connectivityHint')}
                  >
                    <div className="flex items-center gap-2 text-xs text-muted-foreground" data-testid="diagnostics-connectivity" data-status={checking ? 'checking' : info.connectivity.status}>
                      <ConnectivityIcon result={info.connectivity} checking={checking} />
                      <span>{connectivityText(info.connectivity, checking, t)}</span>
                    </div>
                    <Button
                      variant="outline"
                      size="sm"
                      className={`${SMALL_BUTTON_CLASS} shrink-0`}
                      disabled={checking || adminUrl === null}
                      onClick={() => { void recheck() }}
                    >
                      {checking ? <Spinner className="mr-1.5" /> : null}
                      {t('settings.diagnostics.recheck')}
                    </Button>
                  </SettingsRow>
                </SettingsCard>
              </SettingsSection>

              <SettingsSection title={t('settings.diagnostics.storageSection')}>
                <SettingsCard>
                  <SettingsRow label={t('settings.diagnostics.credentialStore')}>
                    <span className="text-xs text-muted-foreground" data-testid="diagnostics-credential-store" data-status={info.credentialStore.status}>
                      {credentialStoreText}
                    </span>
                  </SettingsRow>
                  <SettingsRow label={t('settings.diagnostics.diagLog')}>
                    {logPath === null ? (
                      <span className="text-xs text-muted-foreground" data-testid="diagnostics-diag-log-disabled">
                        {t('settings.diagnostics.diagLogDisabled')}
                      </span>
                    ) : (
                      <div className="flex items-center gap-2">
                        <code className={`${CODE_CLASS} truncate max-w-[220px]`} title={logPath} data-testid="diagnostics-diag-log-path">
                          {logPath}
                        </code>
                        <Button variant="outline" size="sm" className={`${SMALL_BUTTON_CLASS} shrink-0`} onClick={showLogFolder}>
                          {t('settings.diagnostics.showInFolder')}
                        </Button>
                      </div>
                    )}
                  </SettingsRow>
                </SettingsCard>
              </SettingsSection>
            </>
          ) : null}

          {reportAvailable ? (
            <SettingsSection title={t('settings.diagnostics.feedbackSection')}>
              <SettingsCard>
                <SettingsRow
                  label={t('settings.diagnostics.help')}
                  description={t('settings.diagnostics.reportProblemHint')}
                >
                  <Button
                    variant="outline"
                    size="sm"
                    className={SMALL_BUTTON_CLASS}
                    data-testid="diagnostics-report-problem"
                    onClick={() => setReportOpen(true)}
                  >
                    {t('settings.diagnostics.reportProblem')}
                  </Button>
                </SettingsRow>
              </SettingsCard>
            </SettingsSection>
          ) : null}
        </div>
      </ScrollArea>
      {reportAvailable ? <ReportProblemDialog open={reportOpen} onOpenChange={setReportOpen} /> : null}
    </div>
  )
}

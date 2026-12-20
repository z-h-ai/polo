/**
 * DiagnosticsInfoSections (POO-391 U6) — the three fact sections of the old
 * DiagnosticsSettingsPage, extracted verbatim for the「关于与帮助」page's
 * collapsible「诊断信息」section (the old page itself is gone).
 *
 * All `diagnostics-*` testids and all `settings.diagnostics.*` copy keys are
 * carried over unchanged. The component is presentational: the About page
 * owns the load/recheck state (it also reads `adminUrl` from the same probe
 * for the help section's terms/privacy rows).
 *
 * Reachability without an account (POO-226) is inherited: the About page is
 * not login-gated, so these facts and the report entry stay available.
 */

import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { Check, CircleAlert, Minus } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Spinner } from '@polo-ai/ui'
import {
  SettingsSection,
  SettingsCard,
  SettingsRow,
} from '@/components/settings'
import type { SupportConnectivityResult, SupportDiagnosticsInfo } from '@polo-ai/shared/support'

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

export interface DiagnosticsInfoSectionsProps {
  /** Support channels exist in this build (gates everything else). */
  supported: boolean
  /** The probe result, or null until loaded / after a failure. */
  info: SupportDiagnosticsInfo | null
  /** The last probe threw — show the retry row. */
  loadFailed: boolean
  /** A re-probe is running ("check again" is an honest re-check). */
  checking: boolean
  onRecheck: () => void
}

export default function DiagnosticsInfoSections({
  supported,
  info,
  loadFailed,
  checking,
  onRecheck,
}: DiagnosticsInfoSectionsProps) {
  const { t } = useTranslation()

  if (!supported) {
    return (
      <div className={NOTICE_CLASS} role="status" data-testid="diagnostics-unsupported">
        <CircleAlert className="h-3.5 w-3.5 shrink-0 mt-0.5" />
        <span>{t('settings.diagnostics.unsupported')}</span>
      </div>
    )
  }

  if (loadFailed) {
    return (
      <SettingsSection title={t('settings.diagnostics.title')}>
        <SettingsCard>
          <SettingsRow
            label={t('settings.diagnostics.loadFailed')}
            action={
              <Button variant="outline" size="sm" className={SMALL_BUTTON_CLASS} onClick={onRecheck}>
                {t('common.retry')}
              </Button>
            }
          />
        </SettingsCard>
      </SettingsSection>
    )
  }

  if (!info) return null

  const credentialStoreText = info.credentialStore.status === 'absent'
    ? t('settings.diagnostics.credentialStore.absent')
    : info.credentialStore.status === 'ready'
      ? t('settings.diagnostics.credentialStore.ready')
      : t('settings.diagnostics.credentialStore.unreadable', { reason: info.credentialStore.reason })
  // Only "is a service configured?" is read from the address; the address
  // itself is never rendered.
  const adminUrl = info.adminUrl ?? null
  const logPath = info.diagLog.enabled ? info.diagLog.path : null

  return (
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
              onClick={onRecheck}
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
                <Button
                  variant="outline"
                  size="sm"
                  className={`${SMALL_BUTTON_CLASS} shrink-0`}
                  onClick={() => { void window.electronAPI.supportOpenDiagLogFolder() }}
                >
                  {t('settings.diagnostics.showInFolder')}
                </Button>
              </div>
            )}
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
    </>
  )
}

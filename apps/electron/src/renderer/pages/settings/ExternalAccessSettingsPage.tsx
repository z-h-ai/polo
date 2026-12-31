/**
 * ExternalAccessSettingsPage (POO-670 C3) — 「外部访问」.
 *
 * Polo scope, listed right after「权限授予」(settings-registry order is the
 * navigator order). Five flat sections (patch 30):
 *   ① master switch (default-on is the server store's posture; this page
 *      renders what `extAccess:listPairs` answers)
 *   ② pending pairing requests — name / PID / CLI version / countdown /
 *      allow / deny, labelled as requester-self-reported
 *   ③ authorized pairings — name / approved time / account / last-seen /
 *      status / revoke (with the shared double-confirm dialog)
 *   ④ audit — the high-risk-confirmation note, the audit file path with a
 *      COPY button (no「打开」bridge by plan, 裁决 3) and the recent tail
 *   ⑤ connect hint — the one-line `polo pair`
 *
 * All data rides the C0 invokeCoded sextet through useExternalAccess; the
 * countdown faces tick via the hook's once-per-second now. Literal key
 * switches below are exported and walked per-language by the i18n-keys test
 * (same lint:i18n:coverage posture as the sub-agents page: t(variable)
 * callsites are invisible to the coverage gate).
 */

import { useCallback, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Copy, Check } from 'lucide-react'
import { PanelHeader } from '@/components/app-shell/PanelHeader'
import { ScrollArea } from '@/components/ui/scroll-area'
import { HeaderMenu } from '@/components/ui/HeaderMenu'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { Info_Badge } from '@/components/info/Info_Badge'
import { useConfirmDialog, type ConfirmDialogSpec } from '@/components/ui/confirm-dialog'
import { routes } from '@/lib/navigate'
import type { DetailsPageMeta } from '@/lib/navigation-registry'
import type { AuditLine, PairRecord, PairRequestedEvent } from '@polo-ai/shared/protocol'
import { formatRemaining, remainingMs, useExternalAccess, useNowTick } from '../../hooks/useExternalAccess'
import { auditOutcomeKey, pairStatusKey, sourceLabelKey } from '../../components/external-access/labels'
import {
  SettingsCard,
  SettingsRow,
  SettingsSection,
} from '@/components/settings'

export const meta: DetailsPageMeta = {
  navigator: 'settings',
  slug: 'external-access',
}

// ============================================
// Literal key maps live in ../components/external-access/labels.ts — a LEAF
// module, so the AppShell-mounted overlay host can share them without
// dragging this lazy page into the first-screen closure. Walked per-language
// by the i18n-keys test.
// ============================================

// ============================================
// Section ② — pending pairing request
// ============================================

function PendingPairCard({ pair, requested, onAllow, onDeny, busy }: {
  pair: PairRecord
  /** The pairRequested push payload (PID / CLI version) — absent when this
   * renderer never saw the push; the fields render as '—' then. */
  requested?: PairRequestedEvent
  onAllow: (pair: PairRecord) => void
  onDeny: (pair: PairRecord) => void
  busy: boolean
}) {
  const { t } = useTranslation()
  const now = useNowTick(true)
  const remaining = remainingMs(pair.expiresAt, now)
  const expired = remaining !== null && remaining <= 0

  return (
    <div className="px-4 py-3.5" data-testid={`ext-access-pending-row-${pair.pairId}`}>
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1.5">
          <span className="truncate text-sm font-medium">{pair.name}</span>
          <span className="text-xs text-muted-foreground">
            {t('externalAccess.pair.field.pid')}: {requested?.pid ?? '—'}
            {' · '}{t('externalAccess.pair.field.cliVersion')}: {requested?.cliVersion ?? '—'}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {!expired && remaining !== null && (
            <span className="text-xs tabular-nums text-muted-foreground" data-testid={`ext-access-pending-countdown-${pair.pairId}`}>
              {t('externalAccess.pair.expiresIn', { time: formatRemaining(remaining) })}
            </span>
          )}
          {expired && <Info_Badge color="muted">{t('externalAccess.pair.status.expired')}</Info_Badge>}
          <Button
            size="sm"
            variant="outline"
            disabled={busy || expired}
            data-testid={`ext-access-pending-approve-${pair.pairId}`}
            onClick={() => onAllow(pair)}
          >
            {t('externalAccess.pair.allow')}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy || expired}
            data-testid={`ext-access-pending-deny-${pair.pairId}`}
            onClick={() => onDeny(pair)}
          >
            {t('externalAccess.pair.deny')}
          </Button>
        </div>
      </div>
      <p className="mt-1.5 text-xs text-muted-foreground">{t('externalAccess.pair.selfReported')}</p>
    </div>
  )
}

// ============================================
// Section ③ — authorized pairing row
// ============================================

function AuthorizedPairRow({ pair, onRevoke, busy }: {
  pair: PairRecord
  onRevoke: (pair: PairRecord) => void
  busy: boolean
}) {
  const { t } = useTranslation()
  return (
    <div className="flex items-center gap-3 px-4 py-3" data-testid={`ext-access-authorized-row-${pair.pairId}`}>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate text-sm font-medium">{pair.name}</span>
          <Info_Badge color={pair.status === 'approved' ? 'muted' : 'warning'}>{t(pairStatusKey(pair.status))}</Info_Badge>
        </span>
        <span className="truncate text-xs text-muted-foreground">
          {t('externalAccess.pair.approvedAt')}: {pair.approvedAt ? new Date(pair.approvedAt).toLocaleString() : '—'}
          {' · '}{t('externalAccess.pair.field.account')}: {pair.approvedByAccountId ?? '—'}
          {' · '}{t('externalAccess.pair.lastSeen')}: {pair.lastSeenAt ? new Date(pair.lastSeenAt).toLocaleString() : '—'}
        </span>
      </span>
      <Button
        size="sm"
        variant="ghost"
        className="text-destructive hover:bg-destructive/5"
        disabled={busy}
        data-testid={`ext-access-authorized-revoke-${pair.pairId}`}
        onClick={() => onRevoke(pair)}
      >
        {t('externalAccess.pair.revoke')}
      </Button>
    </div>
  )
}

// ============================================
// Section ④ — audit block
// ============================================

const CODE_CLASS = 'rounded bg-muted px-1.5 py-0.5 font-mono text-xs'

function AuditBlock({ lines, filePath }: { lines: AuditLine[]; filePath: string | null }) {
  const { t } = useTranslation()
  const [copied, setCopied] = useState(false)

  const copyPath = useCallback(async () => {
    if (!filePath) return
    await navigator.clipboard.writeText(filePath)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }, [filePath])

  return (
    <SettingsCard divided>
      <SettingsRow label={t('settings.externalAccess.audit.file')}>
        {filePath === null ? (
          <span className="text-xs text-muted-foreground">—</span>
        ) : (
          <div className="flex items-center gap-2">
            <code className={`${CODE_CLASS} max-w-[220px] truncate`} title={filePath} data-testid="ext-access-audit-path">
              {filePath}
            </code>
            <Button
              variant="outline"
              size="sm"
              className="shrink-0"
              onClick={() => void copyPath()}
              data-testid="ext-access-audit-path-copy"
            >
              {copied
                ? <Check className="mr-1 h-3.5 w-3.5" />
                : <Copy className="mr-1 h-3.5 w-3.5" />}
              {t(copied ? 'settings.externalAccess.audit.copied' : 'settings.externalAccess.audit.copyPath')}
            </Button>
          </div>
        )}
      </SettingsRow>
      {lines.length === 0 ? (
        // POO-670 review (orphan key): the audit.empty copy was defined in all
        // seven locales but never referenced — an empty tail now says so
        // instead of rendering nothing below the path row (same posture as the
        // pending/authorized empty states).
        <div className="px-4 py-3" data-testid="ext-access-audit-empty">
          <p className="text-sm text-muted-foreground">{t('settings.externalAccess.audit.empty')}</p>
        </div>
      ) : (
        <div className="px-4 py-3" data-testid="ext-access-audit-table">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="text-muted-foreground">
                <th className="py-1 pr-3 font-medium">{t('externalAccess.audit.column.time')}</th>
                <th className="py-1 pr-3 font-medium">{t('externalAccess.audit.column.source')}</th>
                <th className="py-1 pr-3 font-medium">{t('externalAccess.audit.column.capability')}</th>
                <th className="py-1 pr-3 font-medium">{t('externalAccess.audit.column.outcome')}</th>
                <th className="py-1 font-medium">{t('externalAccess.audit.column.summary')}</th>
              </tr>
            </thead>
            <tbody>
              {lines.map(line => (
                <tr key={line.seq} className="border-t border-border/40 align-top" data-testid={`ext-access-audit-row-${line.seq}`}>
                  <td className="whitespace-nowrap py-1.5 pr-3 tabular-nums text-muted-foreground">{new Date(line.ts).toLocaleString()}</td>
                  <td className="py-1.5 pr-3 text-muted-foreground">{t(sourceLabelKey(line.source))}</td>
                  <td className="py-1.5 pr-3 font-mono">{line.capability}</td>
                  <td className="py-1.5 pr-3">{t(auditOutcomeKey(line.outcome))}</td>
                  {/* POO-673 C6: prefer the structured per-locale summary key
                      (C0's `capability.<id>.summary.*` family); `summary` is
                      the server-rendered fallback for old lines without it. */}
                  <td className="py-1.5 text-muted-foreground">
                    {line.summaryKey ? t(line.summaryKey, line.summaryParams) : line.summary}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </SettingsCard>
  )
}

// ============================================
// Page
// ============================================

export default function ExternalAccessSettingsPage() {
  const { t } = useTranslation()
  const controller = useExternalAccess()
  const { requestConfirm, confirmElement } = useConfirmDialog()
  const [busyPairId, setBusyPairId] = useState<string | null>(null)

  const handleRespond = useCallback((pair: PairRecord, allow: boolean) => {
    if (busyPairId !== null) return
    setBusyPairId(pair.pairId)
    void controller.respondPair(pair.pairId, allow).finally(() => setBusyPairId(null))
  }, [busyPairId, controller])

  // AC-C3-3/13: revoke rides the shared ConfirmDialog — 取消/ESC never write;
  // the write itself is controller.revokePair (which closes the online
  // connection server-side, C1).
  const handleRevoke = useCallback((pair: PairRecord) => {
    const spec: ConfirmDialogSpec = {
      testId: 'ext-access-revoke-confirm',
      title: t('externalAccess.pair.revokeConfirmTitle'),
      description: t('externalAccess.pair.revokeConfirmBody', { name: pair.name }),
      confirmLabel: t('externalAccess.pair.revoke'),
      onConfirm: async () => {
        await controller.revokePair(pair.pairId)
      },
    }
    requestConfirm(spec)
  }, [controller, requestConfirm, t])

  const errorBanner = useMemo(() => {
    if (controller.errorKey === null) return null
    return (
      <div className="mb-6 flex items-start justify-between gap-3">
        <div className="flex-1 rounded-xl border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm" data-testid="ext-access-error-banner" role="alert">
          {t(controller.errorKey)}
        </div>
        <Button variant="ghost" size="icon" aria-label={t('common.close')} onClick={controller.clearError}>×</Button>
      </div>
    )
  }, [controller.clearError, controller.errorKey, t])

  return (
    <div className="h-full flex flex-col">
      <PanelHeader title={t('settings.externalAccess.title')} actions={<HeaderMenu route={routes.view.settings('external-access')} />} />
      <div className="flex-1 min-h-0 mask-fade-y">
        <ScrollArea className="h-full">
          <div className="px-5 py-7 max-w-3xl mx-auto">
            <div className="space-y-8" data-testid="ext-access-page">
              {errorBanner}

              {/* ① 总开关 */}
              <SettingsSection title={t('settings.externalAccess.masterToggle')}>
                <SettingsCard>
                  <SettingsRow label={t('settings.externalAccess.masterToggle')} description={t('settings.externalAccess.masterToggleDesc')}>
                    <span data-testid="ext-access-enabled-toggle">
                      <Switch
                        checked={controller.enabled}
                        onCheckedChange={(checked) => { void controller.setEnabled(checked) }}
                      />
                    </span>
                  </SettingsRow>
                </SettingsCard>
              </SettingsSection>

              {/* ② 待确认 */}
              <SettingsSection title={t('settings.externalAccess.section.pending')}>
                {controller.pendingPairs.length === 0 ? (
                  <SettingsCard className="flex flex-col items-center gap-2 px-4 py-8" divided={false}>
                    <p className="text-sm text-muted-foreground" data-testid="ext-access-pending-empty">{t('settings.externalAccess.pending.empty')}</p>
                  </SettingsCard>
                ) : (
                  <SettingsCard divided>
                    {controller.pendingPairs.map(pair => (
                      <PendingPairCard
                        key={pair.pairId}
                        pair={pair}
                        requested={controller.requestedPairEvents[pair.pairId]}
                        busy={controller.acting}
                        onAllow={item => handleRespond(item, true)}
                        onDeny={item => handleRespond(item, false)}
                      />
                    ))}
                  </SettingsCard>
                )}
              </SettingsSection>

              {/* ③ 已授权 */}
              <SettingsSection title={t('settings.externalAccess.section.authorized')}>
                {controller.authorizedPairs.length === 0 ? (
                  <SettingsCard className="flex flex-col items-center gap-2 px-4 py-8" divided={false}>
                    <p className="text-sm text-muted-foreground" data-testid="ext-access-authorized-empty">{t('settings.externalAccess.authorized.empty')}</p>
                  </SettingsCard>
                ) : (
                  <SettingsCard divided>
                    {controller.authorizedPairs.map(pair => (
                      <AuthorizedPairRow
                        key={pair.pairId}
                        pair={pair}
                        busy={controller.acting}
                        onRevoke={handleRevoke}
                      />
                    ))}
                  </SettingsCard>
                )}
              </SettingsSection>

              {/* ④ 高危确认说明 + 审计（路径+复制，无「打开」） */}
              <SettingsSection
                title={t('settings.externalAccess.section.audit')}
                description={t('settings.externalAccess.auditDesc')}
              >
                <AuditBlock lines={controller.auditLines} filePath={controller.auditFilePath} />
              </SettingsSection>

              {/* ⑤ 接入提示（polo pair 一行） */}
              <SettingsSection title={t('settings.externalAccess.section.hint')}>
                <SettingsCard>
                  <SettingsRow label={t('settings.externalAccess.hint.line')} />
                </SettingsCard>
              </SettingsSection>
            </div>
          </div>
        </ScrollArea>
      </div>
      {/* Journey #7 shared confirm host — the revoke double confirmation. */}
      {confirmElement}
    </div>
  )
}

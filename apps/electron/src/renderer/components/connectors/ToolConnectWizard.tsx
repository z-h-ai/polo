/**
 * POO-638 card C — the 应用连接 credential wizard (「连接 {{name}}」).
 *
 * ONE modal owns the whole user-visible chain for a tool seat, over card B's
 * RPC family (connectorsConnectTool / connectorsStartToolOAuth /
 * connectorsCancelToolOAuth — the CONNECT_TOOL payload is the card-B-decided
 * `{ connectorId, fields }`):
 *
 *   credentials (apikey fields | oauth intro | none intro)
 *     ├─ submit/connect ──→ validating ──→ success → linger → close
 *     │                        └─ failure → inline error above the form
 *     └─ oauth start ──→ oauth-waiting (cancellable → cancelToolOAuth)
 *                          ├─ resolve = 授权完成 → validating (评审修订 8)
 *                          ├─ reject 'OAuth flow cancelled' → back, silent
 *                          └─ reject otherwise → inline error (tool_oauth_failed)
 *
 * Failure copy rides the SHARED buckets, never a raw error code: the CHANGED
 * push's lastConnectFailure (reason+detail) picks connector.fail.detail.*
 * first, then the tool reason sentences (toolOauthFailed / authExpired), and
 * the generic wizard sentence as the last resort — the same precedence the
 * failure toast uses, minus the {{name}}-free tool sentences (评审修订 4口径:
 * tool failures surface HERE, inline). The failure arrives as a PUSH that
 * races the RPC rejection, so the copy is read through a ref AND painted by
 * an effect on the push itself — whichever lands first, the bucket sentence
 * wins over the opaque code.
 *
 * Cancel is not a failure: a user cancel surfaces nothing and returns the
 * wizard to its credentials step (the messaging flows' U4-D-2 discipline).
 *
 * 评审修复 (P2-1/P2-2/P2-3): both async continuations (connect + oauth) are
 * generation-guarded — every open starts a NEW session and a settle landing
 * after a close/seat-switch is dropped, so a cancelled→re-opened wizard never
 * inherits the stale session's phase or copy. Leaving oauth-waiting by ANY
 * path (not just the button) cancels the flow Main-side, and a cancel THIS
 * session initiated silences the settle regardless of the reject's copy (the
 * literal match stays only the backstop for a flow-side cancel).
 */

import * as React from 'react'
import { Check } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Spinner } from '@polo-ai/ui'
import {
  clientWorkbenchButtonClassName,
  clientWorkbenchDialogClassName,
  clientWorkbenchOverlayClassName,
  clientWorkbenchPrimaryClassName,
} from '@/components/ui/client-workbench'
import type { ToolConnectorPackage } from '@polo-ai/shared/connectors'
import { DETAIL_KEY_SUFFIX, type ToolConnectFailure } from '@/hooks/useConnectors'

/** How long the success state lingers before the wizard auto-closes. */
const CONNECTED_LINGER_MS = 1_200

/** The message a USER cancel rejects with (card B's PoloOAuth contract) —
 * never rendered as an error. */
const OAUTH_CANCELLED_MESSAGE = 'OAuth flow cancelled'

interface ToolConnectWizardProps {
  open: boolean
  /** The seat being connected; null renders nothing. */
  pkg: ToolConnectorPackage | null
  /**
   * The scope's last tool-connect failure (the CHANGED push). The wizard
   * only reads the entry whose connectorId matches its own package, so a
   * failure of ANOTHER seat never paints here.
   */
  failure: ToolConnectFailure | null
  onOpenChange: (open: boolean) => void
}

type Phase = 'credentials' | 'oauth-waiting' | 'validating' | 'success'

/** The inline error sentence: shared detail bucket first, then the two tool
 * reason sentences, then the generic wizard sentence. Every branch is an
 * existing manifest key (卡 C 只消费不发明键). */
function wizardErrorCopy(failure: ToolConnectFailure | null, pkgName: string, t: (key: string, values?: Record<string, unknown>) => string): string {
  if (failure?.detail) {
    const suffix = DETAIL_KEY_SUFFIX[failure.detail]
    if (suffix) return t(`connector.fail.detail.${suffix}`, { name: pkgName })
  }
  if (failure?.reason === 'tool_oauth_failed') return t('connector.fail.reason.toolOauthFailed')
  if (failure?.reason === 'auth_expired') return t('connector.fail.reason.authExpired')
  return t('connector.tool.wizard.failed')
}

export function ToolConnectWizard({ open, pkg, failure, onOpenChange }: ToolConnectWizardProps) {
  const { t } = useTranslation()
  const [phase, setPhase] = React.useState<Phase>('credentials')
  const [values, setValues] = React.useState<Record<string, string>>({})
  const [errorText, setErrorText] = React.useState<string | null>(null)

  const connectorId = pkg?.id
  const auth = pkg?.auth

  // The failure push races the RPC rejection — always read the LATEST
  // failure, never a render-captured closure.
  const failureRef = React.useRef<ToolConnectFailure | null>(null)
  failureRef.current = failure

  // Every open/close (or seat switch) starts a NEW session: the machine
  // resets — closing RESETS too, so a later re-open never paints one stale
  // frame of the previous session's phase (e.g. its success box); a re-open
  // into a seat whose connect RPC is still in flight stays on the
  // credentials step, the card/push re-syncs the outcome
  // (WechatConnectModal discipline) — AND the generation ticks, so an async
  // continuation of a PREVIOUS session (评审修复 P2-1: its connect/oauth
  // settle landing after the close) drops its outcome instead of rewriting
  // the new session's phase. The cancel intent is a per-session fact and
  // resets with it.
  const openGenerationRef = React.useRef(0)
  const cancelIntentRef = React.useRef(false)
  React.useEffect(() => {
    openGenerationRef.current += 1
    cancelIntentRef.current = false
    setPhase('credentials')
    setValues({})
    setErrorText(null)
  }, [open, connectorId])

  // The push is the primary error channel: whenever a failure for THIS seat
  // lands while the wizard holds it, paint its bucket sentence at once (the
  // RPC rejection that follows only settles the phase back to credentials).
  React.useEffect(() => {
    if (!open || !failure || !connectorId || !pkg) return
    if (failure.connectorId !== connectorId) return
    setErrorText(wizardErrorCopy(failure, t(pkg.nameKey), t))
  }, [open, failure, connectorId, pkg, t])

  // Success lingers briefly so the green state registers, then closes.
  React.useEffect(() => {
    if (!open || phase !== 'success') return
    const timer = window.setTimeout(() => onOpenChange(false), CONNECTED_LINGER_MS)
    return () => window.clearTimeout(timer)
  }, [open, phase, onOpenChange])

  // 评审修复 P2-2: leaving the oauth-waiting step by ANY path — the wizard's
  // own cancel button, a close, a seat/scope switch (open or connectorId
  // flips) or a full unmount (⌘W) — must cancel the in-flight OAuth
  // Main-side, or the main process keeps an orphan browser page until its
  // watchdog fires a surprise toast. The mirror ref (plain render-body
  // assignment, refreshed before effects rerun) dodges the cleanup effect's
  // stale closure; the button path simply double-sends — cancelToolOAuth is
  // idempotent (card B).
  const oauthWaitingRef = React.useRef(false)
  oauthWaitingRef.current = phase === 'oauth-waiting'
  React.useEffect(() => {
    return () => {
      if (!oauthWaitingRef.current || !connectorId) return
      void window.electronAPI.connectorsCancelToolOAuth(connectorId).catch(() => {})
    }
  }, [open, connectorId])

  if (!open || !pkg || !auth) return null

  const pkgName = t(pkg.nameKey)

  /** The connect RPC: resolve → success, reject → inline error (the CHANGED
   * push failure names the honest bucket; the opaque code never renders).
   * The continuation is generation-guarded (评审修复 P2-1): a settle landing
   * after a close/seat-switch belongs to a STALE session and is dropped —
   * the push/store re-sync the truth. */
  const runConnect = async (): Promise<void> => {
    const generation = openGenerationRef.current
    setPhase('validating')
    try {
      const row = await window.electronAPI.connectorsConnectTool({
        connectorId: pkg.id,
        ...(auth.kind === 'apikey' ? { fields: values } : {}),
      })
      if (generation !== openGenerationRef.current) return
      // 连接成功才写行 (card B) — a resolved call means the row is connected.
      if (!row) throw new Error('CONNECTORS_TOOL_CONNECT_FAILED')
      setPhase('success')
    } catch {
      if (generation !== openGenerationRef.current) return
      setErrorText(wizardErrorCopy(failureRef.current, pkgName, t))
      setPhase('credentials')
    }
  }

  const handleSubmit = (): void => {
    if (auth.kind === 'oauth') return // oauth starts through its own step
    setErrorText(null)
    void runConnect()
  }

  /** The oauth sub-flow: waiting step is cancellable (cancelToolOAuth), the
   * promise settles the step exactly per card B's semantics (评审修订 8).
   * Generation-guarded like runConnect (评审修复 P2-1). */
  const handleOAuthStart = (): void => {
    setErrorText(null)
    setPhase('oauth-waiting')
    const generation = openGenerationRef.current
    void (async () => {
      try {
        await window.electronAPI.connectorsStartToolOAuth(pkg.id)
        if (generation !== openGenerationRef.current) return
        // resolve = 授权完成 → the validation step (connectTool consumes the
        // token handoff Main-side).
        await runConnect()
      } catch (error) {
        if (generation !== openGenerationRef.current) return
        const message = error instanceof Error ? error.message : String(error)
        // 评审修复 P2-3: a cancel THIS session recorded (its own 取消 button)
        // is the primary criterion — whatever the torn-down flow rejects
        // with, the settle is a cancel and surfaces nothing. The literal
        // match stays only the backstop for a flow-side cancel whose copy
        // may drift (card B's PoloOAuth contract today).
        if (cancelIntentRef.current || message === OAUTH_CANCELLED_MESSAGE) {
          // A user cancel is not a failure — back to the credentials step,
          // nothing surfaced (U4-D-2 discipline).
          setPhase('credentials')
          return
        }
        setErrorText(wizardErrorCopy(failureRef.current, pkgName, t))
        setPhase('credentials')
      }
    })()
  }

  const handleCancel = (): void => {
    // Closing during the oauth wait cancels the in-flight flow Main-side
    // (best-effort) so no orphan browser/flow outlives the modal — and
    // records the intent: whatever the torn-down flow rejects with after
    // this, the session treats the settle as a cancel (零文案; the catch's
    // literal match is only the backstop).
    if (phase === 'oauth-waiting') {
      cancelIntentRef.current = true
      void window.electronAPI.connectorsCancelToolOAuth(pkg.id).catch(() => {})
    }
    onOpenChange(false)
  }

  const requiredMissing = auth.kind === 'apikey'
    && auth.fields.some(field => field.required && (values[field.id]?.trim() ?? '') === '')
  const busy = phase === 'validating' || phase === 'oauth-waiting'

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) handleCancel() }}>
      <DialogContent
        data-testid="tool-connect-wizard"
        data-tool-connector-id={pkg.id}
        overlayClassName={clientWorkbenchOverlayClassName}
        className={`${clientWorkbenchDialogClassName} w-[calc(100%-40px)] max-w-[360px] sm:max-w-[360px]`}
      >
        <DialogHeader>
          <DialogTitle>{t('connector.tool.wizard.title', { name: pkgName })}</DialogTitle>
          <DialogDescription>{t('connector.tool.wizard.intro', { name: pkgName })}</DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-[12px] px-[20px] pb-[20px]">
          {errorText && phase !== 'success' && (
            <div
              data-testid="tool-wizard-error"
              className="rounded-md border border-destructive/30 bg-destructive/10 p-[10px] text-[13px] leading-[1.5] text-destructive"
            >
              {errorText}
            </div>
          )}

          {phase === 'credentials' && auth.kind === 'apikey' && (
            <div className="flex flex-col gap-[10px]">
              {auth.fields.map(field => (
                <label key={field.id} className="flex flex-col gap-[4px]">
                  <span className="text-[13px] font-medium leading-[1.4] text-foreground">
                    {t(field.labelKey)}
                  </span>
                  <Input
                    data-testid={`tool-wizard-field-${field.id}`}
                    type={field.secret ? 'password' : 'text'}
                    autoComplete="off"
                    placeholder={t(field.placeholderKey)}
                    value={values[field.id] ?? ''}
                    onChange={event => setValues(current => ({ ...current, [field.id]: event.target.value }))}
                  />
                </label>
              ))}
              <p className="m-0 text-[12px] leading-[1.5] text-muted-foreground">
                {t('connector.tool.wizard.keyHelp')}
              </p>
            </div>
          )}

          {phase === 'oauth-waiting' && (
            <div data-testid="tool-wizard-oauth-waiting" className="flex items-center gap-[8px] py-[8px] text-[14px] text-muted-foreground">
              <Spinner className="text-[16px]" />
              <span>{t('connector.tool.wizard.oauth.waiting', { name: pkgName })}</span>
            </div>
          )}

          {phase === 'validating' && (
            <div data-testid="tool-wizard-validating" className="flex items-center gap-[8px] py-[8px] text-[14px] text-muted-foreground">
              <Spinner className="text-[16px]" />
              <span>{t('connector.tool.wizard.validating')}</span>
            </div>
          )}

          {phase === 'success' && (
            <div data-testid="tool-wizard-success" className="flex items-center gap-[8px] py-[8px] text-[14px] text-success-text">
              <Check className="size-[14px]" strokeWidth={2} />
              <span>{t('connector.tool.wizard.success', { name: pkgName })}</span>
            </div>
          )}

          <div className="mt-[4px] flex items-center justify-end gap-[8px]">
            <Button
              type="button"
              data-testid="tool-wizard-cancel"
              className={clientWorkbenchButtonClassName}
              onClick={handleCancel}
              disabled={phase === 'validating'}
            >
              {t('connector.tool.wizard.cancel')}
            </Button>
            {phase === 'credentials' && auth.kind === 'oauth' && (
              <Button
                type="button"
                data-testid="tool-wizard-oauth-start"
                className={clientWorkbenchPrimaryClassName}
                onClick={handleOAuthStart}
              >
                {t('connector.tool.wizard.oauth.start', { name: pkgName })}
              </Button>
            )}
            {phase === 'credentials' && auth.kind !== 'oauth' && (
              <Button
                type="button"
                data-testid="tool-wizard-submit"
                className={clientWorkbenchPrimaryClassName}
                onClick={handleSubmit}
                disabled={requiredMissing || busy}
              >
                {t('connector.tool.wizard.connect')}
              </Button>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}

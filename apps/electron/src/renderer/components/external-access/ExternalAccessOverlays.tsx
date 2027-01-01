/**
 * ExternalAccessOverlays (POO-670 C3) — the AppShell-mounted host for the two
 * global confirmation overlays.
 *
 * The main process pushes `extAccess:pairRequested` / `extAccess:confirmRequested`
 * to ALL windows; every window renders the same card (AC-C3-10's two-window
 * case). The FIRST window to answer rides `extAccess:pairRespond` /
 * `extAccess:confirmRespond`; the server settles the request once and pushes
 * `pairResolved` / `confirmResolved` back to all, so every window — the actor
 * included — drops the matching entry and the overlay self-closes. The
 * per-host `responded` sets make the answer idempotent (exactly one respond
 * per id even if the resolved push races a click; a FAILED respond releases
 * the guard so the user can retry while the card is up).
 *
 * Intentionally NOT dismissible by ESC/outside click: the card is the
 * confirmation surface for an external caller's request, and it always has a
 * terminal path (the user's answer, the resolved push, or the countdown's
 * expired face with a close button). There is deliberately NO「始终允许」—
 * every high-risk ask is answered individually (patch 30).
 *
 * The zero-visible-window presenter (summon the main window, THEN push) is
 * the main process's Electron presenter (C1); this host only ever renders
 * what the push delivers, in whichever window receives it.
 */

import { useCallback, useEffect, useRef } from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import { useTranslation } from 'react-i18next'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Info_Badge } from '@/components/info/Info_Badge'
import type { CapabilityConfirmRequest, PairRequestedEvent } from '@polo-ai/shared/protocol'
import {
  extAccessPendingConfirmsAtom,
  extAccessPendingPairsAtom,
} from '@/atoms/external-access'
import { formatRemaining, remainingMs, useNowTick } from '@/hooks/useExternalAccess'
import { sourceLabelKey } from '@/components/external-access/labels'

// ============================================
// C7-D2: defensive queue-head watchdog
// ============================================

/**
 * Grace past a card's expiresAt before a STALLED queue head is evicted
 * locally. The normal exits are the user's answer and the server's
 * confirmResolved/pairResolved push (also fired on the 120s timeout
 * settlement). If that push is lost or minutes late (transport stall — the
 * C7 acceptance D2 window), the expired head used to sit in slot 0 until a
 * human clicked 关闭, and the FIFO queue head-blocked every later card
 * (minute-scale delayed renders / non-renders that only recovered when
 * pushes resumed). The watchdog is the local self-heal: one card kind at a
 * time, the head whose deadline passed + this grace is dropped the same way
 * the expired face's close button does (local drop, no respond write — the
 * server settles on its own and a late resolved push is a no-op by id).
 * The grace covers main↔renderer clock skew and push transit time; on the
 * healthy path the resolved push always wins.
 */
const HEAD_STALL_GRACE_MS = 10_000

// ============================================
// Pairing-request overlay
// ============================================

function ExtAccessPairOverlay({ event, onAnswer, onDismiss }: {
  event: PairRequestedEvent
  onAnswer: (pairId: string, allow: boolean) => void
  /** Local drop (expired face only) — never writes. */
  onDismiss: (pairId: string) => void
}) {
  const { t } = useTranslation()
  const now = useNowTick(true)
  const remaining = remainingMs(event.expiresAt, now)
  const expired = remaining !== null && remaining <= 0

  return (
    <Dialog open onOpenChange={() => { /* modal: no ESC/outside dismissal — see header */ }}>
      <DialogContent
        className="max-w-md"
        data-testid="ext-access-pair-overlay"
        onInteractOutside={(event) => event.preventDefault()}
        onEscapeKeyDown={(event) => event.preventDefault()}
      >
        <DialogHeader>
          <DialogTitle>{t('externalAccess.pair.title')}</DialogTitle>
          <DialogDescription>{t('externalAccess.pair.body')}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-1.5 text-sm">
          <div className="flex items-center justify-between gap-3">
            <span className="text-muted-foreground">{t('externalAccess.pair.field.name')}</span>
            <span className="min-w-0 truncate font-medium" data-testid="ext-access-pair-name">{event.name}</span>
          </div>
          <div className="flex items-center justify-between gap-3">
            <span className="text-muted-foreground">{t('externalAccess.pair.field.pid')}</span>
            <span className="font-mono">{event.pid}</span>
          </div>
          <div className="flex items-center justify-between gap-3">
            <span className="text-muted-foreground">{t('externalAccess.pair.field.cliVersion')}</span>
            <span className="font-mono">{event.cliVersion}</span>
          </div>
        </div>
        <p className="text-xs text-muted-foreground">{t('externalAccess.pair.selfReported')}</p>
        <DialogFooter>
          {expired ? (
            <>
              <Info_Badge color="muted">{t('externalAccess.pair.expired')}</Info_Badge>
              <Button variant="outline" data-testid="ext-access-pair-dismiss" onClick={() => onDismiss(event.pairId)}>
                {t('common.close')}
              </Button>
            </>
          ) : (
            <>
              {remaining !== null && (
                <span className="mr-auto self-center text-xs tabular-nums text-muted-foreground" data-testid="ext-access-pair-countdown">
                  {t('externalAccess.pair.expiresIn', { time: formatRemaining(remaining) })}
                </span>
              )}
              <Button variant="ghost" data-testid="ext-access-pair-deny" onClick={() => onAnswer(event.pairId, false)}>
                {t('externalAccess.pair.deny')}
              </Button>
              <Button data-testid="ext-access-pair-approve" onClick={() => onAnswer(event.pairId, true)}>
                {t('externalAccess.pair.allow')}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// ============================================
// High-risk confirmation overlay
// ============================================

function ExtAccessConfirmOverlay({ request, onAnswer, onDismiss }: {
  request: CapabilityConfirmRequest
  onAnswer: (requestId: string, allow: boolean) => void
  /** Local drop (expired face only) — never writes. */
  onDismiss: (requestId: string) => void
}) {
  const { t } = useTranslation()
  const now = useNowTick(true)
  const remaining = remainingMs(request.expiresAt, now)
  const expired = remaining !== null && remaining <= 0

  return (
    <Dialog open onOpenChange={() => { /* modal: no ESC/outside dismissal — see header */ }}>
      <DialogContent
        className="max-w-md"
        data-testid="ext-access-confirm-overlay"
        onInteractOutside={(event) => event.preventDefault()}
        onEscapeKeyDown={(event) => event.preventDefault()}
      >
        <DialogHeader>
          <DialogTitle>{t('externalAccess.confirm.title')}</DialogTitle>
          <DialogDescription>{t('externalAccess.confirm.body')}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-1.5 text-sm">
          <div className="flex items-start justify-between gap-3">
            {/* The capability title rides the manifest's titleKey; the 34
                capability.<id>.* keys are pinned per-language by C0's CI. */}
            <span className="shrink-0 text-muted-foreground">{t('externalAccess.confirm.field.capability')}</span>
            <span className="min-w-0 text-right font-medium" data-testid="ext-access-confirm-title">{t(request.titleKey)}</span>
          </div>
          <div className="flex items-start justify-between gap-3">
            <span className="shrink-0 text-muted-foreground">{t('externalAccess.confirm.field.summary')}</span>
            {/* POO-673 C6: the structured summary key resolves per locale when
                present (C0's seven-locale `capability.<id>.summary.*` family);
                `summary` stays the server-rendered fallback for old payloads. */}
            <span className="min-w-0 text-right break-words text-muted-foreground" data-testid="ext-access-confirm-summary">
              {request.summaryKey ? t(request.summaryKey, request.summaryParams) : request.summary}
            </span>
          </div>
          <div className="flex items-center justify-between gap-3">
            <span className="text-muted-foreground">{t('externalAccess.confirm.field.source')}</span>
            <span data-testid="ext-access-confirm-source">{t(sourceLabelKey(request.source))}</span>
          </div>
          {request.pairName && (
            <div className="flex items-center justify-between gap-3">
              <span className="text-muted-foreground">{t('externalAccess.confirm.field.pair')}</span>
              <span className="min-w-0 truncate">{request.pairName}</span>
            </div>
          )}
        </div>
        <DialogFooter>
          {expired ? (
            <>
              <Info_Badge color="muted">{t('externalAccess.confirm.expired')}</Info_Badge>
              <Button variant="outline" data-testid="ext-access-confirm-dismiss" onClick={() => onDismiss(request.requestId)}>
                {t('common.close')}
              </Button>
            </>
          ) : (
            <>
              {remaining !== null && (
                <span className="mr-auto self-center text-xs tabular-nums text-muted-foreground" data-testid="ext-access-confirm-countdown">
                  {t('externalAccess.confirm.expiresIn', { time: formatRemaining(remaining) })}
                </span>
              )}
              <Button variant="ghost" data-testid="ext-access-confirm-deny" onClick={() => onAnswer(request.requestId, false)}>
                {t('externalAccess.confirm.deny')}
              </Button>
              <Button data-testid="ext-access-confirm-allow" onClick={() => onAnswer(request.requestId, true)}>
                {t('externalAccess.confirm.allow')}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// ============================================
// Host — mounted once in AppShell
// ============================================

export function ExternalAccessOverlays() {
  const pendingPairs = useAtomValue(extAccessPendingPairsAtom)
  const pendingConfirms = useAtomValue(extAccessPendingConfirmsAtom)
  const setPairs = useSetAtom(extAccessPendingPairsAtom)
  const setConfirms = useSetAtom(extAccessPendingConfirmsAtom)
  // One answer per id (首个回应生效); per-host lifetime = per-window lifetime.
  const respondedPairsRef = useRef(new Set<string>())
  const respondedConfirmsRef = useRef(new Set<string>())

  useEffect(() => {
    const unsubs = [
      window.electronAPI.onExtAccessPairRequested((event) => {
        setPairs(previous => previous.some(entry => entry.pairId === event.pairId) ? previous : [...previous, event])
      }),
      window.electronAPI.onExtAccessPairResolved((event) => {
        // The settle is terminal — mark answered and drop everywhere (the
        // answering window included; its own removal below is a subset).
        respondedPairsRef.current.add(event.pairId)
        setPairs(previous => previous.filter(entry => entry.pairId !== event.pairId))
      }),
      window.electronAPI.onExtAccessConfirmRequested((request) => {
        setConfirms(previous => previous.some(entry => entry.requestId === request.requestId) ? previous : [...previous, request])
      }),
      window.electronAPI.onExtAccessConfirmResolved((event) => {
        respondedConfirmsRef.current.add(event.requestId)
        setConfirms(previous => previous.filter(entry => entry.requestId !== event.requestId))
      }),
    ]
    return () => { for (const unsub of unsubs) unsub() }
  }, [setPairs, setConfirms])

  const answerPair = useCallback((pairId: string, allow: boolean) => {
    if (respondedPairsRef.current.has(pairId)) return
    respondedPairsRef.current.add(pairId)
    window.electronAPI.extAccessPairRespond(pairId, allow)
      .then(() => {
        // The actor's card closes NOW; other windows close on the resolved
        // push. The push's own removal makes this idempotent.
        setPairs(previous => previous.filter(entry => entry.pairId !== pairId))
      })
      .catch(() => {
        // The answer never reached the server — release the guard so the
        // still-mounted card can be answered again.
        respondedPairsRef.current.delete(pairId)
      })
  }, [setPairs])

  const dismissPair = useCallback((pairId: string) => {
    // Expired-face close: local drop only — no respond call, the server
    // settles the request on its own (expired) and the push is a no-op here.
    respondedPairsRef.current.add(pairId)
    setPairs(previous => previous.filter(entry => entry.pairId !== pairId))
  }, [setPairs])

  const answerConfirm = useCallback((requestId: string, allow: boolean) => {
    if (respondedConfirmsRef.current.has(requestId)) return
    respondedConfirmsRef.current.add(requestId)
    window.electronAPI.extAccessConfirmRespond(requestId, allow)
      .then(() => {
        setConfirms(previous => previous.filter(entry => entry.requestId !== requestId))
      })
      .catch(() => {
        respondedConfirmsRef.current.delete(requestId)
      })
  }, [setConfirms])

  const dismissConfirm = useCallback((requestId: string) => {
    respondedConfirmsRef.current.add(requestId)
    setConfirms(previous => previous.filter(entry => entry.requestId !== requestId))
  }, [setConfirms])

  // C7-D2 watchdog (confirms): the queue head must never block past its own
  // deadline. Schedules one timer for the CURRENT head; re-runs when the
  // queue changes (new head → new timer). Fires only if the same entry is
  // STILL the head past expiresAt + grace — a healthy resolved push (or the
  // user's answer) removes it first and the timer is torn down by cleanup.
  useEffect(() => {
    const head = pendingConfirms[0]
    if (!head) return
    const deadline = Date.parse(head.expiresAt)
    if (Number.isNaN(deadline)) return
    const timer = setTimeout(() => {
      console.warn('[ext-access] confirm queue head stalled past expiresAt+grace — evicting locally', {
        requestId: head.requestId,
        capabilityId: head.capabilityId,
        expiresAt: head.expiresAt,
      })
      setConfirms(previous => previous.some(entry => entry.requestId === head.requestId)
        ? previous.filter(entry => entry.requestId !== head.requestId)
        : previous)
    }, Math.max(deadline + HEAD_STALL_GRACE_MS - Date.now(), 0))
    return () => clearTimeout(timer)
  }, [pendingConfirms, setConfirms])

  // C7-D2 watchdog (pairs): same head-blocking shape on the pairing queue.
  useEffect(() => {
    const head = pendingPairs[0]
    if (!head) return
    const deadline = Date.parse(head.expiresAt)
    if (Number.isNaN(deadline)) return
    const timer = setTimeout(() => {
      console.warn('[ext-access] pair queue head stalled past expiresAt+grace — evicting locally', {
        pairId: head.pairId,
        expiresAt: head.expiresAt,
      })
      setPairs(previous => previous.some(entry => entry.pairId === head.pairId)
        ? previous.filter(entry => entry.pairId !== head.pairId)
        : previous)
    }, Math.max(deadline + HEAD_STALL_GRACE_MS - Date.now(), 0))
    return () => clearTimeout(timer)
  }, [pendingPairs, setPairs])

  // One card at a time per kind — FIFO by push arrival.
  const pair = pendingPairs[0]
  const confirm = pendingConfirms[0]

  return (
    <>
      {pair && (
        <ExtAccessPairOverlay event={pair} onAnswer={answerPair} onDismiss={dismissPair} />
      )}
      {confirm && (
        <ExtAccessConfirmOverlay request={confirm} onAnswer={answerConfirm} onDismiss={dismissConfirm} />
      )}
    </>
  )
}

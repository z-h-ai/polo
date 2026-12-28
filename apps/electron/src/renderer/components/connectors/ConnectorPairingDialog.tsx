/**
 * POO-578 U7 — the connector pairing-code dialog (界面定案 2026-12-28).
 *
 * 居中弹窗（the workbench modal discipline: real Dialog family + product-face
 * shell, 360px): the「最后一步」title, the six-digit code in three-digit
 * groups (mono, tabular-nums — a copied number must stay aligned), the
 * primary「复制配对码」button (label flips to「已复制」for a brief
 * confirmation window, reset when the code rotates), the「稍后再发」secondary
 * (shown in BOTH states — the unavailable one still needs a way out), and the
 * shell's own top-right ×. No digits are EVER fabricated: while the code is
 * unavailable (null — failed/expired fetch) the dialog states that plainly
 * instead; the HOST re-fetches on its own cadence. The close/「稍后再发」only
 * hides the dialog; the host's amber card button is the way back. Copy rides
 * navigator.clipboard — the file's content never leaves the device.
 */

import * as React from 'react'
import { ClipboardCopy } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { clientWorkbenchDialogClassName, clientWorkbenchOverlayClassName } from '@/components/ui/client-workbench'

/** How long the copy button keeps its「已复制」confirmation label. */
const COPIED_RESET_MS = 2_000

interface ConnectorPairingDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The connector's display name — the description sentence interpolates it. */
  connectorName: string
  /** The six-digit code; null while unavailable (the honest unavailable line shows). */
  code: string | null
}

/** Six digits, three per group (246810 → 246 810); longer codes still group. */
function groupDigits(code: string): string {
  return code.replace(/(\d{3})(?=\d)/g, '$1 ')
}

export function ConnectorPairingDialog({ open, onOpenChange, connectorName, code }: ConnectorPairingDialogProps) {
  const { t } = useTranslation()
  const [copied, setCopied] = React.useState(false)

  // The confirmation window restarts with the CODE — a rotation (expiry
  // refresh) must not leave a stale「已复制」against digits nobody copied.
  React.useEffect(() => {
    setCopied(false)
  }, [code])

  React.useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), COPIED_RESET_MS)
    return () => clearTimeout(timer)
  }, [copied])

  const handleCopy = async (): Promise<void> => {
    if (!code) return
    try {
      await navigator.clipboard.writeText(code)
      setCopied(true)
    } catch {
      // Clipboard unavailable (permissions) — the button keeps its label.
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-testid="connector-pairing-dialog"
        overlayClassName={clientWorkbenchOverlayClassName}
        className={`${clientWorkbenchDialogClassName} w-[calc(100%-40px)] max-w-[360px] sm:max-w-[360px]`}
      >
        <DialogHeader>
          <DialogTitle>{t('connector.pair.title')}</DialogTitle>
          <DialogDescription>{t('connector.pair.description', { name: connectorName })}</DialogDescription>
        </DialogHeader>
        {code ? (
          <>
            <div
              data-testid="connector-pairing-code"
              className="flex items-center justify-center rounded-lg border border-border bg-surface px-[12px] py-[12px]"
            >
              <span className="font-mono text-[28px] font-semibold leading-[1.2] tracking-[0.08em] text-foreground [font-variant-numeric:tabular-nums]">
                {groupDigits(code)}
              </span>
            </div>
            <div className="flex flex-col items-stretch gap-[8px]">
              <button
                type="button"
                data-testid="connector-pairing-copy"
                className="inline-flex items-center justify-center gap-[6px] rounded-full bg-accent px-[20px] py-[8px] text-[13px] font-medium leading-[1.4] text-accent-foreground outline-none transition-opacity duration-150 hover:opacity-90 focus-visible:outline-[3px] focus-visible:outline-[color-mix(in_srgb,var(--accent)_24%,transparent)] focus-visible:outline-offset-[2px]"
                onClick={() => void handleCopy()}
              >
                <ClipboardCopy className="size-[14px]" strokeWidth={1.5} />
                {copied ? t('connector.pair.copied') : t('connector.pair.copy')}
              </button>
              <button
                type="button"
                data-testid="connector-pairing-later"
                className="inline-flex items-center justify-center rounded-full border border-border bg-transparent px-[20px] py-[7px] text-[13px] font-medium leading-[1.4] text-foreground outline-none transition-colors duration-150 hover:border-accent hover:text-accent focus-visible:outline-[3px] focus-visible:outline-[color-mix(in_srgb,var(--accent)_24%,transparent)] focus-visible:outline-offset-[2px]"
                onClick={() => onOpenChange(false)}
              >
                {t('connector.pair.later')}
              </button>
            </div>
          </>
        ) : (
          <>
            <p
              data-testid="connector-pairing-unavailable"
              className="m-0 py-[8px] text-center text-[13px] leading-[1.5] text-muted-foreground"
            >
              {t('connector.pair.unavailable')}
            </p>
            <div className="flex flex-col items-stretch">
              <button
                type="button"
                data-testid="connector-pairing-later"
                className="inline-flex items-center justify-center rounded-full border border-border bg-transparent px-[20px] py-[7px] text-[13px] font-medium leading-[1.4] text-foreground outline-none transition-colors duration-150 hover:border-accent hover:text-accent focus-visible:outline-[3px] focus-visible:outline-[color-mix(in_srgb,var(--accent)_24%,transparent)] focus-visible:outline-offset-[2px]"
                onClick={() => onOpenChange(false)}
              >
                {t('connector.pair.later')}
              </button>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}

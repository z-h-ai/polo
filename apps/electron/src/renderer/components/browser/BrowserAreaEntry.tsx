/**
 * POO-265 U4a — Spec D5: the conversation-header browser entry, three states
 * (mirror-driven, host-agnostic):
 * - `hidden`: the conversation has no browser area → render NOTHING (no
 *   button, no shortcut affordance).
 * - `toggle`: ≥1 tab → the panel button toggling expand/collapse
 *   (`aria-pressed`; POO-368 rule 03: the icon is PanelRight — paired with
 *   the sidebar's own collapse family, no longer the globe). While the pane
 *   is COLLAPSED and the assistant is operating, the button shows the active
 *   look (Spec D8 attention) and reverts when the operation ends.
 * - `popout`: the area lives in a standalone window → the 「在独立窗口中 ·
 *   放回主窗口」 chip (POO-368 rule 02 B wording); narrow layout swaps the
 *   label to 「在独立窗口中 · 显示」 (U6 wires return / focus).
 */

import { useId } from 'react'
import { useTranslation } from 'react-i18next'
import { ExternalLink, PanelRight } from 'lucide-react'
import { PanelHeaderCenterButton } from '@/components/ui/PanelHeaderCenterButton'
import { cn } from '@/lib/utils'

export type BrowserAreaEntryState = 'hidden' | 'toggle' | 'popout'

export type BrowserAreaEntryHost = 'sidebar' | 'popout'

/** Pure three-state derivation (Spec D5) — exported for tests. */
export function deriveEntryState(input: {
  hasArea: boolean
  popout?: boolean | null
}): BrowserAreaEntryState {
  if (!input.hasArea) return 'hidden'
  if (input.popout) return 'popout'
  return 'toggle'
}

export interface BrowserAreaEntryProps {
  /** The conversation's area exists (≥1 tab). */
  hasArea: boolean
  /** Right pane collapsed (tabs stay alive). */
  collapsed?: boolean
  /** U2 mirror `popout` (U6 fills it; always null until then). */
  popout?: boolean | null
  /**
   * The assistant is OPERATING this round (Spec D8 attention): the collapsed
   * globe shows the active look and a visually-hidden status line, and it
   * reverts when the operation ends. Callers pass the OPERATING predicate
   * (`agentControlOperating(control)`) — NOT `agentControlEngaged` (U4a r1
   * M4: a taken-over / stopped round is not "operating"). The accessible
   * NAME stays the action — 「打开右侧栏 / 收起右侧栏」 (U4a r1 m7; POO-368
   * rule 03 wording) — the state text is extra description, never a
   * replacement.
   */
  agentControlActive?: boolean
  /** Narrow layout (<768px): the chip becomes 「在独立窗口中 · 显示」. */
  narrow?: boolean
  host?: BrowserAreaEntryHost
  /** Expand / collapse the pane (Spec D5). */
  onToggle: () => void
  /** 「收回」— return the area from the standalone window (U6 wires). */
  onReturn: () => void
  /** Narrow chip click — focus the standalone window (U6 wires). */
  onFocusPopout: () => void
}

export function BrowserAreaEntry({
  hasArea,
  collapsed = false,
  popout = null,
  agentControlActive = false,
  narrow = false,
  host = 'sidebar',
  onToggle,
  onReturn,
  onFocusPopout,
}: BrowserAreaEntryProps) {
  const { t } = useTranslation()
  const stateDescriptionId = useId()
  const state = deriveEntryState({ hasArea, popout })

  if (state === 'hidden') return null

  if (state === 'popout') {
    const label = narrow
      ? t('browserArea.entry.popoutShow')
      : t('browserArea.entry.popoutReturn')
    return (
      <button
        type="button"
        data-testid="browser-area-entry-popout"
        data-host={host}
        aria-label={label}
        title={label}
        onClick={narrow ? onFocusPopout : onReturn}
        className={cn(
          'flex h-7 items-center gap-1 rounded-full border border-border/60 px-2',
          'text-[12px] text-muted-foreground transition-colors',
          'hover:text-foreground hover:bg-foreground/[0.04]',
          'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
        )}
      >
        <ExternalLink className="size-3.5" aria-hidden="true" />
        <span className="max-w-[180px] truncate">{label}</span>
      </button>
    )
  }

  const expanded = !collapsed
  const agentLook = !expanded && agentControlActive
  const name = expanded ? t('browserArea.entry.collapse') : t('browserArea.entry.open')
  // POO-323: the toggle button is the SAME icon button as the conversation
  // header's 「文件 / 事实」 (PanelHeaderCenterButton / .panel-header-btn) —
  // one geometry (p-1.5 rounded-[6px]), one hover/active vocabulary — so
  // opening the right sidebar (or anything else in that row) can never make
  // the two drift apart.
  return (
    <PanelHeaderCenterButton
      type="button"
      data-testid="browser-area-entry-toggle"
      data-host={host}
      aria-pressed={expanded}
      // The accessible name stays the ACTION (open / collapse, U4a r1 m7) —
      // the operating state rides along as visually hidden description.
      aria-label={name}
      // r2 R8: expose the state line to AT via aria-describedby, not just as
      // adjacent sr-only text.
      aria-describedby={agentLook ? stateDescriptionId : undefined}
      title={name}
      onClick={onToggle}
      icon={
        <>
          {/* POO-368 rule 03 (Q3): the entry pairs with the sidebar's own
              collapse icon (PanelRight family) instead of the old globe. */}
          <PanelRight className="size-4" aria-hidden="true" />
          {agentLook && (
            <span id={stateDescriptionId} className="sr-only">{t('browserArea.entry.agentActive')}</span>
          )}
        </>
      }
      className={cn(
        expanded && 'text-foreground bg-foreground/[0.06]',
        agentLook && 'text-primary bg-primary/15',
      )}
    />
  )
}

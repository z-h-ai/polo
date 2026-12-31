/**
 * POO-638 card C — one 应用连接 (tool connector) market card.
 *
 * A PARALLEL card to ConnectCard (the messaging four-bundle card is closed —
 * its props are ConnectorPackage and its DOM/e2e contract — this component
 * never touches it). Deliberately its OWN attributes: the root carries
 * `data-tool-connector-id` (NOT data-connector-id, which the messaging e2e
 * enumerates for its exactly-4-cards assertion and the focus selector) and
 * the `tool-connector-card-` testid prefix.
 *
 * Card copy is package-declared:
 * - the hint line under the tagline is ENDPOINT-SHAPED: http seats explain
 *   what Polo can do once connected (connector.tool.card.dataHint), stdio
 *   seats honestly say session support is not here yet
 *   (connector.tool.card.chatComingSoon — POO-635 card D owns the wiring);
 * - non-official seats carry the package's source note (sourceNoteKey);
 * - the idle action opens the credential wizard (auth.kind decides WHAT the
 *   wizard shows, not the card); connected shows the green pill with the
 *   hover-revealed disconnect, mirroring the messaging card's rhythm — the
 *   button only ASKS: the host owns the confirm dialog.
 */

import {
  BookOpen,
  Building,
  Building2,
  Check,
  ClipboardList,
  Database,
  FileText,
  Files,
  Github,
  Heart,
  Library,
  Mail,
  MapPin,
  Megaphone,
  PenLine,
  Search,
  Workflow,
  Wrench,
  type LucideIcon,
} from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { ToolConnectorIconId, ToolConnectorPackage } from '@polo-ai/shared/connectors'

/** The package icon id → the lucide glyph; 'tool-generic' (or anything
 * unknown) falls back to the generic wrench. */
const TOOL_ICON_GLYPHS: Record<ToolConnectorIconId, LucideIcon> = {
  'book-open': BookOpen,
  building: Building,
  'building-2': Building2,
  'clipboard-list': ClipboardList,
  database: Database,
  'file-text': FileText,
  files: Files,
  github: Github,
  heart: Heart,
  library: Library,
  mail: Mail,
  'map-pin': MapPin,
  megaphone: Megaphone,
  'pen-line': PenLine,
  search: Search,
  'tool-generic': Wrench,
  workflow: Workflow,
}

/** Same r3 card shell as the messaging cards (the market's two sections
 * read as one surface), with its own group scope for the hover reveal. */
const CARD_SHELL = 'flex items-start gap-[14px] rounded-2xl border border-border bg-surface p-[16px] client-material-card transition-colors duration-150 hover:border-foreground-20'

interface ToolConnectCardProps {
  pkg: ToolConnectorPackage
  /** Non-idle instance of this seat; null/undefined = idle. */
  connected: boolean
  /** Opens the credential wizard for this seat (the host owns the state). */
  onConnect: () => void
  /**
   * The connected card's revealed disconnect button only ASKS — the host
   * owns the confirm dialog and the real disconnect call.
   */
  onDisconnectRequest: () => void
}

export function ToolConnectCard({ pkg, connected, onConnect, onDisconnectRequest }: ToolConnectCardProps) {
  const { t } = useTranslation()
  const Icon = TOOL_ICON_GLYPHS[pkg.icon] ?? Wrench
  // The hint line is endpoint-shaped: http seats explain what Polo can do
  // once connected; stdio seats honestly say sessions are not wired yet. A
  // seat without an endpoint can never be listed — render no hint at all.
  const hintKey = pkg.endpoint?.kind === 'http'
    ? 'connector.tool.card.dataHint'
    : pkg.endpoint?.kind === 'stdio'
      ? 'connector.tool.card.chatComingSoon'
      : null

  return (
    <div
      data-testid={`tool-connector-card-${pkg.id}`}
      data-tool-connector-id={pkg.id}
      data-status={connected ? 'connected' : 'idle'}
      tabIndex={-1}
      className={connected ? `group ${CARD_SHELL}` : CARD_SHELL}
    >
      <span
        aria-hidden={true}
        className="grid size-[34px] flex-none place-items-center rounded-lg border border-border bg-surface text-muted-foreground"
      >
        <Icon className="size-[17px]" strokeWidth={1.5} />
      </span>

      <div className="min-w-0 flex-1">
        <h3 className="m-0 text-[15px] font-semibold leading-[1.4] text-foreground">{t(pkg.nameKey)}</h3>
        <p className="m-0 mt-[2px] truncate text-[13px] leading-[1.5] text-muted-foreground">
          {t(pkg.taglineKey)}
        </p>
        {pkg.trust.origin !== 'official' && pkg.trust.sourceNoteKey && (
          <p className="m-0 mt-[2px] truncate text-[12px] leading-[1.5] text-muted-foreground/80">
            {t(pkg.trust.sourceNoteKey)}
          </p>
        )}
        {hintKey && (
          <p className="m-0 mt-[4px] text-[12px] leading-[1.5] text-muted-foreground">
            {t(hintKey, { name: t(pkg.nameKey) })}
          </p>
        )}
      </div>

      {connected ? (
        <span className="grid flex-none self-center place-items-center">
          <span
            data-testid={`tool-connector-status-badge-${pkg.id}`}
            className="col-start-1 row-start-1 inline-flex items-center gap-[4px] rounded-full bg-success/10 px-[8px] py-[3px] text-[11px] font-medium leading-[1.4] text-success transition-opacity duration-[450ms] pointer-events-none group-hover:opacity-0 group-focus-within:opacity-0"
          >
            <Check className="size-[12px]" strokeWidth={2.5} />
            {t('connector.tool.card.connected')}
          </span>
          <button
            type="button"
            data-testid={`tool-connector-card-disconnect-${pkg.id}`}
            className="col-start-1 row-start-1 inline-flex items-center rounded-md border border-destructive/40 bg-transparent px-[8px] py-[3px] text-[12px] font-medium leading-[1.4] text-destructive opacity-0 outline-none transition-opacity duration-[450ms] pointer-events-none hover:bg-destructive/10 focus-visible:bg-destructive/10 group-hover:pointer-events-auto group-hover:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100 focus-visible:outline-[3px] focus-visible:outline-[color-mix(in_srgb,var(--destructive)_24%,transparent)] focus-visible:outline-offset-[2px]"
            onClick={onDisconnectRequest}
          >
            {t('connector.tool.card.disconnect')}
          </button>
        </span>
      ) : (
        <button
          type="button"
          data-testid={`tool-connector-connect-${pkg.id}`}
          className="flex flex-none items-center self-center rounded-full border border-border bg-transparent px-[12px] py-[4px] text-[12px] font-medium leading-[1.4] text-foreground outline-none transition-colors duration-150 hover:border-accent hover:text-accent focus-visible:outline-[3px] focus-visible:outline-[color-mix(in_srgb,var(--accent)_24%,transparent)] focus-visible:outline-offset-[2px]"
          onClick={onConnect}
        >
          {t('connector.tool.card.connect')}
        </button>
      )}
    </div>
  )
}

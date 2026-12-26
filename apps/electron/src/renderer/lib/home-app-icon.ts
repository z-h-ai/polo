import type { MyAppIconSpec } from '@polo-ai/shared/protocol'

/**
 * POO-538 (Q13-A / R1-a) — the FIXED home-app icon library.
 *
 * When a member saves a self-made app, the model picks ONE glyph from this
 * lucide subset and ONE palette index (0–7). The renderer renders the spec
 * everywhere the app appears (icon strip, 全部应用, 我做的应用) so one app
 * always looks the same (HOME5-S-08); a spec whose glyph is not in this
 * library, whose palette is out of range, or that is absent entirely falls
 * back to the existing letter tile (tileInitialForName path).
 *
 * The glyph ids and the palette ORDER are part of the model-facing contract
 * (the generate_app tool description lists them verbatim) — never rename or
 * reorder, only append. The palette classes are the confirmed workbench
 * pastel grounds (淡彩底) with their dark variants; like the project tile
 * fallback colors they are identity colors, not decoration (uio3-exempt
 * territory — the component applies them, not this lib).
 */

export const HOME_APP_ICON_GLYPH_IDS = [
  'Gamepad2',
  'ClipboardList',
  'Calculator',
  'NotebookPen',
  'Users',
  'FileSearch',
  'ScrollText',
  'Languages',
  'BarChart3',
  'ListChecks',
  'MapPin',
  'FolderClosed',
  'UserSearch',
  'Target',
  'Boxes',
  'MessagesSquare',
  'ReceiptText',
  'ArrowLeftRight',
  'ListTree',
  'ClipboardCheck',
  'BookOpen',
  'MonitorPlay',
  'ScanSearch',
  'Gift',
  'MapPinned',
  'TrendingDown',
  'FileText',
  'Handshake',
  'Sparkles',
  'CalendarCheck',
  'TrendingUp',
] as const

export type HomeAppIconGlyphId = (typeof HOME_APP_ICON_GLYPH_IDS)[number]

const HOME_APP_ICON_GLYPH_SET = new Set<string>(HOME_APP_ICON_GLYPH_IDS)

/** The confirmed 8-tone pastel ground, palette index 0–7 in contract order.
 * The values ride the registered `--home-app-icon-*` theme variables (the
 * app's dark mode is the `.dark` CLASS on <html> — Tailwind `dark:*`
 * utilities follow the OS media query instead, so the light/dark pairs live
 * in index.css next to the avatar palette). */
const HOME_APP_ICON_TONE_CLASSES = [
  'bg-[var(--home-app-icon-0-bg)] text-[var(--home-app-icon-0-fg)]',
  'bg-[var(--home-app-icon-1-bg)] text-[var(--home-app-icon-1-fg)]',
  'bg-[var(--home-app-icon-2-bg)] text-[var(--home-app-icon-2-fg)]',
  'bg-[var(--home-app-icon-3-bg)] text-[var(--home-app-icon-3-fg)]',
  'bg-[var(--home-app-icon-4-bg)] text-[var(--home-app-icon-4-fg)]',
  'bg-[var(--home-app-icon-5-bg)] text-[var(--home-app-icon-5-fg)]',
  'bg-[var(--home-app-icon-6-bg)] text-[var(--home-app-icon-6-fg)]',
  'bg-[var(--home-app-icon-7-bg)] text-[var(--home-app-icon-7-fg)]',
] as const

/** True when the spec is a well-formed pick from THIS library. A malformed or
 * out-of-library spec is not an error — it degrades to the letter tile. */
export function isHomeAppIconSpec(spec: unknown): spec is MyAppIconSpec {
  if (!spec || typeof spec !== 'object') return false
  const candidate = spec as { glyph?: unknown; palette?: unknown }
  return typeof candidate.glyph === 'string'
    && HOME_APP_ICON_GLYPH_SET.has(candidate.glyph)
    && typeof candidate.palette === 'number'
    && Number.isInteger(candidate.palette)
    && candidate.palette >= 0
    && candidate.palette < HOME_APP_ICON_TONE_CLASSES.length
}

/** The tone classes (淡彩底 + 同色相线条色) for a validated palette index. */
export function homeAppIconToneClass(palette: number): string {
  return HOME_APP_ICON_TONE_CLASSES[palette] ?? HOME_APP_ICON_TONE_CLASSES[0]!
}

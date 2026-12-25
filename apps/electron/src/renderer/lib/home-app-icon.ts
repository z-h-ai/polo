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

/** The confirmed 8-tone pastel ground, palette index 0–7 in contract order. */
const HOME_APP_ICON_TONE_CLASSES = [
  'bg-violet-100 text-violet-700 dark:bg-violet-400/15 dark:text-violet-300',
  'bg-sky-100 text-sky-700 dark:bg-sky-400/15 dark:text-sky-300',
  'bg-emerald-100 text-emerald-700 dark:bg-emerald-400/15 dark:text-emerald-300',
  'bg-amber-100 text-amber-700 dark:bg-amber-400/15 dark:text-amber-300',
  'bg-rose-100 text-rose-700 dark:bg-rose-400/15 dark:text-rose-300',
  'bg-teal-100 text-teal-700 dark:bg-teal-400/15 dark:text-teal-300',
  'bg-orange-100 text-orange-700 dark:bg-orange-400/15 dark:text-orange-300',
  'bg-slate-100 text-slate-700 dark:bg-slate-400/15 dark:text-slate-300',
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

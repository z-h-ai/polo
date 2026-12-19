/**
 * POO-430 U1 — pure visual helpers for the redesigned home page.
 *
 * Extracted from components/tab-browser/AppIcon.tsx (colorForName +
 * FALLBACK_COLORS, copied verbatim) so home surfaces outside the tab browser
 * can color tiles the SAME way without importing a component module. The
 * original stays the source of truth for AppIcon itself — keep the two in
 * sync by convention (same hash, same palette) until/unless AppIcon is
 * pointed at this function in a later unit.
 */

const FALLBACK_COLORS = [
  'bg-emerald-500',
  'bg-sky-500',
  'bg-amber-500',
  'bg-rose-500',
  'bg-violet-500',
  'bg-cyan-600',
  'bg-lime-600',
  'bg-fuchsia-600',
]

/**
 * Deterministic tile background for a name: hash*31 + the 8-color fallback
 * palette (verbatim AppIcon.tsx). Pure — same input, same color.
 */
export function tileColorForName(name: string): string {
  let hash = 0
  for (const char of name) {
    hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  }
  return FALLBACK_COLORS[hash % FALLBACK_COLORS.length]
}

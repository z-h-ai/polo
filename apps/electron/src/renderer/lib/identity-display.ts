/**
 * POO-487 — the unified identity display layer.
 *
 * One display chain and one avatar color rule for EVERY surface that shows a
 * person:
 *
 * - Display chain (per the settled model): current-space membership name →
 *   personal-space name (User.displayName) → masked phone (139****1234) →
 *   account number. The account number (the old `username`) is TERMINAL and
 *   must never reach a regular surface — only the settings account card's
 *   small 「账号编号」 line may render it (乱码退场). The self-surface helpers
 *   here therefore stop at the masked phone.
 * - Avatar: image when `avatarUrl` is set, otherwise an initials block whose
 *   color is FNV-1a(displayName-or-fallback) % 8 over a palette derived from
 *   the design tokens — the SAME person is the SAME color everywhere (IDNC-08).
 *
 * Pure functions only: no React, no i18n — call sites translate the
 * 「未命名」 placeholder themselves.
 */

/**
 * FNV-1a (32-bit) over the UTF-16 code units — the stable hash behind the
 * avatar color pick. Same name → same index on every surface, every launch.
 */
export function fnv1a32(input: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

/**
 * The first display character: the first grapheme-ish code point of the
 * trimmed name, uppercased. Empty → '' (callers render the fallback glyph).
 */
export function initialOf(name: string | null | undefined): string {
  const trimmed = (name ?? '').trim()
  if (!trimmed) return ''
  const first = Array.from(trimmed)[0] ?? ''
  return first.toLocaleUpperCase()
}

/**
 * Avatar palette index for a person. POO-487 model adjudication (spec r2):
 * the hash keys on the account's STABLE userId FIRST — the same account is
 * the same color across spaces and surfaces even where its display name
 * differs (per-space names, renames). A surface without a userId falls back
 * to the trimmed display name, then the masked phone; a person with neither
 * falls to the neutral default (index stays stable for the same input).
 */
export function avatarColorIndex(
  name: string | null | undefined,
  maskedPhone?: string | null,
  userId?: string | null,
): number {
  const seed = (userId ?? '').trim() || (name ?? '').trim() || (maskedPhone ?? '').trim()
  if (!seed) return 0
  return fnv1a32(seed) % 8
}

/**
 * The 8-color palette, every entry derived from the design tokens' five
 * semantic hues (accent / info / success / destructive / workbench-info) via
 * color-mix — no new hard-coded colors. Index alignment with
 * avatarColorIndex is the contract.
 */
export const AVATAR_COLOR_PALETTE: readonly { bg: string; fg: string }[] = [
  // 0 — brand purple
  { bg: 'color-mix(in srgb, var(--accent) 14%, var(--background))', fg: 'var(--accent)' },
  // 1 — amber
  { bg: 'color-mix(in srgb, var(--info) 16%, var(--background))', fg: 'var(--info)' },
  // 2 — green
  { bg: 'color-mix(in srgb, var(--success) 14%, var(--background))', fg: 'var(--success)' },
  // 3 — red
  { bg: 'color-mix(in srgb, var(--destructive) 12%, var(--background))', fg: 'var(--destructive)' },
  // 4 — informational blue
  { bg: 'color-mix(in srgb, var(--workbench-info) 14%, var(--background))', fg: 'var(--workbench-info)' },
  // 5 — purple/amber blend
  { bg: 'color-mix(in srgb, color-mix(in srgb, var(--accent) 55%, var(--info)) 16%, var(--background))', fg: 'color-mix(in srgb, var(--accent) 55%, var(--info))' },
  // 6 — purple/green blend (teal-ish)
  { bg: 'color-mix(in srgb, color-mix(in srgb, var(--accent) 50%, var(--success)) 16%, var(--background))', fg: 'color-mix(in srgb, var(--accent) 50%, var(--success))' },
  // 7 — amber/green blend (olive-ish)
  { bg: 'color-mix(in srgb, color-mix(in srgb, var(--info) 50%, var(--success)) 18%, var(--background))', fg: 'color-mix(in srgb, var(--info) 55%, var(--success))' },
] as const

export function avatarColorStyle(index: number): { bg: string; fg: string } {
  return AVATAR_COLOR_PALETTE[((index % AVATAR_COLOR_PALETTE.length) + AVATAR_COLOR_PALETTE.length) % AVATAR_COLOR_PALETTE.length]!
}

// ---------------------------------------------------------------------------
// Display chains
// ---------------------------------------------------------------------------

/** First non-blank entry (blank = whitespace-only, also skipped). */
export function firstNonBlank(parts: ReadonlyArray<string | null | undefined>): string {
  for (const part of parts) {
    if (typeof part === 'string' && part.trim().length > 0) return part.trim()
  }
  return ''
}

export interface SelfIdentityParts {
  /** Membership name in the CURRENT space (enterprise contexts only). */
  spaceName?: string | null
  /** Personal-space name (User.displayName). */
  displayName?: string | null
  /** Server-masked phone (139****1234), from GET /api/me/profile. */
  maskedPhone?: string | null
}

/**
 * The chain every SELF surface renders (TopBar, account menu, greeting,
 * space-select strip): space name → personal name → masked phone. The
 * account number is deliberately NOT reachable from here (乱码退场).
 */
export function resolveSelfDisplayLabel(parts: SelfIdentityParts): string {
  return firstNonBlank([parts.spaceName, parts.displayName, parts.maskedPhone])
}

/**
 * Personal-context chain (home greeting, settings headers): personal name →
 * masked phone — no space layer.
 */
export function resolvePersonalDisplayLabel(parts: Omit<SelfIdentityParts, 'spaceName'>): string {
  return firstNonBlank([parts.displayName, parts.maskedPhone])
}

/**
 * The account number line — SETTINGS ACCOUNT CARD ONLY. Every other surface
 * passing a username here is a 乱码 regression.
 */
export function resolveAccountNumber(username: string | null | undefined): string {
  return (username ?? '').trim()
}

/**
 * Roster rows (members panel, colleague directory): a member's label is their
 * name when set, otherwise the caller-localized 「未命名」 placeholder. The
 * directory contract carries no contact field, so a masked phone can never
 * appear here — the unnamed placeholder IS the terminal fallback (spec r1
 * keeps contact fields out of the directory).
 */
export function resolveRosterMemberLabel(displayName: string | null | undefined, unnamedPlaceholder: string): string {
  const name = firstNonBlank([displayName])
  return name || unnamedPlaceholder
}

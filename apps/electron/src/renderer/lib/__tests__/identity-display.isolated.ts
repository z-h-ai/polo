/**
 * POO-487 IDNC-05 + IDNC-08 — the unified identity display layer (pure
 * functions): the display chain stops at the masked phone for self surfaces
 * (the account number is terminal, settings-card only), and the avatar color
 * is FNV-1a-stable for the same person everywhere.
 */
import { describe, expect, it } from 'bun:test'
import {
  avatarColorIndex,
  avatarColorStyle,
  AVATAR_COLOR_PALETTE,
  firstNonBlank,
  fnv1a32,
  initialOf,
  resolveAccountNumber,
  resolvePersonalDisplayLabel,
  resolveRosterMemberLabel,
  resolveSelfDisplayLabel,
} from '../identity-display'

describe('POO-487 display chain (IDNC-05)', () => {
  it('self surfaces prefer the current-space membership name', () => {
    expect(resolveSelfDisplayLabel({ spaceName: '王工（企业端）', displayName: '王工', maskedPhone: '139****1234' }))
      .toBe('王工（企业端）')
  })

  it('self surfaces fall to the personal name, then the masked phone — never the username', () => {
    expect(resolveSelfDisplayLabel({ displayName: '王工', maskedPhone: '139****1234' })).toBe('王工')
    expect(resolveSelfDisplayLabel({ displayName: null, maskedPhone: '139****1234' })).toBe('139****1234')
    // A nameless, phoneless account resolves to empty — the surface renders
    // its neutral glyph; the raw account number never appears here.
    expect(resolveSelfDisplayLabel({ displayName: null, maskedPhone: null })).toBe('')
  })

  it('blank/whitespace entries are skipped by the chain', () => {
    expect(resolveSelfDisplayLabel({ spaceName: '  ', displayName: '王工', maskedPhone: null })).toBe('王工')
    expect(firstNonBlank([undefined, null, '', '  ', 'x'])).toBe('x')
  })

  it('the personal-context chain (greeting/settings) has no space layer', () => {
    expect(resolvePersonalDisplayLabel({ displayName: '王工', maskedPhone: '139****1234' })).toBe('王工')
    expect(resolvePersonalDisplayLabel({ displayName: null, maskedPhone: '139****1234' })).toBe('139****1234')
  })

  it('the account number is available ONLY through the settings-card helper', () => {
    expect(resolveAccountNumber('user_8ECSH8xT4GhEVCwj')).toBe('user_8ECSH8xT4GhEVCwj')
    expect(resolveAccountNumber(null)).toBe('')
  })

  it('roster rows fall to the localized unnamed placeholder (IDNC-10)', () => {
    expect(resolveRosterMemberLabel('王芳', 'Unnamed')).toBe('王芳')
    expect(resolveRosterMemberLabel(null, 'Unnamed')).toBe('Unnamed')
    expect(resolveRosterMemberLabel('   ', 'Unnamed')).toBe('Unnamed')
  })
})

describe('POO-487 avatar color stability (IDNC-08)', () => {
  it('the same name hashes to the same palette index on every call', () => {
    const a = avatarColorIndex('王工')
    const b = avatarColorIndex('王工')
    expect(a).toBe(b)
    expect(fnv1a32('王工')).toBe(fnv1a32('王工'))
  })

  it('a nameless person hashes from the masked phone — still stable', () => {
    expect(avatarColorIndex(null, '139****1234')).toBe(avatarColorIndex('', '139****1234'))
    expect(avatarColorIndex(null, '139****1234')).toBe(avatarColorIndex(null, '139****1234'))
  })

  it('different people spread across the 8-color palette', () => {
    const names = ['王工', '王芳', '李明', 'Alex', 'Bob', 'Carol', 'Dave', 'Eve', 'Frank', '张小明', 'user_a', 'user_b']
    const seen = new Set(names.map(name => avatarColorIndex(name)))
    // Not a collision-free guarantee, but 12 names must occupy several slots.
    expect(seen.size).toBeGreaterThanOrEqual(5)
  })

  it('review D6: the hash keys on the account userId FIRST — same account, same color everywhere', () => {
    // A userId overrides any name: the per-space name variants hash to the
    // SAME index because the userId is the seed.
    const byUser = avatarColorIndex('王工（道客）', null, 'user-uuid-1')
    expect(byUser).toBe(avatarColorIndex('王工', null, 'user-uuid-1'))
    expect(byUser).toBe(avatarColorIndex('Alex', null, 'user-uuid-1'))
    // Without a userId the name hash applies (fallback surfaces keep color).
    expect(avatarColorIndex('王工')).toBe(avatarColorIndex('王工', null, null))
    // Two different accounts NEVER collide through a shared name.
    expect(avatarColorIndex('同名', null, 'user-uuid-1'))
      .not.toBe(avatarColorIndex('同名', null, 'user-uuid-2'))
    // A blank userId falls through to the name (blank = no seed from it).
    expect(avatarColorIndex('王工', null, '   ')).toBe(avatarColorIndex('王工'))
  })

  it('the palette has exactly 8 token-derived entries and the style getter is stable', () => {
    expect(AVATAR_COLOR_PALETTE).toHaveLength(8)
    expect(avatarColorStyle(3)).toBe(AVATAR_COLOR_PALETTE[3])
    // Out-of-range indices wrap (never undefined).
    expect(avatarColorStyle(8)).toBe(AVATAR_COLOR_PALETTE[0])
    expect(avatarColorStyle(-1)).toBe(AVATAR_COLOR_PALETTE[7])
    // Every entry derives from design tokens (var(--…) / color-mix only).
    for (const entry of AVATAR_COLOR_PALETTE) {
      expect(entry.bg).toContain('var(--')
      expect(entry.fg).toContain('var(--')
    }
  })

  it('initialOf takes the first grapheme, uppercased; empty stays empty', () => {
    expect(initialOf('王工')).toBe('王')
    expect(initialOf('  alex ')).toBe('A')
    expect(initialOf(null)).toBe('')
    expect(initialOf('')).toBe('')
  })

  it('FNV-1a matches its reference vector', () => {
    // Standard FNV-1a 32-bit test vectors.
    expect(fnv1a32('')).toBe(0x811c9dc5)
    expect(fnv1a32('a')).toBe(0xe40c292c)
    expect(fnv1a32('foobar')).toBe(0xbf9cf968)
  })
})

/**
 * POO-487 IDNC-02/08 — UserAvatar: the initials block is hash-stable (same
 * person, same color, everywhere) and the image path renders through the
 * resolved object URL; the raw path-style URL is never an <img src>.
 */
import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'

// Register only when no window exists yet (a shared bun test process may
// have registered Happy DOM already — same guard as useOnboarding.test.ts).
if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
setupI18n()

// No electronAPI bridge at all → resolution degrades to the initials block
// (the isolated default, same as surfaces without a signed-in session).
const { render, screen, cleanup } = await import('@testing-library/react')
const { createElement } = await import('react')
const { UserAvatar } = await import('../UserAvatar')
const { avatarColorIndex, initialOf } = await import('@/lib/identity-display')

afterEach(() => { cleanup() })

function renderAvatar(props: Record<string, unknown>) {
  return render(createElement(UserAvatar, props as never))
}

describe('UserAvatar (IDNC-02/08)', () => {
  it('without an avatarUrl the initials block shows with the hash-stable color', async () => {
    const name = '王工'
    renderAvatar({ name, avatarUrl: null, className: 'size-[28px]' })
    const avatar = screen.getByTestId('user-avatar')
    const glyph = avatar.querySelector('span[aria-hidden="true"]')
    expect(glyph?.textContent).toBe(initialOf(name))
    const expectedIndex = avatarColorIndex(name)
    // The STABLE palette index rides the wrapper (IDNC-08); the color-mix
    // values themselves are covered by the identity-display palette test
    // (happy-dom's CSSOM drops color-mix inline values).
    expect(screen.getByTestId('user-avatar').getAttribute('data-avatar-color')).toBe(String(expectedIndex))
    // Same person → same index (same color) wherever rendered.
    cleanup()
    renderAvatar({ name, avatarUrl: null })
    expect(screen.getByTestId('user-avatar').getAttribute('data-avatar-color')).toBe(String(expectedIndex))
  })

  it('review D6: the userId prop drives the stable color index (same account, same color)', () => {
    renderAvatar({ name: '王工（道客）', avatarUrl: null, userId: 'user-uuid-9' })
    const expected = avatarColorIndex('王工（道客）', undefined, 'user-uuid-9')
    expect(screen.getByTestId('user-avatar').getAttribute('data-avatar-color')).toBe(String(expected))
    cleanup()
    // The SAME account under a DIFFERENT space name keeps the SAME index.
    renderAvatar({ name: 'Alex', avatarUrl: null, userId: 'user-uuid-9' })
    expect(screen.getByTestId('user-avatar').getAttribute('data-avatar-color')).toBe(String(expected))
    cleanup()
    // A DIFFERENT account hashes differently even with an identical name.
    renderAvatar({ name: 'Alex', avatarUrl: null, userId: 'user-uuid-8' })
    expect(screen.getByTestId('user-avatar').getAttribute('data-avatar-color'))
      .not.toBe(String(expected))
  })

  it('different people get different glyph initials; a nameless person gets the neutral glyph', () => {
    renderAvatar({ name: '王芳', avatarUrl: null })
    expect(screen.getByTestId('user-avatar').querySelector('span[aria-hidden="true"]')?.textContent).toBe('王')
    cleanup()
    renderAvatar({ name: null, avatarUrl: null })
    // The nameless fallback renders the UserRound glyph (an svg), not a letter.
    expect(screen.getByTestId('user-avatar').querySelector('span[aria-hidden="true"] svg')).toBeTruthy()
  })

  it('with a resolved object URL the image renders; the PATH itself is never the src', async () => {
    const { useAvatarImageSrc } = await import('@/lib/avatar-image')
    const realModule = await import('@/lib/avatar-image')
    // Force a resolved src by seeding the module cache through its hook path:
    // simplest deterministic route — mock the resolution layer for this case.
    mock.module('@/lib/avatar-image', () => ({
      ...realModule,
      useAvatarImageSrc: (path: string | null | undefined) => (path ? `blob:test-${path}` : null),
    }))
    const { UserAvatar: FreshAvatar } = await import('../UserAvatar')
    render(createElement(FreshAvatar, { name: '王工', avatarUrl: '/api/avatars/user-1?v=abc', className: 'size-[28px]' }) as never)
    const img = screen.getByTestId('user-avatar').querySelector('img')
    expect(img?.getAttribute('src')).toBe('blob:test-/api/avatars/user-1?v=abc')
    expect(img?.getAttribute('src')).not.toBe('/api/avatars/user-1?v=abc')
    void useAvatarImageSrc
  })

  it('square shape keeps the roster look (rounded-md); circle is the default', () => {
    renderAvatar({ name: '李明', avatarUrl: null, shape: 'square' })
    expect(screen.getByTestId('user-avatar').querySelector('[class*="rounded-md"]')).toBeTruthy()
    cleanup()
    renderAvatar({ name: '李明', avatarUrl: null })
    expect(screen.getByTestId('user-avatar').querySelector('[class*="rounded-full"]')).toBeTruthy()
  })
})

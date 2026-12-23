/**
 * POO-487 — ProfileSettingsPage (redesigned):
 * - IDNC-01: the personal-space name edits through the account card and
 *   PATCHes the server; validation errors speak plainly (trim 1–64).
 * - IDNC-02: the avatar replaces via the system file box (bytes → PUT) and
 *   resets via DELETE; failures speak plainly.
 * - IDNC-03: each enterprise-space row saves INDEPENDENTLY with its own
 *   enterpriseId.
 * - IDNC-04: the personal name PATCH carries ONLY displayName — space names
 *   are never touched by it.
 * - IDNC-05: the account number appears ONLY in the small settings line;
 *   the display label falls back to the masked phone, never the username.
 * - The local machine preferences (timezone/city/country/notes) keep their
 *   debounced auto-save; prefs.name is neither read nor written anymore.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { createElement } from 'react'
import type { ReactElement, ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'

GlobalRegistrator.register()
setupI18n()
await i18n.changeLanguage('en')

const toastError = mock((_message?: string) => {})
const toastSuccess = mock((_message?: string) => {})
mock.module('sonner', () => ({
  toast: { error: toastError, success: toastSuccess },
}))

mock.module('@polo-ai/ui', () => ({
  Spinner: () => null,
}))
mock.module('@/components/app-shell/PanelHeader', () => ({
  PanelHeader: ({ title }: { title?: string }) => createElement('header', null, title),
}))
mock.module('@/components/ui/scroll-area', () => ({
  ScrollArea: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
}))
mock.module('@/components/ui/button', () => ({
  Button: (props: { children?: ReactNode; onClick?: () => void; 'data-testid'?: string; disabled?: boolean }) =>
    createElement('button', { 'data-testid': props['data-testid'], onClick: props.onClick, disabled: props.disabled }, props.children),
}))
mock.module('@/components/identity/UserAvatar', () => ({
  UserAvatar: (props: { name?: string | null; avatarUrl?: string | null; alt?: string; className?: string; textClassName?: string; shape?: string }) =>
    createElement('span', { 'data-testid': 'user-avatar', 'data-avatar-path': props.avatarUrl ?? '', 'data-avatar-name': props.name ?? '' }),
}))
mock.module('@/components/settings', () => ({
  SettingsCard: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  SettingsSection: ({ children, description, title }: { children?: ReactNode; description?: string; title?: string }) =>
    createElement('section', null, createElement('h2', null, title), createElement('p', null, description), children),
  SettingsInput: (props: { label?: string; value: string; placeholder?: string; onChange: (v: string) => void }) =>
    createElement('input', {
      'aria-label': props.label,
      value: props.value,
      placeholder: props.placeholder,
      onChange: (e: { target: { value: string } }) => props.onChange(e.target.value),
    }),
  SettingsTextarea: (props: { label?: string; value: string; onChange: (v: string) => void }) =>
    createElement('textarea', {
      'aria-label': props.label,
      value: props.value,
      onChange: (e: { target: { value: string } }) => props.onChange(e.target.value),
    }),
  SettingsMenuSelect: (props: { value: string; options: { value: string; label: string }[]; onValueChange: (v: string) => void }) =>
    createElement(
      'select',
      {
        'data-testid': 'timezone-select',
        value: props.value,
        onChange: (e: { target: { value: string } }) => props.onValueChange(e.target.value),
      },
      props.options.map((option) =>
        createElement('option', { key: option.value, value: option.value }, option.label),
      ),
    ),
}))

// ------------------------------------------------------------------
// Mutable fixtures — each test signs in/out without re-importing.
// ------------------------------------------------------------------
type MeProfile = {
  displayName: string | null
  avatarUrl: string | null
  phoneMasked: string | null
  spaces: Array<{ enterpriseId: string; enterpriseName: string; name: string | null }>
}

let currentAdminUser: { userId?: string; username?: string; displayName?: string | null; avatarUrl?: string | null } | null = null
let profile: MeProfile | null = null

const profilePatchCalls: string[] = []
const spacePatchCalls: Array<{ enterpriseId: string; name: string }> = []
const avatarUploadCalls: Array<{ size: number; mime: string }> = []
const avatarDeleteCalls: number[] = []
const avatarImageFetches: string[] = []
const dialogCalls: unknown[][] = []
const binaryReadCalls: string[] = []
let dialogResult: () => string[] = () => ['/tmp/pictures/me.png']
let binaryReadResult: () => Uint8Array = () => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
let profilePatchResult: () => { success: boolean; profile?: MeProfile; errorCode?: string; message?: string }
let spacePatchResult: () => { success: boolean; profile?: MeProfile; errorCode?: string; message?: string }

mock.module('@/context/AppShellContext', () => ({
  useOptionalAppShellContext: () => ({
    currentAdminUser,
    myProfile: profile,
    onMyProfileEdited: (next: MeProfile) => { profile = next },
  }),
}))
mock.module('@/context/ProductSpaceContext', () => ({
  useOptionalProductSpaceContext: () => null,
}))

const { act, cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { default: ProfileSettingsPage } = await import('../ProfileSettingsPage')

type WriteResult = Awaited<ReturnType<typeof window.electronAPI.writePreferences>>

let storedContent = ''
let writeResult: () => WriteResult
let writeCount = 0

function baseProfile(): MeProfile {
  return {
    displayName: '王工',
    avatarUrl: null,
    phoneMasked: '139****1234',
    spaces: [
      { enterpriseId: 'ent-1', enterpriseName: '道客', name: '王工（企业端）' },
      { enterpriseId: 'ent-2', enterpriseName: '另一家', name: null },
    ],
  }
}

function setElectronApi(): void {
  ;(window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
    readPreferences: async () => ({ content: storedContent, exists: true, path: '/tmp/preferences.json' }),
    writePreferences: async (json: string) => {
      writeCount += 1
      storedContent = json
      return writeResult()
    },
    adminGetMyProfile: async () => ({ success: true, profile }),
    adminUpdateMyProfile: async (displayName: string) => {
      profilePatchCalls.push(displayName)
      const result = profilePatchResult()
      if (result.success && result.profile) profile = result.profile
      return result
    },
    adminUpdateMyEnterpriseMembershipName: async (enterpriseId: string, name: string) => {
      spacePatchCalls.push({ enterpriseId, name })
      const result = spacePatchResult()
      if (result.success && result.profile) profile = result.profile
      return result
    },
    adminUploadMyAvatar: async (bytes: Uint8Array, mime: string) => {
      avatarUploadCalls.push({ size: bytes.byteLength, mime })
      if (profile) profile = { ...profile, avatarUrl: '/api/avatars/user-1?v=deadbeef' }
      return { success: true, avatarUrl: '/api/avatars/user-1?v=deadbeef' }
    },
    adminDeleteMyAvatar: async () => {
      avatarDeleteCalls.push(1)
      if (profile) profile = { ...profile, avatarUrl: null }
      return { success: true, avatarUrl: null }
    },
    adminFetchAvatarImage: async (path: string) => {
      avatarImageFetches.push(path)
      return { success: false }
    },
    openFileDialog: async (...args: unknown[]) => {
      dialogCalls.push(args)
      return dialogResult()
    },
    readFileBinary: async (path: string) => {
      binaryReadCalls.push(path)
      return binaryReadResult()
    },
  }
}

function renderPage(): ReturnType<typeof render> {
  return render(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(ProfileSettingsPage) as ReactElement,
    ),
  )
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

const NAME_INPUT = 'profile-name-input'
const SPACE_INPUT = (id: string) => `profile-space-name-input-${id}`
const SPACE_SAVE = (id: string) => `profile-space-name-save-${id}`

beforeEach(() => {
  storedContent = JSON.stringify({ name: 'Tester', timezone: 'Asia/Shanghai', notes: 'original' })
  writeResult = () => ({ success: true, path: '/tmp/preferences.json' })
  writeCount = 0
  currentAdminUser = { userId: 'user-1', username: 'user_8ECSH8xT4GhEVCwj', displayName: null, avatarUrl: null }
  profile = baseProfile()
  profilePatchCalls.length = 0
  spacePatchCalls.length = 0
  avatarUploadCalls.length = 0
  avatarDeleteCalls.length = 0
  avatarImageFetches.length = 0
  profilePatchResult = () => ({ success: true, profile: { ...profile!, displayName: profilePatchCalls[profilePatchCalls.length - 1] ?? null } })
  spacePatchResult = () => {
    const last = spacePatchCalls[spacePatchCalls.length - 1]
    const spaces = profile!.spaces.map(space =>
      space.enterpriseId === last?.enterpriseId ? { ...space, name: last?.name ?? null } : space)
    return { success: true, profile: { ...profile!, spaces } }
  }
  dialogCalls.length = 0
  binaryReadCalls.length = 0
  dialogResult = () => ['/tmp/pictures/me.png']
  binaryReadResult = () => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
  setElectronApi()
})

afterEach(() => {
  cleanup()
  toastError.mockClear()
  toastSuccess.mockClear()
})

describe('account card (IDNC-01/05)', () => {
  it('renders no account card and no identity editor when signed out; local fields stay usable', async () => {
    currentAdminUser = null
    profile = null
    renderPage()
    expect(await screen.findByLabelText('City')).toBeTruthy()
    expect(screen.queryByTestId('profile-account-card')).toBeNull()
    expect(screen.queryByTestId(NAME_INPUT)).toBeNull()
    expect(screen.queryByTestId('profile-account-number')).toBeNull()
  })

  it('IDNC-01: the name edits inline and PATCHes the server with the trimmed value', async () => {
    renderPage()
    const name = await screen.findByTestId(NAME_INPUT)
    await sleep(120)
    fireEvent.change(name, { target: { value: '  王小工  ' } })
    fireEvent.blur(name)
    await waitFor(() => {
      expect(profilePatchCalls).toEqual(['王小工'])
    }, { timeout: 3000 })
    // The card reflects the new name (shell projection updated via the mock).
    expect((screen.getByTestId(NAME_INPUT) as HTMLInputElement).value).toBe('王小工')
  })

  it('IDNC-01/review C2: Enter saves; a failed PATCH speaks by errorCode (localized), never the raw server message', async () => {
    // The raw server text ("server said no") must NOT reach the UI; the
    // stable errorCode selects the localized copy.
    profilePatchResult = () => ({ success: false, errorCode: 'VALIDATION_ERROR', message: 'server said no' })
    renderPage()
    const name = await screen.findByTestId(NAME_INPUT)
    await sleep(120)
    fireEvent.change(name, { target: { value: '王小工' } })
    fireEvent.keyDown(name, { key: 'Enter' })
    await waitFor(() => {
      expect(screen.getByTestId('profile-name-error').textContent)
        .toBe(i18n.t('settings.profile.errorValidation'))
    }, { timeout: 3000 })
    expect(screen.getByTestId('profile-name-error').textContent).not.toContain('server said no')
    expect((screen.getByTestId(NAME_INPUT) as HTMLInputElement).value).toBe('王小工')
  })

  it('review C2: a NOT_FOUND failure degrades to "unavailable" copy (old admin without the identity routes)', async () => {
    profilePatchResult = () => ({ success: false, errorCode: 'NOT_FOUND', message: 'route not found' })
    renderPage()
    const name = await screen.findByTestId(NAME_INPUT)
    await sleep(120)
    fireEvent.change(name, { target: { value: '王小工' } })
    fireEvent.keyDown(name, { key: 'Enter' })
    await waitFor(() => {
      expect(screen.getByTestId('profile-name-error').textContent)
        .toBe(i18n.t('settings.profile.errorUnavailable'))
    }, { timeout: 3000 })
    expect(screen.getByTestId('profile-name-error').textContent).not.toContain('route not found')
  })

  it('review D3: an explicit failure does NOT auto-resend on blur; typing anew re-arms blur-save', async () => {
    profilePatchResult = () => ({ success: false, errorCode: 'SERVER_ERROR' })
    renderPage()
    const name = await screen.findByTestId(NAME_INPUT)
    await sleep(120)
    fireEvent.change(name, { target: { value: '王小工' } })
    fireEvent.blur(name)
    await waitFor(() => {
      expect(profilePatchCalls).toEqual(['王小工'])
    }, { timeout: 3000 })
    expect(screen.getByTestId('profile-name-error')).toBeTruthy()

    // Blur again WITHOUT typing: the failed save is never auto-resent.
    fireEvent.blur(name)
    await sleep(150)
    expect(profilePatchCalls).toEqual(['王小工'])
    // The error stays visible.
    expect(screen.getByTestId('profile-name-error')).toBeTruthy()

    // A fresh keystroke re-arms blur-save (new intent, blur sends it).
    fireEvent.change(name, { target: { value: '王小新' } })
    fireEvent.blur(name)
    await waitFor(() => {
      expect(profilePatchCalls).toEqual(['王小工', '王小新'])
    }, { timeout: 3000 })
  })

  it('review D3: typing during an in-flight save keeps the newer draft instead of wiping it', async () => {
    profilePatchResult = () => {
      return { success: true, profile: { ...profile!, displayName: '保存值' } }
    }
    // Slow the PATCH so typing lands while it is in flight.
    const originalPatch = profilePatchResult
    const gate = Promise.withResolvers<void>()
    window.electronAPI.adminUpdateMyProfile = async (displayName: string) => {
      profilePatchCalls.push(displayName)
      await gate.promise
      const result = originalPatch()
      if (result.success && result.profile) profile = result.profile
      return result as { success: true; profile: MeProfile }
    }
    renderPage()
    const name = await screen.findByTestId(NAME_INPUT)
    await sleep(120)
    fireEvent.change(name, { target: { value: '第一版' } })
    fireEvent.blur(name)
    // While the PATCH is in flight the user keeps typing.
    fireEvent.change(name, { target: { value: '第一版继续改' } })
    await act(async () => { gate.resolve() })
    await waitFor(() => {
      expect(profilePatchCalls).toEqual(['第一版'])
    }, { timeout: 3000 })
    // The newer draft SURVIVES the save (no wipe-back to the server value).
    expect((screen.getByTestId(NAME_INPUT) as HTMLInputElement).value).toBe('第一版继续改')
  })

  it('IDNC-01: blank and over-long names fail locally with human copy — no PATCH', async () => {
    renderPage()
    const name = await screen.findByTestId(NAME_INPUT)
    await sleep(120)
    fireEvent.change(name, { target: { value: '   ' } })
    fireEvent.blur(name)
    expect(screen.getByTestId('profile-name-error').textContent).toContain("can't be empty")
    expect(profilePatchCalls).toEqual([])

    fireEvent.change(name, { target: { value: 'x'.repeat(80) } })
    fireEvent.blur(name)
    expect(screen.getByTestId('profile-name-error').textContent).toContain('64 characters or fewer')
    expect(profilePatchCalls).toEqual([])
  })

  it('IDNC-05: the account number appears ONLY as the small settings line; the phone line carries the masked phone', async () => {
    renderPage()
    await screen.findByTestId(NAME_INPUT)
    const numberLine = screen.getByTestId('profile-account-number').textContent ?? ''
    expect(numberLine).toContain('user_8ECSH8xT4GhEVCwj')
    expect(numberLine).toContain('Account number')
    const meta = screen.getByTestId('profile-account-meta').textContent ?? ''
    expect(meta).toContain('139****1234')
    // The username is the main label NOWHERE on the page.
    expect(screen.queryByText('user_8ECSH8xT4GhEVCwj')).toBeNull()
  })

  it('IDNC-05: a nameless account shows the masked phone as the display label, not the username', async () => {
    profile = { ...baseProfile(), displayName: null }
    renderPage()
    await sleep(120)
    expect((screen.getByTestId(NAME_INPUT) as HTMLInputElement).value).toBe('')
    expect(screen.getByTestId('profile-account-meta').textContent ?? '').toContain('139****1234')
    expect(screen.queryByText('user_8ECSH8xT4GhEVCwj')).toBeNull()
  })
})

describe('avatar (IDNC-02)', () => {
  it('review D2: the avatar dialog is a single-select image-scope box and the read failure speaks the read copy', async () => {
    renderPage()
    await screen.findByTestId(NAME_INPUT)
    fireEvent.click(screen.getByTestId('profile-avatar-trigger'))
    await waitFor(() => expect(avatarUploadCalls).toHaveLength(1), { timeout: 3000 })
    // The avatar scope rides the dialog request (single-select, images only —
    // the native box cannot offer anything else).
    expect(dialogCalls).toEqual([[{ scope: 'avatar-image' }]])

    // A stat/read refusal (main-side bounds, vanished file) is an IMAGE
    // problem — the localized read copy, never 「头像保存失败」.
    binaryReadResult = () => { throw new Error('file exceeds 104857600 bytes') }
    fireEvent.click(screen.getByTestId('profile-avatar-trigger'))
    await waitFor(() => {
      expect(toastError).toHaveBeenCalledWith(i18n.t('settings.profile.avatarReadError'))
    }, { timeout: 3000 })
    expect(toastError.mock.calls.some(call => String(call[0]).includes(i18n.t('settings.profile.avatarSaveFailed')))).toBe(false)
  })

  it('replace: file box → bytes → PUT, then the projection carries the new path', async () => {
    renderPage()
    await screen.findByTestId(NAME_INPUT)
    fireEvent.click(screen.getByTestId('profile-avatar-trigger'))
    await waitFor(() => {
      expect(avatarUploadCalls).toHaveLength(1)
    }, { timeout: 3000 })
    expect(avatarUploadCalls[0]?.mime).toBe('image/png')
    expect(avatarUploadCalls[0]?.size).toBeGreaterThan(0)
    expect(profile?.avatarUrl).toBe('/api/avatars/user-1?v=deadbeef')
    // The avatar component received the PATH (not a usable <img> URL).
    expect(screen.getByTestId('user-avatar').getAttribute('data-avatar-path')).toBe('/api/avatars/user-1?v=deadbeef')
  })

  it('reset: DELETE brings the projection back to the initials block', async () => {
    profile = { ...baseProfile(), avatarUrl: '/api/avatars/user-1?v=deadbeef' }
    renderPage()
    await screen.findByTestId(NAME_INPUT)
    fireEvent.click(screen.getByTestId('profile-avatar-reset'))
    await waitFor(() => {
      expect(avatarDeleteCalls).toHaveLength(1)
    }, { timeout: 3000 })
    expect(profile?.avatarUrl).toBeNull()
  })
})

describe('enterprise-space names (IDNC-03/04)', () => {
  it('IDNC-03: each row saves independently with its own enterpriseId', async () => {
    renderPage()
    const row1 = await screen.findByTestId(SPACE_INPUT('ent-1'))
    await sleep(120)
    fireEvent.change(row1, { target: { value: '道客里的王小工' } })
    fireEvent.click(screen.getByTestId(SPACE_SAVE('ent-1')))
    await waitFor(() => {
      expect(spacePatchCalls).toEqual([{ enterpriseId: 'ent-1', name: '道客里的王小工' }])
    }, { timeout: 3000 })
    // Only ent-1 changed; ent-2 keeps its null name.
    const rows = screen.getAllByTestId('profile-space-name-row')
    expect(rows).toHaveLength(2)
    expect((screen.getByTestId(SPACE_INPUT('ent-2')) as HTMLInputElement).value).toBe('')
  })

  it('IDNC-04: the personal name PATCH never carries space names', async () => {
    renderPage()
    const name = await screen.findByTestId(NAME_INPUT)
    await sleep(120)
    fireEvent.change(name, { target: { value: '王新工' } })
    fireEvent.blur(name)
    await waitFor(() => {
      expect(profilePatchCalls).toEqual(['王新工'])
    }, { timeout: 3000 })
    expect(spacePatchCalls).toEqual([])
  })

  it('IDNC-03/review C2: a failing space PATCH shows the localized error on THAT row only', async () => {
    // "membership_denied_for_space_42" is the raw server text — the errorCode
    // selects the copy instead.
    spacePatchResult = () => ({ success: false, errorCode: 'FORBIDDEN', message: 'membership_denied_for_space_42' })
    renderPage()
    const row1 = await screen.findByTestId(SPACE_INPUT('ent-1'))
    await sleep(120)
    fireEvent.change(row1, { target: { value: '随便改' } })
    fireEvent.click(screen.getByTestId(SPACE_SAVE('ent-1')))
    await waitFor(() => {
      expect(screen.getByTestId('profile-space-name-error-ent-1').textContent)
        .toBe(i18n.t('settings.profile.errorForbidden'))
    }, { timeout: 3000 })
    expect(screen.getByTestId('profile-space-name-error-ent-1').textContent).not.toContain('membership_denied_for_space_42')
    expect(screen.queryByTestId('profile-space-name-error-ent-2')).toBeNull()
  })

  it('an account with no enterprise spaces shows the empty note', async () => {
    profile = { ...baseProfile(), spaces: [] }
    renderPage()
    expect(await screen.findByTestId('profile-spaces-empty')).toBeTruthy()
  })
})

describe('local machine preferences (timezone/city/country/notes)', () => {
  it('echoes the stored local values; the name field is NOT a local preference', async () => {
    storedContent = JSON.stringify({
      name: '王工',
      timezone: 'Asia/Shanghai',
      location: { city: '深圳', country: '中国' },
      notes: ' Prefer concise answers',
    })
    renderPage()
    await screen.findByTestId(NAME_INPUT)
    expect((screen.getByLabelText('City') as HTMLInputElement).value).toBe('深圳')
    expect((screen.getByLabelText('Country') as HTMLInputElement).value).toBe('中国')
    expect((screen.getByLabelText('Things AI should know') as HTMLTextAreaElement).value).toBe(' Prefer concise answers')
    expect((screen.getByTestId('timezone-select') as HTMLSelectElement).value).toBe('Asia/Shanghai')
    // POO-487: the 「称呼」 row is gone — no prefs-backed Name input exists.
    expect(screen.queryByLabelText('Name')).toBeNull()
  })

  it('auto-save debounces; the saved payload NEVER contains a name key', async () => {
    renderPage()
    const city = await screen.findByLabelText('City')
    await sleep(150)
    fireEvent.change(city, { target: { value: 'Hangzhou' } })
    fireEvent.change(city, { target: { value: 'Suzhou' } })
    await sleep(200)
    expect(writeCount).toBe(0)
    await waitFor(() => {
      expect(writeCount).toBe(1)
    }, { timeout: 3000 })
    const saved = JSON.parse(storedContent)
    expect(saved.location.city).toBe('Suzhou')
    expect('name' in saved).toBe(false)
  })

  it('follow-system timezone serializes as an empty string; no edits → no write on unmount', async () => {
    renderPage()
    const select = (await screen.findByTestId('timezone-select')) as HTMLSelectElement
    expect(select.value).toBe('Asia/Shanghai')
    await sleep(150)
    fireEvent.change(select, { target: { value: '' } })
    await waitFor(() => {
      expect(writeCount).toBe(1)
    }, { timeout: 3000 })
    expect(JSON.parse(storedContent).timezone).toBe('')

    cleanup()
    const before = writeCount
    renderPage()
    await screen.findByTestId(NAME_INPUT)
    await sleep(150)
    cleanup()
    await sleep(700)
    expect(writeCount).toBe(before)
  })

  it('a failed auto-save shows the inline error and keeps the typed content', async () => {
    writeResult = () => ({ success: false, path: '/tmp/preferences.json', error: 'disk full' })
    renderPage()
    const city = await screen.findByLabelText('City')
    await sleep(150)
    fireEvent.change(city, { target: { value: 'Hangzhou' } })
    await waitFor(() => {
      expect(screen.getByTestId('profile-save-error')).toBeTruthy()
    }, { timeout: 3000 })
    expect(toastError).toHaveBeenCalledTimes(1)
    expect((city as HTMLInputElement).value).toBe('Hangzhou')
  })
})

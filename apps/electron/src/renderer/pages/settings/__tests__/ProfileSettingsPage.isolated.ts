import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { createElement } from 'react'
import type { ReactElement, ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'

GlobalRegistrator.register()
setupI18n()
await i18n.changeLanguage('en')

const toastError = mock(() => {})
const toastSuccess = mock(() => {})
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
// Real input/textarea stand-ins so change events flow through the page;
// labels become aria-labels so tests can address each field.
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
  // A native select stands in for the menu trigger: value = current choice,
  // change = picking an option (the first option is "follow system", value '').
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

// Mutable account/space holders so each test signs in/out without
// re-importing the page.
let currentAdminUser: { username: string; displayName?: string } | null = null
let activeProductSpace: { kind: string; name: string } | null = null

mock.module('@/context/AppShellContext', () => ({
  useOptionalAppShellContext: () => ({ currentAdminUser }),
}))
mock.module('@/context/ProductSpaceContext', () => ({
  useOptionalProductSpaceContext: () => (activeProductSpace ? { activeProductSpace } : null),
}))

const { cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { default: ProfileSettingsPage } = await import('../ProfileSettingsPage')

type WriteResult = Awaited<ReturnType<typeof window.electronAPI.writePreferences>>

let storedContent = ''
let writeResult: () => WriteResult
let writeCount = 0

function setElectronApi(): void {
  ;(window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
    readPreferences: async () => ({ content: storedContent, exists: true, path: '/tmp/preferences.json' }),
    writePreferences: async (json: string) => {
      writeCount += 1
      storedContent = json
      return writeResult()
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

beforeEach(() => {
  storedContent = JSON.stringify({ name: 'Tester', timezone: 'Asia/Shanghai', notes: 'original' })
  writeResult = () => ({ success: true, path: '/tmp/preferences.json' })
  writeCount = 0
  currentAdminUser = { username: 'wang', displayName: '王工' }
  activeProductSpace = { kind: 'personal', name: '我的空间' }
  setElectronApi()
})

afterEach(() => {
  cleanup()
  toastError.mockClear()
  toastSuccess.mockClear()
})

describe('ProfileSettingsPage account card visibility', () => {
  it('renders no account card when signed out, fields stay usable', async () => {
    currentAdminUser = null
    renderPage()
    const name = await screen.findByLabelText('Name')
    expect((name as HTMLInputElement).value).toBe('Tester')
    expect(screen.queryByTestId('profile-account-card')).toBeNull()
    expect(screen.queryByTestId('profile-account-name')).toBeNull()
    expect(screen.queryByTestId('profile-account-meta')).toBeNull()
  })

  it('shows the nickname, falling back to the username, and the account/space line when signed in', async () => {
    renderPage()
    expect(await screen.findByTestId('profile-account-card')).toBeTruthy()
    expect(screen.getByTestId('profile-account-name').textContent).toBe('王工')
    const meta = screen.getByTestId('profile-account-meta').textContent ?? ''
    expect(meta).toContain('Account: wang')
    expect(meta).toContain('我的空间')
    expect(meta).toContain('Personal space')

    // No display name on the account → the username is shown instead
    cleanup()
    currentAdminUser = { username: 'wang' }
    renderPage()
    expect(await screen.findByTestId('profile-account-name').then((el) => el.textContent)).toBe('wang')
  })

  it('POO-391 review-A H2: no active space — the meta line has no dangling "·"', async () => {
    activeProductSpace = null
    renderPage()
    const meta = await screen.findByTestId('profile-account-meta').then((el) => el.textContent ?? '')
    expect(meta).toBe('Account: wang')
    expect(meta).not.toContain('·')
  })
})

describe('ProfileSettingsPage form echo and auto-save', () => {
  it('echoes all five stored values', async () => {
    storedContent = JSON.stringify({
      name: '王工',
      timezone: 'Asia/Shanghai',
      location: { city: '深圳', country: '中国' },
      notes: ' Prefer concise answers',
    })
    renderPage()
    expect(((await screen.findByLabelText('Name')) as HTMLInputElement).value).toBe('王工')
    expect((screen.getByLabelText('City') as HTMLInputElement).value).toBe('深圳')
    expect((screen.getByLabelText('Country') as HTMLInputElement).value).toBe('中国')
    expect((screen.getByLabelText('Things AI should know') as HTMLTextAreaElement).value).toBe(' Prefer concise answers')
    expect((screen.getByTestId('timezone-select') as HTMLSelectElement).value).toBe('Asia/Shanghai')
  })

  it('debounces edits into a single save roughly 500ms after typing stops', async () => {
    renderPage()
    const city = await screen.findByLabelText('City')
    await sleep(150)
    fireEvent.change(city, { target: { value: 'Hangzhou' } })
    fireEvent.change(city, { target: { value: 'Suzhou' } })
    // Still inside the debounce window: nothing written yet
    await sleep(200)
    expect(writeCount).toBe(0)
    // Outlast the 500ms debounce plus the save round-trip
    await waitFor(() => {
      expect(writeCount).toBe(1)
    }, { timeout: 3000 })
    expect(JSON.parse(storedContent).location.city).toBe('Suzhou')
    expect(JSON.parse(storedContent).name).toBe('Tester')
  })

  it('POO-391 review-A H2: switching to "follow system" serializes the timezone as an empty string (the handler deletes the key)', async () => {
    renderPage()
    const select = (await screen.findByTestId('timezone-select')) as HTMLSelectElement
    expect(select.value).toBe('Asia/Shanghai')
    await sleep(150)
    fireEvent.change(select, { target: { value: '' } })
    await waitFor(() => {
      expect(writeCount).toBe(1)
    }, { timeout: 3000 })
    const saved = JSON.parse(storedContent)
    expect(saved.timezone).toBe('')
    expect(saved.name).toBe('Tester')
  })

  it('POO-391 review-A H2: no edits — unmount writes nothing', async () => {
    renderPage()
    await screen.findByLabelText('Name')
    // Wait out the initial-load grace period with zero field changes
    await sleep(150)
    cleanup()
    // Outlast what a debounced or unmount flush would need to fire
    await sleep(700)
    expect(writeCount).toBe(0)
    expect(storedContent).toBe(JSON.stringify({ name: 'Tester', timezone: 'Asia/Shanghai', notes: 'original' }))
  })

  it('POO-391 review-A H2: clearing the name serializes it as an empty string (the handler deletes the key)', async () => {
    renderPage()
    const name = await screen.findByLabelText('Name')
    await sleep(150)
    fireEvent.change(name, { target: { value: '' } })
    await waitFor(() => {
      expect(writeCount).toBe(1)
    }, { timeout: 3000 })
    expect(JSON.parse(storedContent).name).toBe('')
  })

  it('shows an unrecognized stored timezone as "follow system"', async () => {
    storedContent = JSON.stringify({ name: 'Tester', timezone: 'Mars/Olympus' })
    renderPage()
    const select = (await screen.findByTestId('timezone-select')) as HTMLSelectElement
    expect(select.value).toBe('')
    const followOption = select.options[0] as HTMLOptionElement
    expect(followOption.value).toBe('')
    expect(followOption.textContent).toContain('Follow system')
  })

  it('shows an inline error and keeps the typed content when auto-save fails', async () => {
    writeResult = () => ({ success: false, path: '/tmp/preferences.json', error: 'disk full' })
    renderPage()
    const city = await screen.findByLabelText('City')
    await sleep(150)
    fireEvent.change(city, { target: { value: 'Hangzhou' } })
    await waitFor(() => {
      expect(screen.getByTestId('profile-save-error')).toBeTruthy()
    }, { timeout: 3000 })
    expect(toastError).toHaveBeenCalledTimes(1)
    // Nothing was silently lost — the field still holds the edit
    expect((city as HTMLInputElement).value).toBe('Hangzhou')
  })
})

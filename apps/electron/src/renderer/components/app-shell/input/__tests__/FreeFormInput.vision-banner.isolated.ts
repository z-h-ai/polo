/** POO-286 review R2 focus test: the pre-flight image-support banner must
 *  offer the "enable" action ONLY on connections the renderer may actually
 *  change. Admin-managed connections are server-refused on save
 *  ("Admin-managed connections can only be changed by syncing with Admin"),
 *  so for them the button would be a guaranteed dead end (e.g. glm-5.3 /
 *  deepseek-v4-pro in managed spaces after U10c) — the banner still shows,
 *  just without the action.
 *
 *  Two layers, one file:
 *  1. the REAL `ImageSupportWarningBanner` — button present with `onEnable`,
 *     absent without it (the banner owns the button);
 *  2. FreeFormInput wiring — `onEnable` rides only when the effective
 *     connection is NOT admin-managed (captured via a prop-recording stub). */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
import type { ReactElement } from 'react'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'

if (typeof window === 'undefined') {
  GlobalRegistrator.register({
    settings: {
      navigator: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      },
    },
  })
}
setupI18n()

mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: 'data:application/javascript,' }))
mock.module('@sentry/electron/renderer', () => new Proxy({}, { get: () => () => {} }))
mock.module('@/components/ui/rich-text-input', () => ({
  RichTextInput: (props: { value?: string }) => createElement('div', { 'data-testid': 'rich-input-stub' }, props.value ?? ''),
}))
mock.module('@/components/ServerDirectoryBrowser', () => ({ ServerDirectoryBrowser: () => null }))
mock.module('@/components/app-shell/AttachmentPreview', () => ({
  AttachmentPreview: () => null,
}))
mock.module('@/components/chat/ElementReferenceChips', () => ({ ElementReferenceChips: () => null }))
mock.module('@/components/project-context/ProjectAssetChip', () => ({ ProjectAssetDraftChips: () => null }))
mock.module('@/components/project-context/AssetMentionPopover', () => ({
  AssetMentionPopover: () => null,
  useAssetMention: () => ({
    isOpen: false,
    handleInputChanged: () => false,
    handleKeyDown: () => false,
    choose: () => {},
    close: () => {},
  }),
}))
mock.module('@/components/ui/EditPopover', () => ({ EditPopover: () => null, getEditConfig: () => null }))
mock.module('@/components/ui/label-icon', () => ({ LabelIcon: () => createElement('span') }))
mock.module('@/context/EscapeInterruptContext', () => ({
  useEscapeInterrupt: () => ({ showEscapeOverlay: false }),
  EscapeInterruptProvider: (props: { children?: React.ReactNode }) => props.children ?? null,
}))
mock.module('@/components/app-shell/input/ToolbarStatusSlot', () => ({ ToolbarStatusSlot: () => null }))

// The REAL banner is imported FIRST so layer-1 tests render the actual
// component; the module is mocked right after for the FreeFormInput wiring.
const { ImageSupportWarningBanner } = await import('../ImageSupportWarningBanner')

let bannerProps: Record<string, unknown> | null = null
mock.module('@/components/app-shell/input/ImageSupportWarningBanner', () => ({
  ImageSupportWarningBanner: (props: Record<string, unknown>) => {
    bannerProps = props
    return createElement('div', { 'data-testid': 'vision-banner-stub' })
  },
}))

const { TooltipProvider } = await import('@polo-ai/ui')
const { cleanup, render, screen } = await import('@testing-library/react')
const { FreeFormInput } = await import('../FreeFormInput')
const { AppShellProvider } = await import('@/context/AppShellContext')
const { I18nextProvider } = await import('react-i18next')

/** Renders under the shared i18n instance — `useTranslation()` inside the
 *  banner resolves through the provider, not the react-i18next default. */
function renderWithI18n(element: ReactElement) {
  return render(createElement(
    I18nextProvider as unknown as (props: { i18n: unknown; children?: ReactElement }) => ReactElement,
    { i18n },
    element,
  ))
}

beforeEach(() => { bannerProps = null; cleanup() })
afterEach(() => { cleanup() })

/** A pi_compat connection whose `text-model` is explicitly image-blind. */
function makeConnection(managedBy?: 'admin') {
  return {
    slug: managedBy === 'admin' ? 'polo-space-space-1' : 'custom-conn',
    name: managedBy === 'admin' ? 'Managed Space Connection' : 'Custom Connection',
    providerType: 'pi_compat',
    authType: 'api_key_with_endpoint',
    ...(managedBy === 'admin' ? { managedBy: 'admin' as const } : {}),
    baseUrl: 'https://gateway.example.test/v1',
    models: [{ id: 'text-model', name: 'Text Model', supportsImages: false }],
    customEndpoint: { api: 'openai-completions', supportsImages: true },
    createdAt: Date.now(),
  }
}

function mountFreeFormInput(connection: ReturnType<typeof makeConnection>) {
  const appShellValue = {
    llmConnections: [connection],
    workspaces: [],
    sessionStatuses: [],
    pendingPermissions: new Map(),
    pendingCredentials: new Map(),
  }
  return render(createElement(
    TooltipProvider as unknown as (props: { children?: ReactElement }) => ReactElement,
    {},
    createElement(
      I18nextProvider as unknown as (props: { i18n: unknown; children?: ReactElement }) => ReactElement,
      { i18n },
      createElement(
        AppShellProvider as unknown as (props: { value: unknown; children?: ReactElement }) => ReactElement,
        { value: appShellValue },
        createElement(FreeFormInput, {
          currentModel: 'text-model',
          inputValue: '',
          onInputChange: () => {},
          onSubmit: () => {},
          // A staged image is what arms the pre-flight vision check.
          attachmentsValue: [{ type: 'image', path: '/x/shot.png', name: 'shot.png', mimeType: 'image/png', size: 10 }],
        } as never),
      ),
    ),
  ))
}

describe('ImageSupportWarningBanner (real component)', () => {
  it('renders the enable action when onEnable is provided', () => {
    renderWithI18n(createElement(ImageSupportWarningBanner, { modelName: 'glm-5.3', onEnable: () => {} }))
    const action = String(i18n.t('chat.imageWarning.action'))
    expect(screen.getByRole('button').textContent).toBe(action)
    expect(screen.getByText(String(i18n.t('chat.imageWarning.title', { modelName: 'glm-5.3' })))).toBeTruthy()
  })

  it('renders WITHOUT the enable button when onEnable is omitted — banner text stays (R2)', () => {
    renderWithI18n(createElement(ImageSupportWarningBanner, { modelName: 'glm-5.3' }))
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.getByText(String(i18n.t('chat.imageWarning.title', { modelName: 'glm-5.3' })))).toBeTruthy()
  })
})

describe('FreeFormInput vision banner wiring (R2: managed connections get no enable action)', () => {
  it('passes NO onEnable for an admin-managed connection — the banner itself still shows', () => {
    mountFreeFormInput(makeConnection('admin'))
    expect(screen.getByTestId('vision-banner-stub')).toBeTruthy()
    expect(bannerProps).not.toBeNull()
    expect(bannerProps!.onEnable).toBeUndefined()
  })

  it('passes onEnable for a non-managed pi_compat connection', () => {
    mountFreeFormInput(makeConnection(undefined))
    expect(screen.getByTestId('vision-banner-stub')).toBeTruthy()
    expect(typeof bannerProps!.onEnable).toBe('function')
  })

  it('renders no banner at all when the staged model reports image support', () => {
    const connection = makeConnection('admin')
    mountFreeFormInput({
      ...connection,
      models: [{ id: 'text-model', name: 'Text Model', supportsImages: true }],
    })
    expect(screen.queryByTestId('vision-banner-stub')).toBeNull()
    expect(bannerProps).toBeNull()
  })
})

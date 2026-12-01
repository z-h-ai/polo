/** POO-221 D3/D5: the desktop composer renders ChatInputZone-owned toolbar
 * slots — the leading slot (permission-mode + session-state) after the attach
 * button in the LEFT group, the trailing slot (「信息」) as the first item of
 * the RIGHT group — and the textarea starts at ~two lines (min-h-[64px],
 * pt-3 pb-2). compactMode renders NEITHER slot and keeps the original
 * textarea footprint (min-h-[88px], pt-4 pb-3). The real FreeFormInput is
 * mounted; heavy leaves stubbed at the module boundary like the submit-gate
 * harness. */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { createElement } from 'react'
import type { ReactElement } from 'react'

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

// Same boundary stubs as FreeFormInput.submit-gate.isolated.ts — this
// contract only exercises slot placement + textarea sizing.
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({
  default: 'data:application/javascript,',
}))
mock.module('@sentry/electron/renderer', () => new Proxy({}, {
  get: () => () => {},
}))
mock.module('@/components/ui/rich-text-input', () => ({
  RichTextInput: (props: { value?: string; onInput?: (e: unknown) => void; className?: string; 'data-testid'?: string; placeholder?: string | string[] }) =>
    createElement('div', {
      'data-testid': props['data-testid'] ?? 'rich-input-stub',
      className: props.className,
      'data-placeholder': Array.isArray(props.placeholder)
        ? `rotating:${props.placeholder.length}`
        : (props.placeholder ?? ''),
    }, props.value ?? ''),
}))
mock.module('@/components/ServerDirectoryBrowser', () => ({
  ServerDirectoryBrowser: () => null,
}))
mock.module('@/components/app-shell/AttachmentPreview', () => ({
  AttachmentPreview: (props: { attachments?: unknown[] }) =>
    createElement('div', { 'data-testid': 'attachment-preview-stub', 'data-count': String(props.attachments?.length ?? 0) }),
}))
mock.module('@/components/chat/ElementReferenceChips', () => ({
  ElementReferenceChips: () => null,
}))
mock.module('@/components/project-context/ProjectAssetChip', () => ({
  ProjectAssetDraftChips: () => null,
}))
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
mock.module('@/components/ui/EditPopover', () => ({
  EditPopover: () => null,
  getEditConfig: () => null,
}))
mock.module('@/components/ui/label-icon', () => ({
  LabelIcon: () => createElement('span', { 'data-testid': 'label-icon-stub' }),
}))
mock.module('@/context/EscapeInterruptContext', () => ({
  useEscapeInterrupt: () => ({ showEscapeOverlay: false }),
  EscapeInterruptProvider: (props: { children?: React.ReactNode }) => props.children ?? null,
}))
mock.module('@/components/app-shell/input/ToolbarStatusSlot', () => ({
  ToolbarStatusSlot: () => null,
}))

// Tooltip surfaces need the provider — the production shell mounts one.
const { TooltipProvider } = await import('@polo-ai/ui')
const { cleanup, render, screen } = await import('@testing-library/react')
const { FreeFormInput } = await import('../FreeFormInput')
const { I18nextProvider } = await import('react-i18next')

const DOCUMENT_POSITION_FOLLOWING = 4 // Node.DOCUMENT_POSITION_FOLLOWING

function mount(extra: Record<string, unknown>): { unmount: () => void } {
  const view = render(createElement(TooltipProvider as unknown as (props: { children?: ReactElement }) => ReactElement, {}, createElement(I18nextProvider as unknown as (props: { i18n: unknown; children?: ReactElement }) => ReactElement, { i18n }, createElement(
    FreeFormInput,
    {
      currentModel: '',
      inputValue: '',
      onInputChange: () => {},
      onSubmit: () => {},
      ...extra,
    } as never,
  ))))
  return { unmount: view.unmount }
}

function richInput(): Element {
  const el = document.querySelector('[data-testid="rich-input-stub"]')
  if (!el) throw new Error('rich-input-stub not found')
  return el
}

function attachButton(): Element {
  // Desktop attach badge label is chat.attachFiles (compact uses chat.attach).
  const el = document.querySelector(`[aria-label="${i18n.t('chat.attachFiles')}"]`)
  if (!el) throw new Error('attach-files button not found')
  return el
}

function sendButton(): Element {
  const el = document.querySelector('[data-tutorial="send-button"]')
  if (!el) throw new Error('send button not found')
  return el
}

beforeEach(() => {
  cleanup()
})

afterEach(() => {
  cleanup()
})

describe('FreeFormInput toolbar slots (POO-221 D3)', () => {
  it('desktop: leading slot renders after the attach button, trailing slot sits in the right group before send; textarea starts at two lines', () => {
    const { unmount } = mount({
      toolbarLeadingSlot: createElement('span', { 'data-testid': 'lead' }),
      toolbarTrailingSlot: createElement('span', { 'data-testid': 'trail' }),
    })
    const lead = screen.getByTestId('lead')
    const trail = screen.getByTestId('trail')

    // lead comes AFTER the attach-files button in document order (left group).
    expect(attachButton().compareDocumentPosition(lead) & DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // lead lives in the desktop left group (min-w-32 wrapper).
    expect(lead.parentElement?.className).toContain('min-w-32')

    // trail comes BEFORE the send button in document order (right group).
    expect(trail.compareDocumentPosition(sendButton()) & DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // trail lives in the right group (shrink-0 wrapper).
    expect(trail.parentElement?.className).toContain('shrink-0')

    // POO-221 D5: desktop textarea starts at ~two lines.
    expect(richInput().className).toContain('min-h-[64px]')
    expect(richInput().className).toContain('pt-3')
    expect(richInput().className).toContain('pb-2')
    unmount()
  })

  it('compact: neither slot renders and the textarea keeps its original footprint', () => {
    const { unmount } = mount({
      compactMode: true,
      toolbarLeadingSlot: createElement('span', { 'data-testid': 'lead' }),
      toolbarTrailingSlot: createElement('span', { 'data-testid': 'trail' }),
    })
    expect(screen.queryByTestId('lead')).toBeNull()
    expect(screen.queryByTestId('trail')).toBeNull()
    // compact keeps the original min-height/padding.
    expect(richInput().className).toContain('min-h-[88px]')
    expect(richInput().className).toContain('pt-4')
    expect(richInput().className).toContain('pb-3')
    unmount()
  })

  it('POO-221 D5: desktop container is a flex column (no line box above the editor), compact is untouched', () => {
    // Desktop: the closed inline-menu anchors (inline-flex spans) must not
    // generate an empty line box — the container lays out as a column.
    const { unmount: unmountDesktop } = mount({})
    const desktopContainer = document.querySelector('form > div')
    expect(desktopContainer).toBeTruthy()
    expect(desktopContainer!.className).toContain('flex flex-col')
    unmountDesktop()

    // Compact keeps the original block layout.
    const { unmount: unmountCompact } = mount({ compactMode: true })
    const compactContainer = document.querySelector('form > div')
    expect(compactContainer).toBeTruthy()
    expect(compactContainer!.className).not.toContain('flex flex-col')
    unmountCompact()
  })
})

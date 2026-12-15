/**
 * POO-372 — the DOM ordering of inline render_ui cards around the assistant's
 * final reply, on the REAL TurnCard. Unit tests (genui-placement.test.ts) pin
 * the split logic; this file pins what the user actually sees: an action card
 * (action-buttons) renders BELOW the reply, a display card (stat-card) ABOVE
 * it. Happy-dom + testing-library over the real module; heavy leaves
 * (markdown renderer, motion, i18n wiring) are mocked at their boundaries —
 * same harness family as genui-card-insert-submit.isolated.ts and the
 * electron ChatDisplay.jump-to-latest.isolated.ts.
 * Run per-file:
 * `bun test --isolate ./packages/ui/src/components/chat/__tests__/genui-card-reply-order.isolated.ts`
 */

import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
if (typeof window === 'undefined') GlobalRegistrator.register()

const React = await import('react')
const { createElement: h } = React
const { render, cleanup } = await import('@testing-library/react')
const { I18nextProvider } = await import('react-i18next')
const i18next = (await import('i18next')).default
if (!i18next.isInitialized) await i18next.init({ lng: 'en', resources: {} })

// Localized leaves: the reply body renders through ../markdown; a plain
// placeholder keeps the harness focused on ORDER, not markdown fidelity.
mock.module('../markdown', () => ({
  Markdown: ({ children }: { children?: React.ReactNode }) =>
    h('div', { 'data-testid': 'mock-markdown' }, children),
  StreamingMarkdown: ({ children }: { children?: React.ReactNode }) =>
    h('div', { 'data-testid': 'mock-markdown' }, children),
  CollapsibleMarkdownProvider: ({ children }: { children?: React.ReactNode }) => children,
}))
// Motion animations are irrelevant to ordering; flatten to plain elements.
// ImageCardStack (pulled in via ../markdown's module graph) also imports
// `easeIn`/`mix`, so the mock has to cover them. Motion-only props are
// stripped so they don't leak into the DOM as unknown attributes.
const MOTION_ONLY_PROPS = ['initial', 'animate', 'exit', 'transition', 'variants', 'whileHover', 'whileTap', 'whileFocus', 'whileDrag', 'whileInView', 'layout', 'layoutId']
const stripMotionProps = (props: Record<string, unknown>) => {
  const rest = { ...props }
  for (const key of MOTION_ONLY_PROPS) delete rest[key]
  return rest
}
mock.module('motion/react', () => ({
  AnimatePresence: ({ children }: { children?: React.ReactNode }) => children,
  motion: {
    div: React.forwardRef(({ children, ...props }: any, ref: any) =>
      h('div', { ...stripMotionProps(props), ref }, children)),
    span: ({ children, ...props }: any) => h('span', stripMotionProps(props), children),
  },
  easeIn: (t: number) => t,
  easeOut: (t: number) => t,
  easeInOut: (t: number) => t,
  mix: (a: number, _b: number, t: number) => a + (0 - a) * t,
  wrap: (min: number, max: number, v: number) => v,
  animate: () => ({ stop: () => {} }),
  useMotionValue: (initial: number) => ({ get: () => initial, set: () => {}, on: () => () => {} }),
  useTransform: () => ({ get: () => 0, set: () => {}, on: () => () => {} }),
}))
// TurnCard reads translations through both react-i18next and the bare i18next
// default instance; key-returning stubs keep assertions readable.
mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
  I18nextProvider: ({ children }: { children?: React.ReactNode }) => children,
}))
// Markdown's pdf block imports the pdfjs worker Vite-style; bun needs a stub.
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: 'data:application/pdf' }))

const { TurnCard } = await import('../TurnCard')
const { PlatformProvider } = await import('../../../context/PlatformContext')

import type { ActivityItem } from '../TurnCard'

const SESSION = 'sess-reply-order'

const BUTTONS = {
  id: 'b1',
  type: 'action-buttons',
  title: 'Next steps',
  buttons: [{ id: 'go', label: 'Go deeper', action: { kind: 'send-message', prompt: 'go on' } }],
}
const STAT = { id: 's1', type: 'stat-card', title: 'Revenue', label: 'Q3', value: 42 }

function activity(partial: Partial<ActivityItem> & { id: string }): ActivityItem {
  return {
    type: 'tool',
    status: 'completed',
    timestamp: 1,
    ...partial,
  } as ActivityItem
}

function mountTurn(props: { activities: ActivityItem[]; responseText: string }) {
  return render(
    h(PlatformProvider as unknown as (props: { children?: React.ReactNode }) => React.ReactElement, null,
      h(I18nextProvider as unknown as (props: { i18n: unknown; children?: React.ReactNode }) => React.ReactElement,
        { i18n: i18next },
        h(TurnCard, {
          sessionId: SESSION,
          turnId: 'turn-order',
          activities: props.activities,
          response: { text: props.responseText, isStreaming: false },
          isStreaming: false,
          isComplete: true,
          defaultExpanded: true,
          animateResponse: false,
        }),
      ),
    ),
  )
}

/** Document order check: does `a` come before `b` in the rendered DOM? */
function comesBefore(a: Element, b: Element): boolean {
  return (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
}

/** The single inline card group of the scenario (GenUICard's wrapper). */
const cardNode = (container: HTMLElement) =>
  container.querySelector('.space-y-2[data-search-exclude="true"]') as Element | null
/** The reply body (ResponseCard's content area wrapping the mocked Markdown). */
const replyNode = (container: HTMLElement) =>
  container.querySelector('[data-search-root="response"]') as Element | null

afterEach(cleanup)

describe('POO-372 card placement around the reply (real TurnCard)', () => {
  it('action-buttons render BELOW the reply (intermediate text → card → reply)', () => {
    const { container } = mountTurn({
      activities: [
        activity({ id: 'a-text', type: 'intermediate', status: 'completed', content: 'Let me show the options.', timestamp: 1 }),
        activity({ id: 'a-ui', toolName: 'mcp__session__render_ui', toolInput: { components: [BUTTONS] }, timestamp: 2 }),
      ],
      responseText: 'Here is my answer.',
    })
    const card = cardNode(container)
    const reply = replyNode(container)
    expect(card).not.toBeNull()
    expect(reply).not.toBeNull()
    // The action card carries the button.
    expect(card!.textContent).toContain('Go deeper')
    // Reply first, card after.
    expect(comesBefore(reply!, card!)).toBe(true)
    expect(comesBefore(card!, reply!)).toBe(false)
  })

  it('stat-card renders ABOVE the reply (card → reply)', () => {
    const { container } = mountTurn({
      activities: [
        activity({ id: 'a-ui', toolName: 'mcp__session__render_ui', toolInput: { components: [STAT] }, timestamp: 1 }),
      ],
      responseText: 'Revenue is holding up.',
    })
    const card = cardNode(container)
    const reply = replyNode(container)
    expect(card).not.toBeNull()
    expect(reply).not.toBeNull()
    expect(card!.textContent).toContain('Revenue')
    expect(comesBefore(card!, reply!)).toBe(true)
    expect(comesBefore(reply!, card!)).toBe(false)
  })
})

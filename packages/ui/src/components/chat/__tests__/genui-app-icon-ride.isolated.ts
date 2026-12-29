/**
 * POO-543 (HOME5F-03 follow-up) — the icon the model picks for generate_app
 * must ride from the tool input all the way onto <GenUiAppCard>. TurnCard
 * already parses the icon into `genUiAppCalls` (POO-539 Q13-A); what was
 * missing is the JSX hand-off, so both save targets wrote a NULL icon and
 * every card fell back to the initial letter (observed 3/3 in acceptance).
 * The card consumes the icon only inside its save payloads, so there is
 * nothing to assert in the DOM: spy on the card module and pin the props.
 * Same harness family as genui-card-reply-order.isolated.ts.
 * Run per-file:
 * `bun test --isolate ./packages/ui/src/components/chat/__tests__/genui-app-icon-ride.isolated.ts`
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

mock.module('../markdown', () => ({
  Markdown: ({ children }: { children?: React.ReactNode }) =>
    h('div', { 'data-testid': 'mock-markdown' }, children),
  StreamingMarkdown: ({ children }: { children?: React.ReactNode }) =>
    h('div', { 'data-testid': 'mock-markdown' }, children),
  CollapsibleMarkdownProvider: ({ children }: { children?: React.ReactNode }) => children,
}))
// Motion-only props are stripped so they don't leak into the DOM as unknown
// attributes (same stripping as the reply-order harness).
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
mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
  I18nextProvider: ({ children }: { children?: React.ReactNode }) => children,
}))
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: 'data:application/pdf' }))

// Spy on the card: keep every other export of the module real (TurnCard uses
// mergeGenUiAppCalls / parseGenUiAppInput / parseGenUiAppResult from it) and
// replace only the component, recording the props it was handed.
const realCard = await import('../GenUiAppCard')
const seenProps: Array<Record<string, unknown>> = []
mock.module('../GenUiAppCard', () => ({
  ...realCard,
  GenUiAppCard: (props: Record<string, unknown>) => {
    seenProps.push(props)
    return h('div', { 'data-testid': 'spy-app-card', 'data-app': String(props.appId) })
  },
}))

const { TurnCard } = await import('../TurnCard')
const { PlatformProvider } = await import('../../../context/PlatformContext')

import type { ActivityItem } from '../TurnCard'

const SESSION = 'sess-icon-ride'

function activity(partial: Partial<ActivityItem> & { id: string }): ActivityItem {
  return {
    type: 'tool',
    status: 'completed',
    timestamp: 1,
    ...partial,
  } as ActivityItem
}

function genAppActivity(id: string, icon: unknown, appId = `app-${id}`): ActivityItem {
  return activity({
    id,
    toolName: 'mcp__session__generate_app',
    toolInput: {
      title: 'Receipt Scanner',
      html: '<html><body>app</body></html>',
      ...(icon === undefined ? {} : { icon }),
    },
    content: `[genui-app id="${appId}" version="1" path="/bundles/${appId}/index.html"]`,
  })
}

function mountTurn(activities: ActivityItem[]) {
  return render(
    h(PlatformProvider as unknown as (props: { children?: React.ReactNode }) => React.ReactElement, null,
      h(I18nextProvider as unknown as (props: { i18n: unknown; children?: React.ReactNode }) => React.ReactElement,
        { i18n: i18next },
        h(TurnCard, {
          sessionId: SESSION,
          turnId: 'turn-icon-ride',
          activities,
          response: { text: 'Here is your app.', isStreaming: false },
          isStreaming: false,
          isComplete: true,
          defaultExpanded: true,
          animateResponse: false,
        }),
      ),
    ),
  )
}

const spyCards = (container: HTMLElement) =>
  Array.from(container.querySelectorAll('[data-testid="spy-app-card"]'))

afterEach(cleanup)
afterEach(() => { seenProps.length = 0 })

describe('POO-543: the picked icon rides onto GenUiAppCard', () => {
  it('a well-shaped tool-input icon reaches the card prop', () => {
    const { container } = mountTurn([genAppActivity('a1', { glyph: 'ReceiptText', palette: 3 })])
    expect(spyCards(container).length).toBe(1)
    expect(seenProps).toHaveLength(1)
    expect(seenProps[0].icon).toEqual({ glyph: 'ReceiptText', palette: 3 })
  })

  it('a missing icon still mounts the card (Q13-A fallback stays legal)', () => {
    mountTurn([genAppActivity('a2', undefined)])
    expect(seenProps).toHaveLength(1)
    expect(seenProps[0].icon).toBeUndefined()
  })

  it('a malformed icon shape is dropped, not carried (parse contract)', () => {
    mountTurn([genAppActivity('a3', { glyph: 42, palette: 'x' })])
    expect(seenProps).toHaveLength(1)
    expect(seenProps[0].icon).toBeUndefined()
  })

  it('two calls carry their own icons — no cross-talk', () => {
    mountTurn([
      genAppActivity('a4', { glyph: 'Calculator', palette: 0 }, 'app-a4'),
      genAppActivity('a5', { glyph: 'ScrollText', palette: 6 }, 'app-a5'),
    ])
    expect(seenProps).toHaveLength(2)
    const byApp = new Map(seenProps.map(props => [String(props.appId), props.icon]))
    expect(byApp.get('app-a4')).toEqual({ glyph: 'Calculator', palette: 0 })
    expect(byApp.get('app-a5')).toEqual({ glyph: 'ScrollText', palette: 6 })
  })
})

/**
 * POO-434 U5 — 回复卡外观契约（安静纸面）on the REAL TurnCard:
 *
 * 完成态与流式容器都是「白面加细边」（Q4-B）：--surface 白面 + 1px 细边，
 * 无 shadow-minimal 阴影；容器类名只允许 ESLint no-nonstandard-shadows
 * 白名单里的 shadow 类（这里一个都不该有）与 Tailwind 刻度圆角，
 * 不出现 shadow-[…] / rounded-[…] 任意值。用户自己的消息气泡不在
 * TurnCard 内，本契约不约束。
 *
 * Harness family: TurnCard.stream-markdown-preview.isolated.ts（real TurnCard；
 * markdown、motion、react-i18next、pdfjs 在模块边界 mock——本文件不需要
 * DevTools hook 与假计时器，只读容器的 className）。
 * Run per-file: `bun test --isolate ./packages/ui/src/components/chat/__tests__/TurnCard.quiet-paper-face.isolated.ts`
 */
import { describe, expect, it, jest, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
if (typeof window === 'undefined') GlobalRegistrator.register()

const React = await import('react')
const { createElement: h } = React
const { render, cleanup } = await import('@testing-library/react')

const MockMarkdown = ({ children }: { children?: React.ReactNode }) =>
  h('div', { 'data-testid': 'mock-markdown' }, children)
// The specifier must RESOLVE to the same module TurnCard imports ('../markdown'
// relative to packages/ui/src/components/chat/ → markdown/index.ts).
mock.module('../../markdown/index.ts', () => ({
  Markdown: MockMarkdown,
  ShallowMemoMarkdown: React.memo(MockMarkdown),
  StreamingMarkdown: MockMarkdown,
  CollapsibleMarkdownProvider: ({ children }: { children?: React.ReactNode }) => children,
}))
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

const { TurnCard } = await import('../TurnCard')
const { PlatformProvider } = await import('../../../context/PlatformContext')

const onOpenFile = () => {}
const onOpenUrl = () => {}
const onOpenSourceUrl = () => {}

/** ≥60 词 + streamStartTime 钉在过去：shouldShowContent 直接放行（HIGH_WORD_COUNT，
 * 已过 500ms buffer），流式容器确定性挂载，不进 buffering 的 null 分支。 */
const STREAM_TEXT = Array.from({ length: 66 }, (_, i) => `word${i}`).join(' ')

const mountCard = (props: {
  response: { text: string; isStreaming: boolean; streamStartTime: number; messageId: string }
  isStreaming: boolean
  isComplete: boolean
}) => {
  const card = h(TurnCard, {
    sessionId: 'sess-quiet-face',
    turnId: 'turn-quiet-face',
    activities: [],
    response: props.response,
    isStreaming: props.isStreaming,
    isComplete: props.isComplete,
    onOpenFile,
    onOpenUrl,
    onOpenSourceUrl,
    animateResponse: false,
  } as never)
  return h(PlatformProvider as unknown as (props: { children?: React.ReactNode }) => React.ReactElement, null, card)
}

/** 回复卡容器（完成态与流式共用同一张「白面加细边」的脸）。
 * 复审 L5(c): the selector pins the container's own class signature — a
 * plain `[class*="bg-surface"]` would also match an inner descendant that
 * merely carries the class. */
const faceContainer = () =>
  document.querySelector('div.bg-surface.border.border-border.rounded-lg') as HTMLElement | null

/** 安静纸面契约：白面 + 细边、无阴影、类名不越白名单/刻度。 */
const expectQuietPaperFace = (label: string) => {
  const container = faceContainer()
  expect(container, `${label}: bg-surface 容器存在`).not.toBeNull()
  const classes = container!.classList
  // 白面：--surface（不是旧 bg-background）。
  expect(classes.contains('bg-surface')).toBe(true)
  expect(classes.contains('bg-background')).toBe(false)
  // 细边：border + border-border（1px，用现有边框令牌）。
  expect(classes.contains('border')).toBe(true)
  expect(classes.contains('border-border')).toBe(true)
  // 无阴影：不挂任何 shadow 工具类（shadow-minimal 已去），也不允许
  // shadow-[…] 任意值——no-nonstandard-shadows 白名单外零容忍。
  for (const name of classes) {
    expect(name.startsWith('shadow-'), `${label}: 出现非白名单 shadow 类 ${name}`).toBe(false)
  }
  // 圆角在刻度上：rounded-lg（8px），不再 rounded-[8px] 任意值。
  expect(classes.contains('rounded-lg')).toBe(true)
  expect(classes.contains('rounded-[8px]')).toBe(false)
}

describe('POO-434 U5 — 回复卡外观契约（安静纸面：白面加细边，无阴影）', () => {
  it('完成态容器：bg-surface + border-border 细边，无 shadow-minimal 阴影，类名不越白名单', () => {
    render(mountCard({
      response: { text: 'Completed answer', isStreaming: false, streamStartTime: 0, messageId: 'm-1' },
      isStreaming: false,
      isComplete: true,
    }))
    expect(document.querySelector('[data-testid="mock-markdown"]')).not.toBeNull()
    expectQuietPaperFace('完成态')
    cleanup()
  })

  it('流式容器：与完成态同脸（bg-surface + 细边，无阴影）', () => {
    render(mountCard({
      response: { text: STREAM_TEXT, isStreaming: true, streamStartTime: Date.now() - 1000, messageId: 'm-1' },
      isStreaming: true,
      isComplete: false,
    }))
    expect(document.querySelector('[data-testid="mock-markdown"]')).not.toBeNull()
    expectQuietPaperFace('流式')
    cleanup()
  })
})

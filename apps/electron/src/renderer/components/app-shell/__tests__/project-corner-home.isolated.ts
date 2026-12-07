/** POO-301: `resolveProjectCornerHomeHost` truth table — the corner 返回首页
 * button lives in the LEFTMOST VISIBLE column's header, exactly one instance
 * in every layout:
 *
 * - non-project tab → null in every layout (no corner button at all);
 * - compact (<768) → 'navigator' (the full-width list header, precedence over
 *   sidebar/overlay);
 * - floating list overlay open → 'navigator' (covers whatever column is
 *   before it);
 * - desktop, sidebar visible → 'sidebar' (the ProjectTabSidebar identity
 *   header) — with the list as a column OR collapsed-overlay-closed;
 * - desktop, no sidebar, list as a permanent column → 'navigator';
 * - everything else (overlay closed, navigation auto-hidden, focused mode)
 *   → 'panel' (the first content panel header).
 *
 * Pure function — no DOM, no React render. The module also exports
 * ProjectTabHomeButton, whose PanelHeaderCenterButton pulls the @polo-ai/ui
 * barrel (pdfjs ?url pipeline + Sentry) — stub both at the module edge like
 * every other isolated harness. Module-load only.
 */
import { describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

// Same registration the mounted harnesses use: pdfjs (pulled transitively by
// the @polo-ai/ui barrel) needs DOM globals even at module-load time.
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

mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({
  default: 'data:application/javascript,',
}))
mock.module('@sentry/electron/renderer', () => new Proxy({}, {
  get: () => () => {},
}))

const { resolveProjectCornerHomeHost } = await import('../project-corner-home')

type HostParams = Parameters<typeof resolveProjectCornerHomeHost>[0]

/** Desktop project tab, nothing visible but the panel (focused mode). */
const BASE: HostParams = {
  isProjectTab: true,
  isAutoCompact: false,
  isAssistantSidebarVisible: false,
  isSessionListColumnVisible: false,
  navigatorAsOverlay: false,
  navigatorOverlayOpen: false,
}

describe('resolveProjectCornerHomeHost (POO-301 真值表)', () => {
  it('非项目页签：任何布局都返回 null——按钮一枚都不渲染', () => {
    expect(resolveProjectCornerHomeHost({ ...BASE, isProjectTab: false })).toBeNull()
    expect(resolveProjectCornerHomeHost({ ...BASE, isProjectTab: false, isAutoCompact: true })).toBeNull()
    expect(resolveProjectCornerHomeHost({ ...BASE, isProjectTab: false, navigatorAsOverlay: true, navigatorOverlayOpen: true })).toBeNull()
    expect(resolveProjectCornerHomeHost({ ...BASE, isProjectTab: false, isAssistantSidebarVisible: true })).toBeNull()
    expect(resolveProjectCornerHomeHost({ ...BASE, isProjectTab: false, isSessionListColumnVisible: true })).toBeNull()
  })

  it('窄屏 isAutoCompact：恒为 navigator（compact 压过侧栏与浮层）', () => {
    expect(resolveProjectCornerHomeHost({ ...BASE, isAutoCompact: true })).toBe('navigator')
    expect(resolveProjectCornerHomeHost({ ...BASE, isAutoCompact: true, isAssistantSidebarVisible: true })).toBe('navigator')
    expect(resolveProjectCornerHomeHost({ ...BASE, isAutoCompact: true, navigatorAsOverlay: true, navigatorOverlayOpen: true })).toBe('navigator')
    expect(resolveProjectCornerHomeHost({ ...BASE, isAutoCompact: true, navigatorAsOverlay: true, navigatorOverlayOpen: false })).toBe('navigator')
  })

  it('会话列表浮层打开：navigator（浮层盖过左侧任何列）', () => {
    expect(resolveProjectCornerHomeHost({ ...BASE, navigatorAsOverlay: true, navigatorOverlayOpen: true })).toBe('navigator')
    expect(resolveProjectCornerHomeHost({ ...BASE, navigatorAsOverlay: true, navigatorOverlayOpen: true, isAssistantSidebarVisible: true })).toBe('navigator')
    expect(resolveProjectCornerHomeHost({ ...BASE, navigatorAsOverlay: true, navigatorOverlayOpen: true, isSessionListColumnVisible: true })).toBe('navigator')
  })

  it('浮层收起（RT-02）：侧栏可见→sidebar；无侧栏→panel', () => {
    expect(resolveProjectCornerHomeHost({ ...BASE, navigatorAsOverlay: true, navigatorOverlayOpen: false, isAssistantSidebarVisible: true })).toBe('sidebar')
    expect(resolveProjectCornerHomeHost({ ...BASE, navigatorAsOverlay: true, navigatorOverlayOpen: false })).toBe('panel')
  })

  it('常驻列表列（RT-01）：无侧栏→navigator；有侧栏→sidebar（RT-05）', () => {
    expect(resolveProjectCornerHomeHost({ ...BASE, isSessionListColumnVisible: true })).toBe('navigator')
    expect(resolveProjectCornerHomeHost({ ...BASE, isSessionListColumnVisible: true, isAssistantSidebarVisible: true })).toBe('sidebar')
  })

  it('列表浮层收起且侧栏可见：sidebar（侧栏压过列）', () => {
    expect(resolveProjectCornerHomeHost({ ...BASE, isAssistantSidebarVisible: true, navigatorAsOverlay: true, navigatorOverlayOpen: false })).toBe('sidebar')
    expect(resolveProjectCornerHomeHost({ ...BASE, isAssistantSidebarVisible: true })).toBe('sidebar')
  })

  it('自动隐藏导航/focused（无列无浮层关）：panel（RT-02 收起态）', () => {
    expect(resolveProjectCornerHomeHost(BASE)).toBe('panel')
  })
})

import { afterEach, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
if (typeof window === 'undefined') GlobalRegistrator.register()
const { render, cleanup } = await import('@testing-library/react')
const React = await import('react')
const { CanvasPaneCard } = await import('../CanvasPane')
afterEach(cleanup)

/**
 * POO-341 r1 (review Minor-12): the surface's cleanup unembeds with the
 * COMPONENT's own appId. The session-wide spelling would yield every mounted
 * carrier of the session, so a late cleanup (an app's surface unmounting
 * while a sibling app's embed just landed) pulled the sibling's fresh view
 * off the pane.
 */
it('cleanup unembeds with the component\'s own appId, never the session-wide spelling', async () => {
  ;(globalThis as any).ResizeObserver = class { observe() {} disconnect() {} }
  const original = HTMLElement.prototype.getBoundingClientRect
  HTMLElement.prototype.getBoundingClientRect = () => ({ x: 0, y: 20, width: 400, height: 600, top: 20, left: 0, right: 400, bottom: 620, toJSON() {} })
  const unembed = mock(async () => {})
  const embed = mock(async () => {})
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { canvasPane: { embed, unembed, hide: async () => {} } } })
  const view = render(React.createElement(CanvasPaneCard, { sessionId: 'sess-app-id', app: { appId: 'guide', title: 'Guide', indexPath: '/owned/index.html' } }))
  try {
    expect(embed).toHaveBeenCalledTimes(1)
    // A sibling app's surface mounting right before this one unmounts must
    // not be pulled off: the cleanup names 'guide' only.
    view.unmount()
    expect(unembed).toHaveBeenCalledTimes(1)
    expect(unembed).toHaveBeenCalledWith('sess-app-id', 'guide')
    // The session-wide spelling (a single-arg call) would have matched any
    // mounted carrier — pin that it never happens.
    const wide = unembed.mock.calls.filter((call) => call.length < 2)
    expect(wide).toHaveLength(0)
  } finally {
    HTMLElement.prototype.getBoundingClientRect = original
  }
})

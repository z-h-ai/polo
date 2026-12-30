/**
 * POO-585 (plan §1-③) — `useAreaViewViewerZoom`, the AREA HOST side of the
 * zoom nudge routing, isolated happy-dom coverage:
 *
 * - a nudge whose ACTIVE tab resolves to a viewer (pdf / image / office)
 *   forwards the action to the registry (`requestZoom`) — the monotonic `n`
   * sequence is observable through successive subscriptions;
 * - a nudge whose active tab is a rendered document / web / canvas (or there
 *   is no registry at all) is a NO-OP — nothing reaches the registry;
 * - the callback reads the LATEST active tab + registry through refs (the
 *   carriers re-render on every mirror broadcast without re-arming the sync
 *   hook's subscription).
 *
 * The '@polo-ai/ui' barrel is stubbed with the REAL viewer-chrome module (by
 * file path — pure react/react-dom) plus the real classifyFile, so the
 * forwarded requests are asserted against a real registry.
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/hooks/__tests__/use-area-viewer-zoom.isolated.ts`
 */

import { describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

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

mock.module('@polo-ai/ui', () => {
  const viewerChrome = require('../../../../../../packages/ui/src/components/overlay/viewer-chrome.tsx')
  const { classifyFile } = require('../../../../../../packages/ui/src/lib/file-classification.ts')
  return { ...viewerChrome, classifyFile, usePlatform: () => ({}), OfficePreview: () => null, OfficeTextVersion: () => null }
})
mock.module('@/context/ThemeContext', () => ({
  useOptionalTheme: () => undefined,
  useTheme: () => { throw new Error('useTheme must be used within a ThemeProvider') },
}))

const { renderHook, act } = await import('@testing-library/react')
const { useAreaViewViewerZoom } = await import('../use-area-viewer-zoom')
const { createViewerChromeRegistry } = await import('@polo-ai/ui')
import type { ViewerChromeRegistry } from '@polo-ai/ui'
import type { BrowserAreaTabInfo } from '../../../shared/types'

function tab(url: string, kind: BrowserAreaTabInfo['kind'] = 'file-html'): BrowserAreaTabInfo {
  return { id: 'tab-1', kind, role: 'user', title: 'file', url } as BrowserAreaTabInfo
}

describe('useAreaViewViewerZoom — POO-585 plan §1-③ host routing', () => {
  it('a viewer-tab nudge forwards the action into the registry (monotonic n per request)', () => {
    const registry = createViewerChromeRegistry()
    const { result, rerender } = renderHook(
      ({ registry, activeTab }: { registry: ViewerChromeRegistry | null; activeTab: BrowserAreaTabInfo | null }) =>
        useAreaViewViewerZoom(registry, activeTab),
      { initialProps: { registry: registry as ViewerChromeRegistry | null, activeTab: tab('/tmp/sess/guide.pdf') as BrowserAreaTabInfo | null } },
    )

    const zooms: Array<{ action: string; n: number }> = []
    registry.subscribe(() => {
      const request = registry.getZoomRequest()
      if (request) zooms.push({ action: request.action, n: request.n })
    })

    act(() => { result.current({ action: 'zoomIn' }) })
    act(() => { result.current({ action: 'zoomOut' }) })
    act(() => { result.current({ action: 'zoomReset' }) })
    expect(zooms).toEqual([
      { action: 'zoomIn', n: 1 },
      { action: 'zoomOut', n: 2 },
      { action: 'zoomReset', n: 3 },
    ])

    // A registry swap (conversation switch): the same stable callback steps
    // the NEW registry, not the retired one.
    const registryB = createViewerChromeRegistry()
    rerender({ registry: registryB, activeTab: tab('/tmp/sess/pic.png') })
    act(() => { result.current({ action: 'zoomIn' }) })
    expect(registryB.getZoomRequest()).toEqual({ action: 'zoomIn', n: 1 })
    expect(registry.getZoomRequest()).toEqual({ action: 'zoomReset', n: 3 })
  })

  it('a none-target nudge is a no-op (rendered document / web / canvas / no registry)', () => {
    const registry = createViewerChromeRegistry()
    const cases: BrowserAreaTabInfo[] = [
      tab('polo-file://local/tmp/guide.pdf'), // rendered document — Main keeps setTabZoom
      tab('https://example.com/a.pdf', 'web'),
      tab('', 'canvas'),
      tab('/tmp/sess/notes.md'),
    ]
    for (const activeTab of cases) {
      const { result } = renderHook(
        ({ registry, activeTab }: { registry: ViewerChromeRegistry | null; activeTab: BrowserAreaTabInfo | null }) =>
          useAreaViewViewerZoom(registry, activeTab),
        { initialProps: { registry: registry as ViewerChromeRegistry | null, activeTab: activeTab as BrowserAreaTabInfo | null } },
      )
      act(() => { result.current({ action: 'zoomIn' }) })
      expect(registry.getZoomRequest()).toBeNull()
    }
    // No registry (a host without a second row) — same silence.
    const { result } = renderHook(
      ({ registry, activeTab }: { registry: ViewerChromeRegistry | null; activeTab: BrowserAreaTabInfo | null }) =>
        useAreaViewViewerZoom(registry, activeTab),
      { initialProps: { registry: null, activeTab: tab('/tmp/sess/guide.pdf') as BrowserAreaTabInfo | null } },
    )
    act(() => { result.current({ action: 'zoomIn' }) })
    expect(registry.getZoomRequest()).toBeNull()
  })

  it('the callback resolves against the LATEST active tab without re-arming (ref discipline)', () => {
    const registry = createViewerChromeRegistry()
    const { result, rerender } = renderHook(
      ({ registry, activeTab }: { registry: ViewerChromeRegistry | null; activeTab: BrowserAreaTabInfo | null }) =>
        useAreaViewViewerZoom(registry, activeTab),
      { initialProps: { registry: registry as ViewerChromeRegistry | null, activeTab: tab('/tmp/sess/guide.pdf') as BrowserAreaTabInfo | null } },
    )
    const stable = result.current
    // The active tab switches to a rendered document — same callback identity.
    rerender({ registry, activeTab: tab('polo-file://local/tmp/guide.pdf') })
    expect(result.current).toBe(stable)
    act(() => { stable({ action: 'zoomIn' }) })
    expect(registry.getZoomRequest()).toBeNull()
  })
})

/**
 * poo259-payment-center host page: mounts ONE regular webapp-style tab (a
 * plain <webview> on the normal scoped `persist:tab-app-…` partition — the
 * dedicated payment partition/gate branch is U3 scope) pointing at the stub
 * admin handoff URL, records every webview event the production controller
 * will consume (page-title-updated / page-favicon-updated / did-navigate /
 * did-navigate-in-page / did-stop-loading …), and exposes the probe machinery
 * (host-side webview.executeJavaScript at the production sampling times) plus
 * the spike drivers to the Main orchestrator over window.__harness.
 *
 * NO allowpopups on the webview (spike 3 observes the production popup deny
 * + external-open path exactly as users will run it).
 */
import React, { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'

/** The probe the production PaymentCenterView controller will run (U5 shape):
 * SSR expiry markers plus document identity. Runs INSIDE the guest via the
 * host-side `webview.executeJavaScript`. */
const GUEST_PROBE_SCRIPT = `(() => {
  const meta = document.querySelector('meta[name="polo-session-state"]')
  const entry = document.querySelector('[data-testid="payment-session-entry"]')
  return {
    url: location.pathname + location.search,
    hashPresent: location.hash.length > 0,
    title: document.title,
    state: meta ? meta.getAttribute('content') : null,
    hasEntry: Boolean(entry),
    hasPayHome: Boolean(document.querySelector('[data-testid="pay-home"]'))
  }
})()`

interface HarnessLaunchInfo {
  adminOrigin: string
  outsideOrigin: string
  partition: string
  handoffUrl: string
  handoffUrlMasked: string
  directUrl: string
  consumptionPath: string
}

interface HarnessEvent {
  ts: number
  type: string
  [key: string]: unknown
}

interface ProbeRecord {
  gen: number
  label: string
  t: number
  ok: boolean
  error: string | null
  result: unknown
}

declare global {
  interface Window {
    electronAPI: {
      harnessLaunch: () => Promise<HarnessLaunchInfo>
      harnessControl: (method: string, args?: unknown) => Promise<unknown>
    }
    __harness: Record<string, unknown> & { ready?: boolean }
  }
}

/** Masks any URL for evidence: keeps origin+path+search, drops the fragment
 * (the ticket lives only in the fragment). */
function maskUrl(raw: string | undefined | null): string {
  if (!raw) return ''
  const idx = raw.indexOf('#')
  const withoutHash = idx >= 0 ? raw.slice(0, idx) : raw
  return idx >= 0 ? `${withoutHash}#ticket=<len=${raw.length - idx - 1}>` : withoutHash
}

function App() {
  const [launch, setLaunch] = useState<HarnessLaunchInfo | null>(null)
  const [tabSrc, setTabSrc] = useState<string | null>(null)
  const [status, setStatus] = useState('waiting for orchestrator')
  const webviewRef = useRef<ElectronWebview | null>(null)
  const eventsRef = useRef<HarnessEvent[]>([])
  const probesRef = useRef<ProbeRecord[]>([])
  const armedGenRef = useRef<number | null>(null)
  const genRef = useRef(0)

  const record = (type: string, payload: Record<string, unknown> = {}) => {
    eventsRef.current.push({ ts: Date.now(), type, ...payload })
    if (eventsRef.current.length > 2000) eventsRef.current.splice(0, eventsRef.current.length - 2000)
  }

  useEffect(() => {
    void window.electronAPI.harnessLaunch().then(info => {
      setLaunch(info)
      record('launch', { adminOrigin: info.adminOrigin, partition: info.partition, handoffUrlMasked: info.handoffUrlMasked })
    })
  }, [])

  /** Runs the probe once and records the result. Safe against in-flight
   * navigations: failures are recorded, never thrown. */
  const probeNow = async (label: string, gen: number): Promise<ProbeRecord> => {
    const rec: ProbeRecord = { gen, label, t: Date.now(), ok: false, error: null, result: null }
    const el = webviewRef.current
    try {
      if (!el) throw new Error('webview not mounted')
      rec.result = await el.executeJavaScript(GUEST_PROBE_SCRIPT, true)
      rec.ok = true
    } catch (error) {
      rec.error = error instanceof Error ? error.message : String(error)
    }
    probesRef.current.push(rec)
    return rec
  }

  useEffect(() => {
    if (!launch) return
    const el = webviewRef.current
    if (!el) return

    record('webview-mounted', { partition: launch.partition })

    el.addEventListener('did-attach', () => {
      record('did-attach', { webContentsId: (() => { try { return el.getWebContentsId() } catch { return null } })() })
    })
    el.addEventListener('dom-ready', () => record('dom-ready', { url: maskUrl(el.getAttribute('src')) }))
    el.addEventListener('did-start-loading', () => record('did-start-loading', {}))
    el.addEventListener('did-stop-loading', () => {
      record('did-stop-loading', {})
      const gen = armedGenRef.current
      if (gen !== null) {
        for (const delay of [0, 300, 1000]) {
          window.setTimeout(() => {
            if (armedGenRef.current === gen) void probeNow(`did-stop-loading+${delay}ms`, gen)
          }, delay)
        }
      }
    })
    el.addEventListener('did-navigate', (e: CustomEvent) => {
      const url = (e as unknown as { url?: string }).url ?? ''
      record('did-navigate', { url: maskUrl(url) })
      const gen = armedGenRef.current
      if (gen !== null) void probeNow('did-navigate', gen)
    })
    el.addEventListener('did-navigate-in-page', (e: CustomEvent) => {
      const url = (e as unknown as { url?: string }).url ?? ''
      record('did-navigate-in-page', { url: maskUrl(url) })
      const gen = armedGenRef.current
      if (gen !== null) void probeNow('did-navigate-in-page', gen)
    })
    el.addEventListener('did-fail-load', (e: CustomEvent) => {
      const d = e as unknown as { errorCode?: number; errorDescription?: string; validatedURL?: string; isMainFrame?: boolean }
      record('did-fail-load', {
        errorCode: d.errorCode,
        errorDescription: d.errorDescription,
        url: maskUrl(d.validatedURL),
        isMainFrame: d.isMainFrame,
      })
    })
    el.addEventListener('page-title-updated', (e: CustomEvent) => {
      const title = (e as unknown as { title?: string }).title ?? ''
      record('page-title-updated', { title })
      setStatus(`title: ${title}`)
    })
    el.addEventListener('page-favicon-updated', (e: CustomEvent) => {
      const favicons = (e as unknown as { favicons?: string[] }).favicons ?? []
      record('page-favicon-updated', { favicons })
    })
    el.addEventListener('console-message', (e: CustomEvent) => {
      const d = e as unknown as { level?: number; message?: string; line?: number; sourceId?: string }
      record('console-message', {
        level: d.level,
        message: String(d.message ?? '').slice(0, 300),
        line: d.line,
        sourceId: maskUrl(d.sourceId),
      })
    })
    el.addEventListener('render-process-gone', () => record('render-process-gone', {}))
    el.addEventListener('crashed', () => record('crashed', {}))
    el.addEventListener('destroyed', () => record('destroyed', {}))
  }, [launch, tabSrc === null])

  /** One-shot probe arming for one navigation round (production sampling:
   * did-stop-loading +0/300/1000ms, did-navigate, did-navigate-in-page). */
  const armProbes = (): number => {
    genRef.current += 1
    armedGenRef.current = genRef.current
    record('probes-armed', { gen: genRef.current })
    return genRef.current
  }

  const guestEl = () => webviewRef.current

  useEffect(() => {
    window.__harness = {
      ready: true,
      launchMasked: () => launch ? { ...launch, handoffUrl: launch.handoffUrlMasked } : null,
      openTab: (url: string) => {
        record('open-tab', { url: maskUrl(url) })
        setStatus('tab opening…')
        setTabSrc(url)
      },
      armProbes,
      probeNow: (label: string) => probeNow(label, armedGenRef.current ?? 0),
      probes: () => probesRef.current.slice(),
      resetProbes: () => { probesRef.current = []; armedGenRef.current = null },
      events: () => eventsRef.current.slice(),
      reloadGuest: () => { guestEl()?.reload(); record('reload-called', {}) },
      navigateGuest: (url: string) => {
        record('navigate-guest', { url: maskUrl(url) })
        return guestEl()?.executeJavaScript(`location.assign(${JSON.stringify(url)})`, true)
      },
      setSrc: (url: string) => {
        record('set-src', { url: maskUrl(url) })
        guestEl()?.setAttribute('src', url)
      },
      guestJs: (expr: string) => guestEl()?.executeJavaScript(expr, true),
      guestId: () => { try { return guestEl()?.getWebContentsId() ?? null } catch { return null } },
      partitionUsed: () => {
        const el = guestEl() as (HTMLElement & { partition?: string }) | null
        return el?.partition ?? el?.getAttribute('partition') ?? null
      },
      attached: () => {
        const el = guestEl()
        if (!el) return false
        try { return typeof el.getWebContentsId() === 'number' && el.getWebContentsId() > 0 } catch { return false }
      },
      /** Spike 6: the harness host CSP must allow loopback http images
       * (production renderer CSP does not). */
      imgLoopbackOk: (url: string) => new Promise(resolve => {
        const img = new Image()
        const done = (ok: boolean, detail: string) => resolve({ ok, detail })
        img.onload = () => done(img.naturalWidth > 0, `naturalWidth=${img.naturalWidth}`)
        img.onerror = () => done(false, 'image load error (CSP or network)')
        img.src = url
      }),
      hostCsp: () => {
        const meta = document.querySelector('meta[http-equiv="Content-Security-Policy"]')
        return meta ? meta.getAttribute('content') : null
      },
    }
    window.__harness.ready = true
  }, [launch])

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100vh', fontFamily: 'system-ui, sans-serif' }}>
      <div style={{ padding: '6px 12px', borderBottom: '1px solid #ddd', fontSize: 12, color: '#333' }}>
        poo259 harness host · <span data-testid="host-status">{status}</span>
        {launch ? ` · partition ${launch.partition ? 'scoped-tab-app' : 'none'} · ${launch.adminOrigin}` : ''}
      </div>
      <div style={{ flex: 1, position: 'relative' }}>
        {tabSrc !== null && (
          <webview
            ref={webviewRef as React.MutableRefObject<HTMLElement>}
            src={tabSrc}
            partition={launch?.partition ?? ''}
            webpreferences="contextIsolation=yes,nodeIntegration=no,sandbox=yes"
            style={{ width: '100%', height: '100%' }}
          />
        )}
        {tabSrc === null && <div style={{ padding: 24, color: '#888' }}>no tab open (fixture)</div>}
      </div>
    </div>
  )
}

interface ElectronWebview extends HTMLElement {
  getWebContentsId(): number
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>
  reload(): void
  goBack(): void
  setAttribute(qualifiedName: string, value: string): void
  getAttribute(qualifiedName: string): string | null
  addEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions): void
}

const rootEl = document.getElementById('root')
if (rootEl) createRoot(rootEl).render(<App />)

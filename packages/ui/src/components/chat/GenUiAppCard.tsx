/**
 * GenUiAppCard - Renders a generate_app canvas app inline in the transcript.
 *
 * The tool writes a single self-contained HTML file into the session data
 * directory and returns a stable marker line; this card loads that file in a
 * sandboxed <webview> using an ephemeral, non-persistent partition
 * (`genui-app-<sessionId>`), so the generated page can never reach the app's
 * cookies, the tab browser's scoped storage, or disk-backed session state.
 * Main's webview gate allow-lists exactly this partition namespace and blocks
 * every navigation/popup attempt the guest can make.
 *
 * Saving to the device opens the same file as a tab-browser web app (plus an
 * audit record written Main-side); the request travels over a CustomEvent so
 * this shared package stays decoupled from the Electron renderer's contexts.
 * POO-104's publish action became POO-205's 保存到空间 on the same pattern
 * (same event names): Main packages the session-local bundle and the
 * Electron-side bridge saves it into the current space's 我的应用 list;
 * publishing it into the shared directory lives on the home partition, not on
 * this card.
 * POO-154: saving to the device became a
 * toggle — the bridge mirrors the installed app ids back
 * (craft:genui-pin-state) so a remounted card offers 取消固定 instead of a
 * second 保存到本机, and an unpin request removes the launcher entry again.
 *
 * POO-103: the card's webview registers itself with the Main-owned
 * UiCardRegistry on attach (CustomEvent bridge, same decoupling), which is
 * what admits its ui-event deep links into the host's six-step validation —
 * only when the generated bundle declared the `ui-event` bridge capability.
 *
 * POO-115: the card can open the app on the right (`craft:open-genui-canvas`).
 * While the app has a tab in the right pane, the card renders as a
 * placeholder strip — one live webview per app at a time — and closing the
 * app's tab restores the inline card. The tab state itself lives
 * Electron-renderer-side; the card only mirrors it through the state/query
 * events below.
 */

import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { AppWindow, Globe, PanelRight, Pin, PinOff } from 'lucide-react'
import { cn } from '../../lib/utils'

// <webview> JSX typing comes from @types/react's WebViewHTMLAttributes
// (partition/src/webpreferences) — no local augmentation needed.

// ── Result marker (renderer-side mirror of the generate_app output) ──────────

export interface GenUiAppCall {
  appId: string
  version: number
  indexPath: string
}

/**
 * Parse the stable marker line the generate_app tool appends to its result:
 * `[genui-app id="<id>" version="<n>" path="<abs>"]`. Returns null for
 * anything that does not match — callers must tolerate partial tool output.
 */
export function parseGenUiAppResult(resultText: string | null | undefined): GenUiAppCall | null {
  if (!resultText) return null
  const match = resultText.match(/\[genui-app id="([^"]+)" version="(\d+)" path="([^"]+)"\]/)
  if (!match) return null
  const appId = match[1]
  const versionRaw = match[2]
  const indexPath = match[3]
  if (!appId || !versionRaw || !indexPath) return null
  const version = Number.parseInt(versionRaw, 10)
  if (!Number.isFinite(version) || version < 1) return null
  return { appId, version, indexPath }
}

/** Tolerant parse of the tool input; silently rejects unusable payloads. */
export function parseGenUiAppInput(input: unknown): {
  title: string
  html: string
  /** POO-539 (Q13-A): the picked icon spec, carried to both save targets. */
  icon?: { glyph: string; palette: number }
} | null {
  if (!input || typeof input !== 'object') return null
  const title = (input as { title?: unknown }).title
  const html = (input as { html?: unknown }).html
  if (typeof title !== 'string' || title.length === 0) return null
  if (typeof html !== 'string' || html.length === 0) return null
  // The Q13-A icon pick rides along only when well-shaped; a malformed spec
  // is silently dropped (the letter tile renders) — never a failed card.
  const rawIcon = (input as { icon?: unknown }).icon
  let icon: { glyph: string; palette: number } | undefined
  if (
    rawIcon && typeof rawIcon === 'object'
    && typeof (rawIcon as { glyph?: unknown }).glyph === 'string'
    && (rawIcon as { glyph: string }).glyph.length > 0
    && typeof (rawIcon as { palette?: unknown }).palette === 'number'
    && Number.isInteger((rawIcon as { palette: number }).palette)
  ) {
    icon = { glyph: (rawIcon as { glyph: string }).glyph, palette: (rawIcon as { palette: number }).palette }
  }
  return icon ? { title, html, icon } : { title, html }
}

// ── Ephemeral partition naming (must match Main's GENUI_APP_PARTITION_PATTERN)

/** Session ids that may name a genui partition / appear in guest URLs. */
export const GENUI_SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

/**
 * Partition for a canvas guest: in-memory only (never `persist:`-prefixed),
 * namespaced per chat session. Unparseable session ids collapse to a shared
 * `unknown` bucket rather than smuggling arbitrary strings into Electron's
 * partition name.
 */
export function getGenUiAppPartition(sessionId: string | null | undefined): string {
  const id = sessionId && GENUI_SESSION_ID_PATTERN.test(sessionId) ? sessionId : 'unknown'
  return `genui-app-${id}`
}

/**
 * Renderer-safe equivalent of node:url's pathToFileURL() for absolute bundle
 * paths (packages/ui must stay free of node: imports — this module is bundled
 * for the webui too). Percent-encodes every path segment — spaces, '#', '?'
 * and '%' included, so a path can never be read as URL syntax — and gives
 * Windows drive paths the well-formed third slash (`file:///C:/…`), which the
 * previous hand-rolled `file://C:\…` form lacked.
 */
export function pathToFileUrl(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/')
  const drive = /^([A-Za-z]:)(.+)$/.exec(normalized)
  // `(.+)` guarantees group 2 is non-empty, but indexed access types it
  // optional (noUncheckedIndexedAccess); the fallback is unreachable.
  const body = drive?.[2] ?? normalized
  const prefix = drive ? `file:///${drive[1]}` : 'file://'
  return `${prefix}${body.split('/').map(encodeURIComponent).join('/')}`
}

/**
 * Guest source: the written bundle file when known, else the HTML inline as a
 * data URL (same-document content, no network, no disk requirement).
 */
export function buildGenUiAppSrc(indexPath: string | undefined, html: string): string {
  if (indexPath) return pathToFileUrl(indexPath)
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`
}

// ── Pin bridge (CustomEvent request/result, Electron-side listener) ──────────

export const GENUI_APP_PIN_EVENT = 'craft:pin-genui-app'
export const GENUI_APP_PIN_RESULT_EVENT = 'craft:pin-genui-app-result'

export interface GenUiAppPinRequest {
  requestId: string
  sessionId: string
  appId: string
  title: string
  indexPath: string
  version?: number
  /** POO-539 (Q13-A): the picked icon spec — written into the device-local
   * entry AND the space row the unified save creates. */
  icon?: { glyph: string; palette: number }
}

export interface GenUiAppPinResult {
  requestId: string
  ok: boolean
  error?: string
}

export function dispatchGenUiAppPin(request: GenUiAppPinRequest): void {
  window.dispatchEvent(new CustomEvent<GenUiAppPinRequest>(GENUI_APP_PIN_EVENT, { detail: request }))
}

/** Electron-side bridge replies through this. */
export function dispatchGenUiAppPinResult(result: GenUiAppPinResult): void {
  window.dispatchEvent(new CustomEvent<GenUiAppPinResult>(GENUI_APP_PIN_RESULT_EVENT, { detail: result }))
}

/**
 * Result listeners currently registered per pin requestId. A card registers
 * its listener BEFORE dispatching the pin request, so at request-dispatch
 * time the registry discriminates card-initiated pins (claimed) from pins
 * nobody listens for (POO-265 U5 r1 review Minor6: the canvas tab's ⋯ menu
 * dispatch) — the Electron bridge surfaces only the latter as a toast.
 */
const pinResultListenerCounts = new Map<string, number>()

/** True while at least one `onGenUiAppPinResult` subscription for `requestId` is live. */
export function hasGenUiAppPinResultListener(requestId: string): boolean {
  return (pinResultListenerCounts.get(requestId) ?? 0) > 0
}

/** Subscribe to the pin result for one requestId; returns an unsubscribe. */
export function onGenUiAppPinResult(
  requestId: string,
  handler: (result: GenUiAppPinResult) => void,
): () => void {
  pinResultListenerCounts.set(requestId, (pinResultListenerCounts.get(requestId) ?? 0) + 1)
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<GenUiAppPinResult>).detail
    if (detail?.requestId !== requestId) return
    handler(detail)
  }
  window.addEventListener(GENUI_APP_PIN_RESULT_EVENT, listener)
  return () => {
    const count = (pinResultListenerCounts.get(requestId) ?? 1) - 1
    if (count <= 0) pinResultListenerCounts.delete(requestId)
    else pinResultListenerCounts.set(requestId, count)
    window.removeEventListener(GENUI_APP_PIN_RESULT_EVENT, listener)
  }
}

// ── Unpin bridge (POO-154: a pinned app must be un-pinnable) ─────────────────
//
// The card asks the Electron bridge to remove the launcher entry (and close
// its tab); the bridge answers on the same result shape as pinning.

export const GENUI_APP_UNPIN_EVENT = 'craft:unpin-genui-app'
export const GENUI_APP_UNPIN_RESULT_EVENT = 'craft:unpin-genui-app-result'

export interface GenUiAppUnpinRequest {
  requestId: string
  sessionId: string
  appId: string
}

export function dispatchGenUiAppUnpin(request: GenUiAppUnpinRequest): void {
  window.dispatchEvent(new CustomEvent<GenUiAppUnpinRequest>(GENUI_APP_UNPIN_EVENT, { detail: request }))
}

/** Electron-side bridge replies through this (same shape as the pin result). */
export function dispatchGenUiAppUnpinResult(result: GenUiAppPinResult): void {
  window.dispatchEvent(new CustomEvent<GenUiAppPinResult>(GENUI_APP_UNPIN_RESULT_EVENT, { detail: result }))
}

/** Subscribe to the unpin result for one requestId; returns an unsubscribe. */
export function onGenUiAppUnpinResult(
  requestId: string,
  handler: (result: GenUiAppPinResult) => void,
): () => void {
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<GenUiAppPinResult>).detail
    if (detail?.requestId !== requestId) return
    handler(detail)
  }
  window.addEventListener(GENUI_APP_UNPIN_RESULT_EVENT, listener)
  return () => window.removeEventListener(GENUI_APP_UNPIN_RESULT_EVENT, listener)
}

// ── Pinned-state mirror (bridge → cards) ─────────────────────────────────────
//
// A pinned fact must survive the card's remount (transcript virtualization,
// app restart): the bridge broadcasts the installed canvas-app ids and a
// remounting card queries before it renders its pin action. Fire-and-forget —
// the broadcast is the acknowledgment, exactly like the canvas pane state.

export const GENUI_APP_PIN_STATE_EVENT = 'craft:genui-pin-state'
export const GENUI_APP_PIN_STATE_QUERY_EVENT = 'craft:query-genui-pin-state'

/** Bare canvas app ids (no launcher-id prefix) currently installed as tabs. */
export interface GenUiAppPinState {
  pinnedAppIds: string[]
}

/** Electron-side bridge broadcasts pin state through this. */
export function dispatchGenUiAppPinState(state: GenUiAppPinState): void {
  window.dispatchEvent(new CustomEvent<GenUiAppPinState>(GENUI_APP_PIN_STATE_EVENT, { detail: state }))
}

/** A card asking for the current pin state (e.g. after a remount). */
export function dispatchGenUiAppPinStateQuery(): void {
  window.dispatchEvent(new CustomEvent(GENUI_APP_PIN_STATE_QUERY_EVENT))
}

function createPinRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`
}

// ── Save bridge (POO-205: 保存到空间, ex-POO-104 publish) ────────────────────
//
// Same CustomEvent decoupling as pinning: the card asks to SAVE the app into
// the current space's 我的应用 list, the Electron-side bridge packages the
// session-local bundle (Main) and hands the temp file to the myapps:create
// chain. The card never sees space ids or zip bytes — Main derives the bundle
// path from the session identity itself, so no path crosses this boundary.
// Publishing the saved app into the shared directory is a SEPARATE explicit
// action on the home 我的应用 partition (enterprise spaces only) — never a
// card-triggered remote publish.

export const GENUI_APP_PUBLISH_EVENT = 'craft:publish-genui-app'
export const GENUI_APP_PUBLISH_RESULT_EVENT = 'craft:publish-genui-app-result'

export interface GenUiAppPublishRequest {
  requestId: string
  sessionId: string
  appId: string
  title: string
  /** POO-539 (Q10-B): the bundle entry file — lets the save ALSO install the
   * offline-usable device-local entry (the unified save). Absent dispatchers
   * (older hosts) keep the space-only save. */
  indexPath?: string
  version?: number
  /** POO-539 (Q13-A): the picked icon spec — written into BOTH save targets. */
  icon?: { glyph: string; palette: number }
}

/**
 * Stable failure class of a save attempt. The card localizes from this —
 * the raw `error` text stays diagnostics-only (it may be a server message in
 * any language) and travels in the detail tooltip.
 */
export type GenUiAppPublishErrorCode = 'packaging-failed' | 'no-active-space' | 'save-failed'

export interface GenUiAppPublishResult {
  requestId: string
  ok: boolean
  error?: string
  errorCode?: GenUiAppPublishErrorCode
  /** POO-205 A3b: the save hit the same sourceKey and landed as a NEW
   * VERSION of the existing row (HTTP 200), not a brand-new row (201). */
  savedAsNewVersion?: boolean
  /** POO-539 (Q10-B): the space leg failed (offline / restricted) but the
   * device-local entry was created and the save rides the pending queue —
   * the client retries automatically once the space answers again. */
  queuedLocally?: boolean
}

export function dispatchGenUiAppPublish(request: GenUiAppPublishRequest): void {
  window.dispatchEvent(new CustomEvent<GenUiAppPublishRequest>(GENUI_APP_PUBLISH_EVENT, { detail: request }))
}

/** Electron-side bridge replies through this. */
export function dispatchGenUiAppPublishResult(result: GenUiAppPublishResult): void {
  window.dispatchEvent(new CustomEvent<GenUiAppPublishResult>(GENUI_APP_PUBLISH_RESULT_EVENT, { detail: result }))
}

/**
 * Result listeners currently registered per save requestId — the same claim
 * registry as the pin bridge above. A card registers its listener BEFORE
 * dispatching, so at request-dispatch time the registry discriminates
 * card-initiated saves (claimed) from saves nobody listens for (POO-341: the
 * app tab's ⋯ menu 保存到空间 dispatch) — the Electron bridge surfaces only
 * the latter as a result toast.
 */
const publishResultListenerCounts = new Map<string, number>()

/** True while at least one `onGenUiAppPublishResult` subscription for `requestId` is live. */
export function hasGenUiAppPublishResultListener(requestId: string): boolean {
  return (publishResultListenerCounts.get(requestId) ?? 0) > 0
}

/** Subscribe to the save result for one requestId; returns an unsubscribe. */
export function onGenUiAppPublishResult(
  requestId: string,
  handler: (result: GenUiAppPublishResult) => void,
): () => void {
  publishResultListenerCounts.set(requestId, (publishResultListenerCounts.get(requestId) ?? 0) + 1)
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<GenUiAppPublishResult>).detail
    if (detail?.requestId !== requestId) return
    handler(detail)
  }
  window.addEventListener(GENUI_APP_PUBLISH_RESULT_EVENT, listener)
  return () => {
    const count = (publishResultListenerCounts.get(requestId) ?? 1) - 1
    if (count <= 0) publishResultListenerCounts.delete(requestId)
    else publishResultListenerCounts.set(requestId, count)
    window.removeEventListener(GENUI_APP_PUBLISH_RESULT_EVENT, listener)
  }
}

// ── Card registration bridge (POO-103, CustomEvent → Electron bridge) ────────

export const GENUI_CARD_REGISTER_EVENT = 'craft:register-genui-card'
export const GENUI_CARD_UNREGISTER_EVENT = 'craft:unregister-genui-card'

export interface GenUiCardRegistration {
  sessionId: string
  cardId: string
  guestWebContentsId: number
}

export function dispatchGenUiCardRegister(registration: GenUiCardRegistration): void {
  window.dispatchEvent(new CustomEvent<GenUiCardRegistration>(GENUI_CARD_REGISTER_EVENT, { detail: registration }))
}

export function dispatchGenUiCardUnregister(registration: GenUiCardRegistration): void {
  window.dispatchEvent(new CustomEvent<GenUiCardRegistration>(GENUI_CARD_UNREGISTER_EVENT, { detail: registration }))
}

// ── Right-pane bridge (POO-115 origin; POO-341: one app TAB per app) ─────────
//
// Same CustomEvent decoupling as save/publish: the Electron renderer owns the
// right-pane state (which apps of a session have a tab there, and how wide
// the pane is); this shared package only emits requests and mirrors the
// state broadcasts back onto the card. Fire-and-forget by design — the
// broadcast is the acknowledgment, so card state has exactly one source (the
// pane).

export const GENUI_APP_CANVAS_OPEN_EVENT = 'craft:open-genui-canvas'
export const GENUI_APP_CANVAS_STATE_EVENT = 'craft:genui-canvas-state'
export const GENUI_APP_CANVAS_QUERY_EVENT = 'craft:query-genui-canvas'
export const GENUI_APP_CANVAS_FOCUS_EVENT = 'craft:focus-genui-canvas'

export interface GenUiAppCanvasOpenRequest {
  sessionId: string
  appId: string
  title: string
  indexPath: string
  version?: number
}

/**
 * Broadcast the right-pane tab state for one app: `{ sessionId, appId,
 * open }` — POO-341 a session can host SEVERAL apps at once, so the payload
 * names ONE app and `open` says whether it currently has a tab on the right.
 * Cards reconcile against it (placeholder strip vs inline webview); the app
 * tab listens for its own app to flash the focus highlight. `open` is
 * optional so pre-POO-341 senders (which only ever announced a hosted app)
 * keep working: absent = open.
 */
export interface GenUiAppCanvasState {
  sessionId: string
  appId: string | null
  open?: boolean
}

/** A card asking for the current pane state (e.g. after a remount). */
export interface GenUiAppCanvasQuery {
  sessionId: string
}

/** Placeholder → app tab: flash the focus highlight, change nothing else. */
export interface GenUiAppCanvasFocusRequest {
  sessionId: string
  appId: string
}

export function dispatchGenUiAppCanvasOpen(request: GenUiAppCanvasOpenRequest): void {
  window.dispatchEvent(new CustomEvent<GenUiAppCanvasOpenRequest>(GENUI_APP_CANVAS_OPEN_EVENT, { detail: request }))
}

/** Electron-side bridge announces pane state through this. */
export function dispatchGenUiAppCanvasState(state: GenUiAppCanvasState): void {
  window.dispatchEvent(new CustomEvent<GenUiAppCanvasState>(GENUI_APP_CANVAS_STATE_EVENT, { detail: state }))
}

export function dispatchGenUiAppCanvasQuery(query: GenUiAppCanvasQuery): void {
  window.dispatchEvent(new CustomEvent<GenUiAppCanvasQuery>(GENUI_APP_CANVAS_QUERY_EVENT, { detail: query }))
}

export function dispatchGenUiAppCanvasFocus(request: GenUiAppCanvasFocusRequest): void {
  window.dispatchEvent(new CustomEvent<GenUiAppCanvasFocusRequest>(GENUI_APP_CANVAS_FOCUS_EVENT, { detail: request }))
}

// ── Card ─────────────────────────────────────────────────────────────────────

export interface GenUiAppCardProps {
  appId: string
  title: string
  html: string
  /** Absolute bundle path from the tool result; enables the pin action. */
  indexPath?: string
  version?: number
  sessionId?: string | null
  /** POO-539 (Q13-A): the icon the model picked for this app — rides both
   * save requests so the device-local entry and the space row render the
   * same tile. */
  icon?: { glyph: string; palette: number }
  className?: string
}

/** Minimal structural view of the <webview> element's attach-time API. */
interface GenUiWebviewElement extends HTMLElement {
  getWebContentsId?: () => number
}

export interface GenUiGuestWebviewOptions {
  webviewRef: React.RefObject<HTMLElement | null>
  src: string
  partition: string
  /**
   * UiCardRegistry registration identity (POO-103); null skips registration
   * — data:-fallback guests have no verifiable identity to register.
   */
  registration: { sessionId: string; cardId: string } | null
  /** Main-frame load failure signal; drives the carrier's error state. */
  onLoadFailed: () => void
}

/**
 * Shared webview behavior for every GenUI canvas carrier (the inline card and
 * the right-side pane, POO-115): the guest may never navigate anywhere (Main's
 * gate is the authority; this is defense in depth), main-frame load failures
 * surface to the carrier, and — for bridgeable guests — attach/unattach
 * registers the guest with the Main-owned UiCardRegistry so its ui-event deep
 * links pass the host's validation. Keeping this in one place is what keeps
 * the security posture identical across carriers.
 */
export function useGenUiGuestWebview({ webviewRef, src, partition, registration, onLoadFailed }: GenUiGuestWebviewOptions): void {
  // Keep the failure callback out of the effect deps: setters are stable but
  // callers may pass fresh closures, and re-subscribing on them would churn.
  const onLoadFailedRef = React.useRef(onLoadFailed)
  onLoadFailedRef.current = onLoadFailed

  // The guest may not navigate anywhere: its one document is the generated
  // bundle. This mirrors Main's hard block (defense in depth) and keeps the
  // initial src load (which does not emit will-navigate) untouched. The one
  // exception (POO-103): poloai:// navigations are left to Main's
  // will-navigate handler — the authoritative gate, which prevents the
  // navigation itself and forwards ui-event URLs into validation.
  React.useEffect(() => {
    const webview = webviewRef.current
    if (!webview) return
    const blockNavigation = (event: Event) => {
      // Electron webview events expose properties directly, not in detail.
      const url = (event as Event & { url?: string }).url ?? ''
      if (url.startsWith('poloai://')) return
      event.preventDefault()
      console.warn('[GenUiAppCard] blocked guest navigation:', url)
    }
    const failLoad = (event: Event) => {
      // Electron webview events expose properties directly, not in detail.
      if ((event as Event & { isMainFrame?: boolean }).isMainFrame === false) return
      onLoadFailedRef.current()
    }
    webview.addEventListener('will-navigate', blockNavigation)
    webview.addEventListener('did-fail-load', failLoad)
    return () => {
      webview.removeEventListener('will-navigate', blockNavigation)
      webview.removeEventListener('did-fail-load', failLoad)
    }
  }, [src, partition, webviewRef])

  // Install before Electron's asynchronous guest attach can beat passive effects.
  // did-attach can precede getWebContentsId readiness; dom-ready retries the
  // same Main-validated identity without issuing duplicate registrations.
  React.useLayoutEffect(() => {
    const webview = webviewRef.current
    if (!webview || !registration) return
    let registeredGuestId: number | null = null
    const unregister = () => {
      if (registeredGuestId == null) return
      dispatchGenUiCardUnregister({ ...registration, guestWebContentsId: registeredGuestId })
      registeredGuestId = null
    }
    const register = () => {
      let guestId: number | undefined
      try { guestId = (webview as GenUiWebviewElement).getWebContentsId?.() } catch { return }
      if (typeof guestId !== 'number' || guestId <= 0 || guestId === registeredGuestId) return
      unregister()
      registeredGuestId = guestId
      dispatchGenUiCardRegister({ ...registration, guestWebContentsId: guestId })
    }
    webview.addEventListener('did-attach', register)
    webview.addEventListener('dom-ready', register)
    webview.addEventListener('destroyed', unregister)
    webview.addEventListener('render-process-gone', unregister)
    return () => {
      webview.removeEventListener('did-attach', register)
      webview.removeEventListener('dom-ready', register)
      webview.removeEventListener('destroyed', unregister)
      webview.removeEventListener('render-process-gone', unregister)
      unregister()
    }
  }, [registration, webviewRef, src, partition])

}

/** Mount-unique suffix for UiCardRegistry card ids (shared with the pane). */
export function createMountNonce(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().slice(0, 8)
  }
  return Math.random().toString(36).slice(2, 10)
}

export function GenUiAppCard({ appId, title, html, indexPath, version, sessionId, icon, className }: GenUiAppCardProps) {
  const { t } = useTranslation()
  const webviewRef = React.useRef<HTMLElement | null>(null)
  const [pinState, setPinState] = React.useState<'idle' | 'pending' | 'pinned' | 'error'>('idle')
  const [pinError, setPinError] = React.useState<string | null>(null)
  const [loadFailed, setLoadFailed] = React.useState(false)
  // Per-mount card id (POO-103): two mounted instances of one app each get
  // their own UiCardRegistry entry, so both can drive ui-events safely.
  const cardId = React.useMemo(() => `${appId}-${createMountNonce()}`, [appId])
  const partition = React.useMemo(() => getGenUiAppPartition(sessionId), [sessionId])
  // The bridge needs a real bundle file: data: fallback cards get no identity
  // (and therefore no ui-event loop — their URL would be corrupted by params).
  const canBridge = Boolean(indexPath && sessionId && GENUI_SESSION_ID_PATTERN.test(sessionId))
  const registration = React.useMemo(
    () => (canBridge && sessionId ? { sessionId, cardId } : null),
    [canBridge, cardId, sessionId],
  )
  const src = React.useMemo(() => {
    const base = buildGenUiAppSrc(indexPath, html)
    if (!canBridge) return base
    // Identity injection for file: bundles: the query string never changes
    // the path Main's validators compare (fileURLToPath uses the pathname),
    // while the guest reads its own ids to build ui-event deep links.
    const params = new URLSearchParams({ poloCard: cardId, poloSession: sessionId! })
    return `${base}?${params.toString()}`
  }, [indexPath, html, cardId, sessionId, canBridge])

  useGenUiGuestWebview({
    webviewRef,
    src,
    partition,
    registration,
    onLoadFailed: React.useCallback(() => setLoadFailed(true), []),
  })

  // Structural probe for every CustomEvent bridge (pin/unpin, pin-state
  // mirror, canvas pane, publish): packages/ui cannot import the Electron
  // contexts, so an Electron shell is detected by the contextBridge global.
  const hasElectronBridge = typeof (window as { electronAPI?: unknown }).electronAPI === 'object'
    && (window as { electronAPI?: unknown }).electronAPI !== null

  // ── POO-154: pinned-state mirror ───────────────────────────────────────────
  //
  // `pinState` alone forgets the pinned fact on every remount (and the button
  // then re-offers a save that already happened). The bridge owns the truth;
  // the card mirrors it and queries BEFORE rendering so a remounted card
  // offers 取消固定 instead of a second 保存到本机. `null` = unknown (no
  // bridge) — the button falls back to the local save outcome only.
  const [pinnedAppIds, setPinnedAppIds] = React.useState<readonly string[] | null>(null)

  React.useEffect(() => {
    if (!hasElectronBridge) return
    // Subscribe BEFORE dispatching: the bridge answers the query
    // synchronously, so the replay must land on a registered listener.
    const listener = (event: Event) => {
      const detail = (event as CustomEvent<GenUiAppPinState>).detail
      if (!detail || !Array.isArray(detail.pinnedAppIds)) return
      setPinnedAppIds(detail.pinnedAppIds)
    }
    window.addEventListener(GENUI_APP_PIN_STATE_EVENT, listener)
    dispatchGenUiAppPinStateQuery()
    return () => window.removeEventListener(GENUI_APP_PIN_STATE_EVENT, listener)
  }, [hasElectronBridge])

  const bridgeReportsPinned = pinnedAppIds?.includes(appId) ?? null
  // POO-339 净室复现更正：launcher 是唯一事实源。bridge 一旦给出报告（含「未钉住」），
  // 必须覆盖卡片本地的保存结果——否则「我的应用」里移除本机项后，会话卡片的按钮永远
  // 停在「取消保存到本机」（本地 pinState='pinned' 遮蔽了权威报告），用户无法再从
  // 卡片重新保存。bridge 还没报告过（null / 无 bridge）时才退回本地结果。
  const isPinned = bridgeReportsPinned ?? pinState === 'pinned'

  // ── POO-115 / POO-341: the app's tab in the right pane ────────────────────
  //
  // The tab state lives Electron-renderer-side (mirror-derived per session);
  // the card mirrors it for ITS app. `hasElectronBridge` keeps the entry out
  // of shells where no bridge serves the CustomEvents (webui) — same
  // structural probe as the save action. Gating matches the save action:
  // only a real bundle in a real session can open on the right, because the
  // right pane hosts the same file.
  const canOpenCanvas = canBridge && hasElectronBridge
  const [canvasOpen, setCanvasOpen] = React.useState(false)

  React.useEffect(() => {
    if (!canOpenCanvas || !sessionId) return
    // Reconcile on mount: a remount (session switch back, transcript
    // virtualization) must not resurrect the inline webview while this app
    // still has its tab on the right — and there is no push targeted at
    // fresh cards. The state replay must land on a registered listener: the
    // bridge answers the query synchronously, so subscribe BEFORE dispatching.
    const listener = (event: Event) => {
      const detail = (event as CustomEvent<GenUiAppCanvasState>).detail
      if (!detail || detail.sessionId !== sessionId) return
      // POO-341: a session hosts SEVERAL apps at once, so the broadcast names
      // ONE app. A payload naming a DIFFERENT app must not touch this card —
      // clobbering the state here would flip a still-hosted app's placeholder
      // back to the inline webview the moment a sibling app opens. A null
      // `detail.appId` is the session-level payload (pane closed): fall
      // through to the original reconcile below.
      if (detail.appId && detail.appId !== appId) return
      // `open` follows the payload: absent `open` (old senders) means open —
      // those broadcasts only ever announced a hosted app; `open: false`
      // closes THIS app's placeholder back to the inline webview.
      setCanvasOpen(detail.appId === appId && detail.open !== false)
    }
    window.addEventListener(GENUI_APP_CANVAS_STATE_EVENT, listener)
    dispatchGenUiAppCanvasQuery({ sessionId })
    return () => window.removeEventListener(GENUI_APP_CANVAS_STATE_EVENT, listener)
  }, [appId, canOpenCanvas, sessionId])

  const handleOpenCanvas = React.useCallback(() => {
    if (!canOpenCanvas || !indexPath || !sessionId) return
    dispatchGenUiAppCanvasOpen({ sessionId, appId, title, indexPath, version })
  }, [appId, canOpenCanvas, indexPath, sessionId, title, version])

  const handleFocusCanvas = React.useCallback(() => {
    if (!canOpenCanvas || !sessionId) return
    dispatchGenUiAppCanvasFocus({ sessionId, appId })
  }, [appId, canOpenCanvas, sessionId])

  const handlePin = React.useCallback(() => {
    if (!indexPath || pinState === 'pending') return
    const requestId = createPinRequestId()
    setPinState('pending')
    setPinError(null)
    const unsubscribe = onGenUiAppPinResult(requestId, (result) => {
      unsubscribe()
      if (result.ok) {
        setPinState('pinned')
        // Optimistic mirror update: the bridge's broadcast reconciles this.
        setPinnedAppIds((ids) => (ids && !ids.includes(appId) ? [...ids, appId] : ids))
      } else {
        setPinState('error')
        setPinError(result.error ?? t('genui.app.pinFailed'))
      }
    })
    dispatchGenUiAppPin({
      requestId,
      sessionId: sessionId ?? '',
      appId,
      title,
      indexPath,
      version,
      icon,
    })
  }, [appId, icon, indexPath, pinState, sessionId, t, title, version])

  // POO-154: unpinning removes the launcher entry (and closes its tab). The
  // bridge's broadcast is the authoritative state; the local mirror update
  // keeps the button on 取消固定→保存到本机 without waiting for it.
  const handleUnpin = React.useCallback(() => {
    if (pinState === 'pending') return
    const requestId = createPinRequestId()
    setPinState('pending')
    setPinError(null)
    const unsubscribe = onGenUiAppUnpinResult(requestId, (result) => {
      unsubscribe()
      if (result.ok) {
        setPinState('idle')
        setPinnedAppIds((ids) => (ids ? ids.filter(id => id !== appId) : ids))
      } else {
        setPinState('error')
        setPinError(result.error ?? t('genui.app.unpinFailed'))
      }
    })
    dispatchGenUiAppUnpin({
      requestId,
      sessionId: sessionId ?? '',
      appId,
    })
  }, [appId, pinState, sessionId, t])

  // POO-205 save (保存到空间): Main packages the bundle and the Electron
  // bridge saves it into the current space's 我的应用 list (myapps:create).
  // Only a real bundle file in a real session can save — the same gating as
  // the save-to-device action — and the packaging API must actually exist: a
  // structural check (not the global electronAPI typing, which would leak
  // Electron types into this shared package) keeps the button out of
  // non-Electron shells (webui) where no bridge serves the CustomEvent.
  const hasElectronPublishBridge = typeof (window as {
    electronAPI?: { packageGenUiAppArtifact?: unknown }
  }).electronAPI?.packageGenUiAppArtifact === 'function'
  const canPublish = Boolean(indexPath && sessionId && hasElectronPublishBridge)
  const [publishState, setPublishState] = React.useState<'idle' | 'pending' | 'published' | 'error'>('idle')
  /** POO-205 A3b: this save landed as a new VERSION of an existing row. */
  const [savedAsNewVersion, setSavedAsNewVersion] = React.useState(false)
  const [publishError, setPublishError] = React.useState<string | null>(null)
  /** Raw (possibly server-language) failure text, surfaced as a tooltip only. */
  const [publishErrorDetail, setPublishErrorDetail] = React.useState<string | null>(null)

  const handlePublish = React.useCallback(() => {
    if (!canPublish || publishState === 'pending') return
    const requestId = createPinRequestId()
    setPublishState('pending')
    setSavedAsNewVersion(false)
    setPublishError(null)
    setPublishErrorDetail(null)
    const unsubscribe = onGenUiAppPublishResult(requestId, (result) => {
      unsubscribe()
      if (result.ok) {
        setPublishState('published')
        setSavedAsNewVersion(Boolean(result.savedAsNewVersion))
      } else {
        setPublishState('error')
        // The raw error text may be a server-language diagnostic; the stable
        // error code localizes, the raw text stays in the tooltip.
        setPublishError(
          // POO-539 (Q10-B): a queued save (space leg failed, device-local
          // entry kept) is not a dead end — the client retries it
          // automatically once the space answers again.
          result.queuedLocally
            ? t('genui.app.saveQueuedOffline')
            : result.errorCode === 'no-active-space'
              ? t('genui.app.saveErrorNoSpace')
              : result.errorCode === 'packaging-failed'
                ? t('genui.app.saveErrorPackage')
                : t('genui.app.saveFailed'),
        )
        if (result.error) setPublishErrorDetail(result.error)
      }
    })
    dispatchGenUiAppPublish({
      requestId,
      sessionId: sessionId!,
      appId,
      title,
      // POO-539 (Q10-B): the unified save — the bridge installs the
      // offline-usable device-local entry from these, then saves into the
      // space (a failure queues the space leg for the automatic retry).
      indexPath,
      version,
      icon,
    })
  }, [appId, canPublish, icon, indexPath, publishState, sessionId, t, title, version])

  const publishTitle = t('genui.app.saveHint')

  // While this app has its tab on the right the card collapses to a
  // placeholder strip: no second live webview (one per app, always), the
  // name plus where it went and a way to find it again. Closing the tab
  // flips this back via the state broadcast.
  if (canvasOpen) {
    return (
      <div
        className={cn('rounded-lg overflow-hidden border bg-muted/10 px-3 py-2 flex items-center gap-1.5', className)}
        data-genui-canvas-placeholder={appId}
      >
        <AppWindow className="w-3.5 h-3.5 text-muted-foreground/70 shrink-0" />
        <span className="text-[14px] text-muted-foreground font-medium truncate flex-1 min-w-0">{title}</span>
        <span className="shrink-0 text-[14px] text-muted-foreground/70">{t('genui.app.openedInCanvas')}</span>
        <button
          type="button"
          onClick={handleFocusCanvas}
          className="shrink-0 inline-flex items-center gap-1 text-[14px] font-medium rounded-md px-2 py-1 border border-border text-muted-foreground hover:text-accent hover:border-accent/40 transition-colors"
        >
          {t('genui.app.showInCanvas')}
        </button>
      </div>
    )
  }

  return (
    <div className={cn('rounded-lg overflow-hidden border bg-muted/10', className)}>
      <div className="px-3 py-2 bg-muted/50 border-b flex items-center gap-1.5">
        <AppWindow className="w-3.5 h-3.5 text-muted-foreground/70 shrink-0" />
        <span className="text-[14px] text-muted-foreground font-medium truncate flex-1 min-w-0">{title}</span>
        {typeof version === 'number' && (
          <span className="shrink-0 text-[14px] px-1.5 py-0.5 rounded-full bg-muted text-muted-foreground/80 tabular-nums">
            {t('genui.app.version', { version })}
          </span>
        )}
        {canOpenCanvas && (
          <button
            type="button"
            onClick={handleOpenCanvas}
            className="shrink-0 inline-flex items-center gap-1 text-[14px] font-medium rounded-md px-2 py-1 border border-accent/30 bg-accent/[0.07] text-accent hover:bg-accent/[0.12] hover:border-accent/50 transition-colors"
          >
            <PanelRight className="w-3 h-3" />
            {t('genui.app.openInCanvas')}
          </button>
        )}
        {indexPath && hasElectronBridge && (
          <button
            type="button"
            onClick={isPinned ? handleUnpin : handlePin}
            disabled={pinState === 'pending'}
            className={cn(
              'shrink-0 inline-flex items-center gap-1 text-[14px] font-medium rounded-md px-2 py-1 border transition-colors',
              isPinned
                ? 'border-success/30 text-success bg-success/[0.06] hover:border-success/50'
                : 'border-border text-muted-foreground hover:text-foreground hover:bg-muted',
            )}
          >
            {isPinned ? <PinOff className="w-3 h-3" /> : <Pin className="w-3 h-3" />}
            {isPinned ? t('genui.app.unpin') : t('genui.app.pin')}
          </button>
        )}
        {canPublish && (
          <button
            type="button"
            onClick={handlePublish}
            disabled={
              publishState === 'pending'
              || publishState === 'published'
            }
            title={publishTitle}
            className={cn(
              'shrink-0 inline-flex items-center gap-1 text-[14px] font-medium rounded-md px-2 py-1 border transition-colors',
              publishState === 'published'
                ? 'border-success/30 text-success bg-success/[0.06]'
                : 'border-border text-muted-foreground hover:text-foreground hover:bg-muted',
            )}
          >
            <Globe className="w-3 h-3" />
            {publishState === 'published'
              ? savedAsNewVersion
                ? t('genui.app.savedAsNewVersion')
                : t('genui.app.savedToMyApps')
              : publishState === 'pending'
                ? t('genui.app.savingToMyApps')
                : t('genui.app.saveToMyApps')}
          </button>
        )}
      </div>
      {(pinError || publishError) && (
        <div
          className="px-3 py-1.5 text-[14px] text-destructive/80 bg-destructive/[0.04] border-b"
          title={publishErrorDetail ?? undefined}
        >
          {publishError ?? pinError}
        </div>
      )}
      {loadFailed ? (
        <div className="h-[320px] flex items-center justify-center text-[14px] text-muted-foreground/70">
          {t('genui.app.loadError')}
        </div>
      ) : (
        <webview
          ref={webviewRef as React.RefObject<HTMLElement>}
          src={src}
          partition={partition}
          webpreferences="contextIsolation=yes,nodeIntegration=no,sandbox=yes"
          className="w-full h-[320px] bg-white"
        />
      )}
    </div>
  )
}

/**
 * Merge successive generate_app calls in one turn by app id: a later call
 * (initial or updateOf rewrite) overrides the earlier entry in place, so the
 * transcript shows one card per app with the newest content.
 */
export function mergeGenUiAppCalls(calls: Array<GenUiAppCardProps>): GenUiAppCardProps[] {
  const byId = new Map<string, GenUiAppCardProps>()
  const order: string[] = []
  for (const call of calls) {
    if (!byId.has(call.appId)) order.push(call.appId)
    byId.set(call.appId, call)
  }
  return order.map(id => byId.get(id)!)
}

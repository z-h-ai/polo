/**
 * BrowserPaneManager
 *
 * Owns browser instances. Two carrying models coexist (POO-265 decision A/M):
 *  - Legacy instances own a dedicated frameless BrowserWindow (popup ⇄
 *    sidebar embed) and keep their pre-POO-265 behavior unchanged.
 *  - Area tabs (createAreaTab) have NO dedicated window — `window` is null
 *    and the page view lives either embedded in a main window sidebar or
 *    parked on a shared offscreen parking window (or detached from any
 *    window). Both models share the session/cookie partition and CDP
 *    automation support.
 */

import {BrowserActionNotDispatched, digestFacts, type BrowserActionFacts} from '@polo-ai/shared/agent/browser-action-authorization'
import type { AgentBrowserControlCommand, AgentBrowserControlMode } from '@polo-ai/shared/agent/browser-tools'
import { join, normalize, parse as parsePath, sep } from 'path'
import { pathToFileURL } from 'node:url'
import { existsSync, mkdirSync, realpathSync } from 'fs'
import { tmpdir } from 'os'
import { validateFilePath, getWorkspaceAllowedDirs } from '@polo-ai/server-core/handlers'
import { parseBrowserOwnerKey, stripBrowserOwnerKeyPrefix, isBrowserOwnerKey } from '@polo-ai/server-core/domain'
import { BrowserView, BrowserWindow, Menu, app, ipcMain, nativeTheme, session, shell, dialog, type Session as ElectronSession } from 'electron'
import { mainLog } from './logger'
import { matchBrowserAreaShortcut, type BrowserAreaShortcutAction } from './menu'
import { captureCompleteTrustedSessionScopeToken, isTrustedSessionScopeTokenCurrent, getAccountTransitionEpoch, getTrustedAccountGeneration, getSyncTrustedProductSpaceAccountState, isAccountTransitionInProgress, type TrustedSessionScopeToken } from '@polo-ai/server-core/handlers/rpc/trusted-product-space-account'
import { onRuntimeScopeChanged, getRuntimeFenceGeneration, getRuntimeActiveProductSpace, isRuntimeProductSpaceRestricted } from '@polo-ai/server-core/runtime/product-space-executions'
import { describeDeepLinkForLog, describeUrlForLog } from './deep-link-log'
import type { WindowManager } from './window-manager'
import { BrowserCDP, type AccessibilitySnapshot, type ElementGeometry } from './browser-cdp'
import { BrowserNavigationBlockedError, POLO_AI_DEEPLINK_SCHEME_PREFIX, resolveBrowserNavigationUrl } from './browser-navigation-scheme'
import {
  type BrowserEmptyStateLaunchPayload,
  type BrowserEmptyStateLaunchResult,
  type BrowserEmbedBounds,
  type BrowserElementPickerEvent,
  type BrowserInstanceInfo,
  type BrowserDownloadUiEvent,
  type WebElementReference,
} from '../shared/types'
import { DEFAULT_THEME, loadAppTheme, getAllowRemoteEvaluate } from '@polo-ai/shared/config'
import { i18n } from '@polo-ai/shared/i18n'
import { CodedError } from '@polo-ai/shared/protocol'
import { getDeepLinkCallbackBridge } from './deep-link-callback-bridge'
import { getBrowserLiveFxCornerRadii } from '../shared/browser-live-fx'
import { isOverlayPreloadPresent } from './overlay-preload-guard'
import { isFileTabPreloadPresent } from './file-tab-preload-guard'
// U9: the file tab's menu item DEFINITIONS are U8b's pure module — one source
// shared by the nav-row 「⋯」 menu (renderer) and the U7 context menu (Main,
// wired here). No electron/renderer dependencies in the module itself.
import { fileTabContextMenuItems, fileTabPathFromUrl, type FileTabMenuItemId } from '../renderer/components/browser/file-tab-menu-items'
import {
  FILE_TAB_SESSION_PARTITION,
  decideFileTabFrameNavigation,
  installFileTabSessionPolicies,
  installPoloFileProtocol,
  isRegisteredFileTabWebContents,
  registerFileTabWebContents,
  unregisterFileTabWebContents,
} from './browser-file-protocol'
import type {
  IBrowserPaneManager,
  BrowserInstanceSnapshot,
} from '@polo-ai/server-core/handlers'
import type {
  BrowserCapabilityRequest,
  ScreenshotResultWire,
} from '@polo-ai/server-core/transport'

export type { BrowserInstanceInfo }

/**
 * POO-477 (承接 POO-292 遗留一): the pre-dispatch review for an authorized
 * arbitrary script. Between the authorization and the dispatch the TOP-LEVEL
 * frame identity — url + documentId, the same trusted anchors the inspected
 * facts carry — must be UNCHANGED. Evaluate has no usable element digest (its
 * probe resolves the volatile page-level target by design), so this identity
 * check is LAYERED ON TOP of the shared digest mechanism rather than a
 * replacement of it: the digest comparison keeps guarding the element verbs,
 * and evaluate runs the identity comparison as ITS additional gate in the
 * same pre-dispatch position.
 *
 * A mismatch refuses with the SAME 「Browser target changed」 verdict the click
 * path uses: isPageChangeRefusal maps it to the settled 'page_or_policy_changed'
 * notice for a presented card, the audit records not_dispatched, and an
 * unconfirmed action may re-authorize against fresh facts in perform's bounded
 * retry. Unit-testable on purpose — no electron imports run in the function.
 */
export function assertEvaluateTargetUnchanged(facts: Pick<BrowserActionFacts, 'url' | 'documentId'>, top: { url: string; documentId: string } | null | undefined): void {
  if (!top || top.url !== facts.url || top.documentId !== facts.documentId)
    throw new BrowserActionNotDispatched('[BROWSER_PRE_DISPATCH] Browser target changed; nothing was executed')
}

/**
 * POO-477 review P2-3 (third-round review P2-6 narrowed): Polo's OWN temp
 * STAGING prefixes — the tmpdir shapes Polo itself writes and a browser upload
 * may legitimately consume. Each entry names its real writer:
 */
const BROWSER_UPLOAD_TMP_STAGING_PREFIXES: readonly string[] = [
  // 分块聊天转送的暂存目录（写入方：server-core handlers/rpc/transfer，polo-ai-transfer-<uuid>/）。
  'polo-ai-transfer-',
  // 项目上下文 zip 批量上传的暂存目录（写入方：server-core project-context/batch-staging，polo-pc-upload-staging/<batchId>/）。
  'polo-pc-upload-staging/',
  // 图片转码输出目录（写入方：main/platform 转码器，polo-transcode-<random>/）。
  'polo-transcode-',
  // genui 应用构建包暂存目录（写入方：server-core handlers/genui，polo-myapps-<random>/）。
  'polo-myapps-',
  // 剪贴板图片暂存「文件」（写入方：shared utils/files，polo-aipboard-<ts>.png 直接落在 tmpdir 根下）。
  'polo-aipboard-',
]
// Entries are PATH PREFIXES, not directory names: mkdtemp templates carry a
// random suffix and the clipboard staging writes files (not dirs), so the
// match is a literal startsWith against the canonical temp root (trailing
// separators are part of the prefix where the staging root is a fixed name).
// Deliberately NOT listed (third-round review P2-6):
//   - polo-host-llm-       the host LLM subprocess's PRIVATE HOME —
//                          config/credential-bearing, never an upload source;
//   - polo-app-pi-sess-    the app-SDK subprocess's PRIVATE HOME
//                          (app-sdk-session spawns it with HOME/TMPDIR/TMP/TEMP
//                          and sessionPath all pointing there) — it holds
//                          another session's conversation records, never an
//                          upload source.

/**
 * POO-404 rule 13 (承接于 POO-477, browser upload scenario only): the allowed
 * directories for an upload path check — the workspace whitelist PLUS the
 * canonical OS temp directory spelling. The shared containment compares the
 * file's REAL path against these RAW spellings, so the temp dir must be
 * realpathed here: on macOS os.tmpdir() reports /var/folders/… while a real
 * file resolves to /private/var/…, and without the canonical spelling the
 * session-attachment upload was refused as outside allowed directories.
 * (POO-477 review P2-3 narrows the EFFECTIVE temp allowance in
 * {@link resolveUploadPaths} down to {@link BROWSER_UPLOAD_TMP_STAGING_PREFIXES}
 * — this list stays the shared-validator input so canonical-spelling matches
 * keep working there; the shared validator itself is untouched.)
 */
export function browserUploadAllowedDirs(workspaceId: string | null | undefined): string[] {
  const dirs = [...getWorkspaceAllowedDirs(workspaceId)]
  try {
    dirs.push(realpathSync.native(tmpdir()))
  } catch {
    dirs.push(tmpdir())
  }
  return dirs
}

/**
 * POO-477 review P2-3: true when a REAL file path sits under the OS temp
 * directory but OUTSIDE every Polo staging prefix. The shared validator's
 * base set hardcodes the whole temp dir (shared code untouched), so the
 * browser-upload scenario narrows AFTER it: an arbitrary app's file under
 * tmpdir refuses with the shared wording, while Polo's staged attachments
 * (chat transfer, zip batches, transcoded images, genui bundles) pass.
 */
export function outsideBrowserUploadTmpStaging(realPath: string): boolean {
  let canonicalTmp: string
  try {
    canonicalTmp = realpathSync.native(tmpdir())
  } catch {
    canonicalTmp = tmpdir()
  }
  const candidate = normalize(realPath)
  const tmpRoot = normalize(canonicalTmp)
  const underTmp = candidate === tmpRoot || candidate.startsWith(tmpRoot + sep)
  if (!underTmp)
    return false
  return !BROWSER_UPLOAD_TMP_STAGING_PREFIXES.some(prefix => candidate.startsWith(normalize(join(tmpRoot, prefix))))
}

const VITE_DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL
const TOOLBAR_LOAD_MAX_RETRIES = 4
const TOOLBAR_LOAD_RETRY_DELAY_MS = 500
const TOOLBAR_HEIGHT = 48
const MAX_CONSOLE_LOG_ENTRIES = 500
const MAX_NETWORK_LOG_ENTRIES = 500
const MAX_DOWNLOAD_LOG_ENTRIES = 200
const DEFAULT_WAIT_TIMEOUT_MS = 10_000
const DEFAULT_WAIT_POLL_MS = 100
const SCREENSHOT_HIDDEN_CAPTURE_ATTEMPTS = 3
const SCREENSHOT_RETRY_DELAY_MS = 120
const SCREENSHOT_RESCUE_PAINT_DELAY_MS = 180
const SCREENSHOT_NETWORK_IDLE_TIMEOUT_MS = 1_000
const SCREENSHOT_NETWORK_IDLE_MS = 300
const THEME_COLOR_SIGNAL_PREFIX = '__craft_theme_color__:'
const THEME_COLOR_NULL_SENTINEL = '__NULL__'
/** POO-135: page→main signal prefix for the in-page element picker. */
const ELEMENT_PICKER_SIGNAL_PREFIX = '__polo-element-pick:'
const ELEMENT_PICKER_TEXT_MAX = 500
const ELEMENT_PICKER_ARIA_MAX = 160
const ELEMENT_PICKER_LOCATOR_MAX = 300
const ELEMENT_PICKER_TITLE_MAX = 200
const ELEMENT_PICKER_LOCATOR_DEPTH = 12
const THEME_OBSERVER_MIN_INTERVAL_MS = 120
const EARLY_THEME_EXTRACTION_DELAY_MS = 100
const BROWSER_EMPTY_STATE_PAGE = 'browser-empty-state.html'

/**
 * POO-265 U1a / P1 probe: platform switch for the parking-window sink.
 * macOS shows the parking window INACTIVE and offscreen (x/y = -20000, all
 * displays) — the only measured configuration that keeps both screenshots and
 * injected input working while parked. Windows / Linux keep the parking
 * window hidden (unmeasured: Chromium occlusion tracking may flag offscreen
 * windows as occluded and some Linux WMs clamp window positions back on
 * screen), which still allows screenshots but not injected input.
 */
export const PARKING_WINDOW_OFFSCREEN = process.platform === 'darwin'
/** Offscreen parking coordinates — outside every connected display (P1). */
const PARKING_WINDOW_OFFSCREEN_XY = -20000
/** Fallback parking size when a tab has no recorded embed bounds and no main window is known. */
const PARKING_WINDOW_FALLBACK_WIDTH = 1200
const PARKING_WINDOW_FALLBACK_HEIGHT = 900

const THEME_COLOR_EXTRACTOR_FN = String.raw`
() => {
  const toHex = (r, g, b) => '#' + [r, g, b].map(c => c.toString(16).padStart(2, '0')).join('');

  const parseColor = (str) => {
    if (!str) return null;
    str = str.trim();
    const hm = /^#([0-9a-f]{3,8})$/i.exec(str);
    if (hm) {
      const h = hm[1];
      let r, g, b;
      if (h.length === 3) { r = parseInt(h[0]+h[0],16); g = parseInt(h[1]+h[1],16); b = parseInt(h[2]+h[2],16); }
      else if (h.length >= 6) { r = parseInt(h.slice(0,2),16); g = parseInt(h.slice(2,4),16); b = parseInt(h.slice(4,6),16); }
      else return null;
      return toHex(r, g, b);
    }
    const rm = str.match(/rgba?[\(]\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/);
    if (rm) return toHex(+rm[1], +rm[2], +rm[3]);
    return null;
  };

  const parseBg = (el) => {
    if (!el) return null;
    const bg = getComputedStyle(el).backgroundColor;
    if (!bg || bg === 'transparent' || bg === 'rgba(0, 0, 0, 0)') return null;
    return parseColor(bg);
  };

  // 1. theme-color meta — respect media attribute for light/dark
  const metas = document.querySelectorAll('meta[name="theme-color"]');
  for (const m of metas) {
    const media = m.getAttribute('media');
    if (media && !window.matchMedia(media).matches) continue;
    const c = parseColor(m.content);
    if (c) return c;
  }

  // 2. Safari-like approach: sample fixed/sticky elements at viewport top-center
  const els = document.elementsFromPoint(window.innerWidth / 2, 4);
  for (const el of els) {
    if (el === document.documentElement || el === document.body) continue;
    const style = getComputedStyle(el);
    const pos = style.position;
    if (pos !== 'fixed' && pos !== 'sticky') continue;
    const rect = el.getBoundingClientRect();
    if (rect.width < window.innerWidth * 0.8) continue;
    const c = parseBg(el);
    if (c) return c;
  }

  // 3. Fallback: body then html
  return parseBg(document.body) || parseBg(document.documentElement) || null;
}
`

/**
 * POO-135: in-page element picker. Injected via executeJavaScript on toggle;
 * reports back through the console-message signal channel (the page sandbox
 * has no IPC). Static script — no page-controlled interpolation. Only
 * whitelist snapshot fields are reported: visible text, tag, accessible
 * name, locator chain, page title, page URL. Form-control VALUES are never
 * read (passwords, hidden inputs, user-typed text stay on the page); script
 * / style / template content and whole-page text are never collected.
 */
const ELEMENT_PICKER_SCRIPT = String.raw`
(() => {
  var SIGNAL = '__polo-element-pick:';
  if (window.__poloElementPicker) {
    try { window.__poloElementPicker.teardown(); } catch (e) {}
  }
  var doc = document;
  var overlay = doc.createElement('div');
  var label = doc.createElement('div');
  overlay.setAttribute('aria-hidden', 'true');
  label.setAttribute('aria-hidden', 'true');
  overlay.style.cssText = 'position:fixed;left:0;top:0;z-index:2147483646;pointer-events:none;display:none;border:2px solid #6366f1;background:rgba(99,102,241,0.12);border-radius:4px;';
  label.style.cssText = 'position:fixed;left:0;top:0;z-index:2147483647;pointer-events:none;display:none;max-width:min(280px,calc(100vw - 16px));padding:5px 8px;background:#1f2937;color:#f9fafb;font:11px/1.4 -apple-system,BlinkMacSystemFont,\'Segoe UI\',sans-serif;border-radius:6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
  function mount() {
    if (!doc.body) return false;
    doc.body.appendChild(overlay);
    doc.body.appendChild(label);
    return true;
  }
  var mounted = mount();

  var SENSITIVE_SEL = 'input[type=password],input[type=hidden]';
  var HIDDEN_SEL = '[hidden],[aria-hidden="true"],script,style,template,noscript,head,meta,link,title';
  var FRAME_SEL = 'iframe,frame,object,embed';

  function collapse(text) {
    return String(text || '').replace(/\s+/g, ' ').trim();
  }
  function summarize(el) {
    if (el.closest(SENSITIVE_SEL)) return '敏感内容';
    if (el.closest(FRAME_SEL)) return '嵌入内容 · 暂不支持';
    if (el.closest(HIDDEN_SEL)) return '不可见内容';
    var tag = el.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
      var named = el.getAttribute('aria-label') || el.getAttribute('placeholder') || '';
      return '表单控件' + (named ? ' · ' + collapse(named).slice(0, 64) : '');
    }
    var text = collapse(el.innerText);
    return text ? text.slice(0, 64) : '无文本';
  }
  function locate(el) {
    var chain = [];
    var node = el;
    while (node && node !== doc.documentElement && chain.length < 12) {
      var parent = node.parentElement;
      var index = 1;
      var cursor = node;
      while ((cursor = cursor.previousElementSibling)) index++;
      chain.unshift(node.tagName.toLowerCase() + ':nth-child(' + index + ')');
      node = parent;
    }
    return chain.join(' > ');
  }
  function isCssHidden(node) {
    // POO-135 r1: selector-hidden is checked via HIDDEN_SEL above; this also
    // rejects CSS-hidden elements (display:none / visibility:hidden / zero
    // box) so their text is never captured as visible content.
    var cursor = node;
    while (cursor && cursor.nodeType === 1) {
      var style = doc.defaultView && doc.defaultView.getComputedStyle(cursor);
      if (style) {
        if (style.display === 'none' || style.visibility === 'hidden') return true;
        var rect = cursor.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return true;
      }
      if (cursor === doc.documentElement) break;
      cursor = cursor.parentElement;
    }
    return false;
  }
  function buildReference(el) {
    var tag = el.tagName.toLowerCase();
    var sensitive = !!el.closest(SENSITIVE_SEL);
    var framed = !!el.closest(FRAME_SEL);
    var hidden = !!el.closest(HIDDEN_SEL);
    if (sensitive) return { kind: 'unavailable', reason: 'sensitive' };
    if (framed) return { kind: 'unavailable', reason: 'iframe' };
    if (hidden || isCssHidden(el) || el === doc.documentElement || el === doc.body) return { kind: 'unavailable', reason: 'hidden' };
    var isForm = tag === 'input' || tag === 'textarea' || tag === 'select';
    var text = isForm ? '' : collapse(el.innerText).slice(0, 500);
    var aria = collapse(el.getAttribute('aria-label') || '').slice(0, 160)
      || collapse(el.getAttribute && el.getAttribute('placeholder') || '').slice(0, 160)
      || '';
    return {
      kind: 'picked',
      reference: {
        tag: tag,
        text: text,
        aria: aria,
        locator: locate(el).slice(0, 300),
        pageTitle: collapse(doc.title || '').slice(0, 200),
        url: String(location.href || '').slice(0, 2048)
      }
    };
  }
  function hideVisuals() {
    overlay.style.display = 'none';
    label.style.display = 'none';
  }
  function onMouseMove(event) {
    if (!mounted) mounted = mount();
    var el = event.target;
    if (!(el instanceof Element) || !doc.contains(el)) { hideVisuals(); return; }
    var rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) { hideVisuals(); return; }
    overlay.style.display = 'block';
    overlay.style.left = rect.left + 'px';
    overlay.style.top = rect.top + 'px';
    overlay.style.width = rect.width + 'px';
    overlay.style.height = rect.height + 'px';
    var text = el.tagName.toLowerCase() + ' · ' + summarize(el);
    label.textContent = text;
    label.style.display = 'block';
    var box = label.getBoundingClientRect();
    var left = Math.min(Math.max(4, rect.left), window.innerWidth - box.width - 4);
    var top = rect.top > box.height + 12 ? rect.top - box.height - 6 : rect.bottom + 6;
    label.style.left = left + 'px';
    label.style.top = Math.max(4, top) + 'px';
  }
  function onClick(event) {
    event.preventDefault();
    event.stopPropagation();
    if (event.stopImmediatePropagation) event.stopImmediatePropagation();
    var el = event.target;
    if (!(el instanceof Element)) return;
    report(buildReference(el));
  }
  function onKey(event) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      report({ kind: 'cancel' });
    }
  }
  function onScroll() { hideVisuals(); }
  function report(payload) {
    try { console.log(SIGNAL + JSON.stringify(payload)); } catch (e) {}
  }
  window.addEventListener('mousemove', onMouseMove, true);
  window.addEventListener('click', onClick, true);
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('scroll', onScroll, true);
  window.addEventListener('resize', onScroll, true);
  doc.documentElement.style.cursor = 'crosshair';
  window.__poloElementPicker = {
    teardown: function () {
      window.removeEventListener('mousemove', onMouseMove, true);
      window.removeEventListener('click', onClick, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onScroll, true);
      try { overlay.remove(); label.remove(); } catch (e) {}
      doc.documentElement.style.cursor = '';
      try { delete window.__poloElementPicker; } catch (e) { window.__poloElementPicker = undefined; }
    }
  };
  return true;
})()
`

/** POO-135: idempotent teardown script for the in-page element picker. */
const ELEMENT_PICKER_TEARDOWN_SCRIPT = String.raw`
(() => {
  if (window.__poloElementPicker) {
    try { window.__poloElementPicker.teardown(); } catch (e) {}
  }
  return true;
})()
`

/** IPC channels for the browser toolbar preload */
const TOOLBAR_CHANNELS = {
  NAVIGATE: 'browser-toolbar:navigate',
  GO_BACK: 'browser-toolbar:go-back',
  GO_FORWARD: 'browser-toolbar:go-forward',
  RELOAD: 'browser-toolbar:reload',
  STOP: 'browser-toolbar:stop',
  MENU_GEOMETRY: 'browser-toolbar:menu-geometry',
  FORCE_CLOSE_MENU: 'browser-toolbar:force-close-menu',
  HIDE: 'browser-toolbar:hide',
  RETURN: 'browser-toolbar:return-to-sidebar',
  DESTROY: 'browser-toolbar:destroy',
  STATE_UPDATE: 'browser-toolbar:state-update',
  THEME_COLOR: 'browser-toolbar:theme-color',
  /** product-closure U6: main→toolbar UI-language sync. */
  LANGUAGE_CHANGED: 'browser-toolbar:language-changed',
} as const

/**
 * POO-265 U3b (Spec D8): IPC channels for the native agent overlay capsule
 * (preload `browser-overlay.ts` → `window.browserOverlay`). The overlay
 * webContents is registered at creation and every handler validates the
 * sender against that registry before touching session state.
 */
const OVERLAY_CHANNELS = {
  TAKE_OVER: 'browser-overlay:take-over',
  HAND_BACK: 'browser-overlay:hand-back',
  STOP: 'browser-overlay:stop',
  STATE: 'browser-overlay:state',
} as const
export const BROWSER_OVERLAY_CHANNELS = OVERLAY_CHANNELS

/**
 * POO-265 U3b r1 (review M1, Spec D8): while the user has TAKEN OVER, the
 * overlay must not cover the page — it shrinks to a bottom capsule strip of
 * this height (x / width follow the page rect, bottom aligned), so the page
 * view is exposed and operable. Operating keeps the full-size view (its shield
 * is what blocks page clicks); the legacy toolbar menu keeps its full-size
 * tap-catcher.
 */
const OVERLAY_CAPSULE_STRIP_HEIGHT = 56

/**
 * POO-265 U3b: state pushed to the overlay page over {@link OVERLAY_CHANNELS.STATE}.
 * Display strings are resolved in Main (i18n.t) so the capsule follows the
 * app language without the overlay page carrying any i18n machinery.
 */
export interface BrowserOverlayStatePayload {
  visible: boolean
  /** Present only while visible: the assistant drives, or the user has taken over. */
  controlMode?: 'operating' | 'taken-over'
  /** Legacy-popup menu tap-catcher (shield active, no visuals). Area tabs never set it. */
  tapCatcher?: boolean
  /** Top-right chip text (`displayName — intent`, i18n fallback). */
  chipLabel?: string
  /** Capsule text: 「助手正在操作此页面」 or 「已接管 · 交还给助手」. */
  capsuleText?: string
  /** Capsule primary button label: 「接管」 or 「交还」. */
  primaryLabel?: string
  primaryAction?: 'take-over' | 'hand-back'
  /** Capsule stop button label (「停止」) — operating mode only. */
  stopLabel?: string
  /** Resolved accent color for the page-area outline (Spec D8) — operating mode only. U3b r2 (review R1): taken_over does NOT carry it — its overlay is the bottom capsule strip, which gets no outline (ruling). */
  accent?: string
}

/** Injected invoker for the overlay buttons — resolves to the U3a `sessions.browserControl` RPC (take over → 'taken_over', stop → 'stopped', hand back → 'none'). The workspace id is the instance's local stamp (L), used to bind the loopback client's handshake. */
export type BrowserControlInvoker = (input: { sessionKey: string; workspaceId: string | null; mode: AgentBrowserControlMode }) => Promise<{ mode: AgentBrowserControlMode }>

export const BROWSER_PANE_SESSION_PARTITION = 'persist:browser-pane'
const SESSION_PARTITION = BROWSER_PANE_SESSION_PARTITION

interface AgentControlState {
  active: boolean
  sessionId: string
  displayName?: string
  intent?: string
  /**
   * POO-265 U3b (decision E): desktop mirror of the server's browser-control
   * mode. `'none'` = the assistant is operating (locked); `'taken_over'` /
   * `'stopped'` = the page is unlocked (the capsule switches / hides).
   * Server → desktop updates arrive through the `setAgentControlState`
   * capability method (dispatchCapability → {@link setAgentControlState}).
   */
  mode: AgentBrowserControlMode
}

interface AgentControlLockState {
  active: boolean
  previousResizable: boolean
}

interface BrowserScope { token: TrustedSessionScopeToken | null; snapshot: string }
interface ScrollTransfer {
  token: string; epoch: number; ready: boolean; revision: number; restoring: boolean; settled: boolean
  position?: { x: number; y: number }; bounds?: BrowserEmbedBounds
  quietTimer?: ReturnType<typeof setTimeout>; deadlineTimer?: ReturnType<typeof setTimeout>
}
interface BrowserInstance {
  scope: BrowserScope
  navigationEpoch: number
  automaticPresentationEligible: boolean
  scrollTransfer: ScrollTransfer | null
  id: string
  /**
   * POO-265 decision A: the dedicated popup window. Non-null only for legacy
   * instances — area tabs have no dedicated window and park on a shared
   * parking window (or on no window at all) instead.
   */
  window: BrowserWindow | null
  /** Legacy instances only — area tabs render chrome in the renderer (null). */
  toolbarView: BrowserView | null
  pageView: BrowserView
  /** Legacy instances only — the native agent overlay is popup-window-only. */
  nativeOverlayView: BrowserView | null
  cdp: BrowserCDP
  currentUrl: string
  title: string
  favicon: string | null
  isLoading: boolean
  canGoBack: boolean
  canGoForward: boolean
  boundSessionId: string | null
  ownerType: 'session' | 'manual'
  ownerSessionId: string | null
  /**
   * POO-265 U1a: area-tab metadata. Undefined on legacy instances. `role`
   * gates isolation in U1b — until then it only rides on the instance and its
   * broadcast info.
   */
  role?: 'agent' | 'user'
  kind?: 'web' | 'file-html'
  /**
   * POO-265 U8: true for tabs created by {@link createFileTab} — they run on
   * the `browser-file-tab` session (polo-file: protocol, CSP + webRequest
   * filter) and get the pure-deny navigation rules instead of the browser
   * partition's deep-link / popup handling.
   */
  isFileTab?: boolean
  /** Area key `(workspaceId, ownerSessionId)` grouping tabs of one area. */
  areaKey?: string | null
  /**
   * Review r1 M-1 (Plan-author ruling): whether this tab is the ACTIVE tab of
   * its area (`activateAreaTab`); other tabs of the same area lose the marker.
   * It must NOT gate `automaticPresentationEligible` — that marker is consumed
   * only by an actual automatic presentation (decision E / Spec D8).
   */
  activeInArea?: boolean
  /**
   * Review r1 M-2: viewport an automation client requested via `windowResize`
   * while the tab had no window. Applied only while parked
   * (`attachInstanceToSink`); embedding keeps the sidebar-driven bounds.
   */
  requestedViewportSize?: { width: number; height: number } | null
  /**
   * Workspace this instance is associated with, or `null` for unbound manual
   * windows. Renderers in other workspaces filter such entries out of the tab
   * strip / status badge. Stamped at create-time (or first bind) — once non-null,
   * subsequent rebinds may overwrite it with the new binder's workspace.
   */
  workspaceId: string | null
  isVisible: boolean
  isHiding: boolean
  keepAliveOnWindowClose: boolean
  toolbarReady: boolean
  toolbarMenuOpen: boolean
  toolbarMenuHeight: number
  toolbarMenuOverlayActive: boolean
  showOnCreate: boolean
  pendingShowOnReady: boolean
  pendingShowToken: number
  lastAction: LastBrowserAction | null
  agentControl: AgentControlState | null
  lockState: AgentControlLockState
  nativeOverlayReady: boolean
  themeColor: string | null
  inPageThemeTimer: ReturnType<typeof setTimeout> | null
  themeObserverToken: string | null
  consoleLogs: BrowserConsoleEntry[]
  networkLogs: BrowserNetworkEntry[]
  downloads: BrowserDownloadEntry[]
  lastLaunchToken: string | null
  /**
   * POO-135: where the page view currently lives — the dedicated popup
   * window (`popup`, pre-POO-135 behavior) or the main window's right
   * sidebar (`embedded`). The toolbar/overlay views always stay on the
   * popup window; only the page view migrates.
   */
  pageStartup: Promise<void> | null
  popupRequested: boolean
  /**
   * POO-265 U1a: legacy instances only ever use `'popup' | 'embedded'`;
   * area tabs only ever use `'parked' | 'embedded'`. The three fields below
   * (embeddedHostWindow / embeddedViewsAttached / embedOccluded) resolve the
   * embedded state into parked / embedded+attached / embedded+yielding.
   */
  hostMode: 'popup' | 'embedded' | 'parked'
  /** Last sidebar host, retained while popped out so hide returns to the same window. */
  sidebarHostWindow: BrowserWindow | null
  /** Host window while embedded (null in popup and parked mode). */
  embeddedHostWindow: BrowserWindow | null
  /**
   * POO-135 r1: whether the page view is actually attached to the embed host.
   * The sidebar container can unmount (tab switch, narrow viewport, session
   * switch, hide) while the instance stays embedded — the view is then
   * removed so it cannot cover window content, and re-attached on the next
   * valid bounds report.
   */
  embeddedViewsAttached: boolean
  /**
   * POO-198: the bounds the sidebar last reported for the embedded view. The
   * view is detached while window DOM must paint over the sidebar (fullscreen
   * overlays, modal scrims — a native view always composites above DOM), and
   * these bounds put it back exactly where the sidebar had it.
   */
  lastEmbedBounds: BrowserEmbedBounds | null
  /**
   * POO-198: the view is off the window because window DOM must paint over the
   * sidebar (not because the sidebar container unmounted) — only such a view
   * may be brought back when the DOM clears.
   */
  embedOccluded: boolean
  /** POO-135: whether the in-page element picker is armed on the page. */
  elementPicking: boolean
  /** POO-135: chat session the armed picker will target (renderer-declared). */
  elementPickingTargetSessionId: string | null
}

interface CreateBrowserInstanceOptions {
  show?: boolean
  ownerType?: 'session' | 'manual'
  ownerSessionId?: string
  workspaceId?: string | null
}

/** POO-265 U1a: role of an area tab. Isolation by role lands in U1b. */
export type BrowserAreaTabRole = 'agent' | 'user'
/** POO-265 U1a: content kind of an area tab (file tabs load via polo-file: in U8). */
export type BrowserAreaTabKind = 'web' | 'file-html'
/** POO-265 U1a: where parked area tab views live. P1 probe picked the default. */
export type BrowserTabSink = 'detached' | 'parking-window'

export interface CreateAreaTabOptions {
  role: BrowserAreaTabRole
  /** Local workspace id `L` (compound area key half; decision B). */
  workspaceId: string | null
  /** Owning session id (owner key for remote sessions once bound). */
  ownerSessionId: string | null
  kind: BrowserAreaTabKind
}

/**
 * POO-265 U1b: the area-tab extras (`role`, `kind`, `hostMode: 'parked'`,
 * `activeInArea`) now live on the shared `BrowserInstanceInfo` DTO
 * (packages/shared dto.ts), so this alias remains only for importers of the
 * U1a-era name. `areaKey` still rides along structurally on outbound infos
 * (see toInfo) — it becomes part of U2's `BrowserAreaInfo`.
 */
export type BrowserAreaInstanceInfo = BrowserInstanceInfo

export interface BrowserScreenshotOptions {
  mode?: 'raw' | 'agent'
  refs?: string[]
  includeLastAction?: boolean
  includeMetadata?: boolean
  /** Annotate screenshot with @eN labels on all interactive elements from accessibility tree */
  annotate?: boolean
  format?: 'png' | 'jpeg'
  jpegQuality?: number
}

export interface BrowserConsoleEntry {
  timestamp: number
  level: 'log' | 'info' | 'warn' | 'error'
  message: string
}

export interface BrowserConsoleOptions {
  level?: 'all' | BrowserConsoleEntry['level']
  limit?: number
}

export interface BrowserScreenshotRegionTarget {
  x?: number
  y?: number
  width?: number
  height?: number
  ref?: string
  selector?: string
  padding?: number
  format?: 'png' | 'jpeg'
  jpegQuality?: number
}

export interface BrowserNetworkEntry {
  timestamp: number
  method: string
  url: string
  status: number
  resourceType: string
  ok: boolean
}

export interface BrowserNetworkOptions {
  limit?: number
  status?: 'all' | 'failed' | '2xx' | '3xx' | '4xx' | '5xx'
  method?: string
  resourceType?: string
}

export interface BrowserWaitArgs {
  kind: 'selector' | 'text' | 'url' | 'network-idle'
  value?: string
  timeoutMs?: number
  pollMs?: number
  idleMs?: number
}

export interface BrowserWaitResult {
  ok: true
  kind: BrowserWaitArgs['kind']
  elapsedMs: number
  detail: string
}

export interface BrowserKeyArgs {
  key: string
  modifiers?: Array<'shift' | 'control' | 'alt' | 'meta'>
}

export interface BrowserDownloadEntry {
  id: string
  timestamp: number
  url: string
  filename: string
  state: 'started' | 'completed' | 'interrupted' | 'cancelled'
  bytesReceived: number
  totalBytes: number
  mimeType: string
  savePath?: string
}

export interface BrowserDownloadOptions {
  action?: 'list' | 'wait'
  limit?: number
  timeoutMs?: number
}

export interface BrowserScreenshotResult {
  imageBuffer: Buffer
  imageFormat: 'png' | 'jpeg'
  metadata?: {
    mode: 'raw' | 'agent'
    viewport?: {
      width: number
      height: number
      dpr: number
      scrollX: number
      scrollY: number
    }
    targets?: Array<{
      ref: string
      role?: string
      name?: string
      box: { x: number; y: number; width: number; height: number }
      clickPoint: { x: number; y: number }
    }>
    action?: {
      tool: string
      ref?: string
      status: 'succeeded' | 'failed'
      timestamp: number
    }
    annotationPartial?: boolean
    warnings?: string[]
    region?: {
      x: number
      y: number
      width: number
      height: number
    }
    targetMode?: 'coords' | 'ref' | 'selector'
  }
}

interface LastBrowserAction {
  tool: string
  ref?: string
  status: 'succeeded' | 'failed'
  geometry?: ElementGeometry
  timestamp: number
}

let instanceCounter = 0
/** POO-135: global monotonic id for captured element references. */
let elementReferenceCounter = 0

export class BrowserPaneManager implements IBrowserPaneManager {
  private instances: Map<string, BrowserInstance> = new Map()
  private pendingWaits = new Map<BrowserInstance, Set<AbortController>>()
  private offScope: (() => void) | null = null
  private scopeSnapshot(): string {
    return JSON.stringify([getAccountTransitionEpoch(), getTrustedAccountGeneration(), getRuntimeFenceGeneration(), getRuntimeActiveProductSpace(), getSyncTrustedProductSpaceAccountState().status])
  }
  private watchScope(): void {
    if (this.offScope) return
    this.offScope = onRuntimeScopeChanged(() => {
      for (const instance of [...this.instances.values()]) {
        const current = instance.scope.token ? isTrustedSessionScopeTokenCurrent(instance.scope.token) : instance.scope.snapshot === this.scopeSnapshot()
        if (!current || isAccountTransitionInProgress() || isRuntimeProductSpaceRestricted(getRuntimeActiveProductSpace())) {
          try { this.destroyInstance(instance.id) } catch (error) { mainLog.warn('[browser-pane] scope cleanup failed', error) }
        }
      }
    })
  }
  private destroyingIds: Set<string> = new Set()
  private stateChangeCallback: ((info: BrowserInstanceInfo) => void) | null = null
  private openRequestedCallback: ((info: BrowserInstanceInfo, host: BrowserWindow, reason: 'focus' | 'return' | 'automatic') => void) | null = null
  private removedCallback: ((id: string) => void) | null = null
  private sessionDestroyedCallback: ((workspaceId: string | null, sessionId: string) => void) | null = null
  private allDestroyedCallback: (() => void) | null = null
  private interactedCallback: ((id: string) => void) | null = null
  /**
   * POO-265 U3b (decision E / Spec D8 自动呈现): fired ONCE when an instance's
   * agent control jumps 未激活 → 激活 (`setAgentControl`). Single slot like the
   * other callbacks — handlers/browser.ts owns it and forwards into the area
   * manager's `presentInstance(id, host, 'automatic')` (the area manager does
   * NOT subscribe BPM slots directly).
   */
  private agentControlActivatedCallback: ((instanceId: string, host: BrowserWindow | null) => void) | null = null
  /**
   * POO-265 U3b: live overlay webContents ids → owning instance id. The
   * overlay IPC handlers validate `event.sender` against this registry — an
   * unregistered sender is refused before any state is touched.
   */
  private overlayWebContentsById = new Map<number, string>()
  /**
   * POO-265 U1b decision B: session → area index. Outer key is the bare
   * session id (owner-key prefix stripped at registration), inner key the
   * workspace id (`''` for null) — together the COMPOUND `(local workspace
   * id, session id)` key, so a bare-session lookup can never merge another
   * workspace's same-id area. Values count the area tabs registered per
   * compound key.
   */
  private areaTabsBySession = new Map<string, Map<string, number>>()
  private partitionPermissionsInitialized = false
  private partitionObserversInitialized = false
  /** POO-265 U8: the file-tab session's install steps (each once per process, r2 A-m1). */
  private fileTabProtocolInstalled = false
  private fileTabPoliciesInstalled = false
  private fileTabDownloadObserverInstalled = false
  private inFlightRequestsByWebContentsId = new Map<number, number>()
  private lastNetworkActivityByWebContentsId = new Map<number, number>()
  private popupWindowsByParentInstanceId = new Map<string, Set<BrowserWindow>>()
  private popupParentByWebContentsId = new Map<number, string>()
  /** POO-198: windows whose sidebar DOM is currently covering its native views. */
  private occludedEmbedWindows = new WeakSet<BrowserWindow>()
  private windowManager: WindowManager | null = null
  private sessionPathResolver: ((sessionId: string) => string | null) | null = null
  private sessionNameResolver: ((sessionId: string) => string | null) | null = null
  private elementPickerCallback: ((event: BrowserElementPickerEvent) => void) | null = null
  // product-closure U11: terminal download outcome for the renderer toast.
  private downloadEventCallback: ((event: BrowserDownloadUiEvent) => void) | null = null

  // --- POO-265 U1a: area-tab parking sink -------------------------------------
  /**
   * Where parked area tab views live. Default `'parking-window'` per the P1
   * probe: `'detached'` views cannot be screenshotted (capturePage 0/20) and
   * drop every injected input event, while an offscreen shown window on macOS
   * keeps both working. `'detached'` stays a legal value (test doubles and
   * fallback) — a detached parked tab cannot be screenshotted and does not
   * receive injected input (P1 probe conclusion).
   */
  private tabSink: BrowserTabSink = 'parking-window'
  /** Shared offscreen window hosting parked page views; null while detached/idle. */
  private parkingWindow: BrowserWindow | null = null
  /**
   * Review r1 M-3: "are all main windows gone" is answered by the injected
   * window manager (`getAllWindows()`, aux excluded) after a window `closed`
   * event — this flag only caches that answer between events. Main windows
   * are no longer tracked manager-locally (`seenMainWindows` was blind to
   * windows that never hosted a tab).
   */
  private mainWindowsAllClosed = false
  /** Windows already hooked with the host-close handler (listener dedupe). */
  private mainWindowCloseHooks = new WeakSet<BrowserWindow>()
  /**
   * POO-265 U3b r2 (review minor 3): instances whose "overlay skipped —
   * preload missing" error was already logged, so `updateNativeOverlayState`
   * → `ensureNativeOverlayView` retries do not re-log on every state push.
   */
  private overlayPreloadSkipWarned = new WeakSet<BrowserInstance>()
  /** Review r1 m-3: most recently noted main window — focus-return fallback. */
  private lastNotedMainWindow: BrowserWindow | null = null
  /**
   * Review r3 M-A: whether a MANAGED main window has ever been seen. Only
   * then does "the managed set is currently empty" mean "all main windows
   * closed" — a headless runtime injects a window manager that never has
   * windows, and an empty set must not read as all-closed there.
   */
  private seenManagedMainWindow = false
  /**
   * Review r4 o-1: explicit headless signal — reuses the app's existing
   * `POLO_AI_HEADLESS` switch (see main/index.ts). Only a headless runtime is
   * exempt from the "has seen a managed main window" requirement: its window
   * manager is permanently empty, so an empty managed set is normal there and
   * must never flip the all-closed flag (the parking window stays available).
   * Read once at construction; the env switch does not change mid-run.
   */
  private readonly headlessRuntime = !!process.env.POLO_AI_HEADLESS
  /**
   * Review r2 N-6: id of an area tab currently mid-embed — the sink reattach
   * on `mainWindowsAllClosed` reset must not transiently re-park it.
   */
  private embedTransitionInstanceId: string | null = null
  /**
   * Review r2 N-7: active capture rescues holding the (shared) parking window
   * revealed — hidden again only when the count reaches zero, so concurrent
   * screenshots don't hide the window under each other.
   */
  private parkingRescueReveals = 0

  constructor() {
    // Review r2 N-2: every main window created from now on reports its own
    // close — the parking exit rules no longer depend on the window having
    // hosted a tab (and windows created after a hook sweep are covered too).
    // `hookManagedMainWindows` stays as the sweep for windows that already
    // existed before this manager was constructed.
    // Review r3 M-A/m-e: only a window the window manager knows as a MAIN
    // (non-aux) window establishes "seen" — the app event also fires for the
    // parking window, popups and dialogs, which must not make an empty
    // managed set read as all-closed. Review r4 o-3: the membership check is
    // deferred (below) because the event fires before registration.
    // `app?.on` keeps mocks without an app key working.
    if (typeof app?.on === 'function') {
      app.on('browser-window-created', (_event: unknown, win: BrowserWindow) => {
        // Review r4 o-3: the event fires DURING BrowserWindow construction,
        // while the window manager registers the window only after the
        // constructor returns — a same-tick membership check is therefore
        // always false in production and `seenManagedMainWindow` would only
        // ever be set by the later sweeps. Defer the check to the next
        // macrotask, when registration has happened, so "a managed main
        // window existed" is recorded reliably (this is also what makes the
        // r4 o-1 gate correct for main windows that were opened and closed
        // again before the first area tab).
        setImmediate(() => {
          if (this.managedMainWindows().includes(win)) {
            this.seenManagedMainWindow = true
          }
        })
        win.once('closed', () => {
          this.handleMainWindowClosed(win)
        })
      })
    }
  }

  setWindowManager(windowManager: WindowManager): void {
    this.windowManager = windowManager
  }

  setSessionPathResolver(fn: (sessionId: string) => string | null): void {
    this.sessionPathResolver = fn
  }

  /**
   * POO-135: resolves a session id to its display name for ownership labels
   * (popup window title「加入:<会话名>」). Injected by main once the session
   * manager exists; may be absent (tests, headless) — labels degrade to the
   * page title.
   */
  setSessionNameResolver(fn: (sessionId: string) => string | null): void {
    this.sessionNameResolver = fn
  }

  /** POO-135: subscribe to element picker outcomes (picked/cancelled/unavailable). */
  onElementPickerEvent(callback: (event: BrowserElementPickerEvent) => void): void {
    this.elementPickerCallback = callback
  }

  /**
   * product-closure U11: subscribe to terminal download outcomes. Exactly one
   * event per finished download — `completed` or `failed`; a user-cancelled
   * download stays silent. The automation wait consumers read `getDownloads`
   * and are untouched by this callback.
   */
  onDownloadEvent(callback: (event: BrowserDownloadUiEvent) => void): void {
    this.downloadEventCallback = callback
  }

  private emitDownloadEvent(event: BrowserDownloadUiEvent): void {
    this.downloadEventCallback?.(event)
  }

  private emitElementPickerEvent(event: BrowserElementPickerEvent): void {
    this.elementPickerCallback?.(event)
  }

  onStateChange(callback: (info: BrowserInstanceInfo) => void): void {
    this.stateChangeCallback = callback
  }

  onRemoved(callback: (id: string) => void): void {
    this.removedCallback = callback
  }

  // --- POO-265 U1b (decision B): area teardown callbacks ----------------------
  /**
   * Subscribe to per-session area teardown. Fired from `destroyForSession`
   * with the COMPOUND key halves — the local workspace id (or the remote
   * workspace id `R` when the local mirror is unknown; decision B) and the
   * bare session id — so the subscriber can look its area up by compound key
   * instead of a bare session id, which would hit the same id in another
   * workspace. The subscriber (U2 `BrowserAreaManager`) destroys the area's
   * remaining tabs, canvas and popouts.
   */
  onSessionDestroyed(callback: (workspaceId: string | null, sessionId: string) => void): void {
    this.sessionDestroyedCallback = callback
  }

  /** Subscribe to the logout path (`destroyAllAndClearStorage`) teardown. */
  onAllDestroyed(callback: () => void): void {
    this.allDestroyedCallback = callback
  }

  onOpenRequested(callback: (info: BrowserInstanceInfo, host: BrowserWindow, reason: 'focus' | 'return' | 'automatic') => void): void {
    this.openRequestedCallback = callback
  }

  onInteracted(callback: (id: string) => void): void {
    this.interactedCallback = callback
  }

  /**
   * POO-265 U3b: subscribe to the agent-control 未激活 → 激活 jump. Fired once
   * per activation with the instance id and its current display host
   * (`displayHostOf` — the embed host for a mounted area tab). Forwarded by
   * handlers/browser.ts into the area manager's automatic presentation
   * (Spec D8 首次自动展开).
   */
  onAgentControlActivated(callback: (instanceId: string, host: BrowserWindow | null) => void): void {
    this.agentControlActivatedCallback = callback
  }

  createInstance(id?: string, options?: CreateBrowserInstanceOptions): string {
    const instanceId = id || `browser-${++instanceCounter}`
    const shouldShow = options?.show ?? false
    const ownerType = options?.ownerType ?? 'manual'
    const ownerSessionId = ownerType === 'session' ? (options?.ownerSessionId ?? null) : null
    const workspaceId = options?.workspaceId ?? null

    if (this.instances.has(instanceId)) {
      mainLog.warn(`[browser-pane] Instance already exists, reusing: ${instanceId}`)
      return instanceId
    }

    const ses = session.fromPartition(SESSION_PARTITION)
    this.setupSessionPermissions(ses)
    this.setupSessionObservers(ses)

    // Match background to current OS theme to prevent black/white flash on open
    const bgColor = nativeTheme.shouldUseDarkColors ? '#2b292e' : '#fafafb'

    const window = new BrowserWindow({
      width: 1200,
      height: 900,
      minWidth: 700,
      minHeight: 500,
      show: false, // Always hidden until toolbar is painted (ready-to-show)
      backgroundColor: bgColor,
      // Fully chromeless — toolbar is rendered in a dedicated BrowserView
      frame: false,
      webPreferences: {
        partition: SESSION_PARTITION,
        session: ses,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    })

    const toolbarView = new BrowserView({
      webPreferences: {
        preload: join(__dirname, 'browser-toolbar-preload.cjs'),
        partition: SESSION_PARTITION,
        session: ses,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
      },
    })

    const pageView = new BrowserView({
      webPreferences: {
        partition: SESSION_PARTITION,
        session: ses,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    })

    const supportsMultiView = typeof window.addBrowserView === 'function' && typeof window.setTopBrowserView === 'function'
    if (!supportsMultiView) {
      throw new Error('[browser-pane] Native overlay requires BrowserWindow.addBrowserView + setTopBrowserView')
    }

    // POO-265 U3b r1 (review M2): never create a PRELOAD-LESS overlay — in the
    // operating state it would be a full-size transparent view blocking every
    // page click with no capsule buttons. A missing preload artifact means a
    // broken build pipeline: skip the view and log loudly.
    const nativeOverlayView: BrowserView | null = isOverlayPreloadPresent()
      ? new BrowserView({
        webPreferences: {
          // POO-265 U3b: the capsule buttons act through the browserOverlay
          // preload bridge (same page as area tabs' lazily allocated overlays).
          preload: join(__dirname, 'browser-overlay-preload.cjs'),
          partition: SESSION_PARTITION,
          session: ses,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
        },
      })
      : null
    if (!nativeOverlayView) {
      mainLog.error('[browser-pane] browser-overlay-preload.cjs is missing next to the main bundle — NOT creating the agent overlay view; the capsule will be unavailable (check the preload build pipeline)')
    } else {
      // POO-265 U3b r2: same overlay webContents hardening as the area tabs'
      // lazy allocation (the overlay carries a bridge — nothing may navigate
      // it away or open windows from it). The legacy popup draws the same
      // capsule page, so it gets the same guardrails.
      nativeOverlayView.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      nativeOverlayView.webContents.on('will-navigate', (event) => {
        event.preventDefault()
        mainLog.warn(`[browser-pane] overlay will-navigate blocked id=${instanceId}`)
      })
    }

    // Set BrowserView backgrounds to match theme so about:blank doesn't flash white
    const toolbarWcWithBg = toolbarView.webContents as typeof toolbarView.webContents & { setBackgroundColor?: (color: string) => void }
    toolbarWcWithBg.setBackgroundColor?.('#00000000')
    const pageWcWithBg = pageView.webContents as typeof pageView.webContents & { setBackgroundColor?: (color: string) => void }
    pageWcWithBg.setBackgroundColor?.(bgColor)
    if (nativeOverlayView) {
      const overlayWcWithBg = nativeOverlayView.webContents as typeof nativeOverlayView.webContents & { setBackgroundColor?: (color: string) => void }
      overlayWcWithBg.setBackgroundColor?.('#00000000')
    }

    const cdp = new BrowserCDP(pageView.webContents)

    this.watchScope()
    const instance: BrowserInstance = {
      scope: { token: captureCompleteTrustedSessionScopeToken(workspaceId), snapshot: this.scopeSnapshot() },
      navigationEpoch: 0,
      automaticPresentationEligible: true,
      scrollTransfer: null,
      id: instanceId,
      window,
      toolbarView,
      pageView,
      nativeOverlayView,
      cdp,
      currentUrl: 'about:blank',
      title: 'New Tab',
      favicon: null,
      isLoading: false,
      canGoBack: false,
      canGoForward: false,
      boundSessionId: ownerSessionId,
      ownerType,
      ownerSessionId,
      workspaceId,
      isVisible: false,
      isHiding: false,
      keepAliveOnWindowClose: true,
      toolbarReady: false,
      toolbarMenuOpen: false,
      toolbarMenuHeight: 0,
      toolbarMenuOverlayActive: false,
      showOnCreate: shouldShow,
      pendingShowOnReady: false,
      pendingShowToken: 0,
      lastAction: null,
      agentControl: null,
      lockState: {
        active: false,
        previousResizable: this.getWindowResizable(window),
      },
      nativeOverlayReady: false,
      themeColor: null,
      inPageThemeTimer: null,
      themeObserverToken: null,
      consoleLogs: [],
      networkLogs: [],
      downloads: [],
      lastLaunchToken: null,
      pageStartup: null,
      popupRequested: false,
      hostMode: 'popup',
      sidebarHostWindow: null,
      embeddedHostWindow: null,
      embeddedViewsAttached: false,
      lastEmbedBounds: null,
      embedOccluded: false,
      elementPicking: false,
      elementPickingTargetSessionId: null,
    }

    const defaultUa = pageView.webContents.userAgent || ''
    const sanitizedUa = defaultUa.replace(/\sElectron\/[^\s]+/g, '')
    if (sanitizedUa && sanitizedUa !== defaultUa) {
      pageView.webContents.setUserAgent(sanitizedUa)
    }

    window.addBrowserView(pageView)
    if (nativeOverlayView) window.addBrowserView(nativeOverlayView)
    window.addBrowserView(toolbarView)
    window.setTopBrowserView(toolbarView)
    void this.loadNativeOverlayPage(instance)

    this.layoutAllViews(instance)

    this.setupWindowListeners(instance)
    this.setupPageListeners(instance)
    this.instances.set(instanceId, instance)
    // POO-265 U3b: register the overlay webContents for IPC sender validation.
    if (nativeOverlayView) {
      this.overlayWebContentsById.set(nativeOverlayView.webContents.id, instanceId)
    }
    this.emitStateChange(instance)
    mainLog.info(`[browser-pane] toolbar version: v4-react-chromeless`)
    mainLog.info(`[browser-pane] Created instance: ${instanceId} (show=${shouldShow}, ownerType=${ownerType}, ownerSessionId=${ownerSessionId ?? 'none'})`)

    void this.loadToolbarPage(instance)
      .finally(() => {
        // Safety net: if Electron never fires ready-to-show, still unblock focus/show behavior.
        if (!instance.toolbarReady) {
          this.markToolbarReady(instance, 'toolbar-load-finalized')
        }
      })
    instance.pageStartup = this.loadEmptyStatePage(instance).catch(async (error) => {
      mainLog.warn(`[browser-pane] empty-state load failed id=${instance.id}: ${error instanceof Error ? error.message : String(error)}`)
      if (!pageView.webContents.isDestroyed()) await pageView.webContents.loadURL('about:blank')
    })

    return instanceId
  }

  // ---------------------------------------------------------------------------
  // POO-265 U1a: area tabs — lifecycle, parked state, parking-window sink
  // ---------------------------------------------------------------------------

  /**
   * Decision A: an instance is alive while its page view's webContents is
   * alive — window state is irrelevant (area tabs have none).
   * Review r1 B-2: a view that died with its host/parking window reads as
   * `webContents === undefined` at this boundary — that is DEAD, and must
   * never surface as a TypeError from `listInstances`/`destroyInstance`.
   */
  private isInstanceAlive(instance: BrowserInstance): boolean {
    const pageWc = instance.pageView?.webContents
    if (!pageWc) return false
    return !pageWc.isDestroyed()
  }

  /** True for instances created by {@link createAreaTab}. */
  private isAreaTab(instance: BrowserInstance): boolean {
    return instance.role !== undefined
  }

  /**
   * The window that visually hosts this instance right now — the embed host
   * while embedded, otherwise the dedicated popup window (null for area tabs,
   * which have no dedicated window).
   */
  private displayHostOf(instance: BrowserInstance): BrowserWindow | null {
    if (instance.hostMode === 'embedded' && instance.embeddedHostWindow) return instance.embeddedHostWindow
    return instance.window
  }

  /**
   * Parent for pages' own popup windows (window-open handler). Review r1 m-6:
   * the displayHostOf parenting is an AREA TAB rule only — legacy instances
   * keep parenting popups to their dedicated window even while their page view
   * is embedded in a main window (pre-POO-265 behavior, decision M).
   */
  private popupParentOf(instance: BrowserInstance): BrowserWindow | null {
    if (this.isAreaTab(instance)) return this.displayHostOf(instance)
    return instance.window
  }

  /**
   * Compound area key `(workspaceId, ownerSessionId)` for activateAreaTab.
   * U1b r1 fix (review #3): the session half is the BARE session id — the
   * same owner-key-prefix stripping the session → area index uses — so an
   * agent tab carrying the `remote:<ws>:<sid>` spelling and the same
   * session's user tab (bare id) in one workspace share a key and
   * `activateAreaTab` can move the `activeInArea` marker between them.
   */
  private areaKeyOf(workspaceId: string | null, ownerSessionId: string | null): string {
    return `${workspaceId ?? ''}:${ownerSessionId ? this.stripOwnerKeyPrefix(ownerSessionId) : ''}`
  }

  // --- POO-265 U1b (decision B): session → area index -------------------------

  /**
   * Register an area tab under the compound `(workspaceId, bare session id)`
   * key. Remote sessions register under the OWNER-KEY spelling
   * (`remote:<ws>:<sid>`) — the prefix is stripped here so the index is keyed
   * by the bare session id and can never split one session's area across
   * spellings.
   */
  private registerSessionArea(workspaceId: string | null, sessionKey: string | null): void {
    if (!sessionKey) return
    const sid = this.stripOwnerKeyPrefix(sessionKey)
    let byWorkspace = this.areaTabsBySession.get(sid)
    if (!byWorkspace) {
      byWorkspace = new Map()
      this.areaTabsBySession.set(sid, byWorkspace)
    }
    const wsKey = workspaceId ?? ''
    byWorkspace.set(wsKey, (byWorkspace.get(wsKey) ?? 0) + 1)
  }

  /** Mirror of {@link registerSessionArea} — called when an area tab dies or moves. */
  private unregisterSessionArea(workspaceId: string | null, sessionKey: string | null): void {
    if (!sessionKey) return
    const sid = this.stripOwnerKeyPrefix(sessionKey)
    const byWorkspace = this.areaTabsBySession.get(sid)
    if (!byWorkspace) return
    const wsKey = workspaceId ?? ''
    const next = (byWorkspace.get(wsKey) ?? 0) - 1
    if (next <= 0) byWorkspace.delete(wsKey)
    else byWorkspace.set(wsKey, next)
    if (byWorkspace.size === 0) this.areaTabsBySession.delete(sid)
  }

  /**
   * U1b r1 fix (review #1): move an AREA tab to a workspace in one step —
   * update the stamp, recompute the area key, and migrate the session → area
   * index entry. Every workspace mutation on an area tab goes through here
   * (createForSession step-1 adoption, setAgentControl backfill); a rebind
   * that also changes the session goes through {@link bindAreaTab}, which
   * migrates the index itself. Writing `workspaceId` directly leaks the old
   * compound key in the index and makes teardown callbacks report the old
   * workspace. Legacy instances have no area bookkeeping and keep writing the
   * field directly.
   */
  private setAreaTabWorkspace(instance: BrowserInstance, workspaceId: string | null): void {
    const previousWorkspaceId = instance.workspaceId
    instance.workspaceId = workspaceId
    // Same normalization as the index — the key's session half is the bare id.
    instance.areaKey = this.areaKeyOf(instance.workspaceId, instance.ownerSessionId)
    if (previousWorkspaceId === workspaceId) return
    this.unregisterSessionArea(previousWorkspaceId, instance.ownerSessionId)
    this.registerSessionArea(instance.workspaceId, instance.ownerSessionId)
  }

  /**
   * POO-265 decision A: create an area tab — a browser instance with NO
   * dedicated window. It starts parked (on the configured sink) and only an
   * explicit `embedInstance` shows it in a main window sidebar. U2's area
   * manager owns presentation; per-`role` isolation is U1b.
   */
  createAreaTab(options: CreateAreaTabOptions): string {
    const instanceId = `browser-${++instanceCounter}`
    if (this.instances.has(instanceId)) {
      // Unreachable with the monotonic counter; kept for parity with createInstance.
      mainLog.warn(`[browser-pane] Area tab id already exists, reusing: ${instanceId}`)
      return instanceId
    }

    const ses = session.fromPartition(SESSION_PARTITION)
    this.setupSessionPermissions(ses)
    this.setupSessionObservers(ses)

    const bgColor = nativeTheme.shouldUseDarkColors ? '#2b292e' : '#fafafb'

    const pageView = new BrowserView({
      webPreferences: {
        partition: SESSION_PARTITION,
        session: ses,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    })

    const pageWcWithBg = pageView.webContents as typeof pageView.webContents & { setBackgroundColor?: (color: string) => void }
    pageWcWithBg.setBackgroundColor?.(bgColor)

    const cdp = new BrowserCDP(pageView.webContents)

    this.watchScope()
    const instance: BrowserInstance = {
      scope: { token: captureCompleteTrustedSessionScopeToken(options.workspaceId), snapshot: this.scopeSnapshot() },
      navigationEpoch: 0,
      automaticPresentationEligible: true,
      scrollTransfer: null,
      id: instanceId,
      window: null,
      toolbarView: null,
      pageView,
      nativeOverlayView: null,
      cdp,
      currentUrl: 'about:blank',
      title: 'New Tab',
      favicon: null,
      isLoading: false,
      canGoBack: false,
      canGoForward: false,
      boundSessionId: null,
      // Decision B (user tabs): ownerType='manual', boundSessionId=null. The
      // agent tab binds through bindAreaTab, which flips ownerType to 'session'.
      ownerType: 'manual',
      ownerSessionId: options.ownerSessionId ?? null,
      workspaceId: options.workspaceId ?? null,
      role: options.role,
      kind: options.kind,
      areaKey: this.areaKeyOf(options.workspaceId ?? null, options.ownerSessionId ?? null),
      activeInArea: false,
      requestedViewportSize: null,
      isVisible: false,
      isHiding: false,
      keepAliveOnWindowClose: true,
      toolbarReady: false,
      toolbarMenuOpen: false,
      toolbarMenuHeight: 0,
      toolbarMenuOverlayActive: false,
      showOnCreate: false,
      pendingShowOnReady: false,
      pendingShowToken: 0,
      lastAction: null,
      agentControl: null,
      lockState: {
        active: false,
        previousResizable: true,
      },
      nativeOverlayReady: false,
      themeColor: null,
      inPageThemeTimer: null,
      themeObserverToken: null,
      consoleLogs: [],
      networkLogs: [],
      downloads: [],
      lastLaunchToken: null,
      pageStartup: null,
      popupRequested: false,
      hostMode: 'parked',
      sidebarHostWindow: null,
      embeddedHostWindow: null,
      embeddedViewsAttached: false,
      lastEmbedBounds: null,
      embedOccluded: false,
      elementPicking: false,
      elementPickingTargetSessionId: null,
    }

    const defaultUa = pageView.webContents.userAgent || ''
    const sanitizedUa = defaultUa.replace(/\sElectron\/[^\s]+/g, '')
    if (sanitizedUa && sanitizedUa !== defaultUa) {
      pageView.webContents.setUserAgent(sanitizedUa)
    }

    this.instances.set(instanceId, instance)
    this.emitStateChange(instance)
    // No window listeners, no toolbar/overlay views (decision A) — only the
    // page-side webContents listeners apply to area tabs.
    this.setupPageListeners(instance)
    // U1b decision B: register in the session → area index (compound key;
    // remote owner-key prefixes are stripped — see registerSessionArea).
    this.registerSessionArea(instance.workspaceId, instance.ownerSessionId)

    this.attachInstanceToSink(instance)

    instance.pageStartup = this.loadEmptyStatePage(instance).catch(async (error) => {
      mainLog.warn(`[browser-pane] empty-state load failed id=${instance.id}: ${error instanceof Error ? error.message : String(error)}`)
      if (!pageView.webContents.isDestroyed()) await pageView.webContents.loadURL('about:blank')
    })

    mainLog.info(`[browser-pane] Created area tab: ${instanceId} (role=${options.role}, kind=${options.kind}, area=${instance.areaKey}, sink=${this.tabSink})`)
    return instanceId
  }

  /**
   * POO-265 U8: the file-tab session — the `browser-file-tab` partition
   * (NO `persist:` prefix, storage dies with the process by design). The
   * first file tab installs the `polo-file:` protocol handler + per-tab
   * webRequest filter, the deny-all permission policy, and the download
   * observer (browser-partition behavior PLUS the no-user-gesture cancel).
   * Proxying and logout storage clearing are wired by `network-proxy` /
   * {@link destroyAllAndClearStorage} against the same partition.
   */
  private ensureFileTabSession(): ElectronSession {
    const ses = session.fromPartition(FILE_TAB_SESSION_PARTITION)
    // r2 Major A-m1: PER-STEP idempotence. `protocol.handle` throws on a
    // second registration of the same scheme on the same session
    // ("Failed to register protocol: polo-file"), so with the old single
    // end-of-install flag a throw in a LATER step (policies / download
    // observer) left every retry crashing at step 1 forever. Each step is
    // guarded by its own flag, raised only AFTER that step succeeded — a
    // retry re-runs exactly the steps that have not completed yet.
    if (!this.fileTabProtocolInstalled) {
      installPoloFileProtocol(ses)
      this.fileTabProtocolInstalled = true
    }
    if (!this.fileTabPoliciesInstalled) {
      installFileTabSessionPolicies(ses)
      this.fileTabPoliciesInstalled = true
    }
    if (!this.fileTabDownloadObserverInstalled) {
      this.attachDownloadObserver(ses, { requireUserGesture: true })
      this.fileTabDownloadObserverInstalled = true
    }
    return ses
  }

  /** Test seam: the file-tab session partition name (browser-file-protocol constant). */
  get fileTabSessionPartition(): string {
    return FILE_TAB_SESSION_PARTITION
  }

  /**
   * POO-265 U8a r1 (Major 1): narrow READ-ONLY query — the instance id of
   * the live FILE TAB whose page view owns this webContents id, null when no
   * live file tab matches. Only file tabs resolve here: the trusted-click
   * receiver is file-tab territory, and the area manager's open APIs key on
   * the instance id, not the webContents id. Deliberately NOT the private
   * {@link getInstanceByWebContentsId} (which would resolve any browser tab)
   * — the receiver may only ever reach file-tab instances.
   */
  instanceIdForFileTabWebContents(webContentsId: number | undefined | null): string | null {
    if (typeof webContentsId !== 'number' || webContentsId <= 0) return null
    const instance = this.getInstanceByWebContentsId(webContentsId)
    return instance && instance.isFileTab ? instance.id : null
  }

  /**
   * POO-265 U8 (Plan decision F): create a FILE tab — a user area tab on the
   * restricted `browser-file-tab` session.
   *
   * `url` is the address the tab loads: a `polo-file://local/…` URL for
   * browser-rendered documents (html/xhtml/svg/xml, `subtreeRoot` = the
   * file's directory), or the display path for built-in-viewer tabs (the
   * page view stays on about:blank; the renderer draws the viewer, U8b).
   *
   * First-load semantics (Plan decision F "首载的三种异常"): the tab is
   * created, parked, mirrored and returned BEFORE `loadURL` is even started —
   * display and failure judgment never wait for it. A cancelled navigation
   * (CSP) rejects `loadURL` with ERR_ABORTED while the page lives; a slow CDN
   * may keep it pending; only a DESTROYED webContents means the tab is gone
   * (the first failed navigation destroys the window) — the generic
   * `destroyed` reclaim already finalizes the instance in that case.
   */
  createFileTab(options: {
    role: 'user'
    workspaceId: string | null
    ownerSessionId: string | null
    kind: 'file-html'
    /** `polo-file://local/…` (rendered) or the display path (viewer tab). */
    url: string
    /** Address actually loaded by the page view (about:blank for viewer tabs). */
    loadUrl?: string
    /** Subtree root (the file's directory) for browser-rendered tabs. */
    subtreeRoot?: string
    /** Display title (the file basename) — until a real document title arrives. */
    title?: string
  }): string {
    const instanceId = `browser-${++instanceCounter}`
    if (this.instances.has(instanceId)) {
      mainLog.warn(`[browser-pane] File tab id already exists, reusing: ${instanceId}`)
      return instanceId
    }

    const ses = this.ensureFileTabSession()

    // Runtime guard (dispatch revision 1): a missing preload artifact must
    // NOT refuse the tab — the page still renders, only trusted clicks stay
    // dead. Log the broken pipeline loudly instead.
    const preload = isFileTabPreloadPresent() ? join(__dirname, 'browser-file-tab-preload.cjs') : undefined
    if (!preload) {
      mainLog.error(
        '[browser-pane] browser-file-tab-preload.cjs is MISSING next to the running bundle — file tabs will render but trusted clicks are dead. Check the preload build pipeline.',
      )
    }

    const bgColor = nativeTheme.shouldUseDarkColors ? '#2b292e' : '#fafafb'
    const pageView = new BrowserView({
      webPreferences: {
        partition: FILE_TAB_SESSION_PARTITION,
        session: ses,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        // Plan decision F: only so the preload enters sub frames (trusted
        // click reporting from local iframes / srcdoc). sandbox and
        // contextIsolation stay on; no Node in any frame.
        nodeIntegrationInSubFrames: true,
        ...(preload ? { preload } : {}),
      },
    })
    const pageWcWithBg = pageView.webContents as typeof pageView.webContents & { setBackgroundColor?: (color: string) => void }
    pageWcWithBg.setBackgroundColor?.(bgColor)

    const cdp = new BrowserCDP(pageView.webContents)

    this.watchScope()
    const instance: BrowserInstance = {
      scope: { token: captureCompleteTrustedSessionScopeToken(options.workspaceId), snapshot: this.scopeSnapshot() },
      navigationEpoch: 0,
      automaticPresentationEligible: true,
      scrollTransfer: null,
      id: instanceId,
      window: null,
      toolbarView: null,
      pageView,
      nativeOverlayView: null,
      cdp,
      currentUrl: options.url,
      title: options.title ?? 'New Tab',
      favicon: null,
      isLoading: false,
      canGoBack: false,
      canGoForward: false,
      boundSessionId: null,
      ownerType: 'manual',
      ownerSessionId: options.ownerSessionId ?? null,
      workspaceId: options.workspaceId ?? null,
      role: options.role,
      kind: options.kind,
      isFileTab: true,
      areaKey: this.areaKeyOf(options.workspaceId ?? null, options.ownerSessionId ?? null),
      activeInArea: false,
      requestedViewportSize: null,
      isVisible: false,
      isHiding: false,
      keepAliveOnWindowClose: true,
      toolbarReady: false,
      toolbarMenuOpen: false,
      toolbarMenuHeight: 0,
      toolbarMenuOverlayActive: false,
      showOnCreate: false,
      pendingShowOnReady: false,
      pendingShowToken: 0,
      lastAction: null,
      agentControl: null,
      lockState: {
        active: false,
        previousResizable: true,
      },
      nativeOverlayReady: false,
      themeColor: null,
      inPageThemeTimer: null,
      themeObserverToken: null,
      consoleLogs: [],
      networkLogs: [],
      downloads: [],
      lastLaunchToken: null,
      pageStartup: null,
      popupRequested: false,
      hostMode: 'parked',
      sidebarHostWindow: null,
      embeddedHostWindow: null,
      embeddedViewsAttached: false,
      lastEmbedBounds: null,
      embedOccluded: false,
      elementPicking: false,
      elementPickingTargetSessionId: null,
    }

    const defaultUa = pageView.webContents.userAgent || ''
    const sanitizedUa = defaultUa.replace(/\sElectron\/[^\s]+/g, '')
    if (sanitizedUa && sanitizedUa !== defaultUa) {
      pageView.webContents.setUserAgent(sanitizedUa)
    }

    // Plan decision F "登记先于首载": the webContents + its subtree MUST be
    // registered before the first loadURL, or the filter cancels the
    // main-frame request and a failed first navigation destroys the window.
    // r1 suggestion 4: registration happens BEFORE the instance enters the
    // map — an unresolvable subtree root (realpathSync throws) reclaims the
    // view and propagates, leaving no half-registered instance behind.
    try {
      registerFileTabWebContents(
        pageView.webContents.id,
        options.subtreeRoot ? [options.subtreeRoot] : [],
      )
    } catch (error) {
      try {
        pageView.webContents.close()
      } catch {
        // Already dead — nothing to reclaim.
      }
      mainLog.warn(`[browser-pane] file tab subtree registration failed, reclaimed the view: ${error instanceof Error ? error.message : String(error)}`)
      throw error
    }

    this.instances.set(instanceId, instance)
    this.emitStateChange(instance)
    this.setupPageListeners(instance)
    this.registerSessionArea(instance.workspaceId, instance.ownerSessionId)
    this.attachInstanceToSink(instance)

    const loadUrl = options.loadUrl
    instance.pageStartup = (async () => {
      if (!loadUrl) return
      try {
        await pageView.webContents.loadURL(loadUrl)
      } catch (error) {
        // Three first-load exceptions (Plan decision F / P3 / P5): (a) the
        // first navigation failure destroys the window — the `destroyed`
        // reclaim finalizes the instance, nothing to do here; (b) a
        // navigation cancelled by CSP rejects with ERR_ABORTED while the
        // page stays; (c) slow remote resources keep loadURL pending — the
        // tab is already visible and usable. None of these (except (a)) is
        // a dead tab, so log and move on.
        if (pageView.webContents.isDestroyed()) {
          mainLog.warn(`[browser-pane] file tab first load failed and the webContents was destroyed id=${instanceId}`)
          return
        }
        mainLog.warn(
          `[browser-pane] file tab first load did not complete (page kept alive) id=${instanceId}: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    })()

    mainLog.info(
      `[browser-pane] Created file tab: ${instanceId} (area=${instance.areaKey}, subtree=${options.subtreeRoot ?? 'none'}, preload=${preload ? 'yes' : 'MISSING'})`,
    )
    return instanceId
  }

  /** POO-265 decision A: park an area tab — off every host, onto the sink. */
  parkTab(id: string): void {
    const instance = this.requireAreaTab(id)
    if (instance.hostMode === 'parked') return

    if (instance.hostMode === 'embedded') {
      const host = instance.embeddedHostWindow
      if (host && !host.isDestroyed()) {
        try {
          host.removeBrowserView(instance.pageView)
        } catch (error) {
          mainLog.warn(`[browser-pane] park remove failed id=${id}: ${error instanceof Error ? error.message : String(error)}`)
        }
        // Review r1 m-4: the assistant overlay must not stay behind on a host
        // the tab just left (U3b allocates it lazily — null until then).
        const overlay = instance.nativeOverlayView
        if (overlay) {
          try {
            host.removeBrowserView(overlay)
          } catch (error) {
            mainLog.warn(`[browser-pane] park overlay remove failed id=${id}: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
      }
      instance.embeddedHostWindow = null
      instance.embeddedViewsAttached = false
      instance.embedOccluded = false
    }

    instance.hostMode = 'parked'
    // isVisible = attached state (decision A): parked tabs are not attached.
    instance.isVisible = false
    // POO-265 U3b: a parked assistant tab never shows its capsule — the
    // overlay view was taken off the host above; zero its bounds and push the
    // hidden state (restoring re-embeds and pushes afresh).
    this.updateNativeOverlayState(instance)
    this.cancelElementPicking(instance, 'host')
    this.attachInstanceToSink(instance)
    mainLog.info(`[browser-pane] parked area tab id=${id}`)
    this.emitStateChange(instance)
  }

  /**
   * POO-265 decision A: mark this tab as the ACTIVE tab of its area — an
   * instance-level boolean; the other tabs of the same area lose the marker
   * (review r1 M-1, Plan-author ruling 2026-12-04). `automaticPresentationEligible`
   * is deliberately NOT touched: it is consumed only by an actual automatic
   * presentation (decision E / Spec D8), so merely activating another tab
   * must never burn a pending auto-switch.
   */
  activateAreaTab(id: string): void {
    const instance = this.requireAreaTab(id)
    const areaKey = instance.areaKey ?? null
    // Review r2 N-4: broadcast only on an actual transition — a repeated
    // activation is silent.
    if (!instance.activeInArea) {
      instance.activeInArea = true
      this.emitStateChange(instance)
    }
    for (const other of this.instances.values()) {
      if (other !== instance && other.areaKey === areaKey && other.activeInArea) {
        other.activeInArea = false
        this.emitStateChange(other)
      }
    }
  }

  /**
   * POO-265 decision A: destroy an area tab. Never destroys any window — the
   * parking window is only retired once no parked tab remains.
   */
  destroyAreaTab(id: string): void {
    const instance = this.instances.get(id)
    if (!instance) return
    if (!this.isAreaTab(instance)) {
      throw new Error(`[browser-pane] destroyAreaTab requires an area tab id (instance: ${id})`)
    }
    this.destroyInstance(id)
  }

  /**
   * POO-265 decision A: bind an agent area tab to a session. Only
   * `role:'agent'` tabs may bind — user tabs are never session-owned.
   */
  bindAreaTab(id: string, sessionKey: string, options?: { workspaceId?: string | null }): void {
    const instance = this.requireAreaTab(id)
    if (instance.role !== 'agent') {
      throw new Error(`[browser-pane] bindAreaTab requires an agent area tab (instance: ${id}, role: ${instance.role})`)
    }
    const previousWorkspaceId = instance.workspaceId
    const previousOwnerSessionId = instance.ownerSessionId
    instance.boundSessionId = sessionKey
    instance.ownerType = 'session'
    instance.ownerSessionId = sessionKey
    // U1b r2 follow-up (main-session ruling on review #3): a bind NEVER moves
    // an area tab to a null workspace. An explicit null (same shape as
    // step-1's setAreaTabWorkspace guard) would strip a tab of its known
    // workspace — area key `:s`, index under '', teardown (null, s) missing
    // the area — while an UNPLACED tab (workspace null) keeps null until a
    // caller with a workspace places it. Same rule as createForSession
    // step 1: only a real workspace value re-stamps.
    if (options?.workspaceId != null) {
      instance.workspaceId = options.workspaceId
    }
    // Review r1 m-1: the area key is (workspaceId, ownerSessionId) — a bind
    // can change both halves, so recompute instead of keeping the key stamped
    // at create time.
    instance.areaKey = this.areaKeyOf(instance.workspaceId, instance.ownerSessionId)
    // U1b decision B: keep the session → area index aligned with the move.
    if (previousOwnerSessionId !== sessionKey || previousWorkspaceId !== instance.workspaceId) {
      this.unregisterSessionArea(previousWorkspaceId, previousOwnerSessionId)
      this.registerSessionArea(instance.workspaceId, sessionKey)
    }
    this.emitStateChange(instance)
  }

  /**
   * POO-265 decision A: display state of an area tab — `'attached'` while its
   * view sits on an embed host, `'occluded'` while yielding to window DOM,
   * `'parked'` otherwise (including a detached sink).
   */
  displayState(id: string): 'parked' | 'attached' | 'occluded' {
    const instance = this.instances.get(id)
    if (!instance) throw new Error(`Browser instance not found: ${id}`)
    if (instance.hostMode === 'embedded') {
      if (instance.embeddedViewsAttached) return 'attached'
      if (instance.embedOccluded) return 'occluded'
    }
    return 'parked'
  }

  /**
   * POO-265 U1a / P1: switch where parked tab views live. `'detached'` is a
   * legal value (test doubles and fallback) — it creates no window, and a
   * detached parked view cannot be screenshotted nor receive injected input
   * (P1 probe conclusion). Switching re-homes currently parked tabs.
   */
  setTabSink(sink: BrowserTabSink): void {
    // Review r1 m-2: reject anything that is not one of the two legal values
    // (the TS union protects compile-time callers; this guards runtime ones).
    if (sink !== 'detached' && sink !== 'parking-window') {
      throw new Error(`[browser-pane] setTabSink: unknown sink "${String(sink)}" (expected 'detached' | 'parking-window')`)
    }
    if (this.tabSink === sink) return
    this.tabSink = sink
    if (sink === 'detached') {
      this.destroyParkingWindow()
      return
    }
    for (const instance of this.instances.values()) {
      if (this.isAreaTab(instance) && instance.hostMode === 'parked') {
        this.attachInstanceToSink(instance)
      }
    }
  }

  private requireAreaTab(id: string): BrowserInstance {
    const instance = this.instances.get(id)
    if (!instance) throw new Error(`Browser instance not found: ${id}`)
    if (!this.isAreaTab(instance)) {
      throw new Error(`[browser-pane] not an area tab (instance: ${id})`)
    }
    return instance
  }

  // --- parking-window sink (P1 RESULTS.md「落到 U1a」) -------------------------

  /**
   * Attach a parked area tab's page view to the parking window. With the
   * `'detached'` sink — or after all main windows closed — no window is
   * created and the view simply stays off every window.
   */
  private attachInstanceToSink(instance: BrowserInstance): void {
    if (this.tabSink !== 'parking-window') return
    const parking = this.ensureParkingWindow(instance)
    if (!parking) return
    try {
      parking.addBrowserView(instance.pageView)
    } catch (error) {
      mainLog.warn(`[browser-pane] parking attach failed id=${instance.id}: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    instance.pageView.setAutoResize({ width: false, height: false })
    // Viewport = the automation-requested size when one was recorded (review
    // r1 M-2), else the tab's most recent embed size (P1: the parked page
    // keeps a usable viewport via view.setBounds — never Emulation.* on a
    // parked view).
    const bounds = instance.requestedViewportSize ?? instance.lastEmbedBounds
    this.setPageBounds(instance, {
      x: 0,
      y: 0,
      width: Math.max(1, Math.floor(bounds?.width ?? this.parkingFallbackWidth())),
      height: Math.max(1, Math.floor(bounds?.height ?? this.parkingFallbackHeight())),
    })
  }

  /** Remove a parked area tab's page view from the parking window. */
  private detachInstanceFromSink(instance: BrowserInstance): void {
    const parking = this.parkingWindow
    if (!parking || parking.isDestroyed()) return
    try {
      parking.removeBrowserView(instance.pageView)
    } catch (error) {
      mainLog.warn(`[browser-pane] parking detach failed id=${instance.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private parkingFallbackWidth(): number {
    const last = this.managedMainWindows().at(-1)
    if (last) {
      const [width] = last.getContentSize()
      if (Number.isFinite(width) && width > 0) return Math.floor(width)
    }
    return PARKING_WINDOW_FALLBACK_WIDTH
  }

  private parkingFallbackHeight(): number {
    const last = this.managedMainWindows().at(-1)
    if (last) {
      const [, height] = last.getContentSize()
      if (Number.isFinite(height) && height > 0) return Math.floor(height)
    }
    return PARKING_WINDOW_FALLBACK_HEIGHT
  }

  /**
   * Review r1 M-3: live managed main windows (aux canvas popups excluded) per
   * the injected window manager. Empty without an injected manager (tests,
   * headless embedders) — the all-main-windows-closed determination is then
   * unavailable and the parking window is left untouched.
   */
  private managedMainWindows(): BrowserWindow[] {
    const wm = this.windowManager
    if (!wm) return []
    return wm.getAllWindows()
      .filter((managed) => !managed.aux)
      .map((managed) => managed.window)
      .filter((win) => !win.isDestroyed())
  }

  /**
   * POO-265 U6 (U1a r4 前瞻 o-5): the AREA popout carrier windows count as
   * HOSTS for the parking-window rules. While a carrier is alive, the
   * all-main-windows-closed determination must not fire — otherwise closing
   * the last main window with only a carrier left would flip the flag, retire
   * the parking window and leave every parked tab detached (no screenshots,
   * no injected input). The provider is wired by index.ts to the area
   * manager's live carriers; a provider error degrades to "no hosts".
   */
  private areaPopoutHostsProvider: (() => BrowserWindow[]) | null = null

  setAreaPopoutHostsProvider(provider: (() => BrowserWindow[]) | null): void {
    this.areaPopoutHostsProvider = provider
  }

  private areaPopoutHostWindows(): BrowserWindow[] {
    const provider = this.areaPopoutHostsProvider
    if (!provider) return []
    let windows: BrowserWindow[]
    try {
      windows = provider() ?? []
    } catch (error) {
      mainLog.warn(`[browser-pane] area popout hosts provider failed: ${error instanceof Error ? error.message : String(error)}`)
      return []
    }
    return windows.filter((win) => !win.isDestroyed())
  }

  /** Hook every live carrier so its later close re-runs the parking rules. */
  private hookPopoutHostWindows(): void {
    for (const win of this.areaPopoutHostWindows()) {
      if (this.popoutHostCloseHooks.has(win)) continue
      this.popoutHostCloseHooks.add(win)
      win.once('closed', () => {
        this.handleAreaPopoutHostClosed(win)
      })
    }
  }

  private popoutHostCloseHooks = new WeakSet<BrowserWindow>()

  private handleAreaPopoutHostClosed(_win: BrowserWindow): void {
    if (this.headlessRuntime || !this.seenManagedMainWindow) return
    if (this.managedMainWindows().length > 0 || this.areaPopoutHostWindows().length > 0) return
    this.mainWindowsAllClosed = true
    this.destroyParkingWindow()
  }

  /**
   * POO-265 U6 (decision G): `focus()` on a tab whose area lives in its
   * standalone window must raise the CARRIER, not a main window. BPM does not
   * know about areas — index.ts injects this single-slot hook (wired to
   * BrowserAreaManager.focusPopoutForTab); a truthy return consumes the focus
   * request.
   */
  private areaFocusRedirect: ((id: string) => boolean) | null = null

  setAreaFocusRedirect(hook: ((id: string) => boolean) | null): void {
    this.areaFocusRedirect = hook
  }

  /**
   * Create the parking window on demand, or return the existing one. Created
   * `show:false`; on macOS it is revealed once with `showInactive()` at
   * coordinates outside every display — never `show()` / `focus()` (P1).
   */
  private ensureParkingWindow(instance: BrowserInstance): BrowserWindow | null {
    // Review r1 M-3: every main window the window manager knows about gets the
    // host-close hook — including windows that never hosted a tab, so their
    // last close still retires the parking window (the old seenMainWindows
    // set missed them and the window lingered on Windows / Linux).
    this.hookManagedMainWindows()
    // Review r3 M-A: refresh the cached flag through the funnel — a flip to
    // false here also re-homes parked tabs, whatever entry ran first
    // (createAreaTab / windowResize can reach this before any noteMainWindow).
    this.syncMainWindowsClosedFlag()
    if (this.parkingWindow && !this.parkingWindow.isDestroyed()) return this.parkingWindow
    if (this.mainWindowsAllClosed) return null

    const ses = session.fromPartition(SESSION_PARTITION)
    this.setupSessionPermissions(ses)
    this.setupSessionObservers(ses)

    const width = Math.max(1, Math.floor(instance.lastEmbedBounds?.width ?? this.parkingFallbackWidth()))
    const height = Math.max(1, Math.floor(instance.lastEmbedBounds?.height ?? this.parkingFallbackHeight()))
    const parking = new BrowserWindow({
      width,
      height,
      show: false, // P1: created hidden; only showInactive() ever reveals it (macOS only).
      ...(PARKING_WINDOW_OFFSCREEN ? { x: PARKING_WINDOW_OFFSCREEN_XY, y: PARKING_WINDOW_OFFSCREEN_XY } : {}),
      backgroundColor: '#000000',
      frame: false,
      webPreferences: {
        partition: SESSION_PARTITION,
        session: ses,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    })
    this.parkingWindow = parking

    // P1: system focus landing on the offscreen window (e.g. Cmd+`) is handed
    // straight back to the owning main window.
    parking.on('focus', () => {
      this.restoreFocusFromParkingWindow()
    })
    parking.on('closed', () => {
      if (this.parkingWindow === parking) this.parkingWindow = null
      // Review r2 N-3 (real timing): at `closed` the attached views still read
      // as ALIVE — they die with the window on the next tick, and the actual
      // reclaim happens in the `pageWc.on('destroyed')` backstop in
      // setupPageListeners (review r1 B-2). This loop only catches the
      // rare same-tick case of a view already reporting destroyed; anything
      // still alive here is left alone.
      for (const instance of Array.from(this.instances.values())) {
        if (!this.isAreaTab(instance) || instance.hostMode !== 'parked') continue
        if (this.isInstanceAlive(instance)) continue
        try {
          this.finalizeDestroyedInstance(instance, 'closed')
        } catch (error) {
          mainLog.warn(`[browser-pane] parking-close reclaim failed id=${instance.id}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    })

    if (PARKING_WINDOW_OFFSCREEN) {
      parking.showInactive()
    }

    mainLog.info(`[browser-pane] parking window created (offscreen=${PARKING_WINDOW_OFFSCREEN}, size=${width}x${height})`)
    return parking
  }

  /** P1: focus that lands on the offscreen parking window returns to its owner. */
  private restoreFocusFromParkingWindow(): void {
    const parking = this.parkingWindow
    if (!parking || parking.isDestroyed()) return
    for (const instance of this.instances.values()) {
      if (!this.isAreaTab(instance) || instance.hostMode !== 'parked') continue
      const host = instance.sidebarHostWindow && !instance.sidebarHostWindow.isDestroyed()
        ? instance.sidebarHostWindow
        : instance.embeddedHostWindow && !instance.embeddedHostWindow.isDestroyed()
          ? instance.embeddedHostWindow
          : null
      if (host) {
        host.focus()
        return
      }
    }
    // Review r1 m-3: no parked tab remembers a host — hand focus back to the
    // most recently noted main window instead of leaving it on the offscreen
    // window. (The window manager's focused window IS the parking window
    // here, so it cannot serve as the fallback.)
    const lastMain = this.lastNotedMainWindow
    if (lastMain && !lastMain.isDestroyed()) lastMain.focus()
  }

  private destroyParkingWindow(): void {
    const parking = this.parkingWindow
    this.parkingWindow = null
    if (!parking || parking.isDestroyed()) return
    // Review r1 B-1: Electron destroys views still attached to a window when
    // the window dies — detach every parked tab's view FIRST so the pages
    // survive the parking window going away.
    for (const instance of this.instances.values()) {
      if (!this.isAreaTab(instance) || instance.hostMode !== 'parked') continue
      try {
        parking.removeBrowserView(instance.pageView)
      } catch (error) {
        mainLog.warn(`[browser-pane] parking pre-destroy detach failed id=${instance.id}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    try {
      parking.destroy()
    } catch (error) {
      mainLog.warn(`[browser-pane] parking window destroy failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Decision A exit rules: a parking window exists only while some area tab
   * is parked (and while the app still has main windows). After the last main
   * window closed, no parking window is ever created again — parked tabs stay
   * detached.
   */
  private destroyParkingWindowIfIdle(): void {
    if (!this.parkingWindow || this.parkingWindow.isDestroyed()) return
    if (this.mainWindowsAllClosed) {
      this.destroyParkingWindow()
      return
    }
    const hasParked = Array.from(this.instances.values()).some((instance) => this.isAreaTab(instance) && instance.hostMode === 'parked')
    if (!hasParked) this.destroyParkingWindow()
  }

  /** Remember a main window for the parking exit rules and host-close reclaim. */
  private noteMainWindow(win: BrowserWindow): void {
    if (win.isDestroyed()) return
    this.seenManagedMainWindow = true
    // Review r1 m-3: remember for the parking-focus fallback.
    this.lastNotedMainWindow = win
    if (!this.mainWindowCloseHooks.has(win)) {
      this.mainWindowCloseHooks.add(win)
      win.once('closed', () => {
        this.handleMainWindowClosed(win)
      })
    }
    this.exitAllMainWindowsClosed()
  }

  /**
   * Review r3 M-A: single funnel for the all-main-windows-closed flag
   * flipping FALSE — whichever entry runs first (`noteMainWindow`, or the
   * flag refresh in `ensureParkingWindow`), the reset always re-homes parked
   * tabs onto the parking window.
   */
  private exitAllMainWindowsClosed(): void {
    if (!this.mainWindowsAllClosed) return
    this.mainWindowsAllClosed = false
    this.reattachParkedTabsToSink()
  }

  /**
   * Review r3 M-A/N-8: refresh the cached flag from the injected window
   * manager — but only once a managed main window has actually been seen
   * (see `seenManagedMainWindow`). Review r4 o-1: a runtime marked headless
   * (`POLO_AI_HEADLESS`) is exempt from that requirement in the other
   * direction — its window manager is permanently empty, so the all-closed
   * determination never runs and the parking window stays available.
   */
  private syncMainWindowsClosedFlag(): void {
    const wm = this.windowManager
    if (!wm || this.headlessRuntime || !this.seenManagedMainWindow) return
    // U6 (o-5): a live area popout carrier still hosts the app's browser tabs.
    if (this.managedMainWindows().length === 0 && this.areaPopoutHostWindows().length === 0) {
      this.mainWindowsAllClosed = true
    } else {
      this.exitAllMainWindowsClosed()
    }
  }

  /** Hook every main window the window manager knows about (listener dedupe). */
  private hookManagedMainWindows(): void {
    for (const win of this.managedMainWindows()) {
      this.seenManagedMainWindow = true
      if (this.mainWindowCloseHooks.has(win)) continue
      this.mainWindowCloseHooks.add(win)
      win.once('closed', () => {
        this.handleMainWindowClosed(win)
      })
    }
    // U6 (o-5): carriers close too — their close must re-run the same rules.
    this.hookPopoutHostWindows()
  }

  private reattachParkedTabsToSink(): void {
    if (this.tabSink !== 'parking-window') return
    for (const instance of this.instances.values()) {
      if (!this.isAreaTab(instance) || instance.hostMode !== 'parked') continue
      // Review r2 N-6: the tab currently being embedded must not be
      // transiently re-parked — it leaves the parked state for its host right
      // after this, which would build a parking window only to destroy it.
      if (instance.id === this.embedTransitionInstanceId) continue
      // Review r4 o-2: per-tab isolation — the all-closed flag has already
      // flipped false when this runs, so a failing re-attach must not leave
      // the remaining tabs detached forever (nothing would re-home them).
      try {
        this.attachInstanceToSink(instance)
      } catch (error) {
        mainLog.warn(`[browser-pane] sink reattach failed id=${instance.id}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  /**
   * Decision A: when a host main window closes, attached area tabs go down
   * with it (their views die with the window) and are reclaimed here; parked
   * tabs are unaffected. Whether this was the LAST main window is answered by
   * the injected window manager (review r1 M-3) — a manager-local seen-set
   * misses windows that never hosted a tab and wrongly counts windows that
   * merely hosted one. Without an injected manager (tests / headless
   * embedders) the determination is unavailable and the parking window stays.
   */
  private handleMainWindowClosed(win: BrowserWindow): void {
    for (const instance of Array.from(this.instances.values())) {
      if (this.isAreaTab(instance) && instance.hostMode === 'embedded' && instance.embeddedHostWindow === win) {
        try {
          this.destroyInstance(instance.id)
        } catch (error) {
          mainLog.warn(`[browser-pane] host-close reclaim failed id=${instance.id}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
    if (!this.windowManager) return
    // Review r3 M-A: only a runtime that HAS seen managed main windows may
    // read an empty set as "all closed". Review r4 o-1: headless runtimes
    // (`POLO_AI_HEADLESS`) are exempt from the determination entirely — an
    // empty managed set is normal there (e.g. the parking window's own close
    // must never flip the flag).
    if (this.headlessRuntime || !this.seenManagedMainWindow) return
    // U6 (o-5): a live area popout carrier still counts as a host.
    if (this.managedMainWindows().length > 0 || this.areaPopoutHostWindows().length > 0) return
    this.mainWindowsAllClosed = true
    this.destroyParkingWindow()
  }

  destroyInstance(id: string): void {
    const instance = this.instances.get(id)
    if (!instance) {
      mainLog.info(`[browser-pane] destroy requested for missing instance id=${id}`)
      return
    }

    this.cancelScrollTransfer(instance)
    const aliveBefore = this.isInstanceAlive(instance)
    mainLog.info(`[browser-pane] destroy requested id=${id} aliveBefore=${aliveBefore} keepAlive=${instance.keepAliveOnWindowClose}`)

    // Clear pending timers before destroying the window
    if (instance.inPageThemeTimer) {
      clearTimeout(instance.inPageThemeTimer)
      instance.inPageThemeTimer = null
    }
    instance.themeObserverToken = null
    instance.pendingShowOnReady = false
    instance.pendingShowToken += 1

    // Clean up in-flight network tracking for this instance's webContents.
    // Review r1 B-2: the page may already have died with its host/parking
    // window — a missing webContents is dead, not a TypeError.
    const pageWc = instance.pageView?.webContents
    if (pageWc) {
      this.inFlightRequestsByWebContentsId.delete(pageWc.id)
      this.lastNetworkActivityByWebContentsId.delete(pageWc.id)
    }

    const runCleanup = (label: string, action: () => void): void => {
      try {
        action()
      } catch (error) {
        mainLog.warn(`[browser-pane] destroy cleanup failed id=${id} step=${label} error=${error instanceof Error ? error.message : String(error)}`)
      }
    }

    runCleanup('closePopupsForParent', () => this.closePopupsForParent(instance.id, 'parent_destroy'))
    runCleanup('applyAgentControlLock', () => this.applyAgentControlLock(instance, false))
    runCleanup('updateNativeOverlayState', () => this.updateNativeOverlayState(instance))
    runCleanup('cancelElementPicking', () => this.cancelElementPicking(instance, 'destroyed'))
    runCleanup('detachEmbeddedView', () => {
      const host = instance.embeddedHostWindow
      if (host && !host.isDestroyed()) host.removeBrowserView(instance.pageView)
      instance.embeddedHostWindow = null
      instance.embeddedViewsAttached = false
    })
    runCleanup('detachFromSink', () => this.detachInstanceFromSink(instance))

    // POO-265 decision A: area tabs have no window — skip the window destroy
    // entirely and fall straight through to finalizeDestroyedInstance.
    try {
      if (instance.window && !instance.window.isDestroyed()) {
        this.destroyingIds.add(id)
        instance.window.destroy()
      }
    } catch (error) {
      mainLog.warn(`[browser-pane] destroy failed id=${id} error=${error instanceof Error ? error.message : String(error)}`)
    } finally {
      // Finalize synchronously in case closed does not fire (or fires later).
      this.finalizeDestroyedInstance(instance, 'destroy')
      mainLog.info(`[browser-pane] destroy completed id=${id} removed=${!this.instances.has(id)}`)
      // Decision A exit rule: no parked tab → retire the parking window.
      this.destroyParkingWindowIfIdle()
    }
  }

  getInstance(id: string): BrowserInstance | undefined {
    return this.instances.get(id)
  }

  private cleanupDestroyedInstance(instance: BrowserInstance, reason: string): void {
    // Review r2 N-1: recycle through the FULL destroy path so a legacy
    // instance's dedicated window dies with it — finalizing alone left the
    // hidden BrowserWindow orphaned forever (getBrowserWindows/destroyAll
    // could no longer see it). destroyInstance is re-entry safe with the
    // window's own 'closed' callback: finalizeDestroyedInstance is guarded by
    // the instance map, so removedCallback fires exactly once.
    this.destroyInstance(instance.id)
    mainLog.info(`[browser-pane] cleaned up stale instance ${instance.id}: ${reason}`)
  }

  /**
   * Get an instance that is confirmed alive (page webContents not destroyed).
   * Throws a clear error if the instance is missing or its page was torn down.
   * Automatically cleans up stale entries from the instance map.
   */
  private requireAliveInstance(id: string): BrowserInstance {
    const instance = this.instances.get(id)
    if (!instance) throw new Error(`Browser instance not found: ${id}`)
    if (!this.isInstanceAlive(instance)) {
      this.cleanupDestroyedInstance(instance, `lookup by id ${id}`)
      throw new Error(`Browser window was closed (instance: ${id})`)
    }
    return instance
  }

  async handleEmptyStateLaunchFromRenderer(
    senderWebContentsId: number,
    payload: BrowserEmptyStateLaunchPayload,
  ): Promise<BrowserEmptyStateLaunchResult> {
    const instance = this.findInstanceByPageWebContentsId(senderWebContentsId)
    if (!instance) {
      mainLog.warn(`[browser-pane] empty-state launch ignored: sender not mapped senderWebContentsId=${senderWebContentsId}`)
      return { ok: false, handled: false, reason: 'instance_not_found' }
    }

    const route = payload.route?.trim()
    if (!route) {
      mainLog.warn(`[browser-pane] empty-state launch missing route id=${instance.id}`)
      return { ok: false, handled: false, reason: 'missing_route' }
    }

    const token = payload.token ?? null
    const handled = await this.triggerEmptyStateRouteLaunch(instance, route, token, 'ipc')
    return {
      ok: true,
      handled,
      reason: handled ? undefined : 'duplicate',
    }
  }

  private findInstanceByPageWebContentsId(senderWebContentsId: number): BrowserInstance | undefined {
    for (const instance of this.instances.values()) {
      // Review r1 B-2 (same class): a view whose page died with its window has
      // no webContents — skip it instead of throwing mid-iteration.
      const pageWc = instance.pageView?.webContents
      if (pageWc && pageWc.id === senderWebContentsId) {
        return instance
      }
    }
    return undefined
  }

  private resolveLaunchWorkspaceId(): string | null {
    if (!this.windowManager) return null

    const focusedWindow = this.windowManager.getFocusedWindow()
    if (focusedWindow) {
      const focusedWorkspaceId = this.windowManager.getWorkspaceForWindow(focusedWindow.webContents.id)
      if (focusedWorkspaceId) {
        return focusedWorkspaceId
      }
    }

    const managedWindows = this.windowManager.getAllWindows()
    return managedWindows[0]?.workspaceId ?? null
  }

  private buildDeepLinkFromRoute(route: string): string {
    const queryStart = route.indexOf('?')
    const routePath = queryStart >= 0 ? route.slice(0, queryStart) : route
    const routeQuery = queryStart >= 0 ? route.slice(queryStart + 1) : ''
    let normalizedPath = routePath.replace(/^\/+/, '')

    const workspaceId = this.resolveLaunchWorkspaceId()
    if (workspaceId && !normalizedPath.startsWith('workspace/')) {
      normalizedPath = `workspace/${encodeURIComponent(workspaceId)}/${normalizedPath}`
    }

    return `${POLO_AI_DEEPLINK_SCHEME_PREFIX}${normalizedPath}${routeQuery ? `?${routeQuery}` : ''}`
  }

  private async triggerEmptyStateRouteLaunch(
    instance: BrowserInstance,
    route: string,
    token: string | null,
    source: 'hash' | 'ipc',
  ): Promise<boolean> {
    const dedupeToken = token ?? route
    const deepLink = this.buildDeepLinkFromRoute(route)
    if (dedupeToken && instance.lastLaunchToken === dedupeToken) {
      mainLog.info(
        `[browser-pane] ignoring duplicate empty-state launch id=${instance.id} source=${source}`,
        describeDeepLinkForLog(deepLink),
      )
      return false
    }

    instance.lastLaunchToken = dedupeToken
    mainLog.info(
      `[browser-pane] handling empty-state launch id=${instance.id} source=${source}`,
      describeDeepLinkForLog(deepLink),
    )

    await this.handleDeepLinkUrl(deepLink)
    return true
  }

  listInstances(): BrowserInstanceInfo[] {
    const infos: BrowserInstanceInfo[] = []
    for (const instance of this.instances.values()) {
      if (!this.isInstanceAlive(instance)) {
        this.cleanupDestroyedInstance(instance, 'listInstances')
        continue
      }
      infos.push(this.toInfo(instance))
    }
    return infos
  }

  async listInstancesAsync(): Promise<BrowserInstanceInfo[]> {
    return this.listInstances()
  }

  async getInstanceAsync(id: string): Promise<BrowserInstanceSnapshot | undefined> {
    return this.getInstance(id)
  }

  async createForSessionAsync(
    sessionId: string,
    options?: { show?: boolean; presentIfActive?: boolean; workspaceId?: string | null },
  ): Promise<string> {
    return this.createForSession(sessionId, options)
  }

  async getOrCreateForSessionAsync(
    sessionId: string,
    options?: { workspaceId?: string | null },
  ): Promise<string> {
    return this.getOrCreateForSession(sessionId, options)
  }

  async focusBoundForSessionAsync(
    sessionId: string,
    options?: { workspaceId?: string | null },
  ): Promise<string> {
    return this.focusBoundForSession(sessionId, options)
  }

  getWindowCount(): number {
    return this.instances.size
  }

  getBrowserWindows(): BrowserWindow[] {
    return Array.from(this.instances.values())
      // POO-265 decision A: area tabs have no window — filter them out.
      .filter((instance) => instance.window !== null)
      .map((instance) => instance.window!)
      .filter((win) => !win.isDestroyed())
  }

  async navigate(id: string, url: string): Promise<{ url: string; title: string }> {
    const instance = this.requireAliveInstance(id)
    // r1 suggestion 1: a FILE tab never leaves its first document — the
    // API/toolbar navigate surface must not move it off the file it was
    // opened for (trusted clicks are the only sanctioned exits, and those
    // never come through here). Fail before any page interaction; the
    // protocol framing of BrowserNavigationBlockedError does not apply, so
    // this stays a plain error.
    if (instance.isFileTab) {
      mainLog.warn(`[browser-pane] navigate refused for a file tab id=${instance.id} (file tabs never leave their first document)`)
      throw new Error(`[browser-pane] navigate refused: ${id} is a file tab and never leaves its first document.`)
    }
    await instance.pageStartup
    this.requireAliveInstance(id)

    // POO-267: the API entry (address bar, toolbar IPC, assistant tool,
    // capability dispatch) never feeds a non-web scheme to loadURL. The
    // engine would happily load file:// URLs and will-navigate does not fire
    // for API-initiated loads, so this allowlist is the only guard here.
    const resolution = resolveBrowserNavigationUrl(url)
    if (!resolution.ok) {
      // Log the id and the protocol only — the raw address may contain local paths.
      mainLog.warn(`[browser-pane] blocked navigation id=${instance.id} protocol=${resolution.protocol}`)
      throw new BrowserNavigationBlockedError(resolution.protocol)
    }
    const normalizedUrl = resolution.url

    const timeoutMs = 30_000
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null

    try {
      const loaded = instance.pageView.webContents.loadURL(normalizedUrl)
      const timeout = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => reject(new Error(`Navigation to "${normalizedUrl}" timed out after ${timeoutMs / 1000}s`)), timeoutMs)
      })
      await Promise.race([loaded, timeout])
      this.pushToolbarState(instance)

      return { url: instance.currentUrl, title: instance.title }
    } finally {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle)
      }
    }
  }

  async goBack(id: string): Promise<void> {
    const instance = this.requireAliveInstance(id)
    if (instance.pageView.webContents.canGoBack()) {
      instance.pageView.webContents.goBack()
    }
  }

  async goForward(id: string): Promise<void> {
    const instance = this.requireAliveInstance(id)
    if (instance.pageView.webContents.canGoForward()) {
      instance.pageView.webContents.goForward()
    }
  }

  reload(id: string): void {
    const instance = this.instances.get(id)
    if (!instance || !this.isInstanceAlive(instance)) return
    instance.pageView.webContents.reload()
  }

  stop(id: string): void {
    const instance = this.instances.get(id)
    if (!instance || !this.isInstanceAlive(instance)) return
    instance.pageView.webContents.stop()
  }

  // Ordinary open/focus always asks the owning workbench to present its sidebar.
  // Only detachToPopup may show a separate window in the desktop runtime.
  focus(id: string, hostWindow?: BrowserWindow): void {
    const instance = this.instances.get(id)
    if (!instance || !this.isInstanceAlive(instance)) return
    instance.automaticPresentationEligible = false
    if (instance.popupRequested) {
      this.focusPopup(id)
      return
    }
    // POO-265 U6 (decision G): the tab's area lives in its standalone window —
    // the injected hook (index.ts → BrowserAreaManager.focusPopoutForTab)
    // raises the CARRIER; showing/focusing a main window here would yank the
    // user out of the window that already hosts the tab.
    if (this.areaFocusRedirect?.(id)) return
    if (this.openRequestedCallback) {
      this.requestSidebarOpen(instance, 'focus', hostWindow)
      return
    }
    // Standalone/headless embedders without a workbench retain their API.
    this.focusPopup(id)
  }

  private requestAutomaticPresentation(instance: BrowserInstance, host?: BrowserWindow): void {
    if (!instance.automaticPresentationEligible) return
    instance.automaticPresentationEligible = false
    this.requestSidebarOpen(instance, 'automatic', host)
  }

  /**
   * POO-265 U2 (decision E): read whether this instance still counts as
   * "never used" for the FIRST automatic presentation (Spec D8 / companion
   * default 6). The OPEN_REQUESTED('automatic') path consumes the flag BEFORE
   * the callback fires (above), so the area manager consults this getter only
   * on its DIRECT `presentInstance(…, 'automatic')` path (the U3b
   * setAgentControl jump point) — there the flag is still readable and honors
   * the "user already focused / hid / embedded the tab" clears.
   */
  isAutomaticPresentationEligible(id: string): boolean {
    const instance = this.instances.get(id)
    if (!instance) return false
    return instance.automaticPresentationEligible
  }

  private requestSidebarOpen(instance: BrowserInstance, reason: 'focus' | 'return' | 'automatic', requestedHost?: BrowserWindow): void {
    if (reason === 'automatic' && !this.openRequestedCallback) return
    const wm = this.windowManager
    const focused = wm?.getFocusedWindow()
    const focusedWorkspace = focused && wm?.getWorkspaceForWindow(focused.webContents.id)
    const host = requestedHost ??
      (instance.sidebarHostWindow && !instance.sidebarHostWindow.isDestroyed() ? instance.sidebarHostWindow : null) ??
      (focusedWorkspace && (!instance.workspaceId || focusedWorkspace === instance.workspaceId) ? focused : null) ??
      (instance.workspaceId ? wm?.getWindowByWorkspace(instance.workspaceId) : null)
    if (!host || host.isDestroyed()) {
      if (reason === 'automatic') return
      throw new Error(`[browser-pane] sidebar host unavailable (instance: ${instance.id})`)
    }
    this.noteMainWindow(host)
    instance.sidebarHostWindow = host
    instance.showOnCreate = false
    instance.pendingShowOnReady = false
    instance.pendingShowToken += 1
    if (reason === 'automatic') {
      try { this.openRequestedCallback?.(this.toInfo(instance), host, reason) } catch (error) { mainLog.warn('[browser-pane] automatic presentation unavailable', error) }
    } else this.openRequestedCallback?.(this.toInfo(instance), host, reason)
    if (reason === 'focus') {
      if (host.isMinimized()) host.restore()
      host.show()
      host.focus()
    }
  }

  private focusPopup(id: string): void {
    const instance = this.instances.get(id)
    if (!instance) return

    const win = instance.window
    // POO-265 decision A: area tabs have no popup window — nothing to show.
    if (!win || win.isDestroyed()) return

    // If toolbar hasn't painted yet, defer showing until markToolbarReady runs.
    // Token guard prevents stale deferred focus from showing after hide/destroy.
    if (!instance.toolbarReady) {
      if (instance.pendingShowOnReady) return
      instance.pendingShowOnReady = true
      const token = ++instance.pendingShowToken
      mainLog.info(`[browser-pane] focus deferred until ready id=${instance.id} token=${token}`)
      return
    }

    if (win.isMinimized()) win.restore()
    if (instance.hostMode === 'popup') {
      // Keep the ownership label fresh (session may have been renamed).
      this.applyOwnershipTitle(instance)
    }
    win.show()
    win.focus()

    instance.isVisible = true
    this.emitStateChange(instance)
  }

  hide(id: string): void {
    const instance = this.instances.get(id)
    if (!instance) return
    instance.automaticPresentationEligible = false

    // Re-entrancy guard: bail if a hide is already in progress. Prevents the
    // 'close' listener from re-entering hide() during teardown, which can crash
    // Chromium's compositor when the BrowserView is mid-load.
    if (instance.isHiding) return

    // POO-265 decision A: area tabs have no window to hide. Return before the
    // legacy window path (original line 1233) without touching element
    // picking, embed state or isVisible — hiding is a no-op for them (the
    // no-op reason is generated by SessionManager from the tab's role).
    if (this.isAreaTab(instance)) return

    const win = instance.window
    if (!win || win.isDestroyed()) return

    instance.isHiding = true

    // Cancel any deferred show request queued before toolbar was ready.
    if (instance.pendingShowOnReady) {
      instance.pendingShowOnReady = false
      instance.pendingShowToken += 1
    }

    this.forceCloseToolbarMenu(instance, 'window-hide')
    this.cancelElementPicking(instance, 'host')

    if (instance.hostMode === 'embedded') this.unembedInstance(id)
    win.hide()
    instance.isVisible = false
    queueMicrotask(() => {
      instance.isHiding = false
      this.emitStateChange(instance)
    })
  }

  /** Explicit user close; background teardown continues to use destroyInstance. */
  async requestDestroy(id: string): Promise<boolean> {
    const instance = this.instances.get(id)
    if (!instance) return true
    // POO-265 U3b r1 (review M4): the "AI is using this browser" close
    // confirmation only applies while the assistant still HOLDS the tab this
    // turn — operating or taken_over. A stopped control released the tab
    // (Spec D8: 标签页解锁), so closing must not ask again.
    const control = instance.agentControl
    if (control?.active && control.mode !== 'stopped') {
      // POO-265 decision K: the dialog is a plain "close" confirmation now —
      // title uses `common.close` (the terminate label is gone). The parent is
      // whichever window visually hosts the instance (null for parked area
      // tabs, which fall back to a parentless dialog).
      const parent = this.displayHostOf(instance)
      const options = { type: 'warning' as const, title: i18n.t('common.close'), message: i18n.t('browserPane.sidebar.closeActiveTitle'), detail: i18n.t('browserPane.sidebar.closeActiveBody'), buttons: [i18n.t('common.cancel'), i18n.t('common.close')], defaultId: 0, cancelId: 0 }
      const answer = parent && !parent.isDestroyed() ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options)
      if (answer.response !== 1) return false
    }
    if (this.instances.get(id) !== instance) return false
    this.destroyInstance(id)
    return true
  }

  // ---------------------------------------------------------------------------
  // POO-135: sidebar embed / popup restore / in-page element picker
  // ---------------------------------------------------------------------------

  /**
   * Attach the instance's page view to the main window's right sidebar. The
   * toolbar/overlay views stay on the dedicated window, which is hidden (not
   * destroyed) so the same live WebContents keeps its JS heap, history and
   * scroll. `hostWindow` is the sender of the embed request — the main
   * window's own renderer.
   */
  embedInstance(id: string, hostWindow: BrowserWindow, bounds?: BrowserEmbedBounds): void {
    const instance = this.requireAliveInstance(id)
    if (hostWindow.isDestroyed()) {
      throw new Error(`Embed host window is gone (instance: ${id})`)
    }
    instance.automaticPresentationEligible = false

    // POO-265 decision A: a main window is now known — park exit rules and
    // attached-tab reclaim hook into its lifetime. Review r2 N-6: mark the
    // embed transition so the noteMainWindow reattach skips THIS tab (it is
    // still hostMode 'parked' here and must not be re-parked transiently).
    // Review r3 m-d: clear the marker even when noteMainWindow throws (e.g.
    // setAutoResize on a dead view during the reattach), or every later
    // reattach would skip this tab.
    this.embedTransitionInstanceId = id
    try {
      this.noteMainWindow(hostWindow)
    } finally {
      this.embedTransitionInstanceId = null
    }

    if (instance.hostMode === 'embedded') {
      const sameHostAttached = instance.embeddedHostWindow === hostWindow
        && (this.isAreaTab(instance) ? instance.embeddedViewsAttached : true)
      if (sameHostAttached) {
        // Early return only while actually attached (decision A): a parked-in-
        // place area tab (yielding or unmounted container) must fall through
        // and re-attach on this explicit embed.
        if (bounds) {
          instance.lastEmbedBounds = bounds
          this.applyEmbedBounds(instance, bounds)
        }
        return
      }
      try {
        instance.embeddedHostWindow?.removeBrowserView(instance.pageView)
      } catch (error) {
        mainLog.warn(`[browser-pane] embed re-anchor remove failed id=${id}: ${error instanceof Error ? error.message : String(error)}`)
      }
      // POO-265 U3b: the overlay rides with the page view — take it off the
      // old host too before re-anchoring elsewhere.
      if (this.isAreaTab(instance) && instance.nativeOverlayView) {
        try {
          instance.embeddedHostWindow?.removeBrowserView(instance.nativeOverlayView)
        } catch (error) {
          mainLog.warn(`[browser-pane] embed re-anchor overlay remove failed id=${id}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    } else {
      this.cancelElementPicking(instance, 'host')
      if (this.isAreaTab(instance)) {
        // Entering from the parked state: leave the parking sink first.
        this.detachInstanceFromSink(instance)
      } else if (instance.window) {
        instance.window.removeBrowserView(instance.pageView)
      }
    }

    if (instance.sidebarHostWindow || instance.popupRequested) this.beginScrollTransfer(instance)
    hostWindow.addBrowserView(instance.pageView)
    // Do not cover the workbench before the renderer measures its sidebar.
    if (!bounds) this.setPageBounds(instance, { x: 0, y: 0, width: 0, height: 0 })
    instance.sidebarHostWindow = hostWindow
    instance.showOnCreate = false
    instance.pendingShowOnReady = false
    instance.pendingShowToken += 1
    // Bounds are driven by the sidebar renderer; auto-resize would fight it.
    instance.pageView.setAutoResize({ width: false, height: false })
    instance.embeddedHostWindow = hostWindow
    instance.embeddedViewsAttached = true
    instance.popupRequested = false
    instance.hostMode = 'embedded'
    // Decision A: isVisible = attached state for area tabs; legacy instances
    // keep the window-driven semantics (their own window is hidden below).
    if (this.isAreaTab(instance)) {
      instance.isVisible = true
      // POO-265 U3b (Spec D8): mount the native overlay with the page view.
      // Only ASSISTANT tabs carry one — user tabs never show a capsule — and
      // it is allocated lazily on the tab's first mount (it loads its page
      // async; `nativeOverlayReady` gates every later state push). The same
      // mounting shape serves the right sidebar and (from U6) the independent
      // window: the overlay simply follows the embed host of the tab.
      if (instance.role === 'agent') {
        const overlay = this.ensureNativeOverlayView(instance)
        if (overlay) {
          try {
            hostWindow.addBrowserView(overlay)
          } catch (error) {
            mainLog.warn(`[browser-pane] embed overlay attach failed id=${id}: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
        this.updateNativeOverlayState(instance)
      }
    }
    if (instance.window && !instance.window.isDestroyed() && instance.window.isVisible()) {
      instance.window.hide()
    }
    if (bounds) {
      instance.lastEmbedBounds = bounds
      this.applyEmbedBounds(instance, bounds)
    }
    // An embed landing while window DOM covers the sidebar waits it out too
    // (POO-198) — otherwise the fresh view would cover the very overlay.
    if (this.occludedEmbedWindows.has(hostWindow)) {
      instance.embedOccluded = true
      this.detachEmbedView(instance)
      if (this.isAreaTab(instance)) {
        instance.isVisible = false
      }
    }
    // Decision A exit rule: an area tab that left the parked state may have
    // emptied the parking sink.
    this.destroyParkingWindowIfIdle()
    mainLog.info(`[browser-pane] embedded into sidebar id=${id}`)
    this.emitStateChange(instance)
  }

  /**
   * Move an embedded page view back into its own popup window and show it.
   * Ownership label (`加入:<会话名>` for session windows) is applied to the
   * native window title.
   */
  detachToPopup(id: string): void {
    const instance = this.requireAliveInstance(id)
    // POO-265 decision A: area tabs have no popup window to return to — the
    // legacy pop-out path is not available to them.
    if (this.isAreaTab(instance)) {
      throw new Error(`[browser-pane] detachToPopup is not available for area tabs (instance: ${id})`)
    }
    instance.automaticPresentationEligible = false
    instance.popupRequested = true
    instance.showOnCreate = false
    instance.pendingShowOnReady = false
    instance.pendingShowToken += 1
    if (instance.hostMode !== 'embedded') {
      this.focusPopup(id)
      return
    }

    this.beginScrollTransfer(instance)
    this.cancelElementPicking(instance, 'host')
    const host = instance.embeddedHostWindow
    if (host && !host.isDestroyed()) {
      host.removeBrowserView(instance.pageView)
    }
    instance.embeddedHostWindow = null
    instance.embeddedViewsAttached = false
    instance.hostMode = 'popup'

    const win = instance.window
    const toolbarView = instance.toolbarView
    const overlayView = instance.nativeOverlayView
    // Legacy instances carry page + toolbar views (the overlay is optional
    // since the U3b r1 preload guard may skip it); the guards keep area tabs
    // (which throw above) and torn-down windows out anyway.
    if (win && !win.isDestroyed() && toolbarView) {
      win.addBrowserView(instance.pageView)
      if (overlayView) win.addBrowserView(overlayView)
      win.addBrowserView(toolbarView)
      win.setTopBrowserView(toolbarView)
      this.layoutAllViews(instance)
      this.applyOwnershipTitle(instance)
      win.show()
      win.focus()
    }
    mainLog.info(`[browser-pane] detached to popup id=${id}`)
    this.emitStateChange(instance)
  }

  /** Reposition an embedded page view (main-window content coordinates). */
  setEmbedBounds(id: string, bounds: BrowserEmbedBounds): void {
    const instance = this.instances.get(id)
    if (!instance || !this.isInstanceAlive(instance)) return
    if (instance.hostMode !== 'embedded') return
    const width = Math.floor(Number(bounds?.width))
    const height = Math.floor(Number(bounds?.height))
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      // Zero-sized report = the sidebar container is gone or unmeasured — the
      // view must not keep covering window content (POO-135 r1). Area tabs
      // park instead of detaching in place (decision A).
      this.unembedInstance(id)
      return
    }
    // Re-attach implicitly — legacy instances only (decision A): the sidebar
    // container remounted after an unembed. Area tabs only re-attach via an
    // explicit embedInstance, and a parked tab ignores late bounds reports
    // entirely (handled by the hostMode guard above). While window DOM covers
    // the sidebar the view stays off (POO-198) — only the bounds are recorded
    // for the later restore.
    const host = instance.embeddedHostWindow
    if (!this.isAreaTab(instance) && !instance.embeddedViewsAttached && !instance.embedOccluded && host && !host.isDestroyed()) {
      host.addBrowserView(instance.pageView)
      instance.embeddedViewsAttached = true
    }
    instance.lastEmbedBounds = bounds
    this.applyEmbedBounds(instance, bounds)
  }

  /**
   * POO-135 r1: remove the page view from the embed host WITHOUT leaving
   * embedded mode — the sidebar container unmounted (tab switch to canvas,
   * narrow viewport, session switch, explicit hide) and the native view would
   * otherwise keep covering window content. The instance stays alive and
   * embedded; the next valid `setEmbedBounds` re-attaches it.
   */
  unembedInstance(id: string): void {
    const instance = this.instances.get(id)
    if (!instance) return
    // POO-265 decision A: area tabs always park on unembed — including while
    // yielding to window DOM (让位中). The sidebar's next present re-embeds
    // explicitly; a late bounds report never revives them.
    if (this.isAreaTab(instance)) {
      this.parkTab(id)
      return
    }
    if (instance.hostMode !== 'embedded' || !instance.embeddedViewsAttached) return
    // The sidebar container is gone for its own reasons — an in-flight window
    // occlusion must not bring this view back on its own (POO-198).
    instance.embedOccluded = false
    this.detachEmbedView(instance)
  }

  /**
   * POO-198: window DOM must paint over the sidebar's native view for a while
   * (fullscreen overlays, modal scrims, a dropdown crossing the pane). A
   * native view always composites above the renderer's DOM, so no z-index can
   * put those surfaces in front — the only fix is to take the view off the
   * window and put it back when the DOM clears. Detaching (not resizing to
   * zero) keeps a mid-flight scroll transfer from re-flushing real bounds
   * under the overlay, and reuses the POO-135 r1 detach path unchanged.
   *
   * Only views this method itself detached come back: a view detached because
   * its sidebar container unmounted (unembed) stays off until that container
   * reports bounds again.
   */
  setEmbedOcclusion(hostWindow: BrowserWindow, occluded: boolean): void {
    if (occluded) this.occludedEmbedWindows.add(hostWindow)
    else this.occludedEmbedWindows.delete(hostWindow)
    this.noteMainWindow(hostWindow)
    for (const instance of this.instances.values()) {
      if (instance.hostMode !== 'embedded' || instance.embeddedHostWindow !== hostWindow) continue
      if (occluded) {
        if (!instance.embeddedViewsAttached) continue
        instance.embedOccluded = true
        this.detachEmbedView(instance)
        if (this.isAreaTab(instance)) {
          // Decision A: yielding is an isVisible transition point (broadcast).
          instance.isVisible = false
          // Decision A: the yield must also take the assistant overlay off the
          // host. The overlay is allocated lazily on assistant tabs in U3b —
          // null until then, so this stays a no-op today.
          const overlay = instance.nativeOverlayView
          if (overlay) {
            try {
              hostWindow.removeBrowserView(overlay)
            } catch (error) {
              mainLog.warn(`[browser-pane] occlusion overlay detach failed id=${instance.id}: ${error instanceof Error ? error.message : String(error)}`)
            }
          }
          // POO-265 U3b: the yielding tab is unmounted — hide the capsule
          // (zero bounds + hidden state push) while the DOM covers the pane.
          this.updateNativeOverlayState(instance)
          this.emitStateChange(instance)
        }
      } else {
        this.restoreEmbedInstance(instance)
      }
    }
  }

  /** Undo a POO-198 occlusion detach: back at the sidebar's last bounds. */
  private restoreEmbedInstance(instance: BrowserInstance): void {
    if (!instance.embedOccluded || instance.hostMode !== 'embedded') return
    instance.embedOccluded = false
    const host = instance.embeddedHostWindow
    if (!host || host.isDestroyed()) return
    host.addBrowserView(instance.pageView)
    instance.embeddedViewsAttached = true
    if (this.isAreaTab(instance)) {
      // Decision A: the occlusion lift is an isVisible transition (broadcast).
      instance.isVisible = true
      // Review r1 m-4: the yield also took the assistant overlay off the host
      // — put it back with the page view (U3b allocates it lazily; null until
      // then, so this stays a no-op today).
      const overlay = instance.nativeOverlayView
      if (overlay) {
        try {
          host.addBrowserView(overlay)
        } catch (error) {
          mainLog.warn(`[browser-pane] occlusion overlay restore failed id=${instance.id}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      // POO-265 U3b: re-layout the overlay at the sidebar's bounds and push
      // fresh state (the capsule hid while the yield lasted).
      this.updateNativeOverlayState(instance)
      this.emitStateChange(instance)
    }
    if (instance.lastEmbedBounds) this.applyEmbedBounds(instance, instance.lastEmbedBounds)
    mainLog.info(`[browser-pane] re-embedded into sidebar id=${instance.id}`)
  }

  /** Take the embedded view off the host window without leaving embedded mode. */
  private detachEmbedView(instance: BrowserInstance): void {
    const host = instance.embeddedHostWindow
    if (host && !host.isDestroyed()) {
      try {
        host.removeBrowserView(instance.pageView)
      } catch (error) {
        mainLog.warn(`[browser-pane] unembed remove failed id=${instance.id}: ${error instanceof Error ? error.message : String(error)}`)
      }
      // POO-265 U3b: the assistant overlay rides with the page view — an area
      // tab's overlay comes off the host with it (POO-198 occlusion yields,
      // and the embed-time occlusion check above both land here).
      const overlay = instance.nativeOverlayView
      if (overlay && this.isAreaTab(instance)) {
        try {
          host.removeBrowserView(overlay)
        } catch (error) {
          mainLog.warn(`[browser-pane] unembed overlay remove failed id=${instance.id}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
    instance.embeddedViewsAttached = false
    mainLog.info(`[browser-pane] unembedded from sidebar id=${instance.id}`)
  }

  private applyEmbedBounds(instance: BrowserInstance, bounds: BrowserEmbedBounds): void {
    const host = instance.embeddedHostWindow
    if (!host || host.isDestroyed()) return
    const clamp = (value: unknown, min: number): number => {
      const n = Math.floor(Number(value))
      return Number.isFinite(n) ? Math.max(min, n) : min
    }
    this.setPageBounds(instance, {
      x: clamp(bounds.x, 0),
      y: clamp(bounds.y, 0),
      width: clamp(bounds.width, 1),
      height: clamp(bounds.height, 1),
    })
    // POO-265 U3b: the assistant overlay follows the page view rect so the
    // capsule tracks the sidebar on every bounds report.
    if (this.isAreaTab(instance)) {
      this.layoutOverlayView(instance)
    }
  }

  /**
   * Ownership label for the popup window title. Session windows show
   * 「加入:<会话名>」 (localized); manual windows follow the page title.
   */
  private applyOwnershipTitle(instance: BrowserInstance): void {
    const win = instance.window
    // POO-265 decision A: area tabs have no window — skip; their title comes
    // from the renderer consuming the state broadcast.
    if (!win || win.isDestroyed()) return
    const label = this.resolveOwnershipLabel(instance)
    const title = label ?? instance.title
    try {
      win.setTitle(title)
    } catch (error) {
      mainLog.warn(`[browser-pane] setTitle failed id=${instance.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Localized「加入:<会话名>」label for session-owned browsers, or null for
   * workspace (manual) browsers — used for the popup window title and the
   * toolbar's target-chat chip.
   */
  private resolveOwnershipLabel(instance: BrowserInstance): string | null {
    if (!instance.ownerSessionId) return null
    const name = this.sessionNameResolver?.(instance.ownerSessionId) ?? null
    if (!name) return null
    return i18n.t('browserPane.sidebar.ownershipTitle', { session: name })
  }

  /**
   * Arm or disarm the in-page element picker. `targetSessionId` is the chat
   * the picked element will be added to (owner session for session browsers,
   * current session at arm time for workspace browsers) — stamped onto the
   * captured reference so the snapshot carries its target.
   */
  async setElementPicking(id: string, active: boolean, options?: { targetSessionId?: string | null }): Promise<void> {
    const instance = this.requireAliveInstance(id)

    if (!active) {
      if (!instance.elementPicking) return
      await this.teardownElementPicker(instance)
      instance.elementPickingTargetSessionId = null
      return
    }

    // Re-arm on an already-armed page: teardown first so listeners never stack.
    if (instance.elementPicking) {
      await this.teardownElementPicker(instance)
    }
    // POO-135 r1: defense in depth — the renderer disables the entry without
    // a target, but Main must not arm a picker whose picks would have no
    // destination session.
    const targetSessionId = options?.targetSessionId ?? instance.ownerSessionId ?? null
    if (!targetSessionId) {
      throw new Error('[browser-pane] element picking requires a target session')
    }
    try {
      await instance.pageView.webContents.executeJavaScript(ELEMENT_PICKER_SCRIPT)
    } catch (error) {
      mainLog.warn(`[browser-pane] element picker arm failed id=${id}: ${error instanceof Error ? error.message : String(error)}`)
      throw error
    }
    instance.elementPicking = true
    instance.elementPickingTargetSessionId = targetSessionId
    mainLog.info(`[browser-pane] element picker armed id=${id} target=${targetSessionId}`)
  }

  private async teardownElementPicker(instance: BrowserInstance): Promise<void> {
    instance.elementPicking = false
    try {
      if (!instance.pageView.webContents.isDestroyed()) {
        await instance.pageView.webContents.executeJavaScript(ELEMENT_PICKER_TEARDOWN_SCRIPT)
      }
    } catch (error) {
      mainLog.warn(`[browser-pane] element picker teardown failed id=${instance.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** Cancel picking because of a host transition / navigation / destruction. */
  private cancelElementPicking(instance: BrowserInstance, reason: 'user' | 'navigation' | 'host' | 'destroyed'): void {
    if (!instance.elementPicking) return
    instance.elementPicking = false
    instance.elementPickingTargetSessionId = null
    // Review r3 m-a: `!wc?.isDestroyed()` reads TRUE when the page died with
    // its window (`webContents === undefined`) and then throws on the
    // executeJavaScript below — check the webContents exists FIRST.
    const pickerWc = instance.pageView?.webContents
    if (pickerWc && !pickerWc.isDestroyed()) {
      void pickerWc
        .executeJavaScript(ELEMENT_PICKER_TEARDOWN_SCRIPT)
        .catch(() => {})
    }
    this.emitElementPickerEvent({ instanceId: instance.id, kind: 'cancelled', reason })
  }

  /**
   * Handle a `__polo-element-pick:` console signal from the page. Payloads
   * are re-validated and clamped against the whitelist — the page sandbox is
   * untrusted, so only known fields at bounded length ever leave this method.
   */
  private handleElementPickerSignal(instance: BrowserInstance, rawPayload: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(rawPayload)
    } catch {
      return
    }
    if (!parsed || typeof parsed !== 'object') return
    const payload = parsed as Record<string, unknown>

    if (payload.kind === 'cancel') {
      // POO-135 r1: the page picker does NOT self-destruct (it only reports);
      // a signal-driven terminal outcome must run the teardown here or
      // click/keydown interception stays armed on the page.
      this.teardownPickerOnSignal(instance)
      if (!instance.elementPicking) return
      instance.elementPicking = false
      instance.elementPickingTargetSessionId = null
      this.emitElementPickerEvent({ instanceId: instance.id, kind: 'cancelled', reason: 'user' })
      return
    }

    if (payload.kind === 'unavailable') {
      const reason = payload.reason === 'iframe' || payload.reason === 'sensitive' ? payload.reason : 'hidden'
      this.emitElementPickerEvent({ instanceId: instance.id, kind: 'unavailable', reason })
      return
    }

    if (payload.kind === 'picked') {
      const reference = this.sanitizePickedReference(instance, payload.reference)
      const wasArmed = instance.elementPicking
      this.teardownPickerOnSignal(instance)
      instance.elementPicking = false
      instance.elementPickingTargetSessionId = null
      // Exactly one picked outcome per arm — duplicate/late signals are
      // dropped so the renderer draft never gets double chips.
      if (wasArmed && reference) {
        this.emitElementPickerEvent({ instanceId: instance.id, kind: 'picked', reference })
      }
    }
  }

  /** POO-135 r1: fire-and-forget teardown after a signal-driven terminal outcome. */
  private teardownPickerOnSignal(instance: BrowserInstance): void {
    if (instance.pageView.webContents.isDestroyed()) return
    void instance.pageView.webContents
      .executeJavaScript(ELEMENT_PICKER_TEARDOWN_SCRIPT)
      .catch(() => {})
  }

  /** Clamp a page-reported pick to the whitelist snapshot fields. */
  private sanitizePickedReference(instance: BrowserInstance, raw: unknown): WebElementReference | null {
    if (!raw || typeof raw !== 'object') return null
    const data = raw as Record<string, unknown>
    const clampString = (value: unknown, max: number): string =>
      typeof value === 'string' ? value.slice(0, max) : ''

    const tag = clampString(data.tag, 32).replace(/[^a-z0-9]/gi, '').toLowerCase()
    if (!tag) return null

    let url = clampString(data.url, 2048)
    try {
      const parsedUrl = new URL(url)
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') return null
      url = parsedUrl.toString()
    } catch {
      return null
    }

    const aria = clampString(data.aria, ELEMENT_PICKER_ARIA_MAX)
    return {
      id: `element-${++elementReferenceCounter}`,
      browserInstanceId: instance.id,
      sessionId: instance.elementPickingTargetSessionId ?? instance.ownerSessionId ?? '',
      tag,
      text: clampString(data.text, ELEMENT_PICKER_TEXT_MAX),
      ...(aria ? { aria } : {}),
      locator: clampString(data.locator, ELEMENT_PICKER_LOCATOR_MAX),
      pageTitle: clampString(data.pageTitle, ELEMENT_PICKER_TITLE_MAX),
      url,
    }
  }

  private authorizedBrowserActions=new Map<string,{browserId:string;revoked:boolean;started:boolean;expires:number;promise?:Promise<unknown>}>()

  cancelBrowserAction(id:string,handle:string):void{
    const record=this.authorizedBrowserActions.get(handle)
    if(record){if(record.browserId===id)record.revoked=true;return}
    this.authorizedBrowserActions.set(handle,{browserId:id,revoked:true,started:false,expires:Date.now()+120000})
  }

  async executeAuthorizedAction(id:string,parts:string[],facts:BrowserActionFacts,method:string,args:unknown[],handle:string,expiresAt:number):Promise<unknown>{
    const instance=this.requireAliveInstance(id)
    for(const [key,record] of this.authorizedBrowserActions)if(record.expires<Date.now())this.authorizedBrowserActions.delete(key)
    if(!Number.isSafeInteger(expiresAt)||expiresAt<=Date.now()||expiresAt>Date.now()+120000)throw new BrowserActionNotDispatched('[BROWSER_PRE_DISPATCH] Original native permission expired')
    if(!/^[a-f0-9-]{36}$/.test(handle))throw new BrowserActionNotDispatched('[BROWSER_PRE_DISPATCH] Missing native permission')
    let record=this.authorizedBrowserActions.get(handle)
    if(record?.promise)return record.promise
    if(record?.revoked||record&&record.browserId!==id)throw new BrowserActionNotDispatched('[BROWSER_PRE_DISPATCH] Native permission cancelled')
    if(this.authorizedBrowserActions.size>=4096)throw new BrowserActionNotDispatched('[BROWSER_PRE_DISPATCH] Native permission capacity reached')
    record={browserId:id,revoked:false,started:false,expires:expiresAt};this.authorizedBrowserActions.set(handle,record)
    const permit=record
    const assertCurrent=()=>{
      if(facts.zoomFactor!==instance.pageView.webContents.getZoomFactor()){
        if(permit.started)throw Error('Browser input was dispatched before zoom changed; verify its original outcome')
        throw new BrowserActionNotDispatched('[BROWSER_PRE_DISPATCH] Browser zoom changed; nothing was executed')
      }
      if(permit.revoked||permit.expires<Date.now()){
        if(permit.started)throw Error('Browser input was dispatched before cancellation; verify its original outcome')
        throw new BrowserActionNotDispatched('[BROWSER_PRE_DISPATCH] Native permission cancelled; nothing was executed')
      }
      permit.started=true
    }
    // POO-400 rule 6/EXT-11: drag and upload are card-gated on external pages
    // and can now reach this dispatcher through an authorized lease. POO-477
    // (承接 POO-292 遗留一): evaluate is mapped too — its pre-dispatch review is
    // the TOP-LEVEL frame identity comparison (assertEvaluateTargetUnchanged),
    // not the element digest.
    const allowed:Record<string,string>={navigate:'navigate',back:'goBack',forward:'goForward',click:'click', 'click-at':'clickAt', fill:'fill',type:'type',select:'select',key:'sendKey',paste:'sendKey',drag:'drag',upload:'upload',evaluate:'evaluate'}
    if(facts.browserId!==id||allowed[parts[0]??'']!==method)throw new BrowserActionNotDispatched('[BROWSER_PRE_DISPATCH] Browser command binding changed; nothing was executed')
    const check=async(point?:{x:number;y:number})=>{
      let current:BrowserActionFacts
      try{current=await this.inspectBrowserAction(id,parts)}catch{throw new BrowserActionNotDispatched('[BROWSER_PRE_DISPATCH] Browser target expired; nothing was executed')}
      if(digestFacts(current)!==digestFacts(facts))throw new BrowserActionNotDispatched('[BROWSER_PRE_DISPATCH] Browser target changed; nothing was executed')
      if(point){
        let matches=false
        try{matches=!!facts.targetId&&await instance.cdp.actionPointMatches(facts.targetId,point.x,point.y)}catch{/* No page input was sent; an unresolvable landing point is a stale target. */}
        if(!matches)throw new BrowserActionNotDispatched('[BROWSER_PRE_DISPATCH] Browser click landing target changed; nothing was executed')
      }
    }
    const execution=instance.cdp.withActionGuard(check,async()=>{
      switch(method){
        case 'click':return this.clickElement(id,args[0] as string,args[1] as never)
        case 'clickAt':return this.clickAtCoordinates(id,args[0] as number,args[1] as number)
        case 'fill':return this.fillElement(id,args[0] as string,args[1] as string)
        case 'type':return this.typeText(id,args[0] as string)
        case 'select':return this.selectOption(id,args[0] as string,args[1] as string)
        case 'sendKey':return this.sendKey(id,args[0] as BrowserKeyArgs)
        case 'navigate':await instance.cdp.beforeActionInput();return this.navigate(id,args[0] as string)
        case 'goBack':await instance.cdp.beforeActionInput();return this.goBack(id)
        case 'goForward':await instance.cdp.beforeActionInput();return this.goForward(id)
        // POO-400 review G1: drag and upload must re-run the fact-digest /
        // zoom / revocation checks BEFORE any page input, exactly like the
        // other ten mapped methods. CDP.drag sends mouse events directly and
        // setFileInputFiles never consults the guard, so without this call
        // withActionGuard's checks never ran for these two verbs.
        case 'drag':await instance.cdp.beforeActionInput();return this.drag(id,args[0] as number,args[1] as number,args[2] as number,args[3] as number)
        case 'evaluate':{
          // POO-477 (承接 POO-292 遗留一): before any script runs, re-read the
          // TOP-LEVEL frame identity and refuse on any change. Deliberately NOT
          // routed through beforeActionInput — the shared digest check resolves
          // the volatile page-level target for evaluate and would fire on every
          // dynamic page; assertEvaluateTargetUnchanged IS this verb's check.
          const top=await instance.cdp.topFrameIdentity().catch(() => null)
          assertEvaluateTargetUnchanged(facts,top)
          return this.evaluate(id,args[0] as string)
        }
        case 'upload':{
          // POO-400 EXT-11: the authorized upload reuses uploadFile's exact
          // validation (workspace whitelist + sensitive-file refusal). A
          // validation failure used to surface as a plain Error, which
          // perform's catch reports as "dispatched; outcome unverified" —
          // here NOTHING reached the page, so the verdict must be
          // not-dispatched (risk R5).
          const ref=args[0] as string
          const filePaths=args[1] as string[]
          let safePaths:string[]
          try{safePaths=await this.resolveUploadPaths(filePaths)}
          catch(error){throw new BrowserActionNotDispatched(`[BROWSER_PRE_DISPATCH] ${error instanceof Error?error.message:String(error)}; nothing was executed`)}
          await instance.cdp.beforeActionInput()
          return instance.cdp.setFileInputFiles(ref,safePaths)
        }
        default:throw new BrowserActionNotDispatched('[BROWSER_PRE_DISPATCH] Unsupported authorized command; nothing was executed')
      }
    },assertCurrent).then(value=>{if(permit.revoked)throw Error('Browser input was dispatched before cancellation; verify its original outcome');return value})
    // POO-267: a scheme-blocked navigate never dispatched any input, but only
    // BrowserActionNotDispatched survives perform's catch — without this
    // mapping the real reason ([BROWSER_NAVIGATE_BLOCKED] …) would be replaced
    // by the generic "outcome is unverified" text and audited as a phantom
    // dispatch. Both topologies recognize [BROWSER_PRE_DISPATCH].
    .catch(error=>{if(error instanceof BrowserNavigationBlockedError)throw new BrowserActionNotDispatched(`[BROWSER_PRE_DISPATCH] ${error.message}`);if(String(error).includes('[BROWSER_PRE_DISPATCH]'))throw new BrowserActionNotDispatched(String(error));throw error})
    permit.promise=execution
    return execution
  }

  async inspectBrowserAction(id: string, parts: string[]): Promise<import('@polo-ai/shared/agent/browser-action-authorization').BrowserActionFacts> {
    const instance = this.requireAliveInstance(id)
    return { ...(await instance.cdp.inspectAction(parts)), browserId: id }
  }

  async getAccessibilitySnapshot(id: string): Promise<AccessibilitySnapshot> {
    const instance = this.requireAliveInstance(id)
    return instance.cdp.getAccessibilitySnapshot()
  }

  async clickAtCoordinates(id: string, x: number, y: number): Promise<void> {
    const instance = this.requireAliveInstance(id)

    try {
      await instance.cdp.clickAtCoordinates(x, y)
      instance.lastAction = {
        tool: 'browser_click_at',
        status: 'succeeded',
        timestamp: Date.now(),
      }
    } catch (error) {
      instance.lastAction = {
        tool: 'browser_click_at',
        status: 'failed',
        timestamp: Date.now(),
      }
      throw error
    }
  }

  async drag(id: string, x1: number, y1: number, x2: number, y2: number): Promise<void> {
    const instance = this.requireAliveInstance(id)

    try {
      await instance.cdp.drag(x1, y1, x2, y2)
      instance.lastAction = {
        tool: 'browser_drag',
        status: 'succeeded',
        timestamp: Date.now(),
      }
    } catch (error) {
      instance.lastAction = {
        tool: 'browser_drag',
        status: 'failed',
        timestamp: Date.now(),
      }
      throw error
    }
  }

  async typeText(id: string, text: string): Promise<void> {
    const instance = this.requireAliveInstance(id)

    try {
      await instance.cdp.typeText(text)
      instance.lastAction = {
        tool: 'browser_type',
        status: 'succeeded',
        timestamp: Date.now(),
      }
    } catch (error) {
      instance.lastAction = {
        tool: 'browser_type',
        status: 'failed',
        timestamp: Date.now(),
      }
      throw error
    }
  }

  async setClipboard(id: string, text: string): Promise<void> {
    const instance = this.requireAliveInstance(id)
    await instance.cdp.setClipboard(text)
  }

  async getClipboard(id: string): Promise<string> {
    const instance = this.requireAliveInstance(id)
    return instance.cdp.getClipboard()
  }

  async clickElement(
    id: string,
    ref: string,
    options?: { waitFor?: 'none' | 'navigation' | 'network-idle'; timeoutMs?: number }
  ): Promise<void> {
    const instance = this.requireAliveInstance(id)

    try {
      const geometry = await instance.cdp.clickElement(ref)
      instance.lastAction = {
        tool: 'browser_click',
        ref,
        status: 'succeeded',
        geometry,
        timestamp: Date.now(),
      }

      const waitFor = options?.waitFor ?? 'none'
      if (waitFor === 'navigation') {
        const timeoutMs = Math.max(100, options?.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS)
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            cleanup()
            reject(new Error(
              `Click navigation wait timed out after ${timeoutMs}ms (no navigation event observed). `
              + `Tip: retry with "click ${ref}" (no navigation wait), then use "wait url <pattern>" or "wait network-idle".`
            ))
          }, timeoutMs)

          const onNav = () => {
            cleanup()
            resolve()
          }

          const cleanup = () => {
            clearTimeout(timer)
            instance.pageView.webContents.removeListener('did-navigate', onNav)
            instance.pageView.webContents.removeListener('did-navigate-in-page', onNav)
          }

          instance.pageView.webContents.once('did-navigate', onNav)
          instance.pageView.webContents.once('did-navigate-in-page', onNav)
        })
      } else if (waitFor === 'network-idle') {
        await this.waitFor(id, { kind: 'network-idle', timeoutMs: options?.timeoutMs })
      }
    } catch (error) {
      instance.lastAction = {
        tool: 'browser_click',
        ref,
        status: 'failed',
        timestamp: Date.now(),
      }
      throw error
    }
  }

  async fillElement(id: string, ref: string, value: string): Promise<void> {
    const instance = this.requireAliveInstance(id)

    try {
      const geometry = await instance.cdp.fillElement(ref, value)
      instance.lastAction = {
        tool: 'browser_fill',
        ref,
        status: 'succeeded',
        geometry,
        timestamp: Date.now(),
      }
    } catch (error) {
      instance.lastAction = {
        tool: 'browser_fill',
        ref,
        status: 'failed',
        timestamp: Date.now(),
      }
      throw error
    }
  }

  async selectOption(id: string, ref: string, value: string): Promise<void> {
    const instance = this.requireAliveInstance(id)

    try {
      const geometry = await instance.cdp.selectOption(ref, value)
      instance.lastAction = {
        tool: 'browser_select',
        ref,
        status: 'succeeded',
        geometry,
        timestamp: Date.now(),
      }
    } catch (error) {
      instance.lastAction = {
        tool: 'browser_select',
        ref,
        status: 'failed',
        timestamp: Date.now(),
      }
      throw error
    }
  }

  private suspendOverlayForCapture(instance: BrowserInstance): boolean {
    // POO-265 U3b r1 (review M4): only hide the overlay for captures while the
    // assistant is OPERATING (the capsule sits over a locked page the agent is
    // about to shoot). Taken-over / stopped controls don't block captures —
    // and their capsule strip isn't in the shot's way anyway.
    const shouldSuspend = this.agentControlWantsInputLock(instance)
      && instance.nativeOverlayReady

    if (!shouldSuspend) return false

    // POO-265 decision A: area tabs have no native overlay view (null) —
    // nothing to zero out.
    instance.nativeOverlayView?.setBounds({ x: 0, y: 0, width: 0, height: 0 })
    return true
  }

  private restoreOverlayAfterCapture(instance: BrowserInstance, suspended: boolean): void {
    if (!suspended) return
    this.updateNativeOverlayState(instance)
  }

  async screenshot(id: string, options?: BrowserScreenshotOptions): Promise<BrowserScreenshotResult> {
    const instance = this.requireAliveInstance(id)

    // Hide native agent overlay so it doesn't appear in captures
    const suspendedOverlay = this.suspendOverlayForCapture(instance)

    try {
      // When annotating, force agent mode and gather refs from accessibility tree
      const annotate = !!options?.annotate
      const mode = (annotate || options?.mode === 'agent') ? 'agent' : 'raw'

      if (mode === 'raw') {
        const viewport = await instance.cdp.getViewportMetrics()
        const captured = await this.capturePageWithRecovery(instance, {
          mode,
          errorPrefix: 'screenshot',
          dpr: viewport.dpr,
          format: options?.format,
          jpegQuality: options?.jpegQuality,
        })

        return {
          imageBuffer: captured.imageBuffer,
          imageFormat: captured.imageFormat,
          metadata: options?.includeMetadata
            ? {
              mode: 'raw',
              warnings: captured.warnings.length > 0 ? captured.warnings : undefined,
            }
            : undefined,
        }
      }

      const warnings: string[] = []
      const geometries: ElementGeometry[] = []

      const MAX_ANNOTATED_REFS = 100
      let refs = options?.refs ?? []

      if (annotate) {
        try {
          const snapshot = await instance.cdp.getAccessibilitySnapshot()
          refs = snapshot.nodes.map((node) => node.ref).slice(0, MAX_ANNOTATED_REFS)
          if (snapshot.nodes.length > MAX_ANNOTATED_REFS) {
            warnings.push(`Annotation capped at ${MAX_ANNOTATED_REFS} of ${snapshot.nodes.length} elements`)
          }
        } catch (error) {
          warnings.push(`Accessibility snapshot for annotation failed: ${error instanceof Error ? error.message : String(error)}`)
          refs = []
        }
      }

      const settled = await Promise.allSettled(
        refs.map((ref) => instance.cdp.getElementGeometry(ref)),
      )

      for (let i = 0; i < settled.length; i++) {
        const result = settled[i]!
        if (result.status === 'fulfilled') {
          geometries.push(result.value)
        } else if (!annotate) {
          const reason = result.reason instanceof Error ? result.reason.message : String(result.reason)
          warnings.push(`Could not resolve ref ${refs[i]}: ${reason}`)
        }
      }

      if (options?.includeLastAction && instance.lastAction?.geometry) {
        geometries.push(instance.lastAction.geometry)
      }

      const metadataText = instance.lastAction
        ? `${instance.lastAction.tool} • ${instance.lastAction.status} • ${new Date(instance.lastAction.timestamp).toISOString()}`
        : `browser_screenshot • ${new Date().toISOString()}`

      let annotationPartial = false

      try {
        if (geometries.length > 0 || options?.includeMetadata) {
          await instance.cdp.renderTemporaryOverlay({
            geometries,
            includeMetadata: !!options?.includeMetadata,
            metadataText,
            includeClickPoints: true,
          })
        }
      } catch (error) {
        annotationPartial = true
        warnings.push(`Annotation overlay failed: ${error instanceof Error ? error.message : String(error)}`)
      }

      try {
        const viewport = await instance.cdp.getViewportMetrics()
        const captured = await this.capturePageWithRecovery(instance, {
          mode,
          errorPrefix: 'screenshot',
          dpr: viewport.dpr,
          format: options?.format,
          jpegQuality: options?.jpegQuality,
        })

        if (captured.warnings.length > 0) {
          warnings.push(...captured.warnings)
        }

        return {
          imageBuffer: captured.imageBuffer,
          imageFormat: captured.imageFormat,
          metadata: {
            mode: 'agent',
            viewport,
            targets: geometries.map((g) => ({
              ref: g.ref,
              role: g.role,
              name: g.name,
              box: g.box,
              clickPoint: g.clickPoint,
            })),
            action: instance.lastAction
              ? {
                tool: instance.lastAction.tool,
                ref: instance.lastAction.ref,
                status: instance.lastAction.status,
                timestamp: instance.lastAction.timestamp,
              }
              : undefined,
            annotationPartial,
            warnings: warnings.length > 0 ? warnings : undefined,
          },
        }
      } finally {
        try {
          await instance.cdp.clearTemporaryOverlay()
        } catch {
          // ignore cleanup errors
        }
      }
    } finally {
      this.restoreOverlayAfterCapture(instance, suspendedOverlay)
    }
  }

  async screenshotRegion(id: string, target: BrowserScreenshotRegionTarget): Promise<BrowserScreenshotResult> {
    const instance = this.instances.get(id)
    if (!instance) throw new Error(`Browser instance not found: ${id}`)

    const hasCoords = [target.x, target.y, target.width, target.height].every((v) => typeof v === 'number')
    const hasRef = typeof target.ref === 'string' && target.ref.length > 0
    const hasSelector = typeof target.selector === 'string' && target.selector.length > 0

    const modeCount = [hasCoords, hasRef, hasSelector].filter(Boolean).length
    if (modeCount === 0) {
      throw new Error('Region screenshot requires either coordinates, ref, or selector')
    }
    if (modeCount > 1) {
      throw new Error('Region screenshot target is ambiguous. Provide only one of coordinates, ref, or selector')
    }

    const suspendedOverlay = this.suspendOverlayForCapture(instance)

    try {
      let box: { x: number; y: number; width: number; height: number }

      if (hasRef) {
        const geometry = await instance.cdp.getElementGeometry(String(target.ref))
        box = { ...geometry.box }
      } else if (hasSelector) {
        const geometry = await instance.cdp.getElementGeometryBySelector(String(target.selector))
        box = { ...geometry.box }
      } else {
        box = {
          x: Number(target.x),
          y: Number(target.y),
          width: Number(target.width),
          height: Number(target.height),
        }
      }

      const padding = Math.max(0, Number(target.padding ?? 0))
      box = {
        x: box.x - padding,
        y: box.y - padding,
        width: box.width + padding * 2,
        height: box.height + padding * 2,
      }

      const viewport = await instance.cdp.getViewportMetrics()

      const clippedX = Math.max(0, Math.floor(box.x))
      const clippedY = Math.max(0, Math.floor(box.y))
      const maxWidth = Math.max(0, Math.floor(viewport.width - clippedX))
      const maxHeight = Math.max(0, Math.floor(viewport.height - clippedY))
      const clippedWidth = Math.min(Math.max(1, Math.floor(box.width)), maxWidth)
      const clippedHeight = Math.min(Math.max(1, Math.floor(box.height)), maxHeight)

      if (maxWidth <= 0 || maxHeight <= 0 || clippedWidth <= 0 || clippedHeight <= 0) {
        throw new Error('Resolved screenshot region is outside the current viewport')
      }

      const captured = await this.capturePageWithRecovery(instance, {
        mode: 'region',
        errorPrefix: 'region screenshot',
        rect: {
          x: clippedX,
          y: clippedY,
          width: clippedWidth,
          height: clippedHeight,
        },
        dpr: viewport.dpr,
        format: target.format,
        jpegQuality: target.jpegQuality,
      })

      return {
        imageBuffer: captured.imageBuffer,
        imageFormat: captured.imageFormat,
        metadata: {
          mode: 'raw',
          viewport,
          region: {
            x: clippedX,
            y: clippedY,
            width: clippedWidth,
            height: clippedHeight,
          },
          targetMode: hasRef ? 'ref' : hasSelector ? 'selector' : 'coords',
          warnings: captured.warnings.length > 0 ? captured.warnings : undefined,
        },
      }
    } finally {
      this.restoreOverlayAfterCapture(instance, suspendedOverlay)
    }
  }

  /**
   * Review r1 m-5: the parking-window reveal rescue applies only where the
   * parking window is actually hidden — the non-offscreen (Windows / Linux)
   * sink. The macOS offscreen sink needs no rescue. Kept as a seam so the
   * rescue path stays testable on every platform.
   */
  private shouldRevealParkingWindowForCapture(): boolean {
    return !PARKING_WINDOW_OFFSCREEN
  }

  private async capturePageWithRecovery(
    instance: BrowserInstance,
    options: {
      mode: 'raw' | 'agent' | 'region'
      errorPrefix: 'screenshot' | 'region screenshot'
      rect?: { x: number; y: number; width: number; height: number }
      dpr?: number
      format?: 'png' | 'jpeg'
      jpegQuality?: number
    },
  ): Promise<{ imageBuffer: Buffer; imageFormat: 'png' | 'jpeg'; warnings: string[] }> {
    let rescueUsed = false
    let sawDisplaySurfaceUnavailable = false
    const warnings: string[] = []
    const imageOpts = { dpr: options.dpr, format: options.format, jpegQuality: options.jpegQuality }

    for (let attempt = 1; attempt <= SCREENSHOT_HIDDEN_CAPTURE_ATTEMPTS; attempt += 1) {
      let result: { buffer: Buffer; format: 'png' | 'jpeg' } | null = null
      try {
        result = await this.capturePageImage(instance, {
          rect: options.rect,
          useHiddenCaptureOptions: true,
          ...imageOpts,
        })
      } catch (error) {
        if (this.isDisplaySurfaceUnavailableError(error)) {
          sawDisplaySurfaceUnavailable = true
          mainLog.warn(
            `[browser-pane] ${options.errorPrefix} display surface unavailable instance=${instance.id} mode=${options.mode} attempt=${attempt}/${SCREENSHOT_HIDDEN_CAPTURE_ATTEMPTS} visible=${instance.isVisible}`,
            describeUrlForLog(instance.currentUrl),
          )
        } else {
          throw error
        }
      }

      if (result) {
        if (attempt > 1) {
          warnings.push(`Capture recovered after ${attempt} hidden attempt${attempt === 1 ? '' : 's'}.`)
        }
        return { imageBuffer: result.buffer, imageFormat: result.format, warnings }
      }

      mainLog.warn(
        `[browser-pane] ${options.errorPrefix} empty capture attempt instance=${instance.id} mode=${options.mode} attempt=${attempt}/${SCREENSHOT_HIDDEN_CAPTURE_ATTEMPTS} visible=${instance.isVisible} isLoading=${instance.isLoading}`,
        describeUrlForLog(instance.currentUrl),
      )

      if (attempt < SCREENSHOT_HIDDEN_CAPTURE_ATTEMPTS) {
        await this.waitForScreenshotReadiness(instance.id)
      }
    }

    const wasVisible = instance.isVisible
    // Review r1 m-5 + r3 m-c: an area tab's rescue target is the shared
    // parking window — only where the parking window is actually HIDDEN (the
    // non-offscreen Windows / Linux sink), only while the tab is PARKED (an
    // attached tab's view does not live on the parking window — revealing it
    // for such a tab is noise), and only when the tab is not visible. On the
    // macOS offscreen sink the window already sits revealed offscreen, so
    // there is nothing to reveal and the capture fallbacks above are the
    // intended path. Legacy instances keep rescuing their dedicated window.
    // The parking reveal is a sink-level rescue: the tab's isVisible (=
    // attached state for area tabs) stays untouched.
    const rescueWindow = instance.window
      ?? (this.isAreaTab(instance) && instance.hostMode === 'parked' && !wasVisible && this.shouldRevealParkingWindowForCapture()
        ? this.parkingWindow
        : null)

    if (rescueWindow && !rescueWindow.isDestroyed()) {
      const rescueTargetsInstanceWindow = rescueWindow === instance.window
      let parkingRevealTaken = false
      try {
        // Review r2 N-7: the parking window is SHARED — the reveal is counted
        // and the window hides only when the last concurrent rescue finishes;
        // a first-finisher must not hide it under a second capture. Note: on
        // non-offscreen platforms the parking window is created without
        // coordinates, so the rescue reveal surfaces it centered — position
        // TBD is on U7's Windows/Linux smoke list.
        const needsReveal = rescueTargetsInstanceWindow ? !wasVisible : this.parkingRescueReveals === 0
        if (needsReveal) {
          if (rescueWindow.isMinimized()) {
            rescueWindow.restore()
          }
          rescueWindow.showInactive()
          if (rescueTargetsInstanceWindow) {
            instance.isVisible = true
            this.emitStateChange(instance)
          }
          rescueUsed = true
        }
        if (!rescueTargetsInstanceWindow) {
          this.parkingRescueReveals += 1
          parkingRevealTaken = true
        }
        if (needsReveal || !rescueTargetsInstanceWindow) {
          // Review r3 m-b: a piggybacking rescue (someone else already
          // revealed the shared window) must STILL wait for the paint delay
          // and readiness — capturing in the same tick as showInactive()
          // reliably hits "display surface not available".
          await this.sleep(SCREENSHOT_RESCUE_PAINT_DELAY_MS)
          await this.waitForScreenshotReadiness(instance.id)
        }

        let rescueResult: { buffer: Buffer; format: 'png' | 'jpeg' } | null = null
        try {
          rescueResult = await this.capturePageImage(instance, {
            rect: options.rect,
            useHiddenCaptureOptions: false,
            ...imageOpts,
          })
        } catch (error) {
          if (this.isDisplaySurfaceUnavailableError(error)) {
            sawDisplaySurfaceUnavailable = true
            mainLog.warn(
              `[browser-pane] ${options.errorPrefix} display surface unavailable during rescue instance=${instance.id} mode=${options.mode} visible=${instance.isVisible}`,
              describeUrlForLog(instance.currentUrl),
            )
          } else {
            throw error
          }
        }

        if (rescueResult) {
          if (rescueUsed) {
            warnings.push('Capture required temporary inactive reveal for rendering; browser visibility was restored immediately.')
          }
          return { imageBuffer: rescueResult.buffer, imageFormat: rescueResult.format, warnings }
        }
      } finally {
        if (parkingRevealTaken) {
          this.parkingRescueReveals = Math.max(0, this.parkingRescueReveals - 1)
          if (this.parkingRescueReveals === 0 && !rescueWindow.isDestroyed()) {
            rescueWindow.hide()
          }
        } else if (!wasVisible && rescueTargetsInstanceWindow && !rescueWindow.isDestroyed()) {
          rescueWindow.hide()
          instance.isVisible = false
          this.emitStateChange(instance)
        }
      }
    }

    mainLog.warn(
      `[browser-pane] ${options.errorPrefix} capture failed after recovery instance=${instance.id} mode=${options.mode} visible=${instance.isVisible} isLoading=${instance.isLoading} rescueUsed=${rescueUsed}`,
      describeUrlForLog(instance.currentUrl),
    )

    if (sawDisplaySurfaceUnavailable) {
      throw new Error(
        `Failed to capture ${options.errorPrefix}: current display surface is unavailable. `
        + `Try focusing the browser window first ("focus ${instance.id}" or "open --foreground") and retry.`
      )
    }

    throw new Error(`Failed to capture ${options.errorPrefix}: empty image buffer`)
  }

  private isDisplaySurfaceUnavailableError(error: unknown): boolean {
    if (!(error instanceof Error)) return false
    return error.message.toLowerCase().includes('current display surface not available for capture')
  }

  private async capturePageImage(
    instance: BrowserInstance,
    options: {
      rect?: { x: number; y: number; width: number; height: number }
      useHiddenCaptureOptions: boolean
      dpr?: number
      format?: 'png' | 'jpeg'
      jpegQuality?: number
    },
  ): Promise<{ buffer: Buffer; format: 'png' | 'jpeg' } | null> {
    const captureOpts = options.useHiddenCaptureOptions
      ? { stayHidden: true, stayAwake: true }
      : undefined

    let image = options.rect
      ? await instance.pageView.webContents.capturePage(options.rect, captureOpts)
      : await instance.pageView.webContents.capturePage(undefined, captureOpts)

    if (image.isEmpty()) {
      return null
    }

    // Downscale from device pixels to CSS pixels so screenshot coordinates
    // match click-at viewport coordinates (uses Skia Lanczos via 'best')
    const dpr = options.dpr ?? 1
    if (dpr > 1) {
      const size = image.getSize()
      image = image.resize({
        width: Math.round(size.width / dpr),
        height: Math.round(size.height / dpr),
        quality: 'best',
      })
    }

    const fmt = options.format ?? 'png'
    const encoded = fmt === 'jpeg'
      ? image.toJPEG(options.jpegQuality ?? 80)
      : image.toPNG()

    if (!encoded || encoded.length === 0) {
      return null
    }

    return { buffer: encoded, format: fmt }
  }

  private async waitForScreenshotReadiness(instanceId: string): Promise<void> {
    try {
      await this.waitFor(instanceId, {
        kind: 'network-idle',
        timeoutMs: SCREENSHOT_NETWORK_IDLE_TIMEOUT_MS,
        idleMs: SCREENSHOT_NETWORK_IDLE_MS,
      })
    } catch {
      // network-idle can fail on continuously active pages; still proceed after bounded delay
    }

    await this.sleep(SCREENSHOT_RETRY_DELAY_MS)
  }

  getConsoleLogs(id: string, options?: BrowserConsoleOptions): BrowserConsoleEntry[] {
    const instance = this.requireAliveInstance(id)

    const level = options?.level ?? 'all'
    const limit = Math.max(1, Math.min(500, Number(options?.limit ?? 50)))

    const filtered = level === 'all'
      ? instance.consoleLogs
      : instance.consoleLogs.filter((entry) => entry.level === level)

    return filtered.slice(-limit)
  }

  getNetworkLogs(id: string, options?: BrowserNetworkOptions): BrowserNetworkEntry[] {
    const instance = this.requireAliveInstance(id)

    const statusFilter = options?.status ?? 'all'
    const limit = Math.max(1, Math.min(500, Number(options?.limit ?? 50)))
    const method = options?.method?.toUpperCase()
    const resourceType = options?.resourceType?.toLowerCase()

    const filtered = instance.networkLogs.filter((entry) => {
      if (method && entry.method !== method) return false
      if (resourceType && entry.resourceType.toLowerCase() !== resourceType) return false

      if (statusFilter === 'all') return true
      if (statusFilter === 'failed') return !entry.ok
      if (statusFilter === '2xx') return entry.status >= 200 && entry.status < 300
      if (statusFilter === '3xx') return entry.status >= 300 && entry.status < 400
      if (statusFilter === '4xx') return entry.status >= 400 && entry.status < 500
      if (statusFilter === '5xx') return entry.status >= 500 && entry.status < 600
      return true
    })

    return filtered.slice(-limit)
  }

  async waitFor(id: string, args: BrowserWaitArgs): Promise<BrowserWaitResult> {
    const instance = this.requireAliveInstance(id)

    const timeoutMs = Math.max(100, args.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS)
    const pollMs = Math.max(25, args.pollMs ?? DEFAULT_WAIT_POLL_MS)
    const idleMs = Math.max(100, args.idleMs ?? 700)
    const started = Date.now()

    const until = async (predicate: () => Promise<boolean>, detail: string): Promise<BrowserWaitResult> => {
      const controller = new AbortController()
      const waits = this.pendingWaits.get(instance) ?? new Set<AbortController>()
      waits.add(controller)
      this.pendingWaits.set(instance, waits)
      const timedOut = () => new Error(`Wait timed out after ${timeoutMs}ms (${args.kind})`)
      let active = true
      let pollTimer: ReturnType<typeof setTimeout> | undefined
      let wakePoll: (() => void) | undefined
      let onAbort!: () => void
      const terminal = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(controller.signal.reason)
        controller.signal.addEventListener('abort', onAbort, { once: true })
      })
      // Electron can leave executeJavaScript pending when its guest disappears.
      // The deadline must cover that await, rather than only the next poll.
      const deadline = setTimeout(() => controller.abort(timedOut()), timeoutMs)
      const assertWaiting = () => {
        controller.signal.throwIfAborted()
        if (!active) throw new Error('Browser wait already ended')
        // POO-265 decision A: alive = page webContents alive (window state is
        // irrelevant — area tabs have none).
        if (this.instances.get(id) !== instance || !this.isInstanceAlive(instance)) {
          throw new Error(`Browser window was closed (instance: ${id})`)
        }
        if (Date.now() - started >= timeoutMs) throw timedOut()
      }
      const poll = async (): Promise<BrowserWaitResult> => {
        while (true) {
          assertWaiting()
          const matched = await predicate()
          assertWaiting()
          if (matched) {
            return { ok: true, kind: args.kind, elapsedMs: Date.now() - started, detail }
          }
          await new Promise<void>(resolve => {
            wakePoll = resolve
            pollTimer = setTimeout(() => { pollTimer = undefined; wakePoll = undefined; resolve() }, Math.min(pollMs, timeoutMs - (Date.now() - started)))
          })
        }
      }
      try { return await Promise.race([poll(), terminal]) }
      finally {
        active = false
        clearTimeout(deadline)
        if (pollTimer) clearTimeout(pollTimer)
        wakePoll?.()
        controller.signal.removeEventListener('abort', onAbort)
        waits.delete(controller)
        if (!waits.size && this.pendingWaits.get(instance) === waits) this.pendingWaits.delete(instance)
      }
    }

    if (args.kind === 'selector') {
      const selector = args.value?.trim()
      if (!selector) throw new Error('browser_wait selector requires value')
      return until(async () => {
        const exists = await instance.pageView.webContents.executeJavaScript(
          `Boolean(document.querySelector(${JSON.stringify(selector)}))`
        )
        return Boolean(exists)
      }, `selector matched: ${selector}`)
    }

    if (args.kind === 'text') {
      const text = args.value?.trim()
      if (!text) throw new Error('browser_wait text requires value')
      return until(async () => {
        const found = await instance.pageView.webContents.executeJavaScript(
          `document.body && document.body.innerText && document.body.innerText.includes(${JSON.stringify(text)})`
        )
        return Boolean(found)
      }, `text found: ${text}`)
    }

    if (args.kind === 'url') {
      const needle = args.value?.trim()
      if (!needle) throw new Error('browser_wait url requires value')
      return until(async () => {
        return instance.currentUrl.includes(needle)
      }, `url matched: ${needle}`)
    }

    if (args.kind === 'network-idle') {
      const wcId = instance.pageView.webContents.id
      return until(async () => {
        const inflight = this.inFlightRequestsByWebContentsId.get(wcId) ?? 0
        const last = this.lastNetworkActivityByWebContentsId.get(wcId) ?? started
        return inflight === 0 && (Date.now() - last) >= idleMs
      }, `network idle for ${idleMs}ms`)
    }

    throw new Error(`Unknown wait kind: ${args.kind}`)
  }

  async sendKey(id: string, args: BrowserKeyArgs): Promise<void> {
    const instance = this.requireAliveInstance(id)

    await instance.cdp.beforeActionInput()
    const key = args.key?.trim()
    if (!key) throw new Error('browser_key requires key')

    const modifiers = (args.modifiers ?? []) as Array<'shift' | 'control' | 'alt' | 'meta'>

    instance.pageView.webContents.sendInputEvent({
      type: 'keyDown',
      keyCode: key,
      modifiers,
    } as any)
    instance.pageView.webContents.sendInputEvent({
      type: 'keyUp',
      keyCode: key,
      modifiers,
    } as any)
  }

  async getDownloads(id: string, options?: BrowserDownloadOptions): Promise<BrowserDownloadEntry[]> {
    const instance = this.requireAliveInstance(id)

    const action = options?.action ?? 'list'
    const limit = Math.max(1, Math.min(200, Number(options?.limit ?? 20)))

    if (action === 'wait') {
      const timeoutMs = Math.max(100, Number(options?.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS))
      const started = Date.now()
      while (Date.now() - started <= timeoutMs) {
        const hasTerminal = instance.downloads.some((d) => d.state === 'completed' || d.state === 'interrupted' || d.state === 'cancelled')
        if (hasTerminal) break
        await this.sleep(100)
      }
    }

    return instance.downloads.slice(-limit)
  }

  // validateUploadFilePath removed — uses shared validateFilePath from @polo-ai/server-core/handlers

  /**
   * POO-400: the upload path validation extracted from {@link uploadFile} so
   * the authorized `upload` dispatch (executeAuthorizedAction) runs the SAME
   * workspace whitelist and sensitive-file refusal. POO-404 rule 13 (承接于
   * POO-477): the BROWSER UPLOAD scenario additionally allows the OS temp
   * directory — session attachments live under it, and the shared validator
   * judges the file's REAL path against the RAW tmpdir spelling, which on
   * macOS (/var/folders/… → /private/var/…) refused every real temp file as
   * outside allowed directories. POO-477 review P2-3: the temp allowance is
   * NARROWED to Polo's own staging prefixes afterwards — the shared
   * validator's base set (and its verdict for home/workspace paths) stays
   * untouched, but a temp-resident real path outside
   * {@link BROWSER_UPLOAD_TMP_STAGING_PREFIXES} refuses with the shared
   * wording. Scoped to this scenario on purpose: the shared validator and
   * every other caller stay untouched.
   */
  private async resolveUploadPaths(filePaths: string[]): Promise<string[]> {
    const safePaths: string[] = []
    for (const p of filePaths) {
      const workspaceId = this.resolveLaunchWorkspaceId()
      const safePath = await validateFilePath(p, browserUploadAllowedDirs(workspaceId))
      if (outsideBrowserUploadTmpStaging(safePath)) throw new Error('Access denied: file path is outside allowed directories')
      if (!existsSync(safePath)) throw new Error(`File not found: ${p}`)
      safePaths.push(safePath)
    }
    return safePaths
  }

  async uploadFile(id: string, ref: string, filePaths: string[]): Promise<ElementGeometry> {
    const instance = this.requireAliveInstance(id)

    const safePaths = await this.resolveUploadPaths(filePaths)

    return instance.cdp.setFileInputFiles(ref, safePaths)
  }

  windowResize(id: string, width: number, height: number): { width: number; height: number } {
    const instance = this.requireAliveInstance(id)

    const requestedViewportWidth = Math.max(320, Math.floor(width))
    const requestedViewportHeight = Math.max(240, Math.floor(height))

    if (instance.window) {
      instance.window.setContentSize(requestedViewportWidth, requestedViewportHeight + TOOLBAR_HEIGHT)

      this.layoutAllViews(instance)

      // Return effective viewport dimensions after OS/window min-size constraints are applied.
      const [appliedContentWidth, appliedContentHeight] = instance.window.getContentSize()
      return {
        width: Math.max(0, Math.floor(appliedContentWidth)),
        height: Math.max(0, Math.floor(appliedContentHeight - TOOLBAR_HEIGHT)),
      }
    }

    // POO-265 U1a: area tabs have no window. Review r1 M-2: record the
    // requested viewport on the instance, but apply it ONLY while parked — an
    // attached tab's view is owned by its sidebar container (a {0,0,…} bound
    // here would cover the workbench, and building a parking window for an
    // attached tab is wrong). The recorded size is what re-parking restores.
    instance.requestedViewportSize = { width: requestedViewportWidth, height: requestedViewportHeight }
    if (instance.hostMode !== 'parked') {
      return { width: requestedViewportWidth, height: requestedViewportHeight }
    }
    // Per the P1 probe the parked viewport is resized via the view's bounds on
    // the parking sink — NEVER via Emulation.setDeviceMetricsOverride
    // (SIGSEGV on a never-navigated view).
    if (this.tabSink === 'parking-window') this.ensureParkingWindow(instance)
    instance.pageView.setAutoResize({ width: false, height: false })
    this.setPageBounds(instance, { x: 0, y: 0, width: requestedViewportWidth, height: requestedViewportHeight })
    return { width: requestedViewportWidth, height: requestedViewportHeight }
  }

  async evaluate(id: string, expression: string): Promise<unknown> {
    const instance = this.requireAliveInstance(id)
    // POO-378 rule 14: CDP Runtime.evaluate so page-thrown errors come back
    // with their original text ([BROWSER_PAGE_ERROR]) instead of Electron's
    // generic "Script failed to execute" message.
    return instance.cdp.evaluateExpression(expression)
  }

  /** POO-478: read-only visible text (whole page or one snapshot ref) for the
   *  `read` command. Pure passthrough — the read-only guarantees live in the
   *  CDP probe (innerText getter, no input dispatch), and unlike `evaluate`
   *  this channel needs no remote gate: it reads, it never executes. */
  async readText(id: string, ref?: string): Promise<import('@polo-ai/shared/agent/browser-tools').BrowserReadTextResult> {
    const instance = this.requireAliveInstance(id)
    return instance.cdp.readText(ref)
  }

  async detectSecurityChallenge(id: string): Promise<{ detected: boolean; provider: string; signals: string[] }> {
    const instance = this.instances.get(id)
    if (!instance || !this.isInstanceAlive(instance)) return { detected: false, provider: 'none', signals: [] }

    const signals: string[] = []
    const title = instance.title || ''
    const url = instance.currentUrl || ''

    // Title-based detection
    if (/^Just a moment/i.test(title)) {
      signals.push('title:just-a-moment')
    }

    // URL-based detection
    if (url.includes('/cdn-cgi/challenge-platform/')) {
      signals.push('url:cdn-cgi-challenge')
    }

    // DOM-based detection via JS evaluation
    try {
      const domSignals = await instance.pageView.webContents.executeJavaScript(`(() => {
        const signals = [];
        const bodyText = (document.body?.innerText || '').slice(0, 2000);
        if (/Verify you are human/i.test(bodyText)) signals.push('text:verify-human');
        if (/Checking (if the site connection is secure|your browser)/i.test(bodyText)) signals.push('text:checking-browser');
        if (/Performing security verification/i.test(bodyText)) signals.push('text:security-verification');
        if (document.querySelector('#challenge-form')) signals.push('dom:challenge-form');
        if (document.querySelector('#turnstile-wrapper')) signals.push('dom:turnstile-wrapper');
        if (document.querySelector('.cf-turnstile')) signals.push('dom:cf-turnstile');
        if (document.querySelector('iframe[src*="challenges.cloudflare.com"]')) signals.push('dom:cf-challenge-iframe');
        return signals;
      })()`) as string[]

      if (Array.isArray(domSignals)) {
        signals.push(...domSignals)
      }
    } catch {
      // JS evaluation can fail if page is in a weird state — don't block on it
    }

    try {
      const snapshot = await instance.cdp.getAccessibilitySnapshot()
      const actionableRoles = new Set([
        'button', 'link', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'switch',
        'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'option', 'slider', 'spinbutton', 'listbox',
      ])
      const actionableCount = snapshot.nodes.filter((node) => {
        const role = (node.role || '').toLowerCase()
        return actionableRoles.has(role) && !node.disabled
      }).length

      if (snapshot.nodes.length > 0 && actionableCount <= 2) {
        signals.push(`ax:near-empty(${actionableCount}/${snapshot.nodes.length})`)
      }
    } catch {
      // AX snapshot can fail transiently during navigation; ignore
    }

    // A small ordinary page is not a human-verification challenge. Keep AX sparsity
    // as a diagnostic, but require a title, URL or DOM challenge signal.
    const detected = signals.some(signal => !signal.startsWith('ax:'))
    const isCloudflare = signals.some(s =>
      s.includes('cf-') || s.includes('challenge') || s.includes('turnstile') || s === 'title:just-a-moment'
    )
    const provider = detected ? (isCloudflare ? 'cloudflare' : 'unknown') : 'none'

    if (detected) {
      mainLog.info(`[browser-pane] security challenge detected id=${id} provider=${provider} signals=[${signals.join(', ')}]`)
    }

    return { detected, provider, signals }
  }

  async scroll(id: string, direction: 'up' | 'down' | 'left' | 'right', amount = 500): Promise<void> {
    const instance = this.requireAliveInstance(id)

    const deltaX = direction === 'left' ? -amount : direction === 'right' ? amount : 0
    const deltaY = direction === 'up' ? -amount : direction === 'down' ? amount : 0

    await instance.pageView.webContents.executeJavaScript(`window.scrollBy(${deltaX}, ${deltaY})`)
  }

  bindSession(id: string, sessionId: string, options?: { workspaceId?: string | null }): void {
    const instance = this.instances.get(id)
    if (!instance) return
    // U1b r1 fix (review #1): AREA tabs must keep their area bookkeeping on a
    // re-bind — AGENT tabs go through bindAreaTab (owner fields, area key and
    // session → area index move together); USER tabs are never session-owned
    // and are refused with the same coded error the capability path uses.
    if (this.isAreaTab(instance)) {
      if (instance.role !== 'agent') {
        throw new CodedError('BROWSER_INSTANCE_NOT_OWNED',
          `Browser instance "${id}" is not owned by this session.`)
      }
      this.bindAreaTab(id, sessionId, options)
      return
    }
    instance.boundSessionId = sessionId
    instance.ownerType = 'session'
    instance.ownerSessionId = sessionId
    // Adopt the new binder's workspace. Manual windows being reused for a
    // session start carrying that session's workspace so the receiving
    // workspace's UI sees them and others don't.
    if (options?.workspaceId !== undefined) {
      instance.workspaceId = options.workspaceId
    }
    this.emitStateChange(instance)
  }

  unbindSession(id: string): void {
    const instance = this.instances.get(id)
    if (instance) {
      instance.boundSessionId = null
      instance.ownerType = 'manual'
      // Preserve ownerSessionId as last-known owner for lifecycle targeting.
      this.emitStateChange(instance)
    }
  }

  /** Unbind all instances bound to the given session (non-destructive — window stays alive and reusable). */
  unbindAllForSession(sessionId: string): void {
    for (const instance of this.instances.values()) {
      if (instance.boundSessionId === sessionId) {
        instance.boundSessionId = null
        instance.ownerType = 'manual'
        // Keep ownerSessionId for post-turn lifecycle commands like `close` and `hide`.
        instance.ownerSessionId = instance.ownerSessionId ?? sessionId
        this.emitStateChange(instance)
        mainLog.info(`[browser-pane] Unbound instance ${instance.id} from session ${sessionId} (owner retained: ${instance.ownerSessionId ?? 'none'})`)
      }
    }
  }

  getBoundForSession(sessionId: string): string | null {
    for (const instance of this.instances.values()) {
      if (instance.ownerType === 'session' && instance.ownerSessionId === sessionId) {
        if (!this.isInstanceAlive(instance)) {
          this.cleanupDestroyedInstance(instance, `getBoundForSession(${sessionId})`)
          continue
        }
        return instance.id
      }
    }
    return null
  }

  /**
   * Pick an unbound window that the caller's workspace is allowed to adopt.
   *
   * Why workspace filtering matters: when a session ends, its window stays
   * alive and becomes `ownerType='manual'` so the next turn of the **same**
   * session can re-bind it. But the window keeps its original `workspaceId`.
   * Without filtering, a session in workspace B would grab a window left
   * behind by workspace A — moving the window across workspaces, which is
   * exactly the leak this whole workspace-isolation work is fixing.
   *
   * Rule: adoption is allowed if the unbound window has `workspaceId === null`
   * (truly user-opened, no workspace context) OR matches the caller's
   * `workspaceId`. Same-workspace reuse covers the legitimate "turn ended,
   * next turn re-binds" case as well as any future turn of any session in
   * that workspace.
   */
  private findReusableUnboundInstance(workspaceId: string | null): BrowserInstance | null {
    const candidates = Array.from(this.instances.values()).filter(
      (i) =>
        i.boundSessionId === null &&
        i.ownerType === 'manual' &&
        // U1b decision B: the legacy reuse pool is ROLE-LESS instances only —
        // area tabs (agent or user) are never adopted here. This is also the
        // guard that keeps USER tabs (ownerType='manual', unbound) from being
        // bound to a session through this path.
        i.role === undefined &&
        (i.workspaceId === null || i.workspaceId === workspaceId),
    )
    if (candidates.length === 0) return null

    // Prefer visible windows first, then fall back to first available.
    return candidates.find((i) => i.isVisible) ?? candidates[0]
  }

  createForSession(
    sessionId: string,
    options?: { show?: boolean; presentIfActive?: boolean; allowReuseManual?: boolean; workspaceId?: string | null },
  ): string {
    const workspaceId = options?.workspaceId ?? null

    // U1b decision B step 1: an AGENT area tab already bound to this session —
    // the session's own assistant tab, preferred over everything else.
    const boundAreaTab = this.findBoundAgentAreaTab(sessionId, workspaceId)
    if (boundAreaTab) {
      // Already bound — adopt the caller's workspace when they provided one
      // and the existing instance was bound before we knew about its
      // workspace. U1b r1 fix (review #1): adoption runs through
      // setAreaTabWorkspace so the area key and the session → area index
      // move with the stamp.
      // U1b r2 fix (review #3): an area tab never adopts NULL. An explicit
      // null (handlers/browser.ts with a workspace-less ctx) would move the
      // tab OFF its area — workspace null, area key `:s`, index under '',
      // teardown reporting (null, s) and missing the (L, s) area. Same
      // preservation rule as a workspace-less caller.
      if (options?.workspaceId != null) {
        this.setAreaTabWorkspace(boundAreaTab, options.workspaceId)
      }
      if (options?.show) {
        this.focus(boundAreaTab.id)
      } else if (options?.presentIfActive) {
        this.requestAutomaticPresentation(boundAreaTab)
      }
      return boundAreaTab.id
    }

    // U1b decision B step 2: an UNBOUND agent area tab created for this
    // session's area — rebind it (this is the cross-turn reuse path: the
    // turn-end unbind leaves the tab in exactly this shape).
    const rebindableAreaTab = this.findRebindableAgentAreaTab(sessionId, workspaceId)
    if (rebindableAreaTab) {
      // U1b r1 fix (review #4): pass the caller's workspace through verbatim —
      // `undefined` keeps the tab's own workspace, matching step 1's
      // `!== undefined` guard. Normalizing to `null` here would strip a
      // workspace-less caller's tab of its workspace (empty area key, index
      // moved to the empty key, teardown reported (null, s)).
      this.bindAreaTab(rebindableAreaTab.id, sessionId, { workspaceId: options?.workspaceId })
      if (options?.show) {
        this.focus(rebindableAreaTab.id)
      } else if (options?.presentIfActive) {
        this.requestAutomaticPresentation(rebindableAreaTab)
      }
      mainLog.info(`[browser-pane] Rebound agent area tab ${rebindableAreaTab.id} for session ${sessionId} (workspace=${workspaceId ?? 'none'})`)
      return rebindableAreaTab.id
    }

    // U1b decision B step 3: LEGACY instances only. `getBoundForSession` also
    // matches bound agent area tabs — those were step 1's business and a tab
    // it rejected (different area) must not leak through here, so area tabs
    // are skipped: the legacy reuse pool is role-less instances only.
    const existing = this.getBoundForSession(sessionId)
    const existingInstance = existing ? this.instances.get(existing) : undefined
    if (existing && existingInstance && !this.isAreaTab(existingInstance)) {
      // Already bound — adopt the workspace if the caller provided one and the
      // existing instance was bound before we knew about its workspace.
      if (options?.workspaceId !== undefined) {
        existingInstance.workspaceId = options.workspaceId
      }
      if (options?.show) {
        this.focus(existing)
      } else if (options?.presentIfActive) {
        this.requestAutomaticPresentation(existingInstance)
      }
      return existing
    }

    // Reuse an unbound/manual window before creating a new one — local
    // sessions only. Remote agents must always get a fresh window so they
    // can never hijack a window the user opened manually.
    const allowReuseManual = options?.allowReuseManual ?? false
    if (allowReuseManual) {
      const reusable = this.findReusableUnboundInstance(workspaceId)
      if (reusable) {
        this.bindSession(reusable.id, sessionId, { workspaceId })
        if (options?.show) {
          this.focus(reusable.id)
        }
        mainLog.info(`[browser-pane] Reused unbound instance ${reusable.id} for session ${sessionId} (workspace=${workspaceId ?? 'none'})`)
        return reusable.id
      }
    }

    // U1b decision B step 4 / POO-265 U2 (main-session ruling on U1b
    // deviation 1): the transitional `sessionHasAreaContext` gate is GONE —
    // a missing assistant tab is now unconditionally created as an agent
    // AREA tab (Plan decision B, line「新建助手标签页」). The legacy chain
    // below is reachable only via `create()` / playground manual instances
    // (decision M) and the `allowReuseManual` reuse above.
    const areaTabId = this.createAreaTab({ role: 'agent', workspaceId, ownerSessionId: sessionId, kind: 'web' })
    this.bindAreaTab(areaTabId, sessionId, { workspaceId })
    const areaTab = this.instances.get(areaTabId)
    if (options?.show) {
      this.focus(areaTabId)
    } else if (options?.presentIfActive && areaTab) {
      this.requestAutomaticPresentation(areaTab)
    }
    mainLog.info(`[browser-pane] Created agent area tab ${areaTabId} for session ${sessionId} (workspace=${workspaceId ?? 'none'})`)
    return areaTabId
  }

  /**
   * U1b decision B step 1: the agent area tab bound to `sessionId`. When the
   * caller names a workspace, tabs of that exact area win; tabs of other
   * areas are never returned (a same-id session in another workspace is a
   * different session — decision B).
   */
  private findBoundAgentAreaTab(sessionId: string, workspaceId: string | null): BrowserInstance | null {
    let compatible: BrowserInstance | null = null
    for (const instance of this.instances.values()) {
      if (instance.role !== 'agent' || instance.boundSessionId !== sessionId) continue
      if (!this.isInstanceAlive(instance)) {
        this.cleanupDestroyedInstance(instance, `findBoundAgentAreaTab(${sessionId})`)
        continue
      }
      switch (this.areaCompatibility(instance, workspaceId, sessionId)) {
        case 'exact':
          return instance
        case 'compatible':
          compatible ??= instance
          break
      }
    }
    return compatible
  }

  /**
   * U1b decision B step 2: an unbound agent area tab created for this
   * session (its owner session key matches, including the remote owner-key
   * spelling). Same-area discipline as {@link findBoundAgentAreaTab}.
   */
  private findRebindableAgentAreaTab(sessionId: string, workspaceId: string | null): BrowserInstance | null {
    let compatible: BrowserInstance | null = null
    for (const instance of this.instances.values()) {
      if (instance.role !== 'agent' || instance.boundSessionId !== null) continue
      if (instance.ownerSessionId !== sessionId) continue
      if (!this.isInstanceAlive(instance)) {
        this.cleanupDestroyedInstance(instance, `findRebindableAgentAreaTab(${sessionId})`)
        continue
      }
      switch (this.areaCompatibility(instance, workspaceId, sessionId)) {
        case 'exact':
          return instance
        case 'compatible':
          compatible ??= instance
          break
      }
    }
    return compatible
  }

  /**
   * Whether `instance` belongs to the caller's area context.
   *  - no caller workspace → indistinguishable, compatible;
   *  - exact workspace match → exact;
   *  - remote owner key whose embedded workspace is the caller's remote
   *    workspace id (the tab carries the local mirror id `L`, the caller the
   *    remote id `R` — decision B) → compatible;
   *  - unplaced tab (workspace null) → compatible;
   *  - anything else → none.
   */
  private areaCompatibility(instance: BrowserInstance, workspaceId: string | null, sessionId: string): 'exact' | 'compatible' | 'none' {
    if (workspaceId === null) return 'compatible'
    if (instance.workspaceId === workspaceId) return 'exact'
    if (instance.workspaceId === null) return 'compatible'
    const remote = this.parseOwnerKey(sessionId)
    if (remote && remote.workspaceId === workspaceId) return 'compatible'
    return 'none'
  }

  focusBoundForSession(sessionId: string, options?: { workspaceId?: string | null }): string {
    const id = this.createForSession(sessionId, { show: true, workspaceId: options?.workspaceId })
    this.focus(id)
    return id
  }

  getOrCreateForSession(sessionId: string, options?: { workspaceId?: string | null }): string {
    return this.createForSession(sessionId, { show: false, workspaceId: options?.workspaceId })
  }

  getBoundInstanceId(sessionId: string): string | null {
    for (const [id, instance] of this.instances) {
      if (instance.boundSessionId === sessionId) {
        if (!this.isInstanceAlive(instance)) {
          this.cleanupDestroyedInstance(instance, `getBoundInstanceId(${sessionId})`)
          continue
        }
        return id
      }
    }
    return null
  }

  destroyForSession(sessionId: string): void {
    // U1b decision B: resolve the affected area keys BEFORE destroying — the
    // callback carries the COMPOUND key halves (workspace id, bare session id)
    // so the subscriber can never merge another workspace's same-id area into
    // this session's teardown. Primary source: the area tabs actually bound to
    // the session. Fallback (nothing bound — e.g. the area held only user tabs
    // or already-unbound agent tabs): the session → area index.
    //
    // POO-265 U1b r1 follow-up (main-session ruling): deliberately NOT a
    // union with the index. A union would also report — and via the U2
    // subscriber tear down — ANOTHER workspace's same-id area, including its
    // user tabs, whenever the session id collides across workspaces. That is
    // exactly the cross-workspace merge Plan decision B forbids (「只按裸会话
    // id 查会把另一个工作区里同 id 的区域一起删掉」).
    //
    // r2 review #1: a SINGLE workspace key only holds for LOCALLY-run
    // sessions (bare id everywhere). A REMOTELY-run session (capability
    // path) legitimately spans two keys: its assistant tab is born with the
    // remote workspace id `R` (SessionManager passes `session.workspace.id`
    // through the capability create), while the user tabs U2 opens in the
    // local mirror carry `L` — the index reads `s → {R:1, L:1}`. While the
    // assistant tab is still bound, the primary source therefore emits only
    // `(R, s)`; teardown correctness rests on the SUBSCRIBER (U2's
    // `handleSessionDestroyed` → `resolveAreaIds`), which normalizes `R`
    // back to the local mirror `L` before clearing the area. The fallback
    // index read happens before the destroy loop below, because dying tabs
    // unregister themselves.
    const bareSessionId = this.stripOwnerKeyPrefix(sessionId)
    const affectedAreas = new Map<string, string | null>()
    for (const instance of this.instances.values()) {
      if (instance.boundSessionId === sessionId && this.isAreaTab(instance)) {
        const ws = instance.workspaceId ?? null
        affectedAreas.set(ws ?? '', ws)
      }
    }
    if (affectedAreas.size === 0) {
      const byWorkspace = this.areaTabsBySession.get(bareSessionId)
      if (byWorkspace) {
        for (const wsKey of byWorkspace.keys()) {
          affectedAreas.set(wsKey, wsKey === '' ? null : wsKey)
        }
      }
    }

    for (const [id, instance] of this.instances) {
      if (instance.boundSessionId === sessionId) {
        this.destroyInstance(id)
      }
    }

    for (const [wsKey, workspaceId] of affectedAreas) {
      try {
        this.sessionDestroyedCallback?.(workspaceId, bareSessionId)
      } catch (error) {
        mainLog.warn(`[browser-pane] onSessionDestroyed callback failed (workspace=${workspaceId ?? 'none'} session=${bareSessionId}): ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  async clearVisualsForSession(sessionId: string): Promise<void> {
    for (const instance of this.instances.values()) {
      if (instance.boundSessionId === sessionId) {
        instance.agentControl = null
        this.applyAgentControlLock(instance, false)
        this.updateNativeOverlayState(instance)
        this.emitStateChange(instance)
      }
    }
  }

  private getAgentControlLabel(agentControl: Pick<AgentControlState, 'displayName' | 'intent'> | null | undefined): string {
    if (agentControl?.intent) {
      return `${agentControl.displayName ?? 'Agent'} — ${agentControl.intent}`
    }

    // POO-265 U3b: the English fallback moved into the locale files so the
    // chip follows the app language like the rest of the capsule.
    return agentControl?.displayName ?? i18n.t('browserArea.overlay.agentWorking')
  }

  /**
   * POO-265 U3b (Spec D8): does this instance's agent control currently want
   * the page input lock? Only while the assistant is actually operating
   * (`mode === 'none'`) — a taken-over or stopped page is unlocked again (the
   * user interacts with it; the shield stops blocking clicks).
   */
  private agentControlWantsInputLock(instance: BrowserInstance): boolean {
    const control = instance.agentControl
    return !!control?.active && (control.mode ?? 'none') === 'none'
  }

  private reapplyAgentControlVisual(instance: BrowserInstance): void {
    this.applyAgentControlLock(instance, this.agentControlWantsInputLock(instance))
    this.updateNativeOverlayState(instance)
  }

  /** Resolve the app's current accent color as a concrete CSS value (not a var reference). */
  private getResolvedAccentColor(): string {
    const isDark = nativeTheme.shouldUseDarkColors
    const userTheme = loadAppTheme()
    const accent = isDark
      ? (userTheme?.dark?.accent ?? userTheme?.accent ?? DEFAULT_THEME.dark!.accent!)
      : (userTheme?.accent ?? DEFAULT_THEME.accent!)
    return accent
  }

  /**
   * POO-265 decision A / U3b: is an area tab currently MOUNTED on an embed
   * host? The overlay shows only while the tab is attached — parked (or
   * yielding to window DOM) tabs hide their capsule.
   */
  private isAreaTabMounted(instance: BrowserInstance): boolean {
    return instance.hostMode === 'embedded' && instance.embeddedViewsAttached && !instance.embedOccluded
  }

  /**
   * POO-265 U3b (Spec D8): lazily allocate the native overlay view for an
   * ASSISTANT area tab on its first mount. Legacy instances carry the overlay
   * from creation; user tabs never get one (they never show a capsule). The
   * page loads async — `nativeOverlayReady` gates every state push, and the
   * load completion re-runs `updateNativeOverlayState`.
   */
  private ensureNativeOverlayView(instance: BrowserInstance): BrowserView | null {
    if (!this.isAreaTab(instance) || instance.role !== 'agent') return instance.nativeOverlayView
    if (instance.nativeOverlayView) return instance.nativeOverlayView

    // POO-265 U3b r1 (review M2): without its preload the overlay is a
    // full-size transparent view that eats every page click with no capsule —
    // refuse to allocate (the embed paths already tolerate a null overlay).
    // U3b r2 (review minor 3): log through mainLog ONCE per instance — this
    // method re-runs on every state push while the overlay is wanted.
    if (!isOverlayPreloadPresent()) {
      if (!this.overlayPreloadSkipWarned.has(instance)) {
        this.overlayPreloadSkipWarned.add(instance)
        mainLog.error('[browser-pane] browser-overlay-preload.cjs is missing next to the main bundle — NOT creating the agent overlay view; the capsule will be unavailable (check the preload build pipeline)')
      }
      return null
    }

    const ses = session.fromPartition(SESSION_PARTITION)
    const overlay = new BrowserView({
      webPreferences: {
        preload: join(__dirname, 'browser-overlay-preload.cjs'),
        partition: SESSION_PARTITION,
        session: ses,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    })
    const overlayWcWithBg = overlay.webContents as typeof overlay.webContents & { setBackgroundColor?: (color: string) => void }
    overlayWcWithBg.setBackgroundColor?.('#00000000')
    // POO-265 U3b r1 (review hardening): the overlay webContents has a bridge
    // — keep it from navigating away (a dropped link would detach the capsule
    // from main) or opening windows. The page is a fixed capsule; nothing may
    // navigate it.
    overlay.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    overlay.webContents.on('will-navigate', (event) => {
      event.preventDefault()
      mainLog.warn(`[browser-pane] overlay will-navigate blocked id=${instance.id}`)
    })
    instance.nativeOverlayView = overlay
    instance.nativeOverlayReady = false
    // Register the webContents for the overlay IPC sender validation.
    this.overlayWebContentsById.set(overlay.webContents.id, instance.id)
    void this.loadNativeOverlayPage(instance)
    mainLog.info(`[browser-pane] native overlay allocated id=${instance.id}`)
    return overlay
  }

  private async loadNativeOverlayPage(instance: BrowserInstance): Promise<void> {
    const overlayView = instance.nativeOverlayView
    if (!overlayView) return
    const liveFxPlatform: Parameters<typeof getBrowserLiveFxCornerRadii>[0] =
      process.platform === 'darwin' || process.platform === 'win32' || process.platform === 'linux'
        ? process.platform
        : 'other'
    const cornerRadii = getBrowserLiveFxCornerRadii(liveFxPlatform)

    // POO-265 U3b (Spec D8): accent page outline + bottom-center capsule.
    // U3b r2 (review R1): the outline is drawn HERE again (operating state
    // only) — the native pageView composites ABOVE the renderer's DOM, so the
    // renderer's `ring` is invisible while a native view rides the same rect;
    // r1 moving the outline to BrowserAreaContent hid it. The border lives on
    // the full-size overlay with `box-sizing: border-box`, so it paints INSIDE
    // the page rect (the view never outgrows the page area), and the taken-over
    // strip carries no outline (ruling). The page starts fully inert (no chip,
    // no capsule, shield off) and is driven entirely by the STATE channel
    // pushes; the capsule's buttons act through the `browserOverlay` preload
    // bridge (take over / hand back / stop → main → sessions.browserControl
    // RPC).
    const html = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <style>
      html, body {
        margin: 0;
        width: 100%;
        height: 100%;
        background: transparent;
        overflow: hidden;
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      }
      #overlay {
        position: fixed;
        inset: 0;
        border: 2px solid transparent;
        border-top-left-radius: ${cornerRadii.topLeft};
        border-top-right-radius: ${cornerRadii.topRight};
        border-bottom-left-radius: ${cornerRadii.bottomLeft};
        border-bottom-right-radius: ${cornerRadii.bottomRight};
        box-sizing: border-box;
        pointer-events: none;
      }
      #chip {
        position: fixed;
        top: 8px;
        right: 8px;
        display: none;
        padding: 4px 8px;
        border-radius: 7px;
        background: rgba(2, 6, 23, 0.82);
        color: rgba(236, 254, 255, 0.95);
        font-size: 11px;
        line-height: 1.2;
        backdrop-filter: blur(4px);
        max-width: calc(100vw - 16px);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      #capsule {
        position: fixed;
        bottom: 16px;
        left: 50%;
        transform: translateX(-50%);
        display: none;
        align-items: center;
        gap: 8px;
        padding: 8px 10px 8px 14px;
        border-radius: 999px;
        background: rgba(2, 6, 23, 0.88);
        color: rgba(236, 254, 255, 0.96);
        font-size: 12px;
        line-height: 1;
        backdrop-filter: blur(6px);
        box-shadow: 0 4px 16px rgba(2, 6, 23, 0.35);
        pointer-events: auto;
        max-width: calc(100vw - 32px);
        white-space: nowrap;
      }
      #capsule-text {
        overflow: hidden;
        text-overflow: ellipsis;
      }
      #capsule button {
        appearance: none;
        border: none;
        padding: 5px 12px;
        border-radius: 999px;
        font-size: 12px;
        line-height: 1;
        cursor: pointer;
        color: rgba(236, 254, 255, 0.96);
        background: rgba(148, 163, 184, 0.28);
      }
      #capsule button:hover {
        background: rgba(148, 163, 184, 0.42);
      }
      #shield {
        position: fixed;
        inset: 0;
        pointer-events: none;
        cursor: default;
      }
    </style>
  </head>
  <body>
    <div id="overlay">
      <div id="shield"></div>
      <div id="chip"></div>
      <div id="capsule">
        <span id="capsule-text"></span>
        <button id="capsule-stop" type="button" style="display: none;"></button>
        <button id="capsule-primary" type="button"></button>
      </div>
    </div>
    <script>
      (function () {
        var overlay = document.getElementById('overlay');
        var chip = document.getElementById('chip');
        var shield = document.getElementById('shield');
        var capsule = document.getElementById('capsule');
        var capsuleText = document.getElementById('capsule-text');
        var stopButton = document.getElementById('capsule-stop');
        var primaryButton = document.getElementById('capsule-primary');
        var api = window.browserOverlay;

        function apply(state) {
          if (!state || !state.visible) {
            overlay.style.borderColor = 'transparent';
            overlay.style.boxShadow = 'none';
            chip.style.display = 'none';
            capsule.style.display = 'none';
            shield.style.pointerEvents = state && state.tapCatcher ? 'auto' : 'none';
            shield.style.cursor = 'default';
            shield.style.background = state && state.tapCatcher ? 'rgba(0, 0, 0, 0.001)' : 'transparent';
            return;
          }
          var accent = state.accent || 'transparent';
          var takenOver = state.controlMode === 'taken-over';
          // U3b r2 (review R1): the accent page outline is drawn here again —
          // the native pageView composites above the renderer's DOM, so the
          // renderer's ring cannot be seen while a native view rides the same
          // rect. Operating only; the taken-over strip carries no outline
          // (ruling). The border paints inside the fixed inset:0 box
          // (box-sizing: border-box), so the outline never enlarges the view.
          overlay.style.borderColor = takenOver ? 'transparent' : accent;
          overlay.style.boxShadow = takenOver ? 'none' : 'inset 0 0 0 1px color-mix(in oklab, ' + accent + ' 45%, transparent), inset 0 0 24px color-mix(in oklab, ' + accent + ' 28%, transparent)';
          // U3b r1 (minor 3): no chip once the user has taken over — the
          // capsule strip already carries the state.
          chip.textContent = state.chipLabel || '';
          chip.style.display = state.chipLabel ? 'inline-flex' : 'none';
          capsuleText.textContent = state.capsuleText || '';
          primaryButton.textContent = state.primaryLabel || '';
          primaryButton.dataset.action = state.primaryAction || '';
          primaryButton.style.display = 'inline-flex';
          stopButton.textContent = state.stopLabel || '';
          stopButton.style.display = takenOver ? 'none' : 'inline-flex';
          capsule.style.display = 'flex';
          if (takenOver) {
            // 已接管：页面解锁 — the shield stops blocking (Spec D8); the
            // native overlay only covers the bottom capsule strip now.
            shield.style.pointerEvents = 'none';
            shield.style.cursor = 'default';
            shield.style.background = 'transparent';
          } else {
            shield.style.pointerEvents = 'auto';
            shield.style.cursor = 'not-allowed';
            shield.style.background = 'rgba(2, 6, 23, 0.03)';
          }
        }

        if (api && typeof api.onState === 'function') {
          api.onState(apply);
          // U3b r1 (minor 1): failures must not become unhandled rejections,
          // and a click while one is already in flight is ignored (in-flight
          // dedupe) instead of firing duplicate RPCs.
          var busy = false;
          function route(makeCall) {
            if (busy) return;
            busy = true;
            Promise.resolve()
              .then(makeCall)
              .catch(function (err) {
                console.error('[browser-overlay] control call failed: ' + (err && err.message ? err.message : err));
              })
              .finally(function () { busy = false; });
          }
          primaryButton.addEventListener('click', function () {
            var action = primaryButton.dataset.action;
            route(function () { return action === 'hand-back' ? api.handBack() : api.takeOver(); });
          });
          stopButton.addEventListener('click', function () {
            route(function () { return api.stop(); });
          });
        }
      })();
    </script>
  </body>
</html>`

    try {
      await overlayView.webContents.loadURL(`data:text/html;charset=UTF-8,${encodeURIComponent(html)}`)
      instance.nativeOverlayReady = true
      mainLog.info(`[browser-pane] native overlay ready id=${instance.id}`)
      this.updateNativeOverlayState(instance)
    } catch (error) {
      instance.nativeOverlayReady = false
      mainLog.warn(`[browser-pane] native overlay load failed id=${instance.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * POO-265 U3b: does the AGENT CONTROL currently want the overlay on screen?
   * The assistant is operating or has been taken over AND the tab is mounted
   * (area tabs only — legacy windows are always "mounted"). While not wanted
   * the overlay view is kept at ZERO bounds — a transparent full-size
   * BrowserView would eat every click aimed at the page.
   */
  private agentOverlayWanted(instance: BrowserInstance): boolean {
    const control = instance.agentControl
    const controlMode: AgentBrowserControlMode = control?.mode ?? 'none'
    const mounted = this.isAreaTab(instance) ? this.isAreaTabMounted(instance) : true
    return !!control?.active && (controlMode === 'none' || controlMode === 'taken_over') && mounted
  }

  /**
   * POO-265 U3b r1 (review minor 4): single visibility predicate — the agent
   * capsule OR the legacy toolbar menu's tap-catcher. The agent-only half
   * lives in {@link agentOverlayWanted} so the state payload can tell the two
   * sources apart without re-inlining the expression.
   */
  private overlayWanted(instance: BrowserInstance): boolean {
    return this.agentOverlayWanted(instance) || !!instance.toolbarMenuOverlayActive
  }

  /**
   * POO-265 U3b r1 (review M1): the taken-over capsule strip. The overlay only
   * shrinks while the USER holds the page (`mode === 'taken_over'`), the legacy
   * toolbar menu is NOT active (its tap-catcher must stay full-size) and the
   * agent capsule is actually shown. Operating stays full-size — the shield is
   * what blocks page clicks (Spec D8 禁点遮罩).
   */
  private agentControlWantsCapsuleStrip(instance: BrowserInstance): boolean {
    return (instance.agentControl?.mode ?? 'none') === 'taken_over'
      && !instance.toolbarMenuOverlayActive
      && this.agentOverlayWanted(instance)
  }

  /**
   * POO-265 U3b: the overlay's display state, resolved in Main (i18n + accent)
   * and delivered over the STATE channel — the capsule follows the app
   * language without carrying i18n machinery in the overlay page.
   */
  private buildOverlayStatePayload(instance: BrowserInstance): BrowserOverlayStatePayload {
    const control = instance.agentControl
    const controlMode: AgentBrowserControlMode = control?.mode ?? 'none'
    const agentWantsOverlay = this.agentOverlayWanted(instance)
    const menuActive = !!instance.toolbarMenuOverlayActive

    // Legacy popup toolbar menu: transparent tap-catcher without visuals
    // (pre-U3b behavior; the agent visuals win when both are true).
    if (menuActive && !agentWantsOverlay) {
      return { visible: false, tapCatcher: true }
    }
    if (!agentWantsOverlay || !control) {
      return { visible: false }
    }
    if (controlMode === 'taken_over') {
      // POO-265 U3b r1 (review minor 3): no chip in the taken-over state — the
      // capsule strip already says who holds the page. U3b r2 (review R1): no
      // `accent` either — the overlay is the bottom capsule strip, which
      // carries no page outline (ruling).
      return {
        visible: true,
        controlMode: 'taken-over',
        capsuleText: i18n.t('browserArea.overlay.takenOver'),
        primaryLabel: i18n.t('browserArea.overlay.handBack'),
        primaryAction: 'hand-back',
      }
    }
    // U3b r2 (review R1): the operating payload carries the resolved accent —
    // the full-size overlay draws the Spec D8 page outline itself, because the
    // native pageView composites ABOVE the renderer's DOM ring (the renderer's
    // `ring-1 ring-inset` stays as the no-native-view fallback). Legacy popups
    // get the same outline through this shared payload.
    return {
      visible: true,
      controlMode: 'operating',
      chipLabel: this.getAgentControlLabel(control),
      capsuleText: i18n.t('browserArea.overlay.working'),
      primaryLabel: i18n.t('browserArea.overlay.takeOver'),
      primaryAction: 'take-over',
      stopLabel: i18n.t('browserArea.overlay.stop'),
      accent: this.getResolvedAccentColor(),
    }
  }

  /** Push the overlay's current state to its page (U3b). */
  private pushOverlayState(instance: BrowserInstance): void {
    const wc = instance.nativeOverlayView?.webContents
    if (!wc || wc.isDestroyed() || !instance.nativeOverlayReady) return
    try {
      wc.send(OVERLAY_CHANNELS.STATE, this.buildOverlayStatePayload(instance))
    } catch (error) {
      mainLog.warn(`[browser-pane] overlay state push failed id=${instance.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * POO-265 U3b: bounds-only overlay layout. Area tabs follow the page view
   * rect (`lastEmbedBounds` — the same rect `applyEmbedBounds` gives the page
   * view, so the capsule tracks the sidebar); legacy instances keep the
   * window-based layout under the toolbar. Not-wanted overlays stay at zero
   * bounds (see {@link overlayWanted}).
   *
   * POO-265 U3b r1 (review M1): in the TAKEN-OVER state the overlay shrinks to
   * a bottom capsule strip ({@link OVERLAY_CAPSULE_STRIP_HEIGHT}, x / width
   * following the page rect, bottom aligned) — the rest of the page rect is
   * left to the page view, which sits BELOW the overlay in the host's view
   * stack and only receives clicks where the overlay does not cover it. The
   * capsule page keeps its `bottom: 16px` capsule, so the strip shows it in
   * the same on-screen position as before.
   */
  private layoutOverlayView(instance: BrowserInstance): void {
    const overlay = instance.nativeOverlayView
    if (!overlay) return
    if (!this.overlayWanted(instance)) {
      overlay.setBounds({ x: 0, y: 0, width: 0, height: 0 })
      return
    }
    if (this.isAreaTab(instance)) {
      const bounds = instance.lastEmbedBounds
      if (!bounds) {
        overlay.setBounds({ x: 0, y: 0, width: 0, height: 0 })
        return
      }
      const rect = {
        x: Math.max(0, Math.floor(Number(bounds.x))),
        y: Math.max(0, Math.floor(Number(bounds.y))),
        width: Math.max(1, Math.floor(Number(bounds.width))),
        height: Math.max(1, Math.floor(Number(bounds.height))),
      }
      if (this.agentControlWantsCapsuleStrip(instance)) {
        const stripHeight = Math.min(OVERLAY_CAPSULE_STRIP_HEIGHT, rect.height)
        overlay.setBounds({
          x: rect.x,
          y: rect.y + rect.height - stripHeight,
          width: rect.width,
          height: stripHeight,
        })
      } else {
        overlay.setBounds(rect)
      }
      // Bounds are driven by the sidebar renderer (same as the page view) —
      // auto-resize would fight it.
      overlay.setAutoResize({ width: false, height: false })
      return
    }
    if (!instance.window || instance.window.isDestroyed()) {
      overlay.setBounds({ x: 0, y: 0, width: 0, height: 0 })
      return
    }
    const [width, height] = instance.window.getContentSize()
    const overlayHeight = Math.max(100, height - TOOLBAR_HEIGHT)
    if (this.agentControlWantsCapsuleStrip(instance)) {
      // Legacy strip: the content area shrinks to its bottom band. Width keeps
      // following the window (auto-resize); height stays fixed, and every
      // window resize re-runs layoutAllViews → bottom re-alignment.
      overlay.setBounds({
        x: 0,
        y: TOOLBAR_HEIGHT + overlayHeight - OVERLAY_CAPSULE_STRIP_HEIGHT,
        width,
        height: OVERLAY_CAPSULE_STRIP_HEIGHT,
      })
      overlay.setAutoResize({ width: true, height: false })
      return
    }
    overlay.setBounds({ x: 0, y: TOOLBAR_HEIGHT, width, height: overlayHeight })
    overlay.setAutoResize({ width: true, height: true })
  }

  private getToolbarEffectiveHeight(instance: BrowserInstance): number {
    if (!instance.toolbarMenuOpen) return TOOLBAR_HEIGHT
    // POO-265 decision A: area tabs have no window/toolbar menu — toolbar-height floor.
    if (!instance.window) return TOOLBAR_HEIGHT

    const [, contentHeight] = instance.window.getContentSize()
    return Math.max(TOOLBAR_HEIGHT, contentHeight)
  }

  private layoutToolbarView(instance: BrowserInstance): void {
    // POO-265 decision A: area tabs have no toolbar view — skip.
    if (!instance.toolbarView || !instance.window) return
    const [width] = instance.window.getContentSize()
    const toolbarHeight = this.getToolbarEffectiveHeight(instance)

    instance.toolbarView.setBounds({ x: 0, y: 0, width, height: toolbarHeight })
    instance.toolbarView.setAutoResize({ width: true, height: false })
  }

  private updateNativeOverlayState(instance: BrowserInstance): void {
    const shouldShow = this.overlayWanted(instance)

    // POO-265 U3b: lazily allocate the assistant tab's overlay view. Until its
    // page has loaded (`nativeOverlayReady`) the hide branch keeps it at zero
    // bounds; the load completion re-runs this method.
    if (shouldShow && this.isAreaTab(instance) && instance.role === 'agent') {
      this.ensureNativeOverlayView(instance)
    }

    if (!shouldShow || !instance.nativeOverlayReady || !instance.nativeOverlayView) {
      instance.nativeOverlayView?.setBounds({ x: 0, y: 0, width: 0, height: 0 })
      if (instance.window && !instance.window.isDestroyed() && instance.toolbarView) {
        instance.window.setTopBrowserView(instance.toolbarView)
      }
      this.pushOverlayState(instance)
      return
    }

    if (!this.isAreaTab(instance) && (!instance.window || instance.window.isDestroyed() || !instance.toolbarView)) {
      instance.nativeOverlayView.setBounds({ x: 0, y: 0, width: 0, height: 0 })
      this.pushOverlayState(instance)
      return
    }

    if (!this.isAreaTab(instance) && instance.window && !instance.window.isDestroyed() && instance.toolbarView) {
      instance.window.setTopBrowserView(instance.toolbarView)
    }
    this.layoutOverlayView(instance)
    this.pushOverlayState(instance)
  }

  private getWindowResizable(window: BrowserWindow): boolean {
    return typeof window.isResizable === 'function' ? window.isResizable() : true
  }

  private setWindowResizable(window: BrowserWindow, value: boolean): void {
    if (typeof window.setResizable === 'function') {
      window.setResizable(value)
    }
  }

  private applyAgentControlLock(instance: BrowserInstance, active: boolean): void {
    const wantsLock = active && !!instance.agentControl?.active

    if (wantsLock && !instance.lockState.active) {
      // POO-265 decision A: area tabs have no window — skip both resizability
      // calls but KEEP lockState.active: the before-input-event full swallow
      // (and decision J's ⌘W exception) depends on it.
      instance.lockState.previousResizable = instance.window ? this.getWindowResizable(instance.window) : true
      if (instance.window) {
        this.setWindowResizable(instance.window, false)
      }
      instance.lockState.active = true
      mainLog.info(`[browser-pane] interaction lock enabled id=${instance.id}`)
      return
    }

    if (!wantsLock && instance.lockState.active) {
      if (instance.window) {
        this.setWindowResizable(instance.window, instance.lockState.previousResizable)
      }
      instance.lockState.active = false
      mainLog.info(`[browser-pane] interaction lock released id=${instance.id}`)
    }
  }

  destroyAll(): void {
    this.offScope?.()
    this.offScope = null
    for (const id of [...this.instances.keys()]) {
      this.destroyInstance(id)
    }
  }

  /**
   * product-closure U12: explicit logout/teardown semantics, reachable ONLY
   * through the `browser-pane:destroy-all` IPC — never wired into quit or
   * relaunch paths. Two distinct effects, both required:
   *  1. destroy every live instance (same as destroyAll);
   *  2. clear the shared `persist:browser-pane` partition's storage data
   *     (cookies, localStorage, cache) so the NEXT login starts clean.
   * Destroying instances alone does NOT clear cookies — the partition
   * outlives its windows. Storage clearing is best-effort: a failure is
   * logged and reported as false, never thrown past the IPC boundary.
   */
  async destroyAllAndClearStorage(): Promise<void> {
    this.destroyAll()
    // U1b decision B: the logout path tears down every instance — tell the
    // area layer (U2 subscribes via onAllDestroyed) so areas / popouts close
    // too. Emitted regardless of whether the storage clear below succeeds.
    try {
      this.allDestroyedCallback?.()
    } catch (error) {
      mainLog.warn(`[browser-pane] onAllDestroyed callback failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    try {
      const ses = session.fromPartition(SESSION_PARTITION)
      await ses.clearStorageData()
      mainLog.info('[browser-pane] destroy-all cleared partition storage data')
    } catch (error) {
      mainLog.warn(`[browser-pane] destroy-all clearStorageData failed: ${error instanceof Error ? error.message : String(error)}`)
      throw error
    }
    // POO-265 U8: the file-tab partition is cleared with the browser
    // partition on logout (Plan decision F "会话级安装"). It is in-memory
    // (no persist:) so this matters for same-session re-login flows.
    // r1 suggestion 8: symmetric with the browser partition above — a failed
    // clear is logged AND thrown past the IPC boundary, not silently
    // swallowed (a half-cleared logout should be visible to the caller).
    try {
      const fileSes = session.fromPartition(FILE_TAB_SESSION_PARTITION)
      await fileSes.clearStorageData()
      mainLog.info('[browser-pane] destroy-all cleared file-tab partition storage data')
    } catch (error) {
      mainLog.warn(`[browser-pane] destroy-all file-tab clearStorageData failed: ${error instanceof Error ? error.message : String(error)}`)
      throw error
    }
  }

  /**
   * product-closure U6: push a UI-language change to every live toolbar page
   * so the independent renderer entry follows the main window immediately
   * (AppearanceSettingsPage → i18n:changeLanguage → here). New toolbars pick
   * the language up via the ?lang= query param at load time.
   */
  broadcastToolbarLanguage(lang: string): void {
    for (const instance of this.instances.values()) {
      // POO-265 decision A: area tabs have no toolbar page — skip.
      if (!instance.window || instance.window.isDestroyed() || !instance.toolbarView || instance.toolbarView.webContents.isDestroyed()) continue
      instance.toolbarView.webContents.send(TOOLBAR_CHANNELS.LANGUAGE_CHANGED, lang)
    }
    // POO-265 U3b: the overlay capsule texts are resolved in Main at push
    // time — re-push so a language switch reaches live overlay pages too
    // (same trigger and call site as the toolbar sync).
    for (const instance of this.instances.values()) {
      if (!instance.nativeOverlayView || !instance.nativeOverlayReady) continue
      this.pushOverlayState(instance)
    }
  }

  private finalizeDestroyedInstance(instance: BrowserInstance, source: 'destroy' | 'closed'): void {
    this.cancelInstanceWaits(instance, `Browser window was closed (instance: ${instance.id})`)
    if (!this.instances.has(instance.id)) {
      return
    }

    const runCleanup = (label: string, action: () => void): void => {
      try {
        action()
      } catch (error) {
        mainLog.warn(`[browser-pane] finalize cleanup failed id=${instance.id} step=${label} error=${error instanceof Error ? error.message : String(error)}`)
      }
    }

    this.cancelScrollTransfer(instance)
    this.destroyingIds.delete(instance.id)
    // U1b decision B: an area tab's death removes it from the session → area
    // index (compound key; owner-key prefix stripped).
    if (this.isAreaTab(instance)) {
      this.unregisterSessionArea(instance.workspaceId, instance.ownerSessionId)
    }
    runCleanup('closePopupsForParent', () => this.closePopupsForParent(instance.id, 'parent_destroy'))
    runCleanup('applyAgentControlLock', () => this.applyAgentControlLock(instance, false))
    runCleanup('updateNativeOverlayState', () => this.updateNativeOverlayState(instance))
    runCleanup('cdp.detach', () => instance.cdp.detach())
    // An embedded page was detached from its host before the backing window
    // closed. Close each remaining WebContents explicitly; hiding never enters
    // this terminal path, and beforeunload cannot hold an ended account alive.
    // POO-265 decision A: area tabs have null toolbar/overlay views — skipped.
    for (const [name, view] of [['page', instance.pageView], ['toolbar', instance.toolbarView], ['overlay', instance.nativeOverlayView]] as const) {
      // Review r1 B-2: `webContents` is gone when the view died with its
      // window — nothing left to close, and nothing to throw on.
      runCleanup(`${name}.close`, () => { if (view && view.webContents && !view.webContents.isDestroyed()) view.webContents.close({ waitForBeforeUnload: false }) })
    }
    // POO-265 U3b: the overlay view dies with the tab — drop its IPC sender
    // registration so a stale webContents id can never act as the overlay.
    const overlayWcId = instance.nativeOverlayView?.webContents?.id
    if (overlayWcId !== undefined) {
      this.overlayWebContentsById.delete(overlayWcId)
    }
    this.instances.delete(instance.id)
    this.removedCallback?.(instance.id)
    mainLog.info(`[browser-pane] Destroyed instance: ${instance.id} (${source})`)
  }

  private cancelInstanceWaits(instance: BrowserInstance, reason: string): void {
    const waits = this.pendingWaits.get(instance)
    if (!waits) return
    for (const controller of waits) controller.abort(new Error(reason))
  }

  private scrollPageAlive(instance: BrowserInstance): boolean {
    return this.instances.get(instance.id) === instance && !this.destroyingIds.has(instance.id) && this.isInstanceAlive(instance)
  }
  private cancelScrollTransfer(instance: BrowserInstance, applyBounds = false, token?: string): void {
    const current = instance.scrollTransfer
    const matches = !token || current?.token === token
    const pendingBounds = matches ? current?.bounds : undefined
    if (matches) {
      if (current?.quietTimer) clearTimeout(current.quietTimer)
      if (current?.deadlineTimer) clearTimeout(current.deadlineTimer)
      instance.scrollTransfer = null
      if (this.scrollPageAlive(instance) && instance.hostMode === 'popup') instance.pageView.setAutoResize({ width: false, height: false })
    }
    if (applyBounds && pendingBounds && this.scrollPageAlive(instance)) instance.pageView.setBounds(pendingBounds)
    // Review r1 B-2: the page can already be gone with its host window.
    const pageWc = instance.pageView?.webContents
    if (pageWc && !pageWc.isDestroyed()) {
      try { void pageWc.executeJavaScript(`(() => { const state = window.__poloHostTransfer; if (state && (${token ? `state.token === ${JSON.stringify(token)}` : 'true'})) state.cleanup() })()`).catch(() => {}) } catch { /* Native destruction may already have begun. */ }
    }
  }
  /** Snapshot before resizing the same native page. Chromium scroll anchoring can otherwise
   * shift a mid-page pixel position merely because its host changed width. */
  private beginScrollTransfer(instance: BrowserInstance): void {
    if (!this.scrollPageAlive(instance) || instance.scrollTransfer) return
    const transfer: ScrollTransfer = { token: `${instance.id}:${Date.now()}:${Math.random()}`, epoch: instance.navigationEpoch, ready: false, revision: 0, restoring: false, settled: false }
    instance.scrollTransfer = transfer
    // The lease begins before any renderer work. A pending script or a hidden
    // zero-sized pane must have the same bounded cleanup as a visible migration.
    transfer.deadlineTimer = setTimeout(() => {
      if (!this.scrollPageAlive(instance) || instance.scrollTransfer !== transfer) return
      const position = transfer.position
      // A stalled capture must not leave the native page at its old host size.
      if (transfer.bounds) {
        try { instance.pageView.setBounds(transfer.bounds) } catch (error) { mainLog.warn('[browser-pane] transfer deadline bounds failed', error) }
      }
      try { void instance.pageView.webContents.executeJavaScript(`(() => {
        const state = window.__poloHostTransfer;
        const position = ${JSON.stringify(position ?? null)};
        if (state?.token === ${JSON.stringify(transfer.token)}) {
          try { if (position && !state.moved) window.scrollTo(position.x, position.y); } finally { state.cleanup(); }
        }
      })()`).catch(() => {}) } catch { /* Native shutdown can race this deadline. */ }
      this.cancelScrollTransfer(instance, false, transfer.token)
    }, 1500)
    instance.pageView.setAutoResize({ width: false, height: false })
    void instance.pageView.webContents.executeJavaScript(`(() => {
      const previous = window.__poloHostTransfer; if (previous) previous.cleanup();
      const root = document.documentElement;
      const anchor = root.style.overflowAnchor;
      const state = { token: ${JSON.stringify(transfer.token)}, moved: false, cleanup: null };
      const moved = () => { state.moved = true };
      const events = ['wheel', 'touchstart', 'pointerdown', 'keydown'];
      events.forEach(name => addEventListener(name, moved, { capture: true, passive: true }));
      state.cleanup = () => { root.style.overflowAnchor = anchor; events.forEach(name => removeEventListener(name, moved, true)); if (window.__poloHostTransfer === state) delete window.__poloHostTransfer };
      root.style.overflowAnchor = 'none'; window.__poloHostTransfer = state;
      return { x: scrollX, y: scrollY };
    })()`).then((position: { x: number; y: number } | undefined) => {
      if (!this.scrollPageAlive(instance)) return
      if (instance.scrollTransfer !== transfer) {
        // A slow renderer can install hooks after Main's deadline already ran.
        // Revoke just this token without disturbing a replacement migration.
        this.cancelScrollTransfer(instance, false, transfer.token)
        return
      }
      transfer.position = position
      transfer.ready = true
      this.flushScrollTransfer(instance, transfer)
    }).catch(() => {
      if (!this.scrollPageAlive(instance)) return
      if (instance.scrollTransfer !== transfer) { this.cancelScrollTransfer(instance, false, transfer.token); return }
      transfer.ready = true
      this.flushScrollTransfer(instance, transfer)
    })
  }
  private setPageBounds(instance: BrowserInstance, bounds: BrowserEmbedBounds): void {
    if (!this.scrollPageAlive(instance)) return
    const transfer = instance.scrollTransfer
    if (!transfer) { instance.pageView.setBounds(bounds); return }
    transfer.bounds = bounds
    transfer.revision += 1
    transfer.settled = false
    this.flushScrollTransfer(instance, transfer)
  }
  private flushScrollTransfer(instance: BrowserInstance, transfer: ScrollTransfer): void {
    if (!this.scrollPageAlive(instance) || !transfer.ready || !transfer.bounds || instance.scrollTransfer !== transfer) return
    const bounds = transfer.bounds
    try { instance.pageView.setBounds(bounds) } catch (error) {
      this.cancelScrollTransfer(instance, false, transfer.token)
      mainLog.warn('[browser-pane] host transfer bounds failed', error)
      return
    }
    // A sidebar first reports zero bounds. Retain the snapshot until it measures
    // its visible content; restoring against that zero-sized viewport loses it.
    if (!bounds.width || !bounds.height) return
    const position = transfer.position
    if (transfer.epoch !== instance.navigationEpoch || !position || !Number.isFinite(position.x) || !Number.isFinite(position.y)) {
      this.cancelScrollTransfer(instance, false, transfer.token)
      return
    }
    // Framer's pane animation emits several nonzero bounds. Retain one snapshot
    // through the whole burst, rather than treating its first visible frame as final.
    if (transfer.quietTimer) clearTimeout(transfer.quietTimer)
    transfer.quietTimer = setTimeout(() => {
      if (!this.scrollPageAlive(instance) || instance.scrollTransfer !== transfer) return
      transfer.settled = true
      if (!transfer.restoring) this.cancelScrollTransfer(instance, false, transfer.token)
    }, 100)
    this.restoreScrollTransfer(instance, transfer)
  }
  private restoreScrollTransfer(instance: BrowserInstance, transfer: ScrollTransfer): void {
    if (!this.scrollPageAlive(instance) || instance.scrollTransfer !== transfer || transfer.restoring) return
    const position = transfer.position!
    const revision = transfer.revision
    transfer.restoring = true
    try {
      void instance.pageView.webContents.executeJavaScript(`new Promise(resolve => {
        const restore = () => {
          const state = window.__poloHostTransfer;
          if (state?.token === ${JSON.stringify(transfer.token)} && !state.moved) window.scrollTo(${position.x}, ${position.y});
          resolve();
        };
        if (document.hidden) restore(); else requestAnimationFrame(() => requestAnimationFrame(restore));
      })`).then(() => {
        if (!this.scrollPageAlive(instance) || instance.scrollTransfer !== transfer) return
        transfer.restoring = false
        if (transfer.revision !== revision) this.restoreScrollTransfer(instance, transfer)
        else if (transfer.settled) this.cancelScrollTransfer(instance, false, transfer.token)
      }).catch(() => { if (this.scrollPageAlive(instance)) this.cancelScrollTransfer(instance, false, transfer.token) })
    } catch { this.cancelScrollTransfer(instance, false, transfer.token) }
  }

  private layoutPageView(instance: BrowserInstance): void {
    if (instance.hostMode === 'embedded') return
    // POO-265 decision A: area tabs have no window — their parked/embedded
    // bounds are owned by the sink / embed path.
    if (!instance.window) return
    const [width, height] = instance.window.getContentSize()
    this.setPageBounds(instance, { x: 0, y: TOOLBAR_HEIGHT, width, height: Math.max(100, height - TOOLBAR_HEIGHT) })
    // Owner reattachment appends Electron's delta-resize listener after ours.
    // Keep one geometry owner: the resize handler's explicit content bounds.
    instance.pageView.setAutoResize({ width: false, height: false })
    this.updateNativeOverlayState(instance)
  }

  private layoutAllViews(instance: BrowserInstance): void {
    this.layoutToolbarView(instance)
    this.layoutPageView(instance)
    if (instance.window && !instance.window.isDestroyed() && instance.toolbarView) {
      instance.window.setTopBrowserView(instance.toolbarView)
    }
  }

  private forceCloseToolbarMenu(instance: BrowserInstance, reason: string): void {
    if (!instance.toolbarMenuOpen && instance.toolbarMenuHeight === 0 && !instance.toolbarMenuOverlayActive) {
      return
    }

    instance.toolbarMenuOpen = false
    instance.toolbarMenuHeight = 0
    instance.toolbarMenuOverlayActive = false
    this.layoutAllViews(instance)

    if (instance.window && !instance.window.isDestroyed() && instance.toolbarView && !instance.toolbarView.webContents.isDestroyed()) {
      instance.toolbarView.webContents.send(TOOLBAR_CHANNELS.FORCE_CLOSE_MENU, { reason })
    }
  }

  private isBrowserEmptyStateUrl(url: string): boolean {
    if (!url) return false
    return url.includes(`/${BROWSER_EMPTY_STATE_PAGE}`) || url.includes(`\\${BROWSER_EMPTY_STATE_PAGE}`)
  }

  private normalizePageState(url: string, title: string): { url: string; title: string } {
    if (this.isBrowserEmptyStateUrl(url)) {
      return { url: 'about:blank', title: 'New Tab' }
    }
    return { url, title }
  }

  private async loadEmptyStatePage(instance: BrowserInstance): Promise<void> {
    // product-closure U6: same partition isolation as loadToolbarPage — the
    // pageView cannot read the main window's localStorage language cache, so
    // the resolved UI language rides the query param.
    const lang = i18n.resolvedLanguage ?? i18n.language ?? 'zh-Hans'
    if (VITE_DEV_SERVER_URL) {
      await instance.pageView.webContents.loadURL(`${VITE_DEV_SERVER_URL}/${BROWSER_EMPTY_STATE_PAGE}?lang=${encodeURIComponent(lang)}`)
      return
    }

    await instance.pageView.webContents.loadFile(join(__dirname, `renderer/${BROWSER_EMPTY_STATE_PAGE}`), { query: { lang } })
  }

  private async handleDeepLinkUrl(url: string, sourceWebContentsId?: number): Promise<void> {
    if (!url.startsWith(POLO_AI_DEEPLINK_SCHEME_PREFIX)) return

    try {
      if (!this.windowManager) {
        mainLog.warn('[browser-pane] window manager unavailable for deep-link handling, falling back to shell.openExternal')
        await shell.openExternal(url)
        return
      }

      const { handleDeepLink } = await import('./deep-link')
      const sink = this.windowManager.getRpcEventSink() ?? undefined
      const resolver = (wcId: number) => this.windowManager?.getClientIdForWindow(wcId)
      const result = await handleDeepLink(url, this.windowManager, sink, resolver, undefined, sourceWebContentsId)
      if (!result.success) {
        mainLog.warn(
          '[browser-pane] deep-link handling failed',
          describeDeepLinkForLog(url),
        )
      }
    } catch {
      mainLog.warn(
        '[browser-pane] deep-link handling threw, falling back to shell.openExternal',
        describeDeepLinkForLog(url),
      )
      await shell.openExternal(url)
    }
  }

  private async maybeHandleEmptyStateLaunch(instance: BrowserInstance, url: string): Promise<boolean> {
    if (!this.isBrowserEmptyStateUrl(url) || !url.includes('#launch=')) {
      return false
    }

    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      return false
    }

    const hash = parsed.hash.startsWith('#') ? parsed.hash.slice(1) : parsed.hash
    const launchPayload = hash.startsWith('launch=') ? hash.slice('launch='.length) : hash
    if (!launchPayload) return false

    const params = new URLSearchParams(launchPayload)
    const route = params.get('route')
    const token = params.get('ts') ?? route ?? null

    if (!route) {
      mainLog.warn(`[browser-pane] empty-state launch missing route id=${instance.id}`)
      return false
    }

    const handled = await this.triggerEmptyStateRouteLaunch(instance, route, token, 'hash')

    try {
      await instance.pageView.webContents.executeJavaScript(
        "if (window.location.hash.includes('launch=')) history.replaceState(null, '', window.location.pathname + window.location.search);",
      )
    } catch {
      // Best effort cleanup only
    }

    return handled
  }

  private async loadToolbarPage(instance: BrowserInstance): Promise<void> {
    // POO-265 decision A: area tabs have no toolbar page to load.
    const toolbarView = instance.toolbarView
    if (!toolbarView) return
    // product-closure U6: the toolbar window sits in the persist:browser-pane
    // partition, so it cannot read the main window's localStorage language
    // cache — the resolved UI language rides the query instead (the same
    // singleton the main window keeps in sync via i18n:changeLanguage).
    const lang = i18n.resolvedLanguage ?? i18n.language ?? 'zh-Hans'
    const query = `instanceId=${encodeURIComponent(instance.id)}&lang=${encodeURIComponent(lang)}`
    let lastError: unknown = null

    for (let attempt = 0; attempt <= TOOLBAR_LOAD_MAX_RETRIES; attempt++) {
      try {
        if (VITE_DEV_SERVER_URL) {
          await toolbarView.webContents.loadURL(`${VITE_DEV_SERVER_URL}/browser-toolbar.html?${query}`)
        } else {
          await toolbarView.webContents.loadFile(
            join(__dirname, 'renderer/browser-toolbar.html'),
            { query: { instanceId: instance.id, lang } },
          )
        }

        if (attempt > 0) {
          mainLog.info(`[browser-pane] toolbar load recovered id=${instance.id} attempt=${attempt + 1}`)
        }
        return
      } catch (error) {
        lastError = error
        const retrying = attempt < TOOLBAR_LOAD_MAX_RETRIES
        mainLog.warn(
          `[browser-pane] toolbar load failed id=${instance.id} attempt=${attempt + 1}/${TOOLBAR_LOAD_MAX_RETRIES + 1}: ${error instanceof Error ? error.message : String(error)}${retrying ? ' (retrying)' : ''}`,
        )

        if (retrying) {
          await this.sleep(TOOLBAR_LOAD_RETRY_DELAY_MS)
        }
      }
    }

    const errorText = lastError instanceof Error ? lastError.message : String(lastError ?? 'unknown error')
    await this.loadToolbarFallback(instance, errorText)
  }

  private async loadToolbarFallback(instance: BrowserInstance, reason: string): Promise<void> {
    const toolbarView = instance.toolbarView
    if (!toolbarView) return
    const safeReason = reason.replace(/[<>&]/g, (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[ch] || ch))
    const html = `<!doctype html>
<html>
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Browser Toolbar Error</title>
    <style>
      html, body { margin: 0; padding: 0; height: 100%; font-family: Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: #fafafb; color: #1f2937; }
      @media (prefers-color-scheme: dark) { html, body { background: #2b292e; color: #e5e7eb; } }
      .wrap { height: 100%; display: flex; align-items: center; justify-content: center; }
      .card { max-width: 640px; margin: 0 20px; padding: 14px 16px; border-radius: 10px; background: rgba(127,127,127,0.12); font-size: 12px; line-height: 1.45; }
      .title { font-weight: 600; margin-bottom: 6px; }
      .muted { opacity: 0.8; }
    </style>
  </head>
  <body>
    <div class="wrap">
      <div class="card">
        <div class="title">Browser toolbar failed to load</div>
        <div class="muted">The page area still works, but toolbar UI is unavailable. Try reopening the browser window.</div>
        <div class="muted" style="margin-top: 8px; word-break: break-word;">Reason: ${safeReason}</div>
      </div>
    </div>
  </body>
</html>`

    try {
      await toolbarView.webContents.loadURL(`data:text/html;charset=UTF-8,${encodeURIComponent(html)}`)
      mainLog.warn(`[browser-pane] Loaded toolbar fallback id=${instance.id}`)
    } catch (error) {
      mainLog.error(`[browser-pane] Failed to load toolbar fallback id=${instance.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms))
  }

  private pushToolbarState(instance: BrowserInstance): void {
    // POO-265 decision A: area tabs have no toolbar page — skip.
    if (!instance.window || !instance.toolbarView) return
    if (instance.window.isDestroyed() || instance.toolbarView.webContents.isDestroyed()) return
    const state = {
      url: instance.currentUrl,
      title: instance.title,
      isLoading: instance.isLoading,
      canGoBack: instance.canGoBack,
      canGoForward: instance.canGoForward,
      themeColor: instance.themeColor,
      ...(instance.sidebarHostWindow && !instance.sidebarHostWindow.isDestroyed() ? { canReturnToSidebar: true } : {}),
      // POO-135: ownership label for the popup toolbar's target-chat chip.
      // Omitted (not null) when the browser is not session-bound so the
      // payload shape stays identical to the pre-POO-135 one for unowned panes.
      ...(this.resolveOwnershipLabel(instance)
        ? { boundSessionName: this.resolveOwnershipLabel(instance) }
        : {}),
    }
    instance.toolbarView.webContents.send(TOOLBAR_CHANNELS.STATE_UPDATE, state)
  }

  /** Register IPC handlers for toolbar actions. Call once at app startup. */
  registerToolbarIpc(): void {
    const findInstance = (instanceId: string): BrowserInstance | undefined => {
      return this.instances.get(instanceId)
    }

    ipcMain.handle(TOOLBAR_CHANNELS.NAVIGATE, async (_event, instanceId: string, url: string) => {
      const inst = findInstance(instanceId)
      if (inst) await this.navigate(inst.id, url)
    })

    ipcMain.handle(TOOLBAR_CHANNELS.GO_BACK, async (_event, instanceId: string) => {
      const inst = findInstance(instanceId)
      if (inst) await this.goBack(inst.id)
    })

    ipcMain.handle(TOOLBAR_CHANNELS.GO_FORWARD, async (_event, instanceId: string) => {
      const inst = findInstance(instanceId)
      if (inst) await this.goForward(inst.id)
    })

    ipcMain.handle(TOOLBAR_CHANNELS.RELOAD, async (_event, instanceId: string) => {
      const inst = findInstance(instanceId)
      if (inst) this.reload(inst.id)
    })

    ipcMain.handle(TOOLBAR_CHANNELS.STOP, async (_event, instanceId: string) => {
      const inst = findInstance(instanceId)
      if (inst) this.stop(inst.id)
    })

    ipcMain.handle(TOOLBAR_CHANNELS.MENU_GEOMETRY, async (_event, instanceId: string, open: boolean, height?: number) => {
      const inst = findInstance(instanceId)
      if (!inst) return

      const normalizedOpen = !!open
      const normalizedHeight = Math.max(0, Math.ceil(Number(height ?? 0)))

      if (!normalizedOpen) {
        this.forceCloseToolbarMenu(inst, 'renderer-close')
        return
      }

      const changed = !inst.toolbarMenuOpen
        || inst.toolbarMenuHeight !== normalizedHeight
        || !inst.toolbarMenuOverlayActive

      if (!changed) return

      inst.toolbarMenuOpen = true
      inst.toolbarMenuHeight = normalizedHeight
      inst.toolbarMenuOverlayActive = true
      this.layoutAllViews(inst)
    })

    ipcMain.handle(TOOLBAR_CHANNELS.RETURN, async (event, instanceId: string) => {
      const inst = findInstance(instanceId)
      // POO-265 decision A: area tabs have no toolbar — the sender check below
      // can never pass for them.
      if (!inst || !inst.toolbarView || event.sender.id !== inst.toolbarView.webContents.id) throw new Error('Browser toolbar does not own this instance')
      const host = inst.sidebarHostWindow
      if (!host || host.isDestroyed()) throw new Error('Browser sidebar host is unavailable')
      this.forceCloseToolbarMenu(inst, 'return-to-sidebar')
      this.requestSidebarOpen(inst, 'return', host)
    })

    ipcMain.handle(TOOLBAR_CHANNELS.HIDE, async (_event, instanceId: string) => {
      const inst = findInstance(instanceId)
      mainLog.info(`[browser-pane] toolbar ipc hide requested instanceId=${instanceId} resolved=${inst?.id ?? 'none'}`)
      if (inst) this.hide(inst.id)
    })

    ipcMain.handle(TOOLBAR_CHANNELS.DESTROY, async (_event, instanceId: string) => {
      const inst = findInstance(instanceId)
      mainLog.info(`[browser-pane] toolbar ipc destroy requested instanceId=${instanceId} resolved=${inst?.id ?? 'none'}`)
      if (inst) await this.requestDestroy(inst.id)
    })

    mainLog.info('[browser-pane] Toolbar IPC handlers registered')
  }

  // ---------------------------------------------------------------------------
  // Capability IPC — dispatcher for the `client:browser:invoke` WS capability.
  //
  // Sits between the preload bridge (which receives the WS request from the
  // remote server) and the real BrowserPaneManager. It rewrites session IDs to
  // an owner-key namespace, refuses any instance ID not owned by the calling
  // (workspaceId, sessionId), and blocks unsafe methods like `uploadFile` or
  // (optionally) `evaluate`.
  // ---------------------------------------------------------------------------

  /** Register the `__browser:invoke` IPC handler. Call once at app startup. */
  registerCapabilityIpc(): void {
    ipcMain.handle('__browser:invoke', async (event, req: BrowserCapabilityRequest) => {
      const host = this.windowManager?.getWindowByWebContentsId(event.sender.id) ?? undefined
      return await this.dispatchCapability(req, host)
    })
    mainLog.info('[browser-pane] Capability IPC handler registered')
  }

  /** Owner-key namespacing: remote sessions can't collide with local sessions. */
  private toOwnerKey(workspaceId: string, sessionId: string): string {
    return `remote:${workspaceId}:${sessionId}`
  }

  private isRemoteOwnerKey(value: string | null | undefined): value is string {
    return isBrowserOwnerKey(value)
  }

  /**
   * POO-265 U1b r2 (review #5): the owner-key normalization lives in ONE
   * place — `@polo-ai/server-core/domain/browser-owner-key` — because the
   * session-scoped window lifecycle (server-core) must normalize with the
   * exact same rule (server-core cannot import electron main). These two
   * private wrappers only keep the internal call sites unchanged.
   */
  private parseOwnerKey(value: string): { workspaceId: string; sessionId: string } | null {
    return parseBrowserOwnerKey(value)
  }

  /** `remote:<ws>:<sid>` → `<sid>`; non-owner keys pass through unchanged. */
  private stripOwnerKeyPrefix(value: string): string {
    return stripBrowserOwnerKeyPrefix(value)
  }

  /** Replace `remote:${ws}:${sid}` owner-keys with raw `sid` on outbound payloads. */
  private stripOwnerKeysInPlace<T extends Partial<BrowserInstanceInfo>>(info: T): T {
    if (this.isRemoteOwnerKey(info.boundSessionId)) {
      info.boundSessionId = this.parseOwnerKey(info.boundSessionId)!.sessionId
    }
    if (this.isRemoteOwnerKey(info.ownerSessionId)) {
      info.ownerSessionId = this.parseOwnerKey(info.ownerSessionId)!.sessionId
    }
    return info
  }

  /**
   * Throws `BROWSER_INSTANCE_NOT_OWNED` unless the instance belongs to `ownerKey`.
   * Called by every dispatcher branch that accepts an instanceId — including read-only ones.
   * U1b decision B: USER tabs are refused unconditionally (same coded error,
   * no new protocol) — even when the requesting session matches their
   * `ownerSessionId`, a user-opened tab is never agent-drivable.
   * U1b r1 fix (review #5): the user-tab refusal is byte-identical to the
   * not-found reply (same code AND same message). Instance ids are the
   * sequential `browser-N`, so a distinguishable reply would let a remote
   * agent probe how many user tabs exist.
   */
  private requireOwnedInstance(instanceId: string, ownerKey: string): void {
    const instance = this.instances.get(instanceId)
    if (!instance || !this.isInstanceAlive(instance) || instance.role === 'user') {
      throw new CodedError('BROWSER_INSTANCE_NOT_OWNED', `Browser instance "${instanceId}" not found.`)
    }
    const owned = instance.boundSessionId === ownerKey || instance.ownerSessionId === ownerKey
    if (!owned) {
      throw new CodedError('BROWSER_INSTANCE_NOT_OWNED',
        `Browser instance "${instanceId}" is not owned by this session.`)
    }
  }

  /**
   * Session-scoped listInstances — never returns workspace-wide windows to a
   * remote agent. U1b decision B: user-opened area tabs are excluded too (an
   * agent cannot even SEE them; entries without `role` — legacy instances and
   * bound agent tabs — pass unchanged).
   */
  private listInstancesForOwner(ownerKey: string): BrowserInstanceInfo[] {
    const infos: BrowserInstanceInfo[] = []
    for (const instance of this.instances.values()) {
      if (!this.isInstanceAlive(instance)) {
        this.cleanupDestroyedInstance(instance, 'listInstancesForOwner')
        continue
      }
      if (instance.role === 'user') continue
      const owned = instance.boundSessionId === ownerKey || instance.ownerSessionId === ownerKey
      if (!owned) continue
      infos.push(this.stripOwnerKeysInPlace(this.toInfo(instance)))
    }
    return infos
  }

  /**
   * Extract a plain {@link BrowserInstanceSnapshot} from a live `BrowserInstance`.
   *
   * `this.getInstance(id)` returns the full instance, which has non-cloneable
   * Electron native references (`window: BrowserWindow`, `pageView: BrowserView`,
   * `toolbarView`, ...). When we ship the result back over the `__browser:invoke`
   * IPC channel, Electron's structured-clone serializer throws
   * "An object could not be cloned" — see the user-reported bug on the remote
   * bridge path. Always pass the live instance through this helper before
   * returning over IPC.
   */
  private toSnapshot(instance: BrowserInstance): BrowserInstanceSnapshot {
    return {
      ownerType: instance.ownerType,
      ownerSessionId: instance.ownerSessionId,
      isVisible: instance.isVisible,
      title: instance.title,
      currentUrl: instance.currentUrl,
    }
  }

  private toScreenshotWire(result: BrowserScreenshotResult): ScreenshotResultWire {
    const buf = result.imageBuffer
    return {
      imageFormat: result.imageFormat,
      imageBytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
      metadata: result.metadata,
    }
  }

  /** Main dispatcher. Strongly-typed `switch` over `IBrowserPaneManager` methods. */
  private async dispatchCapability(req: BrowserCapabilityRequest, hostWindow?: BrowserWindow): Promise<unknown> {
    if (!req || req.v !== 1) {
      throw new CodedError('HANDLER_ERROR',
        `Unsupported browser capability request shape (v=${(req as { v?: unknown })?.v}).`)
    }
    const ownerKey = this.toOwnerKey(req.workspaceId, req.sessionId)
    const args = req.args ?? []

    // The remote workspace id differs from the local mirror id. Preserve
    // the actual capability sender instead of guessing from the focused window.
    const createSessionBrowser = (show: boolean, presentIfActive = false): string => {
      const id = this.createForSession(ownerKey, { show: false, allowReuseManual: false, workspaceId: req.workspaceId })
      const instance = this.instances.get(id)
      if (instance && hostWindow) instance.sidebarHostWindow = hostWindow
      if (show) this.focus(id, hostWindow)
      else if (presentIfActive && instance) this.requestAutomaticPresentation(instance, hostWindow)
      return id
    }

    switch (req.method) {
      case 'createForSession': {
        const [, options] = args as [string, { show?: boolean; presentIfActive?: boolean } | undefined]
        return createSessionBrowser(options?.show ?? false, options?.presentIfActive ?? false)
      }
      case 'getOrCreateForSession':
        return createSessionBrowser(false)
      case 'focusBoundForSession':
        return createSessionBrowser(true)
      case 'destroyForSession':
        this.destroyForSession(ownerKey)
        return undefined
      case 'clearVisualsForSession':
        await this.clearVisualsForSession(ownerKey)
        return undefined
      case 'unbindAllForSession':
        this.unbindAllForSession(ownerKey)
        return undefined
      case 'setAgentControl': {
        const [, meta] = args as [string, { displayName?: string; intent?: string }]
        this.setAgentControl(ownerKey, meta, { workspaceId: req.workspaceId })
        return undefined
      }
      case 'clearAgentControl':
        this.clearAgentControl(ownerKey)
        return undefined
      // POO-265 U3a/U3b (decision E): the server's browser-control mode
      // transitions to a BLOCKING mode arrive through this optional method
      // (positional args [sessionId, mode]). An old desktop answers
      // HANDLER_ERROR ("Unknown browser capability method") — that is the
      // U3a remote-bridge degradation case, not ours to handle. 'none' never
      // arrives here (the server uses clearAgentControl for hand-back).
      case 'setAgentControlState': {
        const [, mode] = args as [string, AgentBrowserControlCommand]
        this.setAgentControlState(ownerKey, mode)
        return undefined
      }

      // -- Mixed (instanceId + optional sessionId) ----------------------------
      case 'clearAgentControlForInstance': {
        const [instanceId, sessionId] = args as [string, string | undefined]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.clearAgentControlForInstance(
          instanceId,
          sessionId !== undefined ? ownerKey : undefined,
        )
      }

      // -- Instance-id only ----------------------------------------------------
      case 'getInstance': {
        const [instanceId] = args as [string]
        this.requireOwnedInstance(instanceId, ownerKey)
        const live = this.getInstance(instanceId)
        if (!live) return undefined
        // `getInstance` returns the live BrowserInstance (which embeds non-
        // cloneable Electron native objects). Project to a plain snapshot
        // before crossing the IPC boundary.
        return this.stripOwnerKeysInPlace(this.toSnapshot(live))
      }
      case 'listInstances':
        return this.listInstancesForOwner(ownerKey)
      case 'bindSession': {
        const [instanceId] = args as [string, string]
        this.requireOwnedInstance(instanceId, ownerKey)
        this.bindSession(instanceId, ownerKey, { workspaceId: req.workspaceId })
        return undefined
      }
      case 'focus': {
        const [instanceId] = args as [string]
        this.requireOwnedInstance(instanceId, ownerKey)
        this.focus(instanceId, hostWindow)
        return undefined
      }
      case 'hide': {
        const [instanceId] = args as [string]
        this.requireOwnedInstance(instanceId, ownerKey)
        this.hide(instanceId)
        return undefined
      }
      case 'destroyInstance': {
        const [instanceId] = args as [string]
        this.requireOwnedInstance(instanceId, ownerKey)
        this.destroyInstance(instanceId)
        return undefined
      }

      // -- Navigation ----------------------------------------------------------
      case 'navigate': {
        const [instanceId, url] = args as [string, string]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.navigate(instanceId, url)
      }
      case 'goBack': {
        const [instanceId] = args as [string]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.goBack(instanceId)
      }
      case 'goForward': {
        const [instanceId] = args as [string]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.goForward(instanceId)
      }

      // -- Interaction ---------------------------------------------------------
      case 'cancelBrowserAction': {
        const [instanceId,handle]=args as [string,string]
        this.requireOwnedInstance(instanceId,ownerKey)
        return this.cancelBrowserAction(instanceId,handle)
      }
      case 'executeAuthorizedAction': {
        const [instanceId,parts,facts,method,values,handle,expiresAt]=args as [string,string[],BrowserActionFacts,string,unknown[],string,number]
        this.requireOwnedInstance(instanceId,ownerKey)
        // POO-400 risk R4: this channel serves REMOTE agents and forwards the
        // authorized dispatch without inspecting the method — the new native
        // `upload` mapping would otherwise bypass the uploadFile refusal
        // below. Local topology never enters here.
        if(method==='upload')throw new BrowserActionNotDispatched('[BROWSER_PRE_DISPATCH] File upload from a remote agent is not supported; nothing was executed')
        return this.executeAuthorizedAction(instanceId,parts,facts,method,values,handle,expiresAt)
      }
      case 'inspectBrowserAction': {
        const [instanceId, parts] = args as [string, string[]]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.inspectBrowserAction(instanceId, parts)
      }
      case 'getAccessibilitySnapshot': {
        const [instanceId] = args as [string]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.getAccessibilitySnapshot(instanceId)
      }
      case 'clickElement': {
        const [instanceId, ref, options] = args as [
          string, string,
          { waitFor?: 'none' | 'navigation' | 'network-idle'; timeoutMs?: number } | undefined,
        ]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.clickElement(instanceId, ref, options)
      }
      case 'clickAtCoordinates': {
        const [instanceId, x, y] = args as [string, number, number]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.clickAtCoordinates(instanceId, x, y)
      }
      case 'drag': {
        const [instanceId, x1, y1, x2, y2] = args as [string, number, number, number, number]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.drag(instanceId, x1, y1, x2, y2)
      }
      case 'fillElement': {
        const [instanceId, ref, value] = args as [string, string, string]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.fillElement(instanceId, ref, value)
      }
      case 'typeText': {
        const [instanceId, text] = args as [string, string]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.typeText(instanceId, text)
      }
      case 'selectOption': {
        const [instanceId, ref, value] = args as [string, string, string]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.selectOption(instanceId, ref, value)
      }
      case 'sendKey': {
        const [instanceId, keyArgs] = args as [string, BrowserKeyArgs]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.sendKey(instanceId, keyArgs)
      }
      case 'scroll': {
        const [instanceId, direction, amount] = args as [
          string, 'up' | 'down' | 'left' | 'right', number | undefined,
        ]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.scroll(instanceId, direction, amount)
      }
      case 'waitFor': {
        const [instanceId, waitArgs] = args as [string, BrowserWaitArgs]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.waitFor(instanceId, waitArgs)
      }
      case 'evaluate': {
        const [instanceId, expression] = args as [string, string]
        this.requireOwnedInstance(instanceId, ownerKey)
        if (!getAllowRemoteEvaluate()) {
          throw new CodedError('BROWSER_REMOTE_EVALUATE_BLOCKED',
            'JavaScript evaluation from remote agents is disabled in this client.')
        }
        return this.evaluate(instanceId, expression)
      }
      // POO-478: the read-only text read rides the remote capability WITHOUT
      // the evaluate gate — like getAccessibilitySnapshot it is a read, it
      // never executes anything on the page.
      case 'readText': {
        const [instanceId, ref] = args as [string, string | undefined]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.readText(instanceId, ref)
      }

      // -- Clipboard -----------------------------------------------------------
      case 'setClipboard': {
        const [instanceId, text] = args as [string, string]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.setClipboard(instanceId, text)
      }
      case 'getClipboard': {
        const [instanceId] = args as [string]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.getClipboard(instanceId)
      }

      // -- Capture / introspection --------------------------------------------
      case 'screenshot': {
        const [instanceId, options] = args as [string, BrowserScreenshotOptions | undefined]
        this.requireOwnedInstance(instanceId, ownerKey)
        const result = await this.screenshot(instanceId, options)
        return this.toScreenshotWire(result)
      }
      case 'screenshotRegion': {
        const [instanceId, target] = args as [string, BrowserScreenshotRegionTarget]
        this.requireOwnedInstance(instanceId, ownerKey)
        const result = await this.screenshotRegion(instanceId, target)
        return this.toScreenshotWire(result)
      }
      case 'getConsoleLogs': {
        const [instanceId, options] = args as [string, BrowserConsoleOptions | undefined]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.getConsoleLogs(instanceId, options)
      }
      case 'getNetworkLogs': {
        const [instanceId, options] = args as [string, BrowserNetworkOptions | undefined]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.getNetworkLogs(instanceId, options)
      }
      case 'windowResize': {
        const [instanceId, width, height] = args as [string, number, number]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.windowResize(instanceId, width, height)
      }
      case 'getDownloads': {
        const [instanceId, options] = args as [string, BrowserDownloadOptions | undefined]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.getDownloads(instanceId, options)
      }
      case 'uploadFile':
        throw new CodedError('BROWSER_REMOTE_UPLOAD_NOT_SUPPORTED',
          'File upload from a remote agent is not supported yet. Ask the user to attach the file to the session.')
      case 'detectSecurityChallenge': {
        const [instanceId] = args as [string]
        this.requireOwnedInstance(instanceId, ownerKey)
        return this.detectSecurityChallenge(instanceId)
      }

      default: {
        const method = (req as { method?: unknown }).method
        throw new CodedError('HANDLER_ERROR', `Unknown browser capability method: ${String(method)}`)
      }
    }
  }

  private markToolbarReady(instance: BrowserInstance, reason: string): void {
    // POO-265 decision A: alive = page webContents alive (never called for
    // area tabs — they have no toolbar page).
    if (instance.toolbarReady || !this.isInstanceAlive(instance)) return

    instance.toolbarReady = true
    mainLog.info(`[browser-pane] toolbar ready id=${instance.id} reason=${reason}`)

    const shouldShowNow = instance.showOnCreate || instance.pendingShowOnReady
    if (!shouldShowNow) return

    const tokenAtReady = instance.pendingShowToken
    const explicitPopup = instance.pendingShowOnReady
    instance.pendingShowOnReady = false

    if (!this.isInstanceAlive(instance)) return
    if (instance.pendingShowToken !== tokenAtReady) return

    instance.showOnCreate = false
    if (explicitPopup) this.focusPopup(instance.id)
    else this.focus(instance.id)
  }

  // ---------------------------------------------------------------------------
  // Agent Control — persistent overlay while agent is using the browser
  // ---------------------------------------------------------------------------

  /**
   * Activate or update the agent control overlay on the browser instance
   * bound to the given session. Called from sessions.ts on browser_* tool_start events.
   */
  setAgentControl(
    sessionId: string,
    meta: { displayName?: string; intent?: string },
    options?: { workspaceId?: string | null },
  ): void {
    for (const instance of this.instances.values()) {
      if (instance.boundSessionId === sessionId) {
        const wasActive = !!instance.agentControl?.active
        instance.agentControl = {
          active: true,
          sessionId,
          displayName: meta.displayName,
          intent: meta.intent,
          mode: 'none',
        }

        // Backfill workspaceId for instances that were created before the
        // workspace was known (legacy callers / pre-workspaceId code paths).
        // U1b r1 fix (review #1): an area tab's backfill moves the area key
        // and the session → area index entry along with the stamp; legacy
        // instances have no bookkeeping and write the field directly.
        if (options?.workspaceId !== undefined && instance.workspaceId === null) {
          if (this.isAreaTab(instance)) {
            this.setAreaTabWorkspace(instance, options.workspaceId)
          } else {
            instance.workspaceId = options.workspaceId
          }
        }

        // POO-265 U3b (decision E / Spec D8 自动呈现): fire the presentation
        // jump exactly once per 未激活 → 激活 transition. An UPDATE of an
        // already-active control (new intent text) must not re-present. The
        // handler layer forwards this into the area manager's
        // `presentInstance(id, host, 'automatic')` (once-per-tab gating and
        // the current-session check live there).
        if (!wasActive) {
          try {
            this.agentControlActivatedCallback?.(instance.id, this.displayHostOf(instance))
          } catch (error) {
            mainLog.warn(`[browser-pane] onAgentControlActivated callback failed id=${instance.id}: ${error instanceof Error ? error.message : String(error)}`)
          }
        }

        const label = this.getAgentControlLabel(instance.agentControl)

        this.reapplyAgentControlVisual(instance)
        this.emitStateChange(instance)

        mainLog.info(`[browser-pane] agent control activated session=${sessionId} label=${label}`)
        return
      }
    }
  }

  /**
   * POO-265 U3b (decision E): desktop mirror of the server's browser-control
   * mode. The server calls this through the optional capability method
   * `setAgentControlState` (dispatchCapability) on every none → taken_over /
   * stopped transition; `'none'` flows through the existing
   * `clearAgentControl` instead. An instance without an ACTIVE control is a
   * no-op (the takeover is stale — there is nothing operating), and an
   * unchanged mode is a silent no-op.
   */
  setAgentControlState(sessionId: string, mode: AgentBrowserControlCommand): void {
    // POO-265 U3b r1 (review minor 6): validate the mode against the closed
    // set before touching any instance, then walk ALL bound instances — an
    // early return on the first match could strand later mirrors of the same
    // session. (Note: `setAgentControl` still early-returns on its first
    // match; that is pre-U3b-r1 behavior, left untouched here.)
    const validModes: readonly AgentBrowserControlMode[] = ['none', 'taken_over', 'stopped']
    if (!validModes.includes(mode)) {
      mainLog.warn(`[browser-pane] setAgentControlState ignored (invalid mode) session=${sessionId} mode=${String(mode)}`)
      return
    }
    let applied = 0
    for (const instance of this.instances.values()) {
      if (instance.boundSessionId !== sessionId) continue
      const control = instance.agentControl
      if (!control?.active) {
        mainLog.warn(`[browser-pane] setAgentControlState ignored for instance (no active control) id=${instance.id} session=${sessionId} mode=${mode}`)
        continue
      }
      if (control.mode === mode) continue
      instance.agentControl = { ...control, mode }
      // taken_over / stopped unlock the page (input lock off) and switch the
      // capsule (taken_over) or hide it (stopped — overlay stays hidden while
      // mode !== 'none'; the state broadcast already told the renderer).
      this.reapplyAgentControlVisual(instance)
      this.emitStateChange(instance)
      applied += 1
    }
    if (applied > 0) {
      mainLog.info(`[browser-pane] agent control mode set session=${sessionId} mode=${mode} instances=${applied}`)
    } else {
      mainLog.warn(`[browser-pane] setAgentControlState was a no-op session=${sessionId} mode=${mode}`)
    }
  }

  /**
   * POO-265 U3b (decision E / Spec D8): is this tab currently OPERATED BY THE
   * ASSISTANT (`agentControl.active && mode === 'none'`)? The user-side
   * browserPane navigate/goBack/goForward/reload handlers refuse such tabs
   * with `BROWSER_AGENT_OPERATING`; the assistant's own capability channel
   * (`dispatchCapability`) is deliberately NOT gated by this.
   */
  isAssistantOperating(id: string): boolean {
    const instance = this.instances.get(id)
    if (!instance) return false
    const control = instance.agentControl
    return !!control?.active && control.mode === 'none'
  }

  /**
   * POO-265 U3b: overlay IPC — the capsule's 接管 / 交还 / 停止 buttons.
   * Every handler validates `event.sender` against the registered overlay
   * webContents BEFORE touching anything, then routes through the injected
   * invoker (main → sessions.browserControl RPC: takeover → 'taken_over',
   * hand-back → 'none', stop → 'stopped').
   */
  registerOverlayIpc(invokeBrowserControl: BrowserControlInvoker): void {
    const requireOverlayInstance = (event: Electron.IpcMainInvokeEvent): BrowserInstance => {
      const instanceId = this.overlayWebContentsById.get(event.sender.id)
      const instance = instanceId ? this.instances.get(instanceId) : undefined
      if (!instance || instance.nativeOverlayView?.webContents.id !== event.sender.id) {
        throw new Error('Browser overlay does not own this sender')
      }
      return instance
    }
    const handleControl = async (event: Electron.IpcMainInvokeEvent, mode: AgentBrowserControlMode): Promise<{ mode: AgentBrowserControlMode }> => {
      const instance = requireOverlayInstance(event)
      if (!instance.boundSessionId) {
        throw new Error(`Browser overlay instance has no bound session (instance: ${instance.id})`)
      }
      return await invokeBrowserControl({ sessionKey: instance.boundSessionId, workspaceId: instance.workspaceId, mode })
    }

    ipcMain.handle(OVERLAY_CHANNELS.TAKE_OVER, (event) => handleControl(event, 'taken_over'))
    ipcMain.handle(OVERLAY_CHANNELS.HAND_BACK, (event) => handleControl(event, 'none'))
    ipcMain.handle(OVERLAY_CHANNELS.STOP, (event) => handleControl(event, 'stopped'))
    mainLog.info('[browser-pane] Overlay IPC handlers registered')
  }

  /**
   * Clear the agent control overlay for the given session.
   * Called on explicit browser_tool release and session/window teardown.
   */
  clearAgentControl(sessionId: string): void {
    for (const instance of this.instances.values()) {
      if (instance.boundSessionId === sessionId && instance.agentControl?.active) {
        instance.agentControl = null
        this.applyAgentControlLock(instance, false)
        this.updateNativeOverlayState(instance)
        this.emitStateChange(instance)
        mainLog.info(`[browser-pane] agent control released session=${sessionId}`)
      }
    }
  }

  clearAgentControlForInstance(instanceId: string, sessionId?: string): { released: boolean; reason?: string } {
    const instance = this.instances.get(instanceId)
    if (!instance) {
      return { released: false, reason: `Browser window "${instanceId}" not found.` }
    }

    if (sessionId) {
      if (instance.boundSessionId && instance.boundSessionId !== sessionId) {
        return { released: false, reason: `Browser window "${instanceId}" is locked to session ${instance.boundSessionId}.` }
      }

      if (!instance.boundSessionId && instance.ownerSessionId && instance.ownerSessionId !== sessionId) {
        return { released: false, reason: `Browser window "${instanceId}" is currently owned by session ${instance.ownerSessionId}.` }
      }
    }

    if (!instance.agentControl?.active) {
      return { released: false, reason: 'No active agent overlay on the target window.' }
    }

    instance.agentControl = null
    this.applyAgentControlLock(instance, false)
    this.updateNativeOverlayState(instance)
    this.emitStateChange(instance)
    mainLog.info(`[browser-pane] agent control released instance=${instanceId}${sessionId ? ` session=${sessionId}` : ''}`)

    return { released: true }
  }

  /**
   * Extract a theme color from the page using Safari 26-style heuristics.
   * Priority: media-aware theme-color meta → elementsFromPoint (fixed/sticky headers) → body/html bg.
   * All colors pass through (including white/black) — contrast is handled by the renderer.
   * Guards against stale extraction (URL change during async executeJavaScript).
   */
  private async extractThemeColor(instance: BrowserInstance): Promise<void> {
    if (instance.themeColor) return // already set by did-change-theme-color or observer
    const urlAtStart = instance.currentUrl
    try {
      const color = await instance.pageView.webContents.executeJavaScript(`(${THEME_COLOR_EXTRACTOR_FN})()`)
      // Guard: if user navigated away during extraction, discard stale result
      if (instance.currentUrl !== urlAtStart) return
      if (typeof color === 'string' && color.length > 0) {
        this.applyThemeColor(instance, color)
      }
    } catch {
      // page destroyed or JS error — ignore
    }
  }

  private applyThemeColor(instance: BrowserInstance, color: string | null): void {
    if (instance.themeColor === color) return
    instance.themeColor = color
    if (instance.window && !instance.window.isDestroyed() && instance.toolbarView && !instance.toolbarView.webContents.isDestroyed()) {
      instance.toolbarView.webContents.send(TOOLBAR_CHANNELS.THEME_COLOR, color)
    }
    this.emitStateChange(instance)
  }

  private installThemeObserver(instance: BrowserInstance, allowRetry = true): void {
    const token = `${Date.now()}-${Math.random().toString(36).slice(2)}`
    const urlAtInstall = instance.currentUrl
    instance.themeObserverToken = token

    void instance.pageView.webContents.executeJavaScript(`
      (() => {
        const token = ${JSON.stringify(token)};
        const prefix = ${JSON.stringify(THEME_COLOR_SIGNAL_PREFIX)} + token + ':';
        const nullSentinel = ${JSON.stringify(THEME_COLOR_NULL_SENTINEL)};
        const extractThemeColor = ${THEME_COLOR_EXTRACTOR_FN};

        const w = window;
        const previousCleanup = w.__POLO_AI_THEME_OBSERVER_CLEANUP__;
        if (typeof previousCleanup === 'function') {
          try { previousCleanup(); } catch {}
        }

        let lastColor = '__unset__';
        let rafId = 0;
        let timerId = 0;
        let lastRunAt = 0;
        const minIntervalMs = ${THEME_OBSERVER_MIN_INTERVAL_MS};

        const clearScheduled = () => {
          if (timerId) {
            clearTimeout(timerId);
            timerId = 0;
          }
          if (rafId) {
            cancelAnimationFrame(rafId);
            rafId = 0;
          }
        };

        const emit = (color) => {
          const normalized = typeof color === 'string' && color.length > 0 ? color : null;
          if (normalized === lastColor) return;
          lastColor = normalized;
          console.info(prefix + (normalized ?? nullSentinel));
        };

        const run = () => {
          rafId = 0;
          lastRunAt = Date.now();
          try {
            emit(extractThemeColor());
          } catch {}
        };

        const schedule = () => {
          if (rafId || timerId) return;
          const waitMs = Math.max(0, minIntervalMs - (Date.now() - lastRunAt));
          if (waitMs > 0) {
            timerId = setTimeout(() => {
              timerId = 0;
              rafId = requestAnimationFrame(run);
            }, waitMs);
            return;
          }
          rafId = requestAnimationFrame(run);
        };

        const onScroll = () => schedule();
        const onResize = () => schedule();
        const onMutation = () => schedule();

        const headObserver = new MutationObserver(onMutation);
        if (document.head) {
          headObserver.observe(document.head, {
            subtree: true,
            childList: true,
            attributes: true,
            attributeFilter: ['name', 'content', 'media'],
          });
        }

        const rootObserver = new MutationObserver(onMutation);
        if (document.documentElement) {
          rootObserver.observe(document.documentElement, {
            attributes: true,
            attributeFilter: ['class', 'style'],
          });
        }
        if (document.body) {
          rootObserver.observe(document.body, {
            attributes: true,
            attributeFilter: ['class', 'style'],
          });
        }

        w.addEventListener('scroll', onScroll, { passive: true });
        w.addEventListener('resize', onResize, { passive: true });

        const mql = w.matchMedia('(prefers-color-scheme: dark)');
        const onSchemeChange = () => schedule();
        if (typeof mql.addEventListener === 'function') mql.addEventListener('change', onSchemeChange);
        else if (typeof mql.addListener === 'function') mql.addListener(onSchemeChange);

        w.__POLO_AI_THEME_OBSERVER_CLEANUP__ = () => {
          headObserver.disconnect();
          rootObserver.disconnect();
          w.removeEventListener('scroll', onScroll);
          w.removeEventListener('resize', onResize);
          if (typeof mql.removeEventListener === 'function') mql.removeEventListener('change', onSchemeChange);
          else if (typeof mql.removeListener === 'function') mql.removeListener(onSchemeChange);
          clearScheduled();
        };

        // Fast first color for initial toolbar paint and after SPA route changes
        schedule();
      })()
    `).catch(() => {
      if (!allowRetry) return
      setTimeout(() => {
        if (!this.instances.has(instance.id)) return
        if (instance.currentUrl !== urlAtInstall) return
        if (instance.themeObserverToken !== token) return
        this.installThemeObserver(instance, false)
      }, 120)
    })
  }

  private scheduleEarlyThemeExtraction(instance: BrowserInstance, urlAtSchedule: string): void {
    setTimeout(() => {
      if (!this.instances.has(instance.id)) return
      if (instance.currentUrl !== urlAtSchedule) return
      void this.extractThemeColor(instance)
    }, EARLY_THEME_EXTRACTION_DELAY_MS)
  }

  private getInstanceByWebContentsId(webContentsId: number): BrowserInstance | undefined {
    for (const instance of this.instances.values()) {
      // Review r2 N-5: a view whose page died with its window has no webContents.
      if (instance.pageView.webContents?.id === webContentsId) return instance
    }
    return undefined
  }

  private registerPopupWindow(parentInstance: BrowserInstance, popupWindow: BrowserWindow, sourceUrl?: string): void {
    const popupWcId = popupWindow.webContents.id
    const existingParent = this.popupParentByWebContentsId.get(popupWcId)
    if (existingParent && existingParent !== parentInstance.id) {
      this.unregisterPopupWindow(popupWindow, 'reparented')
    }

    let popups = this.popupWindowsByParentInstanceId.get(parentInstance.id)
    if (!popups) {
      popups = new Set<BrowserWindow>()
      this.popupWindowsByParentInstanceId.set(parentInstance.id, popups)
    }

    popups.add(popupWindow)
    this.popupParentByWebContentsId.set(popupWcId, parentInstance.id)

    const initialUrl = sourceUrl || popupWindow.webContents.getURL?.() || 'about:blank'
    mainLog.info(
      `[browser-pane] popup created parent=${parentInstance.id} popupWebContentsId=${popupWcId}`,
      describeUrlForLog(initialUrl),
    )

    popupWindow.webContents.on('did-navigate', (_event, urlFromEvent) => {
      const popupUrl = typeof popupWindow.webContents.getURL === 'function'
        ? popupWindow.webContents.getURL()
        : (urlFromEvent || initialUrl)
      mainLog.info(
        `[browser-pane] popup did-navigate parent=${parentInstance.id} popupWebContentsId=${popupWcId}`,
        describeUrlForLog(popupUrl),
      )
    })

    popupWindow.webContents.on('did-redirect-navigation', (_event, popupUrl, isInPlace, isMainFrame) => {
      mainLog.info(
        `[browser-pane] popup redirect parent=${parentInstance.id} popupWebContentsId=${popupWcId} inPlace=${isInPlace} mainFrame=${isMainFrame}`,
        describeUrlForLog(popupUrl),
      )
    })

    popupWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame) return
      mainLog.warn(
        `[browser-pane] popup did-fail-load parent=${parentInstance.id} popupWebContentsId=${popupWcId} code=${errorCode} error=${errorDescription}`,
        describeUrlForLog(validatedURL),
      )
    })

    popupWindow.on('closed', () => {
      this.unregisterPopupWindow(popupWindow, 'closed')
    })
  }

  private unregisterPopupWindow(popupWindow: BrowserWindow, reason: 'closed' | 'parent_destroy' | 'reparented'): void {
    const popupWcId = popupWindow.webContents.id
    const parentId = this.popupParentByWebContentsId.get(popupWcId)
    if (!parentId) return

    this.popupParentByWebContentsId.delete(popupWcId)

    const popups = this.popupWindowsByParentInstanceId.get(parentId)
    if (popups) {
      popups.delete(popupWindow)
      if (popups.size === 0) {
        this.popupWindowsByParentInstanceId.delete(parentId)
      }
    }

    mainLog.info(`[browser-pane] popup closed parent=${parentId} popupWebContentsId=${popupWcId} reason=${reason}`)
  }

  private closePopupsForParent(parentId: string, reason: 'parent_destroy'): void {
    const popups = this.popupWindowsByParentInstanceId.get(parentId)
    if (!popups || popups.size === 0) return

    for (const popupWindow of Array.from(popups)) {
      const popupWcId = popupWindow.webContents.id
      this.unregisterPopupWindow(popupWindow, reason)
      try {
        if (!popupWindow.isDestroyed()) {
          popupWindow.destroy()
        }
      } catch (error) {
        mainLog.warn(
          `[browser-pane] popup destroy failed parent=${parentId} popupWebContentsId=${popupWcId} reason=${reason} error=${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
  }

  private pushNetworkLog(instance: BrowserInstance, entry: BrowserNetworkEntry): void {
    instance.networkLogs.push(entry)
    if (instance.networkLogs.length > MAX_NETWORK_LOG_ENTRIES) {
      instance.networkLogs.splice(0, instance.networkLogs.length - MAX_NETWORK_LOG_ENTRIES)
    }
  }

  private pushDownloadLog(instance: BrowserInstance, entry: BrowserDownloadEntry): void {
    instance.downloads.push(entry)
    if (instance.downloads.length > MAX_DOWNLOAD_LOG_ENTRIES) {
      instance.downloads.splice(0, instance.downloads.length - MAX_DOWNLOAD_LOG_ENTRIES)
    }
  }

  private resolveDownloadsDir(instance: BrowserInstance): string {
    const sessionId = instance.boundSessionId ?? instance.ownerSessionId
    if (sessionId && this.sessionPathResolver) {
      const sessionPath = this.sessionPathResolver(sessionId)
      if (sessionPath) {
        const dir = join(sessionPath, 'downloads')
        mkdirSync(dir, { recursive: true })
        return dir
      }
    }
    // Fallback: OS downloads folder for manual/unbound windows
    return app.getPath('downloads')
  }

  private uniqueFilename(dir: string, filename: string): string {
    if (!existsSync(join(dir, filename))) return filename
    const { name, ext } = parsePath(filename)
    let counter = 1
    while (existsSync(join(dir, `${name}_${counter}${ext}`))) {
      counter++
    }
    return `${name}_${counter}${ext}`
  }

  private setupSessionObservers(ses: ElectronSession): void {
    if (this.partitionObserversInitialized) return
    this.partitionObserversInitialized = true

    ses.webRequest.onBeforeRequest((details, callback) => {
      const wcId = details.webContentsId
      if (typeof wcId === 'number' && wcId > 0) {
        const current = this.inFlightRequestsByWebContentsId.get(wcId) ?? 0
        this.inFlightRequestsByWebContentsId.set(wcId, current + 1)
        this.lastNetworkActivityByWebContentsId.set(wcId, Date.now())
      }
      callback({})
    })

    ses.webRequest.onCompleted((details) => {
      const wcId = details.webContentsId
      if (typeof wcId !== 'number' || wcId <= 0) return

      const current = this.inFlightRequestsByWebContentsId.get(wcId) ?? 0
      this.inFlightRequestsByWebContentsId.set(wcId, Math.max(0, current - 1))
      this.lastNetworkActivityByWebContentsId.set(wcId, Date.now())

      const instance = this.getInstanceByWebContentsId(wcId)
      if (!instance) return

      this.pushNetworkLog(instance, {
        timestamp: Date.now(),
        method: details.method ?? 'GET',
        url: details.url ?? '',
        status: details.statusCode ?? 0,
        resourceType: String(details.resourceType ?? 'unknown'),
        ok: (details.statusCode ?? 0) >= 200 && (details.statusCode ?? 0) < 400,
      })
    })

    ses.webRequest.onErrorOccurred((details) => {
      const wcId = details.webContentsId
      if (typeof wcId !== 'number' || wcId <= 0) return

      const current = this.inFlightRequestsByWebContentsId.get(wcId) ?? 0
      this.inFlightRequestsByWebContentsId.set(wcId, Math.max(0, current - 1))
      this.lastNetworkActivityByWebContentsId.set(wcId, Date.now())

      const instance = this.getInstanceByWebContentsId(wcId)
      if (!instance) return

      this.pushNetworkLog(instance, {
        timestamp: Date.now(),
        method: details.method ?? 'GET',
        url: details.url ?? '',
        status: 0,
        resourceType: String(details.resourceType ?? 'unknown'),
        ok: false,
      })
    })

    this.attachDownloadObserver(ses, { requireUserGesture: false })
  }

  /**
   * The shared will-download behavior (auto-save into the instance's
   * downloads dir, log entry, terminal event push). The browser partition
   * keeps its historical semantics (`requireUserGesture: false`); the
   * POO-265 U8 file-tab session requires a user gesture — Plan decision F
   * "会话级安装": a download without `item.hasUserGesture()` is cancelled
   * outright (script-triggered downloads from a local document are an
   * exfiltration channel).
   */
  private attachDownloadObserver(ses: ElectronSession, options: { requireUserGesture: boolean }): void {
    ses.on('will-download', (event, item, webContents) => {
      if (options.requireUserGesture && !item.hasUserGesture()) {
        event.preventDefault()
        mainLog.warn(
          '[browser-pane] file-tab download cancelled: no user gesture',
          describeUrlForLog(item.getURL()),
        )
        return
      }
      const wcId = webContents?.id
      if (typeof wcId !== 'number') return
      const instance = this.getInstanceByWebContentsId(wcId)
      if (!instance) return

      // Auto-save: set a deterministic path so Electron doesn't show a native dialog
      const downloadsDir = this.resolveDownloadsDir(instance)
      const filename = this.uniqueFilename(downloadsDir, item.getFilename())
      const savePath = join(downloadsDir, filename)
      item.setSavePath(savePath)

      const downloadId = `dl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const started: BrowserDownloadEntry = {
        id: downloadId,
        timestamp: Date.now(),
        url: item.getURL(),
        filename,
        state: 'started',
        bytesReceived: item.getReceivedBytes(),
        totalBytes: item.getTotalBytes(),
        mimeType: item.getMimeType() || 'application/octet-stream',
        savePath,
      }
      this.pushDownloadLog(instance, started)

      const onUpdated = (_e: Electron.Event, state: string) => {
        const latest = instance.downloads.find((d) => d.id === downloadId)
        if (!latest) return
        latest.bytesReceived = item.getReceivedBytes()
        latest.totalBytes = item.getTotalBytes()
        if (state === 'interrupted') latest.state = 'interrupted'
      }

      item.on('updated', onUpdated)

      item.once('done', (_e, state) => {
        item.removeListener('updated', onUpdated)
        const latest = instance.downloads.find((d) => d.id === downloadId)
        if (!latest) return
        latest.bytesReceived = item.getReceivedBytes()
        latest.totalBytes = item.getTotalBytes()
        latest.savePath = item.getSavePath()
        latest.state = state === 'completed' ? 'completed' : state === 'cancelled' ? 'cancelled' : 'interrupted'
        // product-closure U11: push the terminal outcome to the renderer for
        // the toast. `cancelled` was the user's own choice — silent. The
        // automation wait consumers keep reading `getDownloads`, unchanged.
        if (latest.state === 'completed' || latest.state === 'interrupted') {
          this.emitDownloadEvent({
            instanceId: instance.id,
            downloadId,
            filename,
            savePath: item.getSavePath() || savePath,
            state: latest.state === 'completed' ? 'completed' : 'failed',
            ownerType: instance.ownerType,
          })
        }
      })
    })
  }

  private logPermissionDecision(kind: 'check' | 'request', permission: string, origin: string): void {
    const isNonBlockingNoise = permission === 'background-sync'
    const suffix = isNonBlockingNoise ? ' (non-blocking)' : ''
    const message = `[browser-pane] permission denied (${kind}): ${permission} origin=${origin}${suffix}`
    if (isNonBlockingNoise) {
      mainLog.info(message)
      return
    }
    mainLog.warn(message)
  }

  private setupSessionPermissions(ses: ElectronSession): void {
    if (this.partitionPermissionsInitialized) return
    this.partitionPermissionsInitialized = true

    const allow = new Set([
      'fullscreen',
      'pointerLock',
      'window-management',
      'notifications',
      'geolocation',
      'media',
      'clipboard-read',
      'clipboard-sanitized-write',
      'idle-detection',
    ])

    if (typeof ses.setPermissionCheckHandler === 'function') {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ses.setPermissionCheckHandler((_webContents, permission: string, requestingOrigin: string, _details: any) => {
        const allowed = allow.has(permission)
        if (!allowed) {
          this.logPermissionDecision('check', permission, requestingOrigin)
        }
        return allowed
      })
    }

    if (typeof ses.setPermissionRequestHandler === 'function') {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ses.setPermissionRequestHandler((_webContents, permission: string, callback: (allow: boolean) => void, details: any) => {
        const allowed = allow.has(permission)
        if (!allowed) {
          this.logPermissionDecision('request', permission, details?.requestingOrigin ?? 'unknown')
        }
        callback(allowed)
      })
    }
  }

  private isToolbarUiDocumentUrl(url: string): boolean {
    if (!url) return false
    if (url.startsWith('data:text/html')) return true

    try {
      const parsed = new URL(url)
      return parsed.pathname.toLowerCase().endsWith('/browser-toolbar.html')
    } catch {
      return /browser-toolbar\.html(?:$|[?#])/i.test(url)
    }
  }

  /**
   * Window event listeners. POO-265 decision A: never registered for area
   * tabs — they have no dedicated window; close/resize/focus/show/hide
   * semantics are meaningless for them.
   */
  private setupWindowListeners(instance: BrowserInstance): void {
    const win = instance.window
    if (!win) return

    win.on('close', (event) => {
      const explicitDestroy = this.destroyingIds.has(instance.id)
      const interceptToHide = !explicitDestroy && instance.keepAliveOnWindowClose
      mainLog.info(`[browser-pane] window close requested id=${instance.id} explicitDestroy=${explicitDestroy} keepAlive=${instance.keepAliveOnWindowClose} interceptToHide=${interceptToHide}`)

      if (interceptToHide) {
        event.preventDefault()
        // Skip if a hide is already in flight — hide() guards against re-entry
        // itself, but bailing here also avoids redundant log noise during the
        // teardown race that triggered issue #695.
        if (!instance.isHiding) {
          this.hide(instance.id)
        }
      }
    })

    win.on('resize', () => {
      this.layoutAllViews(instance)
    })

    win.on('focus', () => {
      this.interactedCallback?.(instance.id)
    })

    win.on('show', () => {
      instance.isVisible = true
      this.emitStateChange(instance)
      this.reapplyAgentControlVisual(instance)
      this.pushToolbarState(instance)
      this.updateNativeOverlayState(instance)
      if (!instance.themeColor) {
        void this.extractThemeColor(instance)
      }
    })

    win.on('hide', () => {
      instance.isVisible = false
      this.emitStateChange(instance)
      this.updateNativeOverlayState(instance)
    })

    win.on('closed', () => {
      this.finalizeDestroyedInstance(instance, 'closed')
    })
  }

  /**
   * Page/toolbar/overlay webContents listeners. Shared by legacy instances
   * and area tabs; toolbar/overlay listeners are skipped for area tabs (the
   * views are null there — POO-265 decision A).
   */
  // ---------------------------------------------------------------------------
  // POO-265 U7: area shortcuts (decision J), per-site zoom (Spec D12) and the
  // area context menu (Spec D12) — all MAIN-process owned.
  // ---------------------------------------------------------------------------

  // U7 zoom (r1): the per-site zoom memory is the ENGINE's (Chromium keeps it
  // per partition + HOST and persists it with the `persist:` partition) — no
  // parallel BPM-side mirror (the removed per-origin Map disagreed on the key
  // and reset persisted zoom on the first navigation after a restart).

  /** U7 zoom ladder (Chrome-like steps; 1 = default). */
  private static readonly ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3]

  /** Single-slot U7 shortcut dispatch — wired by handlers/browser.ts into the area manager. */
  private areaShortcutCallback: ((payload: { instanceId: string; workspaceId: string | null; sessionId: string | null; action: BrowserAreaShortcutAction }) => void) | null = null

  onAreaShortcut(callback: (payload: { instanceId: string; workspaceId: string | null; sessionId: string | null; action: BrowserAreaShortcutAction }) => void): void {
    this.areaShortcutCallback = callback
  }

  /** Single-slot 「在新标签页打开链接」 — the area manager owns open/dedup semantics. */
  private openLinkInNewTabCallback: ((payload: { instanceId: string; workspaceId: string | null; sessionId: string | null; url: string }) => void) | null = null

  onOpenLinkInNewTab(callback: (payload: { instanceId: string; workspaceId: string | null; sessionId: string | null; url: string }) => void): void {
    this.openLinkInNewTabCallback = callback
  }

  /** Single-slot findInPage result relay (matches + active index) — renderer find bar mirror. */
  private findResultCallback: ((result: { instanceId: string; matches: number; activeMatchOrdinal: number }) => void) | null = null

  onFindResult(callback: (result: { instanceId: string; matches: number; activeMatchOrdinal: number }) => void): void {
    this.findResultCallback = callback
  }

  private emitAreaShortcut(instance: BrowserInstance, action: BrowserAreaShortcutAction): void {
    try {
      this.areaShortcutCallback?.({
        instanceId: instance.id,
        workspaceId: instance.workspaceId,
        sessionId: instance.ownerSessionId ? this.stripOwnerKeyPrefix(instance.ownerSessionId) : null,
        action,
      })
    } catch (error) {
      mainLog.warn(`[browser-pane] area shortcut dispatch failed id=${instance.id} action=${action}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * U7: ⌘+ / ⌘− / ⌘0 on a tab — zoom the page VIEW. The PER-SITE memory is
   * the ENGINE's own (Chromium remembers zoom per partition + HOST, shared
   * across same-host views and persisted with a `persist:` partition — probe
   * facts from review r1). U6U7 r1 removes the parallel per-origin mirror:
   * its key disagreed with the engine (origin ≠ host) and its empty-after-
   * restart Map reset engine-persisted zoom on the first navigation; nothing
   * here writes zoom on navigation anymore. The AUTHORIZATION semantics are
   * untouched: an in-flight authorized browser action still fails with
   * "Browser zoom changed" (assertCurrent reads the live zoom factor —
   * regression-pinned in the U7 tests).
   */
  setTabZoom(id: string, action: Extract<BrowserAreaShortcutAction, 'zoomIn' | 'zoomOut' | 'zoomReset'>): number {
    const instance = this.requireAliveInstance(id)
    const wc = instance.pageView?.webContents
    if (!wc || wc.isDestroyed()) return 1
    const current = wc.getZoomFactor()
    let next: number
    if (action === 'zoomReset') {
      next = 1
    } else {
      const steps = BrowserPaneManager.ZOOM_STEPS
      if (action === 'zoomIn') {
        next = steps.find((step) => step > current + 1e-9) ?? steps[steps.length - 1]!
      } else {
        next = [...steps].reverse().find((step) => step < current - 1e-9) ?? steps[0]!
      }
    }
    wc.setZoomFactor(next)
    return next
  }

  /** U7 read seam (tests / renderer mirror). */
  getTabZoom(id: string): number {
    const instance = this.instances.get(id)
    if (!instance || !this.isInstanceAlive(instance)) return 1
    return instance.pageView?.webContents?.getZoomFactor?.() ?? 1
  }

  /** U7: ⌘F page search on the tab's page view. */
  findInPage(id: string, text: string, options?: { forward?: boolean; findNext?: boolean }): void {
    const instance = this.requireAliveInstance(id)
    const wc = instance.pageView?.webContents
    if (!wc || wc.isDestroyed()) return
    if (!text) {
      this.stopFindInPage(id, 'clearSelection')
      return
    }
    wc.findInPage(text, { forward: options?.forward ?? true, findNext: options?.findNext ?? false })
  }

  /** U7: Esc / × closes the find bar — stop and (by default) clear highlights. */
  stopFindInPage(id: string, action: 'clearSelection' | 'keepSelection' | 'activateSelection' = 'clearSelection'): void {
    const instance = this.instances.get(id)
    const wc = instance?.pageView?.webContents
    if (!instance || !this.isInstanceAlive(instance) || !wc || wc.isDestroyed()) return
    wc.stopFindInPage(action)
  }

  /**
   * U7 (Spec D12): the area tab's context menu. During assistant operation
   * the menu does NOT POP at all (Plan 备查: 「不弹，不是置灰」) — the full
   * input lock already covers the page.
   */
  private showAreaContextMenu(instance: BrowserInstance, params: Electron.ContextMenuParams): void {
    if (this.isAssistantOperating(instance.id)) return
    const wc = instance.pageView?.webContents
    if (!wc || wc.isDestroyed()) return
    const menu = Menu.buildFromTemplate(this.buildAreaContextMenuTemplate(instance, params))
    // The menu coordinates are WINDOW-content coordinates; the page view sits
    // at its embed bounds inside the host window — offset the page-relative
    // params by the view origin. Without bounds (parked / legacy) popup at the cursor.
    const host = this.displayHostOf(instance)
    const bounds = instance.lastEmbedBounds
    const options: Electron.PopupOptions = { window: host ?? undefined }
    if (bounds && bounds.width > 0 && bounds.height > 0) {
      options.x = Math.max(0, Math.round(bounds.x + params.x))
      options.y = Math.max(0, Math.round(bounds.y + params.y))
    }
    menu.popup(options)
  }

  private buildAreaContextMenuTemplate(instance: BrowserInstance, params: Electron.ContextMenuParams): Electron.MenuItemConstructorOptions[] {
    const t = (key: string, options?: Record<string, unknown>) => i18n.t(key, options)
    const items: Electron.MenuItemConstructorOptions[] = []
    items.push(
      { label: t('browserArea.contextMenu.back'), enabled: instance.canGoBack, click: () => { void this.goBack(instance.id).catch(() => {}) } },
      { label: t('browserArea.contextMenu.forward'), enabled: instance.canGoForward, click: () => { void this.goForward(instance.id).catch(() => {}) } },
      { label: t('browserArea.contextMenu.reload'), click: () => { this.reload(instance.id) } },
      { type: 'separator' },
    )
    if (params.isEditable) {
      items.push(
        { label: t('browserArea.contextMenu.cut'), role: 'cut', enabled: params.editFlags.canCut },
        { label: t('browserArea.contextMenu.copy'), role: 'copy', enabled: params.editFlags.canCopy },
        { label: t('browserArea.contextMenu.paste'), role: 'paste', enabled: params.editFlags.canPaste },
        { label: t('browserArea.contextMenu.selectAll'), role: 'selectAll', enabled: params.editFlags.canSelectAll },
      )
    } else {
      items.push({ label: t('browserArea.contextMenu.copy'), role: 'copy', enabled: params.editFlags.canCopy })
    }
    if (params.linkURL && !instance.isFileTab) {
      items.push(
        { type: 'separator' },
        {
          label: t('browserArea.contextMenu.openLinkInNewTab'),
          click: () => {
            try {
              this.openLinkInNewTabCallback?.({
                instanceId: instance.id,
                workspaceId: instance.workspaceId,
                sessionId: instance.ownerSessionId ? this.stripOwnerKeyPrefix(instance.ownerSessionId) : null,
                url: params.linkURL,
              })
            } catch (error) {
              mainLog.warn(`[browser-pane] open-link-in-new-tab dispatch failed id=${instance.id}: ${error instanceof Error ? error.message : String(error)}`)
            }
          },
        },
        { label: t('browserArea.contextMenu.copyLinkAddress'), click: () => { void import('electron').then(({ clipboard }) => clipboard.writeText(params.linkURL)) } },
      )
    }
    if (instance.isFileTab) {
      // U9 (+ U6U7-r1 seam gap 3): the file tab's context menu. The OS items
      // come from U8b's definitions (file-tab-menu-items.ts); EVERY one of
      // them acts on the OS or opens another window — none navigates THIS tab
      // away from its first document (Plan decision F). The generic
      // 「用默认浏览器打开」 below is skipped for file tabs (it would shell out
      // the raw polo-file:// URL, which no OS handler claims) — the decoded
      // absolute path goes to `open-in-system-browser` instead. Link items
      // keep web semantics where they still apply: 「在新标签页打开链接」 goes
      // through the SAME U7 seam — handlers/browser.ts routes `polo-file:`
      // payloads to `openFileForTab` (a FILE tab; openUrl would strand an
      // empty web tab behind the protocol whitelist) and keeps openUrl for
      // http(s); 「复制链接地址」 copies the DISPLAY PATH for local links.
      const tabPath = fileTabPathFromUrl(instance.currentUrl || '')
      if (params.linkURL) {
        items.push(
          {
            label: t('browserArea.contextMenu.openLinkInNewTab'),
            click: () => {
              try {
                this.openLinkInNewTabCallback?.({
                  instanceId: instance.id,
                  workspaceId: instance.workspaceId,
                  sessionId: instance.ownerSessionId ? this.stripOwnerKeyPrefix(instance.ownerSessionId) : null,
                  url: params.linkURL,
                })
              } catch (error) {
                mainLog.warn(`[browser-pane] open-link-in-new-tab dispatch failed id=${instance.id}: ${error instanceof Error ? error.message : String(error)}`)
              }
            },
          },
          {
            label: t('browserArea.contextMenu.copyLinkAddress'),
            click: () => {
              // Local links copy their decoded display path, not the
              // internal polo-file:// shape; http(s) links copy verbatim.
              const display = params.linkURL.startsWith('polo-file:')
                ? fileTabPathFromUrl(params.linkURL)
                : params.linkURL
              void import('electron').then(({ clipboard }) => clipboard.writeText(display))
            },
          },
        )
      }
      items.push({ type: 'separator' })
      for (const item of fileTabContextMenuItems(instance.currentUrl || '')) {
        items.push({
          label: item.fileManagerInterpolated
            ? t(item.i18nKey, { fileManager: this.fileManagerDisplayName() })
            : t(item.i18nKey),
          click: () => this.runFileTabContextMenuItem(item.id, tabPath),
        })
      }
      return items
    }
    items.push(
      { type: 'separator' },
      {
        // Spec D12: external protocols AND http(s) both go through
        // shell.openExternal (E2E harnesses replace it with a recorder —
        // BROWSER-10 (r1) CLICKS this entry and asserts the recorded call).
        label: t('browserArea.contextMenu.openInDefaultBrowser'),
        click: () => {
          const target = params.linkURL || instance.currentUrl
          if (!target) return
          void shell.openExternal(target).catch((error) => {
            mainLog.warn(`[browser-pane] open in default browser failed: ${error instanceof Error ? error.message : String(error)}`)
          })
        },
      },
    )
    return items
  }

  /** Same names the renderer's `getFileManagerName()` shows (lib/platform). */
  private fileManagerDisplayName(): string {
    if (process.platform === 'darwin') return 'Finder'
    if (process.platform === 'win32') return 'Explorer'
    return 'File Manager'
  }

  /**
   * U9: context-menu click handlers for the file tab's items — OS-side only,
   * the tab itself never navigates away from its first document. E2E
   * harnesses replace `shell` with recorders; nothing clicks these in
   * automation.
   */
  private runFileTabContextMenuItem(id: FileTabMenuItemId, tabPath: string): void {
    if (!tabPath) return
    switch (id) {
      case 'open-in-system-browser':
        // Rendered documents only (the definition list gates it): hand the
        // document to the OS default browser as a file:// URL — a NEW window;
        // this tab stays on its first document.
        void shell.openExternal(pathToFileURL(tabPath).toString()).catch((error) => {
          mainLog.warn(`[browser-pane] open file tab in system browser failed: ${error instanceof Error ? error.message : String(error)}`)
        })
        break
      case 'open-default-app':
        void shell.openPath(tabPath).catch((error) => {
          mainLog.warn(`[browser-pane] open file with default app failed: ${error instanceof Error ? error.message : String(error)}`)
        })
        break
      case 'reveal-in-folder':
        shell.showItemInFolder(tabPath)
        break
      case 'view-source':
        // Not part of the context list (the nav row's ⋯ menu owns it); a
        // no-op here keeps the switch exhaustive.
        break
    }
  }

  private setupPageListeners(instance: BrowserInstance): void {
    const pageWc = instance.pageView.webContents
    const toolbarWc = instance.toolbarView?.webContents
    const overlayWc = instance.nativeOverlayView?.webContents

    if (toolbarWc) {
      toolbarWc.on('did-finish-load', () => {
      const loadedUrl = typeof toolbarWc.getURL === 'function' ? toolbarWc.getURL() : ''
      if (!this.isToolbarUiDocumentUrl(loadedUrl)) {
        mainLog.info(
          `[browser-pane] toolbar did-finish-load ignored id=${instance.id}`,
          describeUrlForLog(loadedUrl || 'unknown'),
        )
        this.pushToolbarState(instance)
        return
      }

      this.markToolbarReady(instance, 'did-finish-load')
      this.pushToolbarState(instance)
      })

      toolbarWc.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        if (!isMainFrame) return
        mainLog.warn(
          `[browser-pane] toolbar did-fail-load id=${instance.id} code=${errorCode} error=${errorDescription}`,
          describeUrlForLog(validatedURL),
        )
      })

      toolbarWc.on('before-input-event', (event) => {
        if (instance.lockState.active) {
          event.preventDefault()
        }
      })
    }

    if (overlayWc) {
      overlayWc.on('before-input-event', (event, input) => {
        // U7 (decision J): the assistant capsule's webContents is an area
        // shortcut source — after 接管/停止 the keyboard focus rests here and
        // ⌘W etc. still drive the tab.
        const shortcut = matchBrowserAreaShortcut(input)
        if (shortcut) {
          event.preventDefault()
          if (shortcut === 'zoomIn' || shortcut === 'zoomOut' || shortcut === 'zoomReset') this.setTabZoom(instance.id, shortcut)
          else this.emitAreaShortcut(instance, shortcut)
          return
        }
        if (!instance.toolbarMenuOverlayActive) return

        const inputType = input.type || ''
        if (inputType === 'mouseDown' || inputType === 'touchStart' || inputType === 'pointerDown') {
          event.preventDefault()
          this.forceCloseToolbarMenu(instance, 'overlay-tap')
        }
      })
    }

    pageWc.on('did-start-loading', () => {
      instance.isLoading = true
      this.emitStateChange(instance)
      void this.pushToolbarState(instance)
    })

    pageWc.on('did-stop-loading', () => {
      instance.isLoading = false
      instance.canGoBack = pageWc.canGoBack()
      instance.canGoForward = pageWc.canGoForward()
      // Drain in-flight count — all pending requests are settled once loading stops
      this.inFlightRequestsByWebContentsId.set(pageWc.id, 0)
      this.lastNetworkActivityByWebContentsId.set(pageWc.id, Date.now())
      this.emitStateChange(instance)
      void this.pushToolbarState(instance)
      void this.extractThemeColor(instance)
      this.reapplyAgentControlVisual(instance)
    })

    pageWc.on('dom-ready', () => {
      this.installThemeObserver(instance)
      void this.extractThemeColor(instance)
    })

    // POO-265 U7 (decision J): the AREA shortcuts are matched HERE, in the
    // main-process pre-filter. Decision A's assistant input lock still
    // swallows every combo — with ONE exception (decision J, dependent on
    // `lockState.active`): ⌘W keeps closing the CURRENT tab (assistant tabs
    // confirm via dialog), because taking over the page must not strand the
    // user with a tab they cannot close from the keyboard.
    // U6U7 r1 (decision M): AREA-tab rules only — `setupPageListeners` also
    // serves the LEGACY instances (playground / old popups, no `role`), whose
    // in-page ⌘W must keep its page meaning and whose context menu must not
    // pop the area menu.
    pageWc.on('before-input-event', (event, input) => {
      if (!this.isAreaTab(instance)) return
      const action = matchBrowserAreaShortcut(input)
      if (instance.lockState.active) {
        event.preventDefault()
        if (action === 'closeTab') this.emitAreaShortcut(instance, 'closeTab')
        return
      }
      if (!action) return
      event.preventDefault()
      if (action === 'zoomIn' || action === 'zoomOut' || action === 'zoomReset') this.setTabZoom(instance.id, action)
      else this.emitAreaShortcut(instance, action)
    })

    // U7: the find bar's match counter rides this relay (area tabs only —
    // legacy instances have no find bar to receive it, decision M).
    pageWc.on('found-in-page', (_event, result) => {
      if (!this.isAreaTab(instance)) return
      try {
        this.findResultCallback?.({
          instanceId: instance.id,
          matches: result.matches,
          activeMatchOrdinal: result.activeMatchOrdinal,
        })
      } catch { /* a dying relay must not break the page */ }
    })

    // U7 (Spec D12): the area context menu — built and popped in Main.
    // Area tabs only (decision M): the legacy playground / old-popup pages
    // keep the engine default (no area menu).
    pageWc.on('context-menu', (_event, params) => {
      if (!this.isAreaTab(instance)) return
      try {
        this.showAreaContextMenu(instance, params)
      } catch (error) {
        mainLog.warn(`[browser-pane] context menu failed id=${instance.id}: ${error instanceof Error ? error.message : String(error)}`)
      }
    })

    pageWc.on('did-navigate', (_event, urlFromEvent) => {
      const url = typeof pageWc.getURL === 'function' ? pageWc.getURL() : (urlFromEvent || instance.currentUrl)
      const previousUrl = instance.currentUrl
      if (instance.inPageThemeTimer) {
        clearTimeout(instance.inPageThemeTimer)
        instance.inPageThemeTimer = null
      }
      instance.themeObserverToken = null
      instance.themeColor = null // reset for new page (batched with state push below)
      const normalized = this.normalizePageState(url, pageWc.getTitle())
      instance.currentUrl = normalized.url
      instance.title = normalized.title
      mainLog.info(`[browser-pane] did-navigate id=${instance.id}`, {
        from: describeUrlForLog(previousUrl),
        to: describeUrlForLog(instance.currentUrl),
      })
      instance.canGoBack = pageWc.canGoBack()
      instance.canGoForward = pageWc.canGoForward()
      // U7 zoom (r1): the ENGINE applies its own per-host memory on
      // navigation — BPM performs NO zoom write here (the removed per-origin
      // mirror reset engine-persisted zoom after a restart).
      // A main-frame navigation destroys the picker's DOM listeners — cancel
      // cleanly so the renderer can stop showing "picking" UI (POO-135).
      this.cancelElementPicking(instance, 'navigation')
      // Drain in-flight count — prior page's requests are cancelled on navigation
      this.inFlightRequestsByWebContentsId.set(pageWc.id, 0)
      this.lastNetworkActivityByWebContentsId.set(pageWc.id, Date.now())
      this.emitStateChange(instance)
      void this.pushToolbarState(instance)
      this.scheduleEarlyThemeExtraction(instance, url)
      this.reapplyAgentControlVisual(instance)
    })

    pageWc.on('did-redirect-navigation', (_event, url, isInPlace, isMainFrame) => {
      if (!isMainFrame) return
      mainLog.info(
        `[browser-pane] did-redirect-navigation id=${instance.id} inPlace=${isInPlace}`,
        describeUrlForLog(url),
      )
    })

    pageWc.on('did-navigate-in-page', (_event, urlFromEvent) => {
      const url = typeof pageWc.getURL === 'function' ? pageWc.getURL() : (urlFromEvent || instance.currentUrl)
      const normalized = this.normalizePageState(url, instance.title)
      instance.currentUrl = normalized.url
      instance.title = normalized.title
      instance.canGoBack = pageWc.canGoBack()
      instance.canGoForward = pageWc.canGoForward()
      // U7 zoom (r1): same as the main-frame path — the engine owns the
      // per-host memory; BPM performs NO zoom write on SPA navigations.
      // SPA navigations swap the document too — the picker cannot survive it.
      this.cancelElementPicking(instance, 'navigation')

      void this.maybeHandleEmptyStateLaunch(instance, url).then((handled) => {
        if (handled) {
          this.emitStateChange(instance)
          void this.pushToolbarState(instance)
          return
        }

        // SPA route change — re-extract theme color (debounced)
        if (instance.inPageThemeTimer) clearTimeout(instance.inPageThemeTimer)
        instance.themeObserverToken = null
        instance.themeColor = null
        this.emitStateChange(instance)
        void this.pushToolbarState(instance)
        this.installThemeObserver(instance)
        instance.inPageThemeTimer = setTimeout(() => { void this.extractThemeColor(instance) }, 300)
        this.reapplyAgentControlVisual(instance)
      }).catch((error) => {
        mainLog.warn(`[browser-pane] empty-state launch handling failed id=${instance.id}: ${error instanceof Error ? error.message : String(error)}`)
      })
    })

    pageWc.on('page-title-updated', (_event, title) => {
      const normalized = this.normalizePageState(pageWc.getURL(), title)
      instance.title = normalized.title
      this.emitStateChange(instance)
      void this.pushToolbarState(instance)
    })

    pageWc.on('page-favicon-updated', (_event, favicons) => {
      instance.favicon = favicons[0] || null
      this.emitStateChange(instance)
    })

    pageWc.on('did-change-theme-color', (_event, color) => {
      this.applyThemeColor(instance, color ?? null)
    })

    pageWc.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL) => {
      mainLog.warn(
        `[browser-pane] did-fail-load id=${instance.id} code=${errorCode} error=${errorDescription}`,
        describeUrlForLog(validatedURL),
      )
    })

    pageWc.on('console-message', (_event, level, message) => {
      if (message.startsWith(ELEMENT_PICKER_SIGNAL_PREFIX)) {
        // Picker signals never enter the page console log — they are the
        // page→main channel for picked/cancelled/unavailable outcomes.
        this.handleElementPickerSignal(instance, message.slice(ELEMENT_PICKER_SIGNAL_PREFIX.length))
        return
      }

      if (message.startsWith(THEME_COLOR_SIGNAL_PREFIX)) {
        const payload = message.slice(THEME_COLOR_SIGNAL_PREFIX.length)
        const delimiterIdx = payload.indexOf(':')
        if (delimiterIdx > 0) {
          const token = payload.slice(0, delimiterIdx)
          const value = payload.slice(delimiterIdx + 1).trim()
          if (token === instance.themeObserverToken) {
            if (value === THEME_COLOR_NULL_SENTINEL) {
              this.applyThemeColor(instance, null)
            } else if (value.length > 0) {
              this.applyThemeColor(instance, value)
            }
          }
        }
        return
      }

      const mappedLevel: BrowserConsoleEntry['level'] = level >= 3 ? 'error' : level === 2 ? 'warn' : level === 1 ? 'info' : 'log'
      instance.consoleLogs.push({
        timestamp: Date.now(),
        level: mappedLevel,
        message,
      })
      if (instance.consoleLogs.length > MAX_CONSOLE_LOG_ENTRIES) {
        instance.consoleLogs.splice(0, instance.consoleLogs.length - MAX_CONSOLE_LOG_ENTRIES)
      }

      if (level >= 2) {
        mainLog.warn(`[browser-pane] console id=${instance.id} level=${level}: ${message}`)
      }
    })

    pageWc.on('will-navigate', (event, url) => {
      // POO-265 U8 (Plan decision F): file tabs are PURE DENY — every
      // top-level navigation attempt is prevented and logged. A file tab
      // never leaves its first document; link follows are handled through
      // the trusted-click reports (preload → IPC → openUrl/openFile), so
      // script-initiated navigations, meta refreshes and external protocols
      // find no path here. This branch also keeps the deep-link forwarding
      // below from treating a file page's `poloai:` navigation as a command.
      if (instance.isFileTab) {
        event.preventDefault()
        mainLog.warn(`[browser-pane] file tab navigation denied (pure deny) id=${instance.id}`, describeUrlForLog(url))
        return
      }
      if (url.startsWith(POLO_AI_DEEPLINK_SCHEME_PREFIX)) {
        event.preventDefault()
        void this.handleDeepLinkUrl(url, pageWc.id)
      }
    })

    // POO-265 U8 (Plan decision F): the frame-level matrix. Main-frame
    // events are denied outright (they never occur for loadURL — only for
    // script/meta navigations, which must be stopped here too, P4); sub
    // frames only pass the subtree + local-initiator matrix. The initial
    // local iframe / srcdoc loads ride the same allow path, so they keep
    // working (P3 supplement S5).
    if (instance.isFileTab) {
      pageWc.on('will-frame-navigate', (details) => {
        const decision = decideFileTabFrameNavigation({
          webContentsId: pageWc.id,
          url: details.url,
          isMainFrame: details.isMainFrame,
          initiatorUrl: details.initiator?.url ?? null,
        })
        if (!decision.allow) {
          details.preventDefault()
          mainLog.warn(
            `[browser-pane] file tab frame navigation denied (${decision.reason}) id=${instance.id} isMainFrame=${details.isMainFrame}`,
            describeUrlForLog(details.url),
          )
        }
      })
    }

    pageWc.on('did-start-navigation', (_event, url, isInPlace, isMainFrame) => {
      if (!isMainFrame || url.startsWith(POLO_AI_DEEPLINK_SCHEME_PREFIX)) return
      instance.navigationEpoch += 1
      // Same-document navigation retains its DOM, so remove anchor/input hooks too.
      this.cancelScrollTransfer(instance, true)
      if (!isInPlace) getDeepLinkCallbackBridge().cleanupWebContents(pageWc.id)
    })

    pageWc.on('destroyed', () => {
      // POO-265 U8: drop the file tab's webContents + subtree registration —
      // after this moment nothing may load through the per-tab filter.
      if (instance.isFileTab) unregisterFileTabWebContents(pageWc.id)
      this.cancelInstanceWaits(instance, `Browser page was closed (instance: ${instance.id})`)
      getDeepLinkCallbackBridge().cleanupWebContents(pageWc.id)
      // Review r1 B-2 backstop: an area tab has no window of its own, so its
      // page can die with a host/parking window without any manager-side
      // reclaim having run — finalize the instance here so the map never keeps
      // a dead webContents behind a "live" entry.
      if (this.isAreaTab(instance) && this.instances.get(instance.id) === instance) {
        try {
          this.finalizeDestroyedInstance(instance, 'closed')
        } catch (error) {
          mainLog.warn(`[browser-pane] page-death reclaim failed id=${instance.id}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    })
    pageWc.on('render-process-gone', () => {
      this.cancelInstanceWaits(instance, `Browser renderer exited (instance: ${instance.id})`)
    })

    pageWc.on('did-create-window', (popupWindow, details) => {
      const popupUrl = details?.url || popupWindow.webContents.getURL?.() || 'about:blank'
      this.registerPopupWindow(instance, popupWindow, popupUrl)
    })

    pageWc.setWindowOpenHandler((details) => {
      // POO-265 U8 (Plan decision F): file tabs are PURE DENY for popups —
      // window.open (script or target=_blank without a click record) never
      // opens anything; real user clicks on http(s) anchors are reported by
      // the preload and handled Main-side as new web tabs.
      if (instance.isFileTab) {
        mainLog.warn(
          `[browser-pane] file tab window-open denied (pure deny) id=${instance.id} disposition=${details.disposition ?? 'unknown'}`,
          describeUrlForLog(details.url),
        )
        return { action: 'deny' }
      }
      mainLog.info(
        `[browser-pane] window-open requested id=${instance.id} disposition=${details.disposition ?? 'unknown'} frameName=${details.frameName || 'none'}`,
        describeUrlForLog(details.url),
      )

      if (details.url.startsWith(POLO_AI_DEEPLINK_SCHEME_PREFIX)) {
        void this.handleDeepLinkUrl(details.url, pageWc.id)
        return { action: 'deny' }
      }

      let parsed: URL
      try {
        parsed = new URL(details.url)
      } catch {
        mainLog.warn(
          `[browser-pane] window-open denied id=${instance.id} reason=invalid_url`,
          describeUrlForLog(details.url),
        )
        return { action: 'deny' }
      }

      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        mainLog.warn(
          `[browser-pane] window-open denied id=${instance.id} reason=unsupported_protocol protocol=${parsed.protocol}`,
          describeUrlForLog(details.url),
        )
        return { action: 'deny' }
      }

      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 520,
          height: 720,
          minWidth: 420,
          minHeight: 520,
          show: true,
          autoHideMenuBar: true,
          // POO-265 decision A: parent is whichever window visually hosts the
          // instance; area tabs without a host get no parent set. Review r1
          // m-6: legacy instances keep parenting popups to their DEDICATED
          // window even while embedded — displayHostOf is an area-tab rule.
          parent: this.popupParentOf(instance) ?? undefined,
          modal: false,
          webPreferences: {
            partition: SESSION_PARTITION,
            session: pageWc.session,
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        },
      }
    })

    pageWc.on('focus', () => {
      this.interactedCallback?.(instance.id)
    })
  }

  private toInfo(instance: BrowserInstance): BrowserInstanceInfo {
    return this.stripOwnerKeysInPlace({
      id: instance.id,
      url: instance.currentUrl,
      title: instance.title,
      favicon: instance.favicon,
      isLoading: instance.isLoading,
      canGoBack: instance.canGoBack,
      canGoForward: instance.canGoForward,
      boundSessionId: instance.boundSessionId,
      ownerType: instance.ownerType,
      ownerSessionId: instance.ownerSessionId,
      isVisible: instance.isVisible,
      // POO-265 U3b r1 (review M4, contract): `agentControlActive` means "the
      // assistant is OPERATING this tab right now" — the same predicate as
      // `agentControlWantsInputLock` / `isAssistantOperating` and the D8 置灰
      // the renderer derives from it. A taken-over or stopped control keeps
      // `agentControl` (the session still holds the tab this turn) but no
      // longer reports active driving; `agentControlMode` carries the state.
      agentControlActive: this.agentControlWantsInputLock(instance),
      agentControlMode: instance.agentControl ? instance.agentControl.mode : undefined,
      themeColor: instance.themeColor,
      workspaceId: instance.workspaceId,
      // POO-265 U1b: the shared DTO now declares 'parked' (and role/kind/
      // activeInArea) — no boundary cast needed anymore.
      hostMode: instance.hostMode,
      sidebarHostWindowId: instance.sidebarHostWindow?.id,
      // POO-265 U1b: area-tab extras on the shared DTO. `areaKey` is not (yet)
      // part of the DTO — it still rides along structurally; legacy instances
      // carry undefined role/kind and false/`null` area extras.
      role: instance.role,
      kind: instance.kind,
      areaKey: instance.areaKey ?? null,
      activeInArea: instance.activeInArea ?? false,
    })
  }

  private emitStateChange(instance: BrowserInstance): void {
    if (!this.instances.has(instance.id)) {
      return
    }
    this.stateChangeCallback?.(this.toInfo(instance))
  }
}

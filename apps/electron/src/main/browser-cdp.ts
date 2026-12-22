/**
 * Browser CDP Helpers
 *
 * Uses Electron's webContents.debugger API (Chrome DevTools Protocol) for:
 * - Accessibility tree snapshots with ref-based element identification
 * - Element interaction (click, fill, select) via CDP commands
 *
 * This is the same approach used by Playwright/Stagehand — deterministic,
 * no fragile CSS selectors needed.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import type { WebContents } from 'electron'
import { mainLog } from './logger'

export interface AccessibilityNode {
  ref: string           // "@e1", "@e2", etc.
  role: string          // "button", "link", "textbox", etc.
  name: string          // Accessible name
  value?: string        // Current value (for inputs)
  description?: string  // Additional description
  focused?: boolean
  checked?: boolean
  disabled?: boolean
}

export interface AccessibilitySnapshot {
  url: string
  title: string
  nodes: AccessibilityNode[]
}

export interface ElementBox {
  x: number
  y: number
  width: number
  height: number
}

export interface ElementGeometry {
  ref: string
  role?: string
  name?: string
  box: ElementBox
  clickPoint: { x: number; y: number }
}

export interface ViewportMetrics {
  width: number
  height: number
  dpr: number
  scrollX: number
  scrollY: number
}

// Roles that are typically interactive or contain meaningful content
const INTERACTIVE_ROLES = new Set([
  'button', 'link', 'textbox', 'searchbox', 'combobox',
  'checkbox', 'radio', 'switch', 'slider', 'spinbutton',
  'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
  'option', 'treeitem', 'row', 'cell', 'columnheader',
  'rowheader', 'gridcell',
])

const CONTENT_ROLES = new Set([
  'heading', 'img', 'table', 'list', 'listitem',
  'paragraph', 'blockquote', 'article', 'main',
  'navigation', 'complementary', 'contentinfo', 'banner',
  'form', 'region', 'alert', 'dialog', 'alertdialog',
  'status', 'progressbar', 'meter', 'timer',
])

const MAX_AX_SNAPSHOT_NODES = 500
const FALLBACK_EXCLUDED_ROLES = new Set(['none', 'generic', 'rootwebarea', 'webarea'])

function normalizeAxText(value: unknown): string {
  return String(value ?? '').trim()
}

function incrementCount(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1)
}

function summarizeTopCounts(map: Map<string, number>, maxEntries = 8): string {
  return Array.from(map.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, maxEntries)
    .map(([key, count]) => `${key}:${count}`)
    .join(', ')
}

// POO-378 rule 14: page-thrown errors are re-raised with this marker so the
// host classifies the failure as script_error and surfaces the ORIGINAL page
// error text (shared classifies on this exact literal).
const PAGE_ERROR_MARKER = '[BROWSER_PAGE_ERROR]'
// Page error text handed back to the assistant is bounded, mirroring the
// other model-facing caps in the authorization path.
const PAGE_ERROR_TEXT_MAX = 2000

function clampPageErrorText(text: string): string {
  return text.length > PAGE_ERROR_TEXT_MAX ? text.slice(0, PAGE_ERROR_TEXT_MAX) : text
}

function safeJsonValue(value: unknown): string {
  try {
    const json = JSON.stringify(value)
    return json === undefined ? String(value) : json
  } catch {
    return String(value)
  }
}

/** CDP exception locations are 0-based; return '' when unavailable. */
function exceptionLocation(details: any): string {
  const line = Number(details?.lineNumber)
  const column = Number(details?.columnNumber)
  if (!Number.isFinite(line) || !Number.isFinite(column)) return ''
  return `at line ${line + 1}, column ${column + 1}`
}

/** Human-readable text for a CDP Runtime.evaluate exceptionDetails, in the
 *  priority the authorization failure path needs: a thrown Error's own
 *  description (message + stack), then a non-Error value as "className: value",
 *  then the protocol-level text (syntax errors, uncaught rejections). */
function describePageException(details: any): string {
  const exception = details?.exception
  const description = typeof exception?.description === 'string' ? exception.description.trim() : ''
  if (exception?.subtype === 'error' && description) return clampPageErrorText(description)
  if (exception !== undefined && exception !== null && exception.value !== undefined) {
    const label = typeof exception.className === 'string' && exception.className ? exception.className : String(exception.type ?? 'value')
    const value = exception.value
    return clampPageErrorText(`${label}: ${typeof value === 'string' ? value : safeJsonValue(value)}`)
  }
  if (description) return clampPageErrorText(description)
  const text = typeof details?.text === 'string' ? details.text.trim() : ''
  const where = exceptionLocation(details)
  const message = text || 'The page script failed without an error description'
  return clampPageErrorText(where ? `${message} (${where})` : message)
}

const CDP_IDLE_DETACH_MS = 5_000

export class BrowserCDP {
  private webContents: WebContents
  private attached = false
  private detachListenerRegistered = false
  private idleDetachTimer: ReturnType<typeof setTimeout> | null = null
  // Map from "@eN" refs to backend node IDs for the current snapshot.
  private refMap: Map<string, number> = new Map()
  // Map from "@eN" refs to semantic details captured during snapshot.
  private refDetails: Map<string, { role: string; name: string }> = new Map()
  // Stable mapping for backend DOM nodes across snapshots.
  private backendNodeRefMap: Map<number, string> = new Map()
  private nextRefCounter = 0

  constructor(webContents: WebContents) {
    this.webContents = webContents
  }

  private async ensureAttached(): Promise<void> {
    if (this.attached) return
    try {
      this.webContents.debugger.attach('1.3')
      this.attached = true
    } catch (err) {
      // May already be attached
      if (String(err).includes('Already attached')) {
        this.attached = true
      } else {
        throw err
      }
    }

    if (!this.detachListenerRegistered) {
      this.detachListenerRegistered = true
      this.webContents.debugger.on('detach', () => {
        this.attached = false
      })
    }
  }

  private resetIdleDetachTimer(): void {
    if (this.idleDetachTimer) {
      clearTimeout(this.idleDetachTimer)
    }
    this.idleDetachTimer = setTimeout(() => {
      if (this.attached) {
        mainLog.info('[browser-cdp] idle detach — detaching debugger after inactivity')
        this.detach()
      }
    }, CDP_IDLE_DETACH_MS)
  }

  detach(): void {
    if (this.idleDetachTimer) {
      clearTimeout(this.idleDetachTimer)
      this.idleDetachTimer = null
    }
    if (this.attached) {
      try {
        this.webContents.debugger.detach()
      } catch { /* ignore */ }
      this.attached = false
    }
  }

  private actionGuard = new AsyncLocalStorage<{check:(point?:{x:number;y:number})=>Promise<void>;assertCurrent:()=>void;checked:boolean}>()

  withActionGuard<T>(check:(point?:{x:number;y:number})=>Promise<void>,dispatch:()=>Promise<T>,assertCurrent:()=>void=()=>{}):Promise<T>{
    return this.actionGuard.run({check,assertCurrent,checked:false},dispatch)
  }

  async beforeActionInput(point?:{x:number;y:number}):Promise<void>{
    const guard=this.actionGuard.getStore()
    if(guard&&!guard.checked){await guard.check(point);guard.assertCurrent();guard.checked=true}
  }

  private async send(method: string, params?: Record<string, unknown>): Promise<any> {
    await this.ensureAttached()
    const guard=this.actionGuard.getStore();if(guard?.checked)guard.assertCurrent()
    try {
      return await this.webContents.debugger.sendCommand(method, params)
    } finally {
      // Keep detach countdown tied to completed calls so we do not detach mid-flight.
      this.resetIdleDetachTimer()
    }
  }

  private allocateRef(backendDOMNodeId?: number): string {
    if (backendDOMNodeId !== undefined) {
      const existing = this.backendNodeRefMap.get(backendDOMNodeId)
      if (existing) {
        return existing
      }
    }

    this.nextRefCounter += 1
    const ref = `@e${this.nextRefCounter}`

    if (backendDOMNodeId !== undefined) {
      this.backendNodeRefMap.set(backendDOMNodeId, ref)
    }

    return ref
  }

  // ---------------------------------------------------------------------------
  // Accessibility Snapshot
  // ---------------------------------------------------------------------------

  async getAccessibilitySnapshot(): Promise<AccessibilitySnapshot> {
    const tree = await this.send('Accessibility.getFullAXTree')
    const nodes = Array.isArray(tree?.nodes) ? tree.nodes as any[] : []

    this.refMap.clear()
    this.refDetails.clear()
    const result: AccessibilityNode[] = []
    const fallbackCandidates: Array<{
      backendDOMNodeId: number
      role: string
      name: string
      value?: string
      description?: string
      focused?: boolean
      checked?: boolean
      disabled?: boolean
    }> = []

    const rawRoleCounts = new Map<string, number>()
    const droppedReasonCounts = new Map<string, number>()

    const seenBackendNodeIds = new Set<number>()

    const pushAccessNode = (entry: {
      backendDOMNodeId?: number
      role: string
      name: string
      value?: string
      description?: string
      focused?: boolean
      checked?: boolean
      disabled?: boolean
    }): boolean => {
      if (result.length >= MAX_AX_SNAPSHOT_NODES) return false

      if (entry.backendDOMNodeId !== undefined) {
        if (seenBackendNodeIds.has(entry.backendDOMNodeId)) {
          return true
        }
        seenBackendNodeIds.add(entry.backendDOMNodeId)
      }

      const ref = this.allocateRef(entry.backendDOMNodeId)

      if (entry.backendDOMNodeId !== undefined) {
        this.refMap.set(ref, entry.backendDOMNodeId)
      }
      this.refDetails.set(ref, { role: entry.role, name: entry.name })

      const accessNode: AccessibilityNode = {
        ref,
        role: entry.role,
        name: entry.name,
      }

      if (entry.value !== undefined) accessNode.value = entry.value
      if (entry.description) accessNode.description = entry.description
      if (entry.focused) accessNode.focused = true
      if (entry.checked) accessNode.checked = true
      if (entry.disabled) accessNode.disabled = true

      result.push(accessNode)
      return true
    }

    for (const node of nodes) {
      const role = normalizeAxText(node.role?.value).toLowerCase()
      const name = normalizeAxText(node.name?.value)
      const rawValue = node.value?.value
      const hasValue = rawValue !== undefined && rawValue !== ''
      const value = hasValue ? String(rawValue) : undefined
      const description = normalizeAxText(node.description?.value) || undefined
      const backendDOMNodeId = typeof node.backendDOMNodeId === 'number' ? node.backendDOMNodeId : undefined

      incrementCount(rawRoleCounts, role || '(empty)')

      let focused = false
      let checked = false
      let disabled = false
      let focusable = false

      const props = node.properties as any[] | undefined
      if (props) {
        for (const prop of props) {
          if (prop.name === 'focused' && prop.value?.value === true) focused = true
          if (prop.name === 'checked' && prop.value?.value !== 'false') checked = prop.value?.value === true || prop.value?.value === 'true'
          if (prop.name === 'disabled' && prop.value?.value === true) disabled = true
          if (prop.name === 'focusable' && prop.value?.value === true) focusable = true
        }
      }

      const isInteractive = INTERACTIVE_ROLES.has(role)
      const isContent = CONTENT_ROLES.has(role) && !!name
      const hasPrimarySignal = isInteractive || isContent || hasValue
      const isGenericWithoutName = (!role || role === 'generic' || role === 'none') && !name

      if (!hasPrimarySignal) {
        incrementCount(droppedReasonCounts, 'no-primary-signal')
      } else if (isGenericWithoutName) {
        incrementCount(droppedReasonCounts, 'generic-without-name')
      }

      const shouldKeepPrimary = hasPrimarySignal && !isGenericWithoutName

      if (shouldKeepPrimary) {
        pushAccessNode({
          backendDOMNodeId,
          role,
          name,
          value,
          description,
          focused,
          checked,
          disabled,
        })

        if (result.length >= MAX_AX_SNAPSHOT_NODES) break
        continue
      }

      const fallbackEligible = !!backendDOMNodeId
        && !FALLBACK_EXCLUDED_ROLES.has(role)
        && (!!name || hasValue || focusable || focused)

      if (fallbackEligible) {
        fallbackCandidates.push({
          backendDOMNodeId,
          role,
          name,
          value,
          description,
          focused,
          checked,
          disabled,
        })
      }
    }

    let fallbackKept = 0
    if (result.length === 0 && fallbackCandidates.length > 0) {
      for (const candidate of fallbackCandidates) {
        const pushed = pushAccessNode(candidate)
        if (!pushed) break
        fallbackKept++
      }

      mainLog.info(
        `[browser-cdp] snapshot fallback engaged url=${this.webContents.getURL()} raw=${nodes.length} kept=${result.length} fallbackKept=${fallbackKept} roles=[${summarizeTopCounts(rawRoleCounts)}] dropped=[${summarizeTopCounts(droppedReasonCounts)}]`,
      )
    }

    if (result.length === 0 && nodes.length > 0) {
      mainLog.warn(
        `[browser-cdp] snapshot produced zero nodes url=${this.webContents.getURL()} raw=${nodes.length} roles=[${summarizeTopCounts(rawRoleCounts)}] dropped=[${summarizeTopCounts(droppedReasonCounts)}]`,
      )
    }

    return {
      url: this.webContents.getURL(),
      title: this.webContents.getTitle(),
      nodes: result,
    }
  }

  // ---------------------------------------------------------------------------
  // Screenshot Annotation Helpers
  // ---------------------------------------------------------------------------

  async getElementGeometry(ref: string): Promise<ElementGeometry> {
    const backendNodeId = this.refMap.get(ref)
    if (!backendNodeId) {
      throw new Error(`Element ${ref} not found. Run browser_snapshot first to get current element refs.`)
    }

    const { model } = await this.send('DOM.getBoxModel', { backendNodeId })
    const content = model.content as number[]

    const xs = [content[0], content[2], content[4], content[6]]
    const ys = [content[1], content[3], content[5], content[7]]

    const minX = Math.min(...xs)
    const maxX = Math.max(...xs)
    const minY = Math.min(...ys)
    const maxY = Math.max(...ys)

    const clickX = (content[0] + content[2] + content[4] + content[6]) / 4
    const clickY = (content[1] + content[3] + content[5] + content[7]) / 4

    const details = this.refDetails.get(ref)

    return {
      ref,
      role: details?.role,
      name: details?.name,
      box: {
        x: minX,
        y: minY,
        width: maxX - minX,
        height: maxY - minY,
      },
      clickPoint: { x: clickX, y: clickY },
    }
  }

  async getElementGeometryBySelector(selector: string): Promise<ElementGeometry> {
    const result = await this.send('Runtime.evaluate', {
      expression: `(() => {
        const candidates = Array.from(document.querySelectorAll(${JSON.stringify(selector)}));
        if (candidates.length === 0) return null;

        const isVisible = (el) => {
          if (!(el instanceof Element)) return false;
          const style = window.getComputedStyle(el);
          if (!style || style.display === 'none' || style.visibility === 'hidden') return false;
          if (Number(style.opacity || '1') === 0) return false;
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return false;
          return true;
        };

        const el = candidates.find(isVisible) || candidates[0];
        const rect = el.getBoundingClientRect();
        const tag = (el.tagName && typeof el.tagName === 'string') ? el.tagName.toLowerCase() : 'element';
        const text = (typeof el.textContent === 'string') ? el.textContent.slice(0, 120) : '';
        return {
          x: rect.left,
          y: rect.top,
          width: rect.width,
          height: rect.height,
          cx: rect.left + rect.width / 2,
          cy: rect.top + rect.height / 2,
          tag,
          text,
        };
      })()`,
      returnByValue: true,
    })

    const value = result?.result?.value
    if (!value) {
      throw new Error(`No element found for selector "${selector}"`)
    }

    if (Number(value.width) <= 0 || Number(value.height) <= 0) {
      throw new Error(`Element found for selector "${selector}" has zero size`)
    }

    return {
      ref: `selector:${selector}`,
      role: String(value.tag || 'element'),
      name: String(value.text || '').trim(),
      box: {
        x: Number(value.x),
        y: Number(value.y),
        width: Number(value.width),
        height: Number(value.height),
      },
      clickPoint: {
        x: Number(value.cx),
        y: Number(value.cy),
      },
    }
  }

  async getViewportMetrics(): Promise<ViewportMetrics> {
    const result = await this.send('Runtime.evaluate', {
      expression: `(() => ({
        width: window.innerWidth,
        height: window.innerHeight,
        dpr: window.devicePixelRatio || 1,
        scrollX: window.scrollX || 0,
        scrollY: window.scrollY || 0
      }))()`,
      returnByValue: true,
    })

    const v = result?.result?.value ?? {}
    return {
      width: Number(v.width || 0),
      height: Number(v.height || 0),
      dpr: Number(v.dpr || 1),
      scrollX: Number(v.scrollX || 0),
      scrollY: Number(v.scrollY || 0),
    }
  }

  async renderTemporaryOverlay(params: {
    geometries: ElementGeometry[]
    includeMetadata?: boolean
    metadataText?: string
    includeClickPoints?: boolean
  }): Promise<void> {
    const payload = {
      geometries: params.geometries,
      includeMetadata: !!params.includeMetadata,
      metadataText: params.metadataText || '',
      includeClickPoints: params.includeClickPoints !== false,
    }

    await this.send('Runtime.evaluate', {
      expression: `(() => {
        const existing = document.getElementById('__polo_ai_screenshot_overlay__');
        if (existing) existing.remove();

        const root = document.createElement('div');
        root.id = '__polo_ai_screenshot_overlay__';
        root.style.position = 'fixed';
        root.style.inset = '0';
        root.style.pointerEvents = 'none';
        root.style.zIndex = '2147483647';

        const payload = ${JSON.stringify(payload)};

        for (const g of payload.geometries || []) {
          const box = document.createElement('div');
          box.style.position = 'fixed';
          box.style.left = g.box.x + 'px';
          box.style.top = g.box.y + 'px';
          box.style.width = g.box.width + 'px';
          box.style.height = g.box.height + 'px';
          box.style.border = '2px solid rgba(59, 130, 246, 0.95)';
          box.style.borderRadius = '6px';

          root.appendChild(box);

          const label = document.createElement('div');
          label.style.position = 'fixed';
          label.style.left = g.box.x + 'px';
          label.style.top = Math.max(4, g.box.y - 24) + 'px';
          label.style.padding = '2px 6px';
          label.style.borderRadius = '6px';
          label.style.font = '12px -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif';
          label.style.background = 'rgba(15, 23, 42, 0.92)';
          label.style.color = 'white';
          label.style.maxWidth = '70vw';
          label.style.whiteSpace = 'nowrap';
          label.style.overflow = 'hidden';
          label.style.textOverflow = 'ellipsis';
          const labelText = [g.ref, g.role, g.name].filter(Boolean).join(' • ');
          label.textContent = labelText;
          root.appendChild(label);

          if (payload.includeClickPoints && g.clickPoint) {
            const point = document.createElement('div');
            point.style.position = 'fixed';
            point.style.left = (g.clickPoint.x - 4) + 'px';
            point.style.top = (g.clickPoint.y - 4) + 'px';
            point.style.width = '8px';
            point.style.height = '8px';
            point.style.borderRadius = '999px';
            point.style.background = 'rgba(239, 68, 68, 0.98)';

            root.appendChild(point);
          }
        }

        if (payload.includeMetadata && payload.metadataText) {
          const meta = document.createElement('div');
          meta.style.position = 'fixed';
          meta.style.right = '8px';
          meta.style.bottom = '8px';
          meta.style.padding = '4px 8px';
          meta.style.borderRadius = '6px';
          meta.style.font = '11px -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif';
          meta.style.background = 'rgba(15, 23, 42, 0.92)';
          meta.style.color = 'white';
          meta.textContent = payload.metadataText;
          root.appendChild(meta);
        }

        document.documentElement.appendChild(root);
      })()`,
    })
  }

  async clearTemporaryOverlay(): Promise<void> {
    await this.send('Runtime.evaluate', {
      expression: `(() => {
        const existing = document.getElementById('__polo_ai_screenshot_overlay__');
        if (existing) existing.remove();
      })()`,
    })
  }

  // ---------------------------------------------------------------------------
  // Native Mouse Input (uses webContents.sendInputEvent for trusted events)
  // ---------------------------------------------------------------------------

  /**
   * Generate a series of intermediate points between two coordinates.
   * Adds slight curve and jitter for realistic mouse movement.
   */
  private generateTrajectory(
    fromX: number, fromY: number,
    toX: number, toY: number,
    steps: number,
  ): Array<{ x: number; y: number }> {
    const points: Array<{ x: number; y: number }> = []
    for (let i = 1; i <= steps; i++) {
      const t = i / steps
      // Slight arc: offset perpendicular to the line
      const arcOffset = Math.sin(t * Math.PI) * Math.min(15, Math.sqrt((toX - fromX) ** 2 + (toY - fromY) ** 2) * 0.05)
      const dx = toX - fromX
      const dy = toY - fromY
      const len = Math.sqrt(dx * dx + dy * dy) || 1
      const perpX = -dy / len
      const perpY = dx / len
      // Small per-step jitter (±2px)
      const jitterX = (Math.random() - 0.5) * 4
      const jitterY = (Math.random() - 0.5) * 4
      points.push({
        x: Math.round(fromX + dx * t + perpX * arcOffset + jitterX),
        y: Math.round(fromY + dy * t + perpY * arcOffset + jitterY),
      })
    }
    // Ensure last point is exactly the target
    if (points.length > 0) {
      points[points.length - 1] = { x: Math.round(toX), y: Math.round(toY) }
    }
    return points
  }

  private sendMouseEvent(type: 'mouseMove' | 'mouseDown' | 'mouseUp', x: number, y: number, button?: 'left' | 'right' | 'middle', clickCount?: number): void {
    const event: Record<string, unknown> = { type, x: Math.round(x), y: Math.round(y) }
    if (button) event.button = button
    if (clickCount !== undefined) event.clickCount = clickCount
    this.webContents.sendInputEvent(event as any)
  }

  // Explicit CDP mouse fallback methods kept for resilience.
  private async clickAtCDP(x: number, y: number): Promise<void> {
    await this.beforeActionInput({x,y})
    await this.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button: 'left',
      clickCount: 1,
    })
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button: 'left',
      clickCount: 1,
    })
  }

  private async dragCDP(x1: number, y1: number, x2: number, y2: number): Promise<void> {
    const dx = x2 - x1
    const dy = y2 - y1
    const distance = Math.sqrt(dx * dx + dy * dy)
    const steps = Math.max(5, Math.min(20, Math.round(distance / 20)))
    let lastX = x1
    let lastY = y1

    await this.beforeActionInput()
    await this.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: x1,
      y: y1,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    })

    try {
      for (let i = 1; i <= steps; i++) {
        const t = i / steps
        const x = Math.round(x1 + dx * t)
        const y = Math.round(y1 + dy * t)
        await this.send('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x,
          y,
          button: 'left',
          buttons: 1,
        })
        lastX = x
        lastY = y

        if (i < steps) {
          await new Promise(resolve => setTimeout(resolve, 10))
        }
      }
    } finally {
      await this.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: lastX,
        y: lastY,
        button: 'left',
        buttons: 0,
        clickCount: 1,
      })
    }
  }

  // ---------------------------------------------------------------------------
  // Element Interaction
  // ---------------------------------------------------------------------------

  async clickAtCoordinates(x: number, y: number): Promise<void> {
    if(this.actionGuard.getStore()){
      // Authorized business clicks send no hover trajectory before the final
      // target check; a rejected action must not emit any page input event.
      await this.beforeActionInput({x,y})
      const zoom=this.webContents.getZoomFactor()
      this.sendMouseEvent('mouseDown',Math.round(x*zoom),Math.round(y*zoom),'left',1)
      this.sendMouseEvent('mouseUp',Math.round(x*zoom),Math.round(y*zoom),'left',1)
      return
    }
    try {
      // Generate short trajectory to the click target for realism
      const startX = x + (Math.random() - 0.5) * 60
      const startY = y + (Math.random() - 0.5) * 60
      const trajectory = this.generateTrajectory(startX, startY, x, y, 3 + Math.floor(Math.random() * 3))

      for (const point of trajectory) {
        this.sendMouseEvent('mouseMove', point.x, point.y)
        await new Promise(resolve => setTimeout(resolve, 4 + Math.random() * 8))
      }

      await this.beforeActionInput({x,y})
      this.sendMouseEvent('mouseDown', Math.round(x), Math.round(y), 'left', 1)
      await new Promise(resolve => setTimeout(resolve, 20 + Math.random() * 40))
      this.sendMouseEvent('mouseUp', Math.round(x), Math.round(y), 'left', 1)
    } catch (error) {
      if(this.actionGuard.getStore())throw error
      mainLog.warn(`[browser-cdp] native clickAt failed, falling back to CDP: ${error instanceof Error ? error.message : String(error)}`)
      await this.clickAtCDP(x, y)
    }
  }

  async drag(x1: number, y1: number, x2: number, y2: number): Promise<void> {
    try {
      const dx = x2 - x1
      const dy = y2 - y1
      const distance = Math.sqrt(dx * dx + dy * dy)
      const steps = Math.max(5, Math.min(20, Math.round(distance / 20)))

      // Move to start position
      this.sendMouseEvent('mouseMove', x1, y1)
      await new Promise(resolve => setTimeout(resolve, 10))

      // Press at start position
      this.sendMouseEvent('mouseDown', x1, y1, 'left', 1)
      await new Promise(resolve => setTimeout(resolve, 30))

      let lastX = x1
      let lastY = y1

      try {
        const trajectory = this.generateTrajectory(x1, y1, x2, y2, steps)
        for (let i = 0; i < trajectory.length; i++) {
          const point = trajectory[i]!
          this.sendMouseEvent('mouseMove', point.x, point.y)
          lastX = point.x
          lastY = point.y

          if (i < trajectory.length - 1) {
            await new Promise(resolve => setTimeout(resolve, 8 + Math.random() * 12))
          }
        }
      } catch (error) {
        // Always release even on error
        this.sendMouseEvent('mouseUp', lastX, lastY, 'left', 1)
        throw error
      }

      await new Promise(resolve => setTimeout(resolve, 20))
      this.sendMouseEvent('mouseUp', lastX, lastY, 'left', 1)
    } catch (error) {
      mainLog.warn(`[browser-cdp] native drag failed, falling back to CDP: ${error instanceof Error ? error.message : String(error)}`)
      await this.dragCDP(x1, y1, x2, y2)
    }
  }

  async typeText(text: string): Promise<void> {
    await this.beforeActionInput()
    for (const char of text) {
      await this.send('Input.dispatchKeyEvent', { type: 'keyDown', text: char })
      await this.send('Input.dispatchKeyEvent', { type: 'keyUp', text: char })
    }
  }

  async setClipboard(text: string): Promise<void> {
    await this.send('Runtime.evaluate', {
      expression: `navigator.clipboard.writeText(${JSON.stringify(text)})`,
      awaitPromise: true,
      userGesture: true,
    })
  }

  async getClipboard(): Promise<string> {
    const result = await this.send('Runtime.evaluate', {
      expression: 'navigator.clipboard.readText()',
      awaitPromise: true,
      userGesture: true,
    })
    return (result as any).result?.value ?? ''
  }

  /** POO-378 rule 14: evaluate a page script via CDP Runtime.evaluate so a
   *  page-thrown error surfaces with its ORIGINAL text under the
   *  [BROWSER_PAGE_ERROR] marker instead of Electron's generic "Script failed
   *  to execute" message. Serialization matches webContents.executeJavaScript
   *  (JSON by value): results the protocol cannot serialize by value (NaN,
   *  Infinity, -0, functions, DOM handles) resolve to null. A CDP transport
   *  failure (detached debugger, closed target) propagates verbatim — it is
   *  NOT a page error, so it never gains the marker. */
  async evaluateExpression(expression: string): Promise<unknown> {
    const result: any = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })
    if (result?.exceptionDetails) {
      throw new Error(`${PAGE_ERROR_MARKER} ${describePageException(result.exceptionDetails)}`)
    }
    return result?.result?.value ?? null
  }

  /** POO-478: the read-only `read` command's page probe — visible text of the
   *  whole page (document.body.innerText) or of one snapshot ref element
   *  (element.innerText, resolved through the refMap like click/fill). The
   *  innerText GETTER runs no page logic and nothing here dispatches input,
   *  so the command stays a pure read (never reaches the authorization
   *  layer). The cap mirrors the evaluate command's rendered-output cap
   *  (6000 chars in browser-tool-runtime); a longer read truncates and the
   *  flag tells the model-facing formatter to attach the hint footer. */
  async readText(ref?: string): Promise<import('@polo-ai/shared/agent/browser-tools').BrowserReadTextResult> {
    const READ_TEXT_MAX = 6000
    let text: unknown
    if (ref) {
      const backendNodeId = this.refMap.get(ref)
      if (!backendNodeId) {
        throw new Error(`Browser target reference expired. Run browser_snapshot first to get current element refs.`)
      }
      const { object } = await this.send('DOM.resolveNode', { backendNodeId })
      const result = await this.send('Runtime.callFunctionOn', {
        objectId: object.objectId,
        returnByValue: true,
        functionDeclaration: 'function() { return String(this.innerText ?? \'\'); }',
      })
      if (result?.exceptionDetails) {
        throw new Error(`${PAGE_ERROR_MARKER} ${describePageException(result.exceptionDetails)}`)
      }
      text = result?.result?.value
    } else {
      const result = await this.send('Runtime.evaluate', {
        expression: 'document.body ? String(document.body.innerText ?? \'\') : \'\'',
        returnByValue: true,
      })
      if (result?.exceptionDetails) {
        throw new Error(`${PAGE_ERROR_MARKER} ${describePageException(result.exceptionDetails)}`)
      }
      text = result?.result?.value
    }
    const full = typeof text === 'string' ? text : ''
    // POO-478 关卡前小修: a document mid-navigation has not parsed its <body>
    // yet, so the whole-page read comes back EMPTY — indistinguishable from a
    // rendered page that genuinely has no visible text, which made the runtime
    // hint "canvas-based page" while the page was simply still loading. One
    // extra evaluate, ONLY on the empty no-ref path, separates the two:
    // body missing → `notReady` (runtime says "still loading, read again"),
    // body present with no text → the plain empty read. Element reads are out
    // of scope: a stale ref already fails loudly in the refMap lookup.
    if (!ref && full === '') {
      try {
        const probe = await this.send('Runtime.evaluate', {
          expression: '!document.body',
          returnByValue: true,
        })
        if (!probe?.exceptionDetails && probe?.result?.value === true) {
          return { text: '', truncated: false, totalLength: 0, notReady: true }
        }
      } catch { /* probe failure keeps the plain empty read */ }
    }
    if (full.length > READ_TEXT_MAX) {
      return { text: full.slice(0, READ_TEXT_MAX), truncated: true, totalLength: full.length }
    }
    return { text: full, truncated: false, totalLength: full.length }
  }

  async clickElement(ref: string): Promise<ElementGeometry> {
    const backendNodeId = this.refMap.get(ref)
    if (!backendNodeId) {
      throw new Error(`Element ${ref} not found. Run browser_snapshot first to get current element refs.`)
    }

    try {
      // Resolve node to get objectId
      const { object } = await this.send('DOM.resolveNode', { backendNodeId })

      // Scroll element into view first
      await this.send('Runtime.callFunctionOn', {
        objectId: object.objectId,
        functionDeclaration: 'function() { this.scrollIntoViewIfNeeded(); }',
      })

      // Get element box model after scroll for up-to-date click coordinates
      const geometry = await this.getElementGeometry(ref)
      const x = geometry.clickPoint.x
      const y = geometry.clickPoint.y

      // Use native input events for trusted mouse interaction
      await this.clickAtCoordinates(x, y)

      return geometry
    } catch (err) {
      mainLog.error(`[browser-cdp] Click failed for ${ref}:`, err)
      throw new Error(`Failed to click ${ref}: ${err}`)
    }
  }

  /** POO-477 (POO-292 遗留一): the TOP-LEVEL frame identity — the same trusted
   *  url + documentId view inspectAction builds its facts from. The authorized
   *  arbitrary-script dispatch re-reads this right before the script runs and
   *  refuses on any change: evaluate has no usable element digest (its probe
   *  resolves the volatile page-level target by design), so the identity
   *  comparison replaces the digest comparison the other verbs get. */
  async topFrameIdentity(): Promise<{ url: string; documentId: string }> {
    const tree = await this.send('Page.getFrameTree')
    const frame = tree.frameTree.frame
    return { url: frame.url, documentId: frame.id + ':' + frame.loaderId }
  }

  /** Read-only facts for Host authorization. Resolves the original DOM node,
   * never accepts page/model supplied authorization or executable JS. */
  async inspectAction(parts: string[]): Promise<Omit<import('@polo-ai/shared/agent/browser-action-authorization').BrowserActionFacts, 'browserId'>> {    const tree = await this.send('Page.getFrameTree');
    const frame = tree.frameTree.frame;
    let objectId: string | undefined;
    let targetId = "";
    const ref = parts.find(p => /^@e\d+$/.test(p));
    if (ref) {
      const backendNodeId = this.refMap.get(ref);
      if (!backendNodeId) throw new Error('Browser target reference expired before dispatch');
      targetId = String(backendNodeId);
      objectId = (await this.send('DOM.resolveNode', { backendNodeId })).object.objectId;
    } else if (parts[0] === 'click-at') {
      const hit = await this.nodeAtViewportPoint(Number(parts[1]),Number(parts[2]));
      targetId = String(hit.backendNodeId);
      objectId = (await this.send('DOM.resolveNode', { backendNodeId: hit.backendNodeId })).object.objectId;
    } else {
      objectId = (await this.send('Runtime.evaluate', { expression: 'document.activeElement || document.body' })).result.objectId;
    }
    if(!targetId){const node=await this.send('DOM.describeNode',{objectId});targetId=String(node.node.backendNodeId)}
    const read = await this.send('Runtime.callFunctionOn', { objectId, returnByValue: true,
      functionDeclaration: `function() {
        const target = this.nodeType === 1 ? this : document.body;
        const form = target.form || target.closest('form');
        const scope = form || target.closest('[role="dialog"]') || document.body;
        const fields = {}; let incomplete=false;
        const aliases = {orderid:'orderId', order:'orderId', objectid:'objectId', projectid:'objectId', amount:'amount', total:'amount', price:'amount', currency:'currency', recipient:'recipient', payee:'recipient', merchant:'recipient', content:'content', message:'content'};
        for (const input of scope.querySelectorAll('input,textarea,select')) {
          const name = String(input.name || input.id || '').toLowerCase().replace(/[_-]/g,'');
          const key = aliases[name];
          if (key && !['password','file'].includes(input.type)) {
            if (fields[key] !== undefined) { fields[key] = ''; continue; }
            const value=String(input.value || '');
            if(value.length>65536){incomplete=true;fields[key]='';}else fields[key]=value;
          }
        }
        return {connected: target.isConnected, frameUrl: document.URL, tag: target.tagName.toLowerCase(), role: target.getAttribute('role') || '',
          name: String(target.getAttribute('aria-label') || target.innerText || target.getAttribute('placeholder') || '').trim().slice(0,500),
          href: target.href || '', inputType: target.type || '', formText: String(form?.innerText || '').slice(0,2000), fields,
          // POO-400 review follow-up: whether the target belongs to or lives
          // inside a <form> (target.form covers the form="id" association,
          // closest('form') the nesting). Structural and stable — unlike the
          // display probes it is part of the action digest.
          inForm: !!form,
          incomplete, hasInlineMutation: ['oninput','onchange','onbeforeinput','onpaste','onfocus','onblur'].some(k => target.hasAttribute(k))};
      }` });
    if (!read.result.value || read.exceptionDetails) throw new Error('Cannot verify browser target before dispatch');
    // Detect delegated listeners too (React / addEventListener), not only HTML attributes.
    let hasInputListeners=read.result.value.hasInlineMutation;
    if(['fill','type','paste','select'].includes(parts[0]??'')){
      const ancestors=await this.send('Runtime.callFunctionOn',{objectId,functionDeclaration:'function(){const a=[];for(let n=this;n;n=n.parentNode||n.host)a.push(n);a.push(window);return a}',returnByValue:false});
      const properties=await this.send('Runtime.getProperties',{objectId:ancestors.result.objectId,ownProperties:true});
      for(const property of properties.result){
        if(!/^\d+$/.test(property.name)||!property.value?.objectId)continue;
        const events=await this.send('DOMDebugger.getEventListeners',{objectId:property.value.objectId});
        if(events.listeners.some((event:{type:string})=>['input','change','beforeinput','keydown','keyup','keypress','paste','focus','blur','focusin','focusout'].includes(event.type))){hasInputListeners=true;break}
      }
      await this.send('Runtime.releaseObject',{objectId:ancestors.result.objectId});
    }
    // POO-378 rule 7: display-only probes for the confirmation card. Both are
    // best-effort — a failing read records '' and NEVER fails the inspection
    // or marks facts incomplete. digestFacts strips `display` from the action
    // digest and classification never reads it. POO-477 adds the §5 clue
    // probes (credential / icon / container / key region) to the same
    // non-digest block below.
    let display: { pageTitle?: string; targetLabel?: string; isCredentialTarget?: boolean; iconClueText?: string; containerText?: string; regionText?: string } = { pageTitle: '', targetLabel: '' };
    try {
      const title = await this.send('Runtime.evaluate', { expression: 'document.title', returnByValue: true });
      // Review P3-A: display facts are bounded like `name` (:942) — a hostile
      // or enormous page title must not stream unbounded into the card.
      if (typeof title?.result?.value === 'string') display.pageTitle = title.result.value.trim().slice(0,500);
    } catch { /* keep the empty title */ }
    if (objectId) {
      try {
        const label = await this.send('Runtime.callFunctionOn', { objectId, returnByValue: true, functionDeclaration: `function() {
          const target = this.nodeType === 1 ? this : document.body;
          if (target === document.body || target === document.documentElement) return '';
          const trim = (v) => String(v ?? '').trim();
          const aria = trim(target.getAttribute('aria-label'));
          if (aria) return aria;
          const labelledBy = trim(target.getAttribute('aria-labelledby'));
          if (labelledBy) {
            const parts = labelledBy.split(/\s+/).map(id => { const el = document.getElementById(id); return el ? trim(el.textContent) : ''; }).filter(Boolean);
            if (parts.length > 0) return parts.join(' ');
          }
          let labelText = '';
          if (target.labels && typeof target.labels[Symbol.iterator] === 'function') {
            for (const l of target.labels) { const t = trim(l.textContent); if (t) { labelText = t; break; } }
          }
          if (!labelText) {
            const id = trim(target.getAttribute('id'));
            if (id) {
              for (const l of document.querySelectorAll('label[for]')) {
                if (trim(l.getAttribute('for')) === id) { labelText = trim(l.textContent); break; }
              }
            }
          }
          if (labelText) return labelText;
          // POO-400 DEFECT-02: <input> has no innerText, so button-type
          // inputs show their value as the only visible label and image
          // inputs show their alt — value/alt outrank placeholder and title
          // here, as they do in the accessibility name of these elements: a
          // submit button that also carries placeholder/title attributes
          // must be named 「保存」, not 「搜索」/「查看」. Without these
          // branches the card falls back to the positional sentence and the
          // dangerous-word check cannot see e.g. 「保存」 on
          // <input type=submit value=保存>.
          // The DOM value property is read on purpose: a dirty value IS
          // the currently displayed label for button/reset/submit inputs.
          // Gated on localName — tagName keeps document case (lowercase in
          // XHTML, uppercase in HTML) while localName is always lowercase —
          // of the INPUT element itself: a plain <button> keeps its existing
          // probe result — its label already reaches facts.name through
          // innerText and its value attribute is the invisible FORM
          // SUBMISSION value (the visible label is the innerText), so it
          // must not leak into the card.
          const type = trim(target.getAttribute('type')).toLowerCase();
          if (target.localName === 'input') {
            if (type === 'image') { const alt = trim(target.alt); if (alt) return alt; }
            if (type === 'submit' || type === 'button' || type === 'reset') { const value = trim(target.value); if (value) return value; }
          }
          // POO-404 rule 01 (review P2-2): an ICON-ONLY button's accessible name
          // lives in its SUBTREE — the svg's own aria-label or <title>, or a
          // nested img's alt. These join the fallback chain ahead of
          // placeholder/title so the word lists see 删除 on
          // <button><svg><title>删除</title></svg></button> (and the targetText
          // the authorization model receives is non-empty). aria-label outranks
          // <title> within the svg, mirroring the target element's own chain.
          // Gated on NO direct text: a button with visible text already carries
          // it in facts.name via innerText (the plain-button pin below).
          if (!trim(target.innerText) && typeof target.querySelector === 'function') {
            const svg = target.querySelector('svg');
            if (svg) {
              const svgLabel = trim(svg.getAttribute('aria-label'));
              if (svgLabel) return svgLabel;
              const svgTitle = svg.querySelector('title');
              const svgTitleText = svgTitle ? trim(svgTitle.textContent) : '';
              if (svgTitleText) return svgTitleText;
            }
            const img = target.querySelector('img[alt]');
            const imgAlt = img ? trim(img.getAttribute('alt')) : '';
            if (imgAlt) return imgAlt;
          }
          const placeholder = trim(target.getAttribute('placeholder'));
          if (placeholder) return placeholder;
          const title = trim(target.getAttribute('title'));
          if (title) return title;
          return '';
        }` });
        // Review P3-A: same 500-char bound as `name`/pageTitle.
        if (!label.exceptionDetails && typeof label?.result?.value === 'string') display.targetLabel = label.result.value.slice(0,500);
      } catch { /* keep the empty label */ }
    }
    // POO-477 §5 classification clue probes — ① credential markers (password
    // type, autofill tokens, credential words in the element's identity plus
    // its <label> text, 16-19-digit card values), ③ icon clues (class names,
    // data-icon / icon-* attributes, svg-use hrefs), ④ a confirm-type
    // button's dialog text, ⑤ the key command's region text (the focused
    // editable's own text plus the submit-control labels of its enclosing
    // form/dialog). Clues ONLY feed the black-list
    // model's classification (the POO-477 wiring reads them from the
    // non-digest display block); they never reach a confirmation card and
    // never enter the action digest. Best-effort like every display probe: a
    // failing read leaves the clue unset and never fails the inspection or
    // marks facts incomplete. Keys are attached only when meaningful, so
    // clue-less pages keep the lean display block.
    if (objectId) {
      try {
        const clue = await this.send('Runtime.callFunctionOn', { objectId, returnByValue: true,
          arguments: [
            { value: parts[0]?.toLowerCase() ?? '' },
            { value: display.targetLabel || read.result.value.name },
          ],
          functionDeclaration: `function(verb, targetLabelText) {
            const target = this.nodeType === 1 ? this : document.body;
            const trim = (v) => String(v ?? '').trim();
            const visibleText = (el) => el ? trim(el.innerText) : '';
            // ① credential: password inputs; autofill tokens; credential words
            // in name/id/placeholder/aria-label AND the <label> text (review
            // P1-3①: label[for] and the wrapping label — a field named "code"
            // labelled 验证码 is a credential target even though its name is
            // clean); a 16-19 digit value in a card-named numeric/text
            // inputmode field (third-round review P3-1: spaces stripped first —
            // grouped "4111 1111 1111 1111" spellings hit too). The English
            // card-number wording is loosened (review P1-3② and third-round
            // review P3-1): card/cc + separator-insensitive number/no/num/#
            // (cardNumber, card-number, card_no, ccnum, "Card no.", card #…)
            // and Credit/Debit card annotations — the
            // value the user is ABOUT to type is judged at the authorization
            // core instead, where the 16-19 digit rule runs on the input value.
            let isCredentialTarget = false;
            if (target.localName === 'input' || target.localName === 'textarea') {
              const type = trim(target.getAttribute('type')).toLowerCase();
              const autocomplete = trim(target.getAttribute('autocomplete')).toLowerCase();
              let labelText = '';
              if (target.labels && typeof target.labels[Symbol.iterator] === 'function') {
                for (const l of target.labels) { labelText += ' ' + trim(l.textContent); }
              } else {
                const domId = trim(target.getAttribute('id'));
                if (domId && typeof document.querySelectorAll === 'function') {
                  for (const l of document.querySelectorAll('label[for]')) {
                    if (trim(l.getAttribute('for')) === domId) labelText += ' ' + trim(l.textContent);
                  }
                }
                const wrapping = target.closest && typeof target.closest === 'function' ? target.closest('label') : null;
                if (wrapping) labelText += ' ' + trim(wrapping.textContent);
              }
              const identity = trim([target.getAttribute('name'), target.getAttribute('id'), target.getAttribute('placeholder'), target.getAttribute('aria-label'), labelText].join(' ')).toLowerCase();
              // Fourth round (review P3): the Credit/Debit card annotation must
              // NOT swallow the cardHOLDER field — "Credit cardholder" names the
              // cardholder, not the card number. The number-qualifier branch
              // already requires number/no/num/# after card/cc, so only this
              // annotation branch needs the (?!\…holder) guard.
              const words = /密码|验证码|卡号|安全码|password|passcode|otp|(?:card|cc)[\\s._#-]*(?:number|no|num|#)|(?:credit|debit)[\\s._#-]*card(?![\\s._#-]*holder)/i;
              const inputMode = trim(target.getAttribute('inputmode')).toLowerCase();
              isCredentialTarget = (target.localName === 'input' && type === 'password')
                || ['password', 'cc-number', 'cc-csc', 'one-time-code'].some(marker => autocomplete.includes(marker))
                || words.test(identity)
                || ((inputMode === 'numeric' || inputMode === 'text')
                  // \\s strip + \\d on purpose: this source lives in a template
                  // literal — a single backslash would evaluate away before
                  // dispatch. Fourth round (review P3): hyphens stripped after
                  // whitespace — "4111-1111-1111-1111" groups hit too.
                  && /^\\d{16,19}$/.test(trim(target.value).replace(/\\s+/g, '').replace(/-/g, ''))
                  && /卡|card|卡号/i.test(trim(target.getAttribute('name') + ' ' + target.getAttribute('placeholder'))));
            }
            // ③ icon clues: class names + icon attributes + svg-use hrefs (≤500).
            const iconParts = [];
            const className = trim(target.getAttribute('class'));
            if (className) iconParts.push(className);
            const attrs = target.attributes;
            for (let i = 0; i < attrs.length; i++) {
              const attrName = String(attrs[i].name || '').toLowerCase();
              if (attrName === 'data-icon' || attrName.indexOf('icon-') === 0) iconParts.push(trim(attrs[i].value));
            }
            const use = typeof target.querySelector === 'function' ? target.querySelector('use') : null;
            if (use) iconParts.push(trim(use.getAttribute('href') || use.getAttribute('xlink:href')));
            const iconClueText = iconParts.filter(Boolean).join(' ').slice(0, 500);
            // ④ container text — ONE source only (third-round review P1-B): a
            // confirm-type button (word-boundary hit on 确认|确定|ok|confirm —
            // P2-1: Book now / Look up / Cookie settings carry an "ok" INSIDE a
            // word and must not read as confirm-type) reads its nearest
            // dialog. The inline-onsubmit form-text branch was REMOVED:
            // onsubmit fires on SUBMIT, not while typing, and the branch dyed
            // clicks and any target inside the form — traditional sites got
            // the same mis-ask the React narrowing already fixed. Delegated
            // listeners (React) never triggered it anyway. Every other case
            // answers ''.
            let containerText = '';
            const targetText = trim(targetLabelText) || trim(target.innerText);
            if (/(?:确认|确定|\b(?:ok|confirm)\b)/i.test(targetText))
              containerText = visibleText(target.closest('dialog,[role="dialog"]')).slice(0, 300);
            // ⑤ key region text (review P3-④, third-round review P1-C widened,
            // fourth-round review P1): the labels of the SUBMIT controls in the
            // focused editable element's nearest form/[role=dialog] FIRST, then
            // the editable's OWN text (placeholder / value / label /
            // aria-label). The own-text-first order squeezed 「发送」 out of
            // the 300-char window on a long draft and Enter missed the outbound
            // card — submit labels are short, so they lead and the own text is
            // capped at 120 separately. Only submit-class controls join.
            // EXPLICIT submit controls take priority: input[type=submit]'s
            // value and a <button> whose type is submit or default (explicit
            // type=button and type=reset are NOT submit). [role=button]
            // controls join ONLY when the container has NO explicit submit
            // control, and even then links (<a role=button>) and non-submit
            // inputs (<input type=button role=button>) stay out — the
            // 「删除草稿」 link/button beside a composer must not dye the
            // region (accessibility name = visible text, aria-label fallback).
            // The older whole-container read dyed a chat Enter with unrelated
            // page words; this read is scoped to submit controls only.
            let regionText = '';
            if (verb === 'key') {
              const editable = (document.activeElement || target).closest('[contenteditable=""],[contenteditable="true"],[contenteditable="plaintext-only"],textarea,input');
              if (editable) {
                const ownPlaceholder = trim(editable.getAttribute('placeholder'));
                const ownValue = typeof editable.value === 'string' ? trim(editable.value) : trim(editable.textContent);
                let ownLabelText = '';
                if (editable.labels && typeof editable.labels[Symbol.iterator] === 'function') {
                  for (const l of editable.labels) { const t = trim(l.textContent); if (t) { ownLabelText = t; break; } }
                }
                const ownAriaLabel = trim(editable.getAttribute('aria-label'));
                const submitLabels = [];
                const region = editable.closest('form,[role="dialog"]');
                if (region && typeof region.querySelectorAll === 'function') {
                  const explicitLabels = [];
                  for (const control of region.querySelectorAll('input[type="submit"],button')) {
                    const controlTag = String(control.localName || '').toLowerCase();
                    if (controlTag === 'button') {
                      const buttonType = trim(control.getAttribute('type')).toLowerCase();
                      if (buttonType === 'button' || buttonType === 'reset') continue;
                      const controlLabel = trim(control.innerText) || trim(control.getAttribute('aria-label'));
                      if (controlLabel) explicitLabels.push(controlLabel);
                    } else {
                      const submitValue = trim(control.getAttribute('value'));
                      if (submitValue) explicitLabels.push(submitValue);
                    }
                  }
                  if (explicitLabels.length > 0) {
                    submitLabels.push(...explicitLabels);
                  } else {
                    for (const control of region.querySelectorAll('[role="button"]')) {
                      const controlTag = String(control.localName || '').toLowerCase();
                      if (controlTag === 'a') continue;
                      // POO-477 终审 P3-1: an explicit <button type="button"
                      // role="button"> is NOT submit-class either — without this
                      // skip its label dyed the key region and Enter asked a
                      // card the explicit round would never have asked.
                      // 关卡前小修: type=reset joins the same skip so the
                      // fallback round matches the explicit round's口径
                      // (reset clears a form, it never submits).
                      if (controlTag === 'button' && (trim(control.getAttribute('type')).toLowerCase() === 'button' || trim(control.getAttribute('type')).toLowerCase() === 'reset')) continue;
                      if (controlTag === 'input') {
                        if (trim(control.getAttribute('type')).toLowerCase() !== 'submit') continue;
                        const submitValue = trim(control.getAttribute('value'));
                        if (submitValue) submitLabels.push(submitValue);
                        continue;
                      }
                      const controlLabel = trim(control.innerText) || trim(control.getAttribute('aria-label'));
                      if (controlLabel) submitLabels.push(controlLabel);
                    }
                  }
                }
                const ownText = [ownPlaceholder, ownValue, ownLabelText, ownAriaLabel].filter(Boolean).join(' ').slice(0, 120);
                regionText = [...submitLabels, ownText].filter(Boolean).join(' ').slice(0, 300);
              }
            }
            return { isCredentialTarget, iconClueText, containerText, regionText };
          }` });
        const clueValue = clue?.result?.value;
        if (clueValue && !clue.exceptionDetails) {
          if (clueValue.isCredentialTarget === true) display.isCredentialTarget = true;
          if (typeof clueValue.iconClueText === 'string' && clueValue.iconClueText !== '') display.iconClueText = clueValue.iconClueText;
          if (typeof clueValue.containerText === 'string' && clueValue.containerText !== '') display.containerText = clueValue.containerText;
          if (typeof clueValue.regionText === 'string' && clueValue.regionText !== '') display.regionText = clueValue.regionText;
        }
      } catch { /* clues stay unset */ }
    }
    return { ...read.result.value, hasInlineMutation:hasInputListeners,targetId,zoomFactor:this.webContents.getZoomFactor(),url: frame.url, documentId: frame.id + ':' + frame.loaderId, display };
  }

  private async nodeAtViewportPoint(x:number,y:number,includeUserAgentShadowDOM=false):Promise<{backendNodeId:number}>{
    // DOM.getNodeForLocation takes document coordinates, while native input
    // and getBoxModel use the visible viewport. Keep hit tests correct after scroll.
    const metrics=await this.send('Page.getLayoutMetrics')
    const viewport=metrics.cssVisualViewport??metrics.visualViewport
    // POO-400 OBS-01a: the default lookup keeps includeUserAgentShadowDOM
    // FALSE. With it enabled Chromium reports hits inside a form control's
    // user-agent shadow root (e.g. <input type=submit> resolves to the
    // input's #document-fragment), and Node.contains() below does not cross
    // the shadow boundary — so every authorized click on an
    // input/textarea/select was refused as a changed landing target. The UA
    // shadow is browser-internal structure the page cannot place foreign
    // elements into, so resolving the hit back to the host element is safe:
    // a click actually covered by a DIFFERENT element still resolves to that
    // other element and keeps failing the match.
    // POO-400 review follow-up: the flag is a parameter so the landing
    // recheck (actionPointMatches) can retry with TRUE — a target that
    // itself lives inside a UA shadow tree (a <video controls> play button,
    // a date field's internals) resolves to its HOST under the default and
    // was refused, which passed before OBS-01a. The default stays false so
    // click-at inspect and the strict landing lookup stay consistent.
    return this.send('DOM.getNodeForLocation',{x:Math.round(x+(viewport.pageX??0)),y:Math.round(y+(viewport.pageY??0)),includeUserAgentShadowDOM})
  }

  async actionPointMatches(targetId:string,x:number,y:number):Promise<boolean>{
    // POO-400 review follow-up: two-stage landing hit.
    // Stage 1 keeps the strict OBS-01a resolution (no UA shadow tree): a hit
    // inside a form control's shadow root resolves back to the HOST element,
    // which restores authorized clicks on the control itself.
    // Stage 2 runs only when stage 1 missed, and retries the lookup with the
    // UA shadow tree INCLUDED so a target inside such a tree (video play
    // button, date-field internals) can match the hit Chromium reports
    // there — the one class OBS-01a's host-resolution regressed. Both stages
    // run the IDENTICAL comparison string; nothing else is loosened.
    // COVERAGE HONESTY: stage 2 is NOT exercised by the e2e fixtures (they
    // contain no UA-shadow-internal targets) — it is a fallback kept to
    // preserve the pre-OBS-01a behavior for that class. If Chromium were to
    // report a ShadowRoot itself for such a hit, the comparison simply
    // misses again and the action is refused — safe either way.
    const target=await this.send('DOM.resolveNode',{backendNodeId:Number(targetId)})
    const matchDeclaration='function(hit){return this===hit||this.contains(hit)}'
    const hitMatches=async (includeUserAgentShadowDOM:boolean):Promise<boolean>=>{
      const hit=await this.nodeAtViewportPoint(x,y,includeUserAgentShadowDOM)
      const actual=await this.send('DOM.resolveNode',{backendNodeId:hit.backendNodeId})
      const match=await this.send('Runtime.callFunctionOn',{objectId:target.object.objectId,arguments:[{objectId:actual.object.objectId}],returnByValue:true,functionDeclaration:matchDeclaration})
      return match.result.value===true
    }
    if (await hitMatches(false)) return true
    return hitMatches(true)
  }

  async fillElement(ref: string, value: string): Promise<ElementGeometry> {
    const backendNodeId = this.refMap.get(ref)
    if (!backendNodeId) {
      throw new Error(`Element ${ref} not found. Run browser_snapshot first to get current element refs.`)
    }

    try {
      await this.beforeActionInput()
      // Focus the element first
      await this.send('DOM.focus', { backendNodeId })

      // Clear existing content
      const { object } = await this.send('DOM.resolveNode', { backendNodeId })
      await this.send('Runtime.callFunctionOn', {
        objectId: object.objectId,
        functionDeclaration: `function() {
          this.value = '';
          this.dispatchEvent(new Event('input', { bubbles: true }));
        }`,
      })

      // Type the new value character by character for realistic input
      for (const char of value) {
        await this.send('Input.dispatchKeyEvent', {
          type: 'keyDown',
          text: char,
        })
        await this.send('Input.dispatchKeyEvent', {
          type: 'keyUp',
          text: char,
        })
      }

      // Dispatch change event
      await this.send('Runtime.callFunctionOn', {
        objectId: object.objectId,
        functionDeclaration: `function() {
          this.dispatchEvent(new Event('change', { bubbles: true }));
        }`,
      })

      return await this.getElementGeometry(ref)
    } catch (err) {
      mainLog.error(`[browser-cdp] Fill failed for ${ref}:`, err)
      throw new Error(`Failed to fill ${ref}: ${err}`)
    }
  }

  async selectOption(ref: string, value: string): Promise<ElementGeometry> {
    await this.beforeActionInput()
    const backendNodeId = this.refMap.get(ref)
    if (!backendNodeId) {
      throw new Error(`Element ${ref} not found. Run browser_snapshot first to get current element refs.`)
    }

    try {
      const { object } = await this.send('DOM.resolveNode', { backendNodeId })
      const result = await this.send('Runtime.callFunctionOn', {
        objectId: object.objectId,
        returnByValue: true,
        functionDeclaration: `function(val) {
          const normalize = (input) => String(input ?? '').trim().toLowerCase()
          const desired = normalize(val)

          const isVisible = (el) => {
            if (!el || !(el instanceof Element)) return false
            const style = window.getComputedStyle(el)
            if (!style) return false
            if (style.display === 'none' || style.visibility === 'hidden') return false
            if (Number(style.opacity || '1') === 0) return false
            const rect = el.getBoundingClientRect()
            return rect.width > 0 && rect.height > 0
          }

          const fireClick = (el) => {
            if (!el) return
            const events = [
              ['pointerdown', PointerEvent],
              ['mousedown', MouseEvent],
              ['pointerup', PointerEvent],
              ['mouseup', MouseEvent],
              ['click', MouseEvent],
            ]
            for (const [name, EventCtor] of events) {
              try {
                el.dispatchEvent(new EventCtor(name, { bubbles: true, cancelable: true, composed: true }))
              } catch {
                el.dispatchEvent(new Event(name, { bubbles: true, cancelable: true }))
              }
            }
          }

          const readOptionValue = (el) => {
            if (!el || !(el instanceof Element)) return ''
            return (
              el.getAttribute('data-value')
              || el.getAttribute('value')
              || el.textContent
              || ''
            )
          }

          const hasDesired = (input) => normalize(input).includes(desired)

          const isNativeSelect = this instanceof HTMLSelectElement || String(this.tagName || '').toLowerCase() === 'select'
          if (isNativeSelect) {
            // AX snapshots expose visible labels; their underlying option
            // values may be opaque IDs. Prefer an exact value, otherwise only
            // accept one matching label. Never clear an existing selection
            // just because a model supplied an unknown/ambiguous option.
            const enabledOptions = Array.from(this.options).filter(option => !option.disabled && !option.parentElement?.disabled)
            const valueMatches = enabledOptions.filter(option => option.value === val)
            const matches = valueMatches.length > 0 ? valueMatches : enabledOptions.filter(option => normalize(option.label || option.textContent) === desired)
            if (this.disabled || matches.length !== 1) {
              return { ok: false, strategy: 'native', reason: 'option is missing, disabled or ambiguous', selectedValue: this.value || '', selectedText: '' }
            }
            const target = matches[0]
            this.value = target.value
            this.dispatchEvent(new Event('input', { bubbles: true }))
            this.dispatchEvent(new Event('change', { bubbles: true }))

            const selected = this.selectedOptions && this.selectedOptions.length > 0 ? this.selectedOptions[0] : null
            const verified = selected === target && this.value === target.value
            return {
              ok: verified,
              strategy: 'native',
              reason: verified ? undefined : 'native select value did not update as expected',
              selectedValue: this.value || '',
              selectedText: selected ? String(selected.textContent || '').trim() : '',
            }
          }

          this.focus && this.focus()
          fireClick(this)

          const candidateContainers = []
          const linkedIds = [this.getAttribute('aria-controls'), this.getAttribute('aria-owns')].filter(Boolean)
          for (const id of linkedIds) {
            const linked = document.getElementById(id)
            if (linked && isVisible(linked)) candidateContainers.push(linked)
          }

          const expandedCombos = Array.from(document.querySelectorAll('[role="combobox"][aria-expanded="true"]'))
          for (const combo of expandedCombos) {
            if (isVisible(combo) && combo !== this) candidateContainers.push(combo)
            const controls = combo.getAttribute('aria-controls') || combo.getAttribute('aria-owns')
            if (controls) {
              const linked = document.getElementById(controls)
              if (linked && isVisible(linked)) candidateContainers.push(linked)
            }
          }

          for (const listbox of Array.from(document.querySelectorAll('[role="listbox"]'))) {
            if (isVisible(listbox)) candidateContainers.push(listbox)
          }

          const seen = new Set()
          const uniqueContainers = candidateContainers.filter((el) => {
            if (!el) return false
            if (seen.has(el)) return false
            seen.add(el)
            return true
          })

          const gatherOptions = (container) => {
            if (!container || !(container instanceof Element)) return []
            const options = Array.from(container.querySelectorAll('[role="option"], option, [data-value]'))
            return options.filter((opt) => isVisible(opt))
          }

          let options = []
          for (const container of uniqueContainers) {
            const local = gatherOptions(container)
            if (local.length > 0) {
              options = local
              break
            }
          }

          if (options.length === 0) {
            options = Array.from(document.querySelectorAll('[role="option"], option, [data-value]')).filter((opt) => isVisible(opt))
          }

          let matched = options.find((opt) => normalize(readOptionValue(opt)) === desired)
          if (!matched) matched = options.find((opt) => hasDesired(readOptionValue(opt)))

          if (!matched) {
            return {
              ok: false,
              strategy: 'aria',
              reason: 'option "' + val + '" not found in active listbox',
              selectedValue: '',
              selectedText: '',
            }
          }

          fireClick(matched)

          const selfValue = (
            this.value
            || this.getAttribute('value')
            || this.getAttribute('aria-valuetext')
            || this.getAttribute('aria-label')
            || this.textContent
            || ''
          )
          const matchedValue = readOptionValue(matched)
          const verified = hasDesired(selfValue) || hasDesired(matchedValue)

          return {
            ok: verified,
            strategy: 'aria',
            reason: verified ? undefined : 'option click succeeded but control state did not reflect selected value',
            selectedValue: String(selfValue || ''),
            selectedText: String(matchedValue || '').trim(),
          }
        }`,
        arguments: [{ value }],
      })

      const details = result?.result?.value as {
        ok?: boolean
        strategy?: string
        reason?: string
        selectedValue?: string
        selectedText?: string
      } | undefined

      if (details?.ok === false) {
        throw new Error(
          [
            `Selection did not bind to form state`,
            details.strategy ? `strategy=${details.strategy}` : null,
            details.reason ? `reason=${details.reason}` : null,
            details.selectedValue ? `selectedValue=${details.selectedValue}` : null,
            details.selectedText ? `selectedText=${details.selectedText}` : null,
          ].filter(Boolean).join('; '),
        )
      }

      return await this.getElementGeometry(ref)
    } catch (err) {
      mainLog.error(`[browser-cdp] Select failed for ${ref}:`, err)
      throw new Error(`Failed to select option in ${ref}: ${err}`)
    }
  }

  async setFileInputFiles(ref: string, filePaths: string[]): Promise<ElementGeometry> {
    const backendNodeId = this.refMap.get(ref)
    if (!backendNodeId) {
      throw new Error(`Element ${ref} not found. Run browser_snapshot first to get current element refs.`)
    }

    try {
      await this.send('DOM.setFileInputFiles', {
        files: filePaths,
        backendNodeId,
      })

      return await this.getElementGeometry(ref)
    } catch (err) {
      mainLog.error(`[browser-cdp] setFileInputFiles failed for ${ref}:`, err)
      throw new Error(`Failed to set files on ${ref}: ${err}`)
    }
  }
}

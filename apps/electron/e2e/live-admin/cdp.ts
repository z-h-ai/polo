// 极简 CDP（Chrome DevTools Protocol）客户端与真实输入辅助。
// 收编自（只读参考）：zaige-game-v21/e2e/client/lib/cdp.ts 全文、
// /Users/wow/reports/2026-12-04-polo-product-maker/e2e/client-rehearsal.mjs 第 308-353 行。
//
// 安全约定：本文件的所有错误信息只带方法名与标签，绝不携带 CDP 参数或求值表达式——
// 登录表达式里会出现密码。需要回显的文本一律先过 redactSecrets()。

export class CdpError extends Error {}

export interface CdpTargetInfo {
  targetId: string
  type: string
  url: string
  title?: string
}

export interface CdpSession {
  cdp: CdpClient
  target: CdpTargetInfo
  sessionId: string
}

interface Pending {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

type EventHandler = (params: Record<string, unknown>, sessionId?: string) => void

/** 模块级秘密登记表：evaluate 失败回显等无法逐点传参的出口统一脱敏。 */
const registeredSecrets: string[] = []

/** 登记一个秘密（例如本次登录的密码），之后所有 redactSecrets 调用都会遮掉它。 */
export function registerSecret(secret: string): void {
  if (secret && !registeredSecrets.includes(secret)) registeredSecrets.push(secret)
}

/** 遮掉 Bearer 令牌、形如 JWT 的 eyJ… 片段与登记过的（或传入的）秘密。 */
export function redactSecrets(text: string, extraSecrets?: string[]): string {
  let out = text
    .replace(/(Bearer\s+)\S+/gi, '$1***')
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, '***')
  for (const secret of [...(extraSecrets ?? []), ...registeredSecrets]) {
    if (secret && out.includes(secret)) out = out.replaceAll(secret, '***')
  }
  return out
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export class CdpClient {
  private ws: WebSocket | null = null
  private nextId = 1
  private readonly pending = new Map<number, Pending>()
  private readonly handlers = new Map<string, Set<EventHandler>>()

  /** 连接浏览器级端点（ws://127.0.0.1:<port>/…，来自 /json/version 的 webSocketDebuggerUrl）。 */
  static async connect(wsUrl: string, timeoutMs = 15000): Promise<CdpClient> {
    const client = new CdpClient()
    const ws = new WebSocket(wsUrl)
    client.ws = ws
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new CdpError(`CDP WebSocket 连接超时（${timeoutMs}ms）`)), timeoutMs)
      ws.addEventListener('open', () => { clearTimeout(timer); resolve() })
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new CdpError('CDP WebSocket 连接失败')) })
    })
    ws.addEventListener('message', (event) => client.onMessage(String(event.data)))
    ws.addEventListener('close', () => client.rejectAll(new CdpError('CDP WebSocket 已关闭')))
    ws.addEventListener('error', () => client.rejectAll(new CdpError('CDP WebSocket 错误')))
    return client
  }

  private onMessage(raw: string): void {
    let message: Record<string, unknown>
    try { message = JSON.parse(raw) as Record<string, unknown> } catch { return }
    if (typeof message.id === 'number') {
      const pending = this.pending.get(message.id)
      if (!pending) return
      this.pending.delete(message.id)
      clearTimeout(pending.timer)
      if (message.error) {
        const error = message.error as { message?: string }
        // 只带方法名级别的简短错误，不带请求参数。
        pending.reject(new CdpError(`CDP 请求失败：${redactSecrets(String(error.message ?? 'unknown')).slice(0, 200)}`))
      } else {
        pending.resolve(message.result ?? {})
      }
      return
    }
    if (typeof message.method === 'string') {
      const handlers = this.handlers.get(message.method)
      if (handlers) {
        const params = (message.params ?? {}) as Record<string, unknown>
        const sessionId = typeof message.sessionId === 'string' ? message.sessionId : undefined
        for (const handler of [...handlers]) {
          try { handler(params, sessionId) } catch { /* 事件处理器异常不阻塞消息循环 */ }
        }
      }
    }
  }

  private rejectAll(error: Error): void {
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
  }

  on(method: string, handler: EventHandler): () => void {
    let set = this.handlers.get(method)
    if (!set) {
      set = new Set()
      this.handlers.set(method, set)
    }
    set.add(handler)
    return () => { set?.delete(handler) }
  }

  async send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    timeoutMs = 30000,
  ): Promise<T> {
    const ws = this.ws
    if (!ws || ws.readyState !== 1) throw new CdpError(`CDP 未连接，无法发送 ${method}`)
    const id = this.nextId++
    const payload: Record<string, unknown> = { id, method, params }
    if (sessionId) payload.sessionId = sessionId
    const result = new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new CdpError(`CDP 请求超时（${timeoutMs}ms）：${method}`))
      }, timeoutMs)
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer })
    })
    ws.send(JSON.stringify(payload))
    return result
  }

  close(): void {
    this.rejectAll(new CdpError('CDP 客户端主动关闭'))
    try { this.ws?.close() } catch { /* 已关闭 */ }
    this.ws = null
  }
}

/** 请求 /json/version 取浏览器级 webSocketDebuggerUrl。单次请求，重试交给调用方轮询。 */
export async function fetchBrowserWsUrl(port: number, timeoutMs = 5000): Promise<string> {
  const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(timeoutMs) })
  if (!response.ok) throw new CdpError(`/json/version HTTP ${response.status}`)
  const body = await response.json() as { webSocketDebuggerUrl?: string }
  if (!body.webSocketDebuggerUrl) throw new CdpError('/json/version 无 webSocketDebuggerUrl')
  return body.webSocketDebuggerUrl
}

export async function listTargets(cdp: CdpClient): Promise<CdpTargetInfo[]> {
  const { targetInfos } = await cdp.send<{ targetInfos: CdpTargetInfo[] }>('Target.getTargets')
  return targetInfos
}

/** 附着目标（flatten 会话）并开启 Runtime 域。 */
export async function attachTarget(cdp: CdpClient, target: CdpTargetInfo): Promise<CdpSession> {
  const { sessionId } = await cdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId: target.targetId, flatten: true })
  await cdp.send('Runtime.enable', {}, sessionId)
  return { cdp, target, sessionId }
}

/**
 * 主窗口正向识别（纯函数，单测覆盖）：标题恰为「Polo AI」的 page 优先；其次带
 * 标题的 page；title 缺失的 page 不当主窗口候选，除非没有别的选择（此时返回首个，
 * 与旧行为一致）；没有 page 返回 null。CDP 实测主窗口标题是「Polo AI」。
 */
export function pickMainWindowTarget<T extends { title?: string }>(pages: readonly T[]): T | null {
  const exact = pages.find((p) => (p.title ?? '') === 'Polo AI')
  if (exact) return exact
  const titled = pages.filter((p) => typeof p.title === 'string' && p.title.length > 0)
  return titled[0] ?? pages[0] ?? null
}

/**
 * 主窗口：类型为 page 且地址是 renderer/index.html 的目标，标题按
 * pickMainWindowTarget 正向识别（「Polo AI」优先）。独立弹出窗口（APPTAB-11 的
 * 载体窗口，标题「Polo AI Canvas」）与主窗口是同一个 dist 的 page 目标；弹窗
 * 残留在场时必须挑主窗口，否则顶栏（账号按钮等）根本不在那个 DOM 里（发版构建
 * 实跑踩过附着错窗口）。注意：「Polo AI Canvas」这个标题出自 canvas-popout.html，
 * 按这里的 renderer/index.html URL 过滤本应选不中它——当时附着错窗口的真实机制
 * 待实机复核，正向按标题识别是不依赖该机制的稳妥做法。
 */
export async function attachMainWindow(cdp: CdpClient, timeoutMs = 60000): Promise<CdpSession> {
  const deadline = Date.now() + timeoutMs
  let lastSeen = ''
  while (Date.now() < deadline) {
    try {
      const targets = await listTargets(cdp)
      lastSeen = targets.map((t) => `${t.type}:${t.title}:${t.url}`).join('\n')
      const pages = targets.filter((t) => t.type === 'page' && /renderer\/index\.html/.test(t.url))
      const main = pickMainWindowTarget(pages)
      if (main) return await attachTarget(cdp, main)
    } catch { /* 浏览器端点可能还没就绪 */ }
    await sleep(500)
  }
  throw new CdpError(`未找到主窗口 page 目标（renderer/index.html，${timeoutMs}ms）。target 清单：\n${lastSeen.slice(0, 2000)}`)
}

/** 等待并附着到一个 guest（webview 等）目标；urlPrefix 匹配应用地址，excludeTargetId 排除主窗口自身。 */
export async function waitForGuest(
  cdp: CdpClient,
  urlPrefix: string,
  excludeTargetId: string,
  timeoutMs = 30000,
): Promise<CdpSession> {
  const deadline = Date.now() + timeoutMs
  let seen = ''
  while (Date.now() < deadline) {
    const targets = await listTargets(cdp)
    seen = targets.map((t) => `${t.type}:${t.url}`).join('\n')
    const guest = targets.find(
      (t) => (t.type === 'webview' || t.type === 'page' || t.type === 'iframe')
        && t.url.startsWith(urlPrefix)
        && t.targetId !== excludeTargetId,
    )
    if (guest) return await attachTarget(cdp, guest)
    await sleep(500)
  }
  throw new CdpError(`guest 目标未出现（前缀 ${urlPrefix}，${timeoutMs}ms）。最后一次 target 清单：\n${seen.slice(0, 2000)}`)
}

/** Runtime.evaluate（returnByValue + awaitPromise）。异常只报「页面求值失败」，不回显表达式。 */
export async function evaluate<T = unknown>(session: CdpSession, expression: string): Promise<T> {
  const result = await session.cdp.send<{ result?: { value?: T }; exceptionDetails?: { text: string; exception?: { description?: string } } }>(
    'Runtime.evaluate',
    { expression, returnByValue: true, awaitPromise: true },
    session.sessionId,
  )
  if (result.exceptionDetails) {
    // exception description 可能包含表达式原文（表达式里有密码），一律脱敏后再截断。
    const detail = redactSecrets(String(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)).slice(0, 200)
    throw new CdpError(`页面求值失败（Runtime.evaluate）：${detail}`)
  }
  return result.result?.value as T
}

/** 轮询等待页面里的表达式为真值；每次失败/空值继续等，超时抛错并带脱敏后的最后值。 */
export async function waitFor<T>(
  session: CdpSession,
  label: string,
  timeoutMs: number,
  expression: string,
  intervalMs = 400,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last: unknown = null
  while (Date.now() < deadline) {
    try {
      const value = await evaluate<T>(session, expression)
      if (value) return value
      last = value
    } catch (error) {
      last = error instanceof Error ? error.message : String(error)
    }
    await sleep(intervalMs)
  }
  throw new CdpError(`等待 ${label} 超时（${timeoutMs}ms，最后值：${redactSecrets(JSON.stringify(last) ?? 'null')?.slice(0, 300)}）`)
}

// ------------------------------------------------------------------ 真实输入（rehearsal 308-353 行收编）

interface RectResult { x: number; y: number; w: number; h: number; covered: boolean }

/** 元素中心点 + document.elementFromPoint 遮挡判定；不盲点。 */
const rectExpression = (selector: string) => `(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  if (!el) return null;
  const r = el.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return null;
  const x = r.x + r.width / 2;
  const y = r.y + r.height / 2;
  const hit = document.elementFromPoint(x, y);
  const covered = !(hit === el || el.contains(hit) || (hit && hit.contains(el)));
  return { x, y, w: r.width, h: r.height, covered };
})()`

/** 真实鼠标点击：mouseMoved → mousePressed → mouseReleased（左键、单击）。 */
export async function clickAt(session: CdpSession, x: number, y: number): Promise<void> {
  const base = { x, y, button: 'left', clickCount: 1, pointerType: 'mouse' }
  await session.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...base }, session.sessionId)
  await session.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...base }, session.sessionId)
  await session.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base }, session.sessionId)
}

/**
 * 真实点击选择器元素的可见中心。发送前用 elementFromPoint 确认落点在该元素上；
 * 被遮挡就一直等，超时报错，绝不盲点。
 */
export async function clickSelector(
  session: CdpSession,
  selector: string,
  timeoutMs = 20000,
): Promise<{ x: number; y: number }> {
  const rect = await waitFor<RectResult>(
    session,
    `可点击且未被遮挡的 ${selector}`,
    timeoutMs,
    rectExpression(selector),
    250,
  )
  if (rect.covered) throw new CdpError(`元素被遮挡，放弃点击（${selector}）`)
  await clickAt(session, rect.x, rect.y)
  return { x: rect.x, y: rect.y }
}

/** 真实输入：点击聚焦 → Input.insertText；页内校验 el.value，不等就全选（macOS Meta / 其余 Ctrl）重输一次。 */
export async function typeInto(
  session: CdpSession,
  selector: string,
  text: string,
  timeoutMs = 20000,
): Promise<void> {
  const valueOk = `(() => { const el = document.querySelector(${JSON.stringify(selector)}); return !!el && el.value === ${JSON.stringify(text)} })()`
  await clickSelector(session, selector, timeoutMs)
  await session.cdp.send('Input.insertText', { text }, session.sessionId)
  if (await evaluate(session, valueOk).catch(() => false)) return
  // 重输：全选后替换。
  await clickSelector(session, selector, 5000)
  const modifier = process.platform === 'darwin' ? 4 : 2 // Meta : Ctrl
  const selectAll = { key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: modifier }
  await session.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...selectAll }, session.sessionId)
  await session.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...selectAll }, session.sessionId)
  await session.cdp.send('Input.insertText', { text }, session.sessionId)
  await waitFor(session, `输入框 ${selector} 的值`, 5000, valueOk, 250)
}

/** Page.captureScreenshot 写入 0600 文件，返回字节数。 */
export async function screenshot(session: CdpSession, file: string): Promise<number> {
  const shot = await session.cdp.send<{ data: string }>(
    'Page.captureScreenshot',
    { format: 'png', captureBeyondViewport: false },
    session.sessionId,
    30000,
  )
  const bytes = Buffer.from(shot.data, 'base64')
  const { writeFileSync } = await import('node:fs')
  writeFileSync(file, bytes, { mode: 0o600 })
  return bytes.length
}

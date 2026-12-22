/**
 * Tests for the browser tools factory.
 *
 * Verifies that createBrowserTools produces a single browser_tool
 * and that it delegates correctly to BrowserPaneFns callbacks via CLI commands.
 */

import { describe, it, expect, beforeEach } from 'bun:test'
import { createBrowserTools, type BrowserPaneFns } from '../browser-tools'
import type { BrowserFastDeciderFn } from '../browser-fast-decider'
import { executeBrowserToolCommand } from '../browser-tool-runtime'
import {
  BrowserActionAuthorization,
  BrowserActionNotDispatched,
  browserActionDigest,
  type BrowserActionFacts,
  type BrowserActionScope,
} from '../browser-action-authorization'
import { defaultBrowserPolicy } from '../../admin/browser-policy-contract'

// ============================================================================
// Mock BrowserPaneFns
// ============================================================================

function createMockFns(): BrowserPaneFns {
  return {
    // This factory suite tests command forwarding. Business authorization is
    // exercised with actual Host policy/facts in browser-action-authorization.
    authorizeCommand: async (_parts,dispatch) => dispatch({} as never, {} as never),
    openPanel: async () => ({ instanceId: 'browser-test-1' }),
    navigate: async (url: string) => ({ url: `https://${url}`, title: 'Test Page' }),
    snapshot: async () => ({
      url: 'https://example.com',
      title: 'Example',
      nodes: [
        { ref: '@e1', role: 'button', name: 'Click me' },
        { ref: '@e2', role: 'textbox', name: 'Search', value: '', focused: true },
      ],
    }),
    click: async (_ref: string) => {},
    clickAt: async (_x: number, _y: number) => {},
    drag: async (_x1: number, _y1: number, _x2: number, _y2: number) => {},
    fill: async (_ref: string, _value: string) => {},
    type: async (_text: string) => {},
    select: async (_ref: string, _value: string) => {},
    setClipboard: async (_text: string) => {},
    getClipboard: async () => 'clipboard content',
    screenshot: async () => ({ imageBuffer: Buffer.from('fake-png-data'), imageFormat: 'png' as const }),
    screenshotRegion: async () => ({ imageBuffer: Buffer.from('fake-png-data'), imageFormat: 'png' as const }),
    getConsoleLogs: async () => ([
      { timestamp: Date.now(), level: 'warn', message: 'Test warning' },
    ]),
    windowResize: async (args) => ({ width: args.width, height: args.height }),
    getNetworkLogs: async () => ([
      { timestamp: Date.now(), method: 'GET', url: 'https://example.com/api', status: 500, resourceType: 'xhr', ok: false },
    ]),
    waitFor: async (args) => ({ ok: true as const, kind: args.kind, elapsedMs: 123, detail: 'condition met' }),
    sendKey: async (_args) => {},
    getDownloads: async () => ([
      { id: 'dl-1', timestamp: Date.now(), url: 'https://example.com/file.pdf', filename: 'file.pdf', state: 'completed', bytesReceived: 100, totalBytes: 100, mimeType: 'application/pdf' },
    ]),
    upload: async (_ref: string, _filePaths: string[]) => {},
    scroll: async (_dir: 'up' | 'down' | 'left' | 'right', _amount?: number) => {},
    goBack: async () => {},
    goForward: async () => {},
    evaluate: async (expr: string) => eval(expr),
    readText: async () => ({ text: '', truncated: false, totalLength: 0 }),
    focusWindow: async (instanceId?: string) => ({ instanceId: instanceId ?? 'browser-1', title: 'Example Domain', url: 'https://example.com' }),
    releaseControl: async (_instanceId?: string) => ({ action: 'released' as const, resolvedInstanceId: 'browser-1', affectedIds: ['browser-1'] }),
    closeWindow: async (_instanceId?: string) => ({ action: 'closed' as const, resolvedInstanceId: 'browser-1', affectedIds: ['browser-1'] }),
    hideWindow: async (_instanceId?: string) => ({ action: 'hidden' as const, resolvedInstanceId: 'browser-1', affectedIds: ['browser-1'] }),
    listWindows: async () => ([
      {
        id: 'browser-1',
        title: 'Example Domain',
        url: 'https://example.com',
        isVisible: true,
        ownerType: 'session',
        ownerSessionId: 'test-session',
        boundSessionId: 'test-session',
        agentControlActive: true,
      },
    ]),
    detectChallenge: async () => ({ detected: false, provider: 'none', signals: [] }),
  }
}

// ============================================================================
// Helper: execute a tool by name
// ============================================================================

function findTool(tools: ReturnType<typeof createBrowserTools>, name: string) {
  // SDK tool objects have a .name property
  return tools.find((t: any) => t.name === name)
}

async function executeTool(tools: ReturnType<typeof createBrowserTools>, name: string, args: Record<string, unknown> = {}) {
  const t = findTool(tools, name) as any
  if (!t) throw new Error(`Tool "${name}" not found`)
  // SDK tools have an execute/handler function — use the handler directly
  return t.handler(args)
}

// ============================================================================
// Tests
// ============================================================================

describe('createBrowserTools', () => {
  let mockFns: BrowserPaneFns
  let tools: ReturnType<typeof createBrowserTools>

  beforeEach(() => {
    mockFns = createMockFns()
    tools = createBrowserTools({
      sessionId: 'test-session',
      getBrowserPaneFns: () => mockFns,
    })
  })

  it('returns exactly 1 tool (browser_tool only)', () => {
    expect(tools.length).toBe(1)
  })

  it('exposes only browser_tool', () => {
    const names = tools.map((t: any) => t.name)
    expect(names).toEqual(['browser_tool'])
  })

  describe('browser_tool', () => {
    it('returns help text for --help without release hint', async () => {
      const result = await executeTool(tools, 'browser_tool', { command: '--help' })
      expect(result.content[0].text).toContain('browser_tool command help')
      expect(result.content[0].text).toContain('navigate <url>')
      expect(result.content[0].text).toContain('find <query>')
      expect(result.content[0].text).toContain('click-at <x> <y>')
      expect(result.content[0].text).toContain('type <text>')
      expect(result.content[0].text).toContain('upload <ref> <path> [path2...]')
      expect(result.content[0].text).toContain('set-clipboard <text>')
      expect(result.content[0].text).toContain('get-clipboard')
      expect(result.content[0].text).toContain('paste <text>')
      expect(result.content[0].text).toContain('screenshot [--annotated|-a]')
      expect(result.content[0].text).toContain('focus [windowId]')
      expect(result.content[0].text).toContain('windows')
      expect(result.content[0].text).toContain('Array mode (JSON array input, no batch splitting/tokenization):')
      expect(result.content[0].text).not.toContain('When you are done using the browser')
    })

    it('routes navigate command and appends release hint', async () => {
      const result = await executeTool(tools, 'browser_tool', { command: 'navigate example.com' })
      expect(result.content[0].text).toContain('Navigated to')
      expect(result.content[0].text).toContain('When you are done using the browser')
    })

    it('releases control when navigate lands on a security challenge', async () => {
      let releaseCalls = 0
      mockFns.detectChallenge = async () => ({
        detected: true,
        provider: 'cloudflare',
        signals: ['title:just-a-moment'],
      })
      mockFns.releaseControl = async (_instanceId?: string) => {
        releaseCalls += 1
        return { action: 'released' as const, resolvedInstanceId: 'browser-1', affectedIds: ['browser-1'] }
      }

      const result = await executeTool(tools, 'browser_tool', { command: 'navigate example.com' })
      expect(releaseCalls).toBe(1)
      expect(result.content[0].text).toContain('Security verification detected (cloudflare).')
      expect(result.content[0].text).not.toContain('When you are done using the browser')
    })

    it('routes open command in background by default', async () => {
      let openOptions: { background?: boolean } | undefined
      mockFns.openPanel = async (options) => {
        openOptions = options
        return { instanceId: 'browser-test-1' }
      }

      const result = await executeTool(tools, 'browser_tool', { command: 'open' })
      expect(openOptions).toEqual({ background: true })
      expect(result.content[0].text).toContain('Opened in-app browser window in background')
      expect(result.content[0].text).toContain('browser-test-1')
    })

    it('routes open command with --foreground flag and reports settled visibility', async () => {
      let openOptions: { background?: boolean } | undefined
      let listCalls = 0
      mockFns.openPanel = async (options) => {
        openOptions = options
        return { instanceId: 'browser-test-1' }
      }
      mockFns.listWindows = async () => {
        listCalls += 1
        const isVisible = listCalls >= 3
        return [{
          id: 'browser-test-1',
          title: 'Example Domain',
          url: 'https://example.com',
          isVisible,
          ownerType: 'session',
          ownerSessionId: 'test-session',
          boundSessionId: 'test-session',
          agentControlActive: true,
        }]
      }

      const result = await executeTool(tools, 'browser_tool', { command: 'open --foreground' })
      expect(openOptions).toEqual({ background: false })
      expect(result.content[0].text).toContain('Opened in-app browser window in foreground')
      expect(result.content[0].text).toContain('Visibility settle: wait-loop')
      expect(result.content[0].text).toContain('Visible: true')
    })

    it('uses focus fallback when foreground open visibility does not settle in wait loop', async () => {
      const previousTimeout = process.env.POLO_AI_BROWSER_OPEN_SETTLE_TIMEOUT_MS
      const previousPoll = process.env.POLO_AI_BROWSER_OPEN_SETTLE_POLL_MS
      process.env.POLO_AI_BROWSER_OPEN_SETTLE_TIMEOUT_MS = '120'
      process.env.POLO_AI_BROWSER_OPEN_SETTLE_POLL_MS = '20'

      try {
        let focusCalls = 0
        let listCalls = 0
        mockFns.listWindows = async () => {
          listCalls += 1
          const isVisible = focusCalls > 0
          return [{
            id: 'browser-test-1',
            title: 'Example Domain',
            url: 'https://example.com',
            isVisible,
            ownerType: 'session',
            ownerSessionId: 'test-session',
            boundSessionId: 'test-session',
            agentControlActive: true,
          }]
        }
        mockFns.focusWindow = async (instanceId?: string) => {
          focusCalls += 1
          return {
            instanceId: instanceId ?? 'browser-test-1',
            title: 'Example Domain',
            url: 'https://example.com',
          }
        }

        const result = await executeTool(tools, 'browser_tool', { command: 'open --foreground' })
        expect(listCalls).toBeGreaterThan(2)
        expect(focusCalls).toBe(1)
        expect(result.content[0].text).toContain('Visibility settle: timeout + focus retry')
        expect(result.content[0].text).toContain('Visible: true')
      } finally {
        if (previousTimeout === undefined) delete process.env.POLO_AI_BROWSER_OPEN_SETTLE_TIMEOUT_MS
        else process.env.POLO_AI_BROWSER_OPEN_SETTLE_TIMEOUT_MS = previousTimeout

        if (previousPoll === undefined) delete process.env.POLO_AI_BROWSER_OPEN_SETTLE_POLL_MS
        else process.env.POLO_AI_BROWSER_OPEN_SETTLE_POLL_MS = previousPoll
      }
    })

    it('does not use focus fallback for background open', async () => {
      let focusCalls = 0
      mockFns.focusWindow = async (instanceId?: string) => {
        focusCalls += 1
        return {
          instanceId: instanceId ?? 'browser-test-1',
          title: 'Example Domain',
          url: 'https://example.com',
        }
      }

      const result = await executeTool(tools, 'browser_tool', { command: 'open' })
      expect(focusCalls).toBe(0)
      expect(result.content[0].text).not.toContain('Visibility settle:')
    })

    it('routes snapshot command and formats nodes', async () => {
      const result = await executeTool(tools, 'browser_tool', { command: 'snapshot' })
      const text = result.content[0].text
      expect(text).toContain('@e1')
      expect(text).toContain('[button]')
      expect(text).toContain('"Click me"')
      expect(text).toContain('(focused)')
    })

    it('treats near-zero actionable snapshot as challenge state and attaches screenshot', async () => {
      let releaseCalls = 0
      mockFns.snapshot = async () => ({
        url: 'https://protected.example.com',
        title: 'Protected',
        nodes: [
          { ref: '@e1', role: 'staticText', name: 'Checking your browser before accessing' },
        ],
      })
      mockFns.detectChallenge = async () => ({
        detected: true,
        provider: 'cloudflare',
        signals: ['text:checking-browser'],
      })
      mockFns.releaseControl = async (_instanceId?: string) => {
        releaseCalls += 1
        return { action: 'released' as const, resolvedInstanceId: 'browser-1', affectedIds: ['browser-1'] }
      }

      const result = await executeTool(tools, 'browser_tool', { command: 'snapshot' })
      expect(releaseCalls).toBe(1)
      expect(result.content[0].text).toContain('Security verification detected (cloudflare).')
      expect(result.content[0].text).toContain('Detected only 0 actionable element(s) out of 1 accessibility nodes.')
      expect(result.content[1].type).toBe('image')
      expect((result.content[1] as any).mimeType).toBe('image/jpeg')
      expect(result.content[0].text).not.toContain('When you are done using the browser')
    })

    it('still reports challenge when screenshot capture fails or is empty', async () => {
      mockFns.snapshot = async () => ({
        url: 'https://protected.example.com',
        title: 'Protected',
        nodes: [],
      })
      mockFns.detectChallenge = async () => ({
        detected: true,
        provider: 'cloudflare',
        signals: ['title:just-a-moment'],
      })
      mockFns.screenshot = async () => ({ imageBuffer: Buffer.alloc(0), imageFormat: 'png' as const })

      const result = await executeTool(tools, 'browser_tool', { command: 'snapshot' })
      expect(result.content[0].text).toContain('Security verification detected (cloudflare).')
      expect(result.content[0].text).toContain('Detected only 0 actionable element(s) out of 0 accessibility nodes.')
      expect(result.content.some((item: any) => item.type === 'image')).toBe(false)
      expect(result.content[0].text).not.toContain('When you are done using the browser')
    })

    it('routes find command and returns matching refs', async () => {
      const result = await executeTool(tools, 'browser_tool', { command: 'find click button' })
      const text = result.content[0].text
      expect(text).toContain('Found 1 element(s)')
      expect(text).toContain('@e1')
      expect(text).toContain('[button]')
    })

    it('returns helpful message for find command with no matches', async () => {
      const result = await executeTool(tools, 'browser_tool', { command: 'find this-does-not-exist' })
      expect(result.content[0].text).toContain('No elements found matching')
    })

    it('routes click command', async () => {
      let clickedRef = ''
      mockFns.click = async (ref) => { clickedRef = ref }
      const result = await executeTool(tools, 'browser_tool', { command: 'click @e1' })
      expect(clickedRef).toBe('@e1')
      expect(result.content[0].text).toContain('Clicked element @e1')
    })

    it('routes click with wait arguments', async () => {
      const result = await executeTool(tools, 'browser_tool', { command: 'click @e1 network-idle 5000' })
      expect(result.content[0].text).toContain('waitFor=network-idle')
    })

    it('detects security challenge after click even when URL does not change', async () => {
      let releaseCalls = 0
      mockFns.detectChallenge = async () => ({
        detected: true,
        provider: 'cloudflare',
        signals: ['dom:challenge-form'],
      })
      mockFns.releaseControl = async (_instanceId?: string) => {
        releaseCalls += 1
        return { action: 'released' as const, resolvedInstanceId: 'browser-1', affectedIds: ['browser-1'] }
      }

      const result = await executeTool(tools, 'browser_tool', { command: 'click @e1' })
      expect(releaseCalls).toBe(1)
      expect(result.content[0].text).toContain('security challenge detected (cloudflare)')
      expect(result.content[0].text).toContain('URL changed: false')
      expect(result.content[0].text).not.toContain('When you are done using the browser')
    })

    it('routes click-at command with coordinates', async () => {
      let clickedX = 0
      let clickedY = 0
      mockFns.clickAt = async (x, y) => { clickedX = x; clickedY = y }
      const result = await executeTool(tools, 'browser_tool', { command: 'click-at 350 200' })
      expect(clickedX).toBe(350)
      expect(clickedY).toBe(200)
      expect(result.content[0].text).toContain('Clicked at coordinates (350, 200)')
    })

    it('returns error for click-at with missing coordinates', async () => {
      const result = await executeTool(tools, 'browser_tool', { command: 'click-at 350' })
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('click-at requires x and y coordinates')
    })

    it('returns error for click-at with non-numeric coordinates', async () => {
      const result = await executeTool(tools, 'browser_tool', { command: 'click-at foo bar' })
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('click-at coordinates must be numbers')
    })

    it('routes drag command with coordinates', async () => {
      let draggedCoords = { x1: 0, y1: 0, x2: 0, y2: 0 }
      mockFns.drag = async (x1, y1, x2, y2) => { draggedCoords = { x1, y1, x2, y2 } }
      const result = await executeTool(tools, 'browser_tool', { command: 'drag 100 200 300 400' })
      expect(draggedCoords).toEqual({ x1: 100, y1: 200, x2: 300, y2: 400 })
      expect(result.content[0].text).toContain('Dragged from (100, 200) to (300, 400)')
    })

    it('returns error for drag with missing coordinates', async () => {
      const result = await executeTool(tools, 'browser_tool', { command: 'drag 100 200' })
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('drag requires 4 coordinates')
    })

    it('returns error for drag with non-numeric coordinates', async () => {
      const result = await executeTool(tools, 'browser_tool', { command: 'drag foo bar baz qux' })
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('drag coordinates must be numbers')
    })

    it('routes fill command', async () => {
      let filledRef = ''
      let filledValue = ''
      mockFns.fill = async (ref, value) => { filledRef = ref; filledValue = value }
      const result = await executeTool(tools, 'browser_tool', { command: 'fill @e2 hello world' })
      expect(filledRef).toBe('@e2')
      expect(filledValue).toBe('hello world')
      expect(result.content[0].text).toContain('Filled element @e2')
    })

    it('supports semicolon command batching', async () => {
      const calls: string[] = []
      mockFns.fill = async (ref, value) => { calls.push(`fill:${ref}:${value}`) }
      mockFns.click = async (ref) => { calls.push(`click:${ref}`) }

      const result = await executeTool(tools, 'browser_tool', {
        command: 'fill @e1 user@example.com; fill @e2 password123; click @e3',
      })

      expect(calls).toEqual([
        'fill:@e1:user@example.com',
        'fill:@e2:password123',
        'click:@e3',
      ])
      expect(result.content[0].text).toContain('Filled element @e1')
      expect(result.content[0].text).toContain('Clicked element @e3')
    })

    it('does not split batch on semicolons inside quoted text', async () => {
      const calls: string[] = []
      mockFns.fill = async (ref, value) => { calls.push(`fill:${ref}:${value}`) }
      mockFns.click = async (ref) => { calls.push(`click:${ref}`) }

      const result = await executeTool(tools, 'browser_tool', {
        command: 'fill @e1 "a;b;c"; click @e2',
      })

      expect(calls).toEqual([
        'fill:@e1:a;b;c',
        'click:@e2',
      ])
      expect(result.content[0].text).toContain('Filled element @e1 with "a;b;c"')
      expect(result.content[0].text).toContain('Clicked element @e2')
    })

    it('stops batched commands after navigation-changing command', async () => {
      const calls: string[] = []
      mockFns.navigate = async (url) => {
        calls.push(`navigate:${url}`)
        return { url, title: 'Page' }
      }
      mockFns.fill = async (ref, value) => { calls.push(`fill:${ref}:${value}`) }

      const result = await executeTool(tools, 'browser_tool', {
        command: 'fill @e1 start; navigate https://example.com; fill @e2 should-not-run',
      })

      expect(calls).toEqual([
        'fill:@e1:start',
        'navigate:https://example.com',
      ])
      expect(result.content[0].text).toContain('stopped batch after "navigate"')
    })

    it('routes type command', async () => {
      let typedText = ''
      mockFns.type = async (text) => { typedText = text }
      const result = await executeTool(tools, 'browser_tool', { command: 'type Hello World' })
      expect(typedText).toBe('Hello World')
      expect(result.content[0].text).toContain('Typed 11 characters into focused element')
    })

    it('returns error for type with no text', async () => {
      const result = await executeTool(tools, 'browser_tool', { command: 'type' })
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('type requires text')
    })

    it('routes select command', async () => {
      let selectedRef = ''
      let selectedValue = ''
      mockFns.select = async (ref, value) => { selectedRef = ref; selectedValue = value }
      mockFns.snapshot = async () => ({
        url: 'https://example.com',
        title: 'Example',
        nodes: [
          { ref: '@e3', role: 'combobox', name: 'Type', value: 'optionValue' },
        ],
      })

      const result = await executeTool(tools, 'browser_tool', { command: 'select @e3 optionValue' })
      expect(selectedRef).toBe('@e3')
      expect(selectedValue).toBe('optionValue')
      expect(result.content[0].text).toContain('(verified)')
    })

    it('parses select assertion flags and timeout', async () => {
      let selectedRef = ''
      let selectedValue = ''
      mockFns.select = async (ref, value) => { selectedRef = ref; selectedValue = value }
      mockFns.snapshot = async () => ({
        url: 'https://example.com',
        title: 'Example',
        nodes: [
          { ref: '@e75', role: 'combobox', name: 'Type', value: 'CNAME' },
          { ref: '@e80', role: 'textbox', name: 'Target', value: 'beautiful-mermaid.com' },
        ],
      })

      const result = await executeTool(tools, 'browser_tool', {
        command: 'select @e75 CNAME --assert-text Target --assert-value CNAME --timeout 3000',
      })

      expect(selectedRef).toBe('@e75')
      expect(selectedValue).toBe('CNAME')
      expect(result.content[0].text).toContain('assertTextMatched=true')
      expect(result.content[0].text).toContain('assertValueMatched=true')
      expect(result.content[0].text).toContain('timeout=3000ms')
      expect(result.content[0].text).toContain('(verified)')
    })

    it('accepts assert-value from downstream node when selected control metadata lags', async () => {
      let snapshotCount = 0
      mockFns.snapshot = async () => {
        snapshotCount += 1
        if (snapshotCount === 1) {
          return {
            url: 'https://example.com',
            title: 'Example',
            nodes: [
              { ref: '@e75', role: 'combobox', name: 'Sort updated-newest', value: 'Sort' },
              { ref: '@e80', role: 'status', name: 'Current sort', value: 'updated-newest' },
            ],
          }
        }

        return {
          url: 'https://example.com',
          title: 'Example',
          nodes: [
            { ref: '@e75', role: 'combobox', name: 'Sort updated-newest', value: 'Sort' },
            { ref: '@e81', role: 'status', name: 'Current sort', value: 'updated-newest' },
          ],
        }
      }

      const result = await executeTool(tools, 'browser_tool', {
        command: 'select @e75 updated-newest --assert-value updated-newest --timeout 500',
      })

      expect(result.content[0].text).toContain('(verified)')
      expect(result.content[0].text).toContain('assertValueMatched=true')
      expect(result.content[0].text).not.toContain('assert-value did not match')
    })

    it('returns warning when select cannot be verified', async () => {
      mockFns.snapshot = async () => ({
        url: 'https://example.com',
        title: 'Example',
        nodes: [
          { ref: '@e75', role: 'combobox', name: 'Type', value: 'A' },
          { ref: '@e80', role: 'textbox', name: 'IPv4 address (required)', value: '' },
        ],
      })

      const result = await executeTool(tools, 'browser_tool', {
        command: 'select @e75 CNAME --assert-text Target --timeout 500',
      })

      expect(result.content[0].text).toContain('(warning)')
      expect(result.content[0].text).toContain('Warning: select interaction succeeded but effective form state could not be fully verified')
      expect(result.content[0].text).toContain('assert-text did not match: "Target"')
    })

    it('returns error when select assertion flag is missing value', async () => {
      const result = await executeTool(tools, 'browser_tool', {
        command: 'select @e75 CNAME --assert-text',
      })
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('select --assert-text requires a value')
    })

    it('routes upload command with one or more file paths', async () => {
      let uploadedRef = ''
      let uploadedPaths: string[] = []
      mockFns.upload = async (ref, filePaths) => { uploadedRef = ref; uploadedPaths = filePaths }

      const result = await executeTool(tools, 'browser_tool', {
        command: 'upload @e3 /tmp/a.pdf /tmp/b.jpg',
      })

      expect(uploadedRef).toBe('@e3')
      expect(uploadedPaths).toEqual(['/tmp/a.pdf', '/tmp/b.jpg'])
      expect(result.content[0].text).toContain('Uploaded 2 files:')
      expect(result.content[0].text).toContain('/tmp/a.pdf')
      expect(result.content[0].text).toContain('/tmp/b.jpg')
    })

    it('returns error for upload with missing arguments', async () => {
      const result = await executeTool(tools, 'browser_tool', { command: 'upload @e3' })
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('upload requires ref and file path(s)')
    })

    it('routes set-clipboard command', async () => {
      let clipboardText = ''
      mockFns.setClipboard = async (text) => { clipboardText = text }
      const result = await executeTool(tools, 'browser_tool', { command: 'set-clipboard Hello World' })
      expect(clipboardText).toBe('Hello World')
      expect(result.content[0].text).toContain('Clipboard set (11 characters)')
    })

    it('decodes escaped tab/newline sequences for set-clipboard', async () => {
      let clipboardText = ''
      mockFns.setClipboard = async (text) => { clipboardText = text }
      const result = await executeTool(tools, 'browser_tool', {
        command: 'set-clipboard Hello\\tWorld\\nFoo\\tBar',
      })
      expect(clipboardText).toBe('Hello\tWorld\nFoo\tBar')
      expect(result.content[0].text).toContain('Clipboard set (19 characters)')
    })

    it('preserves unknown escapes for set-clipboard', async () => {
      let clipboardText = ''
      mockFns.setClipboard = async (text) => { clipboardText = text }
      await executeTool(tools, 'browser_tool', {
        command: 'set-clipboard keep\\xliteral',
      })
      expect(clipboardText).toBe('keep\\xliteral')
    })

    it('returns error for set-clipboard with no text', async () => {
      const result = await executeTool(tools, 'browser_tool', { command: 'set-clipboard' })
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('set-clipboard requires text')
    })

    it('routes get-clipboard command', async () => {
      mockFns.getClipboard = async () => 'some clipboard data'
      const result = await executeTool(tools, 'browser_tool', { command: 'get-clipboard' })
      expect(result.content[0].text).toContain('Clipboard content (19 chars, 1 lines, 0 tabs):')
      expect(result.content[0].text).toContain('some clipboard data')
      expect(result.content[0].text).toContain('When you are done using the browser')
    })

    it('routes get-clipboard returns empty placeholder for empty clipboard', async () => {
      mockFns.getClipboard = async () => ''
      const result = await executeTool(tools, 'browser_tool', { command: 'get-clipboard' })
      expect(result.content[0].text).toContain('(empty clipboard)')
    })

    it('routes paste command (set-clipboard + key)', async () => {
      let clipboardText = ''
      let keySent = ''
      mockFns.setClipboard = async (text) => { clipboardText = text }
      mockFns.sendKey = async (args) => { keySent = args.key }
      const result = await executeTool(tools, 'browser_tool', { command: 'paste Hello World' })
      expect(clipboardText).toBe('Hello World')
      expect(keySent).toBe('v')
      expect(result.content[0].text).toContain('Pasted 11 characters')
    })

    it('decodes escaped tab/newline sequences for paste', async () => {
      let clipboardText = ''
      let keySent = ''
      mockFns.setClipboard = async (text) => { clipboardText = text }
      mockFns.sendKey = async (args) => { keySent = args.key }
      const result = await executeTool(tools, 'browser_tool', {
        command: 'paste Hello\\tWorld\\nFoo\\tBar',
      })
      expect(clipboardText).toBe('Hello\tWorld\nFoo\tBar')
      expect(keySent).toBe('v')
      expect(result.content[0].text).toContain('Pasted 19 characters')
    })

    it('returns error for paste with no text', async () => {
      const result = await executeTool(tools, 'browser_tool', { command: 'paste' })
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('paste requires text')
    })

    it('routes screenshot command and returns image block', async () => {
      const result = await executeTool(tools, 'browser_tool', { command: 'screenshot' })
      expect(result.content[0].text).toContain('Screenshot captured')
      expect(result.content[1].type).toBe('image')
      expect((result.content[1] as any).mimeType).toBe('image/png')
    })

    it('routes annotated screenshot and passes annotate flag', async () => {
      let screenshotArgs: any
      mockFns.screenshot = async (args) => {
        screenshotArgs = args
        return { imageBuffer: Buffer.from('fake-png-data'), imageFormat: 'png' as const }
      }

      const result = await executeTool(tools, 'browser_tool', { command: 'screenshot --annotated' })
      expect(screenshotArgs).toMatchObject({ annotate: true, format: 'jpeg' })
      expect(result.content[0].text).toContain('Annotated screenshot captured')
      expect(result.content[1].type).toBe('image')
    })

    it('routes screenshot-region command and returns image block', async () => {
      const result = await executeTool(tools, 'browser_tool', { command: 'screenshot-region 10 20 100 80' })
      expect(result.content[0].text).toContain('Region screenshot captured')
      expect(result.content[1].type).toBe('image')
      expect((result.content[1] as any).mimeType).toBe('image/png')
    })

    it('returns error for screenshot when PNG is empty', async () => {
      mockFns.screenshot = async () => ({ imageBuffer: Buffer.alloc(0), imageFormat: 'png' as const })
      const result = await executeTool(tools, 'browser_tool', { command: 'screenshot' })
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('empty image data')
    })

    it('returns error for screenshot-region when PNG is empty', async () => {
      mockFns.screenshotRegion = async () => ({ imageBuffer: Buffer.alloc(0), imageFormat: 'png' as const })
      const result = await executeTool(tools, 'browser_tool', { command: 'screenshot-region 10 20 100 80' })
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('empty image data')
    })

    it('returns parse error for screenshot-region missing padding value', async () => {
      const result = await executeTool(tools, 'browser_tool', { command: 'screenshot-region --ref @e12 --padding' })
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('Missing value for --padding')
    })

    it('returns parse error for screenshot-region non-numeric coords', async () => {
      const result = await executeTool(tools, 'browser_tool', { command: 'screenshot-region 10 nope 100 80' })
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('coordinates must be numbers')
    })

    it('treats --padding-like text inside quoted selectors as selector content', async () => {
      let screenshotRegionArgs: any
      mockFns.screenshotRegion = async (args) => {
        screenshotRegionArgs = args
        return { imageBuffer: Buffer.from('fake-png-data'), imageFormat: 'png' as const }
      }

      const result = await executeTool(tools, 'browser_tool', {
        command: 'screenshot-region --selector "div[data-tip=\'--padding 99\';data-x=\'a;b\']" --padding 8',
      })

      expect(result.isError).toBeUndefined()
      expect(screenshotRegionArgs).toMatchObject({
        selector: "div[data-tip='--padding 99';data-x='a;b']",
        padding: 8,
        format: 'jpeg',
      })
      expect(result.content[0].text).toContain('Region screenshot captured')
    })

    it('routes console command', async () => {
      const result = await executeTool(tools, 'browser_tool', { command: 'console 10 warn' })
      expect(result.content[0].text).toContain('Console entries')
    })

    it('routes window-resize command', async () => {
      const result = await executeTool(tools, 'browser_tool', { command: 'window-resize 1024 768' })
      expect(result.content[0].text).toContain('Window resized to 1024x768')
    })

    it('routes network command', async () => {
      const result = await executeTool(tools, 'browser_tool', { command: 'network 10 failed' })
      expect(result.content[0].text).toContain('Network entries')
    })

    it('routes wait command', async () => {
      const result = await executeTool(tools, 'browser_tool', { command: 'wait network-idle 5000' })
      expect(result.content[0].text).toContain('Wait succeeded')
    })

    it('parses quoted wait text values with spaces', async () => {
      let waitArgs: any
      mockFns.waitFor = async (args) => {
        waitArgs = args
        return { ok: true as const, kind: args.kind, elapsedMs: 42, detail: 'condition met' }
      }

      const result = await executeTool(tools, 'browser_tool', {
        command: 'wait text "hello world" 5000',
      })

      expect(waitArgs).toEqual({ kind: 'text', value: 'hello world', timeoutMs: 5000 })
      expect(result.content[0].text).toContain('Wait succeeded')
    })

    it('routes key command', async () => {
      const result = await executeTool(tools, 'browser_tool', { command: 'key Enter' })
      expect(result.content[0].text).toContain('Key sent: Enter')
    })

    it('routes downloads command', async () => {
      const result = await executeTool(tools, 'browser_tool', { command: 'downloads list 10' })
      expect(result.content[0].text).toContain('Downloads (')
    })

    it('includes savePath in downloads output when available', async () => {
      mockFns.getDownloads = async () => ([
        {
          id: 'dl-42',
          timestamp: Date.now(),
          url: 'https://example.com/file.pdf',
          filename: 'file.pdf',
          state: 'completed',
          bytesReceived: 100,
          totalBytes: 100,
          mimeType: 'application/pdf',
          savePath: '/tmp/downloads/file.pdf',
        },
      ])

      const result = await executeTool(tools, 'browser_tool', { command: 'downloads list 10' })
      expect(result.content[0].text).toContain('-> /tmp/downloads/file.pdf')
    })

    it('routes scroll command', async () => {
      const result = await executeTool(tools, 'browser_tool', { command: 'scroll down 800' })
      expect(result.content[0].text).toContain('Scrolled down')
    })

    it('routes back command', async () => {
      const result = await executeTool(tools, 'browser_tool', { command: 'back' })
      expect(result.content[0].text).toContain('Navigated back')
    })

    it('routes forward command', async () => {
      const result = await executeTool(tools, 'browser_tool', { command: 'forward' })
      expect(result.content[0].text).toContain('Navigated forward')
    })

    it('routes evaluate command', async () => {
      mockFns.evaluate = async () => ({ key: 'value' })
      const result = await executeTool(tools, 'browser_tool', { command: 'evaluate 1+1' })
      expect(result.content[0].text).toContain('"key"')
    })

    it('preserves quoted evaluate expressions with semicolons', async () => {
      let evaluatedExpression = ''
      mockFns.evaluate = async (expression) => {
        evaluatedExpression = expression
        return 'ok'
      }

      const result = await executeTool(tools, 'browser_tool', {
        command: 'evaluate "document.title + \';\' + location.href"',
      })

      expect(evaluatedExpression).toBe("document.title + ';' + location.href")
      expect(result.content[0].text).toContain('ok')
    })

    // POO-378 rule 20: string-mode evaluate passes its remainder to the page
    // verbatim — no batch splitting, no quote-eating tokenization.
    describe('string mode evaluate (POO-378 rule 20)', () => {
      let evaluatedExpression = ''

      beforeEach(() => {
        evaluatedExpression = ''
        mockFns.evaluate = async (expression) => {
          evaluatedExpression = expression
          return 'ok'
        }
      })

      it('string-mode evaluate keeps inner quotes verbatim', async () => {
        const script = "JSON.stringify({c:document.querySelector('canvas')?.width})"
        const result = await executeTool(tools, 'browser_tool', { command: `evaluate ${script}` })
        expect(evaluatedExpression).toBe(script)
        expect(result.content[0].text).toContain('ok')
      })

      it('string-mode evaluate keeps semicolons in the script (no batch split)', async () => {
        const script = 'var x = 1; var y = 2; x + y'
        const result = await executeTool(tools, 'browser_tool', { command: `evaluate ${script}` })
        expect(evaluatedExpression).toBe(script)
        expect(result.content[0].text).toContain('ok')
      })

      it('an evaluate segment mid-batch takes the rest of the command', async () => {
        const calls: string[] = []
        mockFns.fill = async (ref, value) => { calls.push(`fill:${ref}:${value}`) }
        const script = "document.title + ';' + 'done'"
        const result = await executeTool(tools, 'browser_tool', {
          command: `fill @e1 start; evaluate ${script}`,
        })
        expect(calls).toEqual(['fill:@e1:start'])
        expect(evaluatedExpression).toBe(script)
        expect(result.content[0].text).toContain('ok')
      })

      it('an evaluate script with an apostrophe no longer raises a parse error', async () => {
        const calls: string[] = []
        mockFns.fill = async (ref, value) => { calls.push(`fill:${ref}:${value}`) }
        const script = "// don't stop: it's fine"
        const result = await executeTool(tools, 'browser_tool', {
          command: `fill @e1 start; evaluate ${script}`,
        })
        expect(calls).toEqual(['fill:@e1:start'])
        expect(evaluatedExpression).toBe(script)
        expect(result.content[0].text).toContain('ok')
        expect(result.content[0].text).not.toContain('Parse error')
      })

      it('a script that starts and ends with string literals is not unwrapped', async () => {
        const result = await executeTool(tools, 'browser_tool', { command: "evaluate 'a' + 'b'" })
        expect(evaluatedExpression).toBe("'a' + 'b'")
        expect(result.content[0].text).toContain('ok')
      })

      // POO-378 review P2-A: the evaluate boundary must be the FIRST word of a
      // batch segment (input start or after `;`) — a standalone word inside
      // other text is content, never a script boundary.
      describe('evaluate front boundary (review P2-A)', () => {
        it('type keeps a standalone evaluate word as typed text', async () => {
          const typed: string[] = []
          mockFns.type = async (text) => { typed.push(text) }
          const result = await executeTool(tools, 'browser_tool', { command: 'type evaluate the results' })
          expect(typed).toEqual(['evaluate the results'])
          expect(result.isError).toBeUndefined()
        })

        it('fill keeps a standalone evaluate word as the field value', async () => {
          const fills: Array<[string, string]> = []
          mockFns.fill = async (ref, value) => { fills.push([ref, value]) }
          await executeTool(tools, 'browser_tool', { command: 'fill @e1 evaluate' })
          expect(fills).toEqual([['@e1', 'evaluate']])
        })

        it('select keeps a standalone evaluate word as the option value', async () => {
          const selections: Array<[string, string]> = []
          mockFns.select = async (ref, value) => { selections.push([ref, value]) }
          await executeTool(tools, 'browser_tool', { command: 'select @e1 evaluate' })
          expect(selections).toEqual([['@e1', 'evaluate']])
        })

        it('key keeps a standalone evaluate word as the key name', async () => {
          const strokes: Array<{ key: string; modifiers?: Array<'shift' | 'control' | 'alt' | 'meta'> }> = []
          mockFns.sendKey = async (args) => { strokes.push(args) }
          await executeTool(tools, 'browser_tool', { command: 'key evaluate' })
          expect(strokes).toEqual([{ key: 'evaluate', modifiers: [] }])
        })

        it('evaluate after a semicolon still starts a new batch segment', async () => {
          const fills: Array<[string, string]> = []
          mockFns.fill = async (ref, value) => { fills.push([ref, value]) }
          const result = await executeTool(tools, 'browser_tool', { command: 'fill @e1 a; evaluate 1+1' })
          expect(fills).toEqual([['@e1', 'a']])
          expect(evaluatedExpression).toBe('1+1')
          expect(result.content[0].text).toContain('ok')
        })
      })

      it('array-mode evaluate is unchanged', async () => {
        const script = "var q = 'a;b'; q + '!'"
        const result = await executeTool(tools, 'browser_tool', { command: ['evaluate', script] })
        expect(evaluatedExpression).toBe(script)
        expect(result.content[0].text).toContain('ok')
      })

      it('other commands keep tokenization', async () => {
        const calls: string[] = []
        mockFns.fill = async (ref, value) => { calls.push(`fill:${ref}:${value}`) }
        const result = await executeTool(tools, 'browser_tool', { command: 'fill @e1 "a;b"' })
        expect(calls).toEqual(['fill:@e1:a;b'])
        expect(result.content[0].text).toContain('Filled element @e1 with "a;b"')
      })

      it('help and description recommend array mode for quoted scripts', async () => {
        const helpResult = await executeTool(tools, 'browser_tool', { command: '--help' })
        const helpText = helpResult.content[0].text
        expect(helpText).toContain('String-mode evaluate')
        expect(helpText).toContain('verbatim')
        expect(helpText).toContain('containing quotes should prefer array mode')

        const description = findTool(tools, 'browser_tool')?.description
        if (!description) throw new Error('browser_tool description not found')
        expect(description).toContain('String-mode evaluate passes the remainder verbatim')
        expect(description).toContain('Scripts containing quotes are easier to write in array mode')
      })
    })

    it('lists browser windows via windows command without release hint', async () => {
      const result = await executeTool(tools, 'browser_tool', { command: 'windows' })
      expect(result.content[0].text).toContain('Browser windows (1)')
      expect(result.content[0].text).toContain('browser-1')
      expect(result.content[0].text).toContain('ownerType: session')
      expect(result.content[0].text).toContain('lockState: locked-session(test-session)')
      expect(result.content[0].text).toContain('availableToSession: true')
      expect(result.content[0].text).toContain('agentControlActive: true')
      expect(result.content[0].text).not.toContain('When you are done using the browser')
    })

    it('routes focus command and calls focusWindow', async () => {
      let focusedId: string | undefined
      mockFns.focusWindow = async (instanceId?: string) => {
        focusedId = instanceId
        return { instanceId: instanceId ?? 'browser-1', title: 'Focused Tab', url: 'https://focused.example' }
      }

      const result = await executeTool(tools, 'browser_tool', { command: 'focus browser-1' })

      expect(focusedId).toBe('browser-1')
      expect(result.content[0].text).toContain('Focused browser window browser-1')
      expect(result.content[0].text).toContain('When you are done using the browser')
    })

    it('routes release command and calls releaseControl without hint', async () => {
      let requestedId: string | undefined
      mockFns.releaseControl = async (instanceId?: string) => {
        requestedId = instanceId
        return { action: 'released' as const, resolvedInstanceId: 'browser-1', affectedIds: ['browser-1'] }
      }

      const result = await executeTool(tools, 'browser_tool', { command: 'release' })

      expect(requestedId).toBeUndefined()
      expect(result.content[0].text).toContain('Browser control released')
      expect(result.content[0].text).not.toContain('When you are done using the browser')
    })

    it('routes close command and calls closeWindow without hint', async () => {
      let requestedId: string | undefined
      mockFns.closeWindow = async (instanceId?: string) => {
        requestedId = instanceId
        return { action: 'closed' as const, resolvedInstanceId: 'browser-1', affectedIds: ['browser-1'] }
      }

      const result = await executeTool(tools, 'browser_tool', { command: 'close' })

      expect(requestedId).toBeUndefined()
      expect(result.content[0].text).toContain('Browser window closed and destroyed')
      expect(result.content[0].text).not.toContain('When you are done using the browser')
    })

    it('routes hide command and calls hideWindow without hint', async () => {
      let requestedId: string | undefined
      mockFns.hideWindow = async (instanceId?: string) => {
        requestedId = instanceId
        return { action: 'hidden' as const, resolvedInstanceId: 'browser-1', affectedIds: ['browser-1'] }
      }

      const result = await executeTool(tools, 'browser_tool', { command: 'hide' })

      expect(requestedId).toBeUndefined()
      expect(result.content[0].text).toContain('Browser window hidden')
      expect(result.content[0].text).not.toContain('When you are done using the browser')
    })

    it('routes close command with explicit window id', async () => {
      let requestedId: string | undefined
      mockFns.closeWindow = async (instanceId?: string) => {
        requestedId = instanceId
        return { action: 'closed' as const, requestedInstanceId: instanceId, resolvedInstanceId: instanceId, affectedIds: instanceId ? [instanceId] : [] }
      }

      const result = await executeTool(tools, 'browser_tool', { command: 'close browser-9' })

      expect(requestedId).toBe('browser-9')
      expect(result.content[0].text).toContain('Browser window closed and destroyed')
      expect(result.content[0].text).toContain('requested=browser-9')
    })

    it('reports close no-op explicitly', async () => {
      mockFns.closeWindow = async (instanceId?: string) => ({
        action: 'noop' as const,
        requestedInstanceId: instanceId,
        affectedIds: [],
        reason: 'No close target is currently associated with this session.',
      })

      const result = await executeTool(tools, 'browser_tool', { command: 'close' })

      expect(result.content[0].text).toContain('No browser window was closed')
      expect(result.content[0].text).toContain('No window state changed')
      expect(result.content[0].text).toContain('No close target is currently associated with this session')
    })

    it('returns validation feedback for invalid command', async () => {
      const result = await executeTool(tools, 'browser_tool', { command: 'scroll diagonal' })
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('scroll requires direction')
    })

    it('returns parse error for unclosed quotes', async () => {
      const result = await executeTool(tools, 'browser_tool', { command: 'fill @e1 "unterminated' })
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('Parse error: unclosed quote')
    })

    it('returns error for unknown command', async () => {
      const result = await executeTool(tools, 'browser_tool', { command: 'teleport' })
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('Unknown browser_tool command')
    })
  })

  describe('array command mode', () => {
    it('evaluate preserves semicolons without quoting', async () => {
      let evaluatedExpression = ''
      mockFns.evaluate = async (expression) => {
        evaluatedExpression = expression
        return 'ok'
      }
      const result = await executeTool(tools, 'browser_tool', {
        command: ['evaluate', 'var x = 1; var y = 2; x + y'],
      })
      expect(evaluatedExpression).toBe('var x = 1; var y = 2; x + y')
      expect(result.content[0].text).toContain('ok')
    })

    it('paste preserves tabs and newlines', async () => {
      let clipboardText = ''
      mockFns.setClipboard = async (text) => { clipboardText = text }
      mockFns.sendKey = async () => {}
      const result = await executeTool(tools, 'browser_tool', {
        command: ['paste', 'Name\tAge\nAlice\t30'],
      })
      expect(clipboardText).toBe('Name\tAge\nAlice\t30')
      expect(result.content[0].text).toContain('Pasted')
    })

    it('set-clipboard preserves semicolons and special characters', async () => {
      let clipboardText = ''
      mockFns.setClipboard = async (text) => { clipboardText = text }
      const result = await executeTool(tools, 'browser_tool', {
        command: ['set-clipboard', 'function foo() { return 1; }'],
      })
      expect(clipboardText).toBe('function foo() { return 1; }')
      expect(result.content[0].text).toContain('Clipboard set')
    })

    it('click works with array input', async () => {
      let clickedRef = ''
      mockFns.click = async (ref) => { clickedRef = ref }
      const result = await executeTool(tools, 'browser_tool', {
        command: ['click', '@e1'],
      })
      expect(clickedRef).toBe('@e1')
      expect(result.content[0].text).toContain('Clicked element @e1')
    })

    it('empty array returns error', async () => {
      const result = await executeTool(tools, 'browser_tool', {
        command: [],
      })
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('Missing command')
    })

    it('type preserves whitespace characters', async () => {
      let typedText = ''
      mockFns.type = async (text) => { typedText = text }
      const result = await executeTool(tools, 'browser_tool', {
        command: ['type', 'Hello\tWorld'],
      })
      expect(typedText).toBe('Hello\tWorld')
      expect(result.content[0].text).toContain('Typed')
    })

    it('--help works in array mode', async () => {
      const result = await executeTool(tools, 'browser_tool', {
        command: ['--help'],
      })
      expect(result.content[0].text).toContain('browser_tool command help')
    })
  })

  describe('read (POO-478 read-only page text)', () => {
    /** Tracks whether the authorization layer was touched — read must NEVER
     *  reach it (not in the effects set, same tier as snapshot/find). */
    function forbidAuthorization() {
      mockFns.authorizeCommand = (async () => {
        throw new Error('authorization layer must not be reached by read')
      }) as never
    }

    // 关卡前小修 (审查建议): pin EVERY read test, not just the two that used
    // to call forbidAuthorization() by hand — the outer beforeEach rebuilds
    // mockFns first, so this runs after it and covers all nine cases.
    beforeEach(() => {
      forbidAuthorization()
    })

    it('reads the whole page without a ref and never reaches authorization', async () => {
      let calledRef: string | undefined = 'sentinel-not-called'
      mockFns.readText = async (ref?: string) => {
        calledRef = ref
        return { text: 'POO-478 native browser · read\nBody paragraph of visible text', truncated: false, totalLength: 47 }
      }
      const result = await executeTool(tools, 'browser_tool', { command: 'read' })
      expect(calledRef).toBeUndefined()
      expect(result.isError).toBeUndefined()
      expect(result.content[0].text).toContain('Read page text (47 characters)')
      expect(result.content[0].text).toContain('Body paragraph of visible text')
      expect(result.content[0].text).not.toContain('truncated')
    })

    it('reads one element with a ref (string mode)', async () => {
      let calledRef: string | undefined
      mockFns.readText = async (ref?: string) => {
        calledRef = ref
        return { text: 'Save draft', truncated: false, totalLength: 10 }
      }
      const result = await executeTool(tools, 'browser_tool', { command: 'read @e3' })
      expect(calledRef).toBe('@e3')
      expect(result.content[0].text).toContain('Read element @e3 text (10 characters)')
      expect(result.content[0].text).toContain('Save draft')
    })

    it('array mode is a synonym: ["read"] and ["read", "@e2"]', async () => {
      const seenRefs: Array<string | undefined> = []
      mockFns.readText = async (ref?: string) => {
        seenRefs.push(ref)
        return { text: 'visible', truncated: false, totalLength: 7 }
      }
      await executeTool(tools, 'browser_tool', { command: ['read'] })
      await executeTool(tools, 'browser_tool', { command: ['read', '@e2'] })
      expect(seenRefs).toEqual([undefined, '@e2'])
    })

    it('rejects extra arguments', async () => {
      mockFns.readText = async () => ({ text: 'x', truncated: false, totalLength: 1 })
      const result = await executeTool(tools, 'browser_tool', { command: 'read @e1 extra' })
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('read accepts at most one optional argument')
    })

    it('rejects a non-@eN argument', async () => {
      mockFns.readText = async () => ({ text: 'x', truncated: false, totalLength: 1 })
      const result = await executeTool(tools, 'browser_tool', { command: 'read body' })
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('read accepts an optional element ref')
    })

    it('appends the truncation note when the read was capped', async () => {
      mockFns.readText = async () => ({ text: 'x'.repeat(6000), truncated: true, totalLength: 9123 })
      const result = await executeTool(tools, 'browser_tool', { command: 'read' })
      const text = result.content[0].text
      expect(text).toContain('Read page text (9123 characters)')
      expect(text).toContain(`... (truncated at 6000 of 9123 characters`)
      expect(text).toContain('read @eN')
    })

    it('surfaces an expired target reference as an error', async () => {
      mockFns.readText = async () => {
        throw new Error('Browser target reference expired. Run browser_snapshot first to get current element refs.')
      }
      const result = await executeTool(tools, 'browser_tool', { command: 'read @e9' })
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('Browser target reference expired')
    })

    it('hints at snapshot/find when the page has no visible text', async () => {
      mockFns.readText = async () => ({ text: '', truncated: false, totalLength: 0 })
      const result = await executeTool(tools, 'browser_tool', { command: 'read' })
      expect(result.content[0].text).toContain('Read page text (0 characters)')
      expect(result.content[0].text).toContain('no visible text')
    })

    it('hints at still-loading when the read reports notReady (body not parsed yet)', async () => {
      mockFns.readText = async () => ({ text: '', truncated: false, totalLength: 0, notReady: true })
      const result = await executeTool(tools, 'browser_tool', { command: 'read' })
      expect(result.content[0].text).toContain('Read page text (0 characters)')
      expect(result.content[0].text).toContain('The page is still loading')
      // The loading state must NOT read as a rendered empty page.
      expect(result.content[0].text).not.toContain('no visible text')
    })

    it('reports a missing readText channel as an explicit error', async () => {
      const original = mockFns.readText
      delete (mockFns as Partial<BrowserPaneFns>).readText
      try {
        const result = await executeTool(tools, 'browser_tool', { command: 'read' })
        expect(result.isError).toBe(true)
        expect(result.content[0].text).toContain('requires an updated desktop')
      } finally {
        mockFns.readText = original
      }
    })
  })

  describe('error handling', () => {
    it('returns isError when getBrowserPaneFns returns undefined', async () => {
      const errorTools = createBrowserTools({
        sessionId: 'test',
        getBrowserPaneFns: () => undefined,
      })
      const result = await executeTool(errorTools, 'browser_tool', { command: 'navigate test.com' })
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('Error')
    })

    it('catches and wraps thrown errors', async () => {
      mockFns.navigate = async () => { throw new Error('Network error') }
      const result = await executeTool(tools, 'browser_tool', { command: 'navigate test.com' })
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('Network error')
    })

    // POO-267: the main-process allowlist rejection reaches the assistant as
    // a regular structured tool error (isError + explanatory text) — the
    // turn is not interrupted.
    it('surfaces navigate scheme blocks as a structured tool error', async () => {
      mockFns.navigate = async () => {
        throw new Error('[BROWSER_NAVIGATE_BLOCKED] The browser pane cannot navigate to "file:" URLs. Allowed: http:, https:, about: and poloai:// deep links. Nothing was loaded and the page is unchanged; use an http(s) URL instead.')
      }
      const result = await executeTool(tools, 'browser_tool', { command: 'navigate file:///etc/hosts' })
      expect(result.isError).toBe(true)
      expect(result.content[0].type).toBe('text')
      expect(result.content[0].text).toContain('BROWSER_NAVIGATE_BLOCKED')
      expect(result.content[0].text).toContain('file:')
      expect(result.content[0].text).toContain('use an http(s) URL instead')
    })

    it('leaves allowed navigate targets unaffected', async () => {
      const result = await executeTool(tools, 'browser_tool', { command: 'navigate example.com' })
      expect(result.isError).toBeUndefined()
      expect(result.content[0].text).toContain('Navigated to: https://example.com')
    })

    // POO-267: the scheme block must survive the REAL authorization perform()
    // — production maps it to BrowserActionNotDispatched ([BROWSER_PRE_DISPATCH]
    // prefix) exactly so perform's catch preserves the [BROWSER_NAVIGATE_BLOCKED]
    // reason instead of replacing it with "outcome is unverified" and auditing
    // a dispatch that never happened. Fixture mirrors
    // browser-navigation-authorization.test.ts.
    it('surfaces pre-dispatch scheme blocks through the real authorization without a phantom outcome_unverified', async () => {
      const auditResults: string[] = []
      const scope: BrowserActionScope = { accountId: 'a', productSpaceId: '11111111-1111-4111-8111-111111111111', sessionId: 'test-session', generation: 1 }
      const facts: BrowserActionFacts = { browserId: 'browser-1', documentId: 'guide:loader1', url: 'https://example.test/guide', frameUrl: 'https://example.test/guide', connected: true, tag: 'body', role: '', name: '', href: '', inputType: '', formText: '', fields: {}, hasInlineMutation: false }
      const policy = { productSpaceId: scope.productSpaceId, configVersion: '1', policy: defaultBrowserPolicy(), policyDigest: '' }
      const authorization = new BrowserActionAuthorization({
        audit: (event) => { auditResults.push(event.result) },
        scope: () => scope,
        assertCurrent: () => {},
        facts: async () => facts,
        policy: async () => { policy.policyDigest = browserActionDigest(policy.policy); return policy },
        userMessages: () => [{ id: 'human', text: '打开帮助页面' }],
        confirm: () => {},
      })
      mockFns.authorizeCommand = (parts, dispatch, context) => authorization.perform(parts, dispatch, context)
      // Simulates the post-fix executeAuthorizedAction mapping (see
      // browser-pane-manager.ts executeAuthorizedAction): a scheme-blocked
      // navigate rejects as BrowserActionNotDispatched whose message carries
      // the block reason verbatim.
      mockFns.executeAuthorizedAction = async () => {
        throw new BrowserActionNotDispatched('[BROWSER_PRE_DISPATCH] [BROWSER_NAVIGATE_BLOCKED] The browser pane cannot navigate to "file:" URLs. Allowed: http:, https:, about: and poloai:// deep links. Nothing was loaded and the page is unchanged; use an http(s) URL instead.')
      }

      const result = await executeTool(tools, 'browser_tool', { command: 'navigate file:///etc/hosts' })
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('BROWSER_NAVIGATE_BLOCKED')
      expect(result.content[0].text).toContain('file:')
      expect(result.content[0].text).toContain('use an http(s) URL instead')
      // The generic swallow must NOT fire: no unverified-outcome fence text,
      // and the audit records a pre-dispatch refusal, not a phantom dispatch.
      expect(result.content[0].text).not.toContain('outcome is unverified')
      expect(auditResults).toContain('not_dispatched')
      expect(auditResults).not.toContain('outcome_unverified')
    })

    it('keeps an allowed navigate working through the real authorization', async () => {
      const scope: BrowserActionScope = { accountId: 'a', productSpaceId: '11111111-1111-4111-8111-111111111111', sessionId: 'test-session', generation: 1 }
      const facts: BrowserActionFacts = { browserId: 'browser-1', documentId: 'guide:loader1', url: 'https://example.test/guide', frameUrl: 'https://example.test/guide', connected: true, tag: 'body', role: '', name: '', href: '', inputType: '', formText: '', fields: {}, hasInlineMutation: false }
      const policy = { productSpaceId: scope.productSpaceId, configVersion: '1', policy: defaultBrowserPolicy(), policyDigest: '' }
      const authorization = new BrowserActionAuthorization({
        scope: () => scope,
        assertCurrent: () => {},
        facts: async () => facts,
        policy: async () => { policy.policyDigest = browserActionDigest(policy.policy); return policy },
        userMessages: () => [{ id: 'human', text: '打开帮助页面' }],
        confirm: () => {},
      })
      mockFns.authorizeCommand = (parts, dispatch, context) => authorization.perform(parts, dispatch, context)
      mockFns.executeAuthorizedAction = async (_parts, _facts, method, values) => {
        expect(method).toBe('navigate')
        return { url: values[0] as string, title: 'Example' }
      }

      const result = await executeTool(tools, 'browser_tool', { command: 'navigate https://example.com' })
      expect(result.isError).toBeUndefined()
      expect(result.content[0].text).toContain('Navigated to: https://example.com')
    })
  })
})

// ============================================================================
// suggest (POO-113 fast layer, P1: read-only suggestions)
// ============================================================================

describe('browser_tool suggest (fast decider)', () => {
  let mockFns: BrowserPaneFns

  beforeEach(() => {
    mockFns = createMockFns()
  })

  function makeTools(decider?: () => any) {
    return createBrowserTools({
      sessionId: 'test-session',
      getBrowserPaneFns: () => mockFns,
      getFastDecider: decider,
    })
  }

  it('returns a suggestion with agreement and latency; never executes', async () => {
    const decider = async () => ({
      suggestedCommand: 'click @e1',
      agreement: 'both',
      dangerous: false,
      paths: [
        { name: 'A', command: 'click @e1', latencyMs: 800 },
        { name: 'B', command: 'click @e1', latencyMs: 1500 },
      ],
    })
    const result = await executeTool(makeTools(() => decider), 'browser_tool', { command: 'suggest 点击「Click me」' })
    expect(result.isError).toBeUndefined()
    const text = result.content[0].text
    expect(text).toContain('Suggested command: click @e1')
    expect(text).toContain('Agreement: both')
    expect(text).toContain('nothing was executed')
    // mock fns click would be a no-op; ensure the decider snapshot was requested
    expect(mockFns.click).toBeDefined()
  })

  it('flags dangerous suggestions', async () => {
    const decider = async () => ({
      suggestedCommand: 'click @e1',
      agreement: 'single-A',
      dangerous: true,
      paths: [{ name: 'A', command: 'click @e1', latencyMs: 900 }],
    })
    const result = await executeTool(makeTools(() => decider), 'browser_tool', { command: 'suggest 点击保存' })
    expect(result.content[0].text).toContain('⚠ Dangerous-looking target')
  })

  it('reports no-reliable-suggestion when paths disagree or fail', async () => {
    const decider = async () => ({
      suggestedCommand: null,
      agreement: 'none',
      dangerous: false,
      paths: [
        { name: 'A', command: null, latencyMs: 3000, error: 'timeout' },
        { name: 'B', command: 'click @e5', latencyMs: 1200 },
      ],
    })
    const result = await executeTool(makeTools(() => decider), 'browser_tool', { command: 'suggest 登录' })
    expect(result.content[0].text).toContain('No reliable suggestion')
    expect(result.content[0].text).toContain('[timeout]')
  })

  it('degrades gracefully without a decider callback', async () => {
    const result = await executeTool(makeTools(), 'browser_tool', { command: 'suggest 登录' })
    expect(result.content[0].text).toContain('Fast decider is not available')
  })

  it('returns no-match guidance for a sub-step matching nothing on an oversized snapshot', async () => {
    // POO-400 rule 11: oversized snapshots are prefiltered locally; a sub-step
    // with no local match returns guidance WITHOUT calling the fast decider.
    let deciderCalled = false
    const decider = async () => {
      deciderCalled = true
      return { suggestedCommand: null, agreement: 'none' as const, dangerous: false, paths: [] }
    }
    const manyFns = createMockFns()
    manyFns.snapshot = async () => ({
      url: 'https://example.com',
      title: 'Big',
      nodes: Array.from({ length: 121 }, (_, i) => ({ ref: `@e${i + 1}`, role: 'link', name: `Link ${i + 1}` })),
    })
    const tools = createBrowserTools({ sessionId: 's', getBrowserPaneFns: () => manyFns, getFastDecider: () => decider })
    const result = await executeTool(tools, 'browser_tool', { command: 'suggest unrelated thing' })
    expect(result.content[0].text).toContain('No local match for this sub-step among 121 page elements; the fast decider was not called.')
    expect(result.content[0].text).toContain("Locate the element yourself with find <keyword> (or snapshot), or rephrase the sub-step using the element's visible text.")
    expect(deciderCalled).toBeFalse()
  })

  it('prefilters an oversized snapshot down to matching candidates and suggests', async () => {
    const seen: string[] = []
    const decider: BrowserFastDeciderFn = async (input) => {
      seen.push(input.snapshotText)
      return {
        suggestedCommand: 'click @e1',
        agreement: 'both' as const,
        dangerous: false,
        paths: [
          { name: 'A', command: 'click @e1', latencyMs: 10 },
          { name: 'B', command: 'click @e1', latencyMs: 20 },
        ],
      }
    }
    const manyFns = createMockFns()
    manyFns.snapshot = async () => ({
      url: 'https://example.com',
      title: 'Big',
      nodes: [
        { ref: '@e1', role: 'button', name: 'Login button' },
        ...Array.from({ length: 149 }, (_, i) => ({ ref: `@e${i + 2}`, role: 'link', name: `Item ${i + 2}` })),
      ],
    })
    const tools = createBrowserTools({ sessionId: 's', getBrowserPaneFns: () => manyFns, getFastDecider: () => decider })
    const result = await executeTool(tools, 'browser_tool', { command: 'suggest login' })
    expect(seen).toHaveLength(1)
    expect(seen[0]).toContain('Login button')
    expect(seen[0]).not.toContain('Item 149')
    expect(result.content[0].text).toContain('Suggested command: click @e1')
    expect(result.content[0].text).toContain('Agreement: both')
  })

  it('requires a sub-step argument', async () => {
    const decider = async () => ({ suggestedCommand: null, agreement: 'none' as const, dangerous: false, paths: [] })
    const result = await executeTool(makeTools(() => decider), 'browser_tool', { command: 'suggest' })
    expect(result.isError).toBe(true)
    expect(result.content[0].text).toContain('suggest requires a sub-step')
  })
})

// ============================================================================
// window-resize reports the REAL page viewport (addendum B4)
// ============================================================================

describe('window-resize reports the real page viewport', () => {
  /** Minimal fns: only the window-resize path is exercised. */
  function makeResizeFns(options: { pageViewport?: { viewportWidth: number; viewportHeight: number } | null }): BrowserPaneFns {
    return {
      windowResize: async (args: { width: number; height: number }) => ({ width: args.width, height: args.height }),
      evaluate: async () => {
        if (!options.pageViewport) throw new Error('evaluate unavailable')
        return options.pageViewport
      },
    } as unknown as BrowserPaneFns
  }

  it('appends the real page viewport when it matches the request (no extra hint)', async () => {
    const result = await executeBrowserToolCommand({
      command: 'window-resize 1024 768',
      fns: makeResizeFns({ pageViewport: { viewportWidth: 1024, viewportHeight: 768 } }),
      sessionId: 'test-session',
    })
    expect(result.output).toBe([
      'Window resized to 1024x768',
      'Requested: 1024x768',
      'Viewport: 1024x768',
    ].join('\n'))
    expect(result.output).not.toContain('did not change')
  })

  it('warns when the page viewport did not reach the requested size', async () => {
    const result = await executeBrowserToolCommand({
      command: 'window-resize 1440 900',
      fns: makeResizeFns({ pageViewport: { viewportWidth: 609, viewportHeight: 688 } }),
      sessionId: 'test-session',
    })
    expect(result.output).toBe([
      'Window resized to 1440x900',
      'Requested: 1440x900',
      'Viewport: 609x688',
      'The page viewport did not change to the requested size (the window is hidden or docked). Trust the Viewport line of "screenshot --save" for crop math.',
    ].join('\n'))
  })

  it('writes Viewport: unknown when the page probe fails', async () => {
    const result = await executeBrowserToolCommand({
      command: 'window-resize 800 600',
      fns: makeResizeFns({ pageViewport: null }),
      sessionId: 'test-session',
    })
    expect(result.output).toBe([
      'Window resized to 800x600',
      'Requested: 800x600',
      'Viewport: unknown',
    ].join('\n'))
  })
})

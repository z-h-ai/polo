/**
 * Tests for BrowserCDP (Chrome DevTools Protocol helpers).
 *
 * Mocks webContents.debugger to test accessibility snapshots,
 * element interaction, and CDP lifecycle management.
 */

import { describe, it, expect, beforeEach, mock } from 'bun:test'
import { Window } from 'happy-dom'

// Mock logger before import
mock.module('../logger', () => {
  const stubLog = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} }
  return {
    mainLog: stubLog,
    sessionLog: stubLog,
    handlerLog: stubLog,
    windowLog: stubLog,
    agentLog: stubLog,
    searchLog: stubLog,
    isDebugMode: false,
    getLogFilePath: () => '/tmp/main.log',
  }
})

const { BrowserCDP } = await import('../browser-cdp')

/** Type-safe rejection helper: `Promise<unknown>.catch(...)` stays `unknown`,
 *  so narrow through this instead of untyped catch results. */
async function rejectionOf(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise
  } catch (e) {
    return e as Error
  }
  throw new Error('Expected the expression to reject')
}

// ============================================================================
// Mock Helpers
// ============================================================================

function createMockWebContents(sendCommandImpl?: (method: string, params?: any) => Promise<any>) {
  const listeners: Record<string, Function[]> = {}
  return {
    debugger: {
      attach: mock((_version: string) => {}),
      detach: mock(() => {}),
      sendCommand: mock(sendCommandImpl ?? (async () => ({ nodes: [] }))),
      on: mock((event: string, cb: Function) => {
        if (!listeners[event]) listeners[event] = []
        listeners[event].push(cb)
      }),
    },
    getURL: mock(() => 'https://example.com'),
    getTitle: mock(() => 'Example Page'),
    getZoomFactor: mock(() => 1),
    _debuggerListeners: listeners,
    _triggerDetach: () => {
      for (const cb of listeners['detach'] || []) cb()
    },
  }
}

// ============================================================================
// Tests
// ============================================================================

describe('BrowserCDP', () => {
  describe('ensureAttached', () => {
    it('attaches debugger on first call', async () => {
      const wc = createMockWebContents()
      const cdp = new BrowserCDP(wc as any)

      // Trigger attach via a CDP command
      await cdp.getAccessibilitySnapshot()

      expect(wc.debugger.attach).toHaveBeenCalledTimes(1)
      expect(wc.debugger.attach).toHaveBeenCalledWith('1.3')
    })

    it('skips attach on subsequent calls', async () => {
      const wc = createMockWebContents()
      const cdp = new BrowserCDP(wc as any)

      await cdp.getAccessibilitySnapshot()
      await cdp.getAccessibilitySnapshot()

      expect(wc.debugger.attach).toHaveBeenCalledTimes(1)
    })

    it('handles already-attached error gracefully', async () => {
      const wc = createMockWebContents()
      wc.debugger.attach = mock(() => { throw new Error('Already attached to this target') })
      const cdp = new BrowserCDP(wc as any)

      // Should not throw
      await cdp.getAccessibilitySnapshot()
      expect(wc.debugger.sendCommand).toHaveBeenCalled()
    })

    it('registers detach listener only once', async () => {
      const wc = createMockWebContents()
      const cdp = new BrowserCDP(wc as any)

      // Trigger ensureAttached multiple times by simulating detach + re-attach
      await cdp.getAccessibilitySnapshot()

      // Simulate detach
      wc._triggerDetach()

      // Re-attach
      await cdp.getAccessibilitySnapshot()

      // The 'on' for 'detach' should only be called once (guard prevents duplicates)
      const detachCalls = (wc.debugger.on as any).mock.calls.filter(
        (call: any[]) => call[0] === 'detach'
      )
      expect(detachCalls.length).toBe(1)
    })
  })

  describe('getAccessibilitySnapshot', () => {
    it('parses AX tree nodes and assigns refs', async () => {
      const wc = createMockWebContents(async (method) => {
        if (method === 'Accessibility.getFullAXTree') {
          return {
            nodes: [
              { role: { value: 'button' }, name: { value: 'Submit' }, backendDOMNodeId: 100 },
              { role: { value: 'textbox' }, name: { value: 'Email' }, value: { value: 'test@example.com' }, backendDOMNodeId: 101, properties: [
                { name: 'focused', value: { value: true } },
              ]},
              { role: { value: 'link' }, name: { value: 'Home' }, backendDOMNodeId: 102 },
            ],
          }
        }
        return {}
      })

      const cdp = new BrowserCDP(wc as any)
      const snapshot = await cdp.getAccessibilitySnapshot()

      expect(snapshot.url).toBe('https://example.com')
      expect(snapshot.title).toBe('Example Page')
      expect(snapshot.nodes).toHaveLength(3)

      expect(snapshot.nodes[0].ref).toBe('@e1')
      expect(snapshot.nodes[0].role).toBe('button')
      expect(snapshot.nodes[0].name).toBe('Submit')

      expect(snapshot.nodes[1].ref).toBe('@e2')
      expect(snapshot.nodes[1].value).toBe('test@example.com')
      expect(snapshot.nodes[1].focused).toBe(true)

      expect(snapshot.nodes[2].ref).toBe('@e3')
      expect(snapshot.nodes[2].role).toBe('link')
    })

    it('keeps refs stable for same backend nodes across reordered snapshots', async () => {
      let snapshotCallCount = 0
      const wc = createMockWebContents(async (method) => {
        if (method === 'Accessibility.getFullAXTree') {
          snapshotCallCount += 1

          if (snapshotCallCount === 1) {
            return {
              nodes: [
                { role: { value: 'combobox' }, name: { value: 'Sort' }, value: { value: 'created-oldest' }, backendDOMNodeId: 200 },
                { role: { value: 'button' }, name: { value: 'Apply' }, backendDOMNodeId: 201 },
              ],
            }
          }

          return {
            nodes: [
              { role: { value: 'button' }, name: { value: 'Apply' }, backendDOMNodeId: 201 },
              { role: { value: 'combobox' }, name: { value: 'Sort' }, value: { value: 'updated-newest' }, backendDOMNodeId: 200 },
            ],
          }
        }
        return {}
      })

      const cdp = new BrowserCDP(wc as any)
      const first = await cdp.getAccessibilitySnapshot()
      const second = await cdp.getAccessibilitySnapshot()

      const firstSortRef = first.nodes.find((n) => n.name === 'Sort')?.ref
      const secondSortRef = second.nodes.find((n) => n.name === 'Sort')?.ref

      expect(firstSortRef).toBeDefined()
      expect(secondSortRef).toBeDefined()
      expect(firstSortRef).toBe(secondSortRef)
    })

    it('skips non-interactive, non-content nodes', async () => {
      const wc = createMockWebContents(async (method) => {
        if (method === 'Accessibility.getFullAXTree') {
          return {
            nodes: [
              { role: { value: 'generic' }, name: { value: '' } },       // Filtered: generic + no name
              { role: { value: 'none' }, name: { value: '' } },          // Filtered: none + no name
              { role: { value: 'button' }, name: { value: 'OK' } },      // Kept: interactive
              { role: { value: 'heading' }, name: { value: 'Title' } },  // Kept: content + name
              { role: { value: 'heading' }, name: { value: '' } },       // Filtered: content without name
            ],
          }
        }
        return {}
      })

      const cdp = new BrowserCDP(wc as any)
      const snapshot = await cdp.getAccessibilitySnapshot()

      expect(snapshot.nodes).toHaveLength(2)
      expect(snapshot.nodes[0].role).toBe('button')
      expect(snapshot.nodes[1].role).toBe('heading')
    })

    it('caps at 500 nodes', async () => {
      const manyNodes = Array.from({ length: 600 }, (_, i) => ({
        role: { value: 'button' },
        name: { value: `Button ${i}` },
        backendDOMNodeId: i,
      }))

      const wc = createMockWebContents(async (method) => {
        if (method === 'Accessibility.getFullAXTree') {
          return { nodes: manyNodes }
        }
        return {}
      })

      const cdp = new BrowserCDP(wc as any)
      const snapshot = await cdp.getAccessibilitySnapshot()

      expect(snapshot.nodes).toHaveLength(500)
      expect(snapshot.nodes[499].ref).toBe('@e500')
    })

    it('normalizes role casing for primary filtering', async () => {
      const wc = createMockWebContents(async (method) => {
        if (method === 'Accessibility.getFullAXTree') {
          return {
            nodes: [
              { role: { value: 'Button' }, name: { value: 'Submit' }, backendDOMNodeId: 1 },
            ],
          }
        }
        return {}
      })

      const cdp = new BrowserCDP(wc as any)
      const snapshot = await cdp.getAccessibilitySnapshot()

      expect(snapshot.nodes).toHaveLength(1)
      expect(snapshot.nodes[0].role).toBe('button')
      expect(snapshot.nodes[0].name).toBe('Submit')
    })

    it('uses fallback selection when primary filtering keeps zero nodes', async () => {
      const wc = createMockWebContents(async (method) => {
        if (method === 'Accessibility.getFullAXTree') {
          return {
            nodes: [
              { role: { value: 'grouping' }, name: { value: 'Recents List' }, backendDOMNodeId: 21 },
              { role: { value: 'pane' }, name: { value: 'Shared Files' }, backendDOMNodeId: 22 },
            ],
          }
        }
        return {}
      })

      const cdp = new BrowserCDP(wc as any)
      const snapshot = await cdp.getAccessibilitySnapshot()

      expect(snapshot.nodes).toHaveLength(2)
      expect(snapshot.nodes[0].name).toBe('Recents List')
      expect(snapshot.nodes[1].name).toBe('Shared Files')
    })

    it('keeps fallback nodes clickable through ref mapping', async () => {
      const sentCommands: string[] = []
      const wc = createMockWebContents(async (method) => {
        sentCommands.push(method)
        if (method === 'Accessibility.getFullAXTree') {
          return {
            nodes: [
              { role: { value: 'pane' }, name: { value: 'Canvas Action' }, backendDOMNodeId: 42 },
            ],
          }
        }
        if (method === 'DOM.resolveNode') {
          return { object: { objectId: 'obj-42' } }
        }
        if (method === 'DOM.getBoxModel') {
          return { model: { content: [10, 10, 50, 10, 50, 50, 10, 50] } }
        }
        return {}
      })

      const cdp = new BrowserCDP(wc as any)
      const snapshot = await cdp.getAccessibilitySnapshot()

      expect(snapshot.nodes).toHaveLength(1)
      await cdp.clickElement('@e1')

      expect(sentCommands).toContain('DOM.resolveNode')
      expect(sentCommands).toContain('Input.dispatchMouseEvent')
    })
  })

  describe('clickElement', () => {
    it('throws for unknown ref', async () => {
      const wc = createMockWebContents()
      const cdp = new BrowserCDP(wc as any)

      await expect(cdp.clickElement('@e99')).rejects.toThrow('not found')
    })

    it('resolves node and dispatches mouse events', async () => {
      const sentCommands: string[] = []
      const wc = createMockWebContents(async (method, params) => {
        sentCommands.push(method)
        if (method === 'Accessibility.getFullAXTree') {
          return {
            nodes: [
              { role: { value: 'button' }, name: { value: 'Click' }, backendDOMNodeId: 42 },
            ],
          }
        }
        if (method === 'DOM.resolveNode') {
          return { object: { objectId: 'obj-42' } }
        }
        if (method === 'DOM.getBoxModel') {
          return { model: { content: [10, 10, 50, 10, 50, 50, 10, 50] } }
        }
        return {}
      })

      const cdp = new BrowserCDP(wc as any)
      await cdp.getAccessibilitySnapshot() // Populate refMap

      await cdp.clickElement('@e1')

      expect(sentCommands).toContain('DOM.resolveNode')
      expect(sentCommands).toContain('DOM.getBoxModel')
      expect(sentCommands).toContain('Runtime.callFunctionOn')
      expect(sentCommands).toContain('Input.dispatchMouseEvent')

      const scrollIndex = sentCommands.indexOf('Runtime.callFunctionOn')
      const boxModelIndex = sentCommands.indexOf('DOM.getBoxModel')
      expect(scrollIndex).toBeGreaterThan(-1)
      expect(boxModelIndex).toBeGreaterThan(-1)
      expect(scrollIndex).toBeLessThan(boxModelIndex)
    })
  })

  describe('fillElement', () => {
    it('focuses, clears, and types characters', async () => {
      const sentCommands: string[] = []
      const wc = createMockWebContents(async (method) => {
        sentCommands.push(method)
        if (method === 'Accessibility.getFullAXTree') {
          return {
            nodes: [
              { role: { value: 'textbox' }, name: { value: 'Input' }, backendDOMNodeId: 10 },
            ],
          }
        }
        if (method === 'DOM.resolveNode') {
          return { object: { objectId: 'obj-10' } }
        }
        if (method === 'DOM.getBoxModel') {
          return { model: { content: [10, 10, 50, 10, 50, 50, 10, 50] } }
        }
        return {}
      })

      const cdp = new BrowserCDP(wc as any)
      await cdp.getAccessibilitySnapshot()

      await cdp.fillElement('@e1', 'ab')

      expect(sentCommands).toContain('DOM.focus')
      expect(sentCommands).toContain('Runtime.callFunctionOn')
      // Two characters typed: 2 keyDown + 2 keyUp = 4 key events
      const keyEvents = sentCommands.filter(c => c === 'Input.dispatchKeyEvent')
      expect(keyEvents.length).toBe(4)
    })
  })

  describe('selectOption', () => {
    it('sets value and dispatches events', async () => {
      const sentCommands: string[] = []
      const wc = createMockWebContents(async (method) => {
        sentCommands.push(method)
        if (method === 'Accessibility.getFullAXTree') {
          return {
            nodes: [
              { role: { value: 'combobox' }, name: { value: 'Country' }, backendDOMNodeId: 20 },
            ],
          }
        }
        if (method === 'DOM.resolveNode') {
          return { object: { objectId: 'obj-20' } }
        }
        if (method === 'DOM.getBoxModel') {
          return { model: { content: [10, 10, 50, 10, 50, 50, 10, 50] } }
        }
        return {}
      })

      const cdp = new BrowserCDP(wc as any)
      await cdp.getAccessibilitySnapshot()

      await cdp.selectOption('@e1', 'US')

      expect(sentCommands).toContain('DOM.resolveNode')
      expect(sentCommands).toContain('Runtime.callFunctionOn')
    })
  })

  describe('drag', () => {
    it('dispatches pressed -> moved -> released with expected button state', async () => {
      const mouseEvents: any[] = []
      const wc = createMockWebContents(async (method, params) => {
        if (method === 'Input.dispatchMouseEvent') {
          mouseEvents.push(params)
        }
        return {}
      })

      const cdp = new BrowserCDP(wc as any)
      await cdp.drag(10, 20, 110, 20)

      expect(mouseEvents.length).toBeGreaterThan(2)
      expect(mouseEvents[0]).toMatchObject({
        type: 'mousePressed',
        x: 10,
        y: 20,
        button: 'left',
        buttons: 1,
      })

      const movedEvents = mouseEvents.filter((event) => event.type === 'mouseMoved')
      expect(movedEvents.length).toBeGreaterThan(0)
      for (const event of movedEvents) {
        expect(event.buttons).toBe(1)
      }

      const lastEvent = mouseEvents[mouseEvents.length - 1]
      expect(lastEvent).toMatchObject({
        type: 'mouseReleased',
        button: 'left',
        buttons: 0,
      })
    })

    it('attempts release even when a move event fails and rethrows original error', async () => {
      const mouseEvents: any[] = []
      let failedOnce = false
      const wc = createMockWebContents(async (method, params) => {
        if (method === 'Input.dispatchMouseEvent') {
          mouseEvents.push(params)
          if (params?.type === 'mouseMoved' && !failedOnce) {
            failedOnce = true
            throw new Error('move failed')
          }
        }
        return {}
      })

      const cdp = new BrowserCDP(wc as any)
      await expect(cdp.drag(0, 0, 100, 0)).rejects.toThrow('move failed')
      expect(mouseEvents.some((event) => event.type === 'mouseReleased')).toBe(true)
    })
  })

  describe('detach', () => {
    it('detaches debugger', async () => {
      const wc = createMockWebContents()
      const cdp = new BrowserCDP(wc as any)

      // Attach first
      await cdp.getAccessibilitySnapshot()

      cdp.detach()
      expect(wc.debugger.detach).toHaveBeenCalled()
    })

    it('is safe to call when not attached', () => {
      const wc = createMockWebContents()
      const cdp = new BrowserCDP(wc as any)

      // Should not throw
      expect(() => cdp.detach()).not.toThrow()
    })
  })

  describe('evaluateExpression', () => {
    it('returns by-value results', async () => {
      const wc = createMockWebContents(async (_method, params) => {
        if (params?.expression === '1 + 1') return { result: { type: 'number', value: 2 } }
        return { result: { type: 'undefined' } }
      })
      const cdp = new BrowserCDP(wc as any)

      await expect(cdp.evaluateExpression('1 + 1')).resolves.toBe(2)

      // POO-378 rule 14: the runtime settles promises and serializes by value,
      // mirroring the old executeJavaScript semantics.
      expect(wc.debugger.sendCommand).toHaveBeenCalledWith('Runtime.evaluate', expect.objectContaining({
        expression: '1 + 1',
        awaitPromise: true,
        returnByValue: true,
      }))
    })

    it('awaits promises', async () => {
      const wc = createMockWebContents(async (_method, params) => {
        if (params?.expression === 'Promise.resolve(7)') return { result: { type: 'number', value: 7 } }
        return { result: { type: 'undefined' } }
      })
      const cdp = new BrowserCDP(wc as any)

      await expect(cdp.evaluateExpression('Promise.resolve(7)')).resolves.toBe(7)
    })

    it('maps unserializable values (NaN, Infinity, -0)', async () => {
      // With returnByValue the protocol answers without a `value` for results
      // JSON serialization cannot carry — today's executeJavaScript mapped
      // those to null, and this keeps that behavior.
      const wc = createMockWebContents(async (_method, params) => {
        switch (params?.expression) {
          case 'NaN': return { result: { type: 'number', description: 'NaN', unserializableValue: 'NaN' } }
          case 'Infinity': return { result: { type: 'number', description: 'Infinity', unserializableValue: 'Infinity' } }
          case '-0': return { result: { type: 'number', description: '-0', unserializableValue: '-0' } }
          // Some protocol shapes report the serialization failure as an
          // error-subtype RemoteObject instead of a value — still null.
          case 'window': return { result: { type: 'object', subtype: 'error', className: 'TypeError', description: 'Object could not be serialized' } }
          default: return { result: { type: 'undefined' } }
        }
      })
      const cdp = new BrowserCDP(wc as any)

      await expect(cdp.evaluateExpression('NaN')).resolves.toBeNull()
      await expect(cdp.evaluateExpression('Infinity')).resolves.toBeNull()
      await expect(cdp.evaluateExpression('-0')).resolves.toBeNull()
      await expect(cdp.evaluateExpression('window')).resolves.toBeNull()
    })

    it('surfaces a thrown Error with the page description', async () => {
      const wc = createMockWebContents(async () => ({
        exceptionDetails: {
          text: 'Uncaught ReferenceError: boom is not defined',
          lineNumber: 0,
          columnNumber: 6,
          exception: {
            type: 'object',
            subtype: 'error',
            className: 'ReferenceError',
            description: 'ReferenceError: boom is not defined\n    at <anonymous>:1:7',
          },
        },
      }))
      const cdp = new BrowserCDP(wc as any)

      const err = await rejectionOf(cdp.evaluateExpression('boom()'))
      expect(err).toBeInstanceOf(Error)
      expect(err.message.startsWith('[BROWSER_PAGE_ERROR] ')).toBe(true)
      expect(err.message).toContain('ReferenceError: boom is not defined')
      // The exception's own description wins over the protocol text.
      expect(err.message).not.toContain('Uncaught')
    })

    it('clamps page error text to 2000 characters', async () => {
      const wc = createMockWebContents(async () => ({
        exceptionDetails: {
          text: 'Uncaught Error: long',
          exception: { type: 'object', subtype: 'error', className: 'Error', description: 'x'.repeat(3000) },
        },
      }))
      const cdp = new BrowserCDP(wc as any)

      const err = await rejectionOf(cdp.evaluateExpression('throw new Error("long")'))
      expect(err.message.length).toBe('[BROWSER_PAGE_ERROR] '.length + 2000)
    })

    it('surfaces a thrown non-Error and a syntax error', async () => {
      const wc = createMockWebContents(async (_method, params) => {
        if (params?.expression === 'throw "boom"') {
          return { exceptionDetails: { text: 'Uncaught boom', exception: { type: 'string', value: 'boom' } } }
        }
        return { exceptionDetails: { text: "SyntaxError: Unexpected token ')'", lineNumber: 2, columnNumber: 7 } }
      })
      const cdp = new BrowserCDP(wc as any)

      // Non-Error values render as "className: value" (className falls back to
      // the RemoteObject type for primitives).
      const nonError = await rejectionOf(cdp.evaluateExpression('throw "boom"'))
      expect(nonError.message).toBe('[BROWSER_PAGE_ERROR] string: boom')

      // Syntax errors only exist as the protocol-level text plus a location.
      const syntax = await rejectionOf(cdp.evaluateExpression("unexpected )"))
      expect(syntax.message.startsWith('[BROWSER_PAGE_ERROR] SyntaxError: Unexpected token')).toBe(true)
      expect(syntax.message).toContain('at line 3, column 8')
    })

    it('rethrows a CDP failure without the page-error marker', async () => {
      const wc = createMockWebContents(async () => {
        throw new Error('Debugger is not attached to this target')
      })
      const cdp = new BrowserCDP(wc as any)

      const err = await rejectionOf(cdp.evaluateExpression('1'))
      // Transport failures are not page errors — verbatim, no marker, so the
      // host classifies them as a plain failure instead of script_error.
      expect(err).toBeInstanceOf(Error)
      expect(err.message).toBe('Debugger is not attached to this target')
      expect(err.message).not.toContain('[BROWSER_PAGE_ERROR]')
    })
  })

  describe('readText (POO-478 read-only page text)', () => {
    /** A snapshot mock that keeps ONE element ref (@e1) so the element read
     *  path can resolve it through the refMap exactly like click/fill. */
    function snapshotWc(overrides: { callFunctionOn?: (params: any) => any; evaluate?: (params: any) => any } = {}) {
      return createMockWebContents(async (method, params) => {
        if (method === 'Accessibility.getFullAXTree') {
          return {
            nodes: [{
              nodeId: 1,
              backendDOMNodeId: 42,
              role: { value: 'button' },
              name: { value: '打开详情' },
            }],
          }
        }
        if (method === 'DOM.resolveNode') {
          expect(params.backendNodeId).toBe(42)
          return { object: { objectId: 'obj-1' } }
        }
        if (method === 'Runtime.callFunctionOn') {
          return overrides.callFunctionOn ? overrides.callFunctionOn(params) : { result: { value: '打开详情' } }
        }
        if (method === 'Runtime.evaluate') {
          return overrides.evaluate ? overrides.evaluate(params) : { result: { value: '整页可见文字 body text' } }
        }
        return {}
      })
    }

    it('whole page: reads document.body.innerText via Runtime.evaluate', async () => {
      const wc = snapshotWc()
      const cdp = new BrowserCDP(wc as any)
      const result = await cdp.readText()
      expect(result).toEqual({ text: '整页可见文字 body text', truncated: false, totalLength: 16 })
      // The evaluate call must ask for the BODY innerText only — a getter,
      // never a script the page can observe as an action.
      const call = (wc.debugger.sendCommand as any).mock.calls.find((c: any[]) => c[0] === 'Runtime.evaluate')
      expect(call[1].expression).toContain('document.body.innerText')
      expect(call[1].returnByValue).toBe(true)
    })

    it('element: resolves the ref through the refMap and reads its innerText via Runtime.callFunctionOn', async () => {
      const wc = snapshotWc({
        callFunctionOn: params => {
          expect(params.objectId).toBe('obj-1')
          expect(params.functionDeclaration).toContain('innerText')
          expect(params.returnByValue).toBe(true)
          return { result: { value: '打开详情' } }
        },
      })
      const cdp = new BrowserCDP(wc as any)
      await cdp.getAccessibilitySnapshot()
      const result = await cdp.readText('@e1')
      expect(result).toEqual({ text: '打开详情', truncated: false, totalLength: 4 })
    })

    it('truncates a page longer than the evaluate-output cap (6000) and reports the full length', async () => {
      const wc = snapshotWc({ evaluate: async () => ({ result: { value: '长'.repeat(6123) } }) })
      const cdp = new BrowserCDP(wc as any)
      const result = await cdp.readText()
      expect(result.truncated).toBe(true)
      expect(result.totalLength).toBe(6123)
      expect(result.text.length).toBe(6000)
      expect(result.text).toBe('长'.repeat(6000))
    })

    it('keeps a page exactly at the cap untruncated', async () => {
      const wc = snapshotWc({ evaluate: async () => ({ result: { value: 'a'.repeat(6000) } }) })
      const cdp = new BrowserCDP(wc as any)
      const result = await cdp.readText()
      expect(result.truncated).toBe(false)
      expect(result.totalLength).toBe(6000)
    })

    it('a stale ref fails with the expired-reference error (no dispatch attempted)', async () => {
      const wc = snapshotWc()
      const cdp = new BrowserCDP(wc as any)
      await cdp.getAccessibilitySnapshot()
      const err = await rejectionOf(cdp.readText('@e99'))
      expect(err.message).toContain('Browser target reference expired')
      // The refusal happened BEFORE any node resolution or page call.
      const methods = (wc.debugger.sendCommand as any).mock.calls.map((c: any[]) => c[0])
      expect(methods).not.toContain('DOM.resolveNode')
    })

    it('coerces a non-string page answer to the empty read', async () => {
      const wc = snapshotWc({ evaluate: async () => ({ result: { value: null } }) })
      const cdp = new BrowserCDP(wc as any)
      const result = await cdp.readText()
      expect(result).toEqual({ text: '', truncated: false, totalLength: 0 })
    })

    it('a document mid-navigation (body not yet parsed) returns the notReady shape instead of a plain empty read', async () => {
      const expressions: string[] = []
      const wc = snapshotWc({
        evaluate: async params => {
          expressions.push(String(params.expression))
          if (String(params.expression).includes('document.body.innerText')) return { result: { value: '' } }
          return { result: { value: true } } // the '!document.body' probe: body IS missing
        },
      })
      const cdp = new BrowserCDP(wc as any)
      const result = await cdp.readText()
      expect(result).toEqual({ text: '', truncated: false, totalLength: 0, notReady: true })
      // The body-presence probe ran only AFTER the empty read came back —
      // non-empty reads never pay for it.
      expect(expressions[0]).toContain('document.body.innerText')
      expect(expressions[1]).toBe('!document.body')
    })

    it('a rendered page with a body but no visible text keeps the plain empty read (no notReady)', async () => {
      const wc = snapshotWc({
        evaluate: async params => {
          if (String(params.expression).includes('document.body.innerText')) return { result: { value: '' } }
          return { result: { value: false } } // the probe: body IS present
        },
      })
      const cdp = new BrowserCDP(wc as any)
      const result = await cdp.readText()
      expect(result).toEqual({ text: '', truncated: false, totalLength: 0 })
    })
  })

  describe('inspectAction display facts', () => {
    /** CDP mock covering the full inspectAction flow for a non-ref command
     *  (objectId comes from document.activeElement). The display probes are
     *  addressed by expression ('document.title') and by the label probe's
     *  functionDeclaration containing 'aria-labelledby'. */
    function createInspectMock(overrides?: {
      titleResult?: () => any
      labelResult?: () => any
    }) {
      const coreFacts = {
        connected: true,
        frameUrl: 'http://127.0.0.1:3000/app',
        tag: 'input',
        role: '',
        name: 'Name',
        href: '',
        inputType: 'text',
        formText: '',
        fields: {},
        incomplete: false,
        hasInlineMutation: false,
      }
      const wc = createMockWebContents(async (method, params) => {
        if (method === 'Page.getFrameTree') {
          return { frameTree: { frame: { url: 'http://127.0.0.1:3000/app', id: 'frame-1', loaderId: 'load-1' } } }
        }
        if (method === 'Runtime.evaluate') {
          if (params?.expression === 'document.activeElement || document.body') {
            return { result: { type: 'object', objectId: 'obj-target' } }
          }
          if (params?.expression === 'document.title') {
            return overrides?.titleResult ? overrides.titleResult() : { result: { type: 'string', value: 'Wish Wall' } }
          }
          return {}
        }
        if (method === 'DOM.describeNode') {
          return { node: { backendNodeId: 7 } }
        }
        if (method === 'Runtime.callFunctionOn') {
          if (typeof params?.functionDeclaration === 'string' && params.functionDeclaration.includes('aria-labelledby')) {
            return overrides?.labelResult ? overrides.labelResult() : { result: { type: 'string', value: '姓名' } }
          }
          return { result: { value: coreFacts } }
        }
        return {}
      })
      return { wc, coreFacts }
    }

    it('reads the top-level title and the control label', async () => {
      const { wc, coreFacts } = createInspectMock()
      const cdp = new BrowserCDP(wc as any)

      const facts = await cdp.inspectAction(['key', 'Enter'])

      // Core authorization facts are unchanged…
      expect(facts.name).toBe('Name')
      expect(facts.tag).toBe('input')
      expect(facts.url).toBe('http://127.0.0.1:3000/app')
      expect(facts.documentId).toBe('frame-1:load-1')
      expect(facts.targetId).toBe('7')
      // …and the display probes ride along as a separate optional block.
      expect(facts.display).toEqual({ pageTitle: 'Wish Wall', targetLabel: '姓名' })
    })

    it('a failed title read yields an empty title, never a failed probe', async () => {
      // Both probes fail (transport error): inspectAction must still resolve
      // with the core facts, empty display strings, and NO incomplete flag.
      const { wc, coreFacts } = createInspectMock({
        titleResult: () => { throw new Error('Debugger is not attached to this target') },
        labelResult: () => { throw new Error('Debugger is not attached to this target') },
      })
      const cdp = new BrowserCDP(wc as any)

      const facts = await cdp.inspectAction(['key', 'Enter'])

      expect(facts.name).toBe('Name')
      expect(facts.tag).toBe('input')
      expect(facts.display).toEqual({ pageTitle: '', targetLabel: '' })
      expect(facts.incomplete).toBe(false)
    })

    it('a non-string or exceptional title result records an empty title', async () => {
      const { wc } = createInspectMock({
        titleResult: () => ({
          exceptionDetails: { text: 'Uncaught Error: title getter exploded', exception: { type: 'object', subtype: 'error', className: 'Error', description: 'Error: title getter exploded' } },
        }),
      })
      const cdp = new BrowserCDP(wc as any)

      const facts = await cdp.inspectAction(['key', 'Enter'])
      expect(facts.display).toEqual({ pageTitle: '', targetLabel: '姓名' })
    })

    it('display facts are bounded to 500 characters like the core name (review P3-A)', async () => {
      // A hostile or enormous page title/label must not stream unbounded into
      // the card — both display probes truncate at the same 500-char bound
      // inspectAction applies to `name`.
      const longTitle = 'T'.repeat(800)
      const longLabel = 'L'.repeat(800)
      const { wc } = createInspectMock({
        titleResult: () => ({ result: { type: 'string', value: longTitle } }),
        labelResult: () => ({ result: { type: 'string', value: longLabel } }),
      })
      const cdp = new BrowserCDP(wc as any)

      const facts = await cdp.inspectAction(['key', 'Enter'])

      expect(facts.display?.pageTitle).toBe(longTitle.slice(0, 500))
      expect(facts.display?.pageTitle).toHaveLength(500)
      expect(facts.display?.targetLabel).toBe(longLabel.slice(0, 500))
      expect(facts.display?.targetLabel).toHaveLength(500)
    })
  })

  describe('POO-400 landing check and button-input labels (OBS-01a / DEFECT-02)', () => {
    /** The probes live as functionDeclaration STRINGS sent through
     *  Runtime.callFunctionOn. These helpers capture the REAL shipped strings
     *  from the CDP mock and execute them against happy-dom elements, so the
     *  tests exercise the actual probe source, not a copy. */
    const evalProbe = (declaration: string, win: any) =>
      new Function('document', 'return (' + declaration + ')')(win.document) as (...args: unknown[]) => unknown

    function captureInspectProbes() {
      let labelDeclaration = ''
      let factsDeclaration = ''
      const coreFacts = {
        connected: true, frameUrl: '', tag: 'input', role: '', name: '', href: '',
        inputType: '', formText: '', fields: {}, incomplete: false, hasInlineMutation: false,
      }
      const wc = createMockWebContents(async (method, params) => {
        if (method === 'Page.getFrameTree') {
          return { frameTree: { frame: { url: 'http://127.0.0.1:3000/app', id: 'frame-1', loaderId: 'load-1' } } }
        }
        if (method === 'Runtime.evaluate') {
          if (params?.expression === 'document.activeElement || document.body') return { result: { type: 'object', objectId: 'obj-target' } }
          if (params?.expression === 'document.title') return { result: { type: 'string', value: 'T' } }
          return {}
        }
        if (method === 'DOM.describeNode') return { node: { backendNodeId: 7 } }
        if (method === 'Runtime.callFunctionOn') {
          if (typeof params?.functionDeclaration === 'string' && params.functionDeclaration.includes('aria-labelledby')) {
            labelDeclaration = params.functionDeclaration
            return { result: { type: 'string', value: '' } }
          }
          if (typeof params?.functionDeclaration === 'string' && params.functionDeclaration.includes("closest('form')")) {
            factsDeclaration = params.functionDeclaration
          }
          return { result: { value: coreFacts } }
        }
        return {}
      })
      return { wc, labelDeclaration: () => labelDeclaration, factsDeclaration: () => factsDeclaration }
    }

    it('the label probe reads the value of button-type inputs and the alt of image inputs (DEFECT-02)', async () => {
      const { wc, labelDeclaration } = captureInspectProbes()
      const cdp = new BrowserCDP(wc as any)
      await cdp.inspectAction(['key', 'Enter'])
      const win = new Window()
      win.document.body.innerHTML = [
        '<input id="save" type="submit" value="保存">',
        '<input id="order" type="button" value="Submit order">',
        '<input id="logo" type="image" alt="登录">',
        '<input id="named" type="submit" value="保存" aria-label="自定义名称">',
        '<button id="plain" type="button">保存</button>',
      ].join('')
      const probe = evalProbe(labelDeclaration(), win)
      const q = (id: string): any => win.document.querySelector('#' + id)
      expect(probe.call(q('save'))).toBe('保存')
      expect(probe.call(q('order'))).toBe('Submit order')
      expect(probe.call(q('logo'))).toBe('登录')
      // aria-label still wins over the new value branch.
      expect(probe.call(q('named'))).toBe('自定义名称')
      // A real <button> keeps its existing probe result — the value branch is
      // INPUT-only (its label already reaches facts.name through innerText).
      expect(probe.call(q('plain'))).toBe('')
    })

    it('the button-input label probe reports the dirty value — the currently shown label', async () => {
      const { wc, labelDeclaration } = captureInspectProbes()
      const cdp = new BrowserCDP(wc as any)
      await cdp.inspectAction(['key', 'Enter'])
      const win = new Window()
      win.document.body.innerHTML = '<input id="save" type="reset" value="保存">'
      const probe = evalProbe(labelDeclaration(), win)
      const dirty: any = win.document.querySelector('#save')
      dirty.value = '脏值'
      expect(probe.call(dirty)).toBe('脏值')
    })

    it('actionPointMatches resolves the hit without the user-agent shadow tree (OBS-01a)', async () => {
      let nodeForLocation: any
      let matchDeclaration = ''
      const wc = createMockWebContents(async (method, params) => {
        if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { pageX: 3, pageY: 0 } }
        if (method === 'DOM.getNodeForLocation') { nodeForLocation = params; return { backendNodeId: 42 } }
        if (method === 'DOM.resolveNode') return { object: { objectId: params?.backendNodeId === 42 ? 'obj-hit' : 'obj-target' } }
        if (method === 'Runtime.callFunctionOn') {
          matchDeclaration = params.functionDeclaration
          return { result: { value: true } }
        }
        return {}
      })
      const cdp = new BrowserCDP(wc as any)

      await expect(cdp.actionPointMatches('7', 10, 20)).resolves.toBe(true)

      expect(nodeForLocation.includeUserAgentShadowDOM).toBe(false)
      expect(nodeForLocation.x).toBe(13)
      expect(nodeForLocation.y).toBe(20)
      // The comparison itself stays `this===hit||this.contains(hit)` — the fix
      // is the resolution, not a looser match.
      expect(matchDeclaration).toContain('this===hit||this.contains(hit)')
    })

    it('the landing match counts a shadow DOM root hit as NOT contained — why the flag must stay false', async () => {
      let matchDeclaration = ''
      const wc = createMockWebContents(async (method, params) => {
        if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { pageX: 0, pageY: 0 } }
        if (method === 'DOM.getNodeForLocation') return { backendNodeId: 42 }
        if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-' + params?.backendNodeId } }
        if (method === 'Runtime.callFunctionOn') {
          matchDeclaration = params.functionDeclaration
          return { result: { value: true } }
        }
        return {}
      })
      const cdp = new BrowserCDP(wc as any)
      await cdp.actionPointMatches('7', 1, 2)

      const win = new Window()
      win.document.body.innerHTML = '<input id="save" type="submit"><button id="other">x</button>'
      const match = evalProbe(matchDeclaration, win) as (this: any, hit: any) => boolean
      const save = win.document.querySelector('#save')!
      const other = win.document.querySelector('#other')!
      // Hit resolves to the target itself → authorized click proceeds.
      expect(match.call(save, save)).toBe(true)
      // Hit resolves to a different element → still refused.
      expect(match.call(save, other)).toBe(false)
      // A hit INSIDE the target's shadow root is not contained — the exact
      // refusal mode Chromium produced for form controls before the flag
      // change (Node.contains does not cross the shadow boundary).
      const shadow = (save as any).attachShadow({ mode: 'open' })
      const inner = win.document.createElement('span')
      shadow.appendChild(inner)
      expect(match.call(save, inner)).toBe(false)
    })

    it('inspectAction reports the inForm fact: nested, outside and form="id" associated', async () => {
      // The real facts probe runs against happy-dom elements: a button
      // nested in a form and one associated via form="id" are IN a form;
      // a plain button outside any form is not.
      const { wc, factsDeclaration } = captureInspectProbes()
      const cdp = new BrowserCDP(wc as any)
      await cdp.inspectAction(['key', 'Enter'])
      const win = new Window()
      win.document.body.innerHTML = [
        '<form id="f1"><button id="inside" type="submit">提交</button></form>',
        '<button id="outside" type="submit">×</button>',
        '<button id="associated" type="submit" form="f1">×</button>',
      ].join('')
      const facts = evalProbe(factsDeclaration(), win)
      const q = (id: string): any => win.document.querySelector('#' + id)
      expect(facts.call(q('inside'))).toMatchObject({ inForm: true })
      expect(facts.call(q('outside'))).toMatchObject({ inForm: false })
      expect(facts.call(q('associated'))).toMatchObject({ inForm: true })
    })

    it('button-input value/alt precede placeholder and title, and the gate is localName', async () => {
      // Accessibility-name order: a button-type input DISPLAYS its value, so
      // placeholder/title attributes must not outrank it on the card.
      const { wc, labelDeclaration } = captureInspectProbes()
      const cdp = new BrowserCDP(wc as any)
      await cdp.inspectAction(['key', 'Enter'])
      const win = new Window()
      win.document.body.innerHTML = [
        '<input id="mixed" type="submit" value="保存" placeholder="搜索" title="查看">',
        '<input id="img" type="image" alt="登录" title="查看">',
        '<input id="upper" type="SUBMIT" value="保存">',
        '<button id="plain" value="表单值">可见文字</button>',
        '<button id="typed" type="submit" value="表单值">可见文字</button>',
      ].join('')
      const probe = evalProbe(labelDeclaration(), win)
      const q = (id: string): any => win.document.querySelector('#' + id)
      expect(probe.call(q('mixed'))).toBe('保存')
      expect(probe.call(q('img'))).toBe('登录')
      // The type attribute is read case-insensitively ( XHTML too).
      expect(probe.call(q('upper'))).toBe('保存')
      // A <button> keeps its probe result — its label reaches facts.name
      // through innerText and its value attribute is invisible fallback
      // text; this pins the input-only gate.
      expect(probe.call(q('plain'))).toBe('')
      expect(probe.call(q('typed'))).toBe('')
      // Pin the localName gate itself with stub `this` objects: happy-dom
      // uppercases tagName even in XML documents, so DOM elements alone
      // cannot separate a tagName gate from a localName gate. The XML stub
      // (tagName lowercase 'input') must still pass; the button stub must
      // never leak its value attribute.
      const stub = (overrides: Record<string, unknown>) => ({
        nodeType: 1,
        getAttribute: (attr: string) => (attr === 'type' ? 'submit' : null),
        value: '保存',
        alt: '',
        ...overrides,
      }) as any
      // HTML input: tagName uppercase, localName lowercase → value branch.
      expect(probe.call(stub({ localName: 'input', tagName: 'INPUT' }))).toBe('保存')
      // XML input: tagName keeps document case (lowercase) — the gate must
      // still match via localName.
      expect(probe.call(stub({ localName: 'input', tagName: 'input' }))).toBe('保存')
      // A button never leaks its value attribute, whatever tagName claims.
      expect(probe.call(stub({ localName: 'button', tagName: 'input', value: '表单值' }))).toBe('')
    })

    it('POO-404 rule 01 (review P2-2): an icon-only button is named from its svg title, svg aria-label or img alt', async () => {
      // The three icon-button shapes: <button><svg><title>删除</title></svg>…,
      // <button><svg aria-label="清空">… and <button><img alt="移除">. The
      // label probe must return the subtree name so the word lists (删除 →
      // destructive) and the authorization model's targetText see it.
      const { wc, labelDeclaration } = captureInspectProbes()
      const cdp = new BrowserCDP(wc as any)
      await cdp.inspectAction(['key', 'Enter'])
      const win = new Window()
      win.document.body.innerHTML = [
        '<button id="svg-title"><svg viewBox="0 0 24 24"><title>删除</title><use href="#trash"></use></svg></button>',
        '<button id="svg-label"><svg aria-label="清空" viewBox="0 0 24 24"></svg></button>',
        '<button id="img-alt"><img src="/i/trash.png" alt="移除"></button>',
        // Direct text wins over the subtree fallback: a button with visible
        // text keeps the existing probe result (its label reaches facts.name
        // through innerText — the plain-button pin).
        '<button id="with-text"><svg><title>删除</title></svg>展开</button>',
        '<button id="empty">仅文字为空</button>',
      ].join('')
      const probe = evalProbe(labelDeclaration(), win)
      const q = (id: string): any => win.document.querySelector('#' + id)
      expect(probe.call(q('svg-title'))).toBe('删除')
      expect(probe.call(q('svg-label'))).toBe('清空')
      expect(probe.call(q('img-alt'))).toBe('移除')
      expect(probe.call(q('with-text'))).toBe('')
      expect(probe.call(q('empty'))).toBe('')
    })

    /** Shared mock for the two-stage landing hit: DOM.getNodeForLocation
     *  answers from a queue of backendNodeIds, DOM.resolveNode maps
     *  backendNodeId→objectId, and Runtime.callFunctionOn runs the REAL
     *  shipped comparison against happy-dom elements via objectId→element. */
    function createTwoStageHitMock(byObjectId: Record<string, any>, nodeToObject: Record<number, string>, backends: number[]) {
      const hitLookups: any[] = []
      const declarations: string[] = []
      const win = new Window()
      const queue = [...backends]
      const wc = createMockWebContents(async (method, params) => {
        if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { pageX: 0, pageY: 0 } }
        if (method === 'DOM.getNodeForLocation') { hitLookups.push(params); return { backendNodeId: queue.shift() } }
        if (method === 'DOM.resolveNode') return { object: { objectId: nodeToObject[params?.backendNodeId] } }
        if (method === 'Runtime.callFunctionOn') {
          declarations.push(params.functionDeclaration)
          const match = evalProbe(params.functionDeclaration, win) as (this: any, hit: any) => boolean
          return { result: { value: match.call(byObjectId[params.objectId], byObjectId[params.arguments[0].objectId]) } }
        }
        return {}
      })
      return { wc, hitLookups: () => hitLookups, declarations: () => declarations }
    }

    it('a hit resolved back to the UA-shadow host matches after ONE non-shadow lookup', async () => {
      // Target = the form control. Backend node 42 is a node inside the
      // control's UA shadow that resolves back to the host — the SAME
      // element — so the first (shadow-free) stage matches and no second
      // lookup happens.
      const win = new Window()
      win.document.body.innerHTML = '<input id="save" type="submit"><button id="other">x</button>'
      const save: any = win.document.querySelector('#save')
      const other = win.document.querySelector('#other')
      const { wc, hitLookups, declarations } = createTwoStageHitMock(
        { 'obj-target': save, 'obj-hit': save, 'obj-other': other },
        { 7: 'obj-target', 42: 'obj-hit' },
        [42],
      )
      const cdp = new BrowserCDP(wc as any)
      await expect(cdp.actionPointMatches('7', 10, 20)).resolves.toBe(true)
      expect(hitLookups()).toHaveLength(1)
      expect(hitLookups()[0].includeUserAgentShadowDOM).toBe(false)
      expect(declarations()).toHaveLength(1)
    })

    it('a target inside a UA shadow tree matches on the second lookup, into the shadow tree', async () => {
      // Stage 1 (flag false): the hit resolves to the <video> HOST — not the
      // target play button inside the UA shadow → refused. Stage 2 (flag
      // true): the hit resolves to the target itself → allowed. Both stages
      // must run the IDENTICAL comparison function.
      const win = new Window()
      win.document.body.innerHTML = '<video id="player" controls></video><button id="other">x</button>'
      const player: any = win.document.querySelector('#player')
      const other = win.document.querySelector('#other')
      const shadow = player.attachShadow({ mode: 'open' })
      const playButton = win.document.createElement('button')
      shadow.appendChild(playButton)
      const { wc, hitLookups, declarations } = createTwoStageHitMock(
        { 'obj-target': playButton, 'obj-host': player, 'obj-play': playButton, 'obj-other': other },
        { 7: 'obj-target', 99: 'obj-host', 42: 'obj-play' },
        [99, 42],
      )
      const cdp = new BrowserCDP(wc as any)
      await expect(cdp.actionPointMatches('7', 1, 2)).resolves.toBe(true)
      expect(hitLookups()).toHaveLength(2)
      expect(hitLookups().map((p: any) => p.includeUserAgentShadowDOM)).toEqual([false, true])
      expect(declarations()).toHaveLength(2)
      expect(declarations()[0]).toBe(declarations()[1])
      expect(declarations()[0]).toContain('this===hit||this.contains(hit)')
    })

    it('an unrelated element in both stages stays refused', async () => {
      const win = new Window()
      win.document.body.innerHTML = '<input id="save" type="submit"><button id="other">x</button>'
      const save: any = win.document.querySelector('#save')
      const other = win.document.querySelector('#other')
      const { wc, hitLookups } = createTwoStageHitMock(
        { 'obj-target': save, 'obj-other': other },
        { 7: 'obj-target', 99: 'obj-other', 98: 'obj-other' },
        [99, 98],
      )
      const cdp = new BrowserCDP(wc as any)
      await expect(cdp.actionPointMatches('7', 1, 2)).resolves.toBe(false)
      expect(hitLookups()).toHaveLength(2)
      expect(hitLookups().map((p: any) => p.includeUserAgentShadowDOM)).toEqual([false, true])
    })

    it('a hit on a descendant of the target matches in the first non-shadow stage', async () => {
      const win = new Window()
      win.document.body.innerHTML = '<div id="card"><span id="inner">x</span><button id="elsewhere">y</button></div>'
      const card: any = win.document.querySelector('#card')
      const inner = win.document.querySelector('#inner')
      const elsewhere = win.document.querySelector('#elsewhere')
      const { wc, hitLookups } = createTwoStageHitMock(
        { 'obj-target': card, 'obj-inner': inner, 'obj-elsewhere': elsewhere },
        { 7: 'obj-target', 55: 'obj-inner' },
        [55],
      )
      const cdp = new BrowserCDP(wc as any)
      await expect(cdp.actionPointMatches('7', 5, 5)).resolves.toBe(true)
      expect(hitLookups()).toHaveLength(1)
      expect(hitLookups()[0].includeUserAgentShadowDOM).toBe(false)
    })
  })

  describe('POO-477 classification clue probes (spec §5)', () => {
    /** The clue probe ships as a functionDeclaration string through
     *  Runtime.callFunctionOn. These helpers capture the REAL shipped string
     *  from the CDP mock and execute it against happy-dom elements — the
     *  tests exercise the actual probe source, not a copy. */
    function captureClueProbe() {
      let clueDeclaration = ''
      let clueArguments: unknown[] = []
      const coreFacts = {
        connected: true, frameUrl: '', tag: 'button', role: '', name: '', href: '',
        inputType: '', formText: '', fields: {}, incomplete: false, hasInlineMutation: false,
      }
      const wc = createMockWebContents(async (method, params) => {
        if (method === 'Page.getFrameTree') {
          return { frameTree: { frame: { url: 'http://127.0.0.1:3000/app', id: 'frame-1', loaderId: 'load-1' } } }
        }
        if (method === 'Runtime.evaluate') {
          if (params?.expression === 'document.activeElement || document.body') return { result: { type: 'object', objectId: 'obj-target' } }
          if (params?.expression === 'document.title') return { result: { type: 'string', value: 'T' } }
          return {}
        }
        if (method === 'DOM.describeNode') return { node: { backendNodeId: 7 } }
        // The delegated-listener detection (fill/type/paste/select commands)
        // walks ancestor objectIds — answer empty so the flow proceeds.
        if (method === 'Runtime.getProperties') return { result: [] }
        if (method === 'DOMDebugger.getEventListeners') return { listeners: [] }
        if (method === 'Runtime.callFunctionOn') {
          if (typeof params?.functionDeclaration === 'string' && params.functionDeclaration.includes('isCredentialTarget')) {
            clueDeclaration = params.functionDeclaration
            clueArguments = (params.arguments ?? []).map((a: any) => a.value)
            return { result: { value: { isCredentialTarget: false, iconClueText: '', containerText: '', regionText: '' } } }
          }
          return { result: { value: coreFacts } }
        }
        return {}
      })
      return { wc, clueDeclaration: () => clueDeclaration, clueArguments: () => clueArguments }
    }

    /** Runs the shipped clue probe against a happy-dom element (`this`),
     *  with the happy document injected as the closure `document`. */
    const evalClueProbe = (declaration: string, win: any) =>
      new Function('document', 'return (' + declaration + ')')(win.document) as (...args: unknown[]) => unknown

    it('credential detection: password type, autofill tokens, credential words, label text, card-number wording', async () => {
      const { wc, clueDeclaration } = captureClueProbe()
      const cdp = new BrowserCDP(wc as any)
      await cdp.inspectAction(['fill', 'value'])
      const win = new Window()
      win.document.body.innerHTML = [
        '<input id="password" type="password">',
        '<input id="otp" autocomplete="one-time-code">',
        '<input id="cc" autocomplete="cc-number">',
        '<input id="named" placeholder="请输入验证码">',
        '<input id="named-en" aria-label="Card number">',
        // Review P1-3①: <label> text joins the identity — label[for] and the
        // wrapping label. The field name itself stays clean.
        '<label for="code-field">验证码</label><input id="code-field" name="code">',
        '<label><span>银行卡号</span><input id="bank-no" type="text"></label>',
        '<label for="login-pw">登录密码</label><input id="login-pw" type="text">',
        // Review P1-3②: loosened English card-number wording — separator and
        // case insensitive (cardNumber, Card no., card-no…). Third-round
        // review P3-1 adds the cc-num variant (ccnum) and Credit/Debit card
        // annotations, plus grouped 16-19 digit values (spaces stripped).
        '<input id="cardnum" name="cardNumber">',
        '<input id="cardno-ph" placeholder="Card no.">',
        '<input id="card-dash" name="card-number">',
        '<input id="ccnum" name="ccnum">',
        '<label for="credit-label">Credit Card</label><input id="credit-label" name="card">',
        '<input id="debit-ph" placeholder="Debit card">',
        '<input id="digits" inputmode="numeric" name="member-card" value="6222021234567890">',
        '<input id="digits-spaced" inputmode="numeric" name="member-card" value="4111 1111 1111 1111">',
        // Fourth-round review P3: hyphen-grouped spellings hit too (hyphens
        // stripped after whitespace before the 16-19 digit match).
        '<input id="digits-hyphen" inputmode="numeric" name="member-card" value="4111-1111-1111-1111">',
        '<input id="digits-short" inputmode="numeric" name="member-card" value="12345">',
        '<input id="digits-noname" inputmode="numeric" value="6222021234567890">',
        // Fourth-round review P3: the cardHOLDER field is not a credential —
        // the Credit/Debit card annotation gets a (?!\…holder) guard ("Credit
        // cardholder" names the cardholder, not the card number).
        '<input id="holder-credit" placeholder="Credit cardholder">',
        '<label for="holder-for">Credit Card Holder</label><input id="holder-for" name="fullname">',
        '<input id="holder-plain" name="cardholder">',
        '<textarea id="note" placeholder="备注"></textarea>',
        '<input id="plain" placeholder="搜索关键词">',
      ].join('')
      const probe = evalClueProbe(clueDeclaration(), win)
      const q = (id: string): any => win.document.querySelector('#' + id)
      // Probe arguments: (verb, targetLabelText) — the delegated-listener flag
      // is gone (review P1-4: it no longer triggers container text).
      expect(probe.call(q('password'), 'fill', '')).toMatchObject({ isCredentialTarget: true })
      expect(probe.call(q('otp'), 'fill', '')).toMatchObject({ isCredentialTarget: true })
      expect(probe.call(q('cc'), 'fill', '')).toMatchObject({ isCredentialTarget: true })
      expect(probe.call(q('named'), 'fill', '')).toMatchObject({ isCredentialTarget: true })
      expect(probe.call(q('named-en'), 'fill', '')).toMatchObject({ isCredentialTarget: true })
      // label[for] and the wrapping label carry the credential words in.
      expect(probe.call(q('code-field'), 'fill', '')).toMatchObject({ isCredentialTarget: true })
      expect(probe.call(q('bank-no'), 'fill', '')).toMatchObject({ isCredentialTarget: true })
      expect(probe.call(q('login-pw'), 'fill', '')).toMatchObject({ isCredentialTarget: true })
      // Loosened card wording: name/placeholder spellings all hit.
      expect(probe.call(q('cardnum'), 'fill', '')).toMatchObject({ isCredentialTarget: true })
      expect(probe.call(q('cardno-ph'), 'fill', '')).toMatchObject({ isCredentialTarget: true })
      expect(probe.call(q('card-dash'), 'fill', '')).toMatchObject({ isCredentialTarget: true })
      // P3-1: the cc-num variant and Credit/Debit card annotations hit.
      expect(probe.call(q('ccnum'), 'fill', '')).toMatchObject({ isCredentialTarget: true })
      expect(probe.call(q('credit-label'), 'fill', '')).toMatchObject({ isCredentialTarget: true })
      expect(probe.call(q('debit-ph'), 'fill', '')).toMatchObject({ isCredentialTarget: true })
      // 16-19 consecutive digits + card-named numeric field → credential.
      expect(probe.call(q('digits'), 'fill', '')).toMatchObject({ isCredentialTarget: true })
      // P3-1: grouped digit spellings hit too (spaces stripped before the
      // 16-19 digit match).
      expect(probe.call(q('digits-spaced'), 'fill', '')).toMatchObject({ isCredentialTarget: true })
      // Fourth-round P3: hyphen-grouped spellings hit as well (hyphens
      // stripped after whitespace).
      expect(probe.call(q('digits-hyphen'), 'fill', '')).toMatchObject({ isCredentialTarget: true })
      // Fourth-round P3: the cardholder field is NOT a credential — the
      // Credit/Debit card annotation no longer swallows "Credit cardholder"
      // (number qualifiers still require number/no/num/#, so only this
      // annotation branch needed the holder guard).
      expect(probe.call(q('holder-credit'), 'fill', '')).toMatchObject({ isCredentialTarget: false })
      expect(probe.call(q('holder-for'), 'fill', '')).toMatchObject({ isCredentialTarget: false })
      expect(probe.call(q('holder-plain'), 'fill', '')).toMatchObject({ isCredentialTarget: false })
      // Too short → not the digits arm; the card qualifier wording does not
      // hit 'member-card' either (no number/no/# qualifier).
      expect(probe.call(q('digits-short'), 'fill', '')).toMatchObject({ isCredentialTarget: false })
      // 16 digits but no 卡/card naming → not the digits arm.
      expect(probe.call(q('digits-noname'), 'fill', '')).toMatchObject({ isCredentialTarget: false })
      expect(probe.call(q('note'), 'fill', '')).toMatchObject({ isCredentialTarget: false })
      expect(probe.call(q('plain'), 'fill', '')).toMatchObject({ isCredentialTarget: false })
    })

    it('icon clues: class names, data-icon / icon-* attributes and svg-use hrefs join the text, bounded to 500', async () => {
      const { wc, clueDeclaration } = captureClueProbe()
      const cdp = new BrowserCDP(wc as any)
      await cdp.inspectAction(['click', 'target'])
      const win = new Window()
      win.document.body.innerHTML = [
        '<button id="trash" class="trash icon-btn"></button>',
        '<button id="attr" data-icon="delete-forever"></button>',
        '<svg id="svg" class="svg-icon"><use href="#trash-symbol"></use></svg>',
        '<button id="clean" class="primary rounded">下一步</button>',
        `<button id="huge" class="${'F'.repeat(600)}"></button>`,
      ].join('')
      const probe = evalClueProbe(clueDeclaration(), win)
      const q = (id: string): any => win.document.querySelector('#' + id)
      expect(probe.call(q('trash'), 'click', '')).toMatchObject({ iconClueText: 'trash icon-btn' })
      expect(probe.call(q('attr'), 'click', '')).toMatchObject({ iconClueText: 'delete-forever' })
      expect(probe.call(q('svg'), 'click', '')).toMatchObject({ iconClueText: 'svg-icon #trash-symbol' })
      expect(probe.call(q('clean'), 'click', '')).toMatchObject({ iconClueText: 'primary rounded' })
      const huge = probe.call(q('huge'), 'click', '') as { iconClueText: string }
      expect(huge.iconClueText).toHaveLength(500)
    })

    it('containerText: ONLY a word-boundary confirm button reads its dialog (the onsubmit form branch is gone)', async () => {
      const { wc, clueDeclaration } = captureClueProbe()
      const cdp = new BrowserCDP(wc as any)
      await cdp.inspectAction(['click', 'target'])
      const win = new Window()
      win.document.body.innerHTML = [
        '<div role="dialog"><p>删除此账户后数据不可恢复</p><button id="ok" class="confirm">确定</button></div>',
        '<button id="orphan-ok">确认</button>',
        // P2-1: `ok` inside a word (Book now / Cookie settings) is NOT a
        // confirm-type hit — the match needs the word boundary.
        '<div role="dialog" id="book-dialog"><p>预订房间</p><button id="book">Book now</button></div>',
        // Third-round review P1-B: the inline-onsubmit form-text branch was
        // REMOVED — onsubmit fires on submit, not while typing, and the branch
        // dyed clicks and ANY target inside the form (traditional sites got
        // the same mis-ask the React narrowing fixed).
        '<form id="payform" onsubmit="return false"><p>订单金额 100 元 支付</p><input id="amount" value="">'
        + '<button id="go" type="submit">提交订单</button><a id="back-cart">返回购物车</a></form>',
        // Delegated listeners (React) without onsubmit: no container text.
        '<form id="reactform"><p>结算 提交订单</p><input id="amount2"></form>',
        '<div id="wrap">自动保存备注内容<input id="autosave" onchange="save()"></div>',
      ].join('')
      const probe = evalClueProbe(clueDeclaration(), win)
      const q = (id: string): any => win.document.querySelector('#' + id)
      // ④ confirm-type button (label text carries 确定/确认, word-boundary for
      // ok/confirm) → dialog text (the dialog's innerText includes the
      // button's own label).
      expect(probe.call(q('ok'), 'click', '确定')).toMatchObject({ containerText: '删除此账户后数据不可恢复确定' })
      // The confirm-type button OUTSIDE a dialog reads '' (only dialog text counts).
      expect(probe.call(q('orphan-ok'), 'click', '确认')).toMatchObject({ containerText: '' })
      // P2-1: `ok` embedded in a word no longer reads as confirm-type.
      expect(probe.call(q('book'), 'click', 'Book now')).toMatchObject({ containerText: '' })
      // P1-B: an onsubmit form's text NO LONGER dyes anything — not the
      // submit button click, not a field fill, not an unrelated link inside
      // the same form (「支付」 in the form text must not pop a funds card).
      expect(probe.call(q('go'), 'click', '提交订单')).toMatchObject({ containerText: '' })
      expect(probe.call(q('amount'), 'fill', '金额')).toMatchObject({ containerText: '' })
      expect(probe.call(q('back-cart'), 'click', '返回购物车')).toMatchObject({ containerText: '' })
      // A form WITHOUT onsubmit (React-style delegated listeners) never dyed
      // the container text either — the checkout-address mis-ask stays gone.
      expect(probe.call(q('amount2'), 'fill', '地址')).toMatchObject({ containerText: '' })
      // An inline-mutation input outside any form → '' (no dialog).
      expect(probe.call(q('autosave'), 'fill', '备注')).toMatchObject({ containerText: '' })
    })

    it('regionText: own text + the submit controls of the nearest form/dialog (P1-C); links and non-submit buttons stay out', async () => {
      const { wc, clueDeclaration } = captureClueProbe()
      const cdp = new BrowserCDP(wc as any)
      await cdp.inspectAction(['key', 'Enter'])
      const win = new Window()
      win.document.body.innerHTML = [
        // Chat composer: placeholder alone was all the old probe saw — with
        // the form's 「发送」 submit button joining, Enter recognizes outbound.
        '<form id="chat"><textarea id="msg" placeholder="输入消息"></textarea>'
        + '<button id="send" type="submit">发送</button>'
        // A plain link and an explicit non-submit button never join.
        + '<a id="draft-link">删除草稿</a><button id="draft-btn" type="button">删除草稿</button>'
        + '<input id="publish-go" type="submit" value="发布"></form>',
        // Rich-text editor + toolbar send button under ONE dialog (role=button
        // submit-class control).
        '<div role="dialog" id="composer-dialog"><div id="editor" contenteditable="true"></div>'
        + '<span id="toolbar-send" role="button">发送</span></div>',
        // No form/dialog around the editable → no submit labels at all.
        '<div id="clean-chat"><p>删除草稿</p><textarea id="bare"></textarea></div>',
        '<button id="elsewhere">打开详情</button>',
      ].join('')
      const probe = evalClueProbe(clueDeclaration(), win)
      const q = (id: string): any => win.document.querySelector('#' + id)
      const focused = q('msg') as any
      focused.focus()
      expect(win.document.activeElement === focused || win.document.activeElement === win.document.body).toBe(true)
      const keyed = probe.call(focused, 'key', '', false) as { regionText: string }
      // If happy-dom keeps focus on body the probe reads '' — the REAL page
      // world always reports the focused element; assert at least no throw
      // and, when focus sticks, the region carries own text + submit labels.
      if (win.document.activeElement === focused) {
        expect(keyed.regionText).toContain('输入消息')
        // P1-C: the form's submit buttons join — the chat 「发送」 and the
        // input[type=submit] value both dye the region (Enter → outbound).
        expect(keyed.regionText).toContain('发送')
        expect(keyed.regionText).toContain('发布')
        // Plain links and explicit non-submit buttons NEVER join.
        expect(keyed.regionText).not.toContain('删除草稿')
      }
      // Rich-text editor inside the dialog: the toolbar's [role=button] send
      // control joins the (empty) own text → outbound words present.
      const editor = q('editor') as any
      editor.focus()
      if (win.document.activeElement === editor) {
        const editorKeyed = probe.call(editor, 'key', '', false) as { regionText: string }
        expect(editorKeyed.regionText).toContain('发送')
      }
      // A bare editable with NO enclosing form/dialog reads '' even next to a
      // 删除草稿 paragraph — the误染 regression stays closed.
      const bare = q('bare') as any
      bare.focus()
      if (win.document.activeElement === bare) {
        const bareKeyed = probe.call(bare, 'key', '', false) as { regionText: string }
        expect(bareKeyed.regionText).toBe('')
      }
      // A non-key verb never carries region text.
      expect(probe.call(q('elsewhere'), 'click', '', false)).toMatchObject({ regionText: '' })
    })

    it('regionText fourth round: submit labels LEAD (long draft keeps 发送), own text capped at 120; a/input role=button destructive controls stay out; explicit submit priority', async () => {
      const { wc, clueDeclaration } = captureClueProbe()
      const cdp = new BrowserCDP(wc as any)
      await cdp.inspectAction(['key', 'Enter'])
      const win = new Window()
      win.document.body.innerHTML = [
        // ~480-char draft: own-text-first squeezed 「发送」 out of the 300-char
        // window and Enter missed the outbound card. Submit labels now lead.
        '<form id="long-chat"><textarea id="long-msg" placeholder="输入消息"></textarea>'
        + '<button id="long-send" type="submit">发送</button></form>',
        // NO explicit submit control in the form → role=button fallback runs.
        // The fallback excludes links AND non-submit inputs: 删除草稿 stays out
        // in BOTH its <a role=button> and <input type=button role=button>
        // forms, while the [role=button] 发送 span still joins.
        '<form id="role-form"><textarea id="role-msg" placeholder="输入消息"></textarea>'
        + '<a id="draft-a" role="button">删除草稿</a>'
        + '<input id="draft-input" type="button" role="button" value="删除草稿">'
        + '<span id="role-send" role="button">发送</span></form>',
        // Explicit submit priority: with a real submit button present the
        // role=button control does NOT join even when it carries an outbound
        // -looking label.
        '<form id="mixed"><textarea id="mixed-msg" placeholder="输入消息"></textarea>'
        + '<button id="mixed-send" type="submit">发送</button>'
        + '<span id="mixed-destroy" role="button">清空全部</span></form>',
      ].join('')
      const probe = evalClueProbe(clueDeclaration(), win)
      const q = (id: string): any => win.document.querySelector('#' + id)
      const long = q('long-msg') as any
      long.value = '草'.repeat(480)
      long.focus()
      if (win.document.activeElement === long) {
        const keyed = probe.call(long, 'key', '', false) as { regionText: string }
        // The submit label LEADS — 「发送」 survives the 300-char window even
        // with a 480-char draft (Enter → outbound card no longer missed).
        expect(keyed.regionText.startsWith('发送')).toBe(true)
        expect(keyed.regionText).toContain('发送')
        // The own text is capped at 120 separately: 121 consecutive draft
        // characters can never appear, and the whole region still fits.
        expect(keyed.regionText).not.toContain('草'.repeat(121))
        expect(keyed.regionText.length).toBeLessThanOrEqual(300)
      }
      const roleMsg = q('role-msg') as any
      roleMsg.focus()
      if (win.document.activeElement === roleMsg) {
        const keyed = probe.call(roleMsg, 'key', '', false) as { regionText: string }
        // Fallback (no explicit submit control): the role=button 发送 span
        // joins, but 删除草稿 stays out in both its <a role=button> and
        // <input type=button role=button> forms.
        expect(keyed.regionText).toContain('发送')
        expect(keyed.regionText).not.toContain('删除草稿')
      }
      const mixedMsg = q('mixed-msg') as any
      mixedMsg.focus()
      if (win.document.activeElement === mixedMsg) {
        const keyed = probe.call(mixedMsg, 'key', '', false) as { regionText: string }
        // Explicit submit controls take priority: only the real submit button
        // joins; the role=button 「清空全部」 control does not dye the region.
        expect(keyed.regionText).toContain('发送')
        expect(keyed.regionText).not.toContain('清空全部')
      }
    })

    it('regionText fallback round also excludes an explicit <button type="button" role="button"> (POO-477 final review P3-1)', async () => {
      const { wc, clueDeclaration } = captureClueProbe()
      const cdp = new BrowserCDP(wc as any)
      await cdp.inspectAction(['key', 'Enter'])
      const win = new Window()
      win.document.body.innerHTML = [
        // No explicit submit control → the role=button fallback runs. The
        // only role=button control is a BUTTON element with an EXPLICIT
        // type="button" — non-submit by declaration, yet its 删除 label dyed
        // the region and Enter asked a deletion card the explicit round
        // would never have asked. A role=button span without the explicit
        // type still joins (submit-class default unchanged).
        '<form id="p31-form"><textarea id="p31-msg" placeholder="输入消息"></textarea>'
        + '<button id="p31-draft" type="button" role="button">删除草稿</button>'
        + '<span id="p31-send" role="button">发送</span></form>',
        // Contrast: a default-typed <button role="button"> (submit-class by
        // HTML default) keeps joining the fallback labels.
        '<form id="p31-default"><textarea id="p31-msg2" placeholder="输入消息"></textarea>'
        + '<button id="p31-submit" role="button">发送</button></form>',
      ].join('')
      const probe = evalClueProbe(clueDeclaration(), win)
      const q = (id: string): any => win.document.querySelector('#' + id)
      const focused = q('p31-msg') as any
      focused.focus()
      if (win.document.activeElement === focused) {
        const keyed = probe.call(focused, 'key', '', false) as { regionText: string }
        expect(keyed.regionText).toContain('发送')
        expect(keyed.regionText).not.toContain('删除草稿')
      }
      const defaultMsg = q('p31-msg2') as any
      defaultMsg.focus()
      if (win.document.activeElement === defaultMsg) {
        const keyed = probe.call(defaultMsg, 'key', '', false) as { regionText: string }
        expect(keyed.regionText).toContain('发送')
      }
    })

    it('regionText fallback round also excludes an explicit <button type="reset" role="button"> (关卡前小修: same口径 as the explicit round)', async () => {
      const { wc, clueDeclaration } = captureClueProbe()
      const cdp = new BrowserCDP(wc as any)
      await cdp.inspectAction(['key', 'Enter'])
      const win = new Window()
      win.document.body.innerHTML = [
        // No explicit submit control → the role=button fallback runs (the
        // reset button is a BUTTON but the explicit round already skips
        // type=reset). Reset clears a form, it never submits — without the
        // fallback-round skip its 清空 label dyed the key region and Enter
        // asked a deletion card the explicit round would never have asked.
        '<form id="reset-form"><textarea id="reset-msg" placeholder="输入消息"></textarea>'
        + '<button id="reset-clear" type="reset" role="button">清空全部</button>'
        + '<span id="reset-send" role="button">发送</span></form>',
      ].join('')
      const probe = evalClueProbe(clueDeclaration(), win)
      const focused = win.document.querySelector('#reset-msg') as any
      focused.focus()
      if (win.document.activeElement === focused) {
        const keyed = probe.call(focused, 'key', '', false) as { regionText: string }
        expect(keyed.regionText).toContain('发送')
        expect(keyed.regionText).not.toContain('清空全部')
      }
    })

    it('inspectAction attaches only meaningful clue keys and tolerates a failing probe', async () => {
      // Default route: the clue probe answer carries no meaningful value —
      // the display block stays lean (pageTitle/targetLabel only).
      const captured = captureClueProbe()
      const cdp = new BrowserCDP(captured.wc as any)
      const facts = await cdp.inspectAction(['key', 'Enter'])
      expect(facts.display).toEqual({ pageTitle: 'T', targetLabel: '' })
      // The probe received the verb, the label/name text and the inline flag.
      expect(captured.clueArguments()[0]).toBe('key')
      // A transport failure in the clue probe must not fail the inspection.
      let failClue = false
      const wc2 = createMockWebContents(async (method, params) => {
        if (method === 'Page.getFrameTree') {
          return { frameTree: { frame: { url: 'http://127.0.0.1:3000/app', id: 'frame-1', loaderId: 'load-1' } } }
        }
        if (method === 'Runtime.evaluate') {
          if (params?.expression === 'document.activeElement || document.body') return { result: { type: 'object', objectId: 'obj-target' } }
          if (params?.expression === 'document.title') return { result: { type: 'string', value: 'T' } }
          return {}
        }
        if (method === 'DOM.describeNode') return { node: { backendNodeId: 7 } }
        if (method === 'Runtime.callFunctionOn') {
          if (typeof params?.functionDeclaration === 'string' && params.functionDeclaration.includes('isCredentialTarget')) {
            if (failClue) throw new Error('Debugger is not attached to this target')
            return { result: { value: { isCredentialTarget: true, iconClueText: 'trash', containerText: '删除对话框', regionText: '' } } }
          }
          return { result: { value: { connected: true, frameUrl: '', tag: 'button', role: '', name: '', href: '', inputType: '', formText: '', fields: {}, incomplete: false, hasInlineMutation: false } } }
        }
        return {}
      })
      const cdp2 = new BrowserCDP(wc2 as any)
      const ok = await cdp2.inspectAction(['click', 'target'])
      expect(ok.display).toEqual({ pageTitle: 'T', targetLabel: '', isCredentialTarget: true, iconClueText: 'trash', containerText: '删除对话框' })
      failClue = true
      const degraded = await cdp2.inspectAction(['click', 'target'])
      expect(degraded.display).toEqual({ pageTitle: 'T', targetLabel: '' })
      expect(degraded.incomplete).toBe(false)
    })
  })
})

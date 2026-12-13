import { describe, expect, it } from 'bun:test'
import { PiAgent } from '../pi-agent.ts'
import type { BackendConfig } from '../backend/types.ts'

function createConfig(): BackendConfig {
  return {
    provider: 'pi',
    workspace: {
      id: 'ws-test',
      name: 'Test Workspace',
      rootPath: '/tmp/polo-ai-test',
    } as any,
    session: {
      id: 'session-test',
      workspaceRootPath: '/tmp/polo-ai-test',
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
    } as any,
    isHeadless: true,
  }
}

describe('PiAgent subprocess error handling', () => {
  it('maps raw HTML subprocess errors to typed proxy_error events', () => {
    const agent = new PiAgent(createConfig())

    const enqueued: any[] = []
    ;(agent as any).eventQueue.enqueue = (event: any) => {
      enqueued.push(event)
    }

    ;(agent as any).handleLine(JSON.stringify({
      type: 'error',
      message: '<html><head><title>400 Bad Request</title></head><body><center><h1>400 Bad Request</h1></center><hr><center>cloudflare</center></body></html>',
    }))

    expect(enqueued).toHaveLength(1)
    expect(enqueued[0].type).toBe('typed_error')
    expect(enqueued[0].error.code).toBe('proxy_error')
    expect(enqueued[0].error.message.toLowerCase()).not.toContain('<html')

    agent.destroy()
  })

  it('does not enqueue chat errors for mini_completion_error messages', () => {
    const agent = new PiAgent(createConfig())

    const enqueued: any[] = []
    ;(agent as any).eventQueue.enqueue = (event: any) => {
      enqueued.push(event)
    }

    let rejectedMessage = ''
    ;(agent as any).pendingMiniCompletions.set('mini-1', {
      resolve: () => {},
      reject: (error: Error) => {
        rejectedMessage = error.message
      },
    })

    ;(agent as any).handleLine(JSON.stringify({
      type: 'error',
      code: 'mini_completion_error',
      message: '<html><head><title>400 Bad Request</title></head><body><center><h1>400 Bad Request</h1></center><hr><center>cloudflare</center></body></html>',
    }))

    expect(enqueued).toHaveLength(0)
    expect((agent as any).pendingMiniCompletions.size).toBe(0)
    expect(rejectedMessage).toContain('400 Bad Request')

    agent.destroy()
  })

  it('suppresses only identical consecutive subprocess errors', () => {
    const agent = new PiAgent(createConfig())

    const enqueued: any[] = []
    ;(agent as any).eventQueue.enqueue = (event: any) => {
      enqueued.push(event)
    }

    for (let i = 0; i < 4; i++) {
      ;(agent as any).handleLine(JSON.stringify({
        type: 'error',
        message: 'EFAULT: broken pipe',
      }))
    }

    expect(enqueued).toHaveLength(3)
    expect(enqueued.every((event) => event.type === 'error' || event.type === 'typed_error')).toBe(true)

    agent.destroy()
  })

  it('resets repeated subprocess error suppression after non-error traffic', () => {
    const agent = new PiAgent(createConfig())

    const enqueued: any[] = []
    ;(agent as any).eventQueue.enqueue = (event: any) => {
      enqueued.push(event)
    }

    for (let i = 0; i < 3; i++) {
      ;(agent as any).handleLine(JSON.stringify({
        type: 'error',
        message: 'EFAULT: broken pipe',
      }))
    }

    ;(agent as any).handleLine(JSON.stringify({
      type: 'event',
      event: { type: 'agent_message_delta', delta: 'ok' },
    }))

    ;(agent as any).handleLine(JSON.stringify({
      type: 'error',
      message: 'EFAULT: broken pipe',
    }))

    expect(enqueued.filter((event) => event.type === 'error' || event.type === 'typed_error')).toHaveLength(4)

    agent.destroy()
  })
})

describe('PiAgent local worker lifecycle classification (POO-247)', () => {
  it('handleSubprocessExit enqueues a typed session_worker_exited error while processing', () => {
    const agent = new PiAgent(createConfig())
    const enqueued: any[] = []
    ;(agent as any).eventQueue.enqueue = (event: any) => { enqueued.push(event) }
    ;(agent as any)._isProcessing = true
    // A live handle at exit entry = the subprocess died ON ITS OWN.
    ;(agent as any).subprocess = { kill: () => {}, stdin: null }

    ;(agent as any).handleSubprocessExit(1, null)

    expect(enqueued).toHaveLength(1)
    expect(enqueued[0].type).toBe('typed_error')
    expect(enqueued[0].error.code).toBe('session_worker_exited')
    expect(enqueued[0].error.title).not.toBe('Service Error')
    expect(enqueued[0].error.originalError).toContain('exited unexpectedly')
    // The runtime reports unhealthy so the session layer rebuilds the agent.
    expect(agent.isRuntimeHealthy()).toBe(false)
    agent.destroy()
  })

  it('an intentional teardown is NOT marked as an unexpected exit', () => {
    const agent = new PiAgent(createConfig())
    const enqueued: any[] = []
    ;(agent as any).eventQueue.enqueue = (event: any) => { enqueued.push(event) }
    // Idle teardown (destroy / setWorkspace / clearHistory): no turn is
    // consuming the queue, so nothing may be enqueued either.
    ;(agent as any)._isProcessing = false
    // killSubprocess nulls the handle BEFORE the exit event arrives.
    ;(agent as any).subprocess = { kill: () => {}, stdin: null }
    ;(agent as any).killSubprocess()

    ;(agent as any).handleSubprocessExit(null, 'SIGTERM')

    expect(enqueued).toHaveLength(0)
    // A deliberate kill never marks the runtime unhealthy.
    expect(agent.isRuntimeHealthy()).toBe(true)
    agent.destroy()
  })

  it('parsePiError maps worker-exit messages to session_worker_exited, not service_error', () => {
    const agent = new PiAgent(createConfig())
    const parsed = (agent as any).parsePiError(new Error('Pi subprocess exited unexpectedly (code 137)'))
    expect(parsed.code).toBe('session_worker_exited')
    expect(parsed.canRetry).toBe(true)
    expect(parsed.title).not.toBe('Service Error')
    agent.destroy()
  })

  it('parsePiError still maps genuine upstream 503 texts to service_error', () => {
    const agent = new PiAgent(createConfig())
    const parsed = (agent as any).parsePiError(new Error('503 service unavailable'))
    expect(parsed.code).toBe('service_error')
    agent.destroy()
  })
})

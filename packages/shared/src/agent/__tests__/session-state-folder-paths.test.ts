import { describe, expect, it } from 'bun:test'
import { join } from 'path'
import { PiAgent } from '../pi-agent.ts'
import type { BackendConfig } from '../backend/types.ts'
import { createMockBackendConfig, createMockWorkspace } from './test-utils.ts'
import { defaultWorkspaceSessionStorage } from '../../sessions/session-storage.ts'
import { unregisterSessionScopedToolCallbacks } from '../session-scoped-tool-callback-registry.ts'

// POO-380: the <session_state> plansFolderPath/dataFolderPath must live inside
// the session's ACTUAL store directory (resolveSessionDir() — the host-sent
// config.sessionDir). A project session's legacy `{workspace}/sessions/{id}`
// layout does not exist, and pointing the model at it wasted the turn (the
// model created files in a phantom data folder). Without a sessionDir the
// legacy composition stays byte-for-byte what pre-POO-380 code produced.

const WORKSPACE = '/tmp/polo-poo380-ws'
const PROJECT_STORE_DIR = join(WORKSPACE, 'project-sessions', 'prj_poo380', 'sessions')

function createPiConfig(sessionId: string, overrides: Partial<BackendConfig> = {}): BackendConfig {
  return {
    ...createMockBackendConfig({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      provider: 'pi' as any,
      model: '',
      isHeadless: true,
      sessionCallbackOwnerToken: 'test-owner',
      workspace: createMockWorkspace({ rootPath: WORKSPACE }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      session: { id: sessionId } as any,
    }),
    ...overrides,
  } as BackendConfig
}

async function capturePiSystemPrompt(config: BackendConfig): Promise<string> {
  const sessionId = config.session!.id as string
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const agent = new PiAgent(config) as any
  try {
    // Drive chatImpl's synchronous prologue without a subprocess: the system
    // prompt (with <session_state>) is assembled BEFORE the first event is
    // awaited, then handed to send(). Capture that payload and hand the drain
    // loop a terminal event so the generator finishes.
    agent.ensureSubprocess = async () => {}
    const sent: Array<Record<string, unknown>> = []
    agent.send = (cmd: Record<string, unknown>) => { sent.push(cmd) }
    agent.eventQueue = {
      reset() {},
      drain: async function* () { yield { type: 'complete' } },
    }
    for await (const event of agent.chatImpl('hello')) {
      const type = (event as { type?: string }).type
      if (type === 'error' || type === 'typed_error') {
        throw new Error(`chatImpl errored: ${JSON.stringify(event)}`)
      }
    }
    const promptMessage = sent.find((cmd) => cmd.type === 'prompt')
    if (!promptMessage || typeof promptMessage.systemPrompt !== 'string') {
      throw new Error(`no prompt sent (sent=${JSON.stringify(sent.map((cmd) => cmd.type))})`)
    }
    return promptMessage.systemPrompt
  } finally {
    unregisterSessionScopedToolCallbacks(sessionId)
    agent.destroy()
  }
}

async function withPiAgent<T>(config: BackendConfig, run: (agent: PiAgent) => Promise<T> | T): Promise<T> {
  const agent = new PiAgent(config)
  try {
    return await run(agent)
  } finally {
    agent.destroy()
  }
}

async function withClaudeAgent<T>(config: BackendConfig, run: (agent: any) => Promise<T> | T): Promise<T> {
  const { ClaudeAgent } = await import('../claude-agent.ts')
  const sessionId = config.session!.id as string
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const agent = new ClaudeAgent(config) as any
  try {
    return await run(agent)
  } finally {
    unregisterSessionScopedToolCallbacks(sessionId)
    agent.destroy()
  }
}

function claudeTextBlocks(message: { message: { content: Array<{ type: string; text?: string }> } }): string {
  return message.message.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n\n')
}

describe('<session_state> folder paths follow the session store dir (POO-380)', () => {
  it('Pi: with a host-sent sessionDir both paths are <sessionDir>/plans and <sessionDir>/data', async () => {
    const sessionId = 'poo380-pi-store'
    const storeDir = join(PROJECT_STORE_DIR, sessionId)
    const systemPrompt = await capturePiSystemPrompt(createPiConfig(sessionId, { sessionDir: storeDir }))

    expect(systemPrompt).toContain('<session_state>')
    expect(systemPrompt).toContain(`plansFolderPath: ${join(storeDir, 'plans')}`)
    expect(systemPrompt).toContain(`dataFolderPath: ${join(storeDir, 'data')}`)
    // The legacy layout must not leak back into the prompt.
    expect(systemPrompt).not.toContain(`plansFolderPath: ${join(WORKSPACE, 'sessions', sessionId)}`)
    expect(systemPrompt).not.toContain(`dataFolderPath: ${join(WORKSPACE, 'sessions', sessionId)}`)
  })

  it('Pi: without a sessionDir both paths keep the legacy {workspace}/sessions/{id} layout byte-for-byte', async () => {
    const sessionId = 'poo380-pi-legacy'
    const systemPrompt = await capturePiSystemPrompt(createPiConfig(sessionId))

    expect(systemPrompt).toContain(
      `plansFolderPath: ${defaultWorkspaceSessionStorage.getPlansPath(WORKSPACE, sessionId)}`,
    )
    expect(systemPrompt).toContain(
      `dataFolderPath: ${defaultWorkspaceSessionStorage.getDataPath(WORKSPACE, sessionId)}`,
    )
    expect(systemPrompt).toContain(`plansFolderPath: ${join(WORKSPACE, 'sessions', sessionId, 'plans')}`)
    expect(systemPrompt).toContain(`dataFolderPath: ${join(WORKSPACE, 'sessions', sessionId, 'data')}`)
  })

  it('Claude buildTextPrompt: with a sessionDir both paths are <sessionDir>/plans and <sessionDir>/data', async () => {
    const sessionId = 'poo380-claude-text-store'
    const storeDir = join(PROJECT_STORE_DIR, sessionId)
    await withClaudeAgent(createMockBackendConfig({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      provider: 'anthropic' as any,
      model: 'test-model',
      isHeadless: true,
      sessionCallbackOwnerToken: 'test-owner',
      workspace: createMockWorkspace({ rootPath: WORKSPACE }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      session: { id: sessionId } as any,
      sessionDir: storeDir,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    }) as any, (agent) => {
      // POO-380 finding (reported to the dispatcher): ClaudeAgent's constructor
      // rebuilds BackendConfig field-by-field and DROPS config.sessionDir
      // (POO-205 C5 wired only the Pi backend), so a construction-time
      // sessionDir never reaches resolveSessionDir() today. The POO-380 call
      // sites consume the resolveSessionDir() CONTRACT — this.config.sessionDir
      // read at call time — so drive that contract here until the constructor
      // forwards the field.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(agent as any).config.sessionDir = storeDir
      const prompt = agent.buildTextPrompt('hello') as string

      expect(prompt).toContain('<session_state>')
      expect(prompt).toContain(`plansFolderPath: ${join(storeDir, 'plans')}`)
      expect(prompt).toContain(`dataFolderPath: ${join(storeDir, 'data')}`)
      expect(prompt).not.toContain(`plansFolderPath: ${join(WORKSPACE, 'sessions', sessionId)}`)
      expect(prompt).not.toContain(`dataFolderPath: ${join(WORKSPACE, 'sessions', sessionId)}`)
    })
  })

  it('Claude buildTextPrompt: without a sessionDir both paths keep the legacy layout byte-for-byte', async () => {
    const sessionId = 'poo380-claude-text-legacy'
    await withClaudeAgent(createMockBackendConfig({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      provider: 'anthropic' as any,
      model: 'test-model',
      isHeadless: true,
      sessionCallbackOwnerToken: 'test-owner',
      workspace: createMockWorkspace({ rootPath: WORKSPACE }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      session: { id: sessionId } as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    }) as any, (agent) => {
      const prompt = agent.buildTextPrompt('hello') as string

      expect(prompt).toContain(
        `plansFolderPath: ${defaultWorkspaceSessionStorage.getPlansPath(WORKSPACE, sessionId)}`,
      )
      expect(prompt).toContain(
        `dataFolderPath: ${defaultWorkspaceSessionStorage.getDataPath(WORKSPACE, sessionId)}`,
      )
      expect(prompt).toContain(`plansFolderPath: ${join(WORKSPACE, 'sessions', sessionId, 'plans')}`)
      expect(prompt).toContain(`dataFolderPath: ${join(WORKSPACE, 'sessions', sessionId, 'data')}`)
    })
  })

  it('Claude buildSDKUserMessage: with a sessionDir both paths are <sessionDir>/plans and <sessionDir>/data', async () => {
    const sessionId = 'poo380-claude-sdk-store'
    const storeDir = join(PROJECT_STORE_DIR, sessionId)
    await withClaudeAgent(createMockBackendConfig({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      provider: 'anthropic' as any,
      model: 'test-model',
      isHeadless: true,
      sessionCallbackOwnerToken: 'test-owner',
      workspace: createMockWorkspace({ rootPath: WORKSPACE }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      session: { id: sessionId } as any,
      sessionDir: storeDir,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    }) as any, (agent) => {
      // Same resolveSessionDir()-contract driver as the buildTextPrompt case:
      // the constructor drops sessionDir today (POO-205 C5 gap, reported).
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(agent as any).config.sessionDir = storeDir
      const prompt = claudeTextBlocks(agent.buildSDKUserMessage('hello'))

      expect(prompt).toContain('<session_state>')
      expect(prompt).toContain(`plansFolderPath: ${join(storeDir, 'plans')}`)
      expect(prompt).toContain(`dataFolderPath: ${join(storeDir, 'data')}`)
      expect(prompt).not.toContain(`plansFolderPath: ${join(WORKSPACE, 'sessions', sessionId)}`)
      expect(prompt).not.toContain(`dataFolderPath: ${join(WORKSPACE, 'sessions', sessionId)}`)
    })
  })

  it('Claude buildSDKUserMessage: without a sessionDir both paths keep the legacy layout byte-for-byte', async () => {
    const sessionId = 'poo380-claude-sdk-legacy'
    await withClaudeAgent(createMockBackendConfig({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      provider: 'anthropic' as any,
      model: 'test-model',
      isHeadless: true,
      sessionCallbackOwnerToken: 'test-owner',
      workspace: createMockWorkspace({ rootPath: WORKSPACE }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      session: { id: sessionId } as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    }) as any, (agent) => {
      const prompt = claudeTextBlocks(agent.buildSDKUserMessage('hello'))

      expect(prompt).toContain(
        `plansFolderPath: ${defaultWorkspaceSessionStorage.getPlansPath(WORKSPACE, sessionId)}`,
      )
      expect(prompt).toContain(
        `dataFolderPath: ${defaultWorkspaceSessionStorage.getDataPath(WORKSPACE, sessionId)}`,
      )
      expect(prompt).toContain(`plansFolderPath: ${join(WORKSPACE, 'sessions', sessionId, 'plans')}`)
      expect(prompt).toContain(`dataFolderPath: ${join(WORKSPACE, 'sessions', sessionId, 'data')}`)
    })
  })

  it('Pi resolveSessionDir: the legacy fallback is exactly {workspace}/sessions/{id} (storage service, not hand-rolled)', async () => {
    const sessionId = 'poo380-pi-resolve'
    await withPiAgent(createPiConfig(sessionId), (agent) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect((agent as any).resolveSessionDir()).toBe(
        defaultWorkspaceSessionStorage.getSessionPath(WORKSPACE, sessionId),
      )
    })
  })
})

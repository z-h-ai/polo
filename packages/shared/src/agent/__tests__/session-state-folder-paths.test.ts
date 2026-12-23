import { afterAll, beforeAll, describe, expect, it, setSystemTime } from 'bun:test'
import { dirname, join } from 'path'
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
//
// CONTRACT-DRIVEN Claude cases: the ClaudeAgent constructor rebuilds
// BackendConfig field-by-field and does NOT forward config.sessionDir today
// (POO-205 C5 wired only the Pi backend), so a construction-time sessionDir
// cannot reach resolveSessionDir() on the Claude backend yet — project
// sessions there still get the legacy layout, pending the constructor
// forward (follow-up card). The Claude store-dir cases below drive the
// resolveSessionDir() CONTRACT directly (config.sessionDir read at call
// time) and become effective for real once the forward lands; we do NOT pass
// sessionDir to the Claude constructor since it would be silently dropped.

const WORKSPACE = '/tmp/polo-poo380-ws'
const PROJECT_STORE_DIR = join(WORKSPACE, 'project-sessions', 'prj_poo380', 'sessions')

function createPiConfig(sessionId: string, overrides: Partial<BackendConfig> = {}): BackendConfig {
  return {
    ...createMockBackendConfig({
      provider: 'pi' as any,
      model: '',
      isHeadless: true,
      sessionCallbackOwnerToken: 'test-owner',
      workspace: createMockWorkspace({ rootPath: WORKSPACE }),
      session: { id: sessionId } as any,
    }),
    ...overrides,
  } as BackendConfig
}

async function capturePiSystemPrompt(config: BackendConfig): Promise<string> {
  const sessionId = config.session!.id as string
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
      // POO-479 unit 4: the prompt write is followed by the prompt_dispatched
      // no-motion-watch event; the capture stub only needs to absorb it.
      enqueue() {},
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

// POO-380 review P3: the only regions POO-380 is allowed to move are the
// <session_state> folder-path lines and the <working_directory> element value.
// Masking exactly those two regions lets a toBe comparison pin EVERY other
// byte of the prompt between the legacy composition and the store-dir one
// (same session id on both sides, so the mode-state timestamps match too).
function stripChangedRegions(prompt: string): string {
  return prompt
    .replace(/^plansFolderPath: .*$/m, 'plansFolderPath: <poo380>')
    .replace(/^dataFolderPath: .*$/m, 'dataFolderPath: <poo380>')
    .replace(/<working_directory>[^<]*<\/working_directory>/, '<working_directory><poo380></working_directory>')
}

// POO-380 review follow-up: the whole-prompt toBe assertions below compare two
// prompts built back-to-back, and the prompt embeds a minute-resolution
// real-clock line (getDateTimeContext() → `new Date()` in
// prompts/system.ts, called from prompt-builder) — built across a minute
// boundary the two sides differ and the assertion flakes. Freeze the clock for
// the whole file (bun:test's setSystemTime mocks Date globally, which is
// exactly what drives getDateTimeContext()), mirroring
// prompts/__tests__/system-stable-prefix.test.ts.
beforeAll(() => {
  setSystemTime(new Date('2026-12-15T10:00:00'))
})

afterAll(() => {
  // Restore real time so a shared-process `bun test` run is not left mocked.
  try {
    setSystemTime()
  } catch {
    // older bun: reset unsupported — process isolation still bounds the leak
  }
})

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
    // Review P3: the title claims byte-for-byte — pin it for the whole prompt.
    // An explicit sessionDir equal to the legacy composition must change
    // NOTHING anywhere in the prompt.
    const explicitLegacyPrompt = await capturePiSystemPrompt(createPiConfig(sessionId, {
      sessionDir: defaultWorkspaceSessionStorage.getSessionPath(WORKSPACE, sessionId),
    }))
    expect(systemPrompt).toBe(explicitLegacyPrompt)
  })

  it('Claude buildTextPrompt: contract-driven sessionDir (effective once the constructor forwards it) → both paths <sessionDir>/plans and <sessionDir>/data', async () => {
    const sessionId = 'poo380-claude-text-store'
    const storeDir = join(PROJECT_STORE_DIR, sessionId)
    await withClaudeAgent(createMockBackendConfig({
      provider: 'anthropic' as any,
      model: 'test-model',
      isHeadless: true,
      sessionCallbackOwnerToken: 'test-owner',
      workspace: createMockWorkspace({ rootPath: WORKSPACE }),
      session: { id: sessionId } as any,
      // NOT passed as config.sessionDir here: the constructor silently drops
      // it today, so the field is driven via the resolveSessionDir() contract
      // below (see the file-level CONTRACT-DRIVEN note).
    }) as any, (agent) => {
      agent.config.sessionDir = storeDir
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
      provider: 'anthropic' as any,
      model: 'test-model',
      isHeadless: true,
      sessionCallbackOwnerToken: 'test-owner',
      workspace: createMockWorkspace({ rootPath: WORKSPACE }),
      session: { id: sessionId } as any,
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
      // Review P3: the title claims byte-for-byte — pin it for the whole
      // prompt: an explicit sessionDir equal to the legacy composition must
      // change NOTHING anywhere in the prompt (resolveSessionDir() reads
      // config.sessionDir at call time).
      agent.config.sessionDir = defaultWorkspaceSessionStorage.getSessionPath(WORKSPACE, sessionId)
      expect(agent.buildTextPrompt('hello')).toBe(prompt)
    })
  })

  it('Claude buildSDKUserMessage: contract-driven sessionDir (effective once the constructor forwards it) → both paths <sessionDir>/plans and <sessionDir>/data', async () => {
    const sessionId = 'poo380-claude-sdk-store'
    const storeDir = join(PROJECT_STORE_DIR, sessionId)
    await withClaudeAgent(createMockBackendConfig({
      provider: 'anthropic' as any,
      model: 'test-model',
      isHeadless: true,
      sessionCallbackOwnerToken: 'test-owner',
      workspace: createMockWorkspace({ rootPath: WORKSPACE }),
      session: { id: sessionId } as any,
      // NOT passed as config.sessionDir here: the constructor silently drops
      // it today, so the field is driven via the resolveSessionDir() contract
      // below (see the file-level CONTRACT-DRIVEN note).
    }) as any, (agent) => {
      agent.config.sessionDir = storeDir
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
      provider: 'anthropic' as any,
      model: 'test-model',
      isHeadless: true,
      sessionCallbackOwnerToken: 'test-owner',
      workspace: createMockWorkspace({ rootPath: WORKSPACE }),
      session: { id: sessionId } as any,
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
      // Review P3: the title claims byte-for-byte — pin it for the whole
      // prompt: an explicit sessionDir equal to the legacy composition must
      // change NOTHING anywhere in the prompt.
      agent.config.sessionDir = defaultWorkspaceSessionStorage.getSessionPath(WORKSPACE, sessionId)
      expect(claudeTextBlocks(agent.buildSDKUserMessage('hello'))).toBe(prompt)
    })
  })

  it('Pi resolveSessionDir: the legacy fallback is exactly {workspace}/sessions/{id} (storage service, not hand-rolled)', async () => {
    const sessionId = 'poo380-pi-resolve'
    await withPiAgent(createPiConfig(sessionId), (agent) => {
      expect((agent as any).resolveSessionDir()).toBe(
        defaultWorkspaceSessionStorage.getSessionPath(WORKSPACE, sessionId),
      )
    })
  })
})

describe('<working_directory> follows the session store dir (POO-380 rule 04)', () => {
  it('Pi: project session (sessionDir sent, no working directory) → <working_directory> is the store dir and the plansFolderPath parent', async () => {
    const sessionId = 'poo380-pi-workdir-store'
    const storeDir = join(PROJECT_STORE_DIR, sessionId)
    const systemPrompt = await capturePiSystemPrompt(createPiConfig(sessionId, { sessionDir: storeDir }))

    expect(systemPrompt).toContain(`<working_directory>${storeDir}</working_directory>`)
    const plansPath = systemPrompt.match(/^plansFolderPath: (.+)$/m)?.[1]
    expect(plansPath).toBe(join(storeDir, 'plans'))
    expect(dirname(plansPath!)).toBe(storeDir)
    // The session-root wording is unchanged (isSessionRoot untouched).
    expect(systemPrompt).toContain("This is the session's root folder (default).")
    // Review P3: pin everything OUTSIDE the two POO-380 regions — against the
    // legacy-composed prompt for the same session, the store-dir prompt may
    // differ ONLY in the <session_state> folder paths and the
    // <working_directory> value; every other byte must be equal.
    const promptLegacy = await capturePiSystemPrompt(createPiConfig(sessionId))
    expect(stripChangedRegions(systemPrompt)).toBe(stripChangedRegions(promptLegacy))
  })

  it('Pi: non-project session (sessionDir = the legacy composition) → <working_directory> byte-identical to pre-POO-380', async () => {
    const sessionId = 'poo380-pi-workdir-same'
    const legacyDir = defaultWorkspaceSessionStorage.getSessionPath(WORKSPACE, sessionId)
    const systemPrompt = await capturePiSystemPrompt(createPiConfig(sessionId, { sessionDir: legacyDir }))

    expect(systemPrompt).toContain(`<working_directory>${legacyDir}</working_directory>`)
    expect(systemPrompt).toContain(`<working_directory>${join(WORKSPACE, 'sessions', sessionId)}</working_directory>`)
    // Review P3: make "byte-identical to pre-POO-380" real — the pre-POO-380
    // composition is this exact prompt without any sessionDir.
    const promptWithoutSessionDir = await capturePiSystemPrompt(createPiConfig(sessionId))
    expect(systemPrompt).toBe(promptWithoutSessionDir)
  })

  it('Pi: real host shape (sdkCwd = the store dir, which differs from the legacy layout) → <working_directory> is the store dir', async () => {
    const sessionId = 'poo380-pi-workdir-sdkcwd'
    const storeDir = join(PROJECT_STORE_DIR, sessionId)
    const systemPrompt = await capturePiSystemPrompt(createPiConfig(sessionId, {
      sessionDir: storeDir,
      session: { id: sessionId, sdkCwd: storeDir } as any,
    }))

    expect(systemPrompt).toContain(`<working_directory>${storeDir}</working_directory>`)
    expect(systemPrompt).not.toContain(`<working_directory>${join(WORKSPACE, 'sessions', sessionId)}</working_directory>`)
  })

  it('Pi: user-set workingDirectory wins over the store dir, and only the declared regions differ from the legacy prompt', async () => {
    const sessionId = 'poo380-pi-workdir-user-set'
    const storeDir = join(PROJECT_STORE_DIR, sessionId)
    const userDir = join(WORKSPACE, 'user-project')
    const systemPrompt = await capturePiSystemPrompt(createPiConfig(sessionId, {
      sessionDir: storeDir,
      session: { id: sessionId, workingDirectory: userDir } as any,
    }))
    const promptLegacy = await capturePiSystemPrompt(createPiConfig(sessionId, {
      session: { id: sessionId, workingDirectory: userDir } as any,
    }))

    expect(systemPrompt).toContain(`<working_directory>${userDir}</working_directory>`)
    expect(systemPrompt).not.toContain(`<working_directory>${storeDir}</working_directory>`)
    // POO-380 review follow-up: pin the user-selected wording — a session with
    // workingDirectory set must NOT be described as the session root
    // (isSessionRoot forced true would drop this sentence).
    expect(systemPrompt).toContain('The user explicitly selected this as the working directory for this session.')
    // Same user working directory on both sides → the <working_directory>
    // value and its context wording are identical; outside the two POO-380
    // regions the prompts must be byte-equal.
    expect(stripChangedRegions(systemPrompt)).toBe(stripChangedRegions(promptLegacy))
  })

  it('Pi: project store session (no user-selected working directory) does NOT carry the user-selected wording', async () => {
    const sessionId = 'poo380-pi-workdir-store-nosel'
    const storeDir = join(PROJECT_STORE_DIR, sessionId)
    const systemPrompt = await capturePiSystemPrompt(createPiConfig(sessionId, { sessionDir: storeDir }))

    expect(systemPrompt).toContain(`<working_directory>${storeDir}</working_directory>`)
    expect(systemPrompt).toContain("This is the session's root folder (default).")
    expect(systemPrompt).not.toContain('The user explicitly selected this as the working directory for this session.')
  })

  it('Pi: empty-string sessionDir counts as absent → <working_directory> falls back to the legacy composition', async () => {
    const sessionId = 'poo380-pi-workdir-empty-dir'
    const systemPrompt = await capturePiSystemPrompt(createPiConfig(sessionId, { sessionDir: '' }))

    // getWorkingDirectoryContext() drops a falsy dir, so before the fix the
    // whole block vanished instead of showing the legacy composition.
    expect(systemPrompt).toContain(`<working_directory>${join(WORKSPACE, 'sessions', sessionId)}</working_directory>`)
    // POO-380 review follow-up: pin the fallback as "identical to
    // no-sessionDir" for the WHOLE prompt (the file's own convention) — the
    // previous not.toContain('<working_directory></working_directory>') was
    // vacuous, since the whole block is absent on base anyway.
    const promptWithoutSessionDir = await capturePiSystemPrompt(createPiConfig(sessionId))
    expect(systemPrompt).toBe(promptWithoutSessionDir)
  })

  it('Pi: host without sessionDir (old layout) → <working_directory> still the legacy composition', async () => {
    const sessionId = 'poo380-pi-workdir-none'
    const systemPrompt = await capturePiSystemPrompt(createPiConfig(sessionId))

    expect(systemPrompt).toContain(`<working_directory>${join(WORKSPACE, 'sessions', sessionId)}</working_directory>`)
  })
})

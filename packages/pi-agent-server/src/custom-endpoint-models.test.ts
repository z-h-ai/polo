import { afterAll, describe, expect, it } from 'bun:test'
import { streamOpenAICompletions } from '@mariozechner/pi-ai'
import {
  buildCustomEndpointModelDef,
  normalizeCustomEndpointModelEntry,
  supplementalOutputLimit,
  stripPiPrefix,
} from './custom-endpoint-models.ts'

describe('normalizeCustomEndpointModelEntry', () => {
  it('strips pi/ prefixes from string model IDs', () => {
    expect(stripPiPrefix('pi/my-model')).toBe('my-model')
    expect(normalizeCustomEndpointModelEntry('pi/my-model')).toEqual({ id: 'my-model' })
  })

  it('preserves per-model image support when enabled', () => {
    expect(normalizeCustomEndpointModelEntry({
      id: 'pi/vision-model',
      supportsImages: true,
    })).toEqual({
      id: 'vision-model',
      supportsImages: true,
    })
  })

  it('preserves explicit per-model image support when disabled', () => {
    expect(normalizeCustomEndpointModelEntry({
      id: 'pi/text-only-model',
      supportsImages: false,
    })).toEqual({
      id: 'text-only-model',
      supportsImages: false,
    })
  })

  it('preserves context window and image support together', () => {
    expect(normalizeCustomEndpointModelEntry({
      id: 'pi/vision-model',
      contextWindow: 262_144,
      supportsImages: true,
    })).toEqual({
      id: 'vision-model',
      contextWindow: 262_144,
      supportsImages: true,
    })
  })
})

describe('buildCustomEndpointModelDef', () => {
  it('defaults custom endpoint models to text-only input', () => {
    const model = buildCustomEndpointModelDef('my-model')
    expect(model.input).toEqual(['text'])
  })

  it('enables image input when the connection explicitly opts in', () => {
    const model = buildCustomEndpointModelDef('vision-model', { supportsImages: true })
    expect(model.input).toEqual(['text', 'image'])
  })

  it('lets per-model overrides disable image input even when the connection default is enabled', () => {
    const model = buildCustomEndpointModelDef('text-only-model', { supportsImages: true }, { supportsImages: false })
    expect(model.input).toEqual(['text'])
  })

  it('lets per-model overrides enable image input and custom context window', () => {
    const model = buildCustomEndpointModelDef('vision-model', undefined, { supportsImages: true, contextWindow: 262_144 })
    expect(model.input).toEqual(['text', 'image'])
    expect(model.contextWindow).toBe(262_144)
  })

  it('resolves maxTokens from the supplemental output table and falls back to 8192', () => {
    expect(buildCustomEndpointModelDef('deepseek-flash', { supportsImages: true }).maxTokens).toBe(65_536)
    expect(buildCustomEndpointModelDef('glm-5.3-flash').maxTokens).toBe(131_072)
    expect(buildCustomEndpointModelDef('some-unknown-model').maxTokens).toBe(8_192)
  })
})

describe('supplementalOutputLimit', () => {
  it('resolves registered family ids and strips pi/ prefixes', () => {
    expect(supplementalOutputLimit('glm-5.3-flash')).toBe(131_072)
    expect(supplementalOutputLimit('pi/glm-5.3-flash')).toBe(131_072)
    expect(supplementalOutputLimit('glm-5.3')).toBe(131_072)
    expect(supplementalOutputLimit('glm-5.2')).toBe(131_072)
  })

  it('resolves suffixed variants to their longest registered family base', () => {
    expect(supplementalOutputLimit('glm-5.3-flash-0203')).toBe(131_072)
    expect(supplementalOutputLimit('deepseek-flash-0203')).toBe(65_536)
  })

  it('resolves the deepseek family at 65536', () => {
    expect(supplementalOutputLimit('deepseek-flash')).toBe(65_536)
    expect(supplementalOutputLimit('deepseek-chat')).toBe(65_536)
    expect(supplementalOutputLimit('deepseek-reasoner')).toBe(65_536)
    expect(supplementalOutputLimit('deepseek-v4-pro')).toBe(65_536)
  })

  it('returns undefined for unknown models and non-descendant ids', () => {
    expect(supplementalOutputLimit('my-model')).toBeUndefined()
    expect(supplementalOutputLimit('glm-4.5-air')).toBeUndefined()
    expect(supplementalOutputLimit('xglm-5.3')).toBeUndefined()
  })
})

describe('POO-435 per-family reasoning declarations', () => {
  it('declares deepseek reasoning with deepseek thinkingFormat and reasoning_content placeholders', () => {
    expect(buildCustomEndpointModelDef('deepseek-flash')).toMatchObject({
      reasoning: true,
      compat: {
        thinkingFormat: 'deepseek',
        requiresReasoningContentOnAssistantMessages: true,
      },
    })
    expect(buildCustomEndpointModelDef('deepseek-chat')).toMatchObject({ reasoning: true })
    expect(buildCustomEndpointModelDef('pi/deepseek-reasoner')).toMatchObject({ reasoning: true })
  })

  it('declares glm reasoning with the zai thinkingFormat', () => {
    expect(buildCustomEndpointModelDef('glm-5.3-flash')).toMatchObject({
      reasoning: true,
      compat: { thinkingFormat: 'zai' },
    })
    const def = buildCustomEndpointModelDef('glm-5.3')
    expect((def.compat as Record<string, unknown>).requiresReasoningContentOnAssistantMessages).toBeUndefined()
  })

  it('keeps unknown-family models without reasoning and without compat', () => {
    const def = buildCustomEndpointModelDef('my-model')
    expect(def.reasoning).toBe(false)
    expect(def.compat).toBeUndefined()
    expect(buildCustomEndpointModelDef('claude-sonnet-4-6').compat).toBeUndefined()
  })

  it('an explicit thinkingFamily override beats id detection', () => {
    expect(buildCustomEndpointModelDef('my-model', undefined, { thinkingFamily: 'deepseek' })).toMatchObject({
      reasoning: true,
      compat: { thinkingFormat: 'deepseek' },
    })
    expect(buildCustomEndpointModelDef('deepseek-flash', undefined, { thinkingFamily: 'unknown' })).toMatchObject({
      reasoning: false,
    })
    expect(buildCustomEndpointModelDef('weird-id', undefined, { thinkingFamily: 'glm' })).toMatchObject({
      reasoning: true,
      compat: { thinkingFormat: 'zai' },
    })
  })

  it('normalizeCustomEndpointModelEntry carries the explicit thinkingFamily through', () => {
    expect(normalizeCustomEndpointModelEntry({ id: 'pi/x', thinkingFamily: 'glm' })).toEqual({
      id: 'x',
      thinkingFamily: 'glm',
    })
    expect(normalizeCustomEndpointModelEntry('pi/y')).toEqual({ id: 'y' })
  })
})

/**
 * POO-435 wire assertions: drive the REAL pi-ai openai-completions request
 * builder against the synthetic model defs with a mocked global fetch and
 * assert the actual request body per family and per pi thinking level.
 * (2026-12-20 staging probe cross-checked these shapes against the real
 * gateway; Polo's 'max' saturates to the pi level 'xhigh' via THINKING_TO_PI.)
 */
describe('POO-435 wire bodies per thinking family', () => {
  const PRISTINE_FETCH = globalThis.fetch
  afterAll(() => {
    globalThis.fetch = PRISTINE_FETCH
  })

  const sseChunks = [
    { id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: { role: 'assistant', content: 'hi' }, finish_reason: null }] },
    { id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
  ]

  function installCaptureFetch(): Array<Record<string, unknown>> {
    const bodies: Array<Record<string, unknown>> = []
    const sse = [
      ...sseChunks.map(chunk => `data: ${JSON.stringify(chunk)}`),
      'data: [DONE]',
      '',
    ].join('\n\n')
    globalThis.fetch = (async (_input: unknown, init?: { body?: string }) => {
      bodies.push(JSON.parse(init?.body ?? '{}') as Record<string, unknown>)
      return new Response(sse, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    }) as typeof fetch
    return bodies
  }

  async function captureRequestBody(modelDef: ReturnType<typeof buildCustomEndpointModelDef>, options: {
    reasoningEffort?: string
    withAssistantHistory?: boolean
  }): Promise<Record<string, unknown>> {
    const bodies = installCaptureFetch()
    const model = {
      ...modelDef,
      api: 'openai-completions' as const,
      provider: 'custom-endpoint',
      baseUrl: 'https://gateway.invalid/v1',
    }
    const messages: Array<Record<string, unknown>> = [{ role: 'user', content: 'hello' }]
    if (options.withAssistantHistory) {
      messages.unshift({ role: 'assistant', content: [{ type: 'text', text: 'earlier reply' }], stopReason: 'stop' })
      messages.push({ role: 'user', content: 'and again' })
    }
    const stream = streamOpenAICompletions(
      model as Parameters<typeof streamOpenAICompletions>[0],
      { messages } as unknown as Parameters<typeof streamOpenAICompletions>[1],
      { apiKey: 'test-key', ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}) } as Parameters<typeof streamOpenAICompletions>[2],
    )
    for await (const event of stream) {
      if (event.type === 'done' || event.type === 'error') break
    }
    expect(bodies).toHaveLength(1)
    return bodies[0]!
  }

  it('deepseek family sends thinking.type enabled + reasoning_effort per level, disabled when off', async () => {
    // The real pipeline represents "off" by omitting reasoningEffort entirely
    // (pi-agent-core sends reasoning: undefined for the off level).
    const off = await captureRequestBody(buildCustomEndpointModelDef('deepseek-flash'), {})
    expect(off.thinking).toEqual({ type: 'disabled' })
    expect(off.reasoning_effort).toBeUndefined()

    for (const level of ['low', 'medium', 'high', 'xhigh'] as const) {
      const body = await captureRequestBody(buildCustomEndpointModelDef('deepseek-flash'), { reasoningEffort: level })
      expect(body.thinking).toEqual({ type: 'enabled' })
      expect(body.reasoning_effort).toBe(level)
    }
    // Polo 'max' saturates to the pi level 'xhigh' (THINKING_TO_PI).
    expect(await captureRequestBody(buildCustomEndpointModelDef('deepseek-flash'), { reasoningEffort: 'xhigh' })).toMatchObject({
      thinking: { type: 'enabled' },
      reasoning_effort: 'xhigh',
    })
  })

  it('deepseek family adds empty reasoning_content placeholders on assistant history', async () => {
    const body = await captureRequestBody(buildCustomEndpointModelDef('deepseek-flash'), {
      reasoningEffort: 'xhigh',
      withAssistantHistory: true,
    })
    const messages = body.messages as Array<Record<string, unknown>>
    const assistant = messages.find(m => m.role === 'assistant')
    expect(assistant).toBeDefined()
    expect(assistant!.reasoning_content).toBe('')
    // The unknown family must NOT grow placeholders (comparison case).
    const plain = await captureRequestBody(buildCustomEndpointModelDef('my-model'), {
      reasoningEffort: 'xhigh',
      withAssistantHistory: true,
    })
    const plainMessages = plain.messages as Array<Record<string, unknown>>
    expect(plainMessages.find(m => m.role === 'assistant')!.reasoning_content).toBeUndefined()
  })

  it('glm family sends enable_thinking only (upstream ignores the off flag)', async () => {
    expect(await captureRequestBody(buildCustomEndpointModelDef('glm-5.3-flash'), {})).toMatchObject({
      enable_thinking: false,
    })
    for (const level of ['low', 'medium', 'high', 'xhigh'] as const) {
      const body = await captureRequestBody(buildCustomEndpointModelDef('glm-5.3-flash'), { reasoningEffort: level })
      expect(body.enable_thinking).toBe(true)
      expect(body.reasoning_effort).toBeUndefined()
      expect(body.thinking).toBeUndefined()
    }
    // Documented gateway fact: enable_thinking=false is IGNORED upstream, so
    // the glm family cannot be turned down regardless of what we send.
    // (The pipeline sends enable_thinking:false by omitting reasoningEffort.)
    expect(await captureRequestBody(buildCustomEndpointModelDef('glm-5.3-flash'), {})).toMatchObject({
      enable_thinking: false,
    })
  })

  it('unknown family sends no thinking parameters at any level', async () => {
    for (const options of [{}, { reasoningEffort: 'low' }, { reasoningEffort: 'xhigh' }]) {
      const body = await captureRequestBody(buildCustomEndpointModelDef('my-model'), options)
      expect(body.thinking).toBeUndefined()
      expect(body.enable_thinking).toBeUndefined()
      expect(body.reasoning_effort).toBeUndefined()
    }
  })
})

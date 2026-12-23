import { afterAll, describe, expect, it } from 'bun:test'
import { streamSimple } from '@mariozechner/pi-ai'
import { THINKING_TO_PI } from '../../shared/src/agent/backend/pi/constants.ts'
import { THINKING_LEVEL_IDS } from '../../shared/src/agent/thinking-levels.ts'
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

  it('resolves maxTokens from the supplemental output table and falls back to 32000 (POO-479)', () => {
    expect(buildCustomEndpointModelDef('deepseek-flash', { supportsImages: true }).maxTokens).toBe(65_536)
    expect(buildCustomEndpointModelDef('glm-5.3-flash').maxTokens).toBe(131_072)
    // POO-479 unit 1: an out-of-table model starts at the 32000 the SDK used
    // to hard-cap every request at (never back at 8192) — the registered
    // value, the wire value and the billing reservation must agree.
    expect(buildCustomEndpointModelDef('some-unknown-model').maxTokens).toBe(32_000)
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

  it('declares thinkingLevelMap so pi-ai keeps xhigh (Polo max) supported', () => {
    // Review H1: without a thinkingLevelMap pi-ai treats xhigh as unsupported
    // and clampThinkingLevel silently downgrades Polo max/xhigh to high.
    for (const id of ['deepseek-flash', 'glm-5.3-flash']) {
      const def = buildCustomEndpointModelDef(id)
      expect(def.thinkingLevelMap).toMatchObject({ low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' })
      expect(def.thinkingLevelMap).toMatchObject({ minimal: null })
    }
    expect(buildCustomEndpointModelDef('my-model').thinkingLevelMap).toBeUndefined()
  })

  it('normalizeCustomEndpointModelEntry carries the explicit thinkingFamily through', () => {
    expect(normalizeCustomEndpointModelEntry({ id: 'pi/x', thinkingFamily: 'glm' })).toEqual({
      id: 'x',
      thinkingFamily: 'glm',
    })
    expect(normalizeCustomEndpointModelEntry('pi/y')).toEqual({ id: 'y' })
  })

  it('an invalid thinkingFamily value falls back to id detection instead of dropping reasoning (review L4)', () => {
    // Detection: deepseek id keeps its reasoning declaration…
    expect(buildCustomEndpointModelDef('deepseek-flash', undefined, { thinkingFamily: 'banana' as never }))
      .toMatchObject({ reasoning: true, compat: { thinkingFormat: 'deepseek' } })
    // …and a non-matching id degrades to the unknown family, never to a
    // model definition without a reasoning field at all.
    const unknown = buildCustomEndpointModelDef('weird-id', undefined, { thinkingFamily: 42 as never })
    expect(unknown.reasoning).toBe(false)
    expect(unknown.compat).toBeUndefined()
    expect(normalizeCustomEndpointModelEntry({ id: 'pi/x', thinkingFamily: 'banana' as never })).toEqual({ id: 'x' })
  })
})

/**
 * POO-435 wire assertions: drive the REAL pi-ai production entry
 * `streamSimple` (the same entry pi-coding-agent's AgentSession uses, which
 * applies `clampThinkingLevel` from the model's `thinkingLevelMap`) against
 * the synthetic model defs with a mocked global fetch, and assert the actual
 * request body per family and per POLO thinking level.
 * (2026-12-20 staging probe cross-checked these shapes against the real
 * gateway; Polo's 'max' saturates to the pi level 'xhigh' via THINKING_TO_PI.)
 * Review H1: the previous version of these tests called
 * `streamOpenAICompletions` directly with a post-clamp `reasoningEffort`,
 * which bypassed the clamp and hid the max/xhigh→high downgrade.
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

  /** Capture the wire body produced by the production entry `streamSimple`
   *  for a pi-level `reasoning` option (pre-clamp, exactly what the Pi
   *  session passes at request time). */
  async function captureRequestBody(modelDef: ReturnType<typeof buildCustomEndpointModelDef>, options: {
    reasoning?: string
    withAssistantHistory?: boolean
    withSystemPrompt?: boolean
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
    const stream = streamSimple(
      model as Parameters<typeof streamSimple>[0],
      {
        ...(options.withSystemPrompt ? { systemPrompt: 'You are a helpful assistant.' } : {}),
        messages,
      } as unknown as Parameters<typeof streamSimple>[1],
      { apiKey: 'test-key', ...(options.reasoning ? { reasoning: options.reasoning } : {}) } as Parameters<typeof streamSimple>[2],
    )
    for await (const event of stream) {
      if (event.type === 'done' || event.type === 'error') break
    }
    expect(bodies).toHaveLength(1)
    return bodies[0]!
  }

  it('deepseek family: every POLO level reaches the wire via streamSimple (max/xhigh NOT clamped to high)', async () => {
    for (const poloLevel of THINKING_LEVEL_IDS) {
      const body = await captureRequestBody(
        buildCustomEndpointModelDef('deepseek-flash'),
        { reasoning: THINKING_TO_PI[poloLevel] },
      )
      if (poloLevel === 'off') {
        // Production passes reasoning:'off' (THINKING_TO_PI), which pi-ai
        // represents on the wire as thinking disabled with no reasoning_effort.
        expect(body.thinking).toEqual({ type: 'disabled' })
        expect(body.reasoning_effort).toBeUndefined()
      } else {
        expect(body.thinking).toEqual({ type: 'enabled' })
        // low→low, medium→medium, high→high, xhigh→xhigh, max→xhigh
        expect(body.reasoning_effort).toBe(THINKING_TO_PI[poloLevel])
      }
    }
  })

  it('deepseek family: undeclared pi minimal clamps up to the verified low value', async () => {
    // 'minimal' was never verified against the gateway and no Polo level maps
    // to it; the map declares it unsupported so pi clamps predictably to low.
    const body = await captureRequestBody(buildCustomEndpointModelDef('deepseek-flash'), { reasoning: 'minimal' })
    expect(body.thinking).toEqual({ type: 'enabled' })
    expect(body.reasoning_effort).toBe('low')
  })

  it('deepseek family adds empty reasoning_content placeholders on assistant history', async () => {
    const body = await captureRequestBody(buildCustomEndpointModelDef('deepseek-flash'), {
      reasoning: 'xhigh',
      withAssistantHistory: true,
    })
    const messages = body.messages as Array<Record<string, unknown>>
    const assistant = messages.find(m => m.role === 'assistant')
    expect(assistant).toBeDefined()
    expect(assistant!.reasoning_content).toBe('')
    // The unknown family must NOT grow placeholders (comparison case).
    const plain = await captureRequestBody(buildCustomEndpointModelDef('my-model'), {
      reasoning: 'xhigh',
      withAssistantHistory: true,
    })
    const plainMessages = plain.messages as Array<Record<string, unknown>>
    expect(plainMessages.find(m => m.role === 'assistant')!.reasoning_content).toBeUndefined()
  })

  it('glm family sends enable_thinking only (upstream ignores the off flag)', async () => {
    // Production passes reasoning:'off' for the Polo off level (THINKING_TO_PI).
    expect(await captureRequestBody(buildCustomEndpointModelDef('glm-5.3-flash'), { reasoning: 'off' })).toMatchObject({
      enable_thinking: false,
    })
    for (const poloLevel of THINKING_LEVEL_IDS) {
      if (poloLevel === 'off') continue
      const body = await captureRequestBody(
        buildCustomEndpointModelDef('glm-5.3-flash'),
        { reasoning: THINKING_TO_PI[poloLevel] },
      )
      expect(body.enable_thinking).toBe(true)
      expect(body.reasoning_effort).toBeUndefined()
      expect(body.thinking).toBeUndefined()
    }
    // Polo 'max' stays at the declared xhigh level instead of being clamped.
    expect(await captureRequestBody(buildCustomEndpointModelDef('glm-5.3-flash'), { reasoning: 'xhigh' })).toMatchObject({
      enable_thinking: true,
    })
    // Documented gateway fact: enable_thinking=false is IGNORED upstream, so
    // the glm family cannot be turned down regardless of what we send.
    expect(await captureRequestBody(buildCustomEndpointModelDef('glm-5.3-flash'), { reasoning: 'off' })).toMatchObject({
      enable_thinking: false,
    })
  })

  it('unknown family sends no thinking parameters at any level', async () => {
    for (const options of [{}, { reasoning: 'low' }, { reasoning: 'xhigh' }]) {
      const body = await captureRequestBody(buildCustomEndpointModelDef('my-model'), options)
      expect(body.thinking).toBeUndefined()
      expect(body.enable_thinking).toBeUndefined()
      expect(body.reasoning_effort).toBeUndefined()
    }
  })

  it('system prompt keeps role "system" with reasoning on (no developer role)', async () => {
    // Review H2: pi-ai's URL auto-detection resolves supportsDeveloperRole:true
    // for our gateway shape, which flips the system prompt to role "developer"
    // once reasoning is on — a shape never verified against the gateway. Both
    // enabled families pin supportsDeveloperRole:false in compat.
    for (const id of ['deepseek-flash', 'glm-5.3-flash']) {
      const body = await captureRequestBody(buildCustomEndpointModelDef(id), {
        reasoning: 'xhigh',
        withSystemPrompt: true,
      })
      const messages = body.messages as Array<Record<string, unknown>>
      expect(messages[0]!.role).toBe('system')
      expect(messages[0]!.content).toBe('You are a helpful assistant.')
      expect(messages.some(m => m.role === 'developer')).toBe(false)
    }
  })
})

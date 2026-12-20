import { describe, expect, it } from 'bun:test'
import {
  DEFAULT_THINKING_LEVEL,
  DEFAULT_THINKING_POLICY,
  detectThinkingFamily,
  isCallerLevelAllowed,
  isLegacyDefaultThinkingLevel,
  normalizeThinkingLevel,
  parseThinkingPolicy,
  resolveEffectiveThinkingLevel,
  THINKING_LEVEL_IDS,
  type ThinkingPolicy,
} from '../thinking-levels.ts'

describe('POO-435 built-in default', () => {
  it('is max — thinking stays on at maximum when nothing else applies', () => {
    expect(DEFAULT_THINKING_LEVEL).toBe('max')
    expect(DEFAULT_THINKING_POLICY.defaultLevel).toBe('max')
    expect(DEFAULT_THINKING_POLICY.version).toBe(1)
  })
})

describe('detectThinkingFamily', () => {
  it('detects the deepseek family from model id prefixes', () => {
    expect(detectThinkingFamily('deepseek-flash')).toBe('deepseek')
    expect(detectThinkingFamily('deepseek-chat')).toBe('deepseek')
    expect(detectThinkingFamily('deepseek-reasoner')).toBe('deepseek')
    expect(detectThinkingFamily('DeepSeek-V4-Pro')).toBe('deepseek')
    expect(detectThinkingFamily('deepseek-flash-0203')).toBe('deepseek')
    expect(detectThinkingFamily('pi/deepseek-flash')).toBe('deepseek')
  })

  it('detects the glm family from model id prefixes', () => {
    expect(detectThinkingFamily('glm-5.3')).toBe('glm')
    expect(detectThinkingFamily('glm-5.3-flash')).toBe('glm')
    expect(detectThinkingFamily('GLM-5.2')).toBe('glm')
    expect(detectThinkingFamily('glm-5.3-flash-0203')).toBe('glm')
    expect(detectThinkingFamily('pi/glm-5.3')).toBe('glm')
  })

  it('leaves every other model unknown', () => {
    expect(detectThinkingFamily('claude-sonnet-4-6')).toBe('unknown')
    expect(detectThinkingFamily('xglm-5.3')).toBe('unknown')
    expect(detectThinkingFamily('my-deepseek-clone')).toBe('unknown')
    expect(detectThinkingFamily('aglm-5')).toBe('unknown')
    expect(detectThinkingFamily('')).toBe('unknown')
  })
})

describe('parseThinkingPolicy', () => {
  const valid: ThinkingPolicy = {
    version: 1,
    defaultLevel: 'max',
    models: { 'deepseek-flash': 'xhigh' },
    callerOverride: 'allowed',
    callerAllowedLevels: ['low', 'high', 'xhigh', 'max'],
  }

  it('parses a full valid policy', () => {
    expect(parseThinkingPolicy(valid)).toEqual(valid)
  })

  it('parses a minimal policy without optional maps', () => {
    expect(parseThinkingPolicy({ version: 1, defaultLevel: 'xhigh' })).toEqual({ version: 1, defaultLevel: 'xhigh' })
  })

  it('normalizes the legacy think level inside the policy', () => {
    expect(parseThinkingPolicy({ version: 1, defaultLevel: 'think' })?.defaultLevel).toBe('medium')
  })

  it('counts a missing or non-1 version as no policy', () => {
    expect(parseThinkingPolicy(undefined)).toBeUndefined()
    expect(parseThinkingPolicy(null)).toBeUndefined()
    expect(parseThinkingPolicy('policy')).toBeUndefined()
    expect(parseThinkingPolicy([])).toBeUndefined()
    expect(parseThinkingPolicy({ ...valid, version: 2 })).toBeUndefined()
    expect(parseThinkingPolicy({ ...valid, version: '1' })).toBeUndefined()
    expect(parseThinkingPolicy({ defaultLevel: 'max' })).toBeUndefined()
  })

  it('counts an invalid defaultLevel as no policy', () => {
    expect(parseThinkingPolicy({ version: 1, defaultLevel: 'loud' })).toBeUndefined()
    expect(parseThinkingPolicy({ version: 1 })).toBeUndefined()
    expect(parseThinkingPolicy({ version: 1, defaultLevel: null })).toBeUndefined()
  })

  it('counts malformed models maps or entries as no policy', () => {
    expect(parseThinkingPolicy({ version: 1, defaultLevel: 'max', models: 'nope' })).toBeUndefined()
    expect(parseThinkingPolicy({ version: 1, defaultLevel: 'max', models: { 'deepseek-flash': 'louder' } })).toBeUndefined()
    expect(parseThinkingPolicy({ version: 1, defaultLevel: 'max', models: { 'deepseek-flash': 3 } })).toBeUndefined()
  })

  it('counts malformed callerOverride or callerAllowedLevels as no policy', () => {
    expect(parseThinkingPolicy({ ...valid, callerOverride: 'please' })).toBeUndefined()
    expect(parseThinkingPolicy({ ...valid, callerAllowedLevels: 'low' })).toBeUndefined()
    expect(parseThinkingPolicy({ ...valid, callerAllowedLevels: ['low', 'bogus'] })).toBeUndefined()
  })

  it('accepts an empty callerAllowedLevels list as a valid (deny-all) set', () => {
    expect(parseThinkingPolicy({ ...valid, callerAllowedLevels: [] })).toMatchObject({ callerAllowedLevels: [] })
  })
})

describe('isCallerLevelAllowed', () => {
  const denied = parseThinkingPolicy({ version: 1, defaultLevel: 'max' })!
  const allowedAny = parseThinkingPolicy({ version: 1, defaultLevel: 'max', callerOverride: 'allowed' })!
  const allowedSome = parseThinkingPolicy({
    version: 1,
    defaultLevel: 'max',
    callerOverride: 'allowed',
    callerAllowedLevels: ['low', 'max'],
  })!

  it('denies when callerOverride is not allowed', () => {
    expect(isCallerLevelAllowed(denied, 'low')).toBe(false)
    expect(isCallerLevelAllowed(denied, 'max')).toBe(false)
  })

  it('allows every level when no allowed set is given', () => {
    for (const level of THINKING_LEVEL_IDS) expect(isCallerLevelAllowed(allowedAny, level)).toBe(true)
  })

  it('allows only levels inside the allowed set', () => {
    expect(isCallerLevelAllowed(allowedSome, 'low')).toBe(true)
    expect(isCallerLevelAllowed(allowedSome, 'max')).toBe(true)
    expect(isCallerLevelAllowed(allowedSome, 'off')).toBe(false)
    expect(isCallerLevelAllowed(allowedSome, 'high')).toBe(false)
  })
})

describe('isLegacyDefaultThinkingLevel', () => {
  it('flags only the old medium default', () => {
    expect(isLegacyDefaultThinkingLevel('medium')).toBe(true)
    expect(isLegacyDefaultThinkingLevel('off')).toBe(false)
    expect(isLegacyDefaultThinkingLevel('high')).toBe(false)
    expect(isLegacyDefaultThinkingLevel('max')).toBe(false)
    expect(isLegacyDefaultThinkingLevel(undefined)).toBe(false)
    expect(isLegacyDefaultThinkingLevel('think')).toBe(false)
  })
})

describe('resolveEffectiveThinkingLevel', () => {
  const policy = parseThinkingPolicy({
    version: 1,
    defaultLevel: 'high',
    models: { 'deepseek-flash': 'xhigh', 'glm-5.3': 'max' },
    callerOverride: 'allowed',
    callerAllowedLevels: ['low', 'max'],
  })

  it('rule 1: without a policy the caller level wins', () => {
    expect(resolveEffectiveThinkingLevel({ callerLevel: 'low' })).toBe('low')
    expect(resolveEffectiveThinkingLevel({ callerLevel: 'off', modelId: 'deepseek-flash' })).toBe('off')
  })

  it('rule 1: without a policy and without a caller the built-in default is max', () => {
    expect(resolveEffectiveThinkingLevel({})).toBe('max')
    expect(resolveEffectiveThinkingLevel({ modelId: 'glm-5.3' })).toBe('max')
    expect(resolveEffectiveThinkingLevel({ callerLevel: 'garbage' })).toBe('max')
  })

  it('rule 2: an allowed caller level wins even when the policy maps the model differently', () => {
    expect(resolveEffectiveThinkingLevel({ callerLevel: 'low', policy, modelId: 'deepseek-flash' })).toBe('low')
    expect(resolveEffectiveThinkingLevel({ callerLevel: 'max', policy, modelId: 'glm-5.3' })).toBe('max')
  })

  it('rule 2: a caller level outside the allowed set falls through to the policy', () => {
    expect(resolveEffectiveThinkingLevel({ callerLevel: 'high', policy, modelId: 'deepseek-flash' })).toBe('xhigh')
    expect(resolveEffectiveThinkingLevel({ callerLevel: 'off', policy })).toBe('high')
  })

  it('rule 2: a caller level under a deny-all set falls through to the policy', () => {
    const locked = parseThinkingPolicy({ version: 1, defaultLevel: 'low', callerOverride: 'allowed', callerAllowedLevels: [] })
    expect(resolveEffectiveThinkingLevel({ callerLevel: 'max', policy: locked, modelId: 'glm-5.3' })).toBe('low')
    expect(resolveEffectiveThinkingLevel({ callerLevel: 'max', policy: locked, modelId: 'unknown-model' })).toBe('low')
  })

  it('rule 2: resolves per-model level before the policy default', () => {
    expect(resolveEffectiveThinkingLevel({ policy, modelId: 'deepseek-flash' })).toBe('xhigh')
    expect(resolveEffectiveThinkingLevel({ policy, modelId: 'glm-5.3' })).toBe('max')
    expect(resolveEffectiveThinkingLevel({ policy, modelId: 'some-other-model' })).toBe('high')
    expect(resolveEffectiveThinkingLevel({ policy })).toBe('high')
  })

  it('rule 2: a model id colliding with an Object.prototype name falls through to the policy', () => {
    // A plain `models` object inherits from Object.prototype, so a lookup for
    // e.g. 'constructor' would otherwise return the inherited function and
    // hand it back as a "thinking level". Only own entries may match.
    for (const trap of ['constructor', 'toString', 'hasOwnProperty']) {
      const resolved = resolveEffectiveThinkingLevel({ policy, modelId: trap })
      expect(THINKING_LEVEL_IDS).toContain(resolved)
      expect(resolved).toBe('high')
    }
  })

  it('rule 2: callers cannot override when the policy denies it', () => {
    const locked = parseThinkingPolicy({ version: 1, defaultLevel: 'xhigh', models: { 'deepseek-flash': 'low' } })
    expect(resolveEffectiveThinkingLevel({ callerLevel: 'off', policy: locked, modelId: 'deepseek-flash' })).toBe('low')
    expect(resolveEffectiveThinkingLevel({ callerLevel: 'low', policy: locked })).toBe('xhigh')
  })

  it('rule 3: an invalid policy counts as no policy', () => {
    expect(resolveEffectiveThinkingLevel({ callerLevel: 'high', policy: { version: 2, defaultLevel: 'low' } })).toBe('high')
    expect(resolveEffectiveThinkingLevel({ policy: 'garbage' })).toBe('max')
    expect(resolveEffectiveThinkingLevel({ policy: undefined, modelId: 'deepseek-flash' })).toBe('max')
  })

  it('rule 3: a partially malformed policy is dropped entirely, never half-applied', () => {
    const broken = { version: 1, defaultLevel: 'high', models: { 'deepseek-flash': 'bogus' } }
    expect(resolveEffectiveThinkingLevel({ policy: broken, modelId: 'deepseek-flash' })).toBe('max')
    expect(resolveEffectiveThinkingLevel({ callerLevel: 'medium', policy: broken, modelId: 'deepseek-flash' })).toBe('medium')
  })

  it('a stored legacy medium with no caller override resolves like "unspecified"', () => {
    // Old sessions persisted 'medium' (the pre-POO-435 default); no UI could
    // set it deliberately, so the load path drops the stored field and
    // resolves with no caller level at all.
    expect(resolveEffectiveThinkingLevel({ modelId: 'deepseek-flash' })).toBe('max')
    expect(resolveEffectiveThinkingLevel({ policy, modelId: 'deepseek-flash' })).toBe('xhigh')
    expect(resolveEffectiveThinkingLevel({ policy, modelId: 'glm-5.3' })).toBe('max')
    // A caller who EXPLICITLY passes medium still gets medium (rule 1) —
    // only the stored-without-override shape is treated as the old default.
    expect(resolveEffectiveThinkingLevel({ callerLevel: 'medium', modelId: 'deepseek-flash' })).toBe('medium')
    // Any other stored level without an override is kept as the caller level.
    expect(resolveEffectiveThinkingLevel({ callerLevel: 'high', modelId: 'deepseek-flash' })).toBe('high')
  })

  it('normalizes legacy think before resolving', () => {
    expect(normalizeThinkingLevel('think')).toBe('medium')
    // An explicitly configured legacy 'think' acts as an explicit medium request.
    expect(resolveEffectiveThinkingLevel({ callerLevel: 'think' })).toBe('medium')
  })
})

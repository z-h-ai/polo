import { describe, expect, it } from 'bun:test'
import { SettingsManager } from '@mariozechner/pi-coding-agent'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  COMPACTION_KEEP_RECENT_TOKENS,
  COMPACTION_THRESHOLD_BUFFER_TOKENS,
  COMPACTION_MODEL_OVERRIDES,
  deriveCompactionParams,
  mergeSummaryInstructions,
  resolveCompactionModelOverride,
  SUMMARY_FOCUS_INSTRUCTIONS,
  type CompactionModelShape,
} from './compaction-policy.ts'
import { createPoloRetrySettingsManager } from '../retry-policy.ts'
import { TURN_RUNTIME_FLAGS } from '../../../shared/src/turn-runtime-flags.ts'

/**
 * POO-569 B0 — the per-model compaction policy. The snapshot rows pin the
 * plan §5 parameter table (每模型参数表): the shipped formulas must keep
 * reproducing these numbers or the plan's cost/threshold analysis is void.
 */

/** floor(0.8 × reserve) — the SDK's own summary request cap (compaction.js:433). */
const summaryCap = (reserveTokens: number): number => Math.floor(0.8 * reserveTokens)

describe('POO-569 B0 deriveCompactionParams — plan §5 parameter table', () => {
  const row = (
    model: CompactionModelShape,
  ): { threshold: number; outputReserve: number; summaryReserve: number; summaryCap: number; keepRecent: number } | null => {
    const p = deriveCompactionParams(model)
    if (!p) return null
    // The absolute threshold the plan table lists: max(0, window − thresholdReserve).
    return {
      threshold: Math.max(0, model.contextWindow! - p.thresholdReserveTokens),
      outputReserve: p.outputReserveTokens,
      summaryReserve: p.summaryReserveTokens,
      summaryCap: summaryCap(p.summaryReserveTokens),
      keepRecent: p.keepRecentTokens,
    }
  }

  it('managed deepseek/glm rows (131072 window)', () => {
    // deepseek-flash family: maxTokens 65536; glm family: 131072 — same derived row.
    expect(row({ id: 'deepseek-flash', contextWindow: 131_072, maxTokens: 65_536 })).toEqual({
      threshold: 97_072, outputReserve: 21_000, summaryReserve: 21_000, summaryCap: 16_800, keepRecent: 20_000,
    })
    expect(row({ id: 'glm-5.3', contextWindow: 131_072, maxTokens: 131_072 })).toEqual({
      threshold: 97_072, outputReserve: 21_000, summaryReserve: 21_000, summaryCap: 16_800, keepRecent: 20_000,
    })
    // managed unregistered output model: maxTokens falls to the 32000 default.
    expect(row({ id: 'some-other-managed', contextWindow: 131_072, maxTokens: 32_000 })).toEqual({
      threshold: 97_072, outputReserve: 21_000, summaryReserve: 21_000, summaryCap: 16_800, keepRecent: 20_000,
    })
    expect(row({ id: 'managed-no-max', contextWindow: 131_072 })).toEqual({
      threshold: 97_072, outputReserve: 21_000, summaryReserve: 21_000, summaryCap: 16_800, keepRecent: 20_000,
    })
  })

  it('claude sonnet/haiku (200k) and opus (1M) rows', () => {
    expect(row({ id: 'claude-sonnet-4-5', contextWindow: 200_000, maxTokens: 64_000 })).toEqual({
      threshold: 166_000, outputReserve: 21_000, summaryReserve: 21_000, summaryCap: 16_800, keepRecent: 20_000,
    })
    expect(row({ id: 'claude-opus-4-7', contextWindow: 1_000_000, maxTokens: 128_000 })).toEqual({
      threshold: 907_000, outputReserve: 80_000, summaryReserve: 32_768, summaryCap: 26_214, keepRecent: 20_000,
    })
  })

  it('gpt-5 family and kimi rows', () => {
    expect(row({ id: 'gpt-5', contextWindow: 400_000, maxTokens: 128_000 })).toEqual({
      threshold: 355_000, outputReserve: 32_000, summaryReserve: 32_000, summaryCap: 25_600, keepRecent: 20_000,
    })
    expect(row({ id: 'gpt-5.5', contextWindow: 272_000, maxTokens: 128_000 })).toEqual({
      threshold: 237_240, outputReserve: 21_760, summaryReserve: 21_760, summaryCap: 17_408, keepRecent: 20_000,
    })
    expect(row({ id: 'kimi-k2.5', contextWindow: 262_144, maxTokens: 262_144 })).toEqual({
      threshold: 228_144, outputReserve: 21_000, summaryReserve: 21_000, summaryCap: 16_800, keepRecent: 20_000,
    })
  })

  it('gemini (1M window, 64k output) row', () => {
    expect(row({ id: 'gemini-3-pro', contextWindow: 1_048_576, maxTokens: 65_536 })).toEqual({
      threshold: 970_040, outputReserve: 65_536, summaryReserve: 32_768, summaryCap: 26_214, keepRecent: 20_000,
    })
  })

  it('small-output and tiny-window rows clamp to the window', () => {
    // 128k window with a 16k output ceiling (gpt-5.x-chat-latest shape).
    expect(row({ id: 'gpt-5.2-chat-latest', contextWindow: 128_000, maxTokens: 16_384 })).toEqual({
      threshold: 98_616, outputReserve: 16_384, summaryReserve: 16_384, summaryCap: 13_107, keepRecent: 20_000,
    })
    // 128k window with a 4096 output: both reserves clamp to the output.
    expect(row({ id: 'small-output', contextWindow: 128_000, maxTokens: 4_096 })).toEqual({
      threshold: 110_904, outputReserve: 4_096, summaryReserve: 4_096, summaryCap: 3_276, keepRecent: 20_000,
    })
    // Window smaller than the buffer: the absolute threshold clamps to 0 —
    // any occupancy is "near".
    const tiny = row({ id: 'tiny', contextWindow: 8_192, maxTokens: 8_192 })!
    expect(tiny.threshold).toBe(0)
    expect(tiny.summaryReserve).toBe(8_192)
    expect(tiny.summaryCap).toBe(6_553)
  })

  it('every derived row keeps the cut point at the SDK default', () => {
    expect(COMPACTION_KEEP_RECENT_TOKENS).toBe(20_000)
    for (const model of [
      { id: 'deepseek-flash', contextWindow: 131_072, maxTokens: 65_536 },
      { id: 'claude-opus-4-7', contextWindow: 1_000_000, maxTokens: 128_000 },
      { id: 'tiny', contextWindow: 2_000 },
    ]) {
      expect(deriveCompactionParams(model)?.keepRecentTokens).toBe(20_000)
    }
  })
})

describe('POO-569 B0 clamps and fallbacks', () => {
  it('no model / windowless model → null (caller falls back to the pre-policy values)', () => {
    expect(deriveCompactionParams(undefined)).toBeNull()
    expect(deriveCompactionParams(null)).toBeNull()
    expect(deriveCompactionParams({ id: 'x' })).toBeNull()
    expect(deriveCompactionParams({ id: 'x', contextWindow: 0 })).toBeNull()
    expect(deriveCompactionParams({ id: 'x', maxTokens: 65_536 })).toBeNull()
  })

  it('threshold reserve is min(outReserve, window) + the fixed buffer', () => {
    const p = deriveCompactionParams({ id: 'deepseek-flash', contextWindow: 131_072, maxTokens: 65_536 })!
    expect(p.thresholdReserveTokens).toBe(21_000 + COMPACTION_THRESHOLD_BUFFER_TOKENS)
    // Window smaller than the floor: outReserve itself stays at the 21000
    // floor (the plan formula never window-clamps it); only the THRESHOLD
    // reserve takes min(outReserve, window) so the reserve form stays
    // meaningful — the absolute threshold max(0, window − reserve) clamps 0.
    const tiny = deriveCompactionParams({ id: 'tiny', contextWindow: 2_000 })!
    expect(tiny.outputReserveTokens).toBe(21_000)
    expect(tiny.thresholdReserveTokens).toBe(2_000 + COMPACTION_THRESHOLD_BUFFER_TOKENS)
  })

  it('override table resolves exact id first, then the longest base- prefix', () => {
    expect(COMPACTION_MODEL_OVERRIDES).toEqual({}) // 初版为空 — a row here must come with a misreporting model
    expect(resolveCompactionModelOverride('glm-5.3')).toBeUndefined()
    expect(resolveCompactionModelOverride(undefined)).toBeUndefined()
    expect(resolveCompactionModelOverride('pi/deepseek-flash')).toBeUndefined()
    // The resolution order, exercised through a locally patched table.
    const original = { ...COMPACTION_MODEL_OVERRIDES }
    try {
      Object.assign(COMPACTION_MODEL_OVERRIDES as Record<string, unknown>, {
        'glm': { maxOutputTokens: 8_000 },
        'glm-5.3': { maxOutputTokens: 16_000 },
      })
      expect(resolveCompactionModelOverride('glm-5.3')!.maxOutputTokens).toBe(16_000) // exact beats prefix
      expect(resolveCompactionModelOverride('glm-5.3-flash-0203')!.maxOutputTokens).toBe(16_000) // longest prefix
      expect(resolveCompactionModelOverride('glm-other')!.maxOutputTokens).toBe(8_000)
      const derived = deriveCompactionParams({ id: 'glm-5.3-flash-0203', contextWindow: 131_072 })!
      expect(derived.maxOutputTokens).toBe(16_000)
    } finally {
      for (const key of Object.keys(COMPACTION_MODEL_OVERRIDES)) delete (COMPACTION_MODEL_OVERRIDES as Record<string, unknown>)[key]
      Object.assign(COMPACTION_MODEL_OVERRIDES as Record<string, unknown>, original)
    }
  })
})

describe('POO-569 B0 retry-policy pin integration', () => {
  let root: string
  const makeDirs = () => {
    root = mkdtempSync(join(tmpdir(), 'pi-compaction-policy-'))
    const cwd = join(root, 'workspace')
    const agentDir = join(root, 'agent')
    mkdirSync(cwd, { recursive: true })
    mkdirSync(agentDir, { recursive: true })
    return { cwd, agentDir }
  }

  it('with a model closure the pinned settings carry the DERIVED values (flag on)', () => {
    const { cwd, agentDir } = makeDirs()
    let model: CompactionModelShape | undefined = { id: 'deepseek-flash', contextWindow: 131_072, maxTokens: 65_536 }
    const manager = createPoloRetrySettingsManager(cwd, agentDir, () => model)
    expect(manager.getCompactionSettings()).toEqual({
      enabled: false,
      reserveTokens: 21_000, // the SUMMARY reserve — the threshold never goes through here
      keepRecentTokens: 20_000,
    })
    // The closure reads LIVE: a mid-session model switch retunes the next read.
    model = { id: 'claude-opus-4-7', contextWindow: 1_000_000, maxTokens: 128_000 }
    expect(manager.getCompactionSettings()).toEqual({
      enabled: false,
      reserveTokens: 32_768,
      keepRecentTokens: 20_000,
    })
    rmSync(root, { recursive: true, force: true })
  })

  it('closure returning no usable model → the settings-file values flow through (SDK-default fallback)', () => {
    const { cwd, agentDir } = makeDirs()
    writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({
      compaction: { enabled: true, reserveTokens: 12345, keepRecentTokens: 6789 },
    }), 'utf-8')
    const manager = createPoloRetrySettingsManager(cwd, agentDir, () => undefined)
    expect(manager.getCompactionSettings()).toEqual({
      enabled: false,
      reserveTokens: 12_345,
      keepRecentTokens: 6_789,
    })
    expect(manager.getCompactionEnabled()).toBe(false)
    rmSync(root, { recursive: true, force: true })
  })

  it('flag off → the pinned manager keeps the pre-policy behaviour even with a closure', () => {
    const { cwd, agentDir } = makeDirs()
    const originalFlag = TURN_RUNTIME_FLAGS.modelCompactionPolicy
    try {
      (TURN_RUNTIME_FLAGS as Record<string, unknown>).modelCompactionPolicy = false
      let model: CompactionModelShape | undefined = { id: 'deepseek-flash', contextWindow: 131_072, maxTokens: 65_536 }
      const manager = createPoloRetrySettingsManager(cwd, agentDir, () => model)
      expect(manager.getCompactionSettings()).toEqual({
        enabled: false,
        reserveTokens: 16_384, // SDK default — the pre-policy value
        keepRecentTokens: 20_000,
      })
    } finally {
      (TURN_RUNTIME_FLAGS as Record<string, unknown>).modelCompactionPolicy = originalFlag
    }
    rmSync(root, { recursive: true, force: true })
  })

  it('a bare SettingsManager without the pin still reports the SDK defaults (control)', () => {
    const { cwd, agentDir } = makeDirs()
    const plain = SettingsManager.create(cwd, agentDir)
    expect(plain.getCompactionSettings().reserveTokens).toBe(16_384)
    expect(plain.getCompactionSettings().keepRecentTokens).toBe(20_000)
    rmSync(root, { recursive: true, force: true })
  })
})

describe('POO-570 C2 summary focus instructions', () => {
  it('the default focus carries the three clauses (verbatim quote / exact paths / plan + saved paths)', () => {
    const text = SUMMARY_FOCUS_INSTRUCTIONS;
    expect(text).toContain('verbatim');
    expect(text).toContain('exactly as written');
    expect(text).toContain('approved plan');
    expect(text).toContain('saved on disk');
    // Three sentences — nothing else rides along.
    expect(text.split(/(?<=\.)\s+/)).toHaveLength(3);
  });

  it('mergeSummaryInstructions: both empty → undefined (the pre-C2 request shape)', () => {
    expect(mergeSummaryInstructions(undefined, undefined)).toBeUndefined();
    expect(mergeSummaryInstructions('', '   ')).toBeUndefined();
  });

  it('one-shot only / base only pass through verbatim', () => {
    expect(mergeSummaryInstructions('特别保留 XX', undefined)).toBe('特别保留 XX');
    expect(mergeSummaryInstructions(undefined, SUMMARY_FOCUS_INSTRUCTIONS)).toBe(SUMMARY_FOCUS_INSTRUCTIONS);
  });

  it('/compact 一句话与默认提示合并不互相覆盖 (CSU-03)', () => {
    const merged = mergeSummaryInstructions('特别保留 XX', SUMMARY_FOCUS_INSTRUCTIONS)!;
    expect(merged).toContain('特别保留 XX');
    expect(merged).toContain('verbatim');
    // The one-shot comes first (the user's sentence leads), joined by a blank line.
    expect(merged.startsWith('特别保留 XX\n\n')).toBe(true);
  });

  it('App SDK instructions ride AS-IS — the merge never appends the default to them', () => {
    const sdk = 'Follow the app compaction policy: keep tool schemas.';
    expect(mergeSummaryInstructions(undefined, sdk)).toBe(sdk);
    expect(mergeSummaryInstructions('whisper mode', sdk)).toBe(`whisper mode\n\n${sdk}`);
    expect(mergeSummaryInstructions(undefined, sdk)).not.toContain('verbatim');
  });
})

import { describe, it, expect } from 'bun:test';
import { deriveLabelIdBase, generateLabelId } from '../id.ts';
import { isValidLabelIdFormat } from '../storage.ts';

/**
 * POO-510: non-English label names must get stable, unique, format-valid ids.
 *
 * The ids generated here are PERSISTED (labels/config.json + session
 * headers). The algorithm must never change once shipped — changing it
 * changes every existing workspace's label ids. The golden vectors below pin
 * the exact outputs; 编号会持久化，算法不能变；改这里等于改所有用户的编号。
 */
describe('deriveLabelIdBase', () => {
  it('keeps the legacy slug rule for English names (byte-for-byte)', () => {
    expect(deriveLabelIdBase('Morning Briefing')).toBe('morning-briefing');
    expect(deriveLabelIdBase('Bug')).toBe('bug');
    expect(deriveLabelIdBase('  Up  Per  ')).toBe('up-per');
  });

  it('Chinese names get a u- hash id: 18 chars, format-valid', () => {
    for (const name of ['已完成', '待跟进', '中文标签探针']) {
      const id = deriveLabelIdBase(name);
      expect(id.startsWith('u-')).toBe(true);
      expect(id).toHaveLength(18);
      expect(isValidLabelIdFormat(id)).toBe(true);
    }
  });

  it('GOLDEN VECTORS — 编号会持久化，算法不能变；改这里等于改所有用户的编号', () => {
    expect(deriveLabelIdBase('已完成')).toBe('u-9d9f64a463a98f2b');
    expect(deriveLabelIdBase('待跟进')).toBe('u-152bce79a16b03b6');
    expect(deriveLabelIdBase('中文标签探针')).toBe('u-5b81d301e468489c');
  });

  it('same name → same id (stable), different names → different ids', () => {
    expect(deriveLabelIdBase('已完成')).toBe(deriveLabelIdBase('已完成'));
    const ids = new Set([deriveLabelIdBase('已完成'), deriveLabelIdBase('待跟进'), deriveLabelIdBase('中文标签探针')]);
    expect(ids.size).toBe(3);
  });

  it('symbol-only names still get a non-empty id', () => {
    const id = deriveLabelIdBase('!!!');
    expect(id.startsWith('u-')).toBe(true);
    expect(isValidLabelIdFormat(id)).toBe(true);
  });

  it('NFC and NFD spellings of é produce the SAME id', () => {
    const nfc = 'caf\u00e9'; // composed é
    const nfd = 'cafe\u0301'; // e + combining acute
    expect(deriveLabelIdBase(nfc)).toBe(deriveLabelIdBase(nfd));
    expect(deriveLabelIdBase('\u00e9')).toBe(deriveLabelIdBase('e\u0301'));
  });
});

describe('generateLabelId', () => {
  it('throws on empty/whitespace names', () => {
    expect(() => generateLabelId('', new Set())).toThrow('Label name cannot be empty');
    expect(() => generateLabelId('   ', new Set())).toThrow('Label name cannot be empty');
  });

  it('appends -2 on collision and the result stays format-valid', () => {
    const base = deriveLabelIdBase('已完成');
    const id = generateLabelId('已完成', new Set([base]));
    expect(id).toBe(`${base}-2`);
    expect(isValidLabelIdFormat(id)).toBe(true);
    // Each round restarts from the base: -3, -4 …
    expect(generateLabelId('已完成', new Set([base, `${base}-2`]))).toBe(`${base}-3`);
  });

  it('returns the base unchanged when no collision', () => {
    expect(generateLabelId('已完成', new Set())).toBe(deriveLabelIdBase('已完成'));
    expect(generateLabelId('Morning Briefing', new Set())).toBe('morning-briefing');
  });
});

// ============================================================
// Differential test vs the LEGACY slug rule (POO-510 review round 3)
//
// The pre-POO-510 helper, copied VERBATIM from the old crud.ts
// (generateLabelSlug) — this is now the only place it exists, kept as the
// byte-for-byte reference. English-name label ids are persisted data: as long
// as the legacy slug was non-empty, the new deriveLabelIdBase MUST return it
// unchanged; when the legacy slug was empty (symbol-only names, where the old
// code produced the broken '' id) the new base must be non-empty and
// format-valid.
// ============================================================

function legacyGenerateLabelSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .substring(0, 30);
}

/** Deterministic PRNG so the random corpus is identical on every run. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('deriveLabelIdBase vs the legacy slug rule (differential)', () => {
  const inputs: string[] = [];

  // Every printable ASCII single character (space .. tilde).
  for (let code = 32; code <= 126; code++) inputs.push(String.fromCharCode(code));

  // Two-character combinations sampled over a hostile alphabet.
  const alphabet = ['a', 'Z', '5', '-', ' ', '.', '!', '~'];
  for (const x of alphabet) {
    for (const y of alphabet) inputs.push(x + y);
  }

  // Fixed-seed random printable-ASCII strings, 0..48 chars (spaces,
  // punctuation, digits, mixed case — the shapes legacy labels had).
  const rand = mulberry32(0x504f4f31);
  const chars: string[] = [];
  for (let code = 32; code <= 126; code++) chars.push(String.fromCharCode(code));
  for (let i = 0; i < 300; i++) {
    const len = Math.floor(rand() * 49);
    let s = '';
    for (let j = 0; j < len; j++) s += chars[Math.floor(rand() * chars.length)]!;
    inputs.push(s);
  }

  // Handpicked legacy-boundary shapes (truncation at 30, trailing hyphens).
  inputs.push('', 'a'.repeat(29) + ' b', 'a'.repeat(30) + ' b', 'Bug 42', 'MI/UX research');

  it('legacy slug non-empty → byte-identical; legacy slug empty → non-empty valid id', () => {
    for (const name of inputs) {
      const legacy = legacyGenerateLabelSlug(name);
      const actual = deriveLabelIdBase(name);
      if (legacy !== '') {
        expect(actual).toBe(legacy);
      } else {
        expect(actual).not.toBe('');
        expect(isValidLabelIdFormat(actual)).toBe(true);
      }
    }
  });
});

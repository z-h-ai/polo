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

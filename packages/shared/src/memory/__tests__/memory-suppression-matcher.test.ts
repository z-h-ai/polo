/**
 * POO-260 — 抑制匹配器契约向量（V-D2-13～17 镜像，契约 r1 §3/§4；两仓同一
 * 组向量）。P2 review：按契约两臂口径重写后的钉值——子串臂走去空白形态、
 * Jaccard 臂两侧同用折叠形态（V-D2-17：折叠 0.286 不命中；去空白 0.667
 * **不采用**——若采用即假阳）。
 */
import { describe, expect, it } from 'bun:test';

import {
  isMemorySuppressed,
  normalizeSuppressionFolded,
  normalizeSuppressionStripped,
  suppressionJaccard,
} from '../matcher.ts';

describe('抑制匹配器两臂（契约 V-D2-13～17 镜像）', () => {
  it('V-D2-13 空格差异：子串臂（去空白形态）命中', () => {
    expect(isMemorySuppressed('每周三开周会的安排', [
      { matchKind: 'text', fingerprint: 'f13', displayText: '每周三开周会' },
    ])).toBe(true);
  });

  it('V-D2-14 标点差异：归一化去标点后命中', () => {
    expect(isMemorySuppressed('别再提醒我吃药', [
      { matchKind: 'text', fingerprint: 'f14', displayText: '别再提醒我，吃药！' },
    ])).toBe(true);
  });

  it('V-D2-15 完全相同：命中', () => {
    expect(isMemorySuppressed('接口设计评审结论', [
      { matchKind: 'text', fingerprint: 'f15', displayText: '接口设计评审结论' },
    ])).toBe(true);
  });

  it('V-D2-16 不相似负向：两臂都不命中', () => {
    expect(isMemorySuppressed('午餐订哪家外卖比较好', [
      { matchKind: 'text', fingerprint: 'f16', displayText: '接口设计方案评审' },
    ])).toBe(false);
  });

  it('V-D2-17 Jaccard 折叠裁决：折叠 0.286 不命中；去空白 0.667 不采用', () => {
    const foldedA = normalizeSuppressionFolded('周报 季度 总结 报告');
    const foldedB = normalizeSuppressionFolded('周报和季度总结报告');
    const jaccardFolded = suppressionJaccard(foldedA, foldedB);
    // 折叠形态 J=0.286（≈5/18）< 0.6 → 不命中。
    expect(jaccardFolded).toBeLessThan(0.6);
    expect(isMemorySuppressed('周报和季度总结报告', [
      { matchKind: 'text', fingerprint: 'f17', displayText: '周报 季度 总结 报告' },
    ])).toBe(false);
  });

  it('归一化形状：折叠保留单空格、标点删除不补空格；去空白移除全部空白', () => {
    expect(normalizeSuppressionFolded('每周三 开 周 会！')).toBe('每周三 开 周 会');
    expect(normalizeSuppressionStripped('每周三 开 周 会！')).toBe('每周三开周会');
  });

  it('V-D2-18 归一化判别：标点删除不补空格（补空格实现会得带空格串）', () => {
    // 契约复核收-4 写死：'回复用中文，简洁。谢谢！' 折叠＝'回复用中文简洁谢谢'。
    expect(normalizeSuppressionFolded('回复用中文，简洁。谢谢！')).toBe('回复用中文简洁谢谢');
    expect(isMemorySuppressed('回复用中文简洁谢谢', [
      { matchKind: 'text', fingerprint: 'f18', displayText: '回复用中文，简洁。谢谢！' },
    ])).toBe(true);
  });

  it('短抑制不设运行期门槛（账本侧已强制 ≥4）：字面子串仍按语义判定', () => {
    // 归一化后 <4 的抑制值：子串臂字面判断（'abc' in 'abcdef'）照常命中——
    // 契约把长度门槛放在账本创建侧，匹配器不重复设防。
    expect(isMemorySuppressed('abcdef', [
      { matchKind: 'text', fingerprint: '', displayText: 'abc' },
    ])).toBe(true);
  });

  it('⑥空针守卫：displayText 归一化为空 → 该条跳过、不抑制', () => {
    // 纯标点/纯空白 displayText 归一化为空串——没有守卫时子串臂
    // includes('') 对任意候选恒真，会把整条记忆误判成抑制。
    expect(isMemorySuppressed('任意正常内容', [
      { matchKind: 'text', fingerprint: 'f-empty', displayText: '！！！' },
    ])).toBe(false);
    expect(isMemorySuppressed('任意正常内容', [
      { matchKind: 'text', fingerprint: 'f-empty', displayText: '   ' },
    ])).toBe(false);
    // 同候选配一条正常抑制值仍照常命中（守卫只跳过空针那条）。
    expect(isMemorySuppressed('任意正常内容', [
      { matchKind: 'text', fingerprint: 'f-empty', displayText: '   ' },
      { matchKind: 'text', fingerprint: 'f-ok', displayText: '任意正常内容' },
    ])).toBe(true);
  });

  it('exact_fingerprint 精确相等；空清单恒 false', () => {
    expect(isMemorySuppressed('任意内容', [
      { matchKind: 'exact_fingerprint', fingerprint: 'fp-1', displayText: '' },
    ], 'fp-1')).toBe(true);
    expect(isMemorySuppressed('任意内容', [
      { matchKind: 'exact_fingerprint', fingerprint: 'fp-1', displayText: '' },
    ], 'fp-other')).toBe(false);
    expect(isMemorySuppressed('任意内容', [])).toBe(false);
  });
});

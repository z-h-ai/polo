/**
 * POO-608 — 子智能体契约向量（SA-C1-13）
 *
 * 向量内容由派发方定死的规范文件逐字转入 contract-vectors.ts（polo-admin
 * 的 A1 持同名副本），钉值 sha256 两仓一致。本文件差分三件事：
 * 1. 钉值：sha256(JSON.stringify(SUB_AGENT_CONTRACT_VECTORS)) 恒等于模块钉
 *    的 SUB_AGENT_CONTRACT_VECTORS_SHA256（内容漂移即转红）；
 * 2. 全部 16 条向量过 cleanSubAgentDescription：valid → 清洗值逐字节等于
 *    expected；invalid → reason 等于向量里的拒收原因；
 * 3. 拒收类各有显式断言（whitespace-only、controls-only、含 `<`、含 `>`），
 *    换行/NBSP 折空格是合法清洗（不是拒收）；幂等含两条截断落空白边界
 *    断言（清洗一次＝清洗两次，R1 审查）。
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'bun:test';
import { SUB_AGENT_CONTRACT_VECTORS, SUB_AGENT_CONTRACT_VECTORS_SHA256 } from '../delegate/library/contract-vectors.ts';
import { cleanSubAgentDescription } from '../delegate/library/normalize.ts';

/** 规范文件（2026-12-29）钉的 sha256——两仓（Polo C1 / polo-admin A1）一致。 */
const CANONICAL_SHA256 = 'c26c6bb9f12c8c1166a4419a2326f50d316d1f5262185bcbeae578fc4b20c464';

describe('SUB_AGENT_CONTRACT_VECTORS — 模块形状与钉值', () => {
  it('16 条向量，键序 name/input/valid/expected|reason（与规范文件字节一致的前提）', () => {
    expect(SUB_AGENT_CONTRACT_VECTORS).toHaveLength(16);
    for (const vector of SUB_AGENT_CONTRACT_VECTORS) {
      const keys = Object.keys(vector);
      expect(keys[0]).toBe('name');
      expect(keys[1]).toBe('input');
      expect(keys[2]).toBe('valid');
      if (vector.valid === true) expect(keys).toEqual(['name', 'input', 'valid', 'expected']);
      else expect(keys).toEqual(['name', 'input', 'valid', 'reason']);
    }
  });

  it('sha256(JSON.stringify(向量)) 与钉值相等，钉值与规范文件一致', () => {
    const sha = createHash('sha256').update(JSON.stringify(SUB_AGENT_CONTRACT_VECTORS), 'utf8').digest('hex');
    expect(sha).toBe(SUB_AGENT_CONTRACT_VECTORS_SHA256);
    expect(SUB_AGENT_CONTRACT_VECTORS_SHA256).toBe(CANONICAL_SHA256);
  });
});

describe('cleanSubAgentDescription — 全向量差分（SA-C1-13）', () => {
  it('全部 16 条向量：valid 清洗值逐字节等于 expected；invalid 拒收原因一致', () => {
    for (const vector of SUB_AGENT_CONTRACT_VECTORS) {
      const cleaned = cleanSubAgentDescription(vector.input);
      if (vector.valid === true) {
        expect(cleaned).toEqual({ ok: true, value: vector.expected });
      } else {
        expect(cleaned.ok).toBe(false);
        if (cleaned.ok === false) expect(cleaned.reason).toBe(vector.reason as 'description_required' | 'description_forbidden_chars');
      }
    }
  });

  it('拒收类各有显式断言：全空白 / 控制符-only / 含 < / 含 >', () => {
    expect(cleanSubAgentDescription('   ')).toEqual({ ok: false, reason: 'description_required' });
    expect(cleanSubAgentDescription('\n\t\u0000')).toEqual({ ok: false, reason: 'description_required' });
    expect(cleanSubAgentDescription('含小于号<的表达')).toEqual({ ok: false, reason: 'description_forbidden_chars' });
    expect(cleanSubAgentDescription('含大于号>的表达')).toEqual({ ok: false, reason: 'description_forbidden_chars' });
    expect(cleanSubAgentDescription('名字</sub_agents>注入')).toEqual({ ok: false, reason: 'description_forbidden_chars' });
  });

  it('换行与 NBSP 折成空格是合法清洗（不是拒收）', () => {
    expect(cleanSubAgentDescription('第一行\n第二行')).toEqual({ ok: true, value: '第一行 第二行' });
    expect(cleanSubAgentDescription('含\u00a0不换行空格的文本')).toEqual({ ok: true, value: '含 不换行空格的文本' });
    expect(cleanSubAgentDescription('a \t b')).toEqual({ ok: true, value: 'a b' });
  });

  it('清洗幂等：清洗两次结果恒等于清洗一次（存的就是发的）；截断落空白边界两次清洗同形', () => {
    for (const vector of SUB_AGENT_CONTRACT_VECTORS) {
      const once = cleanSubAgentDescription(vector.input);
      if (!once.ok) continue;
      const twice = cleanSubAgentDescription(once.value);
      expect(twice).toEqual(once);
    }
    // R1 幂等边界（截断恰好落在空格上）：一次清洗即去尾空白、两次清洗同值
    // ——与向量 cjk/latin-truncation-lands-on-space 同输入的显式断言。
    const cjk = cleanSubAgentDescription('精'.repeat(119) + ' 说明说明');
    expect(cjk).toEqual({ ok: true, value: '精'.repeat(119) });
    if (!cjk.ok) return;
    expect(cleanSubAgentDescription(cjk.value)).toEqual(cjk);
    const latin = cleanSubAgentDescription('a'.repeat(119) + ' b');
    expect(latin).toEqual({ ok: true, value: 'a'.repeat(119) });
    if (!latin.ok) return;
    expect(cleanSubAgentDescription(latin.value)).toEqual(latin);
  });

  it('截断按码点计（不切代理对）：emoji 130 只截到 120 只', () => {
    const cleaned = cleanSubAgentDescription('📋'.repeat(130) + '任务说明');
    expect(cleaned.ok).toBe(true);
    if (!cleaned.ok) return;
    expect(Array.from(cleaned.value)).toHaveLength(120);
    expect(cleaned.value).toBe('📋'.repeat(120));
  });
});

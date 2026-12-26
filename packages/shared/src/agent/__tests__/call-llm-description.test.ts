/**
 * POO-533 — call_llm 描述条件化（M10）：至少一档已配置（allowDelegate 开）
 * 时工具描述不含 miniModel 型号名，改写为按档位默认；两档都没配时保持
 * 现状逐字节一致。
 */
import { describe, expect, it } from 'bun:test';

// The patch lives in the private buildSessionToolDefs; the observable
// surface is the Pi proxy defs it returns. Build a bare agent the same way
// project-automations-visibility.test.ts does.
const { PiAgent } = await import('../pi-agent.ts');
const { getSessionToolProxyDefs } = await import('../backend/pi/session-tool-defs.ts');
const { createMockBackendConfig } = await import('./test-utils.ts');

function buildAgentWith(miniModel: string | undefined, allowDelegate: boolean) {
  const config = createMockBackendConfig({ miniModel });
  const agent = new PiAgent(config);
  (agent as unknown as { allowDelegate: boolean }).allowDelegate = allowDelegate;
  // The private method is the exact surface sendSessionToolRegistration uses.
  return (agent as unknown as { buildSessionToolDefs: () => ReturnType<typeof getSessionToolProxyDefs> }).buildSessionToolDefs();
}

describe('call_llm description patch (POO-533 M10)', () => {
  it('allowDelegate 开（≥1 档已配置）时描述不含 miniModel 型号名', () => {
    const defs = buildAgentWith('pi/test-fast-model', true);
    const callLlm = defs.find(d => d.name === 'mcp__session__call_llm');
    expect(callLlm).toBeDefined();
    expect(callLlm!.description).not.toContain('pi/test-fast-model');
    expect(callLlm!.description).not.toContain('Default fast model for this session');
    expect(callLlm!.description).toContain('tier default');
  });

  it('allowDelegate 关（两档都没配）时保持现状：描述带 miniModel 型号名', () => {
    const defs = buildAgentWith('pi/test-fast-model', false);
    const callLlm = defs.find(d => d.name === 'mcp__session__call_llm');
    expect(callLlm).toBeDefined();
    expect(callLlm!.description).toContain('Default fast model for this session: pi/test-fast-model');
  });

  it('工具参数 schema 与描述主体不回归（call_llm 契约不变）', () => {
    const defs = buildAgentWith('pi/test-fast-model', true);
    const callLlm = defs.find(d => d.name === 'mcp__session__call_llm');
    expect(callLlm!.description).toContain('Invoke a secondary LLM');
    // 省钱用小模型指引已删（M10）。
    expect(callLlm!.description).not.toContain('Cost optimization');
    expect(callLlm!.description).not.toContain('smaller model');
  });
});

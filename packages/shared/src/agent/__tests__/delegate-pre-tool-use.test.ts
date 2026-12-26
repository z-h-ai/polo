/**
 * POO-533 — delegate 预执行放行（H2）：两通道的 delegate 在 pre-tool-use
 * 管线里被放行到主进程执行入口，而不是被当作普通会话工具拦下。
 *
 * Pi 通道：`runPreToolUseChecks({ toolName: 'mcp__session__delegate' })`
 * 返回 `delegate_intercept`，`pi-agent.ts` 的 switch 放行。
 * Claude 通道：同一份管线产物，`claude-agent.ts` 的 PreToolUse 翻译经
 * `isClaudeInProcessSessionToolIntercept`（卡 5 接线）放行——本文件钉住
 * 「管线的产物形状」与「两通道的放行判定」是共同契约。
 */
import { describe, expect, it } from 'bun:test';
import { runPreToolUseChecks } from '../core/pre-tool-use.ts';
import { isClaudeInProcessSessionToolIntercept } from '../claude-agent.ts';

function baseInput(toolName: string) {
  return {
    toolName,
    input: { title: 'x', task: 'y', tier: 'runner' } as Record<string, unknown>,
    sessionId: 'sess',
    permissionMode: 'allow-all' as const,
    workspaceRootPath: '/tmp/ws',
    workspaceId: 'ws',
    activeSourceSlugs: [],
    allSourceSlugs: [],
    hasSourceActivation: false,
    permissionManager: {
      getPermissionMode: () => 'allow-all' as const,
      isCommandWhitelisted: () => true,
      isDangerousCommand: () => false,
      getBaseCommand: (c: string) => c,
      extractDomainFromNetworkCommand: () => null,
      isDomainWhitelisted: () => true,
    },
  };
}

describe('delegate 预执行放行（H2）', () => {
  it('Pi 通道：mcp__session__delegate → delegate_intercept（直通主进程执行入口）', () => {
    const result = runPreToolUseChecks(baseInput('mcp__session__delegate'));
    expect(result.type).toBe('delegate_intercept');
    if (result.type === 'delegate_intercept') {
      expect(result.input).toEqual({ title: 'x', task: 'y', tier: 'runner' });
    }
  });

  it('对照：call_llm / spawn_session 的拦截类型不变（回归）', () => {
    expect(runPreToolUseChecks(baseInput('mcp__session__call_llm')).type).toBe('call_llm_intercept');
    expect(runPreToolUseChecks(baseInput('mcp__session__spawn_session')).type).toBe('spawn_session_intercept');
  });

  it('对照：普通会话工具不被 delegate_intercept 吞掉', () => {
    const result = runPreToolUseChecks(baseInput('mcp__session__get_session_info'));
    expect(result.type).not.toBe('delegate_intercept');
  });

  it('Claude 半边：delegate_intercept 在 Claude 的 PreToolUse 翻译里被放行（卡 5 接线）', () => {
    expect(isClaudeInProcessSessionToolIntercept('delegate_intercept')).toBe(true);
    // 同一放行面里的两位先例不回归。
    expect(isClaudeInProcessSessionToolIntercept('call_llm_intercept')).toBe(true);
    expect(isClaudeInProcessSessionToolIntercept('spawn_session_intercept')).toBe(true);
    // 非拦截产物（allow/block/prompt/…）不走这条放行。
    expect(isClaudeInProcessSessionToolIntercept('allow')).toBe(false);
    expect(isClaudeInProcessSessionToolIntercept('block')).toBe(false);
    expect(isClaudeInProcessSessionToolIntercept('prompt')).toBe(false);
    expect(isClaudeInProcessSessionToolIntercept('source_activation_needed')).toBe(false);
  });
});

/**
 * Regression tests for metadata-driven session tool safe-mode classification.
 */
import { describe, it, expect } from 'bun:test';
import { shouldAllowToolInMode, READ_ONLY_PROBE } from '../../agent/mode-manager.ts';

describe('session tool safe-mode classification', () => {
  // send_developer_feedback intentionally omitted — it is feature-flagged via
  // FEATURE_FLAGS.developerFeedback (off by default outside dev runtimes), so
  // its safe-mode visibility depends on env state. The dedicated suite at
  // send-developer-feedback-permissions.test.ts owns that flag-aware behavior.
  it('allows read-only session tools in safe mode', () => {
    const allowedTools = [
      'mcp__session__call_llm',
      'mcp__session__browser_tool',
      'mcp__session__script_sandbox',
      // request_user_input carries safeMode 'allow' in the canonical
      // metadata — safe mode must classify it by that metadata (visibility
      // is enforced separately by the toolset + capability gate).
      'mcp__session__request_user_input',
      // project_context_* (POO-196) carry safeMode 'allow' + readOnly in the
      // canonical metadata. Their allowProjectContext flag is VISIBILITY
      // (toolset assembly) — the safe-mode classification must still admit
      // them, or a project-bound Explore-mode turn gets its read-only
      // search/read rejected as a session configuration change (POO-214).
      'mcp__session__project_context_search',
      'mcp__session__project_context_read',
      // POO-331 S2: the read-only local skill-package inspection stays
      // AVAILABLE in safe mode — zero writes, like the other project lookups.
      'mcp__session__inspect_project_skill',
    ] as const;

    for (const toolName of allowedTools) {
      const result = shouldAllowToolInMode(toolName, {}, READ_ONLY_PROBE);
      expect(result.allowed).toBe(true);
    }
  });

  it('blocks mutating/auth session tools in safe mode', () => {
    const blockedTools = [
      'mcp__session__source_oauth_trigger',
      'mcp__session__source_credential_prompt',
      // POO-565 U6 (D19): spawn_session left the blocked set — plan mode
      // allows spawning children (the read-only clamp is dispatch-time now).
      'mcp__session__update_user_preferences',
      // POO-331 S2: local skill installation is a WRITE into the project —
      // blocked in safe mode exactly like the other user-disposition tools.
      'mcp__session__install_project_skill',
      // POO-552 (U6/D2): send_chat_file ships a file OUT of the machine to
      // an external chat — blocked in safe mode exactly like the other
      // outbound write tools (safeMode 'block' in the canonical metadata).
      'mcp__session__send_chat_file',
    ] as const;

    for (const toolName of blockedTools) {
      const result = shouldAllowToolInMode(toolName, {}, READ_ONLY_PROBE);
      expect(result.allowed).toBe(false);
      if (!result.allowed) {
        expect(result.reason).toContain('Session configuration changes are blocked in');
      }
    }
  });
});

describe('delegate safe-mode classification (POO-533 H3/M9)', () => {
  it('allows the delegate tool in safe mode (restricted modes pin the brain capability to read, PM-01 via P0-1 pinning)', () => {
    // POO-553 审查修复（owner 裁决）：safe/ask 模式下协调器把 capability 钉
    // 为 read——写/命令工具面对受限模式下的脑子不存在，注册旗标
    // readOnly:true / safeMode:'allow' 的只读前提因此成立。
    const result = shouldAllowToolInMode('mcp__session__delegate', {}, READ_ONLY_PROBE);
    expect(result.allowed).toBe(true);
  });

  it('use_tool({name: delegate}) re-classifies through the SAME rule and is allowed (M9)', () => {
    // The dispatcher unwrap re-classifies the INNER tool — an Explore-mode
    // session dispatching use_tool({name:'delegate'}) must get the same
    // verdict as the direct call (allowed — restricted modes pin the brain's
    // capability to 'read' at the coordinator), never a dispatcher-envelope
    // blanket block or a blanket bypass.
    const result = shouldAllowToolInMode('mcp__session__use_tool', { name: 'delegate', arguments: {} }, READ_ONLY_PROBE);
    expect(result.allowed).toBe(true);
  });

  it('use_tool({name: spawn_session}) re-classifies to the SAME verdict as the direct call (M9; POO-565 U6 allowed it)', () => {
    // POO-565 U6 (D19): the spawn_session metadata moved to safeMode 'allow'
    // (plan mode allows spawning children — dispatch-time clamp). The M9
    // invariant is channel-consistency: the dispatcher unwrap must classify
    // the inner tool exactly like the direct call, never blanket-bypassing or
    // blanket-blocking it.
    const direct = shouldAllowToolInMode('mcp__session__spawn_session', {}, READ_ONLY_PROBE);
    const viaDispatcher = shouldAllowToolInMode('mcp__session__use_tool', { name: 'spawn_session', arguments: {} }, READ_ONLY_PROBE);
    expect(viaDispatcher.allowed).toBe(direct.allowed);
    expect(viaDispatcher.allowed).toBe(true);
  });
});

describe('delegate three-mode verdict is channel-independent (POO-535, UC-04)', () => {
  // Both channels classify through the SAME metadata-driven rule; the Pi
  // channel and the Claude channel both surface the call as
  // `mcp__session__delegate` at PreToolUse (the Claude adapter registers the
  // bare name; the SDK prefixes mcp__session__ at the protocol level). The
  // bare spelling is pinned too so a future dispatcher unwrap can never
  // produce a DIFFERENT verdict from the direct call.
  for (const toolName of ['mcp__session__delegate', 'delegate']) {
    it(`classifies ${toolName} identically across safe / ask / allow-all`, () => {
      const safe = shouldAllowToolInMode(toolName, {}, READ_ONLY_PROBE);
      expect(safe.allowed).toBe(true); // PM-01: restricted modes pin the brain capability to read
      const ask = shouldAllowToolInMode(toolName, {}, 'ask');
      expect(ask.allowed).toBe(true); // ask mode prompts, never blanket-blocks
      const allowAll = shouldAllowToolInMode(toolName, {}, 'allow-all');
      expect(allowAll.allowed).toBe(true);
    });
  }
});

describe('pinDelegateCapabilityToMode（P0-1：受限模式钉档，owner 裁决）', () => {
  // planMode 开 / ask → read（write/bash 请求降为 read）；allow-all 与缺省
  // gate → 照请求。只紧不松。（POO-565 审查 P2-2：裸字符串兼容重载已删——
  // 唯一生产调用方传完整 PermissionGate 对象，用例随之改为 gate 对象。）
  it('planMode 开与 ask 一律钉 read；allow-all 与缺省照请求', async () => {
    const { pinDelegateCapabilityToMode } = await import('../delegate/contract.ts');
    const pinnedGates = [
      READ_ONLY_PROBE,
      { permissionMode: 'ask' as const, planMode: false },
      { permissionMode: 'ask' as const, planMode: true },
    ];
    for (const gate of pinnedGates) {
      expect(pinDelegateCapabilityToMode('read', gate)).toBe('read');
      expect(pinDelegateCapabilityToMode('write', gate)).toBe('read');
      expect(pinDelegateCapabilityToMode('bash', gate)).toBe('read');
    }
    const allowAllOff = { permissionMode: 'allow-all' as const, planMode: false };
    expect(pinDelegateCapabilityToMode('read', allowAllOff)).toBe('read');
    expect(pinDelegateCapabilityToMode('write', allowAllOff)).toBe('write');
    expect(pinDelegateCapabilityToMode('bash', allowAllOff)).toBe('bash');
    // 缺省 gate 不钉（照请求——协调器侧 undefined 的调用方）。
    expect(pinDelegateCapabilityToMode('bash', undefined)).toBe('bash');
  });
});

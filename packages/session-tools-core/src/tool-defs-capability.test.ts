import { describe, expect, it } from 'bun:test'

import { CAPABILITY_TOOL_NAMES, CAPABILITY_TOOL_NAME_SET } from './capability-types.ts';
import {
  NON_CAPABILITY_SESSION_TOOLS,
  SESSION_TOOL_DEFS,
  SESSION_TOOL_NAMES,
  getSessionToolDefs,
  getSessionToolNames,
  getSessionRegistryToolNames,
  getSessionSafeAllowedToolNames,
  getToolDefsAsJsonSchema,
} from './tool-defs.ts';

/**
 * POO-667 C0 — the 13 capability tools' registration + visibility contract.
 *
 * - AC-C0-1: the 13 tools sit in SESSION_TOOL_DEFS with a capabilityId; the
 *   4 library capabilities are CLI-only and never appear as session tools.
 * - AC-C0-2 (零变化钉): WITHOUT the new flag the visible tool set is
 *   byte-for-byte the pre-POO-667 set — no capability tool name appears,
 *   and the complement is exactly NON_CAPABILITY_SESSION_TOOLS.
 * - safeMode/readOnly classification per the plan gate table (reads allow/
 *   readOnly, project+member writes block, high-risk connector pair allow).
 */

const CAPABILITY_TOOL_NAMES_LIST = [...CAPABILITY_TOOL_NAMES];

describe('POO-667 capability tools registration (AC-C0-1)', () => {
  it('registers exactly 13 capability tools, each with executionMode registry + a capabilityId', () => {
    const defs = SESSION_TOOL_DEFS.filter((def) => def.capabilityId);
    expect(defs).toHaveLength(13);
    expect(new Set(defs.map((def) => def.name))).toEqual(new Set(CAPABILITY_TOOL_NAMES_LIST));
    for (const def of defs) {
      expect(def.executionMode).toBe('registry');
      expect(typeof def.handler).toBe('function');
      expect(def.capabilityId).toMatch(/^(project|library|connector|system)\.[a-z]/);
    }
    // 双向完备：capabilityId 集合之外没有别的工具带 id；无 id 的恰为
    // NON_CAPABILITY_SESSION_TOOLS——自复审 P1-2 起它是**冻结字面量**
    // 白名单，本断言即「字面量 == 派生集」的包内钉：往工具表新增无
    // capabilityId 的工具而不同步白名单，这里与 CI 脚本（规则 4 相等
    // 断言）同时红。
    expect(SESSION_TOOL_DEFS.filter((def) => !def.capabilityId).map((def) => def.name).sort()).toEqual(
      [...NON_CAPABILITY_SESSION_TOOLS].sort(),
    );
    expect(NON_CAPABILITY_SESSION_TOOLS.length).toBe(SESSION_TOOL_DEFS.length - 13);
  });

  it('classifies safeMode/readOnly per the plan gate table', () => {
    const byName = new Map(SESSION_TOOL_DEFS.map((def) => [def.name, def]));
    const readOnlyAllow = [
      'project_list',
      'project_member_list',
      'project_colleague_search',
      'connector_feishu_status',
    ];
    const writeBlock = [
      'project_create',
      'project_update',
      'project_archive',
      'project_restore',
      'project_member_add',
      'project_member_update_role',
      'project_member_remove',
    ];
    const highRiskAllow = ['connector_feishu_connect', 'connector_feishu_disconnect'];
    for (const name of readOnlyAllow) {
      expect(byName.get(name)?.safeMode).toBe('allow');
      expect(byName.get(name)?.readOnly).toBe(true);
    }
    for (const name of writeBlock) {
      expect(byName.get(name)?.safeMode).toBe('block');
    }
    for (const name of highRiskAllow) {
      // POO-286 style: Ask mode must not stack a second generic card on top
      // of the dedicated high-risk confirmation.
      expect(byName.get(name)?.safeMode).toBe('allow');
      expect(byName.get(name)?.readOnly).toBe(false);
    }
  });
});

describe('POO-667 visibility flag (AC-C0-2)', () => {
  it('default filter hides all 13 capability tools (tool set unchanged: nothing new visible)', () => {
    const names = [...getSessionToolNames()];
    for (const name of CAPABILITY_TOOL_NAMES_LIST) {
      expect(names).not.toContain(name);
    }
    // Every default-visible tool is a pre-card (non-capability) name — the
    // flag-off filter can only ever remove, never add, so the default set is
    // a subset of the pre-POO-667 set. (逐名相等 against the TRUE baseline
    // commit is proven in the card's verification against origin/dev.)
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) {
      expect(NON_CAPABILITY_SESSION_TOOLS).toContain(name);
    }
    // Also true through the JSON Schema surface (Pi path).
    const jsonNames = getToolDefsAsJsonSchema().map((def) => def.name);
    for (const name of CAPABILITY_TOOL_NAMES_LIST) {
      expect(jsonNames).not.toContain(`mcp__session__${name}`);
    }
  });

  it('arming allowPoloCapabilities exposes exactly the 13 and nothing else changes', () => {
    const without = new Set(getSessionToolNames());
    const withFlag = new Set(getSessionToolNames({ allowPoloCapabilities: true }));
    expect(withFlag.size).toBe(without.size + 13);
    for (const name of CAPABILITY_TOOL_NAMES_LIST) {
      expect(withFlag.has(name)).toBe(true);
    }
    const registry = getSessionRegistryToolNames({ allowPoloCapabilities: true });
    for (const name of CAPABILITY_TOOL_NAMES_LIST) {
      expect(registry.has(name)).toBe(true);
    }
  });

  it('the safe-mode classification set includes the 13 once armed (permission, not visibility)', () => {
    // mode-manager classifies with the flag ON — reads land in the allow set
    // (writes stay out: safeMode 'block').
    const allowed = getSessionSafeAllowedToolNames({ allowPoloCapabilities: true });
    for (const name of ['project_list', 'project_member_list', 'project_colleague_search', 'connector_feishu_status', 'connector_feishu_connect', 'connector_feishu_disconnect']) {
      expect(allowed.has(name)).toBe(true);
    }
    expect(allowed.has('project_create')).toBe(false);
  });

  it('CAPABILITY_TOOL_NAME_SET mirrors CAPABILITY_TOOL_NAMES (Pi dispatcher gate imports the set)', () => {
    expect(CAPABILITY_TOOL_NAME_SET.size).toBe(13);
    for (const name of CAPABILITY_TOOL_NAMES_LIST) {
      expect(CAPABILITY_TOOL_NAME_SET.has(name)).toBe(true);
    }
  });
});

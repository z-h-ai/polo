/**
 * POO-503 project automations tool-visibility tests
 *
 * The automations_* tools are visible BY DEFAULT (today's surface — the
 * handlers fail closed without a facade), and a session without the
 * host-stamped delegation facade (an automation-run conversation and its
 * spawn tree) turns `allowProjectAutomations` off so the three tools vanish
 * from BOTH tool surfaces (the Claude def list and the Pi JSON-Schema proxy
 * mirror) instead of sitting there visible-but-refusing.
 */

import { describe, expect, it } from 'bun:test';
import {
  SESSION_TOOL_DEFS,
  getSessionToolDefs,
  getSessionToolNames,
  getToolDefsAsJsonSchema,
} from './index.ts';

const AUTOMATIONS_TOOL_NAMES = ['automations_create', 'automations_update', 'automations_set_enabled'] as const;

describe('automations_* tool gating (POO-503)', () => {
  it('all three tools exist in the canonical registry as backend tools', () => {
    for (const name of AUTOMATIONS_TOOL_NAMES) {
      const def = SESSION_TOOL_DEFS.find(d => d.name === name);
      expect(def).toBeDefined();
      expect(def?.executionMode).toBe('backend');
      expect(def?.safeMode).toBe('allow');
    }
  });

  it('registers all three tools by default (default true keeps today\'s surface)', () => {
    const names = getSessionToolNames();
    for (const name of AUTOMATIONS_TOOL_NAMES) {
      expect(names.has(name)).toBe(true);
    }
    const defs = getSessionToolDefs();
    for (const name of AUTOMATIONS_TOOL_NAMES) {
      expect(defs.find(d => d.name === name)).toBeDefined();
    }
  });

  it('registers all three tools when allowProjectAutomations is explicitly true', () => {
    const names = getSessionToolNames({ allowProjectAutomations: true, allowProjectContext: true });
    for (const name of AUTOMATIONS_TOOL_NAMES) {
      expect(names.has(name)).toBe(true);
    }
  });

  it('allowProjectAutomations:false hides all three from getSessionToolDefs', () => {
    const names = getSessionToolNames({ allowProjectAutomations: false });
    for (const name of AUTOMATIONS_TOOL_NAMES) {
      expect(names.has(name)).toBe(false);
    }
    const defs = getSessionToolDefs({ allowProjectAutomations: false });
    for (const name of AUTOMATIONS_TOOL_NAMES) {
      expect(defs.find(d => d.name === name)).toBeUndefined();
    }
  });

  it('json schema conversion respects the same filter (Pi proxy mirror)', () => {
    const on = getToolDefsAsJsonSchema({ prefix: 'mcp__session__' }).map(d => d.name);
    for (const name of AUTOMATIONS_TOOL_NAMES) {
      expect(on).toContain(`mcp__session__${name}`);
    }
    const off = getToolDefsAsJsonSchema({ prefix: 'mcp__session__', allowProjectAutomations: false }).map(d => d.name);
    for (const name of AUTOMATIONS_TOOL_NAMES) {
      expect(off).not.toContain(`mcp__session__${name}`);
    }
  });

  it('hiding the automations tools leaves every other flag\'s surface untouched', () => {
    const without = getSessionToolNames({
      allowProjectAutomations: false,
      allowProjectContext: true,
      allowGoalUpdate: true,
    });
    // The other families the flags asked for stay.
    expect(without.has('project_context_search')).toBe(true);
    expect(without.has('project_context_read')).toBe(true);
    expect(without.has('goal_update')).toBe(true);
    // Only the three automations tools are gone relative to the same flags on.
    const withAll = getSessionToolNames({
      allowProjectAutomations: true,
      allowProjectContext: true,
      allowGoalUpdate: true,
    });
    const removed = [...withAll].filter(name => !without.has(name));
    expect(removed.sort()).toEqual([...AUTOMATIONS_TOOL_NAMES].sort());
  });

  it('the automations gate does not resurrect or hide unrelated tools', () => {
    // Flag on but project flags off: automations visible, project tools hidden.
    const names = getSessionToolNames({ allowProjectAutomations: true, allowProjectContext: false });
    for (const name of AUTOMATIONS_TOOL_NAMES) {
      expect(names.has(name)).toBe(true);
    }
    expect(names.has('project_context_search')).toBe(false);
    expect(names.has('upload_project_files')).toBe(false);
  });
});

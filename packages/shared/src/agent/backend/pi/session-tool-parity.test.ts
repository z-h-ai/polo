import { describe, it, expect } from 'bun:test';
import { SESSION_BACKEND_TOOL_NAMES } from '@polo-ai/session-tools-core';
import { PI_BACKEND_SESSION_TOOL_NAMES } from '../../pi-agent.ts';

describe('Pi backend session tool parity', () => {
  it('implements all backend-mode session tools from core registry', () => {
    const missing = [...SESSION_BACKEND_TOOL_NAMES].filter(
      (toolName) => !PI_BACKEND_SESSION_TOOL_NAMES.has(toolName),
    );

    expect(missing).toEqual([]);
  });

  it('POO-503: declares the three automations_* tools (dispatch parity with Claude)', () => {
    // The visible surface follows the delegation facade
    // (allowProjectAutomations), but the DISPATCH side must declare all three
    // on both backends so a facade-stamped session can call them.
    for (const toolName of ['automations_create', 'automations_update', 'automations_set_enabled']) {
      expect(SESSION_BACKEND_TOOL_NAMES.has(toolName)).toBe(true);
      expect(PI_BACKEND_SESSION_TOOL_NAMES.has(toolName)).toBe(true);
    }
  });
});

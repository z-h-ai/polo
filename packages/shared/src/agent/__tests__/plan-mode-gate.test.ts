/**
 * POO-565 (PLAN-02): the plan-mode overlay is the single read-only gate.
 *
 * The same tool call must produce the SAME verdict under {ask, plan on} and
 * {allow-all, plan on} — the overlay, not the base mode, decides — and
 * {allow-all, plan off} allows everything.
 */
import { describe, expect, it } from 'bun:test';
import { shouldAllowToolInMode, READ_ONLY_PROBE } from '../mode-manager.ts';
import { isReadOnlyEnforced } from '../mode-types.ts';

const PLAN_ON_ASK = { permissionMode: 'ask' as const, planMode: true };
const PLAN_ON_ALLOW_ALL = { permissionMode: 'allow-all' as const, planMode: true };
const PLAN_OFF_ALLOW_ALL = { permissionMode: 'allow-all' as const, planMode: false };
const PLAN_OFF_ASK = { permissionMode: 'ask' as const, planMode: false };

const probes: Array<{ name: string; toolName: string; input: Record<string, unknown> }> = [
  { name: 'Write tool', toolName: 'Write', input: { file_path: '/tmp/outside.txt' } },
  { name: 'Edit tool', toolName: 'Edit', input: { file_path: '/tmp/outside.txt' } },
  { name: 'Bash write redirect', toolName: 'Bash', input: { command: 'echo hi > /tmp/outside.txt' } },
  { name: 'MCP write', toolName: 'mcp__acme__write_thing', input: {} },
  { name: 'API mutation', toolName: 'api_create_thing', input: { method: 'POST', path: '/things' } },
];

describe('POO-565 plan overlay equivalence', () => {
  it('isReadOnlyEnforced is exactly planMode === true', () => {
    expect(isReadOnlyEnforced({ planMode: true })).toBe(true);
    expect(isReadOnlyEnforced({ planMode: false })).toBe(false);
  });

  for (const probe of probes) {
    it(`${probe.name}: {ask, on} and {allow-all, on} get the SAME verdict, blocked with the Plan label`, () => {
      const askOn = shouldAllowToolInMode(probe.toolName, probe.input, PLAN_ON_ASK);
      const allowOn = shouldAllowToolInMode(probe.toolName, probe.input, PLAN_ON_ALLOW_ALL);
      expect(allowOn).toEqual(askOn);
      expect(askOn.allowed).toBe(false);
      if (!askOn.allowed) {
        expect(askOn.reason).toContain('Plan');
      }
    });

    it(`${probe.name}: {ask, off} does NOT block (ask-mode confirm flow)`, () => {
      const askOff = shouldAllowToolInMode(probe.toolName, probe.input, PLAN_OFF_ASK);
      expect(askOff.allowed).toBe(true);
    });
  }

  it('{allow-all, off} allows everything', () => {
    for (const probe of probes) {
      const result = shouldAllowToolInMode(probe.toolName, probe.input, PLAN_OFF_ALLOW_ALL);
      expect(result.allowed).toBe(true);
    }
  });

  it('READ_ONLY_PROBE behaves like a plan-on gate regardless of its base mode', () => {
    expect(READ_ONLY_PROBE.planMode).toBe(true);
    const result = shouldAllowToolInMode('Write', { file_path: '/tmp/outside.txt' }, READ_ONLY_PROBE);
    expect(result.allowed).toBe(false);
  });

  it('a bare PermissionMode string is equivalent to planMode: false', () => {
    const bare = shouldAllowToolInMode('Write', { file_path: '/tmp/outside.txt' }, 'allow-all');
    const gate = shouldAllowToolInMode('Write', { file_path: '/tmp/outside.txt' }, PLAN_OFF_ALLOW_ALL);
    expect(bare).toEqual(gate);
  });
});

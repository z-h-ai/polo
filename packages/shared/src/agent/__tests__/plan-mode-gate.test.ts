/**
 * POO-565 (PLAN-02): the plan-mode overlay is the single read-only gate.
 *
 * The same tool call must produce the SAME verdict under {ask, plan on} and
 * {allow-all, plan on} — the overlay, not the base mode, decides — and
 * {allow-all, plan off} allows everything.
 */
import { describe, expect, it, afterAll } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

  // POO-565 review P2-9 (PLAN-02 gap): the plans/ and data/ folder exceptions
  // must hold under the plan overlay — writing the plan file / data output is
  // the ONLY sanctioned write path while the overlay is on, for BOTH base
  // modes. The path check resolves realpaths, so the fixture uses REAL dirs.
  describe('plans/ and data/ exceptions (PLAN-02)', () => {
    const sessionRoot = mkdtempSync(join(tmpdir(), 'plan-mode-gate-'));
    const PLANS_DIR = join(sessionRoot, 'plans');
    const DATA_DIR = join(sessionRoot, 'data');
    mkdirSync(PLANS_DIR, { recursive: true });
    mkdirSync(DATA_DIR, { recursive: true });
    afterAll(() => {
      try { rmSync(sessionRoot, { recursive: true, force: true }); } catch { /* ignore */ }
    });
    const options = { plansFolderPath: PLANS_DIR, dataFolderPath: DATA_DIR };

    it('Write into plansFolderPath is allowed while the overlay is on, for both base modes', () => {
      for (const gate of [PLAN_ON_ASK, PLAN_ON_ALLOW_ALL, READ_ONLY_PROBE]) {
        const result = shouldAllowToolInMode('Write', { file_path: join(PLANS_DIR, 'plan.md') }, gate, options);
        expect(result.allowed).toBe(true);
      }
    });

    it('Write into dataFolderPath is allowed while the overlay is on, for both base modes', () => {
      for (const gate of [PLAN_ON_ASK, PLAN_ON_ALLOW_ALL]) {
        const result = shouldAllowToolInMode('Write', { file_path: join(DATA_DIR, 'transform_out.json') }, gate, options);
        expect(result.allowed).toBe(true);
      }
    });

    it('Edit into the plans folder is allowed too; a write outside both folders stays blocked', () => {
      expect(shouldAllowToolInMode('Edit', { file_path: join(PLANS_DIR, 'plan.md') }, PLAN_ON_ASK, options).allowed).toBe(true);
      const outside = shouldAllowToolInMode('Write', { file_path: join(sessionRoot, 'notes.md') }, PLAN_ON_ASK, options);
      expect(outside.allowed).toBe(false);
      if (!outside.allowed) {
        expect(outside.reason).toContain('Plan');
      }
    });

    it('with the overlay OFF the folder options do not restrict anything', () => {
      expect(shouldAllowToolInMode('Write', { file_path: '/tmp/outside.txt' }, PLAN_OFF_ALLOW_ALL, options).allowed).toBe(true);
    });
  });
});

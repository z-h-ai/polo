import { describe, expect, it } from 'bun:test';
import { shouldAllowToolInMode, READ_ONLY_PROBE,
} from '../../mode-manager.ts';
import { PI_TOOL_NAME_MAP } from '../../backend/pi/constants.ts';

/**
 * POO-481 unit U2 (plan Q1-A / card PLAN-13): the worker's `todo` tool maps
 * onto the canonical `TodoWrite` name and rides the EXISTING permission
 * system — no exemption, no special case. These assertions pin the central
 * mode gate: TodoWrite is in the safe mode's always-allowed set
 * (ALWAYS_ALLOWED_TOOLS) and flows through ask / allow-all unimpeded, so the
 * task-list tool never triggers a permission card in any of the three
 * permission modes.
 */
describe('POO-481 — the todo tool rides the existing permission system (TodoWrite)', () => {
  const INPUT = { todos: [{ content: 'step one', status: 'pending' }] };

  it('the worker tool name maps onto the canonical TodoWrite', () => {
    expect(PI_TOOL_NAME_MAP.todo).toBe('TodoWrite');
  });

  it('safe mode: TodoWrite is always allowed (the ALWAYS_ALLOWED_TOOLS set)', () => {
    expect(shouldAllowToolInMode(PI_TOOL_NAME_MAP.todo!, INPUT, READ_ONLY_PROBE)).toEqual({ allowed: true });
  });

  it('ask mode: allowed (the unknown-tool gate never opens a card for TodoWrite)', () => {
    expect(shouldAllowToolInMode('TodoWrite', INPUT, 'ask')).toEqual({ allowed: true });
  });

  it('allow-all mode: allowed', () => {
    expect(shouldAllowToolInMode('TodoWrite', INPUT, 'allow-all')).toEqual({ allowed: true });
  });

  it('contrast: a non-allowlisted tool still requires permission in safe mode', () => {
    const result = shouldAllowToolInMode('Bash', { command: 'rm -rf /' }, READ_ONLY_PROBE);
    expect(result.allowed).toBe(false);
  });
});

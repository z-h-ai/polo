import { describe, expect, it } from 'bun:test';
import { TOOL_DESCRIPTIONS } from './tool-defs.ts';

// POO-566 review P1-2: the read-only overlay is Plan mode — model-visible tool
// copy must not carry Explore-mode residue. The remaining "Explore" tokens in
// tool-defs.ts are code comments (permission-classification docs) the model
// never sees; this pins the VISIBLE surface: every description string that is
// sent to the model. script_sandbox's parse-fallback line is the one the
// review named (it said "strict Explore-mode Bash parsing").
describe('tool descriptions carry no Explore-mode residue (POO-566 D8)', () => {
  it('every tool description is Explore-free', () => {
    for (const [name, description] of Object.entries(TOOL_DESCRIPTIONS)) {
      expect(description, `tool ${name}`).not.toContain('Explore');
    }
  });

  it('script_sandbox states the Plan-mode parse fallback', () => {
    expect(TOOL_DESCRIPTIONS.script_sandbox).toContain('strict Plan-mode Bash parsing');
    expect(TOOL_DESCRIPTIONS.script_sandbox).not.toContain('Explore-mode');
  });
});

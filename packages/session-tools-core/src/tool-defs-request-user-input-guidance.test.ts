import { describe, it, expect } from 'bun:test';
import { TOOL_DESCRIPTIONS, buildToolCatalog } from './tool-defs.ts';

// POO-592 — the request_user_input description relaxes one notch (decision
// moments between options are allowed) and gains two explicit boundaries:
// progress/coordination questions stay in plain text, and the tool never
// stands in for a render_ui card when inline cards are turned off for the
// session. The anti-abuse semantics and the IMPORTANT pause note are pinned
// unchanged.

const DESCRIPTION = TOOL_DESCRIPTIONS.request_user_input;

describe('TOOL_DESCRIPTIONS.request_user_input decision-moment guidance (POO-592)', () => {
  it('GG-03: allows moments where the user must decide between options', () => {
    expect(DESCRIPTION).toContain(
      'Use this whenever the user must decide between options — product-level decisions that affect their results or permissions, or a choice only they can make.',
    );
  });

  it('GG-03: keeps the anti-abuse semantics (no internal details, no self-answerable questions)', () => {
    expect(DESCRIPTION).toContain('Never for internal implementation details or issues you can resolve yourself.');
  });

  it('GG-04: progress/coordination questions are an explicit plain-text boundary', () => {
    expect(DESCRIPTION).toContain(
      'progress and coordination questions ("is this done?", "are you still working on it?") go in plain text, not this tool',
    );
  });

  it('GG-03: when inline cards are turned off, options are listed as plain text — never a card stand-in', () => {
    expect(DESCRIPTION).toContain(
      'When inline cards are turned off for this session (`render_ui` is in neither your tool list nor `<tool_catalog>`), list the options as plain text — this tool never stands in for a `render_ui` card.',
    );
    // Pins the two semantic points of the boundary sentence: options go out as
    // plain text, and this tool never stands in for a `render_ui` card.
    expect(DESCRIPTION).toContain('list the options as plain text');
    expect(DESCRIPTION).toContain('never stands in for');
  });

  it('GG-03 discriminates the two card-off states: the plain-text fallback fires only when render_ui is absent from BOTH the tool list and <tool_catalog>', () => {
    // On-demand mode (native/dispatcher): before load_tools, render_ui is NOT
    // in the top-level tool list but IS listed in <tool_catalog> — cards are
    // still available. Fixture demonstration of that state: the same
    // buildToolCatalog used for the real catalog block carries the render_ui
    // row, so tool-list absence alone must not read as "cards off".
    const catalog = buildToolCatalog([{ name: 'render_ui', description: TOOL_DESCRIPTIONS.render_ui }]);
    expect(catalog).toContain('- render_ui:');
    // The boundary condition clause names BOTH surfaces, so the plain-text
    // fallback triggers only in the fully-off state (absent from both).
    expect(DESCRIPTION).toContain('`render_ui` is in neither your tool list nor `<tool_catalog>`');
    // The old single-surface condition wording is gone.
    expect(DESCRIPTION).not.toContain('is not in your tool list');
  });

  it('keeps the opening line, the rules and the IMPORTANT pause note unchanged', () => {
    expect(DESCRIPTION).toContain(
      'Ask the user 1-3 structured questions with selectable options when their answer changes the outcome of your work.',
    );
    expect(DESCRIPTION).toContain('**Rules:**');
    expect(DESCRIPTION).toContain(
      '1 to 3 questions per call; each question has 2 to 4 preset options.',
    );
    expect(DESCRIPTION).toContain(
      '**IMPORTANT:** After calling this tool, execution pauses until the user answers or skips. Do not output further content — the conversation resumes with their answers.',
    );
  });
});

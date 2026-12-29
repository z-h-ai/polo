import { describe, it, expect } from 'bun:test';
import { TOOL_DESCRIPTIONS } from './tool-defs.ts';

// POO-592 — the request_user_input description relaxes one notch (decision
// moments between options are allowed) and gains two explicit boundaries:
// progress/coordination questions stay in plain text, and the tool never
// stands in for a render_ui card when inline cards are unavailable. The
// anti-abuse semantics and the IMPORTANT pause note are pinned unchanged.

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

  it('GG-03: when inline cards are unavailable, options are listed as plain text — never a card stand-in', () => {
    expect(DESCRIPTION).toContain(
      'When inline cards are unavailable (`render_ui` is not in your tool list), list the options as plain text too — this tool never stands in for a `render_ui` card.',
    );
    // Semantically reinforces (never contradicts) the polo-create-app skill and
    // genui.md prohibition "do not stand in for a missing card with an app or
    // `request_user_input`": both texts agree this tool is not a card substitute.
    expect(DESCRIPTION).not.toContain('stand in for');
    expect(DESCRIPTION).toContain('never stands in for a `render_ui` card');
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

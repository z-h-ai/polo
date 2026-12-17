/**
 * Unit tests for the zero-dependency browser agreement policy (POO-400).
 *
 * The pure `agreementBlock` verdicts are also exercised through the fast
 * decider and the end-to-end perform path (see browser-fast-decider.test.ts
 * and browser-action-authorization.test.ts); this file pins the policy
 * module's OWN normalization contract in isolation.
 */

import { describe, it, expect } from 'bun:test';
import { agreementBlock } from '../browser-agreement-policy.ts';

describe('browser agreement policy normalization', () => {
  it('strips combining marks after NFKC before word-list matching (review N5)', () => {
    // NFKC alone leaves combining marks (\p{M}) in place: a combining acute
    // in "delete", a combining long stroke overlay in "Save" and a variation
    // selector on 保存 slipped past BOTH word lists. The verdict must be a
    // dangerous_word hit — the card path decides instead.
    expect(agreementBlock('click', 'del\u0301ete', '', [])).toBe('dangerous_word');
    expect(agreementBlock('click', 'S\u0335ave', '', [])).toBe('dangerous_word');
    expect(agreementBlock('click', '保\uFE0F存', '', [])).toBe('dangerous_word');
  });

  it('configured word-list matching is case-insensitive (review POL-06)', () => {
    // The admin list matches with toLowerCase() on BOTH sides (and the
    // default pattern carries the `i` flag), so configured words hit any
    // casing of the page text.
    expect(agreementBlock('click', 'Publish now', '', ['publish'])).toBe('dangerous_word');
    expect(agreementBlock('fill', '标题', 'PUBLISH', ['publish'])).toBe('dangerous_word');
  });
});

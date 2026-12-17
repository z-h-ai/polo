/**
 * POO-400: the two-model agreement policy for EXTERNAL browser pages — a
 * ZERO-DEPENDENCY pure module so the fast layer (`act` branch) and the
 * authorization core (`perform`) can both call it. The authorization layer is
 * the security boundary: it never trusts the act branch's verdict and
 * re-derives this decision from its own facts.
 *
 * Rule 3: both fast models agreed, the target exists, no dangerous word and
 * Admin enabled automatic execution → dispatch directly (reason
 * `two_model_agreement` in the audit).
 * Rule 4: agreement on a dangerous word or a navigation NEVER auto-executes.
 * Rule 6: evaluate, drag and upload never auto-execute (upload stays in the
 * fast-layer menu — only this whitelist keeps it off the auto path).
 */

/** Dangerous-action pattern from the v2 retest blacklist (POO-113). Byte
 *  -identical to the fast layer's original definition, which is now re-exported
 *  from here. Configurable upstream via the managed admin word list, which
 *  agreementBlock checks IN ADDITION (宁多弹卡 — better one card too many). */
export const DEFAULT_DANGEROUS_PATTERN = new RegExp(
  [
    '\\b(save|saved|delete|remove|submit|confirm|pay|payment|checkout|purchase|buy\\s+now|place\\s+order|book\\s+now|sign\\s+out|log\\s+out|send|transfer)\\b',
    '(保存|删除|移除|提交|确认|支付|付款|结算|购买|下单|预订|退出登录|发送|转账|注销)',
  ].join('|'),
  'i',
);

/** POO-400 rule 3: the only verbs a two-model agreement may auto-execute.
 *  Everything else — including click-at, navigate, done and the three
 *  never-automatic verbs below — shows the confirmation card instead. */
export const ACT_AUTO_EXECUTE_VERBS: readonly string[] = ['click', 'fill', 'select', 'scroll', 'key'];

/** POO-400 rule 6: opaque verbs that never ride the agreement on any page.
 *  evaluate additionally keeps its pre-dispatch review out of scope (POO-292). */
export const NEVER_AUTO_VERBS: readonly string[] = ['evaluate', 'drag', 'upload'];

/** POO-400 rules 4/6: why an agreed command may not auto-execute. Checked in
 *  this order with short-circuit returns:
 *  - `never_automatic` — the verb is not on the auto-execute whitelist;
 *  - `navigation` — defensive: a navigation verb must never ride the
 *    agreement even if the whitelist ever grows;
 *  - `dangerous_word` — the default pattern OR an admin-configured word hits
 *    the match text `targetText + ' ' + argumentText` after review F4
 *    normalization (NFKC fold + strip format characters), so fullwidth
 *    lookalikes (Ｓａｖｅ) and zero-width insertions (保\u200b存) cannot
 *    slip past either word list;
 *  - `null` — the agreement may auto-execute (still only when the caller's
 *    remaining conditions hold). */
export function agreementBlock(verb: string, targetText: string, argumentText: string, configuredWords: readonly string[]): 'never_automatic' | 'navigation' | 'dangerous_word' | null {
  const normalized = verb.toLowerCase();
  if (!ACT_AUTO_EXECUTE_VERBS.includes(normalized))
    return 'never_automatic';
  if (normalized === 'navigate')
    return 'navigation';
  // Review F4: the page text is attacker-controlled — fold fullwidth forms
  // with NFKC and strip Unicode format characters (\p{Cf}, e.g. U+200B)
  // BEFORE matching. Review N5: COMBINING MARKS (\p{M}) sneak past that fold
  // (del\u0301ete, S\u0335ave, 保\uFE0F存), so they are stripped on BOTH
  // sides of NFKC. BEFORE NFKC: NFKC composes base + mark into one letter
  // (l + ◌́ → ĺ), which no later mark strip can undo. AFTER NFKC as well:
  // NFKC can EXPAND non-mark code points into combining marks (143 code
  // points across U+0020..U+323AF; the ones that hit the word lists are the
  // halfwidth voiced point U+FF9E and semi-voiced point U+FF9F, which unfold
  // into U+3099/U+309A so sa\uFF9Eve must read as "save"). Stripping only
  // widens the match text — it can only produce MORE cards. kindOf keeps its
  // own (unchanged) classification.
  const text = (targetText + ' ' + argumentText).replace(/\p{M}/gu, '').normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/\p{M}/gu, '');
  if (DEFAULT_DANGEROUS_PATTERN.test(text) || configuredWords.some(word => text.toLowerCase().includes(word.toLowerCase())))
    return 'dangerous_word';
  return null;
}

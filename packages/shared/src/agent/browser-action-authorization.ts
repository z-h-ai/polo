import { i18n } from '../i18n';
import { createHash, randomUUID } from 'node:crypto';
import { browserPolicyResponseSchema, type BrowserPolicyResponse } from '../admin/browser-policy-contract';
// POO-378 review P1-A: the card and the danger-word match read the SAME
// parameter values the dispatch handlers parse — no second parser.
import { fillInputValue, keyStroke, selectInputValue, typedInputText } from './browser-tool-runtime.ts';
// POO-400: the agreement verdict is re-derived HERE (zero-dependency policy
// module) — the act branch's 'auto' is only a request, never an authorization.
import { agreementBlock } from './browser-agreement-policy.ts';
// POO-477 (review P1-1): the black-list decision model (POO-471). On an
// EXTERNAL page EVERY action is consulted with the model first — not just the
// kindOf 'unknown' path: link/tab/browse-word/input-value/destination spec
// words and the business-card path used to bypass it. Model execute → direct
// dispatch; model card → business card when the business fields are complete,
// the external card otherwise. Loopback pages never reach it (spec §7 keeps
// the local rules).
import { decideBrowserAuthorization, type BrowserAuthSignal, type BrowserAuthVerb, type BrowserAuthzDecision } from './browser-authorization-model.ts';
// POO-472: the remembered-grant dimension types. The recordable action
// categories and the http(s) origin pattern come from the shared
// remembered-grants library — one definition, no drift.
import { asWebsiteGrantCategory, websiteGrantOriginPattern, type WebsiteGrantCategory } from './core/remembered-grants.ts';
import type { PermissionMode } from './mode-types';
import type { BrowserActionCard, BrowserActionMain } from '@polo-ai/core/types';
export interface BrowserActionFacts {
    browserId: string;
    documentId: string;
    url: string;
    frameUrl: string;
    connected: boolean;
    tag: string;
    role: string;
    name: string;
    href: string;
    inputType: string;
    formText: string;
    fields: Record<string, string>;
    hasInlineMutation: boolean;
    targetId?: string;
    zoomFactor?: number;
    incomplete?: boolean;
    /** POO-400 review follow-up: whether the target belongs to or lives
     *  inside a <form> (target.form or closest('form') on the host side).
     *  A structural, stable fact — unlike `display` it IS part of the
     *  action digest. MISSING reads as "inside a form" (conservative: an
     *  unverifiable submit button still asks). */
    inForm?: boolean;
    /** POO-378 rule 7/8: display-only probes (top-level page title, control
     *  display label). Volatile page text — NEVER part of the action digest.
     *  POO-477 adds the classification CLUE probes (spec §5): credential
     *  markers, icon names, dialog/region container text, key-region text.
     *  Clues feed the black-list model's classification only — they are never
     *  shown on a card and never enter the digest (digestFacts strips the
     *  whole `display` block, so existing confirmation cards stay valid). */
    display?: {
        pageTitle?: string;
        targetLabel?: string;
        /** POO-477 clue ①: password / OTP / bank-card-number field (spec §5 rule 1). */
        isCredentialTarget?: boolean;
        /** POO-477 clue ③: class names + icon attributes + svg-use hrefs (≤500 chars). */
        iconClueText?: string;
        /** POO-477 clue ④ (third-round review P1-B narrowed): a confirm-type
         *  button's nearest dialog text (≤300 chars); '' everywhere else — the
         *  inline-onsubmit form-text source was REMOVED (onsubmit fires on
         *  submit, not on input, and it dyed clicks and any target inside the
         *  form). */
        containerText?: string;
        /** POO-477 clue ⑤ (key verb only; third-round review P1-C widened): the
         *  focused editable's own text (placeholder/value/label/aria-label)
         *  PLUS the submit-control labels of its nearest form/[role=dialog]
         *  (input[type=submit] value, submit/default-typed button text,
         *  [role=button] label) — plain links and non-submit buttons never
         *  join (≤300 chars); '' for every other verb. */
        regionText?: string;
    };
}
export interface BrowserActionScope {
    accountId: string;
    productSpaceId: string;
    sessionId: string;
    generation: number;
    adminOrigin?: string;
    accountGeneration?: number;
    fenceGeneration?: number;
}
export interface BrowserUserAuthority {
    id: string;
    text: string;
}
export interface BrowserActionPresentation {
    phase: 'awaiting_authorization' | 'invalidated_before_dispatch' | 'dispatched_outcome_unknown';
    fields: Array<[
        string,
        string
    ]>;
    actionDigest: string;
    /** POO-378: structured card for the new renderer layout. `fields` stays
     *  byte-identical for legacy renderers; `card` is absent from old servers. */
    card?: BrowserActionCard;
}
export interface BrowserActionConfirmation {
    requestId: string;
    scope: BrowserActionScope;
    actionDigest: string;
    description: string;
    browserAction: BrowserActionPresentation;
}
export interface BrowserActionAudit {
    actionId: string;
    scopeDigest: string;
    sessionId: string;
    generation: number;
    command: string;
    commandDigest: string;
    sourceMessageIds: string[];
    kind?: Kind;
    policyVersion?: string;
    actionDigest?: string;
    confirmationRequestId?: string;
    result: string;
    reason?: string;
    /** POO-477: the black-list model's audit keys. `reasonKey` mirrors the
     *  model's AuthzReasonKey for the decision that produced this event
     *  (card: the blacklist reason; execute: the model grant/browse reason
     *  lands in `reason` via grantReason). `blacklistItem`/`matchedWord`/
     *  `matchedList` name the hit word list entry when a blacklist item
     *  decided the card — the 命中词 stays visible in the audit stream. */
    reasonKey?: string;
    blacklistItem?: string;
    matchedWord?: string | null;
    matchedList?: string | null;
}
export interface BrowserActionDispatchLease {
    id: string;
    issuedAt: number;
    expiresAt: number;
    scope: BrowserActionScope;
    signal?: AbortSignal;
}
export interface BrowserActionDecision {
    allowed: boolean;
    alwaysAllow?: boolean;
    /** POO-472 (spec §4): 「始终允许」 for a recordable website action — the
     *  FOREVER level of the remembered-grants store. Honored only when the
     *  card actually offered it (recordable four-key cards); hosts that
     *  predate the field never send it and everything degrades to the
     *  `alwaysAllow` session level. */
    persistent?: boolean;
    actionDigest: string;
    /** POO-378: who produced this decision. An explicit user denial is named as
     *  such in the error; timeout, abort and broker cancel stay neutral. */
    reason?: 'user' | 'timeout' | 'aborted' | 'cancelled';
}
/** POO-378 rule 16/17: why a presented card was settled — the host maps these
 *  to post-hoc notices in the conversation flow. */
export type BrowserActionSettleReason = 'timeout' | 'aborted' | 'page_or_policy_changed' | 'native_refused' | 'outcome_unknown';
export const browserActionDigest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');
/** POO-378: the action digest excludes display-only facts (`display`). Titles
 *  and labels change while a card waits (unread counts, clocks) and would
 *  invalidate cards spuriously. Key order of the remaining fields is kept, so
 *  digests of display-less facts are byte-identical to the pre-POO-378 values. */
export const digestFacts = (facts: BrowserActionFacts): string => {
    const { display: _display, ...rest } = facts;
    return browserActionDigest(rest);
};
const CORE_DANGER = /(保存|删除|移除|提交|支付|付款|购买|下单|发送|转账|注销|\b(?:save|delete|remove|submit|pay|payment|checkout|purchase|buy|send|transfer|logout)\b)/i;
const ORDINARY_TARGET = /(打开|详情|展开|折叠|搜索|查找|筛选|下一页|上一页|帮助|\b(?:open|details|expand|collapse|search|filter|next page|previous page|help)\b)/i;
const NEGATED_OR_CONDITIONAL = /(不要|不许|禁止|别|仅查看|只看|先问|先确认|如果|除非|\b(?:not|don't|never|only view|ask first|if|unless)\b)/i;
const INTENT = { pay: /(支付|付款|购买|下单|\b(?:pay|purchase|buy)\b)/i, send: /(发送|\bsend\b)/i, delete: /(删除|移除|\b(?:delete|remove)\b)/i, save: /(保存|提交|\b(?:save|submit)\b)/i };
type Kind = 'ordinary' | 'pay' | 'send' | 'delete' | 'save' | 'local' | 'unknown';
const LOCAL_VERBS = new Set(['click', 'click-at', 'fill', 'type', 'select', 'paste', 'key', 'evaluate']);
/** Browser-side origin of a loopback page URL, or null for anything else. A
 *  lookalike host such as 127.0.0.1.evil.com or an unparseable URL is not local. */
function loopbackPageOrigin(url: string): string | null {
    try {
        const parsed = new URL(url);
        return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) ? parsed.origin : null;
    }
    catch {
        return null;
    }
}
// Pages the session itself serves on the loopback interface (dev previews). The
// trust anchor is the browser-side TOP-LEVEL url (from Page.getFrameTree), never
// facts.frameUrl: frameUrl is document.URL, readable and spoofable by the page's
// main world. An external top-level page is never local whatever its frames
// claim, and a loopback top-level page whose frame reports an external URL is
// also refused (conservative — review P1-1).
function isLoopbackPage(facts: BrowserActionFacts): boolean {
    return loopbackPageOrigin(facts.url) !== null && (!facts.frameUrl || loopbackPageOrigin(facts.frameUrl) !== null);
}
/** Target label + form text + command arguments — the text dangerous words match against. */
function actionText(parts: string[], facts: BrowserActionFacts): string {
    const label = facts.name + ' ' + facts.href;
    return label + ' ' + facts.formText + ' ' + parts.slice(1).join(' ');
}
/** POO-378 rule 12 (narrowed local danger matching): on a LOOPBACK page the
 *  dangerous-word match text is the target label plus the typed input content
 *  (fill/type/select/paste arguments) ONLY, parsed by the runtime's own views
 *  so multi-token values participate in full (review P1-A — `fill @e1 please
 *  pay now` matches 支付 again). Form text, hrefs and the evaluate script body
 *  no longer count — script bodies containing remove/save substrings are the
 *  norm and the page body is not what this action is about (plan derivation 3).
 *  External-page classification keeps using actionText(). */
function localDangerText(parts: string[], facts: BrowserActionFacts): string {
    const verb = parts[0]?.toLowerCase() ?? '';
    // Review P1-B: without a concrete target (@eN ref / click-at hit),
    // inspectAction falls back to document.activeElement || document.body —
    // facts.name is then the PAGE BODY (first 500 chars). A page-level target
    // drops only the TARGET text from the match; the typed input content
    // still counts (rule 12: target text OR input content must never be
    // covered by a grant — review2 blocking). For evaluate the name never
    // counts and there is no input content, so the match text stays empty.
    const pageLevelTarget = verb === 'evaluate' || facts.tag === 'body' || facts.tag === 'html';
    const value = verb === 'fill' ? fillInputValue(parts)
        : verb === 'select' ? selectInputValue(parts)
            : verb === 'type' || verb === 'paste' ? typedInputText(parts)
                : '';
    return ((pageLevelTarget ? '' : facts.name + ' ') + value).trim();
}
function hitsConfiguredDanger(text: string, policy: BrowserPolicyResponse): boolean {
    return policy.policy.dangerousWords.some(word => text.toLowerCase().includes(word.toLowerCase()));
}
function kindOf(parts: string[], facts: BrowserActionFacts, policy: BrowserPolicyResponse): Kind {
    const verb = parts[0]?.toLowerCase(), label = facts.name + ' ' + facts.href;
    if (facts.incomplete)
        return 'unknown';
    // Navigation acts on the requested destination, not the current focus/form.
    // Their labels can describe an unrelated unsubmitted payment or save button.
    if (verb === 'navigate') {
        const destination = parts.slice(1).join(' ').trim();
        const configuredDanger = policy.policy.dangerousWords.some(word => destination.toLowerCase().includes(word.toLowerCase()));
        return !destination || CORE_DANGER.test(destination) || configuredDanger ? 'unknown' : 'ordinary';
    }
    const text = actionText(parts, facts);
    const configuredDanger = hitsConfiguredDanger(text, policy);
    // Interactive probing of a loopback page the session itself serves: confined
    // verbs. A default-dangerous-word target ("提交"/"Pay now") is ALSO 'local' —
    // perform() then shows a per-action card instead of erroring out, and never
    // covers it with the turn grant (review P2-1). drag/upload stay opaque even
    // locally.
    if (LOCAL_VERBS.has(verb ?? '') && isLoopbackPage(facts))
        return 'local';
    if (verb === 'evaluate' || verb === 'drag' || verb === 'upload')
        return 'unknown';
    if (verb === 'select' && facts.tag !== 'select')
        return 'unknown';
    if (['fill', 'type', 'select', 'paste'].includes(verb ?? ''))
        return facts.hasInlineMutation || configuredDanger ? 'unknown' : 'ordinary';
    if (['back', 'forward'].includes(verb ?? ''))
        return CORE_DANGER.test(text) || configuredDanger ? 'unknown' : 'ordinary';
    if (verb === 'scroll')
        return 'ordinary';
    if (verb === 'key' && !/^(Enter|Return|Space| )$/i.test(parts[1] ?? ''))
        return 'unknown';
    // Every keyboard path is classified from its focused target and form, including
    // modifiers. Neither Ctrl+Enter nor Ctrl+S gets an early safe-key exemption.
    if (/(支付|付款|\b(?:pay|payment|checkout|purchase|buy)\b)/i.test(text))
        return 'pay';
    if (/(发送|\bsend\b)/i.test(text))
        return 'send';
    if (/(删除|移除|注销|\b(?:delete|remove)\b)/i.test(text))
        return 'delete';
    if (CORE_DANGER.test(text))
        return 'save';
    if (configuredDanger || verb === 'key')
        return 'unknown';
    if (facts.role === 'tab' || facts.tag === 'a' && facts.href.startsWith('http') || ORDINARY_TARGET.test(label))
        return 'ordinary';
    return 'unknown';
}
const REQUIRED_FIELDS: Record<Exclude<Kind, 'ordinary' | 'unknown' | 'local'>, string[]> = { pay: ['orderId', 'recipient', 'amount', 'currency'], send: ['recipient', 'content'], delete: ['objectId'], save: ['objectId'] };
const normalize = (value: string) => value.trim();
function extractedAuthority(kind: Exclude<Kind, 'ordinary' | 'unknown' | 'local'>, text: string): Record<string, string> {
    // Only complete affirmative command templates carry reusable authority.
    // Quoted page text, questions, conditions and explanatory prose cannot match.
    const parsed: Record<string, string> = {};
    const command = normalize(text);
    if (kind === 'pay') {
        const match = command.match(/^(?:请\s*)?(?:支付|付款|购买|下单|pay|purchase|buy)\s*(?:订单|order)\s*[:：#]?\s*(.+?)\s+(?:给|收款方|to|recipient)\s*[:：]?\s*(.+?)\s+(?:(?:金额|amount)\s*[:：]?\s*)?(\d+(?:\.\d+)?)\s*([A-Z]{3}|人民币|元)[。.!！]?$/i);
        if (match) {
            parsed.orderId = normalize(match[1]!);
            parsed.recipient = normalize(match[2]!);
            parsed.amount = match[3]!;
            parsed.currency = ['人民币', '元'].includes(match[4]!) ? 'CNY' : match[4]!.toUpperCase();
        }
    }
    else if (kind === 'send') {
        const match = command.match(/^(?:请\s*)?(?:发送|send)\s*(?:给|接收人|收件人|to|recipient)\s*[:：]?\s*(.+?)\s+(?:内容|content|message)\s*[:：]?\s*[「“"]([\s\S]*)[」”"][。.!！]?$/i);
        if (match) {
            parsed.recipient = normalize(match[1]!);
            parsed.content = match[2]!;
        }
    }
    else {
        const action = kind === 'delete' ? '删除|移除|delete|remove' : '保存|提交|save|submit';
        const match = command.match(new RegExp('^(?:请\\s*)?(?:' + action + ')(?:\\s*(?:对象|object))?\\s*[:：]?\\s*[「“"]([^」”"]+)[」”"][。.!！]?$', 'i'));
        if (match)
            parsed.objectId = normalize(match[1]!);
    }
    return parsed;
}
function canonicalAmount(value: string): string {
    if (!/^\d+(?:\.\d+)?$/.test(value))
        return value;
    const [integer, fraction] = value.split('.');
    const whole = integer!.replace(/^0+(?=\d)/, '');
    const decimals = fraction?.replace(/0+$/, '');
    return decimals ? whole + '.' + decimals : whole;
}
function originalAuthority(kind: Kind, facts: BrowserActionFacts, messages: BrowserUserAuthority[]): boolean {
    if (kind === 'ordinary' || kind === 'unknown' || kind === 'local')
        return false;
    return messages.some(m => {
        if (NEGATED_OR_CONDITIONAL.test(m.text) || !INTENT[kind].test(m.text))
            return false;
        const parsed = extractedAuthority(kind, m.text);
        return REQUIRED_FIELDS[kind].every(key => parsed[key] !== undefined && (key === 'amount' ? canonicalAmount(facts.fields[key]!) === canonicalAmount(parsed[key]!) : key === 'currency' ? facts.fields[key]!.toUpperCase() === parsed[key] : facts.fields[key] === parsed[key]));
    });
}
const CARD_MODIFIER_ORDER = ['control', 'alt', 'shift', 'meta'] as const;
const canonicalModifiers = (values: string[]): string[] => CARD_MODIFIER_ORDER.filter(mod => values.some(value => value.toLowerCase() === mod));
/** POO-378 rule 6: the structured main sentence is derived by the host from the
 *  command and the page's real target — model and page cannot rewrite it.
 *  Values come from the runtime's parameter views so the sentence matches what
 *  is actually dispatched (review P1-A: multi-token fill/select values, `key`
 *  modifiers from the single `+`-joined token). */
function localCardMain(parts: string[], facts: BrowserActionFacts): BrowserActionMain {
    const verb = parts[0]?.toLowerCase() ?? '';
    // Review P1-B: a page-level target has no element text — facts.name is the
    // page body and must never appear in the main sentence. click falls back to
    // the position variant, fill to the unnamed variant; select stays
    // `{key:'select', target:''}` and the renderer swaps to selectUnnamed.
    const pageLevelTarget = facts.tag === 'body' || facts.tag === 'html';
    const target = pageLevelTarget ? '' : facts.display?.targetLabel || facts.name;
    if (verb === 'click' || verb === 'click-at')
        return target ? { key: 'click', target } : { key: 'clickPosition' };
    if (verb === 'fill') {
        const value = fillInputValue(parts);
        return target ? { key: 'fill', target, value } : { key: 'fillUnnamed', value };
    }
    if (verb === 'type')
        return { key: 'type', value: typedInputText(parts) };
    if (verb === 'select')
        return { key: 'select', target, value: selectInputValue(parts) };
    if (verb === 'paste')
        return { key: 'paste' };
    if (verb === 'key') {
        // Review P1-A: the dispatcher reads modifiers from parts[2] as one
        // `+`-joined token (`key s control+shift`), not from parts[2..].
        const stroke = keyStroke(parts);
        const modifiers = canonicalModifiers(stroke.modifiers);
        return modifiers.length ? { key: 'key', value: stroke.key, modifiers } : { key: 'key', value: stroke.key };
    }
    return { key: 'evaluate' };
}
function businessCardMain(kind: Kind, facts: BrowserActionFacts): BrowserActionMain {
    if (kind === 'pay')
        return { key: 'pay', amount: facts.fields.amount ?? '', currency: facts.fields.currency ?? '' };
    if (kind === 'send')
        return { key: 'send', recipient: facts.fields.recipient ?? '' };
    if (kind === 'delete')
        return { key: 'delete', object: facts.fields.objectId ?? '' };
    if (kind === 'save')
        return { key: 'save', object: facts.fields.objectId ?? '' };
    // ordinary/unknown never present a card; unreachable on presentation paths.
    throw Error('Browser action kind shows no confirmation card');
}
/** POO-400 rule 9: the element text an EXTERNAL card may show. The display
 *  probe wins; `facts.name` is only a fallback for a concrete @eN/click-at
 *  target or an interactive control. Page-level targets (body/html) and
 *  evaluate never carry element text, so page body text cannot reach a card
 *  (risk R7). */
function externalElementText(parts: string[], facts: BrowserActionFacts): string {
    const verb = parts[0]?.toLowerCase() ?? '';
    if (verb === 'evaluate' || facts.tag === 'body' || facts.tag === 'html')
        return '';
    const label = facts.display?.targetLabel;
    if (label)
        return label;
    const concrete = parts.some(part => /^@e\d+$/.test(part)) || verb === 'click-at';
    const interactive = facts.role !== '' || ['button', 'a', 'input', 'textarea', 'select', 'option', 'summary'].includes(facts.tag);
    return concrete || interactive ? facts.name : '';
}
/** POO-400 rule 9: the external card's main sentence, derived from the command
 *  and the page's real target. The eight pre-existing verbs reuse the local
 *  mapping (review P1-A parameter views); drag, upload, navigate, back and
 *  forward get the new sentence keys. A business action whose facts are
 *  incomplete ALSO uses the verb sentence — never a business sentence with an
 *  empty object name. */
function externalCardMain(parts: string[], facts: BrowserActionFacts): BrowserActionMain {
    const verb = parts[0]?.toLowerCase() ?? '';
    const target = externalElementText(parts, facts);
    if (verb === 'click' || verb === 'click-at')
        return target ? { key: 'click', target } : { key: 'clickPosition' };
    if (verb === 'fill') {
        const value = fillInputValue(parts);
        return target ? { key: 'fill', target, value } : { key: 'fillUnnamed', value };
    }
    if (verb === 'type')
        return { key: 'type', value: typedInputText(parts) };
    if (verb === 'select')
        return { key: 'select', target, value: selectInputValue(parts) };
    if (verb === 'paste')
        return { key: 'paste' };
    if (verb === 'key') {
        const stroke = keyStroke(parts);
        const modifiers = canonicalModifiers(stroke.modifiers);
        return modifiers.length ? { key: 'key', value: stroke.key, modifiers } : { key: 'key', value: stroke.key };
    }
    if (verb === 'drag')
        return { key: 'drag' };
    if (verb === 'upload')
        return { key: 'upload', count: parts.slice(2).length };
    if (verb === 'navigate')
        return { key: 'navigate', url: parts.slice(1).join(' ') };
    if (verb === 'back')
        return { key: 'back' };
    if (verb === 'forward')
        return { key: 'forward' };
    return { key: 'evaluate' };
}
/** POO-400 rule 9: the fact rows of an external card — site (top-level host),
 *  title (when known), the element text only when the main sentence omits it
 *  (type/key/paste/clickPosition/drag/upload), and the frame source for
 *  cross-origin frames (AUTH rule for frames unchanged). Never the page body. */
function externalCardFactRows(facts: BrowserActionFacts, main: BrowserActionMain, elementText: string): Array<{ key: string; label?: string; value: string }> {
    const rows: Array<{ key: string; label?: string; value: string }> = [];
    rows.push({ key: 'site', value: new URL(facts.url).host });
    if (facts.display?.pageTitle)
        rows.push({ key: 'title', value: facts.display.pageTitle });
    if (elementText && ['type', 'key', 'paste', 'clickPosition', 'drag', 'upload'].includes(main.key))
        rows.push({ key: 'target', value: elementText });
    const origin = new URL(facts.url).origin;
    const frameOrigin = facts.frameUrl ? new URL(facts.frameUrl).origin : undefined;
    if (frameOrigin !== undefined && frameOrigin !== origin)
        rows.push({ key: 'frame', value: new URL(facts.frameUrl).host });
    return rows;
}
/** POO-473 交付物 3（凭证打码）：the mask shown wherever a credential card's
 *  input value would appear — main sentence, technical-details command and the
 *  legacy fields command row all derive from the masked parts, so the
 *  plaintext never reaches the card face. Presentation ONLY: the digest, the
 *  model signal and the dispatcher keep the original parts. */
const CREDENTIAL_VALUE_MASK = '●●●●●●●●';
function maskCredentialParts(parts: string[], isCredentialTarget: boolean): string[] {
    if (!isCredentialTarget)
        return parts;
    const verb = parts[0]?.toLowerCase() ?? '';
    // The value-carrying verbs: fill keeps its target ref, type/paste/select
    // collapse to verb (+ref) + the single mask token — the same shape the
    // runtime's parameter views (fillInputValue/typedInputText/
    // selectInputValue) read the value from.
    if (verb === 'fill' || verb === 'select')
        return [parts[0]!, parts[1] ?? '', CREDENTIAL_VALUE_MASK];
    if (verb === 'type' || verb === 'paste')
        return [parts[0]!, CREDENTIAL_VALUE_MASK];
    return parts;
}
/** POO-400 rule 8/9: the external card — plain-language main sentence, fact
 *  rows, the FULL original command in the details, `once` scope only (no
 *  session grant is ever offered or written for an external page).
 *  POO-472: a RECORDABLE action's external card carries `rememberable`
 *  instead — the four-key card (允许一次 / 这次对话都允许 / 始终允许 /
 *  不允许); the first six black-list items never see the flag. */
function externalCard(facts: BrowserActionFacts, parts: string[], recordableCard: boolean): BrowserActionCard {
    const main = externalCardMain(parts, facts);
    return {
        variant: 'external',
        main,
        facts: externalCardFactRows(facts, main, externalElementText(parts, facts)),
        // Rule 9: the details view shows the FULL original command, untruncated.
        command: parts.join(' '),
        scope: recordableCard ? 'rememberable' : 'once',
    };
}
/** POO-378 rule 7/18: the fact rows. Local pages show site (host:port), title
 *  (when known), the target label only when the main sentence omits it, and the
 *  frame source for cross-origin frames. Business pages show the rule 18 rows
 *  plus the domain; amounts stay in the main sentence. */
function cardFactRows(kind: Kind, facts: BrowserActionFacts, main: BrowserActionMain): Array<{ key: string; label?: string; value: string }> {
    const rows: Array<{ key: string; label?: string; value: string }> = [];
    if (kind === 'local') {
        rows.push({ key: 'site', value: new URL(facts.url).host });
        if (facts.display?.pageTitle)
            rows.push({ key: 'title', value: facts.display.pageTitle });
        // Page-level (evaluate) and focus/position-level actions (type, key,
        // paste, clickPosition) do not name the target in their main sentence —
        // the label joins the fact row when it is known. A PAGE-LEVEL target
        // (no focus: inspectAction fell back to document.body) has no element
        // text, only the page body — rule 7 keeps the body out of the fact
        // rows too (review adjudication).
        const pageLevelTarget = facts.tag === 'body' || facts.tag === 'html';
        if (!pageLevelTarget && (main.key === 'type' || main.key === 'key' || main.key === 'paste' || main.key === 'clickPosition')) {
            const target = facts.display?.targetLabel || facts.name;
            if (target)
                rows.push({ key: 'target', value: target });
        }
        const origin = loopbackPageOrigin(facts.url) ?? new URL(facts.url).origin;
        const frameOrigin = facts.frameUrl ? new URL(facts.frameUrl).origin : undefined;
        if (frameOrigin !== undefined && frameOrigin !== origin)
            rows.push({ key: 'frame', value: new URL(facts.frameUrl).host });
        return rows;
    }
    if (kind === 'pay') {
        if (facts.fields.recipient)
            rows.push({ key: 'recipient', value: facts.fields.recipient });
        if (facts.fields.orderId)
            rows.push({ key: 'order', value: facts.fields.orderId });
    }
    else if (kind === 'send') {
        if (facts.fields.content)
            rows.push({ key: 'content', value: facts.fields.content });
    }
    rows.push({ key: 'domain', value: new URL(facts.url).hostname });
    return rows;
}
function structuredCard(kind: Kind, facts: BrowserActionFacts, parts: string[], localAlwaysConfirm: boolean, externalCardPath: boolean, recordableCard = false): BrowserActionCard | undefined {
    // POO-400: the external card path always presents the new 'external'
    // variant; a business action with COMPLETE facts keeps its business card.
    if (externalCardPath)
        return externalCard(facts, parts, recordableCard);
    // ordinary/unknown kinds never reach a confirmation card.
    if (kind !== 'local' && kind !== 'pay' && kind !== 'send' && kind !== 'delete' && kind !== 'save')
        return undefined;
    const main = kind === 'local' ? localCardMain(parts, facts) : businessCardMain(kind, facts);
    return {
        variant: kind === 'local' ? 'local' : 'business',
        main,
        facts: cardFactRows(kind, facts, main),
        // Rule 9: the details view shows the FULL original command, untruncated.
        command: parts.join(' '),
        ...(kind !== 'local' && facts.display?.targetLabel ? { targetLabel: facts.display.targetLabel } : {}),
        // POO-472: a recordable action's card (external OR complete business
        // face — the 发送 business card is outbound, recordable) offers the
        // remember levels; every other card stays once (two keys).
        scope: kind === 'local' ? localAlwaysConfirm ? 'alwaysAsk' : 'turnAndSession' : recordableCard ? 'rememberable' : 'once',
    };
}
function presentation(kind: Kind, facts: BrowserActionFacts, digest: string, parts: string[], localAlwaysConfirm = false, externalCardPath = false, recordableCard = false): BrowserActionPresentation {
    const labels: Record<string, string> = { orderId: '订单', objectId: '对象', recipient: kind === 'pay' ? '收款方' : '接收人', amount: '金额', currency: '币种', content: '消息内容' };
    const operations: Record<Kind, string> = { pay: '支付订单', send: '发送消息', delete: '删除', save: '保存或提交', ordinary: '页面操作', unknown: '待核对操作', local: i18n.t('browserAuthorization.operation.local') };
    // The card anchors on the browser-side top-level origin (the trust anchor,
    // review P1-1), and names the frame separately when the action runs in a
    // frame on a different origin.
    const origin = loopbackPageOrigin(facts.url) ?? new URL(facts.url).origin;
    const frameOrigin = facts.frameUrl ? new URL(facts.frameUrl).origin : undefined;
    const fields: Array<[
        string,
        string
    ]> = [['网站', origin], ['操作', operations[kind]]];
    if (frameOrigin !== undefined && frameOrigin !== origin)
        fields.push([i18n.t('browserAuthorization.field.frame'), frameOrigin]);
    if (externalCardPath) {
        // POO-400 rule 9 (legacy fields for the external card): site,
        // operation, [frame], target, full command. No business field rows, no
        // grant note, and never the page body (externalElementText).
        fields.push(['目标', externalElementText(parts, facts) || facts.role || facts.tag]);
        fields.push([i18n.t('browserAuthorization.field.command'), parts.join(' ')]);
    }
    else {
        for (const k of (kind === 'ordinary' || kind === 'unknown' || kind === 'local' ? [] : REQUIRED_FIELDS[kind]))
            if (facts.fields[k])
                fields.push([labels[k]!, facts.fields[k]!]);
        fields.push(['目标', facts.name || facts.role || facts.tag]);
        // presentation() only runs on the confirmation path, i.e. when the session
        // has no turn grant for this origin yet.
        if (kind === 'local') {
            // Review P2-2: approving covers every subsequent local operation for
            // this turn, so the card must show WHAT is about to run — the full
            // command (script, typed text, key combination), truncated.
            const command = parts.join(' ');
            fields.push([i18n.t('browserAuthorization.field.command'), command.length > 200 ? command.slice(0, 200) : command]);
            // A configured-dangerous-word action re-confirms on EVERY occurrence, so
            // its card must not promise the per-turn grant (review P2, copy must
            // match behavior).
            fields.push(['说明', i18n.t(localAlwaysConfirm ? 'browserAuthorization.localAlwaysConfirmNote' : 'browserAuthorization.localGrantNote')]);
        }
    }
    const card = structuredCard(kind, facts, parts, localAlwaysConfirm, externalCardPath, recordableCard);
    return {
        phase: 'awaiting_authorization',
        fields,
        actionDigest: digest,
        // POO-378: structured card mirrors the legacy fields for the new
        // renderer layout; fields above stay byte-identical.
        ...(card ? { card } : {}),
    };
}
/** Trusted native dispatcher proved that no input was sent. */
export class BrowserActionNotDispatched extends Error {
}
/** POO-378 rule 14: a failure AFTER dispatch on a loopback page is a local
 *  failure with a cause — never an "outcome unknown". The message is the
 *  English model-facing sentence including the original page error, and the
 *  assistant is told to re-observe before retrying. */
export class BrowserActionLocalFailure extends Error {
    constructor(readonly category: 'script_error' | 'cancelled' | 'failed', message: string) {
        super(message);
    }
}
const PAGE_ERROR_MARKER = '[BROWSER_PAGE_ERROR]';
const LOCAL_FAILURE_GUIDANCE = 'Tell the user what failed; re-observe the page (snapshot) and fix the script or target before retrying.';
function classifyLocalFailure(e: unknown, leaseSignal: AbortSignal | undefined, parentSignal: AbortSignal | undefined): BrowserActionLocalFailure {
    const raw = e instanceof Error ? e.message : String(e);
    const markerIndex = raw.indexOf(PAGE_ERROR_MARKER);
    if (markerIndex >= 0) {
        // The page itself threw; surface its original error text.
        const pageError = raw.slice(markerIndex + PAGE_ERROR_MARKER.length).replace(/^[:\s]+/, '').trim();
        return new BrowserActionLocalFailure('script_error', `Browser action on the local page failed (script_error). Page error: ${pageError}. ${LOCAL_FAILURE_GUIDANCE}`);
    }
    // Cancelled: the dispatch lease or the parent signal was aborted when the
    // error surfaced — nothing was sent.
    if (leaseSignal?.aborted || parentSignal?.aborted)
        return new BrowserActionLocalFailure('cancelled', `Browser action on the local page failed (cancelled). ${raw} ${LOCAL_FAILURE_GUIDANCE}`);
    return new BrowserActionLocalFailure('failed', `Browser action on the local page failed (failed). ${raw} ${LOCAL_FAILURE_GUIDANCE}`);
}
/** POO-378: native pre-dispatch refusals caused by the page or zoom state
 *  changing while the card waited (browser-pane-manager verdicts). Permission
 *  and lease refusals are NOT page changes. */
export function isPageChangeRefusal(message: string): boolean {
    return /Browser (?:zoom changed|target (?:changed|expired)|click landing target changed)/.test(message);
}
export class BrowserActionAuthorization {
    private active = new Map<string, {
        scope: string;
        resolve: (d: BrowserActionDecision) => void;
        digest: string;
        /** POO-378 rule 10/12: only a clean local card offers the session
         *  grant; resolve() rejects alwaysAllow on every other card. */
        offersSessionGrant: boolean;
        /** POO-472 (GRANT-02): only the recordable four-key cards offer
         *  「始终允许」; POO-473 (spec §7) adds the clean local card (spec §7
         *  统一四键, long-lived localSite grant) — resolve() rejects persistent
         *  on every other card (always-ask, once, two-key). */
        offersForeverGrant: boolean;
    }>();
    private cancellationGeneration = 0;
    private dispatches = new Set<AbortController>();
    private operations = new Map<string, Promise<unknown>>();
    private operationScope = "";
    // Per-origin approvals for 'local' (loopback page) probing. Valid only while
    // the scope and the original user message stay unchanged; cancel() clears.
    private localGrants = new Map<string, { scopeKey: string; userSource: string }>();
    // POO-400 rule 7: digests of the actions the user explicitly DENIED this
    // turn (review F3: keyed by verb + target text + arguments, so a re-render
    // that changes the @eN ref cannot ride the agreement again). Actions on
    // this list can never ride the two-model agreement again in the same
    // turn; a direct dispatch still shows the card and the user decides
    // again. cancel() and a scope switch clear the list.
    private deniedCommands = new Set<string>();
    constructor(private readonly deps: {
        audit?: (event: BrowserActionAudit) => void | Promise<void>;
        scope: () => BrowserActionScope;
        assertCurrent: (scope: BrowserActionScope) => void;
        facts: (parts: string[]) => Promise<BrowserActionFacts>;
        policy: (scope: BrowserActionScope) => Promise<BrowserPolicyResponse>;
        userMessages: () => BrowserUserAuthority[];
        confirm: (request: BrowserActionConfirmation) => void;
        settled?: (requestId: string,
                   phase: 'invalidated_before_dispatch' | 'dispatched_outcome_unknown',
                   reason: BrowserActionSettleReason) => void;
        closed?: (requestId: string) => void;
        signal?: () => AbortSignal | undefined;
        // POO-378 rule 1: the session permission mode, read fresh on every
        // perform() entry. A missing callback or undefined mode never frees an
        // action (fail-safe default; legacy hosts behave as before).
        permissionMode?: () => PermissionMode | undefined;
        // POO-565: the session plan-mode overlay, read fresh on every
        // perform() entry. While it is on the authorization layer never treats
        // the session as allow-all (external actions follow 'ask' semantics;
        // local actions are not freed). Undefined = legacy host, unchanged.
        planMode?: () => boolean | undefined;
        // POO-378 rule 10: session-scoped grants for loopback origins, hosted
        // by the caller so they survive per-turn authorization rebuilds.
        sessionGrant?: { has(origin: string): boolean; add(origin: string): void };
        // POO-477: remembered-grant signals for the external-page model
        // decision (spec §4 — the 账号+网站+类别 query). POO-472 wires the real
        // remembered-grants store: the callback now RECEIVES the query
        // dimensions (the page's trusted top-level http(s) origin — '' when
        // facts.url carries none, fail-safe — plus the recordable categories
        // this action could classify into) and answers for BOTH host levels.
        // While the callback is absent the default stays SAFE both ways:
        // grant stays {session:false, forever:false} (nothing rides a grant
        // that does not exist) and deniedThisTurn keeps THIS core's own
        // turn-denial list. When it IS present, `deniedThisTurn` ORs into the
        // core's list: the spec keeps 本回合明确拒绝 > 记住的授权, and the
        // wiring hosts no denial list of its own — the core's
        // deniedCommands (same verb+target+argument key as the agreement)
        // stays authoritative either way.
        authzSignalHints?: (request: { origin: string; categories: readonly WebsiteGrantCategory[] }) => { grant: { session: boolean; forever: boolean }; deniedThisTurn: boolean };
        // POO-472: the SESSION level (「这次对话都允许」) host for real website
        // grants — written by THIS core right after a recordable card approval
        // that offered the level, keyed (origin, category) by the card's own
        // black-list item. Per-session in-memory state lives on the wiring
        // side (BrowserAuthorizationGrants); the FOREVER level goes through
        // websiteForeverGrant into the persistent remembered-grants store.
        websiteSessionGrant?: { add(origin: string, category: WebsiteGrantCategory): void };
        // POO-472: the FOREVER level (「始终允许」) write path — the injected
        // persistent store validates again on write (category ∈
        // RECORDABLE_ITEMS, origin http(s)); a rejection surfaces to the audit
        // trail via the failed card's regular flow and the grant never lies.
        websiteForeverGrant?: { add(origin: string, category: WebsiteGrantCategory): void };
        // POO-473 (spec §7 统一四键): the LOCAL preview page's FOREVER level
        // (「始终允许」) — the persistent remembered-grants store's `localSite`
        // kind, keyed 账号+loopback origin (no category dimension: it covers
        // every clean local action on the origin). Read fresh on every clean
        // local action (with the wiring's unattended guard) and written right
        // after a persistent approval on a card that offered it (resolve()
        // rejects persistent everywhere else). A rejection surfaces through
        // the wiring's error logging and the grant never lies.
        localSiteForeverGrant?: { has(origin: string): boolean; add(origin: string): void };
        // Pacing for the bounded pre-dispatch re-authorization retries; tests inject an immediate no-op.
        retryDelay?: (ms: number) => void | Promise<void>;
    }) { }
    /** Retry pacing; defaults to a real timer when deps.retryDelay is not injected. */
    private async wait(ms: number): Promise<void> {
        if (this.deps.retryDelay) {
            await this.deps.retryDelay(ms);
            return;
        }
        await new Promise<void>(resolve => setTimeout(resolve, ms));
    }
    async readPolicy(): Promise<BrowserPolicyResponse> {
        const scope = this.deps.scope();
        this.deps.assertCurrent(scope);
        const p = browserPolicyResponseSchema.parse(await this.deps.policy(scope));
        this.deps.assertCurrent(scope);
        if (p.productSpaceId !== scope.productSpaceId)
            throw Error('Browser policy changed ProductSpace');
        if (p.policyDigest !== browserActionDigest(p.policy))
            throw Error('Browser policy digest mismatch');
        return p;
    }
    resolve(requestId: string, scope: BrowserActionScope, decision: BrowserActionDecision): boolean {
        const pending = this.active.get(requestId);
        // POO-378 rule 10/12: alwaysAllow is only accepted on a card that
        // offered the session grant (clean local cards). Business cards and
        // dangerous-word local cards never offer it.
        // POO-472 (GRANT-02): persistent is only accepted on a card that
        // offered the FOREVER level (the recordable four-key cards) — a
        // forged 「始终允许」 on an always-ask / once / two-key card is
        // rejected without consuming it.
        if (!pending || pending.scope !== browserActionDigest(scope) || pending.digest !== decision.actionDigest || (decision.alwaysAllow === true && !pending.offersSessionGrant) || (decision.persistent === true && !pending.offersForeverGrant))
            return false;
        try {
            this.deps.assertCurrent(scope);
        }
        catch {
            return false;
        }
        this.active.delete(requestId);
        pending.resolve({ ...decision, reason: 'user' });
        return true;
    }
    cancel(): void {
        this.cancellationGeneration++;
        this.localGrants.clear();
        this.deniedCommands.clear();
        for (const controller of this.dispatches)
            controller.abort();
        for (const [id, p] of this.active) {
            this.active.delete(id);
            p.resolve({ allowed: false, actionDigest: p.digest, reason: 'cancelled' });
        }
    }
    async perform<T>(parts: string[], dispatch: (facts: BrowserActionFacts, lease: BrowserActionDispatchLease) => Promise<T>, options: {
        automatic?: boolean;
        /** POO-400: set ONLY by the runtime's `act` branch — the model cannot
         *  forge it because it can only send `act <sub-step>` or a direct
         *  command. 'auto' requests two-model auto-execution (this method
         *  re-derives the whole verdict); 'confirm' forces the confirmation
         *  card for an agreed-but-dangerous or navigation command. Local
         *  pages ignore it entirely (rule 1). */
        agreement?: 'auto' | 'confirm';
    } = {}): Promise<T> {
        const scope = this.deps.scope();
        this.deps.assertCurrent(scope);
        const auditBase = { actionId: randomUUID(), scopeDigest: browserActionDigest(scope), sessionId: scope.sessionId, generation: scope.generation, command: parts[0] ?? '', commandDigest: browserActionDigest(parts), sourceMessageIds: this.deps.userMessages().map(message => message.id) };
        const scopeKey = browserActionDigest(scope);
        if (this.operationScope !== scopeKey) {
            this.cancel();
            this.operations.clear();
            this.operationScope = scopeKey;
        }
        const cancellationGeneration = this.cancellationGeneration;
        const assertNotCancelled = () => { if (cancellationGeneration !== this.cancellationGeneration)
            throw new BrowserActionNotDispatched('Browser action cancelled before dispatch; nothing was executed'); };
        const policy = await this.readPolicy();
        assertNotCancelled();
        if (options.automatic && !policy.policy.autoAcceptEnabled)
            throw Error("Browser automatic execution disabled by current policy");
        const facts = await this.deps.facts(parts);
        assertNotCancelled();
        this.deps.assertCurrent(scope);
        if (!facts.connected)
            throw Error('Browser target invalidated before dispatch; nothing was executed');
        const userSource = browserActionDigest(this.deps.userMessages());
        const kind = kindOf(parts, facts, policy);
        // POO-400 rule 1/2: EXTERNAL means the trusted TOP-LEVEL origin is not a
        // loopback one — NOT !isLoopbackPage: a loopback top-level page with an
        // external frame keeps today's conservative refusal (rule 1 keeps it a
        // local page for every other rule).
        const external = loopbackPageOrigin(facts.url) === null;
        // POO-378 rule 1: the session permission mode is read fresh on every
        // perform() entry (moved above the POO-477 external wiring — still
        // exactly one fresh read per perform()). A missing callback or an
        // undefined mode never frees an action; for the external model below it
        // maps to the conservative 'ask' semantics (认不出就问).
        const mode = this.deps.permissionMode?.();
        // POO-565: the plan overlay forces 'ask' semantics regardless of the
        // base mode (the model only distinguishes allow-all vs not; the old
        // 'safe' mode was equivalent to 'ask' here, behavior unchanged).
        const planMode = this.deps.planMode?.() === true;
        const missingFacts = kind !== 'ordinary' && kind !== 'unknown' && kind !== 'local' && REQUIRED_FIELDS[kind].some(key => !facts.fields[key]);
        // Rule 2: the two hard refusals below (missing business facts, opaque
        // consequence) only remain for non-external pages. On an external page
        // a blocked action falls through to the confirmation card instead.
        if (!external) {
            if (missingFacts) {
                await this.deps.audit?.({ ...auditBase, kind, result: 'not_dispatched', reason: 'missing_business_facts' });
                throw Error('Browser action consequence unclear: required business facts are missing. Re-observe and replan; nothing was executed.');
            }
            if (kind === 'unknown') {
                await this.deps.audit?.({ ...auditBase, kind, result: 'not_dispatched', reason: 'consequence_unclear' });
                throw Error('Browser action consequence unclear: re-observe and replan; ask the user if still unclear. Nothing was executed.');
            }
        }
        // POO-400 rules 3/4/6 re-derived views (hoisted above the POO-477 model
        // wiring so the model signal and the agreement verdict share ONE set of
        // parameter views — review P1-A): the same parsed values the dispatch
        // handlers send. No behavior change for the agreement itself.
        const verb = parts[0]?.toLowerCase() ?? '';
        const pageLevelTarget = verb === 'evaluate' || facts.tag === 'body' || facts.tag === 'html';
        const agreementTargetText = pageLevelTarget ? '' : facts.display?.targetLabel || facts.name;
        const agreementArgumentText = verb === 'fill' ? fillInputValue(parts)
            : verb === 'select' ? selectInputValue(parts)
                : verb === 'key' ? keyStroke(parts).key
                    : '';
        const agreementVerdict = agreementBlock(verb, agreementTargetText, agreementArgumentText, policy.policy.dangerousWords);
        // Review F3: the turn denial list is keyed by verb + target text +
        // arguments — the SAME views as the agreement match. A re-render that
        // moves the same button to a new @eN ref cannot ride the agreement
        // again; page-level targets and argument-less verbs fall back to the
        // raw command digest. One expression serves both the write (denial)
        // and this read — and the POO-477 model's deniedThisTurn fallback.
        const denialKey = agreementTargetText || agreementArgumentText
            ? browserActionDigest({ verb, targetText: agreementTargetText, argumentText: agreementArgumentText })
            : auditBase.commandDigest;
        // ------------------------------------------------------------------
        // POO-477（审查 P1-1 修订）：判定核心接线（spec §1 判定顺序）。EXTERNAL
        // 页面上所有动作一律先咨询黑名单判定模型（POO-471）——不只 kindOf
        // 'unknown'：链接/标签页/浏览词目标/输入框标签或值/网址上的规格词与业务
        // 卡路径此前都被 kindOf 的 ordinary/业务分类绕过，现在统一由模型裁决。
        //   模型 execute → 直接派发（ordinary 直通语义由模型的 browse/other 判定
        //   承接，行为不变）；模型 card → 业务要素齐全（pay/send/delete/save 的
        //   REQUIRED_FIELDS 完整）沿用现有业务卡呈现，否则现有 external 卡；
        //   originalAuthority（用户原话模板授权）在模型 card 之后、业务要素齐全
        //   时仍生效（保持 POO-113 语义，审计 original_authority——第三轮审查
        //   P2-5：confirmed 只留给用户点了本动作的卡）。kindOf 保留用于业务
        //   要素与本机分类，但不再决定「问不问」。本机 loopback 页面不进模型
        //   （kindOf 先答 'local'，spec §7 本机规则一行不改）；两模型协商通道
        //   照旧，但模型裁决为黑名单卡（blacklistItem 非空）时不自动执行（审查
        //   P1-2，第三轮 P1-A 收窄：OTHER 卡照旧走协商，协商不得越过黑名单）。
        //   evaluate 的脚本正文由模型在动词层面强制排除。
        // 档位映射（fail-safe）：undefined / 未知值 → 'ask'（现状 undefined 永不
        // frees；ask 语义 = 认不出就问，保守出卡）。
        // ------------------------------------------------------------------
        // 凭证识别（spec §1：凭证是前六项，任何档位每次问、任何授权盖不过）：
        // 密码框/验证码/银行卡号栏来自 display 线索（cdp 探测）；「即将输入的值」
        // 的 16–19 位连续数字在这里判（审查 P1-3③：探测只能看到旧值，正在输入
        // 的卡号只能在授权核心的信号构造处判；第三轮审查 P3-1：匹配前先去空白
        // ——「4111 1111 1111 1111」的分组书写同样命中）。模型对凭证目标恒出卡
        // （credential 属 ALWAYS_ASK，任何 grant 都盖不过）。
        const signalInputValue = verb === 'fill' ? fillInputValue(parts)
            : verb === 'type' || verb === 'paste' ? typedInputText(parts)
                : verb === 'select' ? selectInputValue(parts)
                    : '';
        // POO-473 交付物 3（打码）：凭证卡（密码/验证码目标，或即将输入的值是
        // 16–19 位卡号）的输入值绝不以明文上卡面 —— legacy fields 的命令行与
        // card.main / card.command（技术细节）里的输入值统一替换为 ●×8。判定与
        // digest 仍用原始 parts（打码只在呈现，见 presentation 调用点）。
        const isCredentialTarget = (facts.display?.isCredentialTarget ?? false) || /^\d{16,19}$/.test(signalInputValue.replace(/\s+/g, '').replace(/-/g, ''));
        // ------------------------------------------------------------------
        // POO-472（spec §4 记住维度 = 账号 + 网站 + 动作类别）：审查修复（upload
        // 授权查询类别隔离）—— 两阶段判定，可记类别与模型的命中项一一对应
        // （RECORDABLE_ITEMS，不合并）：
        //   1) 先以空 grant 调 decideBrowserAuthorization 取命中项 —— classify
        //      不读 grant，命中项与授权无关，结果精确；grant 只影响模型的记住
        //      授权分支；
        //   2) 结果为可记卡且命中项映射到 website 类别时，只按
        //      {origin, categories:[该类别]} 查 hints，再调一次 decide。
        // 此前 upload 一次查询合并 ['outbound','upload'] 两类别，hints 多类别
        // 取 OR —— 只记住其中一类时，另一类同站动作不再出卡，违反「记住维度
        // = 账号 + 网站 + 动作类别」。origin 取受信的顶层页面 http(s) origin
        // （与卡面/本机授权同一锚点）；facts.url 解析不出 http(s) origin 时传
        // ''——库端校验按「无授权」兜底，绝不朝放行方向出错。
        // ------------------------------------------------------------------
        const websiteGrantOrigin = websiteGrantOriginPattern(facts.url) ?? '';
        const externalModelDecision: BrowserAuthzDecision | null = external
            ? (() => {
                // 两阶段共用同一份信号底座；grant 与 deniedThisTurn 按阶段注入
                // （deniedThisTurn 第二阶段按命中类别单查后仍与本核心的回合拒绝
                // 清单取 OR —— 「本回合明确拒绝 > 记住的授权」在两条来源下都
                // 成立，由 wiring 用例钉住）。
                const signalBase: Omit<BrowserAuthSignal, 'grant'> = {
                    pageType: 'external',
                    mode: mode === 'allow-all' && !planMode ? 'allow-all' : 'ask',
                    verb: verb as BrowserAuthVerb,
                    // evaluate / body/html 页级目标不带元素文字（facts.name 是页面正文）。
                    targetText: pageLevelTarget ? '' : facts.display?.targetLabel || facts.name,
                    inputValue: signalInputValue,
                    destinationText: verb === 'navigate' ? parts.slice(1).join(' ') : '',
                    // 区域文字是主进程线索（POO-477 第 2 步探测，非 digest 块）；
                    // 模型只对激活键（回车/空格）把它并入匹配文本。
                    regionText: verb === 'key' ? facts.display?.regionText ?? '' : '',
                    keyName: verb === 'key' ? parts[1] ?? '' : '',
                    // 第四轮（审查 P3）：去空白后再去连字符 —— 「4111-1111-1111-1111」
                    // 的连字符分组书写与空格分组同样命中。
                    isCredentialTarget,
                    factsIncomplete: facts.incomplete === true,
                    opsWords: policy.policy.dangerousWords,
                    deniedThisTurn: this.deniedCommands.has(denialKey),
                    tag: facts.tag,
                    href: facts.href,
                    hasInlineMutation: facts.hasInlineMutation,
                    formText: facts.formText,
                    iconClueText: facts.display?.iconClueText,
                    containerText: facts.display?.containerText,
                    role: facts.role,
                };
                // 第一阶段：空 grant，只为取命中项。
                const blankGrantDecision = decideBrowserAuthorization({ ...signalBase, grant: { session: false, forever: false } });
                const hitCategory = blankGrantDecision.kind === 'card' && blankGrantDecision.tier === 'recordable' && blankGrantDecision.blacklistItem !== null
                    ? asWebsiteGrantCategory(blankGrantDecision.blacklistItem.item)
                    : null;
                if (hitCategory === null)
                    return blankGrantDecision;
                // 第二阶段：命中类别的单类别授权查询（类别隔离的落点）。
                const authzHints = this.deps.authzSignalHints?.({ origin: websiteGrantOrigin, categories: [hitCategory] });
                return decideBrowserAuthorization({
                    ...signalBase,
                    grant: authzHints?.grant ?? { session: false, forever: false },
                    deniedThisTurn: (authzHints?.deniedThisTurn ?? false) || this.deniedCommands.has(denialKey),
                });
            })()
            : null;
        const externalModelAuto = externalModelDecision?.kind === 'execute';
        const externalModelCard = externalModelDecision?.kind === 'card';
        // POO-472（GRANT-02 第一道闸）：卡上提供过哪些档位由模型自己的
        // cardOptions 说——只有可记四键卡（tier recordable、黑名单命中项为
        // 后三类、cardOptions 同时含 allow-session/allow-forever）提供记住；
        // 前六项/未知动词/本回合拒绝过的两键卡与既有 once 卡一样什么档位都
        // 不提供。resolve() 与会话管理层以本标记为唯一依据。
        const recordableCard = externalModelCard
            && externalModelDecision!.tier === 'recordable'
            && externalModelDecision!.blacklistItem !== null
            && externalModelDecision!.cardOptions.includes('allow-session')
            && externalModelDecision!.cardOptions.includes('allow-forever');
        // 审计理由映射（审查 P3-①）：统一按 `model:${reasonKey}` 组合 —— 模型放行
        // 的三个来源（浏览 / 完全访问非黑名单 / 记住的授权）各占一个 grantReason
        // 值，词序与模型的 reasonKey 逐字一致。
        const externalModelGrantReason = externalModelAuto
            ? `model:${externalModelDecision!.reasonKey}` as 'model:browse' | 'model:other:allow-all' | 'model:grant:session' | 'model:grant:forever'
            : undefined;
        // POO-378 rule 1: allow-all frees 'local' (loopback page) actions —
        // INCLUDING dangerous-word targets (rule 2, same trust level as the
        // user's own shell). It never frees an external action here: the
        // external page follows the model above (spec §1 黑名单制).
        // POO-565: the plan overlay suspends the free path — read-only
        // enforced sessions confirm local actions like the old 'safe' mode did.
        const modeFree = kind === 'local' && mode === 'allow-all' && !planMode;
        // 'local' dispatches without re-asking only while the grant was created
        // under the same scope and the same original user message (same turn).
        // A loopback action whose target or typed content hits an admin-configured
        // dangerous word stays 'local' (so it shows a card instead of throwing
        // "missing business facts", review P2-1) but is NEVER covered by the
        // turn grant or the session grant: every occurrence re-confirms (P2-1).
        const localAlwaysConfirm = kind === 'local' && hitsConfiguredDanger(localDangerText(parts, facts), policy);
        const localOrigin = loopbackPageOrigin(facts.url);
        const turnGrant = kind === 'local' && !localAlwaysConfirm && (() => {
            // kind === 'local' proves the top-level page is loopback; the grant is
            // keyed by that trusted top-level origin, not by the frame's claim.
            const grant = this.localGrants.get(localOrigin!);
            return grant !== undefined && grant.scopeKey === scopeKey && grant.userSource === userSource;
        })();
        // POO-378 rule 10: the session grant covers clean local actions on the
        // granted top-level origin across turns; dangerous-word actions are
        // never covered (rule 12).
        const sessionGranted = kind === 'local' && !localAlwaysConfirm && localOrigin !== null && (this.deps.sessionGrant?.has(localOrigin) ?? false);
        // POO-473 (spec §7): the same coverage question for the persistent
        // localSite level (本机预览页的「始终允许」). Same guard shape as the
        // session grant — dangerous-word actions (localAlwaysConfirm) are
        // never covered, and the wiring-side host answers false for
        // unattended turns (记住的授权无人值守不认).
        const localForeverGranted = kind === 'local' && !localAlwaysConfirm && localOrigin !== null && (this.deps.localSiteForeverGrant?.has(localOrigin) ?? false);
        const covered = modeFree || turnGrant || sessionGranted || localForeverGranted;
        // POO-400 rules 3/4/6: two-model agreement auto-execution, re-derived
        // by THIS authorization core on external pages. Every condition must
        // hold: external page, act asked 'auto' with the runtime's automatic
        // flag, the managed switch is on, the kind is ordinary/unknown (a
        // business kind never rides the agreement), the zero-dependency
        // verdict is clean (never-automatic verbs, navigation, dangerous words
        // from the default AND admin lists), and the user has not explicitly
        // denied this command earlier in the turn. The verb/target/argument
        // views and the denial key are derived ONCE above the POO-477 model
        // wiring and shared with it.
        // Review F1: an incomplete probe (an oversized field was truncated)
        // makes kindOf answer 'unknown' BEFORE any dangerous-word check — the
        // agreement must never fire on a half-read page; the forced card
        // decides instead (宁多弹卡).
        // Review F5: for kind 'unknown' the classifier's OWN text view
        // (actionText — label + href + form text + arguments) must also be
        // checked against the admin word list, or a direct dispatch (card)
        // would be STRICTER than the agreed act path (auto-execute).
        // A submit control that could SUBMIT A FORM without showing the user
        // any readable text never rides the agreement. What must confirm is
        // "a control that submits a form but has nothing readable to show":
        // <input type=submit|image> is exactly that, ALWAYS (its value/alt
        // is its only possible label and both are frequently absent), and a
        // <button> whose type defaults to or is set to submit is that only
        // when it lives in a form AND its name carries no letter or number
        // — pure emoji, icon-font private-use characters (U+F0C7), zero-
        // width space and half-width modifier letters like U+FF9E render
        // nothing readable. A button OUTSIDE a form cannot submit anything,
        // so it keeps the agreed path even when unreadable; a labeled
        // button's text is already covered by the dangerous-word check
        // （提交型控件：input 一律确认，表单内无可读文字的 button 才确认）.
        // facts.inForm MISSING reads as inside a form (conservative: a host
        // that cannot answer still asks). HTMLButtonElement.type DEFAULTS
        // to 'submit', so the facts.tag arm exists on purpose — without it
        // every plain <button> would lose the agreement.
        const hasReadableText = /[\p{Ll}\p{Lu}\p{Lt}\p{Lo}\p{N}]/u.test(facts.name);
        const isSubmitControl = ['submit', 'image'].includes(facts.inputType)
            && (facts.tag === 'input' || (facts.inForm !== false && !hasReadableText));
        const agreementAuto = external && options.agreement === 'auto' && options.automatic === true
            && policy.policy.autoAcceptEnabled
            && !facts.incomplete
            && (kind === 'ordinary' || (kind === 'unknown' && !hitsConfiguredDanger(actionText(parts, facts), policy)))
            && agreementVerdict === null
            && !isSubmitControl
            // POO-477（第三轮审查 P1-A，修订上轮 P1-2）：协商压制收窄到黑名单卡 ——
            // 仅当模型裁决为 card 且带黑名单命中项（blacklistItem 非空：前六项任何
            // 档位每次问、后三项无记住授权）时压制 agreementAuto，spec §1 前六项凌驾
            // 一切，两模型的 auto 一致也不是用户授权，盖不过黑名单。OTHER/未知动词卡
            // 照旧走协商（询问档现状：认不出的干净动作仍按两模型一致自动执行，回归
            // 修复——上轮一律压制让询问/计划/未设档位下的协商通道整体失效）。模型
            // execute 时协商通道照旧。
            && !(externalModelCard && externalModelDecision!.blacklistItem !== null)
            && !this.deniedCommands.has(denialKey);
        // POO-400 rules 4/7: the FORCED card — act already decided 'confirm',
        // or it asked 'auto' but this second check refused (rule 5: no
        // execution without agreement; the user decides instead). Local pages
        // ignore `agreement` entirely (rule 1): both flags stay false there.
        // 第四轮（审查 P3）：模型 execute（browse / OTHER 放行 / 记住的授权）时
        // 'auto' 不再强制出卡 —— act auto + 已记住的 evaluate 否则「记住脚本」
        // 形同虚设（模型已放行，卡还拦）。'confirm' 的强制卡语义保留：act 明确
        // 要问用户时即使模型放行也出卡；模型 card 时照旧出卡（上方分支不变）。
        const agreementForcedCard = external && !agreementAuto
            && (options.agreement === 'confirm' || (options.agreement === 'auto' && !externalModelAuto));
        // POO-400: the new external presentation serves the blocked-action
        // card paths (opaque consequence, missing business facts, agreement
        // -forced). A business action with COMPLETE facts keeps its existing
        // business card and legacy fields untouched — the model's card verdict
        // only chooses BETWEEN the business card and the external card.
        const businessComplete = kind !== 'ordinary' && kind !== 'unknown' && kind !== 'local' && !missingFacts;
        const externalCardPath = external && !businessComplete;
        // POO-477（审查 P1-1）：originalAuthority（用户原话模板授权）在模型 card
        // 之后、业务要素齐全时仍生效（保持 POO-113 语义）——REQUIRED_FIELDS 全部
        // 在 facts.fields 上逐字比对，天然蕴含 !missingFacts，这里显式落在
        // businessComplete 上。
        const originalAuthorityApplies = businessComplete && originalAuthority(kind, facts, this.deps.userMessages());
        // Rule 13: the audit records the authorization source. Precedence:
        // the most immediate source wins; a two-model agreement outranks the
        // passive grants; 'confirmed' means the user clicked a card for THIS
        // action (requestId exists); the originalAuthority path is audited as
        // `original_authority` (third-round review P2-5 — never conflated with
        // a card click). POO-477 adds the model's execute reasons
        // (model:browse / model:other:allow-all / model:grant:session /
        // model:grant:forever) at the tail — every EXTERNAL action is ruled by
        // the model first (review P1-1), and none of the earlier sources can
        // cover an external action (they all require kind 'local').
        // 审计口径差异（POO-473 审查 P3，仅注释不改行为；POO-474 复核改准措辞）：
        // 本机（local）路径的优先级序是 covered 的判定序 —— forever_grant
        // （本机长期档）> session_grant > turn_grant，最具体的覆盖先记账；
        // 网站（external 记住授权）路径不走这套序，而是模型 grant 语义 ——
        // externalModelGrantReason 直接取判定模型的 reasonKey：生产顺序来自
        // 模型先读 grant.session、再读 grant.forever（decideBrowserAuthorization
        // 的判定序，两级都在时会话级先答）；websiteGrantLevel（browser-local-
        // grants.ts）只是诊断/测试辅助，不在生产判定路径上。
        // 两套口径并存是有意的：本机档位是同一张卡上的递进覆盖，网站档位是
        // 「账号+网站+类别」的两个独立记住层。
        const grantReason: 'permission_mode' | 'forever_grant' | 'session_grant' | 'turn_grant' | 'two_model_agreement' | 'model:browse' | 'model:other:allow-all' | 'model:grant:session' | 'model:grant:forever' | undefined = agreementAuto ? 'two_model_agreement' : modeFree ? 'permission_mode' : localForeverGranted ? 'forever_grant' : sessionGranted ? 'session_grant' : turnGrant ? 'turn_grant' : externalModelGrantReason;
        const digest = browserActionDigest({ scope, parts, facts: digestFacts(facts), userSource, policyVersion: policy.configVersion, policyDigest: policy.policyDigest });
        // Business identity survives redirects; an uncertain dispatch cannot be retried as a new click.
        // A dangerous 'local' action never dedupes across occurrences — each click
        // is its own confirmation. Covered local actions use a random key like
        // turn-granted ones (they are not bound to the shown facts digest).
        // POO-400: every EXTERNAL non-business card path (unknown, missing
        // facts, agreement-forced) and every agreement auto-execution uses a
        // random key — the old facts-only digest would collide two DIFFERENT
        // external blocked actions in one turn onto one shared promise.
        const operationKey = kind === 'ordinary' ? randomUUID()
            : kind === 'local' && (localAlwaysConfirm || covered) ? randomUUID()
                : kind === 'local' ? browserActionDigest({ scope, kind: 'local', parts, facts: { name: facts.name, tag: facts.tag, href: facts.href, frameUrl: facts.frameUrl, fields: facts.fields }, userSource })
                    : external && !businessComplete ? randomUUID()
                        : browserActionDigest({ scope, kind, fields: facts.fields, userSource });
        const prior = this.operations.get(operationKey);
        if (prior)
            return prior as Promise<T>;
        if (this.operations.size >= 256)
            throw Error('Browser action history capacity reached; start a new turn');
        let requestId: string | undefined;
        // POO-477: when the black-list model decided this external action, its
        // verdict travels on EVERY audit event of the action — the reasonKey
        // and, for a card, the blacklist item with the matched word and its
        // list (审计记录判定理由：黑名单命中项可见).
        const modelAudit = externalModelDecision === null ? {} : {
            reasonKey: externalModelDecision.reasonKey,
            ...(externalModelDecision.blacklistItem ? {
                blacklistItem: externalModelDecision.blacklistItem.item,
                matchedWord: externalModelDecision.blacklistItem.matchedWord,
                matchedList: externalModelDecision.blacklistItem.matchedList,
            } : {}),
        };
        const audit = (result: string, reason?: string) => this.deps.audit?.({ ...auditBase, kind, policyVersion: policy.configVersion, actionDigest: digest, confirmationRequestId: requestId, result, reason, ...modelAudit });
        const run = async () => {
            // POO-400: an agreement auto-execution skips the card entirely;
            // the forced card and every non-ordinary kind still ask. Local
            // grants/modes/freedoms behave exactly as before (rule 1).
            // POO-477（审查 P1-1）: an external action the MODEL executed
            // (browse / allow-all OTHER / a remembered grant) skips the card —
            // an agreement-forced card still wins (act explicitly asked for the
            // user; 协商通道照旧), and a MODEL CARD asks with the business face
            // when the business fields are complete, the external face otherwise.
            // originalAuthority survives the model card on complete business
            // facts (POO-113, audited as original_authority — third-round
            // review P2-5).
            if (!agreementAuto && (agreementForcedCard || (kind !== 'ordinary' && !externalModelAuto) || externalModelCard) && !turnGrant && !modeFree && !sessionGranted && !localForeverGranted && !originalAuthorityApplies) {
                requestId = 'browser-action-' + randomUUID();
                await audit('confirmation_requested');
                assertNotCancelled();
                let expired = false;
                const decision = await new Promise<BrowserActionDecision>((resolve, reject) => {
                    const signal = this.deps.signal?.();
                    if (signal?.aborted) {
                        reject(Error('Browser action cancelled before dispatch'));
                        return;
                    }
                    const timer = setTimeout(() => { expired = true; this.active.delete(requestId!); resolve({ allowed: false, actionDigest: digest, reason: 'timeout' }); }, 120000);
                    const abort = () => { expired = true; this.active.delete(requestId!); clearTimeout(timer); resolve({ allowed: false, actionDigest: digest, reason: 'aborted' }); };
                    signal?.addEventListener('abort', abort, { once: true });
                    this.active.set(requestId!, {
                        scope: browserActionDigest(scope),
                        digest,
                        resolve: d => { clearTimeout(timer); signal?.removeEventListener('abort', abort); resolve(d); },
                        offersSessionGrant: (kind === 'local' && !localAlwaysConfirm) || recordableCard,
                        // POO-473: a clean local card offers the FOREVER level
                        // too (the localSite grant); always-ask local cards
                        // never do.
                        offersForeverGrant: recordableCard || (kind === 'local' && !localAlwaysConfirm),
                    });
                    try {
                        // POO-473 交付物 3（打码）：只有呈现层拿到打码后的 parts ——
                        // digest、模型信号与派发全部仍用原始 parts。
                        this.deps.confirm({ requestId: requestId!, scope, actionDigest: digest, description: i18n.t('browserAuthorization.description'), browserAction: presentation(kind, facts, digest, maskCredentialParts(parts, isCredentialTarget), localAlwaysConfirm, externalCardPath, recordableCard) });
                    }
                    catch (e) {
                        abort();
                        reject(e);
                    }
                });
                if (!decision.allowed) {
                    // POO-400 rule 7: an explicit user denial bars this command
                    // from agreement auto-execution for the rest of the turn
                    // ("本轮不自动重试"); timeout, abort and broker cancel stay
                    // neutral. A direct dispatch of the same command still
                    // shows the card and the user decides again.
                    if (decision.reason === 'user')
                        this.deniedCommands.add(denialKey);
                    // A timeout or a broker abort leaves the renderer card stuck in
                    // 'awaiting_authorization' with a live Allow button — nothing
                    // user-driven collapses it. Mark the request invalidated so the
                    // UI retires the card; an explicit denial is user-driven (the
                    // renderer already closes its own card) and stays silent.
                    // POO-378 rule 17: timeout and abort settle with distinct
                    // reasons so the host can tell the two notices apart.
                    if (expired)
                        try { this.deps.settled?.(requestId!, 'invalidated_before_dispatch', decision.reason === 'timeout' ? 'timeout' : 'aborted'); } catch { }
                    // POO-378: an explicit user denial names the user and forbids
                    // a same-turn retry; timeout/abort/cancel keep the neutral text.
                    throw decision.reason === 'user'
                        ? Error('The user denied this browser action; nothing was executed. Do not retry it in this turn.')
                        : Error('Browser action denied or cancelled before dispatch; nothing was executed');
                }
                // The user allowed this origin for the current turn; deny,
                // timeout and abort never reach this line. ANY allowed 'local'
                // action writes the grant, but the grant only covers actions
                // that do not hit a dangerous word (review P2-1). POO-378 rule
                // 10: the session grant is written at the same point — before
                // dispatch — and only for cards that offered it (resolve()
                // already rejects alwaysAllow everywhere else).
                if (kind === 'local') {
                    this.localGrants.set(loopbackPageOrigin(facts.url)!, { scopeKey, userSource });
                    if (decision.alwaysAllow === true)
                        this.deps.sessionGrant?.add(loopbackPageOrigin(facts.url)!);
                    // POO-473 (spec §7 统一四键): the local page's 「始终允许」
                    // answer lands in the persistent remembered-grants store
                    // (kind 'localSite', 账号+loopback origin) through the
                    // injected host. resolve() only accepted persistent on a
                    // card that offered it (clean local), so an always-ask card
                    // can never reach this line. The FOREVER write additionally
                    // requires alwaysAllow === true — a bare persistent answer
                    // (没有 alwaysAllow，非渲染端线形) must NOT write the
                    // long-lived grant; same gate shape as the website path
                    // above (its branch entry already demands alwaysAllow).
                    if (decision.alwaysAllow === true && decision.persistent === true)
                        this.deps.localSiteForeverGrant?.add(loopbackPageOrigin(facts.url)!);
                }
                else if (recordableCard && decision.alwaysAllow === true) {
                    // POO-472（spec §4 三档有效期）：真实网站可记卡的记住授权在
                    // 派发前落位 —— 「这次对话都允许」进会话宿主（websiteSession-
                    // Grant，会话结束即清）；「始终允许」经注入的持久库写入
                    // （websiteForeverGrant，跨重启免问）。类别用这张卡自己的
                    // 黑名单命中项（记住维度 = 账号+网站+类别），origin 是上面
                    // 算出的受信顶层 origin；库端写入前再校验一次，非法即拒收。
                    // 未提供记住档位的卡（once/alwaysAsk/两键）到不了这里。
                    const category = asWebsiteGrantCategory(externalModelDecision!.blacklistItem!.item);
                    if (category !== null && websiteGrantOrigin !== '') {
                        if (decision.persistent === true)
                            this.deps.websiteForeverGrant?.add(websiteGrantOrigin, category);
                        else
                            this.deps.websiteSessionGrant?.add(websiteGrantOrigin, category);
                    }
                }
            }
            // The session browser rebuilds its window between turns; the desktop
            // can briefly see a different target than the probes above and
            // refuse to dispatch (BrowserActionNotDispatched, nothing executed).
            // An action that never showed a confirmation card is not bound to
            // the facts the user saw, so it may be re-authorized against fresh
            // facts: every pre-dispatch check below — policy, facts, digest
            // comparison, cancellation, fresh lease — reruns per attempt.
            // Confirmed actions never retry: the approval is bound to the exact
            // facts digest shown on the card.
            for (let attempt = 0; ; attempt++) {
                // Re-read authoritative policy after the user wait. No cached connection can authorize a stale policy.
                const latestPolicy = await this.readPolicy(), latestFacts = await this.deps.facts(parts);
                this.deps.assertCurrent(scope);
                if (digest !== browserActionDigest({ scope, parts, facts: digestFacts(latestFacts), userSource: browserActionDigest(this.deps.userMessages()), policyVersion: latestPolicy.configVersion, policyDigest: latestPolicy.policyDigest })) {
                    if (requestId)
                        this.deps.settled?.(requestId, 'invalidated_before_dispatch', 'page_or_policy_changed');
                    throw Error('Browser action or policy changed before dispatch; nothing was executed');
                }
                this.deps.assertCurrent(scope);
                // Rule 13 (third-round review P2-5): 'confirmed' keeps its exact
                // meaning — the user clicked a card for THIS action (requestId
                // exists). The originalAuthority path gets its own audit value
                // `original_authority` (the user's verbatim command-template
                // authorization, not a card click and not a passive grant).
                await audit('dispatching', grantReason ?? (requestId ? 'confirmed' : originalAuthorityApplies ? 'original_authority' : undefined));
                assertNotCancelled();
                this.deps.assertCurrent(scope);
                if (browserActionDigest(parts)!==auditBase.commandDigest || browserActionDigest(this.deps.userMessages()) !== userSource)
                    throw new BrowserActionNotDispatched('Original user request changed before dispatch; nothing was executed');
                const controller = new AbortController(), parent = this.deps.signal?.();
                if (parent?.aborted)
                    throw new BrowserActionNotDispatched('Browser action cancelled before dispatch; nothing was executed');
                const onAbort = () => controller.abort();
                parent?.addEventListener('abort', onAbort, { once: true });
                this.dispatches.add(controller);
                try {
                    const result = await dispatch(latestFacts, { id: randomUUID(), issuedAt: Date.now(), expiresAt: Date.now() + 120000, scope, signal: controller.signal });
                    await audit('dispatched', grantReason ?? (requestId ? 'confirmed' : originalAuthorityApplies ? 'original_authority' : undefined));
                    return result;
                }
                catch (e) {
                    // Bounded re-authorization: at most three more dispatch attempts
                    // (200/400/600 ms apart), only for the desktop's pre-dispatch
                    // target-change/expiry verdicts and only when no confirmation
                    // card was involved (requestId undefined).
                    if (e instanceof BrowserActionNotDispatched && !requestId && attempt < 3 && /^\[BROWSER_PRE_DISPATCH\] Browser target (changed|expired); nothing was executed/.test(e.message)) {
                        await this.wait(200 * (attempt + 1));
                        assertNotCancelled();
                        if (this.deps.signal?.()?.aborted)
                            throw new BrowserActionNotDispatched('Browser action cancelled before dispatch; nothing was executed');
                        continue;
                    }
                    if (e instanceof BrowserActionNotDispatched) {
                        if (requestId)
                            this.deps.settled?.(requestId, 'invalidated_before_dispatch', isPageChangeRefusal(e.message) ? 'page_or_policy_changed' : 'native_refused');
                        throw e;
                    }
                    // POO-378 rule 14: after dispatch on a loopback page every
                    // failure is a local failure with a cause — script error,
                    // cancellation or a plain native failure. No "outcome
                    // unknown" card, and the operation fence is lifted in the
                    // handler below so the assistant can retry.
                    if (kind === 'local')
                        throw classifyLocalFailure(e, controller.signal, parent);
                    if (requestId)
                        this.deps.settled?.(requestId, 'dispatched_outcome_unknown', 'outcome_unknown');
                    throw Error('Browser action dispatched; outcome is unverified. Check the original result. Do not repeat the action.');
                }
                finally {
                    parent?.removeEventListener('abort', onAbort);
                    this.dispatches.delete(controller);
                }
            }
        };
        const promise = run();
        this.operations.set(operationKey, promise);
        try {
            return await promise;
        }
        catch (e) {
            // POO-378 rule 14: a local failure has a KNOWN cause — record it and
            // lift the operation fence so the same action key can be retried
            // after the assistant fixes the script or target.
            if (e instanceof BrowserActionLocalFailure) {
                this.operations.delete(operationKey);
                try {
                    await audit('local_failed', e.category);
                }
                catch { }
            }
            // Known pre-dispatch failures may be reconsidered with new authorization; unknown dispatches stay fenced.
            else if (!String(e).includes('dispatched; outcome')) {
                this.operations.delete(operationKey);
                try {
                    await audit('not_dispatched', 'denied_cancelled_or_invalidated');
                }
                catch { }
            }
            else {
                try {
                    await audit('outcome_unverified', 'dispatch_result_unknown');
                }
                catch { }
            }
            throw e;
        }
        finally {
            if (requestId)
                this.deps.closed?.(requestId);
        }
    }
}

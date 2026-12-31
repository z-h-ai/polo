/**
 * POO-663 U6 (FCONN-05) — the Feishu bot-name suffix rewrite.
 *
 * The Feishu app-creation page (`https://open.feishu.cn/page/cli?…`)
 * prefills the bot's name from a per-language template that reads
 * 「<用户名>的飞书 CLI」 (zh) / "<user>'s Feishu CLI" (en) — a name that does
 * not look like Polo's own bot. This module rewrites ONLY the suffix after
 * the page loads (the user keeps their name prefix, and may still rename the
 * bot freely — a hand-edited value no longer matches and is never touched).
 *
 * Boundaries (红线):
 *  - the injected script touches NOTHING outside the one form field whose
 *    value ends with a known suffix: no storage reads/writes, no network,
 *    no other nodes;
 *  - the page gate is strict (official host + the exact create-page path);
 *    a Feishu page redesign degrades to a silent no-op — the bot keeps
 *    Feishu's default name and the connect proceeds (R1);
 *  - the React controlled input is written through the NATIVE value setter
 *    + a bubbled `input` event (the 12-29 飞书网页配方), so the framework's
 *    own state tracker picks the new value up.
 *
 * No `electron` import: the whole module is pure + a narrow webContents
 * shape, so it unit-tests without any Electron double.
 */

import { isAllowedFeishuAuthUrl } from './feishu-driver'

/** The Feishu app-creation page path the rewrite is gated on. */
export const FEISHU_APP_CREATE_PAGE_PATH = '/page/cli'

/**
 * Suffix table: [from, to]. The first three are the shipped Feishu-brand
 * defaults (zh + en straight/curly apostrophe); the Lark-brand three are the
 * same shapes for the international Lark UI (fault tolerance — a miss is a
 * no-op, never a wrong name). Values are matched at the END of the field
 * value; everything before the suffix (the user's name) is preserved.
 */
export const FEISHU_BOT_NAME_SUFFIX_TABLE: ReadonlyArray<readonly [string, string]> = [
  ['的飞书 CLI', '的Polo AI'],
  ["'s Feishu CLI", "'s Polo AI"],
  ['’s Feishu CLI', '’s Polo AI'],
  ['的Lark CLI', '的Polo AI'],
  ["'s Lark CLI", "'s Polo AI"],
  ['’s Lark CLI', '’s Polo AI'],
]

/**
 * Rewrite ONE prefilled bot name: a value ending with a known suffix gets
 * that suffix replaced (user prefix preserved); anything else — including
 * the empty string and a bare suffix with no user prefix — returns null
 * (nothing to rewrite). Order in the table does not matter: the suffixes are
 * mutually exclusive at the tail.
 */
export function rewriteFeishuBotName(value: string): string | null {
  if (!value) return null
  for (const [from, to] of FEISHU_BOT_NAME_SUFFIX_TABLE) {
    if (value.length > from.length && value.endsWith(from)) {
      return value.slice(0, value.length - from.length) + to
    }
  }
  return null
}

/**
 * The strict page gate: official https auth host (`open.<whitelisted
 * domain>`) AND exactly the create-page path. Anything else — the login
 * page, a grant page, a redesign — never gets the script.
 */
export function isFeishuAppCreatePageUrl(url: string): boolean {
  if (!isAllowedFeishuAuthUrl(url)) return false
  try {
    const parsed = new URL(url)
    const host = parsed.hostname.toLowerCase()
    const isCreateHost = ['feishu.cn', 'larksuite.com', 'larksuite.cn']
      .some(domain => host === `open.${domain}`)
    return isCreateHost && parsed.pathname === FEISHU_APP_CREATE_PAGE_PATH
  } catch {
    return false
  }
}

/**
 * The injected page script (a string for `executeJavaScript`). Behavior:
 *  - sweeps `input`/`textarea` and rewrites the ONE field whose value ends
 *    with a known suffix (React-controlled inputs go through the native
 *    value setter + a bubbled `input` event — direct `.value =` is ignored
 *    by React's value tracker);
 *  - watches for late template fills with a MutationObserver plus a 250ms
 *    poll, both dying after 20s;
 *  - idempotent by VALUE (the rewritten name no longer matches any suffix),
 *    no global flag, no storage, no network, no other nodes touched;
 *  - a hand-edited value never matches, so it is never overwritten.
 */
export function buildFeishuBotNameRenameScript(): string {
  const tableJson = JSON.stringify(FEISHU_BOT_NAME_SUFFIX_TABLE)
  return `(function () {
  var TABLE = ${tableJson};
  var DEADLINE = Date.now() + 20000;
  function reactValue(el, value) {
    var proto = (typeof HTMLTextAreaElement !== 'undefined' && el instanceof HTMLTextAreaElement)
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
    var desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(el, value);
    else el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }
  function convert(value) {
    if (typeof value !== 'string') return null;
    for (var i = 0; i < TABLE.length; i++) {
      var from = TABLE[i][0];
      if (value.length > from.length && value.lastIndexOf(from) === value.length - from.length) {
        return value.slice(0, value.length - from.length) + TABLE[i][1];
      }
    }
    return null;
  }
  function sweep() {
    var fields = document.querySelectorAll('input, textarea');
    for (var i = 0; i < fields.length; i++) {
      var el = fields[i];
      var next = convert(el.value);
      if (next !== null && el.value !== next) reactValue(el, next);
    }
  }
  var observer = null;
  function startWatch() {
    try {
      observer = new MutationObserver(function () { sweep(); });
      observer.observe(document.body || document.documentElement, { childList: true, subtree: true, characterData: true });
    } catch (e) { /* observation is best-effort; the poll below still runs */ }
  }
  var timer = setInterval(function () {
    if (Date.now() > DEADLINE) {
      clearInterval(timer);
      if (observer) observer.disconnect();
      return;
    }
    sweep();
  }, 250);
  if (document.body) startWatch();
  else document.addEventListener('DOMContentLoaded', startWatch, { once: true });
  sweep();
})();`
}

/**
 * Gate + inject on a (webContents-shaped) target. Resolves silently when the
 * window is gone or the page is not the create page; a rejected/injected
 * `executeJavaScript` (navigation torn down mid-flight, CSP-odd frame,
 * destroyed webContents) is swallowed — the bot keeps Feishu's default name
 * and the connect proceeds (R1). Never throws.
 */
export async function applyFeishuBotNameDefault(webContents: {
  isDestroyed(): boolean
  getURL(): string
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>
}): Promise<void> {
  if (webContents.isDestroyed()) return
  if (!isFeishuAppCreatePageUrl(webContents.getURL())) return
  try {
    await webContents.executeJavaScript(buildFeishuBotNameRenameScript(), false)
  } catch {
    // Silent degradation — see the module doc (R1).
  }
}

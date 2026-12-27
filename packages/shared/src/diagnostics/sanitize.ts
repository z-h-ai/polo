/**
 * Sanitizers shared by the diagnostic log, the recent-failure ring and the
 * admin request observer (POO-222 K1, OBS-LOG-03).
 *
 * Pure string functions with no Node built-ins so `admin/client.ts` — which is
 * bundled into the renderer — can import them without pulling `node:fs` into
 * the browser bundle.
 */

const MAX_DIAG_STRING_LENGTH = 200;
const MAX_DIAG_ARRAY_ITEMS = 20;

/**
 * Every query string, wherever it sits in the value: `?` plus everything up to
 * the next whitespace. A trailing-only rule let `GET https://x/api?token=… 503`
 * keep its token because the status code followed the query.
 */
const QUERY_STRING_PATTERN = /\?[^\s]*/g;
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]*/g;
const KEY_PATTERN = /\b(?:sk|pk|rk)[-_](?:ant-|proj-)?[A-Za-z0-9_-]{16,}\b/g;
/**
 * Mainland mobile numbers, with or without the +86 prefix. The first three
 * digits stay contiguous; any later digit may be preceded by one space or
 * hyphen so `138 1234 5678` and `138-1234-5678` are caught too.
 */
const PHONE_PATTERN = /(?:\+?86[-\s]?)?1[3-9]\d(?:[-\s]?\d){8}(?!\d)/g;
/**
 * Local part and label are bounded (RFC limits) on purpose: an unbounded
 * `+@` backtracks quadratically on a long run without `@`, which the
 * feedback package hits with a whole attachment in one call (POO-226).
 */
const EMAIL_PATTERN = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,255}\.[A-Za-z]{2,}/g;
/** Long hex runs: digests, raw keys, hex-encoded tokens. */
const HEX_PATTERN = /\b[A-Fa-f0-9]{32,}\b/g;
/** Any other long opaque run (base64, concatenated credentials). */
const OPAQUE_PATTERN = /[A-Za-z0-9+/_=-]{40,}/g;
/**
 * Server correlation ids are exactly the value the log must keep; they are
 * 40+ chars and would otherwise be caught by the opaque run rule. Only the
 * polo-admin shape is exempt — the literal `req_` prefix followed by a
 * lowercase hex UUID and nothing else. Any other prefix (`token_…`) is still
 * a credential run and goes.
 */
const REQUEST_ID_PATTERN = /^req_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/**
 * A user's home directory, whichever platform wrote the path: `/Users/<name>`,
 * `/home/<name>`, `C:\Users\<name>` (any drive letter, either separator,
 * case-insensitive). The name — the login name — becomes `~`; the rest of the
 * path stays, so `ENOSPC … at ~/.polo-ai/credentials.enc` still names the
 * file (POO-227). The name ends at the first separator or at a character no
 * login name holds, so a quoted path, or one followed by `: EBUSY`, keeps its
 * delimiters. Runs before every other rule: the opaque run rule would
 * otherwise shred the path (`/Users/alice/Projects/secret-roadmap/brief.md`
 * became `/[REDACTED].md`) before the home could be recognised, and a path
 * already carrying `~` no longer matches, which keeps a second pass inert.
 * System and app paths (`/usr/local/bin`, `/Applications/Polo.app`,
 * `app:///dist/…`) hold neither prefix and are left alone. The POSIX form
 * matches only where a path starts — at the beginning, or behind anything
 * but a word character: `file:///Users/alice/x`, `cwd=/home/bob`, `open
 * '/Users/alice/…'`. The look-behind refuses a `/Users/…` or `/home/…` that
 * sits inside a longer path (POO-227, third round): a URL's route segment is
 * not a login name, and `https://api.example.com/v1/home/settings` used to
 * become `…/v1~`. One longer path is still a home directory: Fedora Atomic's
 * `/var/home/<user>` (`/home` is a symlink to it, so real paths resolve
 * there) and the same layout under `/usr` (POO-227, review follow-up) — the
 * two prefixes are let through the look-behind, and nothing else behind a
 * word character is.
 */
const HOME_PATH_PATTERN = /[A-Za-z]:[\\/]Users[\\/][^/\\\s"'<>|:*?()[\]{},;]+|(?:(?<!\w)|(?<=\/var)|(?<=\/usr))\/(?:Users|home)\/[^/\\\s"'<>|:*?()[\]{},;]+/gi;

/**
 * A credential introduced by its own name — `password=…`, `key=…`, `otp: …`,
 * `pin=…` — whatever the value looks like, including as the tail of a
 * snake_case name (`login_pin=…`, `access_key=…`): `\b` does not hold before
 * a label that follows `_` (an underscore is a word character), so the
 * look-behind only rules out a preceding letter, digit or underscore and the
 * prefix group absorbs the `snake_` segments the label sits behind. The value
 * may be wrapped in single or double quotes — a JSON string, a shell
 * argument: the content between the quotes goes while both quotes stay, so
 * `{"token":"abc"}` becomes `{"token":"[REDACTED]"}` and stays parseable; an
 * empty string or a lone quote has no content to mask, an unclosed quote
 * runs to the end of the line. Catches the one shape the run-based rules
 * cannot see: a secret with no recognizable form. Runs last so it never
 * downgrades a more specific replacement; the look-aheads skip a value the
 * run rules above already replaced, which keeps a second pass idempotent.
 * `errorCode`/`statusCode` are deliberately outside the list (no label ends
 * with `code`, and inside those names no label start is free of a preceding
 * word character) so error codes stay readable in the log.
 */
const LABELED_SECRET_PATTERN = /(?<![\w])((?:[a-z0-9]+_)*)(access_?token|refresh_?token|id_?token|token|api_?key|apikey|key|private_key|client_?secret|secret|password|passwd|pwd|passcode|pin|verification_?code|sms_?code|otp|session_?id|sig(?:ature)?|credential)(["']?\s*[:=：＝]\s*)("(?!\[REDACTED[_\]])[^"\n]*"?|'(?!\[REDACTED[_\]])[^'\n]*'?|(?!\[REDACTED[_\]])[^\s,;"'&\]}]+)/gi;

/**
 * A credential header written out — `Authorization: Basic …`,
 * `Cookie: session=…`, `{"cookie":"sid=…"}`. Unlike a labeled value the
 * credential here is the whole remainder: a space separates the scheme from
 * the secret and `;` separates cookies, so the value runs to the end of the
 * line (or the closing quote). The scheme (`Basic`, `Bearer`, `Digest`) stays
 * so the log keeps saying which kind of auth was attempted. The look-ahead
 * skips a value the run rules above already replaced, scheme and quotes
 * included, which keeps a second pass idempotent.
 */
const CREDENTIAL_HEADER_PATTERN = /(["'])?\b(Authorization|Cookie)(["']?[ \t]*[:=][ \t]*)(?!(?:[A-Za-z][A-Za-z0-9*-]*[ \t]+)?["']?\[REDACTED[_\]])(?:([A-Za-z][A-Za-z0-9*-]*[ \t]+))?("[^"\n]*"?|'[^'\n]*'?|[^\s"'\n\r][^\n\r]*)/gi;

/**
 * The replacement for one credential header. A header quoted as a single
 * shell argument (`curl -H "Authorization: Bearer …" https://…`) is told
 * apart from a JSON key by its separator, which carries no quote, and ends
 * at the argument's closing quote so the rest of the command stays readable.
 */
function redactCredentialHeader(
  match: string,
  opening: string | undefined,
  label: string,
  separator: string,
  scheme: string | undefined,
  headerValue: string,
): string {
  const prefix = `${opening ?? ''}${label}${separator}${scheme ?? ''}`;
  const argumentQuoted = opening !== undefined && !/^["']/.test(separator);
  const first = headerValue[0];
  if (first === '"' || first === "'") {
    // Nothing between the colon and the quote — the argument's closing quote
    // (`-H "Cookie: "`) or an empty JSON string: nothing to mask.
    if ((argumentQuoted && first === opening) || headerValue === first + first) return match;
    const closed = headerValue.length > 1 && headerValue.endsWith(first);
    return `${prefix}${first}[REDACTED]${closed ? first : ''}`;
  }
  // A backslash in front of the closing quote is the quote's own escape
  // (the header inside a JSON string), not part of the credentials.
  let closingAt = argumentQuoted && opening !== undefined ? headerValue.indexOf(opening) : -1;
  if (closingAt > 1 && headerValue[closingAt - 1] === '\\') closingAt -= 1;
  return closingAt > 0 ? `${prefix}[REDACTED]${headerValue.slice(closingAt)}` : `${prefix}[REDACTED]`;
}

/**
 * The labeled shape with a Chinese label — `密码：…`, `验证码：123456`, `密码是 abc`,
 * `口令为…`, `PIN码：123456`. `\b` cannot be reused: a CJK character is not a
 * word character, so the boundary before `密` only exists after an ASCII one.
 * The value may not contain CJK and stops at the first Chinese character:
 * Chinese runs without spaces, so `密码是对的` would otherwise lose the rest
 * of the sentence, and a real code or secret is ASCII. Three characters is
 * the shortest worth masking (`验证码为6位数字` stays readable); 128 bounds
 * the mask. Like the ASCII rule above it accepts a value wrapped in single
 * or double quotes (content goes, the quotes stay) and skips a value the
 * earlier rules already redacted. The value may not start with a connector,
 * so the optional connector cannot be given back to re-match an already
 * redacted value. The value may sit in Chinese or full-width brackets —
 * `密码：「abc123」`, `密码：【abc123】`, `验证码：（123456）` — which the value
 * class has to exclude (they are U+3000–303F / full-width, kept out so the
 * mask never runs on into Chinese prose): the opening bracket is taken as
 * the value's wrapper and given back around the mask together with its
 * closing bracket, which the value stops in front of (POO-227). The wrapper
 * is the CJK and full-width pairs plus ASCII parentheses — not ASCII square
 * brackets, which the mask itself is made of. Because the wrapper is
 * optional, a look-ahead right after the connector refuses an opening
 * bracket that is already followed by the mask (`密码：([REDACTED])`, the
 * output for `密码：(abc123)`): without it the engine gives the bracket back
 * and reads `([REDACTED` as a fresh value, so a second pass is not inert.
 */
const CJK_LABELED_SECRET_PATTERN = /(密码|验证码|动态码|口令|密钥|令牌|[Pp][Ii][Nn]码)(["']?(?:[\s:=：＝\-→]|是|为)*)(?![\s:=：＝\-→])(?![「『【（(〈《〔\[]?\[REDACTED[_\]])([「『【（(〈《〔])?("(?!\[REDACTED[_\]])[^"\n]*"?|'(?!\[REDACTED[_\]])[^'\n]*'?|(?!\[REDACTED[_\]])[^\s,;"'&)\]}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]{3,128})([」』】）)〉》〕])?/gu;

/**
 * A bare verification code — `code=482913`, `Code: 482913`,
 * `{"code":482913}` — the shape the end-to-end pass found leaking. Only a
 * standalone `code` label is matched: `\b` fails after the `_` of
 * `error_code`/`status_code` (an underscore is a word character) and inside
 * the camelCase `errorCode`/`statusCode`, so those keep their values —
 * numeric or not — readable. The label must also stand alone as a word
 * (POO-227): a space or hyphen in front of it makes it the tail of another
 * term — `HTTP status code: 404`, `exit code: 137`, `error-code: 401`,
 * `zip code: 90210` — whose number is a status, an exit code or a postal
 * code, not a credential. Line start, a quote or `(` in front of it are
 * what a real `code` label looks like. The value must be 3–8 digits ending
 * on a word boundary, so a longer digit run or `code=482913abc` stays whole;
 * the label and separator do too. Runs last so anything the label rules
 * above already redacted is simply not digit-shaped any more, which keeps a
 * second pass idempotent.
 */
const NUMERIC_CODE_PATTERN = /((?<![\w\s-])code)(["']?\s*[:=：＝]\s*)\d{3,8}\b/gi;

/**
 * The same as a phrase: `verification code 482913`, `verification code: 482913`,
 * `your_verification_code=482913`. The underscore and camelCase spellings
 * with a separator are already labels above, but a space is not part of
 * `verification_?code`, so `verification code 482913` went through whole.
 * Here the separator is optional — the space of the phrase may be all there
 * is — and the digits are what make it a code (POO-227).
 */
const VERIFICATION_CODE_PHRASE_PATTERN = /(?<![\w])((?:[a-z0-9]+_)*)(verification[ _]?code)(["']?\s*[:=：＝]?\s*)\d{3,8}\b/gi;

/**
 * The replacement for one labeled value, ASCII or Chinese label alike. A
 * value wrapped in quotes keeps both of them (`密码是"abc"` keeps its closing
 * quote too); an empty string or a lone opening quote has nothing worth
 * masking and is given back untouched, an unclosed quote masks to the end of
 * the line.
 */
function redactLabeledValue(label: string, separator: string, value: string): string {
  const first = value[0];
  if (first === '"' || first === "'") {
    if (value === first || value === first + first) return `${label}${separator}${value}`;
    const closed = value.length > 1 && value.endsWith(first);
    return `${label}${separator}${first}[REDACTED]${closed ? first : ''}`;
  }
  return `${label}${separator}[REDACTED]`;
}

/**
 * The replacement for one CJK-labeled value: the label and connector stay,
 * the value is masked like any labeled value, and a bracket the value sat in
 * is given back around the mask (an unclosed bracket stays unclosed).
 */
function redactCjkLabeledValue(
  _match: string,
  label: string,
  separator: string,
  opening: string | undefined,
  value: string,
  closing: string | undefined,
): string {
  return `${label}${separator}${opening ?? ''}${redactLabeledValue('', '', value)}${closing ?? ''}`;
}

/**
 * Credential-shaped runs, wherever they sit. Shared by the log/attachment
 * rules below and by `redactUserText`; it knows nothing about query strings.
 */
function redactCredentialRuns(value: string): string {
  // First: a home directory loses its login name before any run rule can
  // shred the path or read a name as a phone number.
  let out = value.replace(HOME_PATH_PATTERN, '~');
  out = out.replace(BEARER_PATTERN, 'Bearer [REDACTED]');
  out = out.replace(JWT_PATTERN, '[REDACTED_TOKEN]');
  out = out.replace(KEY_PATTERN, '[REDACTED_KEY]');
  out = out.replace(PHONE_PATTERN, '[REDACTED_PHONE]');
  // `includes` is O(n); the bounded pattern still costs ~64 steps per
  // start position on a long run, so skip it when there is no `@` at all.
  if (out.includes('@')) out = out.replace(EMAIL_PATTERN, '[REDACTED_EMAIL]');
  out = out.replace(HEX_PATTERN, '[REDACTED]');
  out = out.replace(OPAQUE_PATTERN, run => (REQUEST_ID_PATTERN.test(run) ? run : '[REDACTED]'));
  out = out.replace(CREDENTIAL_HEADER_PATTERN, redactCredentialHeader);
  // Last: the run rules above name the credential more precisely
  // (`token=sk-…` stays `[REDACTED_KEY]`), and a value they already
  // replaced is skipped by the look-ahead.
  out = out.replace(
    LABELED_SECRET_PATTERN,
    (_match: string, prefix: string, label: string, separator: string, value: string) =>
      `${prefix}${redactLabeledValue(label, separator, value)}`,
  );
  out = out.replace(CJK_LABELED_SECRET_PATTERN, redactCjkLabeledValue);
  out = out.replace(
    NUMERIC_CODE_PATTERN,
    (_match: string, label: string, separator: string) => `${label}${separator}[REDACTED]`,
  );
  out = out.replace(
    VERIFICATION_CODE_PHRASE_PATTERN,
    (_match: string, prefix: string, label: string, separator: string) => `${prefix}${label}${separator}[REDACTED]`,
  );
  return out;
}

/**
 * Redact anything that looks like a credential, a phone number or an email
 * address, and strip query strings entirely — without truncating. POO-226:
 * the feedback package redacts whole attachments (log tail, recent failures)
 * with the same rules, and the 200-character cap below would make them
 * useless.
 */
export function redactDiagText(value: string): string {
  return redactCredentialRuns(value.replace(QUERY_STRING_PATTERN, ''));
}

/**
 * Query parameters that carry a credential. Only these are redacted in prose;
 * the log rule above deletes every query string because a log line is machine
 * output, while the user's own description may legitimately ask a question.
 */
const SENSITIVE_QUERY_PARAM_PATTERN = /([?&](?:access_?token|refresh_?token|id_?token|token|api_?key|apikey|secret|password|pwd|passwd|verification_?code|code|session(?:id)?|sig(?:nature)?|credential)=)[^\s&]*/gi;

/**
 * POO-226 (OBS-FB-02): the user's own description goes into the feedback
 * package verbatim, so it gets the credential rules — but a `?` keeps its
 * ordinary meaning. Only a credential-named query parameter loses its value.
 */
export function redactUserText(value: string): string {
  return redactCredentialRuns(value.replace(SENSITIVE_QUERY_PARAM_PATTERN, '$1[REDACTED]'));
}

/**
 * `redactDiagText` plus truncation to a bounded length, so a caller that
 * passes a body by mistake cannot dump it into the log.
 */
export function scrubDiagString(value: string): string {
  const out = redactDiagText(value);
  return out.length > MAX_DIAG_STRING_LENGTH
    ? `${out.slice(0, MAX_DIAG_STRING_LENGTH)}…`
    : out;
}

/**
 * POO-255: a diagnostic summary that can never carry a path. A message that
 * contains a path separator is not written at all: the stored file name is
 * `<id>_<sanitized name>`, so a name the sanitizer rewrote rides the path
 * past an exact-name replacement, and a root outside the home directory
 * (`/Volumes/…`) is left untouched by the scrubbing rules. What survives is
 * the system's own vocabulary — errno and syscall tokens.
 */
const ERRNO_TOKEN_PATTERN = /^[A-Z][A-Z0-9_]{1,31}$/;
const SYSCALL_TOKEN_PATTERN = /^[a-z0-9_]{1,31}$/;
export function pathlessDiagSummary(message: string, error: unknown): string {
  if (!/[\\/]/.test(message)) return message;
  const system = error as { code?: unknown; syscall?: unknown } | null;
  const kept: string[] = [];
  if (typeof system?.code === 'string' && ERRNO_TOKEN_PATTERN.test(system.code)) kept.push(`errno=${system.code}`);
  if (typeof system?.syscall === 'string' && SYSCALL_TOKEN_PATTERN.test(system.syscall)) kept.push(`syscall=${system.syscall}`);
  return kept.length > 0 ? `[omitted ${kept.join(' ')}]` : '[omitted]';
}

/**
 * POO-561 (brain-library card F review): a summary built from a FIXED machine
 * word plus the error's errno/syscall tokens — the message is never passed
 * through at all. For write failures whose store-side validation messages
 * embed the deposit name (a task-derived string), even a separator-free
 * message would leak user content into the support packet, which
 * `pathlessDiagSummary` lets through (it only drops separator-bearing
 * messages).
 */
export function machineWordDiagSummary(label: string, error: unknown): string {
  const system = error as { code?: unknown; syscall?: unknown } | null;
  const kept: string[] = [];
  if (typeof system?.code === 'string' && ERRNO_TOKEN_PATTERN.test(system.code)) kept.push(`errno=${system.code}`);
  if (typeof system?.syscall === 'string' && SYSCALL_TOKEN_PATTERN.test(system.syscall)) kept.push(`syscall=${system.syscall}`);
  return kept.length > 0 ? `${label} ${kept.join(' ')}` : label;
}

export type DiagFieldValue = string | number | boolean | null | undefined | readonly string[];

/**
 * Coerce one whitelisted field into a JSON-safe value. Returns `undefined`
 * for anything that is not a primitive or a short string list; an explicit
 * `null` passes through as `null` (POO-437: the timing record's four
 * nullable phase keys — "the phase was not reached" is a value, and the
 * whitelist allows the key, so the local log keeps it instead of silently
 * dropping it).
 */
export function coerceDiagField(value: unknown): string | number | boolean | string[] | null | undefined {
  if (value === null) return null;
  if (typeof value === 'string') return scrubDiagString(value);
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    const items: string[] = [];
    for (const item of value) {
      if (items.length >= MAX_DIAG_ARRAY_ITEMS) break;
      if (typeof item === 'string') items.push(scrubDiagString(item));
    }
    return items;
  }
  return undefined;
}

const UUID_SEGMENT_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OBJECT_ID_SEGMENT_PATTERN = /^[0-9a-f]{24}$/i;
const NUMERIC_SEGMENT_PATTERN = /^\d+$/;
const OPAQUE_SEGMENT_PATTERN = /^[A-Za-z0-9_-]{24,}$/;

/**
 * Collapse an admin request path into its route template: the query string is
 * dropped and every identifier-like segment (UUID, object id, pure number,
 * long opaque token) becomes `:id`. Route words are kept so the line stays
 * searchable by endpoint.
 */
export function toAdminPathTemplate(path: string): string {
  const pathname = path.split('?')[0] ?? '';
  return pathname
    .split('/')
    .map(segment => {
      if (!segment) return segment;
      if (
        UUID_SEGMENT_PATTERN.test(segment)
        || OBJECT_ID_SEGMENT_PATTERN.test(segment)
        || NUMERIC_SEGMENT_PATTERN.test(segment)
        || OPAQUE_SEGMENT_PATTERN.test(segment)
      ) {
        return ':id';
      }
      return segment;
    })
    .join('/');
}

/**
 * Key names that name a credential whatever their value looks like — an access
 * token, an API key, a password, a session id — also as a segment of a longer
 * snake_case or camelCase name (`refresh_token`, `apiKey`, `user_password`).
 * Unlike the text rules above this needs neither a separator nor a
 * recognizable value shape, which is what makes it right for structured data:
 * a field called `password` that holds an object or a number is replaced as a
 * whole.
 */
const SENSITIVE_KEY_PATTERN = /token|key|secret|password|passwd|pwd|credential|auth/i;

/**
 * The code-shaped labels the text rules know but the substring rule above
 * does not (POO-227): a PIN, a one-time password, a passcode, anything
 * `verif…` and an SMS code — `{"verificationCode":"482913"}`, `{"smsCode":482913}`,
 * `{"otp":482913}`, `{"pin":"482913"}`, `{"passcode":"abc123"}` all went
 * through whole. These match by word segment, not by substring: the key is
 * cut at camelCase boundaries and non-alphanumerics and lower-cased
 * (`verificationCode` → `verification`, `code`; `userPin` → `user`, `pin`),
 * and a segment must equal `pin`/`otp`/`passcode`, start with `verif`, or
 * the segments `sms` and `code` must sit next to each other — wherever in
 * the name (`smsCode`, `sms_code`, `userSmsCode`, `login_sms_code`) — or
 * the whole key must read `smscode` (POO-227, third round: the pair used to
 * match only as the entire key). So `pipeline`, `spinner`, `pinned` and
 * `mapping` keep their values, and so do `smsGate` and `codeReview`, where
 * the two words are not adjacent. `code` alone is deliberately not a
 * label: `errorCode`, `error_code` and
 * `MemberCircleAdmissionError.code` are diagnostic codes that must stay
 * readable. The pre-filter only avoids the cut for keys that cannot hold
 * any of the labels — a segment always contains its label as a substring.
 */
const CODE_LABEL_KEY_PREFILTER = /pin|otp|passcode|verif|sms/i;
const CODE_LABEL_SEGMENTS: ReadonlySet<string> = new Set(['pin', 'otp', 'passcode']);

function isCodeLabelKey(key: string): boolean {
  if (!CODE_LABEL_KEY_PREFILTER.test(key)) return false;
  const segments = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/);
  if (segments.join(' ') === 'smscode') return true;
  // `sms` immediately followed by `code`, at any position.
  for (let index = 0; index + 1 < segments.length; index += 1) {
    if (segments[index] === 'sms' && segments[index + 1] === 'code') return true;
  }
  return segments.some(segment => CODE_LABEL_SEGMENTS.has(segment) || segment.startsWith('verif'));
}

/**
 * Exported for the `logged_error` mirror's shallow object projection (POO-343
 * review): the same rule `redactDeep` applies at depth, used at the shallow
 * boundary — a value under a key that names a credential is replaced whole,
 * whatever the value looks like.
 */
export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key) || isCodeLabelKey(key);
}

/** What a cyclic reference becomes: JSON cannot encode a cycle. */
const CIRCULAR_REFERENCE = '[Circular]';

function isRedactableContainer(value: object): value is Record<string, unknown> | unknown[] {
  if (Array.isArray(value)) return true;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** An `Error` as the plain data JSON can carry, its text redacted. */
function redactError(error: Error): { name: string; message: string; stack: string | undefined } {
  return {
    name: redactDiagText(String(error.name)),
    message: redactDiagText(String(error.message)),
    stack: typeof error.stack === 'string' ? redactDiagText(error.stack) : error.stack,
  };
}

/**
 * `redactDiagText` over a whole JSON-shaped value (POO-227): every string
 * wherever it sits — in arrays, at any depth — plus a whole-value rule for a
 * key that names a credential. The error report's `extra` and breadcrumb
 * `data` are where a `console.error('… token=… password=…')` lands verbatim
 * as its `arguments` array, and a value-wise pass over the top level only let
 * exactly those arrays and nested objects through.
 *
 * Plain objects and arrays are rebuilt rather than edited in place: the SDK's
 * event is not the caller's object, and a second pass over the output changes
 * nothing (the text rules are idempotent and the markers below are inert). An
 * `Error` becomes `{ name, message, stack }`; anything else that is not a
 * plain object or an array — a number, a boolean, a function, a Date, a class
 * instance — is given back untouched. A cycle ends in a marker instead of a
 * recursion, and a value reached twice is rebuilt once.
 */
export function redactDeep<T>(value: T): T {
  return redactDeepValue(value, new WeakSet(), new Map()) as T;
}

function redactDeepValue(value: unknown, ancestors: WeakSet<object>, rebuilt: Map<object, unknown>): unknown {
  if (typeof value === 'string') return redactDiagText(value);
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Error) return redactError(value);
  if (!isRedactableContainer(value)) return value;
  // On the current path: a back-reference, not a shared value.
  if (ancestors.has(value)) return CIRCULAR_REFERENCE;
  const memo = rebuilt.get(value);
  if (memo !== undefined) return memo;
  ancestors.add(value);
  const out = Array.isArray(value) ? redactArray(value, ancestors, rebuilt) : redactRecord(value, ancestors, rebuilt);
  ancestors.delete(value);
  return out;
}

function redactArray(value: unknown[], ancestors: WeakSet<object>, rebuilt: Map<object, unknown>): unknown[] {
  const out = new Array(value.length);
  rebuilt.set(value, out);
  for (let index = 0; index < value.length; index += 1) {
    out[index] = redactDeepValue(value[index], ancestors, rebuilt);
  }
  return out;
}

function redactRecord(value: Record<string, unknown>, ancestors: WeakSet<object>, rebuilt: Map<object, unknown>): Record<string, unknown> {
  // A null prototype is kept as one.
  const out: Record<string, unknown> = Object.getPrototypeOf(value) === null ? Object.create(null) : {};
  rebuilt.set(value, out);
  for (const key of Object.keys(value)) {
    out[key] = isSensitiveKey(key)
      ? '[REDACTED]'
      : redactDeepValue(value[key], ancestors, rebuilt);
  }
  return out;
}

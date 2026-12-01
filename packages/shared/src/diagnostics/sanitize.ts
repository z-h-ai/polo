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
const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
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
 * Redact anything that looks like a credential, a phone number or an email
 * address, and strip query strings entirely. Truncates to a bounded length so
 * a caller that passes a body by mistake cannot dump it into the log.
 */
export function scrubDiagString(value: string): string {
  let out = value.replace(QUERY_STRING_PATTERN, '');
  out = out.replace(BEARER_PATTERN, 'Bearer [REDACTED]');
  out = out.replace(JWT_PATTERN, '[REDACTED_TOKEN]');
  out = out.replace(KEY_PATTERN, '[REDACTED_KEY]');
  out = out.replace(PHONE_PATTERN, '[REDACTED_PHONE]');
  out = out.replace(EMAIL_PATTERN, '[REDACTED_EMAIL]');
  out = out.replace(HEX_PATTERN, '[REDACTED]');
  out = out.replace(OPAQUE_PATTERN, run => (REQUEST_ID_PATTERN.test(run) ? run : '[REDACTED]'));
  return out.length > MAX_DIAG_STRING_LENGTH
    ? `${out.slice(0, MAX_DIAG_STRING_LENGTH)}…`
    : out;
}

export type DiagFieldValue = string | number | boolean | null | undefined | readonly string[];

/**
 * Coerce one whitelisted field into a JSON-safe value. Returns `undefined`
 * for anything that is not a primitive or a short string list.
 */
export function coerceDiagField(value: unknown): string | number | boolean | string[] | undefined {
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

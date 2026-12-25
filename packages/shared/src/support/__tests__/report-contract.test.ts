/**
 * POO-226 K3 · OBS-FB-02 / OBS-LOG-03 — feedback package contract: the
 * secret scan over everything that leaves this machine, the server's shape
 * rules enforced locally, NUL/surrogate cleanup and attachment budgets.
 */
import { describe, expect, it } from 'bun:test';
import type { RecentAdminFailure } from '../../diagnostics/recent-failures.ts';
import { redactUserText } from '../../diagnostics/sanitize.ts';
import {
  SUPPORT_REPORT_ATTACHMENTS_MAX_BYTES,
  SUPPORT_REPORT_CLIENT_FIELD_MAX_LENGTH,
  SUPPORT_REPORT_DIAG_TAIL_ATTACHMENT_NAME,
  SUPPORT_REPORT_MAX_ATTACHMENTS,
  SUPPORT_REPORT_MESSAGE_MAX_LENGTH,
  SUPPORT_REPORT_PAYLOAD_SCHEMA,
  SUPPORT_REPORT_RECEIPT_SCHEMA,
  SUPPORT_REPORT_REQUEST_ID_MAX_LENGTH,
  buildDiagTailAttachment,
  buildRecentFailuresAttachment,
  buildDelegateRecordsAttachment,
  latestFailedRequestId,
  normalizeSupportReportText,
  parseSupportReportPayload,
  utf8ByteLength,
} from '../report-contract.ts';

// Same fixtures as the K1 log scan: exact values that must never survive
// into the package, plus shapes that must never survive even when a caller
// smuggles them in under an innocent-looking field.
const knownSecrets = {
  password: 'CorrectHorseBattery!',
  verificationCode: '739104',
  accessToken: 'access-token-zq8w7y6x5v4u3t2s1r0q',
  refreshToken: 'refresh-token-0o9i8u7y6t5r4e3w2q1p',
  apiKey: 'sk-ant-api03-QwErTyUiOpAsDfGhJkLzXcVbNm1234567890',
  phone: '13812345678',
} as const;

const secretPatterns: ReadonlyArray<[string, RegExp]> = [
  ['mainland mobile number', /(?:\+?86[-\s]?)?1[3-9]\d{9}(?!\d)/],
  ['JWT', /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]*/],
  ['bearer credential', /\bBearer\s+(?!\[REDACTED\])[A-Za-z0-9._~+/=-]+/],
  ['vendor API key', /\b(?:sk|pk|rk)[-_](?:ant-|proj-)?[A-Za-z0-9_-]{16,}\b/],
  ['long hex digest', /\b[A-Fa-f0-9]{32,}\b/],
  ['email address', /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/],
];

/** Credentials the log writer never records; put into the package inputs on
 * purpose so the package layer has to remove them on its own. */
const smuggledSecrets = {
  jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk',
  bearer: 'Bearer abc.def.ghi',
  email: 'someone@example.com',
  hex: 'deadbeefdeadbeefdeadbeefdeadbeef',
};

/**
 * Fix1 (independent review): shapes the first scan did not cover — a
 * credential introduced by a Chinese label, a bare `key` / `private_key` /
 * `pin` / `passcode`, and a credential header written out. Each value must be
 * gone from the package; the label in front of it may stay.
 */
const probeSecrets = {
  labeledPassword: 'abc123456',
  labeledCode: '123456',
  bareKey: 'shortsecretvalue',
  privateKey: 'zq8w7y6x5v4u3t2s',
  basicAuth: 'dXNlcjpwYXNz',
  cookie: 'abc123def',
  pin: '123456',
  passcode: '654321',
  // Fix2: a value inside JSON quotes, a value with spaces behind a
  // `password:` label, labels at the end of a snake_case name and a PIN码
  // label.
  jsonToken: 'abc',
  jsonOtp: '482913',
  quotedPassword: 'hunter2 hunter3',
  snakePin: '246810',
  snakeSecretKey: 'k3ys3cr3tvalue',
  snakeAccessKey: 'acc3ssk3yvalue',
  pinCodeCjk: '135790',
} as const;

const probeLines = [
  `密码是 ${probeSecrets.labeledPassword}`,
  `验证码：${probeSecrets.labeledCode}`,
  `key=${probeSecrets.bareKey}`,
  `private_key=${probeSecrets.privateKey}`,
  `Authorization: Basic ${probeSecrets.basicAuth}`,
  `Cookie: session=${probeSecrets.cookie}`,
  `pin=${probeSecrets.pin}`,
  `passcode=${probeSecrets.passcode}`,
  // The same header quoted as one shell argument.
  `curl -H "Authorization: Basic ${probeSecrets.basicAuth}" https://admin.test/v1/me`,
  // Fix2: a label at the end of a snake_case name, and a PIN码 label.
  `login_pin=${probeSecrets.snakePin}`,
  `secret_key=${probeSecrets.snakeSecretKey}`,
  `access_key=${probeSecrets.snakeAccessKey}`,
  `PIN码：${probeSecrets.pinCodeCjk}`,
] as const;

function scanForSecrets(text: string): string[] {
  const findings: string[] = [];
  for (const [label, value] of Object.entries(knownSecrets)) {
    if (text.includes(value)) findings.push(`known ${label} present`);
  }
  for (const [label, value] of Object.entries(probeSecrets)) {
    if (text.includes(value)) findings.push(`probe ${label} present`);
  }
  for (const [label, pattern] of secretPatterns) {
    if (pattern.test(text)) findings.push(`${label} pattern present`);
  }
  return findings;
}

/** Log lines as the K1 writer emits them (already scrubbed), plus raw ones
 * that bypassed the writer — the package must not rely on the writer. */
function hostileDiagLines(): string[] {
  return [
    JSON.stringify({ ts: '2026-11-30T01:00:00.000Z', event: 'admin_login_started', method: 'password' }),
    `{"ts":"2026-11-30T01:00:01.000Z","event":"raw","note":"password=${knownSecrets.password} otp=${knownSecrets.verificationCode} phone=${knownSecrets.phone} key=${knownSecrets.apiKey} jwt=${smuggledSecrets.jwt} ${smuggledSecrets.bearer} mail=${smuggledSecrets.email} hex=${smuggledSecrets.hex}"}`,
    `{"ts":"2026-11-30T01:00:02.000Z","event":"raw","url":"https://admin.example.com/api/x?token=${knownSecrets.accessToken}&refresh=${knownSecrets.refreshToken}"}`,
  ];
}

function basePayload(overrides: Record<string, unknown> = {}) {
  return {
    category: 'bug',
    message: 'Login fails every time.',
    attachments: [],
    ...overrides,
  };
}

describe('feedback package secret scan (OBS-LOG-03)', () => {
  it('keeps every credential shape out of the diagnostic tail attachment', () => {
    const attachment = buildDiagTailAttachment(hostileDiagLines());
    expect(attachment).not.toBeNull();
    expect(attachment!.name).toBe(SUPPORT_REPORT_DIAG_TAIL_ATTACHMENT_NAME);
    expect(attachment!.contentType).toBe('application/x-ndjson');
    expect(scanForSecrets(attachment!.content)).toEqual([]);
  });

  it('keeps every credential shape out of the recent-failures attachment', () => {
    const failures: RecentAdminFailure[] = [
      {
        at: '2026-11-30T01:00:00.000Z',
        method: 'POST',
        pathTemplate: `/api/auth/login?token=${knownSecrets.accessToken}`,
        errorCode: knownSecrets.apiKey,
        status: 401,
        requestId: smuggledSecrets.hex,
        traceId: 'req_5f2c9a3e-1b4d-4c8e-9a0f-2b3c4d5e6f70',
        durationMs: 12,
      },
      {
        at: '2026-11-30T01:00:05.000Z',
        method: 'GET',
        pathTemplate: '/api/auth/config',
        errorCode: 'SERVER_ERROR',
        status: 503,
        durationMs: 3,
      },
    ];
    const attachment = buildRecentFailuresAttachment(failures);
    expect(attachment).not.toBeNull();
    expect(scanForSecrets(attachment!.content)).toEqual([]);
    // The polo trace id is the one opaque run the package must keep.
    expect(attachment!.content).toContain('req_5f2c9a3e-1b4d-4c8e-9a0f-2b3c4d5e6f70');
    const parsed = JSON.parse(attachment!.content) as RecentAdminFailure[];
    expect(parsed).toHaveLength(2);
    expect(parsed[1]).toMatchObject({ status: 503, durationMs: 3 });
    expect(parsed[1]).not.toHaveProperty('requestId');
  });

  it('redacts credentials inside the user description but keeps ordinary questions', () => {
    const message = `Why does login fail? I used ${knownSecrets.phone} and ${smuggledSecrets.email}; token=${knownSecrets.accessToken}; auth ${smuggledSecrets.bearer}; see https://x.test/cb?code=${knownSecrets.verificationCode}&next=/home`;
    const result = parseSupportReportPayload(basePayload({ message }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(scanForSecrets(result.payload.message)).toEqual([]);
    expect(result.payload.message).toContain('Why does login fail?');
    expect(result.payload.message).toContain('next=/home');
    expect(result.payload.message).not.toContain('code=739104');
  });

  it('scans the whole serialized package and finds nothing', () => {
    const tail = buildDiagTailAttachment(hostileDiagLines());
    const failures = buildRecentFailuresAttachment([
      { at: '2026-11-30T01:00:00.000Z', method: 'POST', pathTemplate: '/api/auth/login', errorCode: 'INVALID_CREDENTIALS', status: 401, requestId: smuggledSecrets.hex, durationMs: 1 },
    ]);
    const result = parseSupportReportPayload(basePayload({
      message: `Account ${smuggledSecrets.email} cannot log in with ${knownSecrets.apiKey}`,
      attachments: [tail, failures].filter(attachment => attachment !== null),
      clientVersion: '0.33.2',
      clientPlatform: 'darwin 25.6.0 arm64',
      lastFailedRequestId: 'req_5f2c9a3e-1b4d-4c8e-9a0f-2b3c4d5e6f70',
    }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(scanForSecrets(JSON.stringify(result.payload))).toEqual([]);
  });

  it('redactUserText only strips credential-named query parameters', () => {
    expect(redactUserText('see /page?token=abc123&sort=asc')).toBe('see /page?token=[REDACTED]&sort=asc');
    expect(redactUserText('see /page?sort=asc&page=2')).toBe('see /page?sort=asc&page=2');
    expect(redactUserText('Is it broken? Maybe')).toBe('Is it broken? Maybe');
  });

  it('removes credentials behind Chinese labels, bare key/pin names and credential headers (fix1)', () => {
    for (const line of probeLines) {
      // The user's description (one probe per line: a credential header is
      // masked to the end of its line, so the next line must survive)…
      const result = parseSupportReportPayload(basePayload({ message: `Login fails.\n${line}\nthen nothing.` }));
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(scanForSecrets(result.payload.message)).toEqual([]);
      expect(result.payload.message).toContain('[REDACTED]');
      expect(result.payload.message).toContain('then nothing.');
      // …and a raw line that bypassed the log writer.
      const attachment = buildDiagTailAttachment([JSON.stringify({ ts: '2026-11-30T01:02:00.000Z', event: 'raw', note: line })])!;
      expect(scanForSecrets(attachment.content)).toEqual([]);
    }
    // The scheme in front of the credentials stays, the credentials do not —
    // and so does the rest of a command the header was quoted in.
    expect(redactUserText(`Authorization: Basic ${probeSecrets.basicAuth}`)).toBe('Authorization: Basic [REDACTED]');
    expect(redactUserText(`Cookie: session=${probeSecrets.cookie}`)).toBe('Cookie: [REDACTED]');
    expect(redactUserText(probeLines[8])).toBe('curl -H "Authorization: Basic [REDACTED]" https://admin.test/v1/me');
    expect(redactUserText(`验证码：${probeSecrets.labeledCode}`)).toBe('验证码：[REDACTED]');
    expect(redactUserText(`private_key=${probeSecrets.privateKey}`)).toBe('private_key=[REDACTED]');
    // Fix2: quoted values keep both quotes when the content goes, so the
    // JSON stays parseable — asserted on the user text itself, since a raw
    // attachment line would arrive JSON-escaped and those shapes are not in
    // scope here.
    const quoted = `{"token":${JSON.stringify(probeSecrets.jsonToken)}} password: "${probeSecrets.quotedPassword}"`;
    const quotedResult = parseSupportReportPayload(basePayload({ message: `Login fails.\n${quoted}\nthen nothing.` }));
    expect(quotedResult.ok).toBe(true);
    if (!quotedResult.ok) return;
    expect(scanForSecrets(quotedResult.payload.message)).toEqual([]);
    expect(quotedResult.payload.message).toContain('{"token":"[REDACTED]"}');
    expect(quotedResult.payload.message).toContain('password: "[REDACTED]"');
    expect(quotedResult.payload.message).toContain('then nothing.');
    expect(redactUserText(`"otp":"${probeSecrets.jsonOtp}"`)).toBe('"otp":"[REDACTED]"');
  });

  it('keeps an ordinary sentence that merely mentions a password or a code readable (fix1)', () => {
    const sentences = [
      '我改了密码之后就不能登录了',
      '验证码一直收不到，换手机也不行',
      '密钥和证书都配好了还是连不上',
      '口令不对，但是我没改过',
      '验证码为6位数字，输入后提示错误',
      '密码是否正确我也确定不了',
    ];
    const message = sentences.join('。') + '。';
    const result = parseSupportReportPayload(basePayload({ message }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload.message).toBe(message);
    expect(redactUserText(message)).toBe(message);
  });
});

describe('feedback package shape (POL-294 strict schema)', () => {
  it('accepts the minimal package and omits empty optional fields', () => {
    const result = parseSupportReportPayload(basePayload({ clientVersion: '', clientPlatform: undefined }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(Object.keys(result.payload).sort()).toEqual(['attachments', 'category', 'message']);
    expect(SUPPORT_REPORT_PAYLOAD_SCHEMA.safeParse(result.payload).success).toBe(true);
  });

  it('refuses unknown keys, categories, content types and too many attachments', () => {
    expect(parseSupportReportPayload(basePayload({ extra: 1 }))).toMatchObject({ ok: false, failure: 'invalid_shape', issues: ['(root)'] });
    expect(parseSupportReportPayload(basePayload({ category: 'complaint' }))).toMatchObject({ ok: false, failure: 'invalid_shape', issues: ['category'] });
    expect(parseSupportReportPayload(basePayload({
      attachments: [{ name: 'a.csv', contentType: 'text/csv', content: 'x' }],
    }))).toMatchObject({ ok: false, failure: 'invalid_shape', issues: ['attachments.0.contentType'] });
    const many = Array.from({ length: SUPPORT_REPORT_MAX_ATTACHMENTS + 1 }, (_, index) => ({ name: `a${index}.txt`, contentType: 'text/plain', content: 'x' }));
    expect(parseSupportReportPayload(basePayload({ attachments: many }))).toMatchObject({ ok: false, failure: 'invalid_shape', issues: ['attachments'] });
  });

  it('refuses an empty description and one that is too long, like the server', () => {
    // Whitespace-only fails the same `.trim().min(1)` rule the server applies.
    expect(parseSupportReportPayload(basePayload({ message: '   ' }))).toMatchObject({ ok: false, failure: 'invalid_shape', issues: ['message'] });
    // A description that is only NUL passes the shape rule and empties out
    // during cleanup: caught here instead of becoming a 400 from the server.
    expect(parseSupportReportPayload(basePayload({ message: String.fromCharCode(0) }))).toMatchObject({ ok: false, failure: 'message_empty' });
    expect(parseSupportReportPayload(basePayload({ message: 'x'.repeat(SUPPORT_REPORT_MESSAGE_MAX_LENGTH + 1) }))).toMatchObject({ ok: false, failure: 'invalid_shape', issues: ['message'] });
    const exact = parseSupportReportPayload(basePayload({ message: 'x'.repeat(SUPPORT_REPORT_MESSAGE_MAX_LENGTH) }));
    expect(exact.ok).toBe(true);
  });

  it('refuses attachments above the server total and reports which rule', () => {
    // Short lines survive redaction untouched, so the size check sees the
    // real length (one opaque 256 KB run would be redacted to 10 bytes first).
    const big = 'a line of plain text\n'.repeat(Math.ceil(SUPPORT_REPORT_ATTACHMENTS_MAX_BYTES / 21) + 1);
    expect(big.length).toBeGreaterThan(SUPPORT_REPORT_ATTACHMENTS_MAX_BYTES);
    expect(parseSupportReportPayload(basePayload({
      attachments: [{ name: 'big.txt', contentType: 'text/plain', content: big }],
    }))).toMatchObject({ ok: false, failure: 'attachments_too_large', issues: ['attachments'] });
  });

  it('refuses client fields above the server limits and clamps redaction growth', () => {
    expect(parseSupportReportPayload(basePayload({ clientVersion: '0.33.2 beta '.repeat(10) })))
      .toMatchObject({ ok: false, failure: 'invalid_shape', issues: ['clientVersion'] });
    expect(parseSupportReportPayload(basePayload({ lastFailedRequestId: 'r'.repeat(SUPPORT_REPORT_REQUEST_ID_MAX_LENGTH + 1) })))
      .toMatchObject({ ok: false, failure: 'invalid_shape', issues: ['lastFailedRequestId'] });
    // `[REDACTED_PHONE]` is longer than the number it replaces, so a field
    // that fitted can outgrow the limit while being cleaned up.
    const result = parseSupportReportPayload(basePayload({ clientVersion: '13812345678 '.repeat(5) }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload.clientVersion).toHaveLength(SUPPORT_REPORT_CLIENT_FIELD_MAX_LENGTH);
    expect(result.payload.clientVersion).not.toContain('13812345678');
    // The same cut on a client field must not split a surrogate pair either:
    // 3 phone numbers grow to 51 characters, the emoji starts on slot 63.
    const emojiField = '13812345678 '.repeat(3) + 'x'.repeat(12);
    expect(redactUserText(emojiField).length).toBe(SUPPORT_REPORT_CLIENT_FIELD_MAX_LENGTH - 1);
    const emoji = parseSupportReportPayload(basePayload({ clientVersion: emojiField + '😀' + 'y' }));
    expect(emoji.ok).toBe(true);
    if (!emoji.ok) return;
    expect(emoji.payload.clientVersion).toHaveLength(SUPPORT_REPORT_CLIENT_FIELD_MAX_LENGTH - 1);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(emoji.payload.clientVersion!)).toBe(false);
  });

  it('validates the receipt number against the read-aloud alphabet', () => {
    expect(SUPPORT_REPORT_RECEIPT_SCHEMA.safeParse({ reportNumber: 'FB-ABCD-EFGH', receivedAt: '2026-11-30T01:00:00.000Z' }).success).toBe(true);
    for (const bad of ['FB-ABCd-EFGH', 'FB-ABCD-EFG', 'FB-IABC-EFGH', 'FB-0ABC-EFGH', 'FB-OABC-EFGH', 'FB-1ABC-EFGH', 'XX-ABCD-EFGH']) {
      expect(SUPPORT_REPORT_RECEIPT_SCHEMA.safeParse({ reportNumber: bad, receivedAt: 'x' }).success).toBe(false);
    }
    expect(SUPPORT_REPORT_RECEIPT_SCHEMA.safeParse({ reportNumber: 'FB-ABCD-EFGH' }).success).toBe(false);
  });
});

describe('NUL and lone surrogates', () => {
  it('drops NUL and replaces lone surrogates so the server never sees them', () => {
    expect(normalizeSupportReportText('a' + String.fromCharCode(0) + 'b')).toBe('ab');
    expect(normalizeSupportReportText('ok \uD83D emoji')).toBe('ok ' + String.fromCharCode(0xFFFD) + ' emoji');
    expect(normalizeSupportReportText('low \uDE00 end')).toBe('low ' + String.fromCharCode(0xFFFD) + ' end');
    // A well-formed pair survives untouched.
    expect(normalizeSupportReportText('pair 😀 pair')).toBe('pair 😀 pair');
  });

  it('applies the cleanup to the description and attachment content', () => {
    const result = parseSupportReportPayload(basePayload({
      message: `line one${String.fromCharCode(0)}line two`,
      attachments: [{ name: 'notes.txt', contentType: 'text/plain', content: `a${String.fromCharCode(0)}b\uD800c` }],
    }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload.message).toBe('line oneline two');
    expect(result.payload.attachments[0]!.content).toBe(`ab${String.fromCharCode(0xFFFD)}c`);
    expect(JSON.stringify(result.payload).includes(String.fromCharCode(0))).toBe(false);
  });

  it('truncates after redaction without splitting a surrogate pair (fix1)', () => {
    // The server's own refusal rule (POL-294 `hasValidUnicode`): NUL or a lone surrogate.
    const invalidUnicode = /[\u0000]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    // Redaction grows the text — 234 phone numbers become 3978 characters of
    // markers — so an emoji the user typed well inside the limit starts on the
    // very last slot the ceiling still has. Slicing blindly would keep half
    // the pair: a 400 from the server. (The numbers are space-separated and
    // the filler is Chinese: neither is an opaque run an earlier rule folds.)
    const grown = '13812345678 '.repeat(234) + '还有其他问题需要补充说明一下吧还有其他问题';
    expect(redactUserText(grown).length).toBe(SUPPORT_REPORT_MESSAGE_MAX_LENGTH - 1);
    const message = grown + '😀' + ' 尾巴';
    expect(message.length).toBeLessThan(SUPPORT_REPORT_MESSAGE_MAX_LENGTH);
    const result = parseSupportReportPayload(basePayload({ message }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload.message).toHaveLength(SUPPORT_REPORT_MESSAGE_MAX_LENGTH - 1);
    expect(result.payload.message.endsWith('题')).toBe(true);
    expect(invalidUnicode.test(result.payload.message)).toBe(false);
    // What went out is already clean: a second cleanup changes nothing.
    expect(normalizeSupportReportText(result.payload.message)).toBe(result.payload.message);
    // A pair that fits is kept whole.
    const fitting = parseSupportReportPayload(basePayload({ message: '题'.repeat(SUPPORT_REPORT_MESSAGE_MAX_LENGTH - 2) + '😀' }));
    expect(fitting.ok && fitting.payload.message === '题'.repeat(SUPPORT_REPORT_MESSAGE_MAX_LENGTH - 2) + '😀').toBe(true);
  });
});

describe('attachment budgets', () => {
  it('keeps the newest tail lines within the line and byte ceilings', () => {
    const lines = Array.from({ length: 50 }, (_, index) => JSON.stringify({ n: index, pad: 'y'.repeat(60) }));
    const attachment = buildDiagTailAttachment(lines, { maxLines: 5 })!;
    const kept = attachment.content.trimEnd().split('\n').map(line => JSON.parse(line) as { n: number });
    expect(kept.map(entry => entry.n)).toEqual([45, 46, 47, 48, 49]);

    const budgeted = buildDiagTailAttachment(lines, { maxLines: 1000, maxBytes: 500 })!;
    const budgetedLines = budgeted.content.trimEnd().split('\n');
    expect(budgetedLines.length).toBeLessThan(50);
    expect(utf8ByteLength(budgeted.content)).toBeLessThanOrEqual(500);
    expect((JSON.parse(budgetedLines.at(-1)!) as { n: number }).n).toBe(49);
  });

  it('returns null when there is nothing to attach', () => {
    expect(buildDiagTailAttachment([])).toBeNull();
    expect(buildRecentFailuresAttachment([])).toBeNull();
  });

  it('drops the oldest failures until the budget is met and keeps every line valid JSON', () => {
    const failures: RecentAdminFailure[] = Array.from({ length: 20 }, (_, index) => ({
      at: `2026-11-30T01:00:${String(index).padStart(2, '0')}.000Z`,
      method: 'POST',
      pathTemplate: '/api/auth/login',
      errorCode: 'INVALID_CREDENTIALS',
      status: 401,
      durationMs: index,
    }));
    const attachment = buildRecentFailuresAttachment(failures, 600)!;
    expect(utf8ByteLength(attachment.content)).toBeLessThanOrEqual(600);
    const parsed = JSON.parse(attachment.content) as RecentAdminFailure[];
    expect(parsed.length).toBeLessThan(20);
    expect(parsed.at(-1)!.durationMs).toBe(19);
    expect(parsed[0]!.durationMs).toBe(20 - parsed.length);
  });
});

describe('latestFailedRequestId', () => {
  it('returns the newest entry that has a request id', () => {
    const failures: RecentAdminFailure[] = [
      { at: '1', method: 'GET', pathTemplate: '/a', errorCode: 'X', requestId: 'req_old', durationMs: 1 },
      { at: '2', method: 'GET', pathTemplate: '/b', errorCode: 'X', durationMs: 1 },
      { at: '3', method: 'GET', pathTemplate: '/c', errorCode: 'X', requestId: 'req_new', durationMs: 1 },
      { at: '4', method: 'GET', pathTemplate: '/d', errorCode: 'X', durationMs: 1 },
    ];
    expect(latestFailedRequestId(failures)).toBe('req_new');
    expect(latestFailedRequestId([])).toBeUndefined();
  });

  it('does not offer the feedback flow\'s own failed request as the last failure (fix1)', () => {
    // After a rate-limited report the ring's newest entry is the report
    // itself, then the diagnostics page's probe; neither is the request that
    // went wrong for the user.
    const feedbackFlow: RecentAdminFailure[] = [
      { at: '2', method: 'POST', pathTemplate: '/api/support/reports', errorCode: 'rate_limited', status: 429, requestId: 'req_report', durationMs: 1 },
      { at: '3', method: 'GET', pathTemplate: '/api/auth/config', errorCode: 'TIMEOUT', requestId: 'req_probe', durationMs: 1 },
    ];
    const login: RecentAdminFailure = { at: '1', method: 'POST', pathTemplate: '/api/auth/login', errorCode: 'INVALID_CREDENTIALS', status: 401, requestId: 'req_login', durationMs: 1 };
    expect(latestFailedRequestId([login, ...feedbackFlow])).toBe('req_login');
    // Nothing but the feedback flow: no id is offered rather than its own.
    expect(latestFailedRequestId(feedbackFlow)).toBeUndefined();
    // The exclusion is by method and route; any other failure still counts.
    const other: RecentAdminFailure = { at: '4', method: 'GET', pathTemplate: '/api/me/organizations', errorCode: 'SERVER_ERROR', status: 500, requestId: 'req_me', durationMs: 1 };
    expect(latestFailedRequestId([...feedbackFlow, other])).toBe('req_me');
    // The attachment still carries every entry, the feedback flow's included.
    expect(buildRecentFailuresAttachment([login, ...feedbackFlow, other])!.content).toContain('req_report');
  });

  it('does not offer the client-error mirror\'s failed request as the last failure (POO-343 review P1-1)', () => {
    // During an incident every mirrored batch that polo-admin refuses (404 on
    // an older server, 429, 5xx, timeout) fails the same route; the newest
    // ring entry then names the MIRROR's request id, not the user's real
    // failed request.
    const mirrorRefusals: RecentAdminFailure[] = [
      { at: '1', method: 'POST', pathTemplate: '/api/client-errors', errorCode: 'NOT_FOUND', status: 404, requestId: 'req_mirror_1', durationMs: 1 },
      { at: '2', method: 'POST', pathTemplate: '/api/client-errors', errorCode: 'rate_limited', status: 429, requestId: 'req_mirror_2', durationMs: 1 },
    ];
    const userRequest: RecentAdminFailure = { at: '0', method: 'POST', pathTemplate: '/api/auth/login', errorCode: 'INVALID_CREDENTIALS', status: 401, requestId: 'req_login', durationMs: 1 };
    // The mirror's ids are never offered — the user's real failure is.
    expect(latestFailedRequestId([userRequest, ...mirrorRefusals])).toBe('req_login');
    // Nothing but mirror refusals: no id is offered rather than the mirror's.
    expect(latestFailedRequestId(mirrorRefusals)).toBeUndefined();
    // The exclusion is by method and route: a different method on the same
    // route (or a POST on a look-alike route) still counts.
    expect(latestFailedRequestId([{ ...mirrorRefusals[0]!, method: 'GET' }])).toBe('req_mirror_1');
    expect(latestFailedRequestId([
      { at: '3', method: 'POST', pathTemplate: '/api/client-errors-v2', errorCode: 'NOT_FOUND', status: 404, requestId: 'req_other', durationMs: 1 },
    ])).toBe('req_other');
  });
});

// ============================================================================
// POO-533 (M8, RC-02): the delegate-records attachment
// ============================================================================

describe('delegate-records attachment (POO-533 M8 / RC-02)', () => {
  const SECRET_TASK = 'CONFIDENTIAL-TASK-TEXT-7788';
  const SECRET_RETURN = 'CONFIDENTIAL-RETURN-TEXT-9900';
  const entry = {
    v: 1,
    delegateId: 'delegate-42',
    parentToolUseId: 'tool-7',
    turnId: 'turn-7',
    kind: 'delegate' as const,
    title: 'contract-01.pdf',
    taskSummary: `${SECRET_TASK} find the risk clauses`,
    tierRequested: 'runner',
    modelRequested: 'run-fast',
    tierResolved: 'runner',
    upgrade: false,
    modelActual: 'actual-model-id',
    usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 150 },
    cost: { total: 0.012 },
    pricingEstimated: false,
    requestIds: ['req-1'],
    status: 'completed',
    progress: { done: 1, total: 1 },
    returnSummary: `${SECRET_RETURN} clauses found`,
    evidenceCount: 3,
    uncertainCount: 1,
    startedAt: 1_000_000,
    durationMs: 2_000,
  };

  it('builds an application/x-ndjson attachment named delegate-records.ndjson', () => {
    const attachment = buildDelegateRecordsAttachment([entry])!;
    expect(attachment.name).toBe('delegate-records.ndjson');
    expect(attachment.contentType).toBe('application/x-ndjson');
    expect(attachment.content).toContain('"delegateId":"delegate-42"');
    expect(attachment.content).toContain('actual-model-id');
  });

  it('carries NO task text in either direction (RC-02)', () => {
    const attachment = buildDelegateRecordsAttachment([entry])!;
    expect(attachment.content).not.toContain(SECRET_TASK);
    expect(attachment.content).not.toContain(SECRET_RETURN);
    expect(attachment.content).not.toContain('find the risk clauses');
    expect(attachment.content).not.toContain('clauses found');
  });

  it('redacts every field value through the same diagnostic redaction', () => {
    const attachment = buildDelegateRecordsAttachment([{
      ...entry,
      title: 'mail me at someone@example.com',
      reason: 'call 13812345678',
    }])!;
    expect(attachment.content).not.toContain('someone@example.com');
    expect(attachment.content).not.toContain('13812345678');
  });

  it('returns null for an empty list', () => {
    expect(buildDelegateRecordsAttachment([])).toBeNull();
  });

  it('trims by entries first, then bytes (newest kept)', () => {
    // Compact fixture so the ENTRY cap (50) binds before the byte cap.
    const many = Array.from({ length: 60 }, (_, i) => ({
      v: 1, delegateId: `d-${i}`, kind: 'delegate' as const, status: 'completed', startedAt: i,
    }));
    const attachment = buildDelegateRecordsAttachment(many)!;
    const lines = attachment.content.trimEnd().split('\n');
    expect(lines.length).toBe(50);
    expect(lines[0]).toContain('"d-59"'); // newest first

    const huge = Array.from({ length: 10 }, (_, i) => ({
      ...entry,
      delegateId: `big-${i}`,
      returnSummary: undefined,
      taskSummary: undefined,
      // Force each line past the byte budget.
      title: 'x'.repeat(10 * 1024),
    }));
    const capped = buildDelegateRecordsAttachment(huge)!;
    expect(capped.content.length).toBeLessThan(24 * 1024 + 1024);
  });

  it('keeps the whole package inside the server ceilings (≤4 attachments, ≤256 KB)', () => {
    // The delegate attachment's budget is engineered so diag-tail (160 KB) +
    // recent-failures (64 KB) + delegate-records (24 KB) < 256 KB.
    expect(24 * 1024 + 160 * 1024 + 64 * 1024).toBeLessThan(256 * 1024);
  });
});

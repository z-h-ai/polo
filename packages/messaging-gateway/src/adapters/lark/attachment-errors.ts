/**
 * POO-552 (U2/D3) — the platform attachment error contract + Lark error map.
 *
 * Media send failures must arrive at callers as a CLOSED code vocabulary,
 * never as raw SDK innards (Plan D3). `PlatformAttachmentError` is the single
 * carrier; `mapLarkOutboundError` translates whatever the
 * `@larksuiteoapi/node-sdk` call chain throws onto it.
 *
 * Mapping notes: the SDK wraps transport failures in axios's `AxiosError`
 * and the Lark-side reason (code + msg) lives at `err.response.data`. There
 * is no published enumeration of the upload endpoints' failure codes, so the
 * size/type match is best-effort keyword judgement over the msg text with
 * HTTP 413 as the hard signal — the same "pin the value, note the source,
 * real-machine fallback" discipline the limits table (U0) uses.
 */

/** The closed reason set callers may switch on. */
export type PlatformAttachmentErrorCode =
  | 'too_large'
  | 'unsupported_type'
  | 'platform_rejected'
  | 'not_connected'

export class PlatformAttachmentError extends Error {
  readonly code: PlatformAttachmentErrorCode
  readonly platform: string

  constructor(code: PlatformAttachmentErrorCode, platform: string, message: string) {
    super(message)
    this.name = 'PlatformAttachmentError'
    this.code = code
    this.platform = platform
  }
}

/** Subset of the axios-ish error shape the Lark SDK actually produces. */
interface LarkSendErrorShape {
  code?: unknown
  msg?: unknown
  message?: unknown
  response?: { status?: unknown; data?: unknown } | null
}

function readStatusCode(error: LarkSendErrorShape): number | undefined {
  if (typeof error.response?.status === 'number') return error.response.status
  return undefined
}

function readLarkText(error: LarkSendErrorShape): string {
  const responseData = (error.response?.data ?? null) as { code?: unknown; msg?: unknown } | null
  const fromResponse = typeof responseData?.msg === 'string' ? responseData.msg : ''
  const fromTop = typeof error.msg === 'string' ? error.msg : ''
  const fromMessage = typeof error.message === 'string' ? error.message : ''
  return `${fromResponse} ${fromTop} ${fromMessage}`
}

function readLarkCode(error: LarkSendErrorShape): number | undefined {
  const responseData = (error.response?.data ?? null) as { code?: unknown } | null
  if (typeof responseData?.code === 'number') return responseData.code
  if (typeof error.code === 'number') return error.code
  return undefined
}

/**
 * Map one thrown Lark SDK error onto the closed vocabulary. Everything that
 * is not recognizably a size/format refusal lands `platform_rejected` —
 * callers must never have to parse Lark's own error text to react.
 */
export function mapLarkOutboundError(error: unknown, platform = 'lark'): PlatformAttachmentError {
  const shaped = (error ?? {}) as LarkSendErrorShape
  const status = readStatusCode(shaped)
  const text = readLarkText(shaped)
  const larkCode = readLarkCode(shaped)

  if (status === 413) {
    return new PlatformAttachmentError('too_large', platform, `Lark rejected the upload as too large (HTTP 413)`)
  }
  if (/(size|limit|too large|exceed|超限|大小)/i.test(text)) {
    return new PlatformAttachmentError('too_large', platform, `Lark rejected the upload as too large: ${text.trim() || 'no detail'}`)
  }
  if (/(format|type|ext|unsupported|格式|类型)/i.test(text)) {
    return new PlatformAttachmentError('unsupported_type', platform, `Lark rejected the upload format: ${text.trim() || 'no detail'}`)
  }
  return new PlatformAttachmentError(
    'platform_rejected',
    platform,
    `Lark rejected the media upload (status=${status ?? 'n/a'}, larkCode=${larkCode ?? 'n/a'}, ${text.trim() || 'no detail'})`,
  )
}

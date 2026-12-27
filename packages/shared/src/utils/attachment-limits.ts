/**
 * POO-552 (U0/D3) — per-platform attachment size limits for chat media.
 *
 * Single source of truth for inbound/outbound image and file size caps.
 * Adapters pre-check against these limits (inbound: abort the download and
 * drop the half-written tmp file; outbound: stat before uploading) instead
 * of letting platform SDKs fail late with opaque errors. A `null` field
 * means "no pre-check for that direction/kind":
 *
 * - the platform has no declared media capability for that direction
 *   (e.g. wechat is text-only: `sendFile` throws, clawbot drops media), or
 * - the existing code path intentionally does not pre-check outbound sizes
 *   (telegram/whatsapp outbound stays null until a wave needs it).
 *
 * Unknown platforms return `null` from `getPlatformAttachmentLimits` — new
 * platforms (wecom, dingtalk) only gain limits when their wave adds a row
 * here, keeping unexplored contracts unpre-checked instead of guessed.
 *
 * Feishu values verified against the official docs on 2026-12-26:
 * - image upload `im-v1/image/create` — "上传的图片大小不能超过 10 MB":
 *   https://open.feishu.cn/document/server-docs/im-v1/image/create
 * - file upload `im-v1/file/create` — "文件大小不得超过 30 MB":
 *   https://open.feishu.cn/document/server-docs/im-v1/file/create
 *   (outbound uses the same two upload endpoints, so one row covers both
 *   directions.)
 *
 * Telegram/WhatsApp inbound 20MB matches the pre-existing adapter cap
 * (`MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024` in adapters/telegram) and the
 * Telegram Bot API `MAX_FILE_SIZE`; the WhatsApp 20MB initial value is kept
 * from the current adapter behavior — 待真机核验.
 */

/** Size limits in bytes; `null` = do not pre-check (no media / not enforced). */
export interface PlatformAttachmentLimits {
  inboundImageBytes: number | null;
  inboundFileBytes: number | null;
  outboundImageBytes: number | null;
  outboundFileBytes: number | null;
}

/** Binary MB, matching the existing adapter caps (`20 * 1024 * 1024`). */
const MB = 1024 * 1024;

/**
 * Limits per platform key (`PlatformType` in messaging-gateway).
 * Table values are pinned by `attachment-limits.test.ts` — change a limit
 * here, update the test and cite the platform doc in this header.
 */
export const PLATFORM_ATTACHMENT_LIMITS: Record<
  "lark" | "telegram" | "whatsapp" | "wechat",
  PlatformAttachmentLimits
> = {
  lark: {
    inboundImageBytes: 10 * MB,
    inboundFileBytes: 30 * MB,
    outboundImageBytes: 10 * MB,
    outboundFileBytes: 30 * MB,
  },
  telegram: {
    inboundImageBytes: 20 * MB,
    inboundFileBytes: 20 * MB,
    outboundImageBytes: null,
    outboundFileBytes: null,
  },
  whatsapp: {
    inboundImageBytes: 20 * MB,
    inboundFileBytes: 20 * MB,
    outboundImageBytes: null,
    outboundFileBytes: null,
  },
  wechat: {
    inboundImageBytes: null,
    inboundFileBytes: null,
    outboundImageBytes: null,
    outboundFileBytes: null,
  },
};

/** Platform limits or `null` when the platform is unknown to this table. */
export function getPlatformAttachmentLimits(
  platform: string,
): PlatformAttachmentLimits | null {
  return Object.hasOwn(PLATFORM_ATTACHMENT_LIMITS, platform)
    ? PLATFORM_ATTACHMENT_LIMITS[platform as keyof typeof PLATFORM_ATTACHMENT_LIMITS]
    : null;
}

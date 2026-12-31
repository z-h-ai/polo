/**
 * POO-552 (U1/D3) — gateway copy resolver for chat media replies.
 *
 * The gateway runs outside the i18n runtime (the renderer/main i18n
 * instance is not reachable from here), so translated strings arrive
 * through an injected resolver instead of a direct i18next dependency.
 * The bootstrap wiring installs the resolver from the shared locale
 * tables; until it does — and whenever the resolver misses a key or
 * faults — `attachmentCopy` falls back to the zh-Hans literals below
 * (Plan 附录 B verbatim; placeholders follow the repo i18next convention
 * `{{param}}` instead of the plan's `{param}` shorthand).
 */

/** Placeholder values for one copy render (`{{name}}` → value). */
export type AttachmentCopyParams = Record<string, string | number>;

/**
 * Returns the final user-visible string for `key` (params already
 * interpolated), or null/undefined when the key is unknown to the caller's
 * locale table — `attachmentCopy` falls back to zh-Hans in that case.
 */
export type AttachmentCopyResolver = (
  key: string,
  params?: AttachmentCopyParams,
) => string | null | undefined;

/**
 * zh-Hans source copy (Plan 附录 B 逐字). Keep byte-identical with the
 * `messagingMedia.*` values in `packages/shared/src/i18n/locales/zh-Hans.json`
 * — `attachment-copy.test.ts` enforces the parity.
 */
const ZH_HANS_ATTACHMENT_COPY: Record<string, string> = {
  'messagingMedia.archiveFailed': '{{name}}归档到项目没有成功，已保留在会话里，可稍后在应用里手动上传。',
  'messagingMedia.archiveSkippedNoProject': '当前会话没有关联项目，{{name}}只保留在会话里。',
  'messagingMedia.archiveSkippedTooLarge': '{{name}}超过项目资料库单文件上限（{{limit}}），只保留在会话里。',
  'messagingMedia.archived': '已归档到项目「{{project}}」：{{name}}',
  'messagingMedia.archivedRenamed': '资料库已有同名文件，已以「{{newName}}」归档到项目「{{project}}」。',
  'messagingMedia.inboundDownloadFailed': '{{platform}}上的{{kind}}没能下载下来，没有接收，请重发一次。',
  'messagingMedia.inboundTooLarge': '{{platform}}不支持超过 {{limit}} 的{{kind}}，这份没有接收，请压缩后再发。',
  'messagingMedia.ingestFailed': '{{name}}没能保存进会话，这次只让助手读取了一下。',
  'messagingMedia.outboundUnsupportedType': '{{platform}}不支持发送 {{ext}} 格式的文件。',
  // POO-665 U0 — quote-forward lines + unsupported-kind sentences (七语 in
  // the locale tables; zh-Hans source literals here).
  'messagingMedia.quoteLine': '引用了：{{text}}',
  'messagingMedia.quoteLineFile': '引用了：文件「{{name}}」',
  'messagingMedia.quoteLineImage': '引用了：一张图片',
  'messagingMedia.quoteLineUnavailable': '引用了：一条没能取回的消息',
  'messagingMedia.unsupportedOther': '这种消息我还没法看，发文字、图片或文件给我吧。',
  'messagingMedia.unsupportedSticker': '表情包我还没法看，发文字、图片或文件给我吧。',
  'messagingMedia.unsupportedVideo': '视频我还没法看，发文字、图片或文件给我吧。',
  'messagingMedia.unsupportedVoice': '语音我还没法听，发文字、图片或文件给我吧。',
};

let attachmentCopyResolver: AttachmentCopyResolver | null = null;

/**
 * Install (or clear with `null`) the resolver that maps copy keys to
 * translated, already-interpolated strings. Called by the bootstrap wiring;
 * tests may inject per-case resolvers and must reset afterwards to keep the
 * module-level state out of other cases.
 */
export function setAttachmentCopyResolver(resolver: AttachmentCopyResolver | null): void {
  attachmentCopyResolver = resolver;
}

/**
 * Resolve one copy key for the user. Uses the injected resolver when it
 * yields a usable string; otherwise falls back to the zh-Hans literal.
 * A key unknown even to the fallback table returns the key itself —
 * that is a programming error worth surfacing, never an empty message.
 */
export function attachmentCopy(key: string, params?: AttachmentCopyParams): string {
  const resolver = attachmentCopyResolver;
  if (resolver) {
    try {
      const resolved = resolver(key, params);
      if (typeof resolved === 'string' && resolved.length > 0) return resolved;
    } catch {
      // A faulting translation hookup must never fail the messaging
      // pipeline — fall through to the zh-Hans literal.
    }
  }
  const template = ZH_HANS_ATTACHMENT_COPY[key];
  if (template === undefined) return key;
  return interpolateCopy(template, params);
}

/** Replace `{{name}}` placeholders; unprovided params stay untouched (i18next default). */
function interpolateCopy(template: string, params?: AttachmentCopyParams): string {
  if (!params) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (match: string, name: string) =>
    Object.hasOwn(params, name) ? String(params[name]) : match,
  );
}

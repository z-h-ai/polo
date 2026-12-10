/**
 * POO-304 (D9): `file:readDataUrl` throws this EXACT message when the device
 * cannot decode a transcode-only image (HEIC/HEIF/TIFF — no Chromium codec;
 * the platform image processor refused). The renderer maps the code onto the
 * localized 「这台设备无法显示这种图片格式」 face — the raw message stays
 * console-side.
 *
 * A LEAF module on purpose: the renderer imports the constant at runtime, so
 * it must not drag the node-side `./files.ts` (fs/child_process) into the
 * browser bundle; `./files.ts` re-exports it for the trusted side.
 */
export const IMAGE_TRANSCODE_UNSUPPORTED = 'image-format-unsupported'

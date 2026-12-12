/**
 * Byte formatter — browser-safe leaf module (POO-330).
 *
 * Extracted verbatim from binary-detection.ts so the renderer can use the
 * SAME byte formatter as the rest of the app without pulling binary-detection's
 * node:fs/node:path dependencies into the vite build graph (which externalizes
 * them and breaks `electron:build`).
 *
 * - binary-detection.ts re-exports this implementation (node-side consumers
 *   are unchanged).
 * - Renderer code (POO-330 folder chip「N 个文件 · X MB」) imports it via the
 *   `@polo-ai/shared/utils/format-bytes` exports subpath, not the utils barrel
 *   (the barrel itself pulls in node-only modules via `./files.ts`).
 */

/** Format bytes to human-readable string. */
export function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  const size = bytes / Math.pow(k, i);
  return `${size.toFixed(i > 0 ? 1 : 0)} ${sizes[i]}`;
}

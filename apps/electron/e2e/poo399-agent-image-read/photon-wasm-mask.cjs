'use strict';
/**
 * POO-399 rehearsal shim — masks reads of a photon image-library wasm
 * outside the allowed directory, so the packaged-agent image-read rehearsal
 * cannot silently pass on the build machine (where the bundle's frozen
 * build-time absolute path still exists and would otherwise serve the wasm).
 *
 * Scope, stated honestly: the shim wraps ONLY the string-path overload of
 * `fs.readFileSync`. That is exactly how upstream's loader reads the wasm
 * (a plain string path), so it covers the rehearsal's target; reads through
 * other APIs (fs.promises, file descriptors, Buffer/URL path arguments) are
 * NOT masked.
 *
 * CommonJS on purpose: Node loads it with `--require`, bun with `--preload`.
 *
 * Behavior (plan 「探针与演练脚本」):
 * - wraps fs.readFileSync's string-path overload; any string path ending in
 *   `photon_rs_bg.wasm` that is NOT inside $E2E_POO399_WASM_ALLOW_DIR (both
 *   sides realpathSync'd before comparison) throws an ENOENT-coded error;
 * - every rejection writes one stderr line `[poo399-mask] masked <path>` —
 *   the rehearsal counts these lines as `maskedReads`, its proof that the
 *   frozen path was actually exercised;
 * - an unset/empty E2E_POO399_WASM_ALLOW_DIR masks everything (the
 *   "simulate the image component unavailable" mode).
 */

const MASK_SUFFIX = 'photon_rs_bg.wasm';
const ENV_VAR = 'E2E_POO399_WASM_ALLOW_DIR';

try {
  const fs = require('node:fs');
  const path = require('node:path');
  const originalReadFileSync = fs.readFileSync;
  const allowRaw = process.env[ENV_VAR];
  const allowDir = allowRaw ? fs.realpathSync(allowRaw) : null;

  // Platform-independent containment: path.relative handles the separator
  // difference (macOS/Linux `/`, Windows `\`); a target is inside when the
  // relative path is empty (same path) or neither escaping (`..`) nor
  // absolute (e.g. a different drive on Windows).
  const isInsideAllowDir = (realPath, dir) => {
    const rel = path.relative(dir, realPath);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  };

  const maskedReadFileSync = function readFileSync(...args) {
    const target = args[0];
    const asString = typeof target === 'string' ? target : null;
    if (asString !== null && asString.endsWith(MASK_SUFFIX)) {
      let outside = true;
      if (allowDir) {
        try {
          outside = !isInsideAllowDir(fs.realpathSync(asString), allowDir);
        } catch {
          // unreadable / nonexistent target → treat as outside (masked)
          outside = true;
        }
      }
      if (outside) {
        process.stderr.write(`[poo399-mask] masked ${asString}\n`);
        const error = new Error(
          `ENOENT: no such file or directory, open '${asString}' (masked by the poo399 rehearsal shim)`,
        );
        error.code = 'ENOENT';
        error.errno = -2;
        error.syscall = 'open';
        error.path = asString;
        throw error;
      }
    }
    return originalReadFileSync.apply(fs, args);
  };

  // Keep the property shape the upstream patch and ordinary code expect.
  Object.defineProperty(maskedReadFileSync, 'name', { value: 'readFileSync', configurable: true });
  fs.readFileSync = maskedReadFileSync;
} catch (error) {
  process.stderr.write(
    `[poo399-mask] failed to install: ${error && error.stack ? error.stack : String(error)}\n`,
  );
  process.exit(1);
}

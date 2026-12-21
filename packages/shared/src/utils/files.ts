import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  mkdtempSync,
} from 'fs';
import { randomUUID } from 'crypto';
import { extname, basename, dirname, resolve, join, relative } from 'path';
import { execFileSync, execSync } from 'child_process';
import { tmpdir } from 'os';

/**
 * Strip UTF-8 BOM (Byte Order Mark) from a string.
 * BOM (\uFEFF) can appear when files are written by certain editors or tools
 * and causes JSON.parse() to fail with "Unexpected token" errors.
 */
export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
}

/**
 * Parse a JSON string, stripping any leading UTF-8 BOM.
 * Use this instead of raw JSON.parse() for any content that may originate from a file.
 */
export function safeJsonParse(text: string): unknown {
  return JSON.parse(stripBom(text));
}

/**
 * Read and parse a JSON file, handling UTF-8 BOM transparently.
 * Replaces the common JSON.parse(readFileSync(path, 'utf-8')) pattern.
 */
export function readJsonFileSync<T = unknown>(filePath: string): T {
  return JSON.parse(stripBom(readFileSync(filePath, 'utf-8'))) as T;
}

/**
 * Atomically write a file by writing to a temp file then renaming.
 * This prevents partial writes from corrupting the file on crash/interrupt.
 * Uses write-to-temp-then-rename pattern which is atomic on POSIX systems.
 */
export function atomicWriteFileSync(
  filePath: string,
  data: string | Uint8Array,
  mode?: number,
): void {
  const parentDir = dirname(filePath);
  mkdirSync(parentDir, { recursive: true });
  const tmpPath = join(
    parentDir,
    `.${basename(filePath)}.${process.pid}.${randomUUID()}.tmp`,
  );
  const targetMode = mode ?? (
    existsSync(filePath) ? statSync(filePath).mode & 0o777 : undefined
  );
  let fd: number | undefined;
  try {
    fd = openSync(tmpPath, 'wx', targetMode);
    writeFileSync(fd, data);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmpPath, filePath);
    if (targetMode !== undefined) chmodSync(filePath, targetMode);
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
    // Clean up temp file if rename failed
    try { unlinkSync(tmpPath); } catch {}
    throw error;
  }
}

interface FileLockOwner {
  schemaVersion: 1;
  pid: number;
  nonce: string;
  processStartFingerprint: string;
  createdAt: number;
}

const LOCK_OWNER_FILE = 'owner.json';
const LOCK_RETRY_MS = 10;
const LOCK_TIMEOUT_MS = 15_000;
const INVALID_LOCK_GRACE_MS = 60_000;
// SharedArrayBuffer requires cross-origin isolation, which is not available in
// every context that imports this module (e.g. the Electron preload isolated
// world). Atomics.wait — the only consumer — is illegal on the main thread
// anyway, so fall back to a plain Int32Array where SharedArrayBuffer is absent.
const syncWaitBuffer = typeof SharedArrayBuffer !== "undefined"
  ? new Int32Array(new SharedArrayBuffer(4))
  : new Int32Array(4);
let currentProcessFingerprint: string | null | undefined;

function sleepSync(milliseconds: number): void {
  Atomics.wait(syncWaitBuffer, 0, 0, milliseconds);
}

function processIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function resolveProcessStartFingerprint(
  pid: number,
  platform: NodeJS.Platform,
): string | null {
  try {
    if (platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const commandEnd = stat.lastIndexOf(')');
      if (commandEnd < 0) return null;
      // Fields after the process name start at proc field 3. starttime is
      // field 22, therefore index 19 in this suffix.
      const fields = stat.slice(commandEnd + 1).trim().split(/\s+/);
      const startTicks = fields[19];
      if (!startTicks) return null;
      let bootId = 'unknown-boot';
      try {
        bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      } catch {
        // startTicks is still unique for a PID within the current boot.
      }
      return `linux:${bootId}:${startTicks}`;
    }

    if (platform === 'darwin') {
      const started = execFileSync(
        '/bin/ps',
        ['-o', 'lstart=', '-p', String(pid)],
        {
          encoding: 'utf8',
          env: { ...process.env, LC_ALL: 'C' },
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 1_000,
        },
      ).trim();
      return started ? `darwin:${started}` : null;
    }

    if (platform === 'win32') {
      const command = [
        `$process = Get-Process -Id ${pid} -ErrorAction Stop`,
        '$process.StartTime.ToUniversalTime().Ticks',
      ].join('; ');
      const started = execFileSync(
        'powershell.exe',
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command],
        {
          encoding: 'utf8',
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 2_000,
        },
      ).trim();
      return started ? `win32:${started}` : null;
    }

    const started = execFileSync(
      'ps',
      ['-o', 'lstart=', '-p', String(pid)],
      {
        encoding: 'utf8',
        env: { ...process.env, LC_ALL: 'C' },
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 1_000,
      },
    ).trim();
    return started ? `${platform}:${started}` : null;
  } catch {
    return null;
  }
}

/**
 * Return an OS-backed identity for one process instance, not merely its PID.
 * This is used to distinguish a live lock owner from a later process that
 * reused the same PID.
 */
export function getProcessInstanceFingerprint(
  pid = process.pid,
  platform = process.platform,
): string | null {
  if (pid === process.pid && platform === process.platform) {
    if (currentProcessFingerprint === undefined) {
      currentProcessFingerprint = resolveProcessStartFingerprint(pid, platform);
    }
    return currentProcessFingerprint;
  }
  return resolveProcessStartFingerprint(pid, platform);
}

function createLockOwner(): FileLockOwner {
  const processStartFingerprint = getProcessInstanceFingerprint();
  if (!processStartFingerprint) {
    throw new Error(
      `Cannot determine process start fingerprint for file locking on ${process.platform}`,
    );
  }
  return {
    schemaVersion: 1,
    pid: process.pid,
    nonce: randomUUID(),
    processStartFingerprint,
    createdAt: Date.now(),
  };
}

function readLockOwner(lockDir: string): FileLockOwner | null {
  try {
    const value = readJsonFileSync<Partial<FileLockOwner>>(
      join(lockDir, LOCK_OWNER_FILE),
    );
    if (
      value.schemaVersion === 1
      && Number.isInteger(value.pid)
      && typeof value.nonce === 'string'
      && typeof value.processStartFingerprint === 'string'
      && typeof value.createdAt === 'number'
    ) {
      return value as FileLockOwner;
    }
  } catch {
    // Invalid owners are handled conservatively below.
  }
  return null;
}

function lockOwnerIsActive(owner: FileLockOwner): boolean {
  if (!processIsAlive(owner.pid)) return false;
  const actualFingerprint = getProcessInstanceFingerprint(owner.pid);
  // If the OS denied the instance query, prefer availability loss over
  // deleting a lock that may still be live.
  return actualFingerprint === null
    || actualFingerprint === owner.processStartFingerprint;
}

function ownerDirectoryIsActive(path: string): boolean {
  const owner = readLockOwner(path);
  if (owner) return lockOwnerIsActive(owner);
  try {
    return Date.now() - statSync(path).mtimeMs < INVALID_LOCK_GRACE_MS;
  } catch {
    return false;
  }
}

function ownersMatch(
  left: FileLockOwner | null,
  right: FileLockOwner | null,
): boolean {
  return left !== null
    && right !== null
    && left.pid === right.pid
    && left.nonce === right.nonce
    && left.processStartFingerprint === right.processStartFingerprint;
}

function releaseOwnedDirectory(path: string, owner: FileLockOwner): void {
  if (ownersMatch(readLockOwner(path), owner)) {
    rmSync(path, { recursive: true, force: true });
  }
}

function prepareOwnedDirectory(finalPath: string, owner: FileLockOwner): string {
  const preparedPath = join(
    dirname(finalPath),
    `.${basename(finalPath)}.pending.${owner.pid}.${owner.nonce}`,
  );
  rmSync(preparedPath, { recursive: true, force: true });
  mkdirSync(preparedPath, { mode: 0o700 });
  try {
    atomicWriteFileSync(
      join(preparedPath, LOCK_OWNER_FILE),
      JSON.stringify(owner),
      0o600,
    );
    return preparedPath;
  } catch (error) {
    rmSync(preparedPath, { recursive: true, force: true });
    throw error;
  }
}

function publishOwnedDirectory(preparedPath: string, finalPath: string): boolean {
  try {
    renameSync(preparedPath, finalPath);
    return true;
  } catch (error) {
    if (existsSync(finalPath)) {
      rmSync(preparedPath, { recursive: true, force: true });
      return false;
    }
    rmSync(preparedPath, { recursive: true, force: true });
    throw error;
  }
}

function recoveryClaimPrefix(lockDir: string): string {
  return `${basename(lockDir)}.recovery.`;
}

function listRecoveryClaims(lockDir: string): string[] {
  const parent = dirname(lockDir);
  const prefix = recoveryClaimPrefix(lockDir);
  try {
    return readdirSync(parent)
      .filter(name => name.startsWith(prefix))
      .map(name => join(parent, name));
  } catch {
    return [];
  }
}

function cleanupRecoveryClaims(lockDir: string): boolean {
  let activeClaimFound = false;
  for (const claimPath of listRecoveryClaims(lockDir)) {
    if (ownerDirectoryIsActive(claimPath)) {
      activeClaimFound = true;
    } else {
      // Recovery claims are nonce-qualified and never reused, so removing a
      // dead claim cannot delete a later recovery owner.
      rmSync(claimPath, { recursive: true, force: true });
    }
  }
  return activeClaimFound;
}

function cleanupAbandonedPreparedDirectories(lockDir: string): void {
  const parent = dirname(lockDir);
  const lockName = basename(lockDir);
  const canonicalPrefix = `.${lockName}.pending.`;
  // A recovery claim is itself prepared atomically. Because lock names begin
  // with a dot, these paths have the intentional double-dot shape:
  // `..config.transaction.lock.recovery.<...>.pending.<...>`.
  const recoveryPrefix = `.${lockName}.recovery.`;
  let names: string[];
  try {
    names = readdirSync(parent);
  } catch {
    return;
  }
  for (const name of names) {
    const isCanonicalPrepared = name.startsWith(canonicalPrefix);
    const isRecoveryPrepared = name.startsWith(recoveryPrefix)
      && name.includes('.pending.');
    if (!isCanonicalPrepared && !isRecoveryPrepared) continue;
    const preparedPath = join(parent, name);
    if (!ownerDirectoryIsActive(preparedPath)) {
      rmSync(preparedPath, { recursive: true, force: true });
    }
  }
}

function cleanupAbandonedStaleQuarantines(lockDir: string): void {
  const parent = dirname(lockDir);
  const stalePrefix = `${basename(lockDir)}.stale.`;
  let names: string[];
  try {
    names = readdirSync(parent);
  } catch {
    return;
  }

  for (const name of names) {
    if (!name.startsWith(stalePrefix)) continue;
    const recoverySuffix = name.slice(stalePrefix.length);
    const claimPath = `${lockDir}.recovery.${recoverySuffix}`;
    // A live recoverer owns both its claim and quarantine. Never disturb it.
    if (existsSync(claimPath) && ownerDirectoryIsActive(claimPath)) continue;

    const quarantine = join(parent, name);
    if (ownerDirectoryIsActive(quarantine)) {
      // A mismatched live owner may have been quarantined by an older
      // implementation. Restore only when canonical is absent. A current
      // canonical directory is non-empty, so rename cannot overwrite it.
      if (!existsSync(lockDir)) {
        try {
          renameSync(quarantine, lockDir);
        } catch {
          // Preserve the live owner for a later recovery attempt.
        }
      }
      continue;
    }
    rmSync(quarantine, { recursive: true, force: true });
  }
}

/** @internal Deterministic pause points used only by multi-process tests. */
export interface CrossProcessFileLockTestHooks {
  beforePublish?: (preparedPath: string) => void;
  beforeRecoveryClaimPublish?: (preparedClaimPath: string) => void;
  afterRecoveryClaimPublished?: (claimPath: string) => void;
  afterLockQuarantined?: (quarantinePath: string) => void;
}

function recoverAbandonedLock(
  lockDir: string,
  hooks?: CrossProcessFileLockTestHooks,
): boolean {
  const recoveryOwner = createLockOwner();
  const claimPath = `${lockDir}.recovery.${recoveryOwner.pid}.${recoveryOwner.nonce}`;
  const preparedClaim = prepareOwnedDirectory(claimPath, recoveryOwner);
  hooks?.beforeRecoveryClaimPublish?.(preparedClaim);
  if (!publishOwnedDirectory(preparedClaim, claimPath)) {
    throw new Error(`Recovery claim unexpectedly already exists: ${claimPath}`);
  }

  try {
    // The claim is visible before this observation. Normal contenders check
    // claims both before and after publishing, so no new owner can enter while
    // this stale snapshot is being moved.
    const observedOwner = readLockOwner(lockDir);
    if (observedOwner ? lockOwnerIsActive(observedOwner) : ownerDirectoryIsActive(lockDir)) {
      return false;
    }
    if (!existsSync(lockDir)) return true;
    hooks?.afterRecoveryClaimPublished?.(claimPath);

    const quarantine = `${lockDir}.stale.${recoveryOwner.pid}.${recoveryOwner.nonce}`;
    try {
      renameSync(lockDir, quarantine);
    } catch {
      return true;
    }
    hooks?.afterLockQuarantined?.(quarantine);

    const quarantinedOwner = readLockOwner(quarantine);
    if (
      (observedOwner !== null && !ownersMatch(observedOwner, quarantinedOwner))
      || (observedOwner === null && quarantinedOwner !== null)
    ) {
      // This can only be produced by an older implementation that does not
      // honor recovery claims. Preserve it instead of deleting an owner that
      // was not inspected.
      try {
        if (!existsSync(lockDir)) renameSync(quarantine, lockDir);
      } catch {
        // Leave the quarantine for manual recovery rather than deleting it.
      }
      return false;
    }

    rmSync(quarantine, { recursive: true, force: true });
    return true;
  } finally {
    releaseOwnedDirectory(claimPath, recoveryOwner);
  }
}

/**
 * Run a synchronous read-modify-write transaction under a portable
 * cross-process directory lock. The lock is distinct from server lifecycle
 * locks and is recovered when its owner process no longer exists.
 */
export function withCrossProcessFileLockSync<T>(
  lockDir: string,
  operation: () => T,
  timeoutMs = LOCK_TIMEOUT_MS,
  hooks?: CrossProcessFileLockTestHooks,
): T {
  mkdirSync(dirname(lockDir), { recursive: true, mode: 0o700 });
  const owner = createLockOwner();
  const deadline = Date.now() + timeoutMs;

  while (true) {
    cleanupAbandonedPreparedDirectories(lockDir);
    const activeRecovery = cleanupRecoveryClaims(lockDir);
    cleanupAbandonedStaleQuarantines(lockDir);
    if (!activeRecovery) {
      const preparedPath = prepareOwnedDirectory(lockDir, owner);
      try {
        hooks?.beforePublish?.(preparedPath);
        if (!cleanupRecoveryClaims(lockDir)) {
          if (publishOwnedDirectory(preparedPath, lockDir)) {
            // Close the scan→publish race: if a recovery claim appeared after
            // our pre-publish scan, withdraw before entering the critical
            // section. A recoverer will see this live owner and leave it alone.
            if (!cleanupRecoveryClaims(lockDir)) break;
            releaseOwnedDirectory(lockDir, owner);
          } else {
            recoverAbandonedLock(lockDir, hooks);
          }
        }
      } finally {
        rmSync(preparedPath, { recursive: true, force: true });
      }
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for file transaction lock: ${lockDir}`);
    }
    sleepSync(LOCK_RETRY_MS);
  }

  try {
    return operation();
  } finally {
    releaseOwnedDirectory(lockDir, owner);
  }
}

export interface FileAttachment {
  /** POO-330 (D2): `folder` — position-only attachment, never copied. */
  type: 'image' | 'text' | 'pdf' | 'office' | 'audio' | 'unknown' | 'folder';
  path: string;
  name: string;
  mimeType: string;
  base64?: string;
  text?: string;
  size: number;
  /** Path where file is stored in session attachments folder (set by Electron app) */
  storedPath?: string;
  /** Path to converted markdown version (for office files) */
  markdownPath?: string;
}

/**
 * POO-304 (D8): the `file:extract-document-text` result — the Office preview's
 * TEXT VERSION source (rule 11: a failed render falls back to this; a failed
 * extraction shows the cannot-preview face). The raw converter error NEVER
 * crosses the wire — every failure maps onto a closed status set, and `ok`
 * text is already capped at the extractor's character limit.
 *
 * POO-413 review (N4): deliberately CLOSED. The caller-opted failure `reason`
 * lives in the runner-LOCAL extension type
 * (`LocalDocumentTextResult` in `document-text-runner.ts`), never here —
 * this shape is re-exported toward the renderer (electron
 * `src/shared/types.ts`), whose contract comment promises the raw error
 * never crosses the wire.
 */
export type ExtractDocumentTextResult =
  | { status: 'ok'; text: string; truncated: boolean }
  /** The converter has no capability for this file type (e.g. .doc/.xls/.ppt). */
  | { status: 'unsupported' }
  /** The conversion exceeded its time budget. */
  | { status: 'timeout' }
  /** Validation refused the path, the file is over the size cap, or the
   * converter threw — the reason stays in the local log, not the interface. */
  | { status: 'failed' }

/**
 * POO-449 (U10 / UEV-12): the `file:convert-legacy-office` result — a legacy
 * Office document (.doc/.xls/.ppt) converted to its modern format so the
 * existing viewers can open it. Like `ExtractDocumentTextResult`, this is
 * deliberately CLOSED: the renderer gets a status plus, on success, the new
 * file's absolute path; the raw converter error never crosses the wire (it
 * stays in the server-side local log).
 *
 * The new file always lives in the app's data directory
 * (`legacy-office-converted/`), NEVER beside the source — the original file
 * is only ever read.
 */
export type ConvertLegacyOfficeResult =
  | { status: 'ok'; path: string }
  /** The extension is not one of .doc/.xls/.ppt. */
  | { status: 'unsupported' }
  /** The source exceeds the conversion size cap (the 100 MB render gate). */
  | { status: 'too-large' }
  /** This machine has no converter for the format (e.g. .ppt without
   * LibreOffice; Windows .doc without LibreOffice). */
  | { status: 'unavailable' }
  /** Timeout, converter error or validation refusal — the reason stays in
   * the local log, not the interface. */
  | { status: 'failed' }

/**
 * POO-449 (U10): bounds of legacy Office conversion — the same 100 MB input
 * cap and 20 s budget as `EXTRACT_DOCUMENT_TEXT` (UEV-16: the conversion sits
 * under the same render gate). The SheetJS path additionally caps .xls INPUT
 * at the viewer's 25 MiB workbook limit (`OFFICE_XLSX_LIBRARY_MAX_BYTES`
 * territory) — a legacy workbook bigger than what the viewer could show
 * anyway is refused, not converted.
 */
export const LEGACY_OFFICE_CONVERT_LIMITS = {
  maxBytes: 100_000_000,
  timeoutMs: 20_000,
  /** SheetJS input cap — mirrors the xlsx viewer's 25 MiB (1 MiB = 1 MiB). */
  sheetJsMaxBytes: 26_214_400,
} as const

/**
 * POO-304 (D9): the coded answer for an undecodable transcode-only image.
 * Defined in the renderer-safe leaf module `./image-transcode.ts` and
 * re-exported here for the trusted side (`@polo-ai/shared/utils`).
 */
export { IMAGE_TRANSCODE_UNSUPPORTED } from './image-transcode.ts';

// Supported image types for Claude API
const IMAGE_EXTENSIONS: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.tiff': 'image/tiff',
  '.tif': 'image/tiff',
  '.ico': 'image/x-icon',
  '.icns': 'image/x-icns',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.svg': 'image/svg+xml',
};

// Text file extensions
const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.json', '.js', '.ts', '.tsx', '.jsx',
  '.py', '.rb', '.go', '.rs', '.java', '.c', '.cpp', '.h',
  '.css', '.scss', '.html', '.xml', '.yaml', '.yml', '.toml',
  '.sh', '.bash', '.zsh', '.fish', '.sql', '.graphql',
  '.env', '.gitignore', '.dockerfile', '.makefile',
  '.csv', '.log', '.conf', '.ini', '.cfg',
]);

// Office file extensions (will be converted to markdown via markitdown-js)
const OFFICE_EXTENSIONS: Record<string, string> = {
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.doc': 'application/msword',
  '.xls': 'application/vnd.ms-excel',
  '.ppt': 'application/vnd.ms-powerpoint',
};

// Audio file extensions (forwarded as base64; backends decide how to handle)
const AUDIO_EXTENSIONS: Record<string, string> = {
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.weba': 'audio/webm',
  '.webm': 'audio/webm',
};

const MAX_FILE_SIZE = 20 * 1024 * 1024; // 20MB limit
const MAX_TEXT_SIZE = 100 * 1024; // 100KB for text files

// Claude API image limits - images exceeding these will fail silently
// See: https://docs.anthropic.com/en/docs/build-with-claude/vision
const MAX_IMAGE_SIZE = 5 * 1024 * 1024; // 5MB - Claude API hard limit
const MAX_IMAGE_DIMENSION = 8000; // 8000x8000 max pixels
const OPTIMAL_IMAGE_EDGE = 1568; // Recommended max edge for quality/cost balance (~1.15MP)

/**
 * Result of validating an image for Claude API compatibility
 */
export interface ImageValidationResult {
  valid: boolean;
  /** Hard error - image cannot be sent */
  error?: string;
  /** Error code for programmatic handling */
  errorCode?: 'dimension_exceeded' | 'size_exceeded';
  /** Warning - image will work but may have issues */
  warning?: string;
  /** Image needs resizing for optimal performance */
  needsResize?: boolean;
  /** Suggested new dimensions if resize needed */
  suggestedSize?: { width: number; height: number };
}

/**
 * Validate an image for Claude API compatibility
 * Returns validation result with errors, warnings, and resize suggestions
 *
 * @param size - File size in bytes
 * @param width - Image width in pixels (optional, for dimension checking)
 * @param height - Image height in pixels (optional, for dimension checking)
 */
export function validateImageForClaudeAPI(
  size: number,
  width?: number,
  height?: number
): ImageValidationResult {
  // Check file size first (hard limit - cannot resize to fix)
  if (size > MAX_IMAGE_SIZE) {
    const sizeMB = (size / 1024 / 1024).toFixed(1);
    return {
      valid: false,
      errorCode: 'size_exceeded',
      error: `Image too large (${sizeMB}MB). Claude API limit is 5MB. Please resize or compress the image.`,
    };
  }

  // Check dimensions if provided
  if (width !== undefined && height !== undefined) {
    // Hard limit on dimensions - can be fixed by resizing
    if (width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION) {
      return {
        valid: false,
        errorCode: 'dimension_exceeded',
        error: `Image dimensions too large (${width}×${height}). Maximum is ${MAX_IMAGE_DIMENSION}×${MAX_IMAGE_DIMENSION} pixels.`,
      };
    }

    // Check if resize is recommended for optimal performance
    const maxEdge = Math.max(width, height);
    if (maxEdge > OPTIMAL_IMAGE_EDGE) {
      const scale = OPTIMAL_IMAGE_EDGE / maxEdge;
      return {
        valid: true,
        needsResize: true,
        warning: `Large image (${width}×${height}). Will be resized to optimize tokens and latency.`,
        suggestedSize: {
          width: Math.round(width * scale),
          height: Math.round(height * scale),
        },
      };
    }
  }

  return { valid: true };
}

// Export constants for use in other modules
export const IMAGE_LIMITS = {
  MAX_SIZE: MAX_IMAGE_SIZE,
  /** Max raw file size before base64 encoding (base64 inflates by 4/3, so 5MB base64 ≈ 3.75MB raw) */
  MAX_RAW_SIZE: Math.floor(MAX_IMAGE_SIZE * 3 / 4),
  MAX_DIMENSION: MAX_IMAGE_DIMENSION,
  OPTIMAL_EDGE: OPTIMAL_IMAGE_EDGE,
  /** JPEG quality for photo-like images */
  JPEG_QUALITY_HIGH: 90,
  /** JPEG quality for fallback compression when size still exceeds limits */
  JPEG_QUALITY_FALLBACK: 75,
} as const;

/**
 * Extract file paths from input text
 * Handles:
 * - Absolute paths (/path/to/file)
 * - Home-relative paths (~/path/to/file)
 * - Quoted paths ("path with spaces")
 * - Shell-escaped paths (/path/to/file\ with\ spaces)
 * - Paths with spaces ending in .extension
 */
export function extractFilePaths(input: string): string[] {
  const paths: string[] = [];

  // Match quoted paths first (handles spaces naturally)
  const quotedRegex = /["']([^"']+)["']/g;
  let match;
  while ((match = quotedRegex.exec(input)) !== null) {
    const path = match[1];
    if (path && looksLikeFilePath(path)) {
      paths.push(path);
    }
  }

  // Match shell-escaped paths (backslash before spaces): /path/to/file\ name.ext
  const escapedRegex = /(?:^|\s)((?:\/|~\/)[^\s"']*(?:\\ [^\s"']*)+)/g;
  while ((match = escapedRegex.exec(input)) !== null) {
    let path = match[1];
    if (path) {
      // Unescape the path
      path = path.replace(/\\ /g, ' ');
      if (!paths.includes(path)) {
        paths.push(path);
      }
    }
  }

  // Try to match paths with spaces by looking for any file extension
  // This handles: /Users/test/Screenshot 2024-01-01.png
  const lines = input.split('\n');
  for (const line of lines) {
    // Look for paths that start with / or ~/ and end with any .extension
    const pathMatch = line.match(/^((?:\/|~\/)[^\n]+?)(\.[a-zA-Z0-9]{1,10})(\s|$)/);
    if (pathMatch && pathMatch[1] && pathMatch[2]) {
      const fullPath = pathMatch[1] + pathMatch[2];
      if (!paths.includes(fullPath)) {
        paths.push(fullPath);
      }
    }
  }

  // Match simple unquoted paths (no spaces, starting with / or ~)
  const unquotedRegex = /(?:^|\s)((?:\/|~\/)[^\s"']+)/g;
  while ((match = unquotedRegex.exec(input)) !== null) {
    const path = match[1];
    if (path && !paths.includes(path)) {
      paths.push(path);
    }
  }

  return paths;
}

/**
 * Check if a string looks like a file path
 */
function looksLikeFilePath(str: string): boolean {
  // Must start with / or ~/
  if (!str.startsWith('/') && !str.startsWith('~/')) {
    return false;
  }
  // Must have some content after the prefix
  if (str.length < 2) {
    return false;
  }
  // Should have a file extension or be a directory
  return true;
}

/**
 * Resolve a path (handle ~ expansion)
 */
export function resolvePath(filePath: string): string {
  if (filePath.startsWith('~/')) {
    const home = process.env.HOME || process.env.USERPROFILE || '';
    return resolve(home, filePath.slice(2));
  }
  return resolve(filePath);
}

/**
 * Determine the type of a file based on extension
 * Falls back to 'text' for unknown extensions (will try to read as text)
 */
export function getFileType(filePath: string): 'image' | 'text' | 'pdf' | 'office' | 'audio' | 'unknown' {
  const ext = extname(filePath).toLowerCase();

  if (ext in IMAGE_EXTENSIONS) {
    return 'image';
  }
  if (ext === '.pdf') {
    return 'pdf';
  }
  if (ext in OFFICE_EXTENSIONS) {
    return 'office';
  }
  if (ext in AUDIO_EXTENSIONS) {
    return 'audio';
  }
  if (TEXT_EXTENSIONS.has(ext)) {
    return 'text';
  }

  // For unknown extensions, default to 'text' - we'll try to read it as text
  // Binary files will show garbled content but at least they'll attach
  return 'text';
}

/**
 * Get MIME type for a file
 */
export function getMimeType(filePath: string): string {
  const ext = extname(filePath).toLowerCase();

  const imageMime = IMAGE_EXTENSIONS[ext];
  if (imageMime) {
    return imageMime;
  }
  if (ext === '.pdf') {
    return 'application/pdf';
  }
  const officeMime = OFFICE_EXTENSIONS[ext];
  if (officeMime) {
    return officeMime;
  }
  const audioMime = AUDIO_EXTENSIONS[ext];
  if (audioMime) {
    return audioMime;
  }

  // Default to text for known text extensions
  if (TEXT_EXTENSIONS.has(ext)) {
    return 'text/plain';
  }

  return 'application/octet-stream';
}

/**
 * Read a file and return attachment info
 */
export function readFileAttachment(filePath: string): FileAttachment | null {
  try {
    const resolved = resolvePath(filePath);

    if (!existsSync(resolved)) {
      return null;
    }

    const stats = statSync(resolved);

    if (!stats.isFile()) {
      return null;
    }

    if (stats.size > MAX_FILE_SIZE) {
      throw new Error(`File too large: ${basename(resolved)} (${Math.round(stats.size / 1024 / 1024)}MB > 20MB limit)`);
    }

    const type = getFileType(resolved);
    const mimeType = getMimeType(resolved);
    const name = basename(resolved);

    const attachment: FileAttachment = {
      type,
      path: resolved,
      name,
      mimeType,
      size: stats.size,
    };

    if (type === 'image') {
      // Read as base64 for images
      const buffer = readFileSync(resolved);
      attachment.base64 = buffer.toString('base64');
    } else if (type === 'text') {
      // Read as text for text files (with size limit)
      if (stats.size > MAX_TEXT_SIZE) {
        // Read only first part of large text files
        const buffer = readFileSync(resolved);
        attachment.text = buffer.toString('utf-8').slice(0, MAX_TEXT_SIZE) +
          `\n\n[File truncated - showing first ${MAX_TEXT_SIZE / 1024}KB of ${Math.round(stats.size / 1024)}KB]`;
      } else {
        attachment.text = readFileSync(resolved, 'utf-8');
      }
    } else if (type === 'pdf') {
      // Read PDF as base64
      const buffer = readFileSync(resolved);
      attachment.base64 = buffer.toString('base64');
    } else if (type === 'office') {
      // Read Office files as base64 (will be converted to markdown later)
      const buffer = readFileSync(resolved);
      attachment.base64 = buffer.toString('base64');
    } else if (type === 'audio') {
      // Read audio as base64 — backends that recognize 'audio' decide how to
      // forward it (transcription, native audio input, etc). Backends that
      // don't recognize 'audio' fall through to their existing 'unknown'
      // branches so the attachment is at least visible.
      const buffer = readFileSync(resolved);
      attachment.base64 = buffer.toString('base64');
    }

    return attachment;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('File too large')) {
      throw error;
    }
    return null;
  }
}

/**
 * Process input text and extract any file attachments
 * Returns the cleaned text and any file attachments
 */
export function processInputWithFiles(input: string): {
  text: string;
  attachments: FileAttachment[];
  errors: string[];
} {
  const paths = extractFilePaths(input);
  const attachments: FileAttachment[] = [];
  const errors: string[] = [];

  // Process each path
  for (const path of paths) {
    try {
      const attachment = readFileAttachment(path);
      if (attachment) {
        attachments.push(attachment);
      } else {
        // File doesn't exist - might just be text that looks like a path
      }
    } catch (error) {
      if (error instanceof Error) {
        errors.push(error.message);
      }
    }
  }

  // Remove successfully attached file paths from the text
  let cleanedText = input;
  for (const attachment of attachments) {
    // Remove the path from the text (both quoted and unquoted forms)
    cleanedText = cleanedText.replace(`"${attachment.path}"`, '');
    cleanedText = cleanedText.replace(`'${attachment.path}'`, '');
    cleanedText = cleanedText.replace(attachment.path, '');

    // Also try with original path (before resolution)
    const originalPath = paths.find(p => resolvePath(p) === attachment.path);
    if (originalPath && originalPath !== attachment.path) {
      cleanedText = cleanedText.replace(`"${originalPath}"`, '');
      cleanedText = cleanedText.replace(`'${originalPath}'`, '');
      cleanedText = cleanedText.replace(originalPath, '');
    }
  }

  // Clean up extra whitespace
  cleanedText = cleanedText.replace(/\s+/g, ' ').trim();

  return { text: cleanedText, attachments, errors };
}

/**
 * Read from clipboard (cross-platform)
 * Checks for: 1) File URLs (copied files), 2) Images
 * Returns FileAttachment[] - could be multiple files
 */
export function readClipboard(): FileAttachment[] {
  if (process.platform === 'darwin') {
    return readClipboardMacOS();
  } else if (process.platform === 'win32') {
    return readClipboardWindows();
  } else if (process.platform === 'linux') {
    return readClipboardLinux();
  }
  return [];
}

/**
 * Read from clipboard on macOS
 * Checks for: 1) File URLs (copied files in Finder), 2) Images
 */
function readClipboardMacOS(): FileAttachment[] {
  const attachments: FileAttachment[] = [];

  // First, check for file URLs in clipboard (when files are copied in Finder)
  try {
    const scriptFile = join(tmpdir(), `polo-aipboard-files-${Date.now()}.js`);
    const jxaScript = `
ObjC.import('AppKit');
ObjC.import('Foundation');

var pb = $.NSPasteboard.generalPasteboard;

// Check for file URLs
var fileURLs = pb.propertyListForType($.NSFilenamesPboardType);
if (fileURLs && !fileURLs.isNil()) {
  var paths = ObjC.deepUnwrap(fileURLs);
  if (Array.isArray(paths) && paths.length > 0) {
    JSON.stringify({ type: 'files', paths: paths });
  } else {
    "no_files";
  }
} else {
  "no_files";
}
`;
    writeFileSync(scriptFile, jxaScript);

    const result = execSync(`osascript -l JavaScript "${scriptFile}"`, {
      encoding: 'utf-8',
      stdio: 'pipe',
      timeout: 5000,
    }).trim();

    try { unlinkSync(scriptFile); } catch {}

    if (result !== 'no_files' && result.startsWith('{')) {
      const parsed = JSON.parse(result);
      if (parsed.type === 'files' && Array.isArray(parsed.paths)) {
        for (const filePath of parsed.paths) {
          const attachment = readFileAttachment(filePath);
          if (attachment) {
            attachments.push(attachment);
          }
        }
      }
    }
  } catch {
    // File URL reading failed
  }

  // If we got files, return them
  if (attachments.length > 0) {
    return attachments;
  }

  // Otherwise, check for image data in clipboard
  const imageAttachment = readClipboardImageDataMacOS();
  if (imageAttachment) {
    return [imageAttachment];
  }

  return [];
}

/**
 * Read from clipboard on Windows
 * Uses PowerShell to access clipboard for files and images
 */
function readClipboardWindows(): FileAttachment[] {
  const attachments: FileAttachment[] = [];

  // Check for file paths in clipboard (copied files in Explorer)
  try {
    const psScript = `
      Add-Type -AssemblyName System.Windows.Forms
      $files = [System.Windows.Forms.Clipboard]::GetFileDropList()
      if ($files.Count -gt 0) {
        $files | ConvertTo-Json -Compress
      } else {
        "no_files"
      }
    `;
    const result = execSync(`powershell -NoProfile -Command "${psScript.replace(/\n/g, ' ')}"`, {
      encoding: 'utf-8',
      stdio: 'pipe',
      timeout: 5000,
    }).trim();

    if (result !== 'no_files' && result.length > 0) {
      try {
        // PowerShell returns single item as string, array as JSON array
        const paths = result.startsWith('[') ? JSON.parse(result) : [result.replace(/^"|"$/g, '')];
        for (const filePath of paths) {
          const attachment = readFileAttachment(filePath);
          if (attachment) {
            attachments.push(attachment);
          }
        }
      } catch {
        // JSON parse failed
      }
    }
  } catch {
    // File reading failed
  }

  // If we got files, return them
  if (attachments.length > 0) {
    return attachments;
  }

  // Check for image data in clipboard
  const imageAttachment = readClipboardImageDataWindows();
  if (imageAttachment) {
    return [imageAttachment];
  }

  return [];
}

/**
 * Read image data from Windows clipboard using PowerShell
 */
function readClipboardImageDataWindows(): FileAttachment | null {
  const tempFile = join(tmpdir(), `polo-aipboard-${Date.now()}.png`);

  try {
    // PowerShell script to save clipboard image to file
    const psScript = `
      Add-Type -AssemblyName System.Windows.Forms
      $img = [System.Windows.Forms.Clipboard]::GetImage()
      if ($img -ne $null) {
        $img.Save("${tempFile.replace(/\\/g, '\\\\')}", [System.Drawing.Imaging.ImageFormat]::Png)
        "success"
      } else {
        "no_image"
      }
    `;
    const result = execSync(`powershell -NoProfile -Command "${psScript.replace(/\n/g, ' ')}"`, {
      encoding: 'utf-8',
      stdio: 'pipe',
      timeout: 5000,
    }).trim();

    if (result === 'success' && existsSync(tempFile)) {
      return readImageFile(tempFile);
    }
  } catch {
    // PowerShell clipboard image extraction failed
  }

  return null;
}

/**
 * Read from clipboard on Linux
 * Uses xclip or xsel for clipboard access
 */
function readClipboardLinux(): FileAttachment[] {
  const attachments: FileAttachment[] = [];

  // Check for file URIs in clipboard (GNOME/KDE file managers use this format)
  try {
    // Try xclip first (most common)
    let result: string | null = null;
    try {
      result = execSync('xclip -selection clipboard -t text/uri-list -o 2>/dev/null', {
        encoding: 'utf-8',
        stdio: 'pipe',
        timeout: 5000,
      }).trim();
    } catch {
      // xclip not available, try xsel
      try {
        result = execSync('xsel --clipboard --output 2>/dev/null', {
          encoding: 'utf-8',
          stdio: 'pipe',
          timeout: 5000,
        }).trim();
      } catch {
        // xsel also not available
      }
    }

    if (result && result.startsWith('file://')) {
      // Parse file:// URIs
      const lines = result.split('\n');
      for (const line of lines) {
        if (line.startsWith('file://')) {
          // Decode URI and convert to path
          const filePath = decodeURIComponent(line.replace('file://', ''));
          const attachment = readFileAttachment(filePath);
          if (attachment) {
            attachments.push(attachment);
          }
        }
      }
    }
  } catch {
    // File reading failed
  }

  // If we got files, return them
  if (attachments.length > 0) {
    return attachments;
  }

  // Check for image data in clipboard
  const imageAttachment = readClipboardImageDataLinux();
  if (imageAttachment) {
    return [imageAttachment];
  }

  return [];
}

/**
 * Read image data from Linux clipboard using xclip
 */
function readClipboardImageDataLinux(): FileAttachment | null {
  const tempFile = join(tmpdir(), `polo-aipboard-${Date.now()}.png`);

  // Try xclip for image/png content
  try {
    execSync(`xclip -selection clipboard -t image/png -o > "${tempFile}" 2>/dev/null`, {
      shell: '/bin/bash',
      stdio: 'pipe',
      timeout: 5000,
    });

    if (existsSync(tempFile)) {
      const stats = statSync(tempFile);
      if (stats.size > 0) {
        return readImageFile(tempFile);
      }
      // Empty file, cleanup
      try { unlinkSync(tempFile); } catch {}
    }
  } catch {
    // xclip image extraction failed
  }

  // Try wl-paste for Wayland
  try {
    execSync(`wl-paste --type image/png > "${tempFile}" 2>/dev/null`, {
      shell: '/bin/bash',
      stdio: 'pipe',
      timeout: 5000,
    });

    if (existsSync(tempFile)) {
      const stats = statSync(tempFile);
      if (stats.size > 0) {
        return readImageFile(tempFile);
      }
      // Empty file, cleanup
      try { unlinkSync(tempFile); } catch {}
    }
  } catch {
    // wl-paste failed
  }

  return null;
}

/**
 * Read image data directly from macOS clipboard (for screenshots, copied images)
 */
function readClipboardImageDataMacOS(): FileAttachment | null {
  const tempFile = join(tmpdir(), `polo-aipboard-${Date.now()}.png`);

  // Method 1: Try pngpaste first (most reliable if installed via: brew install pngpaste)
  try {
    execSync(`pngpaste "${tempFile}" 2>/dev/null`, { stdio: 'pipe' });
    if (existsSync(tempFile)) {
      const result = readImageFile(tempFile);
      if (result) return result;
    }
  } catch {
    // pngpaste not available or failed
  }

  // Method 2: Use osascript with JXA (JavaScript for Automation)
  try {
    const scriptFile = join(tmpdir(), `polo-aipboard-script-${Date.now()}.js`);
    const jxaScript = `
ObjC.import('AppKit');
ObjC.import('Foundation');

var pb = $.NSPasteboard.generalPasteboard;

// Try PNG first
var imgData = pb.dataForType($.NSPasteboardTypePNG);

// If no PNG, try TIFF
if (!imgData || imgData.isNil()) {
  imgData = pb.dataForType($.NSPasteboardTypeTIFF);
}

if (imgData && !imgData.isNil()) {
  var path = $.NSString.stringWithString("${tempFile}");
  var success = imgData.writeToFileAtomically(path, true);
  success ? "success" : "write_failed";
} else {
  "no_image";
}
`;
    writeFileSync(scriptFile, jxaScript);

    const result = execSync(`osascript -l JavaScript "${scriptFile}"`, {
      encoding: 'utf-8',
      stdio: 'pipe',
      timeout: 5000,
    }).trim();

    try { unlinkSync(scriptFile); } catch {}

    if (result === 'success' && existsSync(tempFile)) {
      const imageResult = readImageFile(tempFile);
      if (imageResult) return imageResult;
    }
  } catch {
    // JXA method failed
  }

  return null;
}

/**
 * Helper to read image file and create attachment
 */
function readImageFile(tempFile: string): FileAttachment | null {
  try {
    const stats = statSync(tempFile);
    const buffer = readFileSync(tempFile);
    const base64 = buffer.toString('base64');

    // Clean up temp file
    try {
      unlinkSync(tempFile);
    } catch {
      // Ignore cleanup errors
    }

    return {
      type: 'image',
      path: 'clipboard',
      name: `pasted-image.png`, // Renderer assigns sequential name
      mimeType: 'image/png',
      base64,
      size: stats.size,
    };
  } catch {
    return null;
  }
}

/**
 * Format a single absolute path to relative if it's within cwd
 * @param absolutePath - The absolute path to format
 * @param cwd - Current working directory (defaults to process.cwd())
 * @returns Relative path prefixed with ./ or original path if outside cwd
 */
export function formatSinglePathToRelative(absolutePath: string, cwd?: string): string {
  const basePath = cwd || process.cwd();

  if (absolutePath.startsWith(basePath)) {
    const relativePath = relative(basePath, absolutePath);
    if (relativePath && !relativePath.startsWith('..') && !relativePath.startsWith('./')) {
      return './' + relativePath;
    }
    return relativePath || absolutePath;
  }
  return absolutePath;
}

/**
 * Format absolute file paths in text to relative paths from cwd
 * Converts paths like /Users/john/project/src/file.ts to ./src/file.ts
 *
 * @param text - Text containing file paths
 * @param cwd - Current working directory (defaults to process.cwd())
 * @returns Text with absolute paths converted to relative paths
 */
export function formatPathsToRelative(text: string, cwd?: string): string {
  const basePath = cwd || process.cwd();

  // Regex to match absolute file paths
  // Matches paths starting with / followed by path segments
  // Handles paths with common file extensions and directory paths
  const absolutePathRegex = /(\/(?:Users|home|var|tmp|opt|etc)[^\s\n:,\]\})"'`]*)/g;

  return text.replace(absolutePathRegex, (match) => {
    return formatSinglePathToRelative(match, basePath);
  });
}

/**
 * Format file paths in tool input objects to relative paths
 * Handles common tool input patterns like { file_path: "..." } or { path: "..." }
 *
 * @param input - Tool input object
 * @param cwd - Current working directory (defaults to process.cwd())
 * @returns New object with paths formatted to relative
 */
export function formatToolInputPaths(
  input: Record<string, unknown> | undefined,
  cwd?: string
): Record<string, unknown> | undefined {
  if (!input) return input;

  const result: Record<string, unknown> = {};
  const pathKeys = ['file_path', 'path', 'directory', 'folder', 'source', 'destination', 'target'];

  for (const [key, value] of Object.entries(input)) {
    if (typeof value === 'string' && pathKeys.includes(key) && value.startsWith('/')) {
      result[key] = formatSinglePathToRelative(value, cwd);
    } else if (typeof value === 'string') {
      // Also format paths embedded in string values
      result[key] = formatPathsToRelative(value, cwd);
    } else {
      result[key] = value;
    }
  }

  return result;
}

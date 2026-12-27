/**
 * Secure Storage Backend
 *
 * Stores credentials in an encrypted file under CONFIG_DIR.
 * Uses AES-256-GCM for authenticated encryption.
 *
 * Encryption key is derived from OS-native hardware UUID using PBKDF2:
 * - macOS: IOPlatformUUID (tied to logic board, never changes)
 * - Windows: MachineGuid from registry (set at OS install)
 * - Linux: /var/lib/dbus/machine-id (set at OS install)
 *
 * This is more stable than the previous hostname-based derivation, which could
 * change with network/DHCP. Legacy key derivation is migrated within the same
 * instance file on the next successful locked mutation.
 *
 * File format:
 *   [Header - 64 bytes]
 *   ├── Magic: "POLOAI1\0" (8 bytes)
 *   ├── Flags: uint32 LE (4 bytes) - reserved for future use
 *   ├── Salt: 32 bytes (PBKDF2 salt)
 *   ├── Reserved: 20 bytes
 *   [Encrypted Payload]
 *   ├── IV: 12 bytes (random per write)
 *   ├── Auth Tag: 16 bytes (GCM authentication)
 *   └── Ciphertext: variable (encrypted JSON)
 */

import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
  pbkdf2Sync,
  createHash,
} from 'crypto';
import { execSync } from 'child_process';
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import { link, mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises';
import { hostname, userInfo, homedir } from 'os';
import { join } from 'path';

import type {
  CredentialBackend,
  CredentialCompareAndSwapResult,
  CredentialPresenceStatus,
  CredentialStoreBackupAndResetResult,
  CredentialStoreStatus,
} from './types.ts';
import type { CredentialId, StoredCredential } from '../types.ts';
import { credentialIdToAccount, accountToCredentialId } from '../types.ts';
import { CONFIG_DIR } from '../../config/paths.ts';
import { getProcessBirthIdentity } from '../../utils/process-identity.ts';
import {
  acquireNativeCredentialWriteLock,
  acquireNativeCredentialWriteLockSync,
} from './native-write-lock.ts';

// 迁移前的旧凭据位置默认值（见 legacyCredentialsDir）：有意不跟随配置目录——
// 旧实例的 credentials.enc 固定在真实主目录 ~/.polo-ai 下，迁移只发生在
// 显式受信任的主机迁移流程里，换配置目录（多实例）不能改变旧位置，否则旧
// 实例永远找不到自己的存量凭据。
// POO-551: intentional legacy location
const DEFAULT_CREDENTIALS_DIR = join(homedir(), '.polo-ai');

// File format constants
const MAGIC_BYTES = Buffer.from('POLOAI1\0');
const HEADER_SIZE = 64;
const MAGIC_SIZE = 8;
const FLAGS_SIZE = 4;
const SALT_SIZE = 32;
const IV_SIZE = 12;
const AUTH_TAG_SIZE = 16;
const KEY_SIZE = 32;

// PBKDF2 iterations (balance security vs startup time)
const PBKDF2_ITERATIONS = 100000;
const WRITE_LOCK_TIMEOUT_MS = 5_000;
const WRITE_LOCK_RETRY_MS = 25;
const WRITE_LOCK_HEARTBEAT_MS = 5_000;

interface CredentialWriteLockOwner {
  version: 1;
  lockId: string;
  pid: number;
  processIdentity: string;
  createdAt: number;
  heartbeatAt: number;
}

export interface CredentialWriteLockOptions {
  timeoutMs?: number;
  retryMs?: number;
  /** Retained for compatibility; ownerless locks now fail closed. */
  ownerGraceMs?: number;
  heartbeatMs?: number;
  /** Fault-injection hook after a complete private claim exists but before publication. */
  beforePublish?: (claimFile: string, lockPath: string) => void | Promise<void>;
}

export interface CredentialWriteLockHandle {
  readonly owner: CredentialWriteLockOwner;
  release(): Promise<void>;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function ownerIsDefinitelyGone(owner: CredentialWriteLockOwner): boolean {
  if (!isProcessAlive(owner.pid)) return true;
  const currentIdentity = getProcessBirthIdentity(owner.pid);
  // A non-null mismatch proves PID reuse. If identity lookup is unavailable,
  // fail closed and leave the apparently live owner in place.
  return currentIdentity !== null && currentIdentity !== owner.processIdentity;
}

function parseWriteLockOwner(value: string): CredentialWriteLockOwner | null {
  try {
    const parsed = JSON.parse(value) as Partial<CredentialWriteLockOwner>;
    if (
      parsed.version !== 1
      || typeof parsed.lockId !== 'string'
      || !parsed.lockId
      || !Number.isInteger(parsed.pid)
      || (parsed.pid ?? 0) <= 0
      || typeof parsed.processIdentity !== 'string'
      || !parsed.processIdentity
      || typeof parsed.createdAt !== 'number'
      || typeof parsed.heartbeatAt !== 'number'
    ) return null;
    return parsed as CredentialWriteLockOwner;
  } catch {
    return null;
  }
}

async function readWriteLockOwner(lockDirectory: string): Promise<CredentialWriteLockOwner | null> {
  const info = await stat(lockDirectory).catch(() => null);
  if (!info) return null;
  const ownerPath = info.isDirectory() ? join(lockDirectory, 'owner.json') : lockDirectory;
  const value = await readFile(ownerPath, 'utf8').catch(() => null);
  return value === null ? null : parseWriteLockOwner(value);
}

async function writeAtomicLockMetadata(
  destination: string,
  owner: CredentialWriteLockOwner,
): Promise<void> {
  const temporaryFile = `${destination}.${owner.lockId}.${randomUUID()}.tmp`;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(temporaryFile, 'wx', 0o600);
    await handle.writeFile(JSON.stringify(owner));
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temporaryFile, destination);
  } catch (error) {
    await handle?.close().catch(() => {});
    await rm(temporaryFile, { force: true }).catch(() => {});
    throw error;
  }
}

async function moveAbandonedWriteLock(lockDirectory: string): Promise<boolean> {
  const owner = await readWriteLockOwner(lockDirectory);
  const abandoned = `${lockDirectory}.abandoned.${randomUUID()}`;
  try {
    await rename(lockDirectory, abandoned);
  } catch (error) {
    if (['ENOENT', 'EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) {
      return false;
    }
    throw error;
  }
  await rm(abandoned, { recursive: true, force: true });
  if (owner) {
    await rm(`${lockDirectory}.heartbeat.${owner.lockId}`, { force: true }).catch(() => {});
  }
  return true;
}

async function createPrivateLockClaim(
  lockPath: string,
  owner: CredentialWriteLockOwner,
): Promise<string> {
  const claimFile = `${lockPath}.claim.${owner.lockId}.${randomUUID()}`;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(claimFile, 'wx', 0o600);
    await handle.writeFile(JSON.stringify(owner));
    await handle.sync();
    await handle.close();
    return claimFile;
  } catch (error) {
    await handle?.close().catch(() => {});
    await rm(claimFile, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Cross-process credential writer lock. A live process is never evicted merely
 * because wall time advanced (for example during system sleep).
 */
async function acquireLegacyCredentialWriteLock(
  lockDirectory: string,
  options: CredentialWriteLockOptions = {},
): Promise<CredentialWriteLockHandle> {
  const timeoutMs = options.timeoutMs ?? WRITE_LOCK_TIMEOUT_MS;
  const retryMs = options.retryMs ?? WRITE_LOCK_RETRY_MS;
  const heartbeatMs = options.heartbeatMs ?? WRITE_LOCK_HEARTBEAT_MS;
  const processIdentity = getProcessBirthIdentity(process.pid);
  if (!processIdentity) {
    throw new Error(`Could not verify credential writer process identity for pid ${process.pid}`);
  }
  const owner: CredentialWriteLockOwner = {
    version: 1,
    lockId: randomUUID(),
    pid: process.pid,
    processIdentity,
    createdAt: Date.now(),
    heartbeatAt: Date.now(),
  };
  const deadline = Date.now() + timeoutMs;

  while (true) {
    const claimFile = await createPrivateLockClaim(lockDirectory, owner);
    try {
      await options.beforePublish?.(claimFile, lockDirectory);
      // A fully initialized owner record becomes visible in one atomic link.
      // Contenders can therefore never observe a live creator's half-published
      // claim, and link() cannot replace an existing owner.
      await link(claimFile, lockDirectory);
      await rm(claimFile, { force: true });
      break;
    } catch (error) {
      await rm(claimFile, { force: true }).catch(() => {});
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const observed = await readWriteLockOwner(lockDirectory);
      // Missing/malformed owner metadata fails closed. Under the new protocol
      // it cannot be produced by a live acquirer; legacy/corrupt artifacts need
      // explicit recovery rather than an unsafe mtime-only takeover.
      const canTakeOver = observed ? ownerIsDefinitelyGone(observed) : false;
      if (canTakeOver && await moveAbandonedWriteLock(lockDirectory)) continue;
      if (Date.now() >= deadline) {
        throw new Error('Timed out acquiring shared credential write lock');
      }
      await new Promise(resolve => setTimeout(resolve, retryMs));
    }
  }

  let active = true;
  let heartbeatWrite = Promise.resolve();
  const heartbeatFile = `${lockDirectory}.heartbeat.${owner.lockId}`;
  const heartbeat = setInterval(() => {
    if (!active) return;
    owner.heartbeatAt = Date.now();
    heartbeatWrite = heartbeatWrite
      // Heartbeats use a lockId-scoped sidecar. They never replace the stable
      // ownership claim, so a delayed old heartbeat cannot overwrite a new lock.
      .then(() => writeAtomicLockMetadata(heartbeatFile, owner))
      .catch(() => {});
  }, heartbeatMs);
  heartbeat.unref?.();

  return {
    owner,
    async release(): Promise<void> {
      if (!active) return;
      active = false;
      clearInterval(heartbeat);
      await heartbeatWrite;
      const observed = await readWriteLockOwner(lockDirectory);
      if (observed?.lockId !== owner.lockId) {
        await rm(heartbeatFile, { force: true });
        return;
      }
      const released = `${lockDirectory}.released.${owner.lockId}.${randomUUID()}`;
      await rename(lockDirectory, released).catch(error => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      });
      await rm(released, { recursive: true, force: true });
      await rm(heartbeatFile, { force: true });
    },
  };
}

function acquireLegacyCredentialWriteLockSync(lockDirectory: string): () => void {
  const processIdentity = getProcessBirthIdentity(process.pid);
  if (!processIdentity) {
    throw new Error(`Could not verify credential writer process identity for pid ${process.pid}`);
  }
  const owner: CredentialWriteLockOwner = {
    version: 1,
    lockId: randomUUID(),
    pid: process.pid,
    processIdentity,
    createdAt: Date.now(),
    heartbeatAt: Date.now(),
  };
  const deadline = Date.now() + WRITE_LOCK_TIMEOUT_MS;

  while (true) {
    const claimFile = `${lockDirectory}.claim.${owner.lockId}.${randomUUID()}`;
    try {
      const descriptor = openSync(claimFile, 'wx', 0o600);
      try {
        writeFileSync(descriptor, JSON.stringify(owner));
        fsyncSync(descriptor);
      } finally {
        closeSync(descriptor);
      }
      linkSync(claimFile, lockDirectory);
      rmSync(claimFile, { force: true });
      break;
    } catch (error) {
      try { rmSync(claimFile, { force: true }); } catch {}
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      let observed: CredentialWriteLockOwner | null = null;
      try {
        const info = statSync(lockDirectory);
        const ownerPath = info.isDirectory() ? join(lockDirectory, 'owner.json') : lockDirectory;
        observed = parseWriteLockOwner(readFileSync(ownerPath, 'utf8'));
      } catch {}
      const canTakeOver = observed ? ownerIsDefinitelyGone(observed) : false;
      if (canTakeOver) {
        const abandoned = `${lockDirectory}.abandoned.${randomUUID()}`;
        try {
          renameSync(lockDirectory, abandoned);
          rmSync(abandoned, { recursive: true, force: true });
          continue;
        } catch {}
      }
      if (Date.now() >= deadline) {
        throw new Error('Timed out acquiring shared credential write lock');
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, WRITE_LOCK_RETRY_MS);
    }
  }

  return () => {
    let observed: CredentialWriteLockOwner | null = null;
    try {
      const info = statSync(lockDirectory);
      const ownerPath = info.isDirectory() ? join(lockDirectory, 'owner.json') : lockDirectory;
      observed = parseWriteLockOwner(readFileSync(ownerPath, 'utf8'));
    } catch {}
    if (observed?.lockId === owner.lockId) {
      const released = `${lockDirectory}.released.${owner.lockId}.${randomUUID()}`;
      try {
        renameSync(lockDirectory, released);
        rmSync(released, { recursive: true, force: true });
      } catch {}
    }
  };
}

/**
 * Cross-version credential writer lease.
 *
 * The native OS lock is the correctness boundary for current Polo processes:
 * flock/Windows mutex ownership is released by the kernel when a process exits,
 * including SIGKILL. The existing identity-bearing file claim remains nested
 * inside it only as a compatibility barrier for an already-running older Polo
 * process. Because every current process holds the native lock before examining
 * or reclaiming that legacy claim, stale takeover can no longer race between
 * current writers.
 */
export async function acquireCredentialWriteLock(
  lockDirectory: string,
  options: CredentialWriteLockOptions = {},
): Promise<CredentialWriteLockHandle> {
  const timeoutMs = options.timeoutMs ?? WRITE_LOCK_TIMEOUT_MS;
  const retryMs = options.retryMs ?? WRITE_LOCK_RETRY_MS;
  const nativeLock = await acquireNativeCredentialWriteLock(
    `${lockDirectory}.native-v2`,
    { timeoutMs, retryMs },
  );
  try {
    const legacyLock = await acquireLegacyCredentialWriteLock(lockDirectory, options);
    let active = true;
    return {
      owner: legacyLock.owner,
      async release(): Promise<void> {
        if (!active) return;
        active = false;
        try {
          await legacyLock.release();
        } finally {
          nativeLock.release();
        }
      },
    };
  } catch (error) {
    nativeLock.release();
    throw error;
  }
}

function acquireCredentialWriteLockSync(lockDirectory: string): () => void {
  const nativeLock = acquireNativeCredentialWriteLockSync(
    `${lockDirectory}.native-v2`,
    { timeoutMs: WRITE_LOCK_TIMEOUT_MS, retryMs: WRITE_LOCK_RETRY_MS },
  );
  try {
    const releaseLegacyLock = acquireLegacyCredentialWriteLockSync(lockDirectory);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      try {
        releaseLegacyLock();
      } finally {
        nativeLock.release();
      }
    };
  } catch (error) {
    nativeLock.release();
    throw error;
  }
}

/**
 * Get stable machine identifier using OS-native hardware UUID.
 * This is far more stable than hostname which can change with network/DHCP.
 * Falls back to username + homedir if hardware UUID unavailable.
 */
function getStableMachineId(): string {
  try {
    if (process.platform === 'darwin') {
      // macOS: IOPlatformUUID - tied to logic board, never changes
      const output = execSync(
        'ioreg -rd1 -c IOPlatformExpertDevice | grep IOPlatformUUID',
        { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }
      );
      const match = output.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/);
      if (match?.[1]) return match[1];
    } else if (process.platform === 'win32') {
      // Windows: MachineGuid from registry - set at OS install
      const output = execSync(
        'reg query HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography /v MachineGuid',
        { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }
      );
      const match = output.match(/MachineGuid\s+REG_SZ\s+(\S+)/);
      if (match?.[1]) return match[1];
    } else {
      // Linux: dbus machine-id - set at OS install
      const machineIdPath = '/var/lib/dbus/machine-id';
      const altPath = '/etc/machine-id';
      if (existsSync(machineIdPath)) {
        return readFileSync(machineIdPath, 'utf-8').trim();
      } else if (existsSync(altPath)) {
        return readFileSync(altPath, 'utf-8').trim();
      }
    }
  } catch {
    // Fall through to fallback
  }

  // Fallback: username + homedir (stable enough for most cases)
  return `${userInfo().username}:${homedir()}`;
}

/** Internal credential store structure */
interface CredentialStore {
  version: 1;
  credentials: Record<string, StoredCredential>;
  metadata: {
    createdAt: number;
    updatedAt: number;
  };
}

/**
 * Runtime schema validation for a decrypted store: exact version, a plain
 * (non-array) credentials record and the metadata container. Decrypting to
 * arbitrary JSON must never be asserted into a CredentialStore.
 */
export function isCredentialStoreShape(value: unknown): value is CredentialStore {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (candidate.version !== 1) return false;
  const credentials = candidate.credentials;
  if (!credentials || typeof credentials !== 'object' || Array.isArray(credentials)) return false;
  const metadata = candidate.metadata;
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return false;
  const meta = metadata as Record<string, unknown>;
  if (typeof meta.createdAt !== 'number' || typeof meta.updatedAt !== 'number') return false;
  return true;
}

function cloneCredentialStore(store: CredentialStore): CredentialStore {
  return {
    version: 1,
    credentials: Object.fromEntries(
      Object.entries(store.credentials).map(([key, value]) => [key, { ...value }]),
    ),
    metadata: { ...store.metadata },
  };
}

/**
 * POO-223 (OBS-ERR-01): credential-store failures carry a stable code instead
 * of a bare Error message, so server-core can map them onto the admin error
 * union and the renderer can pick copy. The message stays free of paths and
 * identifiers; the underlying I/O error is kept on `cause` for the debug log.
 * The codes mirror LOCAL_ADMIN_ERROR_CODES in admin/types.ts (asserted by test)
 * — credentials must not import from admin.
 */
export type CredentialStorageErrorCode =
  | 'LOCAL_CREDENTIAL_STORE_UNREADABLE'
  | 'LOCAL_CREDENTIAL_WRITE_FAILED';

export class CredentialStorageError extends Error {
  readonly errorCode: CredentialStorageErrorCode;
  /**
   * POO-225: backup files left behind when a reset failed and could not be
   * rolled back — the only remaining copy of the user's credentials, so the
   * login page must be able to tell the user where they are.
   */
  readonly backups: readonly string[];

  constructor(
    errorCode: CredentialStorageErrorCode,
    message: string,
    options?: { cause?: unknown; backups?: readonly string[] },
  ) {
    super(message, options);
    this.name = 'CredentialStorageError';
    this.errorCode = errorCode;
    this.backups = options?.backups ?? [];
  }
}

/** A file renamed aside by backupAndReset, kept so a failed rebuild can undo it. */
interface MovedCredentialFile {
  original: string;
  backup: string;
}

function backupTimestamp(): string {
  // 20261129T093012Z — UTC so the name is unambiguous across machines.
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

/**
 * rename() silently replaces an existing destination, so the backup name is
 * reserved by existence check first; a same-second reset gets a numeric suffix.
 */
function reserveBackupPath(base: string): string {
  let candidate = base;
  for (let attempt = 1; existsSync(candidate); attempt += 1) {
    candidate = `${base}.${attempt}`;
  }
  return candidate;
}

/**
 * Put files moved by backupAndReset back, newest move first. Returns false
 * when any restore failed: the caller then keeps the remaining backups — they
 * are the only copy of the user's credentials and must never be deleted.
 */
function restoreMovedCredentialFiles(moved: ReadonlyArray<MovedCredentialFile>): boolean {
  let restored = true;
  for (const { original, backup } of [...moved].reverse()) {
    try {
      renameSync(backup, original);
    } catch {
      restored = false;
    }
  }
  return restored;
}

/**
 * A failed reset as a stable local error: path-free message, the raw cause for
 * the debug log, and every backup still on disk after the rollback attempt.
 */
function resetFailure(
  message: string,
  cause: unknown,
  moved: ReadonlyArray<MovedCredentialFile>,
): CredentialStorageError {
  return new CredentialStorageError('LOCAL_CREDENTIAL_WRITE_FAILED', message, {
    cause,
    backups: moved.filter(({ backup }) => existsSync(backup)).map(({ backup }) => backup),
  });
}

export interface SecureStorageBackendOptions {
  /** Override used by isolated instances and tests. Defaults to CONFIG_DIR. */
  credentialsDir?: string;
  /**
   * Pre-CONFIG_DIR location used only by an explicitly trusted host migration.
   * Merely choosing a custom profile never reads credentials from this path.
   */
  legacyCredentialsDir?: string;
  /**
   * Explicit, host-only upgrade switch for copying a legacy fixed-path store
   * into an empty instance. Defaults to false and is not exposed over RPC or
   * Preload.
   */
  allowLegacyPathMigration?: boolean;
  /** Fault-injection hook used by atomic-write regression tests. */
  beforeAtomicRename?: (temporaryFile: string, destinationFile: string) => void;
  /**
   * Fault-injection hook for recovery regression tests: awaited inside the
   * write lock after the backups exist and before the empty store is written.
   */
  beforeStoreRebuild?: () => void | Promise<void>;
  /** Shortened lock timing used only by isolated concurrency tests. */
  writeLockOptions?: CredentialWriteLockOptions;
}

export class SecureStorageBackend implements CredentialBackend {
  readonly name = 'secure-storage';
  readonly priority = 100;

  private readonly credentialsDir: string;
  private readonly credentialsFile: string;
  private readonly writeLockDirectory: string;
  private readonly legacyCredentialsFile: string;
  private readonly allowLegacyPathMigration: boolean;
  private readonly beforeAtomicRename?: (temporaryFile: string, destinationFile: string) => void;
  private readonly beforeStoreRebuild?: () => void | Promise<void>;
  private readonly writeLockOptions: CredentialWriteLockOptions;
  private cachedStore: CredentialStore | null = null;
  private encryptionKey: Buffer | null = null;
  private salt: Buffer | null = null;

  constructor(options: SecureStorageBackendOptions = {}) {
    this.credentialsDir = options.credentialsDir
      ?? process.env.POLO_AI_SHARED_CREDENTIALS_DIR
      ?? CONFIG_DIR;
    this.credentialsFile = join(this.credentialsDir, 'credentials.enc');
    this.writeLockDirectory = join(this.credentialsDir, '.credentials.write.lock');
    this.legacyCredentialsFile = join(
      options.legacyCredentialsDir ?? DEFAULT_CREDENTIALS_DIR,
      'credentials.enc',
    );
    this.allowLegacyPathMigration = options.allowLegacyPathMigration === true;
    this.beforeAtomicRename = options.beforeAtomicRename;
    this.beforeStoreRebuild = options.beforeStoreRebuild;
    this.writeLockOptions = options.writeLockOptions ?? {};
  }

  async isAvailable(): Promise<boolean> {
    // File backend is always available - we can always write to filesystem
    return true;
  }

  async get(id: CredentialId): Promise<StoredCredential | null> {
    const store = await this.loadStore();
    if (!store) return null;

    const key = credentialIdToAccount(id);
    return store.credentials[key] || null;
  }

  async getFresh(id: CredentialId): Promise<StoredCredential | null> {
    this.cachedStore = null;
    return this.get(id);
  }

  /**
   * Discriminative presence inspection for startup restore: distinguishes a
   * confirmed-absent credential from one that exists but could not be read,
   * decrypted, parsed or validated. Unlike `get`, failures are surfaced
   * instead of collapsed into `null`.
   */
  async inspectCredentialPresence(
    id: CredentialId,
  ): Promise<CredentialPresenceStatus> {
    const mainState = this.inspectCredentialsFilePath(this.credentialsFile);
    const legacyState =
      this.allowLegacyPathMigration && this.credentialsFile !== this.legacyCredentialsFile
        ? this.inspectCredentialsFilePath(this.legacyCredentialsFile)
        : ('absent' as const);
    if (mainState === 'unreadable' || legacyState === 'unreadable') {
      // existsSync/stat failures such as EACCES or ENOTDIR are NOT absence:
      // the store may exist but be unreadable.
      return {
        status: 'unreadable_or_invalid',
        reason: 'credential store path is not readable (permission or I/O error)',
      };
    }
    if (mainState === 'absent' && legacyState === 'absent') {
      return { status: 'absent' };
    }
    const filePath = mainState === 'present' ? this.credentialsFile : this.legacyCredentialsFile;
    return this.inspectStoredCredential(
      this.loadStoreFromFile(filePath),
      id,
      'credential store could not be decrypted, parsed or failed schema validation',
    );
  }

  /**
   * POO-225: store-level readability with the same path discrimination as
   * inspectCredentialPresence. `list()`/`get()` collapse an unreadable store
   * into an empty result, so the startup health check and the login page need
   * this to tell "no file yet" apart from "file exists but cannot be read or
   * decrypted" — only the latter qualifies for backup-and-reset.
   */
  async inspectStore(): Promise<CredentialStoreStatus> {
    const mainState = this.inspectCredentialsFilePath(this.credentialsFile);
    const legacyState =
      this.allowLegacyPathMigration && this.credentialsFile !== this.legacyCredentialsFile
        ? this.inspectCredentialsFilePath(this.legacyCredentialsFile)
        : ('absent' as const);
    if (mainState === 'unreadable' || legacyState === 'unreadable') {
      return {
        status: 'unreadable',
        reason: 'credential store path is not readable (permission or I/O error)',
      };
    }
    if (mainState === 'absent' && legacyState === 'absent') {
      return { status: 'absent' };
    }
    const filePath = mainState === 'present' ? this.credentialsFile : this.legacyCredentialsFile;
    return this.loadStoreFromFile(filePath)
      ? { status: 'ready' }
      : {
          status: 'unreadable',
          reason: 'credential store could not be decrypted, parsed or failed schema validation',
        };
  }

  /**
   * Path presence with error discrimination: only a definitive ENOENT is
   * absence — permission, traversal or I/O errors are `unreadable`.
   */
  private inspectCredentialsFilePath(
    filePath: string,
  ): 'absent' | 'present' | 'unreadable' {
    try {
      statSync(filePath);
      return 'present';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'absent';
      return 'unreadable';
    }
  }

  private inspectStoredCredential(
    store: CredentialStore | null,
    id: CredentialId,
    unreadableReason: string,
  ): CredentialPresenceStatus {
    if (!store) {
      return { status: 'unreadable_or_invalid', reason: unreadableReason };
    }
    const key = credentialIdToAccount(id);
    // Absence means the key is genuinely not present. A key that EXISTS with
    // a falsy or non-object value (null, false, 0, "", …) is a malformed
    // entry — never "absent".
    if (!Object.prototype.hasOwnProperty.call(store.credentials, key)) {
      return { status: 'absent' };
    }
    const credential: unknown = (store.credentials as Record<string, unknown>)[key];
    if (
      !credential
      || typeof credential !== 'object'
      || Array.isArray(credential)
    ) {
      return {
        status: 'unreadable_or_invalid',
        reason: 'admin token entry is not a credential object',
      };
    }
    const entry = credential as Record<string, unknown>;
    // Mirror and tighten the structural validation getAdminTokens performs:
    // field presence, types and non-emptiness — an entry that exists but
    // cannot yield a usable admin session is invalid, not absent.
    if (
      typeof entry.value !== 'string' || !entry.value
      || typeof entry.refreshToken !== 'string' || !entry.refreshToken
      || typeof entry.expiresAt !== 'number' || !Number.isFinite(entry.expiresAt)
      || typeof entry.userId !== 'string' || !entry.userId
      || typeof entry.username !== 'string' || !entry.username
    ) {
      return {
        status: 'unreadable_or_invalid',
        reason: 'admin token entry field types are invalid',
      };
    }
    return { status: 'found' };
  }

  async set(id: CredentialId, credential: StoredCredential): Promise<void> {
    await this.withWriteLock(async () => {
      // Re-read after acquiring the cross-process lock so an OAuth refresh
      // cannot overwrite a credential update made by Electron or another CLI.
      this.cachedStore = null;
      let store = await this.loadStore();
      if (!store) {
        if (existsSync(this.credentialsFile)) {
          throw new CredentialStorageError(
            'LOCAL_CREDENTIAL_STORE_UNREADABLE',
            'Credential store is unreadable; refusing to overwrite it',
          );
        }
        store = {
          version: 1,
          credentials: {},
          metadata: {
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
        };
      } else {
        store = cloneCredentialStore(store);
      }

      const key = credentialIdToAccount(id);
      store.credentials[key] = credential;
      store.metadata.updatedAt = Date.now();
      await this.saveStoreChecked(store);
    });
  }

  /**
   * POO-225: back up the local credential files and rebuild an empty store.
   *
   * Runs under the cross-process write lock so a concurrent set/delete from
   * another Polo process cannot interleave. Every existing file — the instance
   * file, plus the legacy fixed-path file only for a host that explicitly
   * allowed legacy migration — is first renamed to a timestamped sibling in
   * its own directory. A backup failure aborts before anything else changes;
   * a failed rebuild puts the moved files back, and if even that fails the
   * backups stay on disk so the original bytes are never lost.
   */
  async backupAndReset(): Promise<CredentialStoreBackupAndResetResult> {
    return this.withWriteLock(async () => {
      this.cachedStore = null;
      const stamp = backupTimestamp();
      const backups: string[] = [];
      const moved: MovedCredentialFile[] = [];
      const targets = [this.credentialsFile];
      if (this.allowLegacyPathMigration && this.credentialsFile !== this.legacyCredentialsFile) {
        targets.push(this.legacyCredentialsFile);
      }

      for (const original of targets) {
        if (this.inspectCredentialsFilePath(original) === 'absent') continue;
        const backup = reserveBackupPath(`${original}.backup-${stamp}`);
        try {
          renameSync(original, backup);
        } catch (error) {
          restoreMovedCredentialFiles(moved);
          throw resetFailure(
            'Credential store could not be backed up; nothing was reset',
            error,
            moved,
          );
        }
        moved.push({ original, backup });
        backups.push(backup);
      }

      const now = Date.now();
      try {
        await this.beforeStoreRebuild?.();
        this.clearCache();
        this.saveStoreSync({
          version: 1,
          credentials: {},
          metadata: { createdAt: now, updatedAt: now },
        });
      } catch (error) {
        const restored = restoreMovedCredentialFiles(moved);
        this.clearCache();
        throw resetFailure(
          restored
            ? 'Credential store could not be rebuilt; the original files were restored'
            : 'Credential store could not be rebuilt; the original files were kept as backups',
          error,
          moved,
        );
      }
      return { backups };
    });
  }

  async compareAndSwap(
    id: CredentialId,
    expected: Pick<StoredCredential, 'value' | 'refreshToken'>,
    replacement: StoredCredential | null,
  ): Promise<CredentialCompareAndSwapResult> {
    return this.withWriteLock(async () => {
      this.cachedStore = null;
      const persistedStore = await this.loadStore();
      if (!persistedStore) {
        if (existsSync(this.credentialsFile)) {
          throw new CredentialStorageError(
            'LOCAL_CREDENTIAL_STORE_UNREADABLE',
            'Credential store is unreadable; refusing to overwrite it',
          );
        }
        return { updated: false, current: null };
      }

      const key = credentialIdToAccount(id);
      const current = persistedStore.credentials[key] ?? null;
      if (
        !current
        || current.value !== expected.value
        || current.refreshToken !== expected.refreshToken
      ) {
        return { updated: false, current };
      }

      const store = cloneCredentialStore(persistedStore);
      if (replacement) store.credentials[key] = replacement;
      else delete store.credentials[key];
      store.metadata.updatedAt = Date.now();
      await this.saveStoreChecked(store);
      return { updated: true, current: replacement };
    });
  }

  async withExclusiveLease<T>(scope: string, operation: () => Promise<T>): Promise<T> {
    if (!existsSync(this.credentialsDir)) {
      mkdirSync(this.credentialsDir, { recursive: true, mode: 0o700 });
    }
    const leaseDirectory = join(this.credentialsDir, '.credential-leases');
    await mkdir(leaseDirectory, { recursive: true, mode: 0o700 });
    const scopeHash = createHash('sha256').update(scope).digest('hex');
    const lock = await acquireCredentialWriteLock(
      join(leaseDirectory, `${scopeHash}.lock`),
      {
        ...this.writeLockOptions,
        timeoutMs: this.writeLockOptions.timeoutMs ?? 60_000,
      },
    );
    try {
      // A preceding process may have rotated credentials while this process
      // waited. Do not let the lease holder make decisions from its old cache.
      this.cachedStore = null;
      return await operation();
    } finally {
      await lock.release();
    }
  }

  async delete(id: CredentialId): Promise<boolean> {
    return this.withWriteLock(async () => {
      this.cachedStore = null;
      const persistedStore = await this.loadStore();
      if (!persistedStore) return false;
      const key = credentialIdToAccount(id);
      if (!(key in persistedStore.credentials)) return false;
      const store = cloneCredentialStore(persistedStore);
      delete store.credentials[key];
      store.metadata.updatedAt = Date.now();
      await this.saveStore(store);
      return true;
    });
  }

  deleteSync(id: CredentialId): boolean {
    if (!existsSync(this.credentialsDir)) {
      mkdirSync(this.credentialsDir, { recursive: true, mode: 0o700 });
    }
    const release = acquireCredentialWriteLockSync(this.writeLockDirectory);
    try {
      this.cachedStore = null;
      const persistedStore = this.loadStoreSync();
      if (!persistedStore) return false;

      const key = credentialIdToAccount(id);
      if (!(key in persistedStore.credentials)) return false;

      const store = cloneCredentialStore(persistedStore);
      delete store.credentials[key];
      store.metadata.updatedAt = Date.now();

      this.saveStoreSync(store);
      return true;
    } finally {
      release();
    }
  }

  async list(filter?: Partial<CredentialId>): Promise<CredentialId[]> {
    const store = await this.loadStore();
    if (!store) return [];

    const ids = Object.keys(store.credentials)
      .map(accountToCredentialId)
      .filter((id): id is CredentialId => id !== null);

    if (!filter) return ids;

    return ids.filter((id) => {
      if (filter.type && id.type !== filter.type) return false;
      if (filter.workspaceId && id.workspaceId !== filter.workspaceId) return false;
      if (filter.name && id.name !== filter.name) return false;
      return true;
    });
  }

  // ============================================================
  // Private Methods
  // ============================================================

  private async loadStore(): Promise<CredentialStore | null> {
    return this.loadStoreSync();
  }

  private async withWriteLock<T>(operation: () => Promise<T>): Promise<T> {
    if (!existsSync(this.credentialsDir)) {
      mkdirSync(this.credentialsDir, { recursive: true, mode: 0o700 });
    }

    const lock = await acquireCredentialWriteLock(this.writeLockDirectory, this.writeLockOptions);
    try {
      return await operation();
    } finally {
      await lock.release();
    }
  }

  private loadStoreSync(): CredentialStore | null {
    // Return cached store if available
    if (this.cachedStore) return this.cachedStore;

    const instanceFileExists = existsSync(this.credentialsFile);
    if (instanceFileExists) {
      return this.loadStoreFromFile(this.credentialsFile);
    }

    // Profile isolation is the default. A trusted host may explicitly perform
    // the one-time fixed-path upgrade only while the instance has no file of
    // its own. Never overwrite an existing instance and never mutate/delete
    // the legacy source.
    if (
      this.allowLegacyPathMigration &&
      this.credentialsFile !== this.legacyCredentialsFile
      && existsSync(this.legacyCredentialsFile)
    ) {
      const legacyStore = this.loadStoreFromFile(this.legacyCredentialsFile);
      if (legacyStore) {
        this.saveStoreSync(legacyStore);
        return legacyStore;
      }
    }

    return null;
  }

  private loadStoreFromFile(filePath: string): CredentialStore | null {
    let fileData: Buffer;
    try {
      fileData = readFileSync(filePath);
    } catch {
      return null;
    }

    // Validate minimum size
    if (fileData.length < HEADER_SIZE + IV_SIZE + AUTH_TAG_SIZE) {
      this.resetFailedLoad();
      return null;
    }

    // Validate magic bytes
    if (!fileData.subarray(0, MAGIC_SIZE).equals(MAGIC_BYTES)) {
      this.resetFailedLoad();
      return null;
    }

    // Parse header
    // const flags = fileData.readUInt32LE(MAGIC_SIZE); // Reserved for future use
    const salt = fileData.subarray(MAGIC_SIZE + FLAGS_SIZE, MAGIC_SIZE + FLAGS_SIZE + SALT_SIZE);
    if (!this.salt?.equals(salt)) {
      this.encryptionKey = null;
    }
    this.salt = Buffer.from(salt);

    // Extract encrypted data
    const encryptedData = fileData.subarray(HEADER_SIZE);

    // Try new stable key first (v2 - hardware UUID based)
    const newKey = this.getEncryptionKey(salt);
    let store = this.tryDecrypt(encryptedData, newKey);

    if (store) {
      this.cachedStore = store;
      return store;
    }

    // Try legacy key for migration (v1 - included hostname)
    // This handles credentials encrypted with old key derivation
    const legacyKey = this.getLegacyEncryptionKey(salt);
    store = this.tryDecrypt(encryptedData, legacyKey);

    if (store) {
      // Defer migration until the next locked mutation. Re-encrypting during a
      // read would create an uncoordinated writer that could overwrite a
      // concurrent OAuth rotation from Electron or another CLI process.
      this.cachedStore = store;
      return store;
    }

    // Both keys failed - the selected file is truly corrupted.
    this.resetFailedLoad();
    return null;
  }

  /**
   * Attempt to decrypt data with given key.
   * Returns parsed store on success, null on failure.
   */
  private tryDecrypt(encryptedData: Buffer, key: Buffer): CredentialStore | null {
    try {
      const iv = encryptedData.subarray(0, IV_SIZE);
      const authTag = encryptedData.subarray(IV_SIZE, IV_SIZE + AUTH_TAG_SIZE);
      const ciphertext = encryptedData.subarray(IV_SIZE + AUTH_TAG_SIZE);

      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(authTag);
      const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      // Decryption alone does not make a store readable: the plaintext must
      // pass runtime schema validation, otherwise the store is treated as
      // unreadable (callers fail closed instead of degrading to absent).
      const parsed: unknown = JSON.parse(decrypted.toString('utf8'));
      return isCredentialStoreShape(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  private async saveStore(store: CredentialStore): Promise<void> {
    this.saveStoreSync(store);
  }

  /**
   * POO-223: a mutation whose write fails (disk full, permissions, I/O) must
   * surface as LOCAL_CREDENTIAL_WRITE_FAILED so the caller can tell it apart
   * from an unreadable store; the raw error is preserved on `cause`.
   */
  private async saveStoreChecked(store: CredentialStore): Promise<void> {
    try {
      await this.saveStore(store);
    } catch (error) {
      if (error instanceof CredentialStorageError) throw error;
      throw new CredentialStorageError(
        'LOCAL_CREDENTIAL_WRITE_FAILED',
        'Credential store could not be written',
        { cause: error },
      );
    }
  }

  private saveStoreSync(store: CredentialStore): void {
    // Ensure directory exists
    if (!existsSync(this.credentialsDir)) {
      mkdirSync(this.credentialsDir, { recursive: true, mode: 0o700 });
    }

    // Use existing salt or generate new one
    const salt = this.salt || randomBytes(SALT_SIZE);
    this.salt = salt;

    // Get encryption key
    const key = this.getEncryptionKey(salt);

    // Serialize payload
    const plaintext = Buffer.from(JSON.stringify(store), 'utf8');

    // Generate new IV for each write (critical for GCM security)
    const iv = randomBytes(IV_SIZE);

    // Encrypt
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const authTag = cipher.getAuthTag();

    // Build header
    const header = Buffer.alloc(HEADER_SIZE);
    MAGIC_BYTES.copy(header, 0);
    header.writeUInt32LE(0, MAGIC_SIZE); // Flags (reserved)
    salt.copy(header, MAGIC_SIZE + FLAGS_SIZE);

    // Combine all parts
    const fileData = Buffer.concat([header, iv, authTag, ciphertext]);

    // Write to a unique same-directory file, flush it, then atomically replace
    // the store. A crash or failed rename leaves the previous credential file
    // intact and only the caller's temporary file is cleaned up.
    const temporaryFile = join(
      this.credentialsDir,
      `.credentials.enc.${process.pid}.${randomUUID()}.tmp`,
    );
    let descriptor: number | undefined;
    try {
      descriptor = openSync(temporaryFile, 'wx', 0o600);
      writeFileSync(descriptor, fileData);
      fsyncSync(descriptor);
      closeSync(descriptor);
      descriptor = undefined;
      this.beforeAtomicRename?.(temporaryFile, this.credentialsFile);
      renameSync(temporaryFile, this.credentialsFile);
      if (process.platform !== 'win32') {
        const directoryDescriptor = openSync(this.credentialsDir, 'r');
        try {
          fsyncSync(directoryDescriptor);
        } finally {
          closeSync(directoryDescriptor);
        }
      }
    } catch (error) {
      if (descriptor !== undefined) {
        try { closeSync(descriptor); } catch {}
      }
      try { rmSync(temporaryFile, { force: true }); } catch {}
      // Never expose an uncommitted mutation from a long-lived Electron
      // singleton. Re-read the authoritative file after any failed save.
      this.cachedStore = null;
      throw error;
    }
    this.cachedStore = store;
  }

  private getEncryptionKey(salt: Buffer): Buffer {
    if (this.encryptionKey) return this.encryptionKey;

    // New stable machine ID using hardware UUID (v2)
    // This is far more stable than hostname which can change with network/DHCP
    const stableMachineId = createHash('sha256')
      .update(getStableMachineId())
      .update('polo-ai-v2') // Bumped version for new key derivation
      .digest();

    // Derive key using PBKDF2
    this.encryptionKey = pbkdf2Sync(stableMachineId, salt, PBKDF2_ITERATIONS, KEY_SIZE, 'sha256');

    return this.encryptionKey;
  }

  /**
   * Legacy key derivation for migration from v1 (included hostname).
   * Used to decrypt credentials from older versions before re-encrypting with stable key.
   */
  private getLegacyEncryptionKey(salt: Buffer): Buffer {
    const legacyMachineId = createHash('sha256')
      .update(hostname())
      .update(userInfo().username)
      .update(homedir())
      .update('polo-ai-v1')
      .digest();

    return pbkdf2Sync(legacyMachineId, salt, PBKDF2_ITERATIONS, KEY_SIZE, 'sha256');
  }

  private resetFailedLoad(): void {
    // Preserve unreadable stores for recovery. Callers must never turn a
    // transient partial read or incompatible key into credential deletion.
    this.cachedStore = null;
    this.encryptionKey = null;
    this.salt = null;
  }

  /** Clear cached data (for testing or forced refresh) */
  clearCache(): void {
    this.cachedStore = null;
    this.encryptionKey = null;
    this.salt = null;
  }
}

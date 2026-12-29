/**
 * Common build utilities shared across all platforms
 */

import { $ } from 'bun';
import { piAgentServerBuildArgs } from './pi-build-args.ts';
import { execFileSync, execSync } from 'child_process';
import {
  existsSync,
  chmodSync,
  mkdirSync,
  rmSync,
  copyFileSync,
  cpSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from 'fs';
import { join, dirname, resolve } from 'path';
import { createHash } from 'crypto';

export type Platform = 'darwin' | 'win32' | 'linux';
export type Arch = 'x64' | 'arm64';

export interface BuildConfig {
  platform: Platform;
  arch: Arch;
  upload: boolean;
  uploadLatest: boolean;
  uploadScript: boolean;
  rootDir: string;
  electronDir: string;
}

/**
 * Bun version to bundle with the app.
 * Update this when upgrading Bun. Check latest at: https://github.com/oven-sh/bun/releases
 * This should match or be close to the version used in CI (setup-bun action).
 */
export const BUN_VERSION = 'bun-v1.3.9';

/**
 * uv version to bundle with the app.
 * Update this when upgrading uv. Check latest at: https://github.com/astral-sh/uv/releases
 */
export const UV_VERSION = '0.10.6';

interface UvReleaseTarget {
  asset: string;
  archiveSha256: string;
  binarySha256: string;
}

interface UvRuntimeLock {
  schemaVersion: 1;
  version: string;
  targets: Record<string, UvReleaseTarget>;
}

export interface UvRuntimeManifest {
  schemaVersion: 1;
  platform: Platform;
  arch: Arch;
  source: 'astral-sh-release' | 'fixture';
  version: string;
  binary: string;
  sha256: string;
  releaseAsset: string;
  releaseAssetSha256: string;
}

export const UV_RUNTIME_LOCK = JSON.parse(
  readFileSync(join(import.meta.dir, '..', 'uv-runtime-lock.json'), 'utf8'),
) as UvRuntimeLock;

if (UV_RUNTIME_LOCK.schemaVersion !== 1 || UV_RUNTIME_LOCK.version !== UV_VERSION) {
  throw new Error(
    `uv runtime lock version mismatch: expected ${UV_VERSION}, got ${UV_RUNTIME_LOCK.version}`,
  );
}

/**
 * Get platform key for resources/bin folder naming.
 */
export function getPlatformKey(platform: Platform, arch: Arch): string {
  return `${platform}-${arch}`;
}

/**
 * Get the Bun download filename for a platform/arch combination
 */
export function getBunDownloadName(platform: Platform, arch: Arch): string {
  const archMap: Record<Arch, string> = {
    x64: 'x64',
    arm64: 'aarch64',
  };

  const platformMap: Record<Platform, string> = {
    darwin: 'darwin',
    win32: 'windows',
    linux: 'linux',
  };

  const bunArch = archMap[arch];
  const bunPlatform = platformMap[platform];

  // Windows and Linux x64 use baseline build for broader CPU compatibility (no AVX2 requirement)
  if ((platform === 'win32' || platform === 'linux') && arch === 'x64') {
    return `bun-${bunPlatform}-x64-baseline`;
  }

  return `bun-${bunPlatform}-${bunArch}`;
}

/**
 * Get uv release artifact filename for a platform/arch combination.
 */
export function getUvDownloadName(platform: Platform, arch: Arch): string {
  if (platform === 'darwin' && arch === 'arm64') return 'uv-aarch64-apple-darwin.tar.gz';
  if (platform === 'darwin' && arch === 'x64') return 'uv-x86_64-apple-darwin.tar.gz';
  if (platform === 'linux' && arch === 'arm64') return 'uv-aarch64-unknown-linux-gnu.tar.gz';
  if (platform === 'linux' && arch === 'x64') return 'uv-x86_64-unknown-linux-gnu.tar.gz';
  if (platform === 'win32' && arch === 'arm64') return 'uv-aarch64-pc-windows-msvc.zip';
  if (platform === 'win32' && arch === 'x64') return 'uv-x86_64-pc-windows-msvc.zip';

  throw new Error(`Unsupported uv target: ${platform}-${arch}`);
}

export function getUvReleaseTarget(platform: Platform, arch: Arch): UvReleaseTarget {
  const platformKey = getPlatformKey(platform, arch);
  const target = UV_RUNTIME_LOCK.targets[platformKey];
  if (!target) {
    throw new Error(`uv runtime lock does not contain ${platformKey}`);
  }
  if (target.asset !== getUvDownloadName(platform, arch)) {
    throw new Error(`uv runtime lock asset mismatch for ${platformKey}: ${target.asset}`);
  }
  return target;
}

export function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

export function isPinnedUvVersionOutput(output: string): boolean {
  const normalized = output.trim();
  const escapedVersion = UV_VERSION.replaceAll('.', '\\.');
  return new RegExp(`^uv ${escapedVersion}(?: \\([^()\\r\\n]+\\))?$`).test(normalized);
}

export function getUvRuntimeManifestPath(config: BuildConfig): string {
  return join(
    config.electronDir,
    'resources',
    'bin',
    getPlatformKey(config.platform, config.arch),
    'runtime-manifest.json',
  );
}

export function writeUvRuntimeManifest(
  config: BuildConfig,
  binaryPath: string,
  source: UvRuntimeManifest['source'],
): UvRuntimeManifest {
  const target = getUvReleaseTarget(config.platform, config.arch);
  const manifest: UvRuntimeManifest = {
    schemaVersion: 1,
    platform: config.platform,
    arch: config.arch,
    source,
    version: UV_VERSION,
    binary: config.platform === 'win32' ? 'uv.exe' : 'uv',
    sha256: sha256File(binaryPath),
    releaseAsset: target.asset,
    releaseAssetSha256: target.archiveSha256,
  };
  const manifestPath = getUvRuntimeManifestPath(config);
  const temporaryPath = `${manifestPath}.${process.pid}.tmp`;
  writeFileSync(temporaryPath, `${JSON.stringify(manifest, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  renameSync(temporaryPath, manifestPath);
  return manifest;
}

export function validateUvRuntimeManifest(
  config: BuildConfig,
  options: { requireTrusted?: boolean } = {},
): UvRuntimeManifest {
  const manifestPath = getUvRuntimeManifestPath(config);
  if (!existsSync(manifestPath)) {
    throw new Error(`uv runtime manifest is missing: ${manifestPath}`);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as UvRuntimeManifest;
  const target = getUvReleaseTarget(config.platform, config.arch);
  const binaryName = config.platform === 'win32' ? 'uv.exe' : 'uv';
  const binaryPath = join(dirname(manifestPath), binaryName);
  if (
    manifest.schemaVersion !== 1
    || manifest.platform !== config.platform
    || manifest.arch !== config.arch
    || manifest.version !== UV_VERSION
    || manifest.binary !== binaryName
    || manifest.releaseAsset !== target.asset
    || manifest.releaseAssetSha256 !== target.archiveSha256
    || manifest.sha256 !== sha256File(binaryPath)
  ) {
    throw new Error(`uv runtime manifest validation failed for ${getPlatformKey(config.platform, config.arch)}`);
  }
  if (options.requireTrusted) {
    if (
      manifest.source !== 'astral-sh-release'
      || manifest.sha256 !== target.binarySha256
    ) {
      throw new Error(
        `uv runtime is not the pinned ${UV_VERSION} release for ${getPlatformKey(config.platform, config.arch)}`,
      );
    }
  }
  return manifest;
}

export function isPinnedUvRuntime(
  binaryPath: string,
  platform: Platform,
  arch: Arch,
): boolean {
  try {
    verifyUvBinaryArchitecture(binaryPath, platform, arch);
    return sha256File(binaryPath) === getUvReleaseTarget(platform, arch).binarySha256;
  } catch {
    return false;
  }
}

export function installPinnedUvBinary(
  config: BuildConfig,
  verifiedSourcePath: string,
): string {
  const { platform, arch, electronDir } = config;
  const target = getUvReleaseTarget(platform, arch);
  verifyUvBinaryArchitecture(verifiedSourcePath, platform, arch);
  if (sha256File(verifiedSourcePath) !== target.binarySha256) {
    throw new Error(`uv source binary checksum mismatch for ${getPlatformKey(platform, arch)}`);
  }

  const binaryName = platform === 'win32' ? 'uv.exe' : 'uv';
  const targetDir = join(electronDir, 'resources', 'bin', getPlatformKey(platform, arch));
  const targetPath = join(targetDir, binaryName);
  const replacementPath = join(
    targetDir,
    `.${binaryName}.${process.pid}.${Date.now()}.tmp`,
  );
  mkdirSync(targetDir, { recursive: true });
  try {
    copyFileSync(verifiedSourcePath, replacementPath);
    if (platform !== 'win32') chmodSync(replacementPath, 0o755);
    verifyUvBinaryArchitecture(replacementPath, platform, arch);
    if (sha256File(replacementPath) !== target.binarySha256) {
      throw new Error(`uv replacement checksum mismatch for ${getPlatformKey(platform, arch)}`);
    }
    renameSync(replacementPath, targetPath);
    writeUvRuntimeManifest(config, targetPath, 'astral-sh-release');
    return targetPath;
  } finally {
    rmSync(replacementPath, { force: true });
  }
}

/**
 * Validate an extracted uv executable without running a foreign-platform binary.
 * The release runner subsequently executes `uv --version` for its native target.
 */
export function verifyUvBinaryArchitecture(
  binaryPath: string,
  platform: Platform,
  arch: Arch,
): void {
  const bytes = readFileSync(binaryPath);
  let machine: number;

  if (platform === 'darwin') {
    if (bytes.length < 8 || bytes.readUInt32LE(0) !== 0xfeedfacf) {
      throw new Error(`uv binary is not a 64-bit Mach-O executable: ${binaryPath}`);
    }
    machine = bytes.readUInt32LE(4);
    const expected = arch === 'arm64' ? 0x0100000c : 0x01000007;
    if (machine !== expected) {
      throw new Error(`uv Mach-O architecture mismatch for ${platform}-${arch}: 0x${machine.toString(16)}`);
    }
    return;
  }

  if (platform === 'linux') {
    if (
      bytes.length < 20
      || bytes[0] !== 0x7f
      || bytes.subarray(1, 4).toString('ascii') !== 'ELF'
      || bytes[5] !== 1
    ) {
      throw new Error(`uv binary is not a little-endian ELF executable: ${binaryPath}`);
    }
    machine = bytes.readUInt16LE(18);
    const expected = arch === 'arm64' ? 183 : 62;
    if (machine !== expected) {
      throw new Error(`uv ELF architecture mismatch for ${platform}-${arch}: ${machine}`);
    }
    return;
  }

  if (bytes.length < 0x40 || bytes.subarray(0, 2).toString('ascii') !== 'MZ') {
    throw new Error(`uv binary is not a PE executable: ${binaryPath}`);
  }
  const peOffset = bytes.readUInt32LE(0x3c);
  if (
    peOffset + 6 > bytes.length
    || bytes.subarray(peOffset, peOffset + 4).toString('binary') !== 'PE\u0000\u0000'
  ) {
    throw new Error(`uv binary has an invalid PE header: ${binaryPath}`);
  }
  machine = bytes.readUInt16LE(peOffset + 4);
  const expected = arch === 'arm64' ? 0xaa64 : 0x8664;
  if (machine !== expected) {
    throw new Error(`uv PE architecture mismatch for ${platform}-${arch}: 0x${machine.toString(16)}`);
  }
}

/**
 * Verify SHA256 checksum of a file
 */
export async function verifySha256(filePath: string, expectedHash: string): Promise<boolean> {
  const file = Bun.file(filePath);
  const buffer = await file.arrayBuffer();
  const hash = createHash('sha256').update(Buffer.from(buffer)).digest('hex');
  return hash.toLowerCase() === expectedHash.toLowerCase();
}

/**
 * Unpack the downloaded Bun release zip into `destDir`.
 * Windows runners dropped the `unzip` binary (runner image 20261207.335 and
 * later), so win32 extracts with PowerShell's Expand-Archive — the same call
 * downloadUv() relies on for the uv zip. Other platforms keep `unzip -o`.
 */
export async function extractBunArchive(zipPath: string, destDir: string, platform: Platform): Promise<void> {
  if (platform === 'win32') {
    // Use PowerShell on Windows for consistent extraction support.
    await $`powershell -NoProfile -ExecutionPolicy Bypass -Command "Expand-Archive -LiteralPath '${zipPath}' -DestinationPath '${destDir}' -Force"`;
    return;
  }
  await $`unzip -o ${zipPath} -d ${destDir}`.quiet();
}

/**
 * Download and verify Bun binary
 * Uses curl for downloads (more reliable in CI than fetch + Bun.write)
 */
export async function downloadBun(config: BuildConfig): Promise<void> {
  const { platform, arch, electronDir } = config;
  const bunDownload = getBunDownloadName(platform, arch);
  const vendorDir = join(electronDir, 'vendor', 'bun');

  console.log(`Downloading Bun ${BUN_VERSION} for ${platform}-${arch}...`);

  // Create vendor directory
  mkdirSync(vendorDir, { recursive: true });

  // Create temp directory
  const tempDir = join(electronDir, '.bun-download-temp');
  mkdirSync(tempDir, { recursive: true });

  try {
    const zipUrl = `https://github.com/oven-sh/bun/releases/download/${BUN_VERSION}/${bunDownload}.zip`;
    const checksumUrl = `https://github.com/oven-sh/bun/releases/download/${BUN_VERSION}/SHASUMS256.txt`;

    // Download files using curl (more reliable in CI than fetch + Bun.write)
    const zipPath = join(tempDir, `${bunDownload}.zip`);
    const checksumPath = join(tempDir, 'SHASUMS256.txt');

    console.log(`  Downloading ${zipUrl}...`);
    await $`curl -fsSL --retry 10 --retry-delay 5 --retry-all-errors --retry-max-time 600 -o ${zipPath} ${zipUrl}`;
    console.log('  Download complete');

    console.log('  Downloading checksums...');
    await $`curl -fsSL --retry 10 --retry-delay 5 --retry-all-errors --retry-max-time 600 -o ${checksumPath} ${checksumUrl}`;

    // Verify checksum
    console.log('  Verifying checksum...');
    const checksumContent = await Bun.file(checksumPath).text();
    const expectedHash = checksumContent
      .split('\n')
      .find((line) => line.includes(`${bunDownload}.zip`))
      ?.split(' ')[0];

    if (!expectedHash) {
      throw new Error(`Checksum not found for ${bunDownload}.zip`);
    }

    const isValid = await verifySha256(zipPath, expectedHash);
    if (!isValid) {
      throw new Error('Checksum verification failed!');
    }
    console.log('  Checksum verified ✓');

    // Extract. Windows runners dropped the unzip binary (runner image
    // 20261207.335 and later), so win32 goes through PowerShell instead.
    console.log('  Extracting...');
    await extractBunArchive(zipPath, tempDir, platform);

    // Copy binary
    const bunBinary = platform === 'win32' ? 'bun.exe' : 'bun';
    const sourcePath = join(tempDir, bunDownload, bunBinary);
    const destPath = join(vendorDir, bunBinary);

    if (!existsSync(sourcePath)) {
      throw new Error(`Bun archive extracted but ${sourcePath} is missing`);
    }

    copyFileSync(sourcePath, destPath);

    // Make executable on Unix
    if (platform !== 'win32') {
      await $`chmod +x ${destPath}`.quiet();
    }

    console.log(`  Bun installed to ${destPath} ✓`);
  } finally {
    // Cleanup temp directory
    rmSync(tempDir, { recursive: true, force: true });
  }
}

/**
 * Find the first matching file recursively under a directory.
 */
function findFileRecursive(root: string, fileName: string): string | null {
  const entries = readdirSync(root, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(root, entry.name);
    if (entry.isFile() && entry.name === fileName) {
      return fullPath;
    }
    if (entry.isDirectory()) {
      const nested = findFileRecursive(fullPath, fileName);
      if (nested) return nested;
    }
  }
  return null;
}

/**
 * Download and verify uv binary, then install it to resources/bin/<platform-arch>/uv(.exe).
 */
export async function downloadUv(config: BuildConfig): Promise<void> {
  const { platform, arch, electronDir } = config;
  const releaseTarget = getUvReleaseTarget(platform, arch);
  const uvDownload = releaseTarget.asset;
  const uvBinaryName = platform === 'win32' ? 'uv.exe' : 'uv';
  const platformKey = getPlatformKey(platform, arch);

  const targetDir = join(electronDir, 'resources', 'bin', platformKey);
  const targetPath = join(targetDir, uvBinaryName);

  // Reuse only an exact byte-for-byte match for the pinned release. Merely
  // matching the target architecture is not a sufficient cache trust signal.
  if (existsSync(targetPath) && isPinnedUvRuntime(targetPath, platform, arch)) {
    writeUvRuntimeManifest(config, targetPath, 'astral-sh-release');
    console.log(`uv ${UV_VERSION} verified from pinned cache at ${targetPath}`);
    return;
  }
  if (existsSync(targetPath)) {
    console.log(`Replacing untrusted or stale uv cache at ${targetPath}`);
  }

  console.log(`Downloading uv ${UV_VERSION} for ${platformKey}...`);

  mkdirSync(targetDir, { recursive: true });
  const tempDir = mkdtempSync(join(electronDir, '.uv-download-temp-'));

  try {
    const assetUrl = `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/${uvDownload}`;
    const checksumUrl = `${assetUrl}.sha256`;

    const assetPath = join(tempDir, uvDownload);
    const checksumPath = join(tempDir, `${uvDownload}.sha256`);
    const extractDir = join(tempDir, 'extract');

    console.log(`  Downloading ${assetUrl}...`);
    await $`curl -fsSL --retry 10 --retry-delay 5 --retry-all-errors --retry-max-time 600 -o ${assetPath} ${assetUrl}`;

    console.log('  Downloading checksum...');
    await $`curl -fsSL --retry 10 --retry-delay 5 --retry-all-errors --retry-max-time 600 -o ${checksumPath} ${checksumUrl}`;

    console.log('  Verifying checksum...');
    const checksumContent = await Bun.file(checksumPath).text();
    const hashMatch = checksumContent.match(/[a-fA-F0-9]{64}/);
    if (!hashMatch) {
      throw new Error(`Unable to parse checksum from ${checksumPath}`);
    }
    if (hashMatch[0].toLowerCase() !== releaseTarget.archiveSha256) {
      throw new Error(
        `uv upstream checksum differs from pinned lock for ${platformKey}`,
      );
    }

    const isValid = await verifySha256(assetPath, releaseTarget.archiveSha256);
    if (!isValid) {
      throw new Error('uv checksum verification failed');
    }
    console.log('  Checksum verified ✓');

    mkdirSync(extractDir, { recursive: true });

    if (uvDownload.endsWith('.zip')) {
      // Use PowerShell on Windows for consistent extraction support.
      await $`powershell -NoProfile -ExecutionPolicy Bypass -Command "Expand-Archive -LiteralPath '${assetPath}' -DestinationPath '${extractDir}' -Force"`;
    } else {
      await $`tar -xzf ${assetPath} -C ${extractDir}`;
    }

    const extractedUv = findFileRecursive(extractDir, uvBinaryName);
    if (!extractedUv) {
      throw new Error(`Unable to locate ${uvBinaryName} in extracted archive`);
    }

    verifyUvBinaryArchitecture(extractedUv, platform, arch);
    if (sha256File(extractedUv) !== releaseTarget.binarySha256) {
      throw new Error(`uv extracted binary checksum mismatch for ${platformKey}`);
    }

    // Keep the old cache in place until a complete verified replacement is
    // ready, then atomically swap the file within the destination directory.
    installPinnedUvBinary(config, extractedUv);

    console.log(`  uv installed to ${targetPath} ✓`);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// lark-cli (POO-486 U2) — pinned Feishu CLI bundled beside uv at
// resources/bin/<platformKey>/lark-cli(.exe). The binary is self-contained
// (no Node runtime needed), so it needs no wrapper scripts.
// ---------------------------------------------------------------------------

/**
 * lark-cli version to bundle with the app.
 * The npm `latest` dist-tag of @larksuite/cli at pin time. Upgrading = bump
 * this, refresh scripts/lark-cli-runtime-lock.json from the release's
 * checksums.txt (published inside the @larksuite/cli npm tarball) and re-pin
 * the extracted binary hashes.
 */
export const LARK_CLI_VERSION = '1.0.101';

interface LarkCliReleaseTarget {
  asset: string;
  archiveSha256: string;
  binarySha256: string;
}

interface LarkCliRuntimeLock {
  schemaVersion: 1;
  version: string;
  targets: Record<string, LarkCliReleaseTarget>;
}

export const LARK_CLI_RUNTIME_LOCK = JSON.parse(
  readFileSync(join(import.meta.dir, '..', 'lark-cli-runtime-lock.json'), 'utf8'),
) as LarkCliRuntimeLock;

if (LARK_CLI_RUNTIME_LOCK.schemaVersion !== 1 || LARK_CLI_RUNTIME_LOCK.version !== LARK_CLI_VERSION) {
  throw new Error(
    `lark-cli runtime lock version mismatch: expected ${LARK_CLI_VERSION}, got ${LARK_CLI_RUNTIME_LOCK.version}`,
  );
}

/**
 * Release asset filename for a platform/arch combination — the exact naming
 * @larksuite/cli's own installer (scripts/install.js) resolves: darwin/linux
 * ship .tar.gz, windows ships .zip; arch is amd64/arm64.
 */
export function getLarkCliDownloadName(platform: Platform, arch: Arch): string {
  const cliPlatform = platform === 'win32' ? 'windows' : platform;
  const cliArch = arch === 'x64' ? 'amd64' : 'arm64';
  const extension = platform === 'win32' ? 'zip' : 'tar.gz';
  return `lark-cli-${LARK_CLI_VERSION}-${cliPlatform}-${cliArch}.${extension}`;
}

export function getLarkCliReleaseTarget(platform: Platform, arch: Arch): LarkCliReleaseTarget {
  const platformKey = getPlatformKey(platform, arch);
  const target = LARK_CLI_RUNTIME_LOCK.targets[platformKey];
  if (!target) {
    throw new Error(`lark-cli runtime lock does not contain ${platformKey}`);
  }
  if (target.asset !== getLarkCliDownloadName(platform, arch)) {
    throw new Error(`lark-cli runtime lock asset mismatch for ${platformKey}: ${target.asset}`);
  }
  return target;
}

/**
 * True when the file at binaryPath IS the pinned release binary (same header
 * validation as uv — the Mach-O/ELF/PE checks are binary-format generic).
 */
export function isPinnedLarkCliRuntime(
  binaryPath: string,
  platform: Platform,
  arch: Arch,
): boolean {
  try {
    verifyUvBinaryArchitecture(binaryPath, platform, arch);
    return sha256File(binaryPath) === getLarkCliReleaseTarget(platform, arch).binarySha256;
  } catch {
    return false;
  }
}

/**
 * Swap a checksum-verified binary into resources/bin/<platformKey>/ atomically
 * (same install discipline as installPinnedUvBinary).
 */
export function installPinnedLarkCliBinary(
  config: BuildConfig,
  verifiedSourcePath: string,
): string {
  const { platform, arch, electronDir } = config;
  const target = getLarkCliReleaseTarget(platform, arch);
  verifyUvBinaryArchitecture(verifiedSourcePath, platform, arch);
  if (sha256File(verifiedSourcePath) !== target.binarySha256) {
    throw new Error(`lark-cli source binary checksum mismatch for ${getPlatformKey(platform, arch)}`);
  }

  const binaryName = platform === 'win32' ? 'lark-cli.exe' : 'lark-cli';
  const targetDir = join(electronDir, 'resources', 'bin', getPlatformKey(platform, arch));
  const targetPath = join(targetDir, binaryName);
  const replacementPath = join(
    targetDir,
    `.${binaryName}.${process.pid}.${Date.now()}.tmp`,
  );
  mkdirSync(targetDir, { recursive: true });
  try {
    copyFileSync(verifiedSourcePath, replacementPath);
    if (platform !== 'win32') chmodSync(replacementPath, 0o755);
    verifyUvBinaryArchitecture(replacementPath, platform, arch);
    if (sha256File(replacementPath) !== target.binarySha256) {
      throw new Error(`lark-cli replacement checksum mismatch for ${getPlatformKey(platform, arch)}`);
    }
    renameSync(replacementPath, targetPath);
    return targetPath;
  } finally {
    rmSync(replacementPath, { force: true });
  }
}

/**
 * Download and verify the pinned lark-cli release, then install it to
 * resources/bin/<platformKey>/lark-cli(.exe).
 *
 * Download order mirrors @larksuite/cli's own installer: the GitHub release
 * first, the public npmmirror binary mirror as the fallback (the China-safe
 * path). Every URL's payload is checksum-pinned against the runtime lock, so
 * a mirror serving stale/tampered bytes fails the build instead of shipping.
 */
export async function downloadLarkCli(config: BuildConfig): Promise<void> {
  const { platform, arch, electronDir } = config;
  const releaseTarget = getLarkCliReleaseTarget(platform, arch);
  const cliDownload = releaseTarget.asset;
  const cliBinaryName = platform === 'win32' ? 'lark-cli.exe' : 'lark-cli';
  const platformKey = getPlatformKey(platform, arch);

  const targetDir = join(electronDir, 'resources', 'bin', platformKey);
  const targetPath = join(targetDir, cliBinaryName);

  // Reuse only an exact byte-for-byte match for the pinned release.
  if (existsSync(targetPath) && isPinnedLarkCliRuntime(targetPath, platform, arch)) {
    console.log(`lark-cli ${LARK_CLI_VERSION} verified from pinned cache at ${targetPath}`);
    return;
  }
  if (existsSync(targetPath)) {
    console.log(`Replacing untrusted or stale lark-cli cache at ${targetPath}`);
  }

  console.log(`Downloading lark-cli ${LARK_CLI_VERSION} for ${platformKey}...`);

  mkdirSync(targetDir, { recursive: true });
  const tempDir = mkdtempSync(join(electronDir, '.lark-cli-download-temp-'));

  try {
    const urls = [
      `https://github.com/larksuite/cli/releases/download/v${LARK_CLI_VERSION}/${cliDownload}`,
      `https://registry.npmmirror.com/-/binary/lark-cli/v${LARK_CLI_VERSION}/${cliDownload}`,
    ];
    const assetPath = join(tempDir, cliDownload);
    const extractDir = join(tempDir, 'extract');

    let verified = false;
    for (const assetUrl of urls) {
      try {
        console.log(`  Downloading ${assetUrl}...`);
        await $`curl -fsSL --retry 10 --retry-delay 5 --retry-all-errors --retry-max-time 600 -o ${assetPath} ${assetUrl}`;
      } catch (error) {
        console.log(`  Download failed: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      console.log('  Verifying checksum...');
      if (!(await verifySha256(assetPath, releaseTarget.archiveSha256))) {
        // A mirror that serves different bytes is NEVER installed — try the
        // next source and fail the build if none matches the pinned lock.
        console.log('  Checksum mismatch against pinned lock, trying next source');
        continue;
      }
      verified = true;
      break;
    }
    if (!verified) {
      throw new Error(`lark-cli download failed checksum verification for ${platformKey}`);
    }
    console.log('  Checksum verified ✓');

    mkdirSync(extractDir, { recursive: true });
    if (cliDownload.endsWith('.zip')) {
      // Use PowerShell on Windows for consistent extraction support.
      await $`powershell -NoProfile -ExecutionPolicy Bypass -Command "Expand-Archive -LiteralPath '${assetPath}' -DestinationPath '${extractDir}' -Force"`;
    } else {
      await $`tar -xzf ${assetPath} -C ${extractDir}`;
    }

    const extractedCli = findFileRecursive(extractDir, cliBinaryName);
    if (!extractedCli) {
      throw new Error(`Unable to locate ${cliBinaryName} in extracted archive`);
    }

    // Keep the old cache in place until a complete verified replacement is
    // ready, then atomically swap the file within the destination directory.
    installPinnedLarkCliBinary(config, extractedCli);

    console.log(`  lark-cli installed to ${targetPath} ✓`);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// dws CLI (POO-486 U3) — pinned DingTalk Workspace CLI bundled beside lark-cli
// at resources/bin/<platformKey>/dws(.exe). Unlike lark-cli, the official
// release ships ONLY as the npm package `dingtalk-workspace-cli`, whose
// tarball carries EVERY platform archive under assets/ (plus checksums.txt
// and its own install.js). So the download wraps the npm tarball and the
// checksum pin covers BOTH layers: the whole tarball AND the extracted
// platform archive AND the final binary.
// ---------------------------------------------------------------------------

/**
 * dws CLI version to bundle with the app (npm dist-tag `latest` at pin time).
 * Upgrading = bump this, refresh scripts/dws-runtime-lock.json from the
 * release's assets/checksums.txt (published inside the npm tarball) and re-pin
 * the npm-tarball + extracted-binary hashes.
 */
export const DWS_CLI_VERSION = '1.0.73';

export const DWS_CLI_NPM_PACKAGE = 'dingtalk-workspace-cli';

interface DwsCliReleaseTarget {
  asset: string;
  archiveSha256: string;
  binarySha256: string;
}

interface DwsCliRuntimeLock {
  schemaVersion: 1;
  version: string;
  npmPackage: string;
  npmTarballSha256: string;
  targets: Record<string, DwsCliReleaseTarget>;
}

export const DWS_CLI_RUNTIME_LOCK = JSON.parse(
  readFileSync(join(import.meta.dir, '..', 'dws-runtime-lock.json'), 'utf8'),
) as DwsCliRuntimeLock;

if (DWS_CLI_RUNTIME_LOCK.schemaVersion !== 1 || DWS_CLI_RUNTIME_LOCK.version !== DWS_CLI_VERSION) {
  throw new Error(
    `dws runtime lock version mismatch: expected ${DWS_CLI_VERSION}, got ${DWS_CLI_RUNTIME_LOCK.version}`,
  );
}

/**
 * The platform-archive asset filename for a platform/arch pair — the exact
 * naming inside the npm tarball's assets/ directory: darwin/linux ship
 * .tar.gz, windows ships .zip; arch is amd64/arm64.
 */
export function getDwsCliAssetName(platform: Platform, arch: Arch): string {
  const cliPlatform = platform === 'win32' ? 'windows' : platform;
  const cliArch = arch === 'x64' ? 'amd64' : 'arm64';
  const extension = platform === 'win32' ? 'zip' : 'tar.gz';
  return `dws-${cliPlatform}-${cliArch}.${extension}`;
}

export function getDwsCliReleaseTarget(platform: Platform, arch: Arch): DwsCliReleaseTarget {
  const platformKey = getPlatformKey(platform, arch);
  const target = DWS_CLI_RUNTIME_LOCK.targets[platformKey];
  if (!target) {
    throw new Error(`dws runtime lock does not contain ${platformKey}`);
  }
  if (target.asset !== getDwsCliAssetName(platform, arch)) {
    throw new Error(`dws runtime lock asset mismatch for ${platformKey}: ${target.asset}`);
  }
  return target;
}

/** True when the file at binaryPath IS the pinned release binary (same header validation as uv/lark-cli). */
export function isPinnedDwsCliRuntime(
  binaryPath: string,
  platform: Platform,
  arch: Arch,
): boolean {
  try {
    verifyUvBinaryArchitecture(binaryPath, platform, arch);
    return sha256File(binaryPath) === getDwsCliReleaseTarget(platform, arch).binarySha256;
  } catch {
    return false;
  }
}

/**
 * Swap a checksum-verified dws binary into resources/bin/<platformKey>/
 * atomically (same install discipline as installPinnedLarkCliBinary).
 */
export function installPinnedDwsCliBinary(
  config: BuildConfig,
  verifiedSourcePath: string,
): string {
  const { platform, arch, electronDir } = config;
  const target = getDwsCliReleaseTarget(platform, arch);
  verifyUvBinaryArchitecture(verifiedSourcePath, platform, arch);
  if (sha256File(verifiedSourcePath) !== target.binarySha256) {
    throw new Error(`dws source binary checksum mismatch for ${getPlatformKey(platform, arch)}`);
  }

  const binaryName = platform === 'win32' ? 'dws.exe' : 'dws';
  const targetDir = join(electronDir, 'resources', 'bin', getPlatformKey(platform, arch));
  const targetPath = join(targetDir, binaryName);
  const replacementPath = join(
    targetDir,
    `.${binaryName}.${process.pid}.${Date.now()}.tmp`,
  );
  mkdirSync(targetDir, { recursive: true });
  try {
    copyFileSync(verifiedSourcePath, replacementPath);
    if (platform !== 'win32') chmodSync(replacementPath, 0o755);
    verifyUvBinaryArchitecture(replacementPath, platform, arch);
    if (sha256File(replacementPath) !== target.binarySha256) {
      throw new Error(`dws replacement checksum mismatch for ${getPlatformKey(platform, arch)}`);
    }
    renameSync(replacementPath, targetPath);
    return targetPath;
  } finally {
    rmSync(replacementPath, { force: true });
  }
}

/**
 * Download and verify the pinned dws release, then install it to
 * resources/bin/<platformKey>/dws(.exe).
 *
 * Download order mirrors the official installer's own sources: the npm
 * registry tarball first, the public npmmirror registry as the fallback
 * (the China-safe path). The tarball is checksum-pinned against the runtime
 * lock BEFORE extraction; the extracted platform archive and the final
 * binary are pinned again, so any stale/tampered mirror fails the build.
 */
export async function downloadDwsCli(config: BuildConfig): Promise<void> {
  const { platform, arch, electronDir } = config;
  const releaseTarget = getDwsCliReleaseTarget(platform, arch);
  const assetName = releaseTarget.asset;
  const binaryName = platform === 'win32' ? 'dws.exe' : 'dws';
  const platformKey = getPlatformKey(platform, arch);

  const targetDir = join(electronDir, 'resources', 'bin', platformKey);
  const targetPath = join(targetDir, binaryName);

  // Reuse only an exact byte-for-byte match for the pinned release.
  if (existsSync(targetPath) && isPinnedDwsCliRuntime(targetPath, platform, arch)) {
    console.log(`dws ${DWS_CLI_VERSION} verified from pinned cache at ${targetPath}`);
    return;
  }
  if (existsSync(targetPath)) {
    console.log(`Replacing untrusted or stale dws cache at ${targetPath}`);
  }

  console.log(`Downloading dws ${DWS_CLI_VERSION} for ${platformKey}...`);

  mkdirSync(targetDir, { recursive: true });
  const tempDir = mkdtempSync(join(electronDir, '.dws-download-temp-'));

  try {
    const tarballName = `${DWS_CLI_RUNTIME_LOCK.npmPackage}-${DWS_CLI_VERSION}.tgz`;
    const urls = [
      `https://registry.npmjs.org/${DWS_CLI_RUNTIME_LOCK.npmPackage}/-/${tarballName}`,
      `https://registry.npmmirror.com/${DWS_CLI_RUNTIME_LOCK.npmPackage}/-/${tarballName}`,
    ];
    const tarballPath = join(tempDir, tarballName);
    const extractDir = join(tempDir, 'extract');

    let verified = false;
    for (const tarballUrl of urls) {
      try {
        console.log(`  Downloading ${tarballUrl}...`);
        await $`curl -fsSL --retry 10 --retry-delay 5 --retry-all-errors --retry-max-time 600 -o ${tarballPath} ${tarballUrl}`;
      } catch (error) {
        console.log(`  Download failed: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      console.log('  Verifying npm tarball checksum...');
      if (!(await verifySha256(tarballPath, DWS_CLI_RUNTIME_LOCK.npmTarballSha256))) {
        // A mirror that serves different bytes is NEVER installed — try the
        // next source and fail the build if none matches the pinned lock.
        console.log('  npm tarball checksum mismatch against pinned lock, trying next source');
        continue;
      }
      verified = true;
      break;
    }
    if (!verified) {
      throw new Error(`dws npm tarball download failed checksum verification for ${platformKey}`);
    }
    console.log('  Checksum verified ✓');

    mkdirSync(extractDir, { recursive: true });
    if (process.platform === 'win32') {
      // Windows GNU tar: `D:` reads as a remote host unless forced local, and
      // backslash paths get mangled by its colon escaping — pass forward
      // slashes (npm tarball is always .tar.gz, so Windows CI hits this).
      const tf = tarballPath.replaceAll('\\', '/')
      const ed = extractDir.replaceAll('\\', '/')
      await $`tar --force-local -xzf ${tf} -C ${ed}`;
    } else {
      await $`tar -xzf ${tarballPath} -C ${extractDir}`;
    }

    const assetsDir = join(extractDir, 'package', 'assets');
    const assetPath = join(assetsDir, assetName);
    if (!existsSync(assetPath)) {
      throw new Error(`dws npm tarball does not contain ${assetName}`);
    }
    if (!(await verifySha256(assetPath, releaseTarget.archiveSha256))) {
      throw new Error(`dws platform archive checksum mismatch for ${platformKey}`);
    }

    const platformExtractDir = join(tempDir, 'platform');
    mkdirSync(platformExtractDir, { recursive: true });
    if (assetName.endsWith('.zip')) {
      // Use PowerShell on Windows for consistent extraction support.
      await $`powershell -NoProfile -ExecutionPolicy Bypass -Command "Expand-Archive -LiteralPath '${assetPath}' -DestinationPath '${platformExtractDir}' -Force"`;
    } else {
      await $`tar -xzf ${assetPath} -C ${platformExtractDir}`;
    }

    const extractedCli = findFileRecursive(platformExtractDir, binaryName);
    if (!extractedCli) {
      throw new Error(`Unable to locate ${binaryName} in extracted archive`);
    }

    // Keep the old cache in place until a complete verified replacement is
    // ready, then atomically swap the file within the destination directory.
    installPinnedDwsCliBinary(config, extractedCli);

    console.log(`  dws installed to ${targetPath} ✓`);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Shared bundled-CLI bootstrap (POO-486) — the dev entry (electron-dev.ts) and
// the release packaging entry (electron-dist.ts) must boot/pack the SAME
// pinned binaries, so the ensure logic lives here instead of a dev-only local
// function. Idempotent: an existing binary is left untouched (exactly the
// dev-chain semantics; the download functions themselves re-verify pinned
// checksums whenever they do run).
// ---------------------------------------------------------------------------

/** Absolute path of the bundled lark-cli binary: resources/bin/<platformKey>/lark-cli(.exe). */
export function getBundledLarkCliPath(platform: Platform, arch: Arch, electronDir: string): string {
  const cliBinaryName = platform === 'win32' ? 'lark-cli.exe' : 'lark-cli';
  return join(electronDir, 'resources', 'bin', getPlatformKey(platform, arch), cliBinaryName);
}

/** Absolute path of the bundled dws binary: resources/bin/<platformKey>/dws(.exe). */
export function getBundledDwsCliPath(platform: Platform, arch: Arch, electronDir: string): string {
  const binaryName = platform === 'win32' ? 'dws.exe' : 'dws';
  return join(electronDir, 'resources', 'bin', getPlatformKey(platform, arch), binaryName);
}

function bundledCliDownloadConfig(
  platform: Platform,
  arch: Arch,
  electronDir: string,
): BuildConfig {
  return {
    platform,
    arch,
    upload: false,
    uploadLatest: false,
    uploadScript: false,
    // <root>/apps/electron → <root>; the lark/dws download paths only consume
    // platform/arch/electronDir, the rest of BuildConfig stays inert.
    rootDir: resolve(electronDir, '..', '..'),
    electronDir,
  };
}

/**
 * POO-486 U2: make sure the pinned lark-cli binary exists at
 * resources/bin/<platformKey>/lark-cli(.exe), downloading the checksum-pinned
 * release when missing. Shared by dev boot and release packaging so the
 * packaged Feishu connector can never spawn a missing CLI (CONNECT_CLI_MISSING).
 * `download` is injectable for tests; production uses downloadLarkCli.
 */
export async function ensureBundledLarkCli(
  platform: Platform,
  arch: Arch,
  electronDir: string,
  download: (config: BuildConfig) => Promise<void> = downloadLarkCli,
): Promise<void> {
  const cliPath = getBundledLarkCliPath(platform, arch, electronDir);
  if (existsSync(cliPath)) {
    console.log(`✅ Bundled lark-cli present: ${cliPath}`);
    return;
  }

  console.log(`⬇️  Bundled lark-cli missing, bootstrapping ${getPlatformKey(platform, arch)}...`);
  await download(bundledCliDownloadConfig(platform, arch, electronDir));
}

/**
 * POO-486 U3: make sure the pinned dws binary exists at
 * resources/bin/<platformKey>/dws(.exe), downloading the checksum-pinned npm
 * release when missing. Shared by dev boot and release packaging so the
 * packaged DingTalk connector can never spawn a missing CLI.
 * `download` is injectable for tests; production uses downloadDwsCli.
 */
export async function ensureBundledDwsCli(
  platform: Platform,
  arch: Arch,
  electronDir: string,
  download: (config: BuildConfig) => Promise<void> = downloadDwsCli,
): Promise<void> {
  const binaryPath = getBundledDwsCliPath(platform, arch, electronDir);
  if (existsSync(binaryPath)) {
    console.log(`✅ Bundled dws present: ${binaryPath}`);
    return;
  }

  console.log(`⬇️  Bundled dws missing, bootstrapping ${getPlatformKey(platform, arch)}...`);
  await download(bundledCliDownloadConfig(platform, arch, electronDir));
}

/**
 * Clean previous build artifacts
 */
export function cleanBuildArtifacts(config: BuildConfig): void {
  const { electronDir } = config;

  console.log('Cleaning previous builds...');

  const foldersToClean = [
    join(electronDir, 'vendor'),
    join(electronDir, 'node_modules', '@anthropic-ai'),
    join(electronDir, 'packages'),
    join(electronDir, 'release'),
  ];

  for (const folder of foldersToClean) {
    if (existsSync(folder)) {
      rmSync(folder, { recursive: true, force: true });
    }
  }
}

/**
 * Install dependencies
 * On Windows, uses hoisted linker to avoid .bun symlink directory
 */
export async function installDependencies(config: BuildConfig): Promise<void> {
  const { rootDir, platform } = config;

  if (platform === 'win32') {
    // Use hoisted linker on Windows - Bun's default isolated mode creates
    // node_modules/.bun/ with symlinks that esbuild can't traverse on Windows
    // ("Access is denied" errors with junction points)
    // Hoisted mode creates flat npm-style node_modules without .bun
    console.log('Installing dependencies (Windows hoisted mode)...');
    await $`cd ${rootDir} && bun install --linker=hoisted`.quiet();
  } else {
    console.log('Installing dependencies...');
    await $`cd ${rootDir} && bun install`.quiet();
  }
}

/**
 * Per-platform optional-dep package name for the native `claude` binary.
 * Since SDK 0.2.113 the SDK ships only `sdk.mjs` + types; the native CLI
 * lives in a per-arch sibling package (`@anthropic-ai/claude-agent-sdk-{platform}-{arch}`).
 */
function platformBinaryPkg(config: BuildConfig): string {
  const { platform, arch } = config;
  if (platform === 'darwin') return `claude-agent-sdk-darwin-${arch}`;
  if (platform === 'win32') return `claude-agent-sdk-win32-${arch}`;
  if (platform === 'linux') return `claude-agent-sdk-linux-${arch}`;
  throw new Error(`Unsupported platform for SDK binary lookup: ${platform}`);
}

function nativeBinaryName(config: BuildConfig): string {
  return config.platform === 'win32' ? 'claude.exe' : 'claude';
}

/**
 * Copy SDK from root node_modules:
 *   1. The thin core (`claude-agent-sdk`) — universal sdk.mjs + types.
 *   2. The matching arch's binary package, staged at the stable alias
 *      `claude-agent-sdk-binary/` so electron-builder.yml stays arch-agnostic
 *      and the runtime resolver finds the binary regardless of host arch.
 */
export function copySDK(config: BuildConfig): void {
  const { rootDir, electronDir } = config;
  const sdkScope = join(electronDir, 'node_modules', '@anthropic-ai');

  const sdkSource = join(rootDir, 'node_modules', '@anthropic-ai', 'claude-agent-sdk');
  const sdkDest = join(sdkScope, 'claude-agent-sdk');

  if (!existsSync(sdkSource)) {
    throw new Error(`SDK core not found at ${sdkSource}. Run 'bun install' first.`);
  }

  console.log('Copying SDK core...');
  mkdirSync(sdkScope, { recursive: true });
  if (existsSync(sdkDest)) {
    rmSync(sdkDest, { recursive: true, force: true });
  }
  cpSync(sdkSource, sdkDest, { recursive: true, dereference: true });

  const pkg = platformBinaryPkg(config);
  const binSource = join(rootDir, 'node_modules', '@anthropic-ai', pkg);
  if (!existsSync(binSource)) {
    throw new Error(
      `SDK native binary package not found at ${binSource}. ` +
      `For cross-arch builds run \`npm pack @anthropic-ai/${pkg}@<sdk-version>\` ` +
      `to fetch it, or use the platform build script (build-dmg.sh / build-linux.sh / build-win.ps1) ` +
      `which handles the cross-fetch automatically.`,
    );
  }

  const aliasDest = join(sdkScope, 'claude-agent-sdk-binary');
  console.log(`Staging SDK native binary (${pkg}) as claude-agent-sdk-binary alias...`);
  if (existsSync(aliasDest)) {
    rmSync(aliasDest, { recursive: true, force: true });
  }
  cpSync(binSource, aliasDest, { recursive: true, dereference: true });
}

/**
 * Verify the native binary was copied correctly (real file, expected size).
 * Since SDK 0.2.113 the binary is ~210 MB; anything under 50 MB is suspect.
 */
export function verifySDKCopy(config: BuildConfig): void {
  const { electronDir } = config;
  const binaryPath = join(
    electronDir,
    'node_modules', '@anthropic-ai', 'claude-agent-sdk-binary',
    nativeBinaryName(config),
  );

  if (!existsSync(binaryPath)) {
    throw new Error(`SDK verification failed: native binary not found at ${binaryPath}`);
  }

  const stats = lstatSync(binaryPath);
  if (stats.isSymbolicLink()) {
    throw new Error('SDK verification failed: native binary is a symlink (should be real file)');
  }

  const size = stats.size;
  if (size < 50_000_000) {
    throw new Error(`SDK verification failed: native binary too small (${size} bytes, expected ~210 MB)`);
  }

  console.log(`  SDK copy verified: native binary is ${(size / 1024 / 1024).toFixed(1)} MB`);
}

/**
 * Copy @vscode/ripgrep into the staged node_modules. Replaces the previous
 * `vendor/ripgrep/<platform>/rg` shipped by the SDK before 0.2.113.
 */
export function copyRipgrep(config: BuildConfig): void {
  const { rootDir, electronDir } = config;
  const rgSource = join(rootDir, 'node_modules', '@vscode', 'ripgrep');
  const binaryName = config.platform === 'win32' ? 'rg.exe' : 'rg';
  const rgBinary = join(rgSource, 'bin', binaryName);

  if (!existsSync(rgSource) || !existsSync(rgBinary)) {
    throw new Error(
      `@vscode/ripgrep not installed or postinstall did not run. ` +
      `Run 'bun install' and 'bun pm trust @vscode/ripgrep'.`,
    );
  }

  const rgScope = join(electronDir, 'node_modules', '@vscode');
  const rgDest = join(rgScope, 'ripgrep');
  console.log('Copying @vscode/ripgrep...');
  mkdirSync(rgScope, { recursive: true });
  if (existsSync(rgDest)) {
    rmSync(rgDest, { recursive: true, force: true });
  }
  cpSync(rgSource, rgDest, { recursive: true, dereference: true });
}

/**
 * Copy network interceptor source files (Anthropic — runs under Bun via --preload)
 */
export function copyInterceptor(config: BuildConfig): void {
  const { rootDir, electronDir } = config;

  const sharedSrcDir = join('packages', 'shared', 'src');
  const sourceDir = join(rootDir, sharedSrcDir);
  const destDir = join(electronDir, sharedSrcDir);

  const interceptorSource = join(sourceDir, 'unified-network-interceptor.ts');
  if (!existsSync(interceptorSource)) {
    throw new Error(`Interceptor not found at ${interceptorSource}`);
  }

  console.log('Copying interceptor...');
  mkdirSync(destDir, { recursive: true });
  copyFileSync(interceptorSource, join(destDir, 'unified-network-interceptor.ts'));

  // Also copy shared infrastructure (imported by unified-network-interceptor.ts at runtime)
  const commonSource = join(sourceDir, 'interceptor-common.ts');
  if (existsSync(commonSource)) {
    copyFileSync(commonSource, join(destDir, 'interceptor-common.ts'));
  }

  // Copy request utilities (imported by unified-network-interceptor.ts)
  const requestUtilsSource = join(sourceDir, 'interceptor-request-utils.ts');
  if (existsSync(requestUtilsSource)) {
    copyFileSync(requestUtilsSource, join(destDir, 'interceptor-request-utils.ts'));
  }

  // Copy feature flags (imported by unified-network-interceptor.ts for fast mode / source templates)
  const featureFlagsSource = join(sourceDir, 'feature-flags.ts');
  if (existsSync(featureFlagsSource)) {
    copyFileSync(featureFlagsSource, join(destDir, 'feature-flags.ts'));
  }
}

/**
 * Verify the unified interceptor CJS bundle exists (runs under Node.js via --require)
 * Built by `bun run build:interceptor` into apps/electron/dist/
 */
export function copyInterceptorBundle(config: BuildConfig): void {
  const { electronDir } = config;

  const source = join(electronDir, 'dist', 'interceptor.cjs');
  if (!existsSync(source)) {
    console.warn('Warning: Interceptor bundle not found at', source, '— tool metadata will be unavailable for Pi sessions');
    return;
  }

  // Already in dist/ which is included in the packaged app — just verify it exists
  console.log('Interceptor bundle verified at:', source);
}

/**
 * Map our Platform type to koffi's directory naming convention.
 * koffi uses: darwin_arm64, darwin_x64, linux_x64, win32_x64, etc.
 */
function koffiPlatformDir(platform: Platform, arch: Arch): string {
  return `${platform}_${arch}`;
}

/**
 * Copy Pi Agent Server to packaged app resources.
 *
 * The bun build uses --external koffi so the bare import resolves through
 * node_modules at runtime. We copy the koffi npm package next to index.js
 * with only the target platform's native binary (~4MB instead of ~80MB).
 */
export function copyPiAgentServer(config: BuildConfig): void {
  const { rootDir, electronDir, platform, arch } = config;

  const piSourceDir = join(rootDir, 'packages', 'pi-agent-server', 'dist');
  const piDestDir = join(electronDir, 'resources', 'pi-agent-server');

  if (!existsSync(join(piSourceDir, 'index.js'))) {
    console.warn(`Warning: Pi agent server not found at ${piSourceDir}/index.js. Pi SDK sessions will not work.`);
    return;
  }

  console.log('Copying Pi Agent Server...');
  mkdirSync(piDestDir, { recursive: true });

  // 1. Copy index.js
  copyFileSync(join(piSourceDir, 'index.js'), join(piDestDir, 'index.js'));

  // 2. Copy koffi npm package (external import, resolved via node_modules at runtime)
  const koffiSource = join(rootDir, 'node_modules', 'koffi');

  if (!existsSync(koffiSource)) {
    console.warn('  Warning: koffi not found in node_modules. Pi SDK sessions may not work.');
    return;
  }

  const koffiDest = join(piDestDir, 'node_modules', 'koffi');
  mkdirSync(koffiDest, { recursive: true });

  // Copy koffi JS files
  for (const entry of ['package.json', 'index.js', 'indirect.js', 'index.d.ts', 'lib']) {
    const src = join(koffiSource, entry);
    if (existsSync(src)) {
      cpSync(src, join(koffiDest, entry), { recursive: true });
    }
  }

  // Copy only the target platform's native binary
  const targetDir = koffiPlatformDir(platform, arch);
  const nativeSrc = join(koffiSource, 'build', 'koffi', targetDir);
  const nativeDest = join(koffiDest, 'build', 'koffi', targetDir);

  if (existsSync(nativeSrc)) {
    mkdirSync(nativeDest, { recursive: true });
    cpSync(nativeSrc, nativeDest, { recursive: true });
    const size = lstatSync(join(nativeSrc, readdirSync(nativeSrc)[0])).size;
    console.log(`  Copied index.js + koffi/${targetDir} (${(size / 1024 / 1024).toFixed(1)}MB)`);
  } else {
    console.warn(`  Warning: koffi native binary not found for ${targetDir}`);
    cpSync(join(koffiSource, 'build'), join(koffiDest, 'build'), { recursive: true });
    console.log('  Copied index.js + koffi (all platforms as fallback)');
  }

  // 3. POO-399: the photon image-library wasm must sit next to index.js —
  // the patched fallback list in @mariozechner/pi-coding-agent reads the
  // bundle's own directory via import.meta.url. Same warn-only posture as
  // koffi above: the final-artifact validators fail the release if it is
  // missing, but the runtime-staging helpers must not break local builds.
  const photonWasmSource = join(rootDir, 'node_modules', '@silvia-odwyer', 'photon-node', 'photon_rs_bg.wasm');
  if (!existsSync(photonWasmSource)) {
    console.warn('  Warning: photon image-library wasm not found in node_modules. Assistant image reads fall back to the byte-budget path in packaged apps and oversized images are reported as unavailable (POO-399).');
    return;
  }
  copyFileSync(photonWasmSource, join(piDestDir, 'photon_rs_bg.wasm'));
}

/**
 * Build the Pi agent server subprocess bundle (the only staged MCP helper
 * server left in the product).
 * Shared across all platforms to avoid drift.
 */
export function buildPiAgentServer(config: BuildConfig): void {
  const { rootDir } = config;

  const piDir = join(rootDir, 'packages', 'pi-agent-server');
  const piOut = join(piDir, 'dist', 'index.js');

  console.log('Building Pi agent server...');

  // Pi agent server builds through the shared piAgentServerBuildArgs (node-target ESM — the production host is a Node 22 subprocess).
  // --target=node --format=cjs leaves ESM deps as external require() calls that fail at runtime.
  // koffi is marked external because it's a native N-API module — bun can't inline .node binaries
  // and inlining its JS breaks the native binary resolution paths.
  // Optional: skip if package directory is missing (e.g., not synced to OSS).
  if (existsSync(join(piDir, 'src'))) {
    mkdirSync(join(piDir, 'dist'), { recursive: true });
    execFileSync(
      process.execPath,
      piAgentServerBuildArgs(join(piDir, 'src', 'index.ts'), join(piDir, 'dist')),
      { cwd: rootDir, stdio: 'inherit' }
    );
    if (!existsSync(piOut)) {
      throw new Error(`Pi agent server output not found at ${piOut}`);
    }
  } else {
    console.warn('Warning: Pi agent server package not found. Pi SDK sessions will not work.');
  }
}

/**
 * Build the WhatsApp worker subprocess (Baileys + Node runtime bundle).
 * Output ships as an extraResource at resources/messaging-whatsapp-worker/worker.cjs
 * and is spawned by WhatsAppAdapter. See electron-builder.yml `extraResources`.
 */
export function buildWhatsAppWorker(config: BuildConfig): void {
  const { rootDir } = config;
  const workerOut = join(rootDir, 'packages', 'messaging-whatsapp-worker', 'dist', 'worker.cjs');

  console.log('Building WhatsApp worker...');

  execSync('bun run build:wa-worker', { cwd: rootDir, stdio: 'inherit', shell: true });

  if (!existsSync(workerOut)) {
    throw new Error(`WhatsApp worker output not found at ${workerOut}`);
  }
}

/**
 * Verify the Pi agent server bundle is present in packaged resources.
 */
export function verifyPiAgentServerBundleExists(config: BuildConfig): void {
  const { electronDir } = config;

  const piPath = join(electronDir, 'resources', 'pi-agent-server', 'index.js');

  if (!existsSync(piPath)) {
    console.warn(`Warning: Pi agent server not found at ${piPath}. Pi SDK sessions will not work.`);
  }
}

/**
 * Build the Electron app (main, preload, renderer)
 */
export async function buildElectronApp(config: BuildConfig): Promise<void> {
  const { rootDir } = config;

  console.log('Building Electron app...');
  await $`cd ${rootDir} && bun run electron:build`;
}

/**
 * Create manifest.json for upload
 */
export async function createManifest(config: BuildConfig): Promise<string> {
  const { rootDir, electronDir } = config;

  const packageJson = await Bun.file(join(electronDir, 'package.json')).json();
  const version = packageJson.version;

  const uploadDir = join(rootDir, '.build', 'upload');
  mkdirSync(uploadDir, { recursive: true });

  const manifestPath = join(uploadDir, 'manifest.json');
  await Bun.write(manifestPath, JSON.stringify({ version }, null, 2));

  console.log(`Created manifest.json (version: ${version})`);
  return version;
}

/**
 * Upload to S3
 */
export async function uploadToS3(config: BuildConfig): Promise<void> {
  const { rootDir, upload, uploadLatest, uploadScript } = config;

  if (!upload) return;

  // Check for required env vars
  const required = [
    'S3_VERSIONS_BUCKET_ENDPOINT',
    'S3_VERSIONS_BUCKET_ACCESS_KEY_ID',
    'S3_VERSIONS_BUCKET_SECRET_ACCESS_KEY',
  ];

  const missing = required.filter((key) => !process.env[key]);
  if (missing.length > 0) {
    throw new Error(`Missing S3 credentials: ${missing.join(', ')}`);
  }

  console.log('\n=== Uploading to S3 ===');

  const flags = ['--electron'];
  if (uploadLatest) flags.push('--latest');
  if (uploadScript) flags.push('--script');

  await $`cd ${rootDir} && bun run scripts/upload.ts ${flags}`;

  console.log('Upload complete ✓');
}

/**
 * Load environment variables from .env file
 */
export async function loadEnvFile(config: BuildConfig): Promise<void> {
  const envPath = join(config.rootDir, '.env');

  if (existsSync(envPath)) {
    const content = await Bun.file(envPath).text();
    for (const line of content.split('\n')) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith('#')) {
        const [key, ...valueParts] = trimmed.split('=');
        if (key && valueParts.length > 0) {
          const value = valueParts.join('=').replace(/^["']|["']$/g, '');
          process.env[key] = value;
        }
      }
    }
  }
}

/**
 * Get output artifact name for a platform/arch
 */
export function getArtifactName(platform: Platform, arch: Arch): string {
  switch (platform) {
    case 'darwin':
      return `Polo-AI-${arch}.dmg`;
    case 'win32':
      return `Polo-AI-${arch}.exe`;
    case 'linux':
      return `Polo-AI-${arch}.AppImage`;
  }
}

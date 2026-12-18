/**
 * Cross-platform main process build script
 * Loads .env and passes OAuth defines to esbuild
 */

import { spawn } from "bun";
import { execSync } from "child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "fs";
import { join } from "path";
import {
  buildPiAgentServerBundle,
  PI_AGENT_IMAGE_WASM_FILE,
  stagePiAgentServerBundleResource,
} from "./build/pi-agent-server-staging.ts";

const ROOT_DIR = join(import.meta.dir, "..");

const DIST_DIR = join(ROOT_DIR, "apps/electron/dist");
const ELECTRON_RESOURCES_DIR = join(ROOT_DIR, "apps/electron/resources");
const OUTPUT_FILE = join(DIST_DIR, "main.cjs");
const INTERCEPTOR_SOURCE = join(ROOT_DIR, "packages/shared/src/unified-network-interceptor.ts");
const INTERCEPTOR_OUTPUT = join(DIST_DIR, "interceptor.cjs");
const SESSION_TOOLS_CORE_DIR = join(ROOT_DIR, "packages/session-tools-core");
const PI_AGENT_SERVER_DIR = join(ROOT_DIR, "packages/pi-agent-server");
const PI_AGENT_SERVER_OUTPUT = join(PI_AGENT_SERVER_DIR, "dist/index.js");
const PI_AGENT_SERVER_RESOURCE_DIR = join(ELECTRON_RESOURCES_DIR, "pi-agent-server");
// POO-399: the photon image-library wasm staged next to the pi bundle (the
// patched fallback list in pi-coding-agent reads this directory at runtime).
const PI_AGENT_IMAGE_WASM_SOURCE = join(
  ROOT_DIR,
  "node_modules",
  "@silvia-odwyer",
  "photon-node",
  PI_AGENT_IMAGE_WASM_FILE,
);
const WA_WORKER_DIR = join(ROOT_DIR, "packages/messaging-whatsapp-worker");
const WA_WORKER_SOURCE = join(WA_WORKER_DIR, "src/worker.ts");
const WA_WORKER_OUTPUT = join(WA_WORKER_DIR, "dist/worker.cjs");
const DOCUMENT_TEXT_WORKER_SOURCE = join(
  ROOT_DIR,
  "packages/server-core/src/handlers/rpc/document-text-worker.ts",
);
const DOCUMENT_TEXT_WORKER_OUTPUT = join(DIST_DIR, "document-text-worker.cjs");
// POO-413 (PERF-M1): the bootstrap entry — enables the V8 compile cache, then
// requires main.cjs from the same directory. Built like the main process
// (electron external, everything else bundled) but WITHOUT any of the main
// bundle inside it: the require target stays dynamic, so the entry is tiny
// (≤ 8 KB, gated by assert-production-electron-output).
const ENTRY_SOURCE = join(ROOT_DIR, "apps/electron/src/main/entry.ts");
const ENTRY_OUTPUT = join(DIST_DIR, "entry.cjs");

// Load .env file if it exists
function loadEnvFile(): void {
  const envPath = join(ROOT_DIR, ".env");
  if (existsSync(envPath)) {
    const content = readFileSync(envPath, "utf-8");
    for (const line of content.split("\n")) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith("#")) {
        const eqIndex = trimmed.indexOf("=");
        if (eqIndex > 0) {
          const key = trimmed.slice(0, eqIndex).trim();
          let value = trimmed.slice(eqIndex + 1).trim();
          if ((value.startsWith('"') && value.endsWith('"')) ||
              (value.startsWith("'") && value.endsWith("'"))) {
            value = value.slice(1, -1);
          }
          process.env[key] = value;
        }
      }
    }
  }
}

// Get build-time defines for esbuild (OAuth, Sentry DSN, etc.)
// NOTE: Sentry source map upload is intentionally disabled for the main process.
// To enable in the future, add @sentry/esbuild-plugin. See apps/electron/CLAUDE.md.
// NOTE: Google OAuth credentials are NOT baked into the build - users provide their own
// via source config. See README_FOR_OSS.md for setup instructions.
function getBuildDefines(): string[] {
  const definedVars = [
    "SLACK_OAUTH_CLIENT_ID",
    "SLACK_OAUTH_CLIENT_SECRET",
    "MICROSOFT_OAUTH_CLIENT_ID",
    "MICROSOFT_OAUTH_CLIENT_SECRET",
    "SENTRY_ELECTRON_INGEST_URL",
    "SENTRY_ELECTRON_BUILD_NUMBER",
    "SENTRY_ELECTRON_GIT_SHA",
    "POLO_AI_DEV_RUNTIME",
  ];

  return definedVars.map((varName) => {
    const value = process.env[varName] || "";
    return `--define:process.env.${varName}="${value}"`;
  });
}

// Resolve a short git SHA for the build provenance defines, suffixed with
// `+dirty` when the working tree has uncommitted changes (same convention as
// build-wa-worker). SENTRY_ELECTRON_GIT_SHA is only read from the
// environment (the define list above); CI does not set it, so CI builds fall
// back to this checkout just like local ones do.
function resolveGitSha(cwd: string): string {
  try {
    const sha = execSync("git rev-parse --short HEAD", { cwd }).toString().trim();
    let dirty = false;
    try {
      const status = execSync("git status --porcelain", { cwd }).toString().trim();
      dirty = status.length > 0;
    } catch {
      // ignore — treat as clean
    }
    return dirty ? `${sha}+dirty` : sha;
  } catch {
    return "unknown";
  }
}

// Wait for file to stabilize (no size changes)
async function waitForFileStable(filePath: string, timeoutMs = 10000): Promise<boolean> {
  const startTime = Date.now();
  let lastSize = -1;
  let stableCount = 0;

  while (Date.now() - startTime < timeoutMs) {
    if (!existsSync(filePath)) {
      await Bun.sleep(100);
      continue;
    }

    const stats = statSync(filePath);
    if (stats.size === lastSize) {
      stableCount++;
      if (stableCount >= 3) {
        return true;
      }
    } else {
      stableCount = 0;
      lastSize = stats.size;
    }

    await Bun.sleep(100);
  }

  return false;
}

// Verify a JavaScript file is syntactically valid
async function verifyJsFile(filePath: string): Promise<{ valid: boolean; error?: string }> {
  if (!existsSync(filePath)) {
    return { valid: false, error: "File does not exist" };
  }

  const stats = statSync(filePath);
  if (stats.size === 0) {
    return { valid: false, error: "File is empty" };
  }

  const proc = spawn({
    cmd: ["node", "--check", filePath],
    stdout: "pipe",
    stderr: "pipe",
  });

  const stderr = await new Response(proc.stderr).text();
  const exitCode = await proc.exited;

  if (exitCode !== 0) {
    return { valid: false, error: stderr || "Syntax error" };
  }

  return { valid: true };
}

// Verify Session Tools Core package exists (raw TypeScript, bundled by consumers)
// No build step needed - it exports TypeScript directly like other packages
function verifySessionToolsCore(): void {
  console.log("🔍 Verifying Session Tools Core...");

  // Verify source exists
  const sourceFile = join(SESSION_TOOLS_CORE_DIR, "src/index.ts");
  if (!existsSync(sourceFile)) {
    console.error("❌ Session tools core source not found at", sourceFile);
    process.exit(1);
  }

  console.log("✅ Session tools core verified");
}

// Build the unified network interceptor (bundled CJS loaded via --require into Node-based SDK subprocesses)
async function buildInterceptor(): Promise<void> {
  console.log("🔌 Building unified network interceptor...");

  const proc = spawn({
    cmd: [
      "bun", "run", "esbuild",
      INTERCEPTOR_SOURCE,
      "--bundle",
      "--platform=node",
      "--format=cjs",
      `--outfile=${INTERCEPTOR_OUTPUT}`,
    ],
    cwd: ROOT_DIR,
    stdout: "inherit",
    stderr: "inherit",
  });

  const exitCode = await proc.exited;

  if (exitCode !== 0) {
    console.error("❌ Interceptor build failed with exit code", exitCode);
    process.exit(exitCode);
  }

  if (!existsSync(INTERCEPTOR_OUTPUT)) {
    console.error("❌ Interceptor output not found at", INTERCEPTOR_OUTPUT);
    process.exit(1);
  }

  console.log("✅ Interceptor built successfully");
}

// Build the Pi Agent Server (subprocess for Pi SDK sessions)
// Thin production wrapper around the testable core in
// scripts/build/pi-agent-server-staging.ts (shared node-target args;
// throws are translated into the packaging entry's failure policy).
// Optional: skips if package directory is missing (e.g., not synced to OSS).
async function buildPiAgentServer(): Promise<void> {
  if (!existsSync(join(PI_AGENT_SERVER_DIR, "src"))) {
    console.log("⏭️  Pi agent server skipped (package not found)");
    return;
  }

  console.log("🥧 Building Pi Agent Server...");

  try {
    await buildPiAgentServerBundle({
      sourceEntry: join(PI_AGENT_SERVER_DIR, "src/index.ts"),
      distDir: join(PI_AGENT_SERVER_DIR, "dist"),
      resourceDir: PI_AGENT_SERVER_RESOURCE_DIR,
      koffiSource: join(ROOT_DIR, "node_modules/koffi"),
      photonWasmSource: PI_AGENT_IMAGE_WASM_SOURCE,
    }, ROOT_DIR);
  } catch (error) {
    console.error("❌ Pi agent server build failed:", error instanceof Error ? error.message : error);
    process.exit(1);
  }

  console.log("✅ Pi agent server built successfully");
}

function stagePiAgentServerResource(): void {
  if (!existsSync(join(PI_AGENT_SERVER_DIR, "src"))) {
    console.log("⏭️  Pi agent server resource skipped (package not found)");
    return;
  }

  try {
    stagePiAgentServerBundleResource({
      sourceEntry: join(PI_AGENT_SERVER_DIR, "src/index.ts"),
      distDir: join(PI_AGENT_SERVER_DIR, "dist"),
      resourceDir: PI_AGENT_SERVER_RESOURCE_DIR,
      koffiSource: join(ROOT_DIR, "node_modules/koffi"),
      photonWasmSource: PI_AGENT_IMAGE_WASM_SOURCE,
    });
  } catch (error) {
    console.error("❌ Pi agent server staging failed:", error instanceof Error ? error.message : error);
    process.exit(1);
  }

  console.log("📦 Staged Pi Agent Server resource");
}

function stageSubprocessResources(): void {
  stagePiAgentServerResource();
}

// Build the WhatsApp worker (Baileys-backed subprocess spawned by WhatsAppAdapter)
async function buildWhatsAppWorker(): Promise<void> {
  if (!existsSync(WA_WORKER_SOURCE)) {
    console.log("⏭️  WhatsApp worker skipped (package not found)");
    return;
  }

  console.log("📨 Building WhatsApp worker...");

  const workerDistDir = join(WA_WORKER_DIR, "dist");
  if (!existsSync(workerDistDir)) {
    mkdirSync(workerDistDir, { recursive: true });
  }

  // Baileys is bundled INTO worker.cjs (not external) so the packaged app is
  // self-contained. Dynamic `import('@whiskeysockets/baileys')` is resolved
  // at bundle time because the specifier is a literal.
  const proc = spawn({
    cmd: [
      "bun", "run", "esbuild",
      WA_WORKER_SOURCE,
      "--bundle",
      "--platform=node",
      "--format=cjs",
      "--target=node20",
      `--outfile=${WA_WORKER_OUTPUT}`,
      "--external:electron",
      // Baileys' runtime-optional features — wrapped in try/catch at the
      // call site and not used by Polo AI (we send text + documents, no
      // link previews, no inline image processing, no terminal QR).
      "--external:link-preview-js",
      "--external:qrcode-terminal",
      "--external:jimp",
    ],
    cwd: ROOT_DIR,
    stdout: "inherit",
    stderr: "inherit",
  });

  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    console.error("❌ WhatsApp worker build failed with exit code", exitCode);
    process.exit(exitCode);
  }

  if (!existsSync(WA_WORKER_OUTPUT)) {
    console.error("❌ WhatsApp worker output not found at", WA_WORKER_OUTPUT);
    process.exit(1);
  }

  console.log("✅ WhatsApp worker built successfully");
}

// Build the document-text conversion worker (POO-318) — a worker_threads
// entry bundled as its OWN chunk next to main.cjs. The extract-document-text
// handler resolves it via `__dirname` at runtime (identical in dev and
// packaged builds) and REFUSES to convert in-process when it is missing, so
// a build without this chunk is a broken build — hence the existence +
// syntax verification below.
async function buildDocumentTextWorker(): Promise<void> {
  if (!existsSync(DOCUMENT_TEXT_WORKER_SOURCE)) {
    console.error("❌ Document-text worker source not found at", DOCUMENT_TEXT_WORKER_SOURCE);
    process.exit(1);
  }

  console.log("📄 Building document-text worker...");

  // markitdown-js is bundled IN (it is the only dependency of the worker
  // entry), and the worker chunk is the ONLY place it lives: since POO-413
  // the STORE_ATTACHMENT office conversion runs through this worker too, and
  // the main bundle deliberately carries none of the ~17 MB library chain
  // (the in-thread fallback in files.ts requires the module through a
  // runtime VARIABLE, so esbuild cannot resolve it back into main.cjs; the
  // production gates in scripts/assert-production-electron-output.ts pin
  // both directions). No electron/koffi externals needed — the worker
  // touches neither.
  const proc = spawn({
    cmd: [
      "bun", "run", "esbuild",
      DOCUMENT_TEXT_WORKER_SOURCE,
      "--bundle",
      "--platform=node",
      "--format=cjs",
      "--target=node20",
      `--outfile=${DOCUMENT_TEXT_WORKER_OUTPUT}`,
    ],
    cwd: ROOT_DIR,
    stdout: "inherit",
    stderr: "inherit",
  });

  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    console.error("❌ Document-text worker build failed with exit code", exitCode);
    process.exit(exitCode);
  }

  const verification = await verifyJsFile(DOCUMENT_TEXT_WORKER_OUTPUT);
  if (!verification.valid) {
    console.error("❌ Document-text worker chunk verification failed:", verification.error);
    process.exit(1);
  }

  console.log("✅ Document-text worker built successfully");
}

// Build the bootstrap entry (POO-413 PERF-M1) — a separate CJS chunk next to
// main.cjs. Electron's `main` (both dev `package.json` and the packaged
// `extraMetadata.main`) points at it; it turns on the compile cache and then
// requires main.cjs from its own directory. Existence + syntax verified like
// the worker chunk: an app whose entry is missing or broken cannot start.
async function buildEntry(): Promise<void> {
  if (!existsSync(ENTRY_SOURCE)) {
    console.error("❌ Bootstrap entry source not found at", ENTRY_SOURCE);
    process.exit(1);
  }

  console.log("🚪 Building bootstrap entry...");

  const proc = spawn({
    cmd: [
      "bun", "run", "esbuild",
      "apps/electron/src/main/entry.ts",
      "--bundle",
      "--platform=node",
      "--format=cjs",
      "--external:electron",
      `--outfile=${ENTRY_OUTPUT}`,
    ],
    cwd: ROOT_DIR,
    stdout: "inherit",
    stderr: "inherit",
  });

  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    console.error("❌ Bootstrap entry build failed with exit code", exitCode);
    process.exit(exitCode);
  }

  const verification = await verifyJsFile(ENTRY_OUTPUT);
  if (!verification.valid) {
    console.error("❌ Bootstrap entry verification failed:", verification.error);
    process.exit(1);
  }

  console.log("✅ Bootstrap entry built successfully");
}

async function main(): Promise<void> {
  loadEnvFile();

  // POO-222 K4: the build number comes from CI (SENTRY_ELECTRON_BUILD_NUMBER,
  // passed by electron-artifact-full.yml as the workflow run number); the git
  // sha falls back to this checkout for manual builds. Both are baked into the
  // main bundle and surface in the app_start diagnostic record and the
  // diagnostics page build line.
  process.env.SENTRY_ELECTRON_GIT_SHA ||= resolveGitSha(ROOT_DIR);

  // Ensure dist directory exists
  if (!existsSync(DIST_DIR)) {
    mkdirSync(DIST_DIR, { recursive: true });
  }

  // Verify session tools core exists (shared utilities for session-scoped tools)
  verifySessionToolsCore();

  // Build Pi agent server (subprocess for Pi SDK sessions)
  await buildPiAgentServer();

  // Stage subprocess bundles into apps/electron/resources so electron-builder
  // includes them in packaged apps.
  stageSubprocessResources();

  // Build unified network interceptor (CJS bundle for Node.js --require)
  await buildInterceptor();

  // Build WhatsApp worker (Baileys subprocess — optional package)
  await buildWhatsAppWorker();

  // Build the document-text worker chunk (POO-318, next to main.cjs)
  await buildDocumentTextWorker();

  // Build the bootstrap entry (POO-413 PERF-M1, next to main.cjs)
  await buildEntry();

  const buildDefines = getBuildDefines();

  console.log("🔨 Building main process...");

  const proc = spawn({
    cmd: [
      "bun", "run", "esbuild",
      "apps/electron/src/main/index.ts",
      "--bundle",
      "--platform=node",
      "--format=cjs",
      "--outfile=apps/electron/dist/main.cjs",
      "--external:electron",
      "--external:koffi",
      // Replace grammY's bundled polyfills (node-fetch@2 + abort-controller@3)
      // with native Node globals. esbuild otherwise renames the polyfill's
      // `class AbortSignal` to `_AbortSignal` to dodge collision with the
      // global, which then breaks node-fetch@2's `constructor.name` check and
      // fails every Telegram API call with a TypeError.
      "--alias:node-fetch=./apps/electron/src/main/shims/node-fetch.cjs",
      "--alias:abort-controller=./apps/electron/src/main/shims/abort-controller.cjs",
      ...buildDefines,
    ],
    cwd: ROOT_DIR,
    stdout: "inherit",
    stderr: "inherit",
  });

  const exitCode = await proc.exited;

  if (exitCode !== 0) {
    console.error("❌ esbuild failed with exit code", exitCode);
    process.exit(exitCode);
  }

  // Wait for file to stabilize
  console.log("⏳ Waiting for file to stabilize...");
  const stable = await waitForFileStable(OUTPUT_FILE);

  if (!stable) {
    console.error("❌ Output file did not stabilize");
    process.exit(1);
  }

  // Verify the output
  console.log("🔍 Verifying build output...");
  const verification = await verifyJsFile(OUTPUT_FILE);

  if (!verification.valid) {
    console.error("❌ Build verification failed:", verification.error);
    process.exit(1);
  }

  console.log("✅ Build complete and verified");
  process.exit(0);
}

main();

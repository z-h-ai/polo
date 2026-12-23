/**
 * Cross-platform electron dev script
 * Replaces platform-specific npm scripts with a unified TypeScript solution
 */

import { spawn, type Subprocess } from "bun";
import { existsSync, rmSync, cpSync, readFileSync, statSync, mkdirSync } from "fs";
import { join, basename } from "path";
import * as esbuild from "esbuild";
import { downloadDwsCli, downloadLarkCli, downloadUv, type Platform, type Arch } from "./build/common";

import { piAgentServerBuildArgs } from "./build/pi-build-args.ts";

const ROOT_DIR = join(import.meta.dir, "..");
const ELECTRON_DIR = join(ROOT_DIR, "apps/electron");
const DIST_DIR = join(ELECTRON_DIR, "dist");

// Replace grammY's bundled polyfills (node-fetch@2 + abort-controller@3) with
// native Node globals. esbuild otherwise renames the polyfill's `class
// AbortSignal` to `_AbortSignal` to dodge collision with the global, which
// breaks node-fetch@2's `constructor.name === 'AbortSignal'` check and fails
// every Telegram API call with a TypeError. Kept in sync with
// `apps/electron/package.json` build:main and `scripts/electron-build-main.ts`.
const MAIN_PROCESS_ALIAS: Record<string, string> = {
  "node-fetch": join(ROOT_DIR, "apps/electron/src/main/shims/node-fetch.cjs"),
  "abort-controller": join(ROOT_DIR, "apps/electron/src/main/shims/abort-controller.cjs"),
};

// Pi agent server path (subprocess for Pi SDK sessions)
const PI_AGENT_SERVER_DIR = join(ROOT_DIR, "packages/pi-agent-server");
const PI_AGENT_SERVER_OUTPUT = join(PI_AGENT_SERVER_DIR, "dist/index.js");

// Platform-specific binary paths (bun creates .exe on Windows, no extension on Unix)
const IS_WINDOWS = process.platform === "win32";
const BIN_EXT = IS_WINDOWS ? ".exe" : "";
const VITE_BIN = join(ROOT_DIR, `node_modules/.bin/vite${BIN_EXT}`);
const ELECTRON_BIN = join(ROOT_DIR, `node_modules/.bin/electron${BIN_EXT}`);

function resolveBuildPlatform(): Platform {
  if (process.platform === "darwin") return "darwin";
  if (process.platform === "win32") return "win32";
  if (process.platform === "linux") return "linux";
  throw new Error(`Unsupported platform for uv bootstrap: ${process.platform}`);
}

function resolveBuildArch(): Arch {
  if (process.arch === "arm64") return "arm64";
  if (process.arch === "x64") return "x64";
  throw new Error(`Unsupported architecture for uv bootstrap: ${process.arch}`);
}

async function ensureBundledUvForCurrentPlatform(): Promise<void> {
  const platform = resolveBuildPlatform();
  const arch = resolveBuildArch();
  const platformKey = `${platform}-${arch}`;
  const uvBinary = platform === "win32" ? "uv.exe" : "uv";
  const uvPath = join(ELECTRON_DIR, "resources", "bin", platformKey, uvBinary);

  if (existsSync(uvPath)) {
    console.log(`✅ Bundled uv present: ${uvPath}`);
    return;
  }

  console.log(`⬇️  Bundled uv missing, bootstrapping ${platformKey}...`);
  await downloadUv({
    platform,
    arch,
    upload: false,
    uploadLatest: false,
    uploadScript: false,
    rootDir: ROOT_DIR,
    electronDir: ELECTRON_DIR,
  });
}

// POO-486 U2: the Feishu connector spawns the BUNDLED lark-cli — dev boots the
// same pinned binary the packaged app ships (self-contained, ~47MB, cached).
async function ensureBundledLarkCliForCurrentPlatform(): Promise<void> {
  const platform = resolveBuildPlatform();
  const arch = resolveBuildArch();
  const platformKey = `${platform}-${arch}`;
  const cliBinary = platform === "win32" ? "lark-cli.exe" : "lark-cli";
  const cliPath = join(ELECTRON_DIR, "resources", "bin", platformKey, cliBinary);

  if (existsSync(cliPath)) {
    console.log(`✅ Bundled lark-cli present: ${cliPath}`);
    return;
  }

  console.log(`⬇️  Bundled lark-cli missing, bootstrapping ${platformKey}...`);
  await downloadLarkCli({
    platform,
    arch,
    upload: false,
    uploadLatest: false,
    uploadScript: false,
    rootDir: ROOT_DIR,
    electronDir: ELECTRON_DIR,
  });
}

// POO-486 U3: the DingTalk connector spawns the BUNDLED dws CLI — dev boots
// the same pinned binary the packaged app ships (npm tarball carries every
// platform archive; ~20MB per platform, cached).
async function ensureBundledDwsCliForCurrentPlatform(): Promise<void> {
  const platform = resolveBuildPlatform();
  const arch = resolveBuildArch();
  const platformKey = `${platform}-${arch}`;
  const cliBinary = platform === "win32" ? "dws.exe" : "dws";
  const cliPath = join(ELECTRON_DIR, "resources", "bin", platformKey, cliBinary);

  if (existsSync(cliPath)) {
    console.log(`✅ Bundled dws present: ${cliPath}`);
    return;
  }

  console.log(`⬇️  Bundled dws missing, bootstrapping ${platformKey}...`);
  await downloadDwsCli({
    platform,
    arch,
    upload: false,
    uploadLatest: false,
    uploadScript: false,
    rootDir: ROOT_DIR,
    electronDir: ELECTRON_DIR,
  });
}

// Multi-instance detection (matches detect-instance.sh logic)
// Detects instance number from folder name suffix (e.g., polo-ai-1 → instance 1)
function detectInstance(): void {
  // Don't override if already set (e.g., by sourcing detect-instance.sh first)
  if (process.env.POLO_AI_VITE_PORT) return;

  const folderName = basename(ROOT_DIR);
  const match = folderName.match(/-(\d+)$/);

  if (match) {
    const instanceNum = match[1];
    process.env.POLO_AI_INSTANCE_NUMBER = instanceNum;
    process.env.POLO_AI_VITE_PORT = `${instanceNum}173`;
    process.env.POLO_AI_APP_NAME = `Polo AI [${instanceNum}]`;
    process.env.POLO_AI_CONFIG_DIR = join(process.env.HOME || "", `.polo-ai-${instanceNum}`);
    process.env.POLO_AI_DEEPLINK_SCHEME = `poloai${instanceNum}`;
    console.log(`🔢 Instance ${instanceNum} detected: port=${process.env.POLO_AI_VITE_PORT}, config=${process.env.POLO_AI_CONFIG_DIR}`);
  }
}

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
          // Remove surrounding quotes if present
          if ((value.startsWith('"') && value.endsWith('"')) ||
              (value.startsWith("'") && value.endsWith("'"))) {
            value = value.slice(1, -1);
          }
          process.env[key] = value;
        }
      }
    }
    console.log("📄 Loaded .env file");
  }
}

// Kill any process using the specified port
async function killProcessOnPort(port: string): Promise<void> {
  const isWindows = process.platform === "win32";

  try {
    if (isWindows) {
      // Windows: use netstat to find PID, then taskkill
      const netstat = spawn({
        cmd: ["cmd", "/c", `netstat -ano | findstr :${port}`],
        stdout: "pipe",
        stderr: "pipe",
      });
      const output = await new Response(netstat.stdout).text();
      await netstat.exited;

      // Parse PIDs from netstat output (last column)
      const pids = new Set<string>();
      for (const line of output.split("\n")) {
        const parts = line.trim().split(/\s+/);
        if (parts.length >= 5) {
          const pid = parts[parts.length - 1];
          if (pid && /^\d+$/.test(pid) && pid !== "0") {
            pids.add(pid);
          }
        }
      }

      // Kill each PID
      for (const pid of pids) {
        const kill = spawn({
          cmd: ["taskkill", "/PID", pid, "/F"],
          stdout: "pipe",
          stderr: "pipe",
        });
        await kill.exited;
      }

      if (pids.size > 0) {
        console.log(`🔪 Killed ${pids.size} process(es) on port ${port}`);
      }
    } else {
      // Mac/Linux: use lsof and kill
      const lsof = spawn({
        cmd: ["sh", "-c", `lsof -ti:${port} | xargs kill -9 2>/dev/null || true`],
        stdout: "pipe",
        stderr: "pipe",
      });
      const output = await new Response(lsof.stdout).text();
      await lsof.exited;

      if (output.trim()) {
        console.log(`🔪 Killed process(es) on port ${port}`);
      }
    }
  } catch {
    // Ignore errors - port may not be in use
  }
}

// Clean Vite cache directory
function cleanViteCache(): void {
  const viteCacheDir = join(ELECTRON_DIR, "node_modules/.vite");
  if (existsSync(viteCacheDir)) {
    rmSync(viteCacheDir, { recursive: true, force: true });
    console.log("🧹 Cleaned Vite cache");
  }
}

// Copy resources to dist
function copyResources(): void {
  const srcDir = join(ELECTRON_DIR, "resources");
  const destDir = join(ELECTRON_DIR, "dist/resources");
  if (existsSync(srcDir)) {
    cpSync(srcDir, destDir, { recursive: true, force: true });
    console.log("📦 Copied resources to dist");
  }
}

// Build the WhatsApp worker bundle (dist/worker.cjs). Runs the canonical
// `scripts/build-wa-worker.ts` as a subprocess so the dev path stays in
// sync with the packaged/CI build. Cheap (~70ms) so we always rebuild.
async function buildWaWorker(): Promise<void> {
  console.log("📨 Building WhatsApp worker...");
  const proc = spawn({
    cmd: ["bun", "run", "scripts/build-wa-worker.ts"],
    cwd: ROOT_DIR,
    stdout: "inherit",
    stderr: "inherit",
  });
  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    console.error("❌ WhatsApp worker build failed");
    process.exit(1);
  }
}

// POO-486 U4: the WeChat (ClawBot/iLink) worker — same dev-sync policy as
// the WhatsApp worker above.
async function buildWechatWorker(): Promise<void> {
  console.log("📨 Building WeChat worker...");
  const proc = spawn({
    cmd: ["bun", "run", "scripts/build-wechat-worker.ts"],
    cwd: ROOT_DIR,
    stdout: "inherit",
    stderr: "inherit",
  });
  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    console.error("❌ WeChat worker build failed");
    process.exit(1);
  }
}

// Dev orchestration for the Pi agent server subprocess bundle (one-time, no
// watch needed). Wraps the leaf builder below and owns the failure policy: a
// failed bundle build must STOP the dev entry instead of booting Electron
// against a missing or stale artifact.
async function ensurePiAgentServerBuiltForDev(): Promise<void> {
  console.log("🌉 Building Pi agent server...");

  // Ensure dist directory exists
  const piDistDir = join(PI_AGENT_SERVER_DIR, "dist");
  if (!existsSync(piDistDir)) mkdirSync(piDistDir, { recursive: true });

  // Build Pi agent server with bun (not esbuild) because its Pi SDK deps are ESM-only.
  // esbuild with packages:external leaves them as require() calls which fail at runtime.
  // Optional: skip if package directory is missing (e.g., not synced to OSS).
  if (existsSync(join(PI_AGENT_SERVER_DIR, "src"))) {
    const piResult = await buildPiAgentServer();
    if (!piResult.success) {
      console.error("❌ Pi agent server build failed:", piResult.error);
      process.exit(1);
    }
    console.log("✅ Pi agent server built");
  } else {
    console.log("⏭️  Pi agent server skipped (package not found)");
  }
}

// Get OAuth defines for esbuild API
function getOAuthDefines(): Record<string, string> {
  const oauthVars = [
    "GOOGLE_OAUTH_CLIENT_ID",
    "GOOGLE_OAUTH_CLIENT_SECRET",
    "SLACK_OAUTH_CLIENT_ID",
    "SLACK_OAUTH_CLIENT_SECRET",
    "MICROSOFT_OAUTH_CLIENT_ID",
    "MICROSOFT_OAUTH_CLIENT_SECRET",
  ];

  const defines: Record<string, string> = {};
  for (const varName of oauthVars) {
    const value = process.env[varName] || "";
    defines[`process.env.${varName}`] = JSON.stringify(value);
  }
  return defines;
}

// Get environment variables for electron process
function getElectronEnv(): Record<string, string> {
  const vitePort = process.env.POLO_AI_VITE_PORT || "5173";

  return {
    ...process.env as Record<string, string>,
    VITE_DEV_SERVER_URL: `http://localhost:${vitePort}`,
    POLO_AI_CONFIG_DIR: process.env.POLO_AI_CONFIG_DIR || "",
    POLO_AI_APP_NAME: process.env.POLO_AI_APP_NAME || "Polo AI",
    POLO_AI_DEEPLINK_SCHEME: process.env.POLO_AI_DEEPLINK_SCHEME || "poloai",
    POLO_AI_INSTANCE_NUMBER: process.env.POLO_AI_INSTANCE_NUMBER || "",
  };
}

// Run a one-shot esbuild using the JavaScript API
async function runEsbuild(
  entryPoint: string,
  outfile: string,
  defines: Record<string, string> = {},
  options: { packagesExternal?: boolean; alias?: Record<string, string>; target?: string } = {}
): Promise<{ success: boolean; error?: string }> {
  try {
    await esbuild.build({
      entryPoints: [join(ROOT_DIR, entryPoint)],
      bundle: true,
      platform: "node",
      format: "cjs",
      outfile: join(ROOT_DIR, outfile),
      external: ["electron", "koffi"],
      ...(options.packagesExternal ? { packages: "external" as const } : {}),
      ...(options.alias ? { alias: options.alias } : {}),
      ...(options.target ? { target: options.target } : {}),
      define: defines,
      logLevel: "warning",
    });
    return { success: true };
  } catch (err) {
    return { success: false, error: String(err) };
  }
}

// Build the Pi agent server bundle through the SHARED production build
// arguments (scripts/build/pi-build-args.ts) — node-target ESM: the
// production host is a Node 22 subprocess (ELECTRON_RUN_AS_NODE), and a
// bun-targeted bundle crashes there on `import.meta.require`.
async function buildPiAgentServer(): Promise<{ success: boolean; error?: string }> {
  try {
    const proc = spawn({
      cmd: [process.execPath, ...piAgentServerBuildArgs("src/index.ts", "dist")],
      cwd: PI_AGENT_SERVER_DIR,
      stdout: "pipe",
      stderr: "pipe",
    });
    const stderr = await new Response(proc.stderr).text();
    const exitCode = await proc.exited;
    if (exitCode !== 0) {
      return { success: false, error: stderr };
    }
    return { success: true };
  } catch (err) {
    return { success: false, error: String(err) };
  }
}

// Verify a built JavaScript bundle is parseable. `node --check` performs
// syntax-only validation — it does NOT execute module-level code or resolve
// `require()`, so Electron-specific top-level requires (e.g. @sentry/electron)
// are safe. This catches truncated writes, FS corruption, and edge cases that
// esbuild's build-success signal doesn't cover.
async function verifyJsFile(filePath: string): Promise<{ valid: boolean; error?: string }> {
  if (!existsSync(filePath)) {
    return { valid: false, error: "File does not exist" };
  }

  const stats = statSync(filePath);
  if (stats.size === 0) {
    return { valid: false, error: "File is empty" };
  }

  try {
    const proc = spawn({
      cmd: ["node", "--check", filePath],
      stdout: "pipe",
      stderr: "pipe",
    });
    const stderr = await new Response(proc.stderr).text();
    const exitCode = await proc.exited;
    if (exitCode !== 0) {
      return { valid: false, error: stderr.trim() || `node --check exited ${exitCode}` };
    }
    return { valid: true };
  } catch (err) {
    return { valid: false, error: String(err) };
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
      // File size unchanged for 3 checks (300ms) - consider it stable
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

async function main(): Promise<void> {
  console.log("🚀 Starting Electron dev environment...\n");

  // Setup
  detectInstance();
  loadEnvFile();
  cleanViteCache();

  // Ensure dist directory exists
  if (!existsSync(DIST_DIR)) {
    mkdirSync(DIST_DIR, { recursive: true });
  }

  await ensureBundledUvForCurrentPlatform();

  await ensureBundledLarkCliForCurrentPlatform();

  await ensureBundledDwsCliForCurrentPlatform();

  copyResources();

  // Build the Pi agent server subprocess bundle
  await ensurePiAgentServerBuiltForDev();

  // Build WhatsApp worker bundle so the adapter can spawn it on demand
  await buildWaWorker();

  // Build WeChat worker bundle so the adapter can spawn it on demand (U4)
  await buildWechatWorker();

  const vitePort = process.env.POLO_AI_VITE_PORT || "5173";
  const oauthDefines = getOAuthDefines();

  // Kill any existing process on the Vite port
  await killProcessOnPort(vitePort);

  // =========================================================
  // PHASE 1: Initial build (one-shot, wait for completion)
  // =========================================================
  console.log("🔨 Building main process...");

  const mainCjsPath = join(DIST_DIR, "main.cjs");
  const preloadCjsPath = join(DIST_DIR, "bootstrap-preload.cjs");
  const toolbarPreloadCjsPath = join(DIST_DIR, "browser-toolbar-preload.cjs");
  const overlayPreloadCjsPath = join(DIST_DIR, "browser-overlay-preload.cjs");
  const fileTabPreloadCjsPath = join(DIST_DIR, "browser-file-tab-preload.cjs");

  // Remove old build files to ensure fresh build
  if (existsSync(mainCjsPath)) rmSync(mainCjsPath);
  if (existsSync(preloadCjsPath)) rmSync(preloadCjsPath);
  if (existsSync(toolbarPreloadCjsPath)) rmSync(toolbarPreloadCjsPath);
  if (existsSync(overlayPreloadCjsPath)) rmSync(overlayPreloadCjsPath);
  if (existsSync(fileTabPreloadCjsPath)) rmSync(fileTabPreloadCjsPath);

  // Build main and preload entries in parallel
  const [mainResult, preloadResult, toolbarPreloadResult, sdkPreloadResult, overlayPreloadResult, fileTabPreloadResult] = await Promise.all([
    runEsbuild(
      "apps/electron/src/main/index.ts",
      "apps/electron/dist/main.cjs",
      oauthDefines,
      { alias: MAIN_PROCESS_ALIAS }
    ),
    runEsbuild(
      "apps/electron/src/preload/bootstrap.ts",
      "apps/electron/dist/bootstrap-preload.cjs"
    ),
    runEsbuild(
      "apps/electron/src/preload/browser-toolbar.ts",
      "apps/electron/dist/browser-toolbar-preload.cjs"
    ),
    runEsbuild("apps/electron/src/preload/app-sdk.ts", "apps/electron/dist/app-sdk-preload.cjs"),
    runEsbuild(
      "apps/electron/src/preload/browser-overlay.ts",
      "apps/electron/dist/browser-overlay-preload.cjs"
    ),
    runEsbuild(
      "apps/electron/src/preload/browser-file-tab.ts",
      "apps/electron/dist/browser-file-tab-preload.cjs"
    ),
  ]);

  if (!mainResult.success) {
    console.error("❌ Main process build failed:", mainResult.error);
    process.exit(1);
  }

  if (!sdkPreloadResult.success) throw new Error(sdkPreloadResult.error || "SDK preload build failed");
  if (!preloadResult.success) {
    console.error("❌ Preload build failed:", preloadResult.error);
    process.exit(1);
  }

  if (!toolbarPreloadResult.success) {
    console.error("❌ Browser toolbar preload build failed:", toolbarPreloadResult.error);
    process.exit(1);
  }

  if (!overlayPreloadResult.success) {
    console.error("❌ Browser overlay preload build failed:", overlayPreloadResult.error);
    process.exit(1);
  }

  if (!fileTabPreloadResult.success) {
    console.error("❌ Browser file-tab preload build failed:", fileTabPreloadResult.error);
    process.exit(1);
  }

  // POO-318: the document-text conversion worker builds as its OWN chunk next
  // to main.cjs — the extract-document-text handler resolves it via __dirname
  // and refuses to convert in-process when it is missing, so dev needs it
  // just like production.
  const documentTextWorkerCjsPath = join(DIST_DIR, "document-text-worker.cjs");
  if (existsSync(documentTextWorkerCjsPath)) rmSync(documentTextWorkerCjsPath);
  const documentTextWorkerResult = await runEsbuild(
    "packages/server-core/src/handlers/rpc/document-text-worker.ts",
    "apps/electron/dist/document-text-worker.cjs",
    // Same esbuild target as the production worker build
    // (scripts/electron-build-main.ts) so the dev and packaged chunks agree.
    undefined,
    { target: "node20" },
  );
  if (!documentTextWorkerResult.success) {
    console.error("❌ Document-text worker build failed:", documentTextWorkerResult.error);
    process.exit(1);
  }
  if (!(await verifyJsFile(documentTextWorkerCjsPath)).valid) {
    console.error("❌ document-text-worker.cjs is invalid");
    process.exit(1);
  }

  // POO-413 (PERF-M1): the bootstrap entry builds as its own chunk next to
  // main.cjs — it is what Electron actually loads (package.json `main`), and
  // it requires main.cjs from its own directory after enabling the compile
  // cache. Dev needs it just like production.
  const entryCjsPath = join(DIST_DIR, "entry.cjs");
  if (existsSync(entryCjsPath)) rmSync(entryCjsPath);
  const entryResult = await runEsbuild(
    "apps/electron/src/main/entry.ts",
    "apps/electron/dist/entry.cjs",
  );
  if (!entryResult.success) {
    console.error("❌ Bootstrap entry build failed:", entryResult.error);
    process.exit(1);
  }
  if (!(await verifyJsFile(entryCjsPath)).valid) {
    console.error("❌ entry.cjs is invalid");
    process.exit(1);
  }

  // Wait for files to stabilize (filesystem flush)
  console.log("⏳ Waiting for build files to stabilize...");
  const [mainStable, preloadStable, toolbarPreloadStable, overlayPreloadStable, fileTabPreloadStable] = await Promise.all([
    waitForFileStable(mainCjsPath),
    waitForFileStable(preloadCjsPath),
    waitForFileStable(toolbarPreloadCjsPath),
    waitForFileStable(overlayPreloadCjsPath),
    waitForFileStable(fileTabPreloadCjsPath),
  ]);

  if (!mainStable || !preloadStable || !toolbarPreloadStable || !overlayPreloadStable || !fileTabPreloadStable) {
    console.error("❌ Build files did not stabilize");
    process.exit(1);
  }

  // Verify the built files are valid JavaScript
  console.log("🔍 Verifying build output...");
  const [mainValid, preloadValid, toolbarPreloadValid, overlayPreloadValid, fileTabPreloadValid] = await Promise.all([
    verifyJsFile(mainCjsPath),
    verifyJsFile(preloadCjsPath),
    verifyJsFile(toolbarPreloadCjsPath),
    verifyJsFile(overlayPreloadCjsPath),
    verifyJsFile(fileTabPreloadCjsPath),
  ]);

  if (!mainValid.valid) {
    console.error("❌ main.cjs is invalid:", mainValid.error);
    process.exit(1);
  }

  if (!preloadValid.valid) {
    console.error("❌ bootstrap-preload.cjs is invalid:", preloadValid.error);
    process.exit(1);
  }

  if (!toolbarPreloadValid.valid) {
    console.error("❌ browser-toolbar-preload.cjs is invalid:", toolbarPreloadValid.error);
    process.exit(1);
  }

  if (!overlayPreloadValid.valid) {
    console.error("❌ browser-overlay-preload.cjs is invalid:", overlayPreloadValid.error);
    process.exit(1);
  }

  if (!fileTabPreloadValid.valid) {
    console.error("❌ browser-file-tab-preload.cjs is invalid:", fileTabPreloadValid.error);
    process.exit(1);
  }

  console.log("✅ Initial build complete and verified\n");

  // =========================================================
  // PHASE 2: Start dev servers with watch mode
  // =========================================================
  console.log("📡 Starting dev servers...\n");

  const processes: Subprocess[] = [];
  const esbuildContexts: esbuild.BuildContext[] = [];

  // 1. Vite dev server (strictPort ensures we don't silently switch ports)
  const viteProc = spawn({
    cmd: [VITE_BIN, "dev", "--config", "apps/electron/vite.config.ts", "--port", vitePort, "--strictPort"],
    cwd: ROOT_DIR,
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
    env: process.env as Record<string, string>,
  });
  processes.push(viteProc);

  // 2. Main process watcher (using esbuild watch API)
  const mainContext = await esbuild.context({
    entryPoints: [join(ROOT_DIR, "apps/electron/src/main/index.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile: join(ROOT_DIR, "apps/electron/dist/main.cjs"),
    external: ["electron", "koffi"],
    alias: MAIN_PROCESS_ALIAS,
    define: oauthDefines,
    logLevel: "info",
  });
  await mainContext.watch();
  esbuildContexts.push(mainContext);
  console.log("👀 Watching main process...");

  // 2b. Document-text worker watcher (POO-318) — separate chunk, separate
  // watcher so a worker-source change never rebuilds the whole main bundle.
  // Same esbuild target as the production worker build
  // (scripts/electron-build-main.ts) so the dev and packaged chunks agree.
  const documentTextWorkerContext = await esbuild.context({
    entryPoints: [join(ROOT_DIR, "packages/server-core/src/handlers/rpc/document-text-worker.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node20",
    outfile: join(ROOT_DIR, "apps/electron/dist/document-text-worker.cjs"),
    logLevel: "info",
  });
  await documentTextWorkerContext.watch();
  esbuildContexts.push(documentTextWorkerContext);
  console.log("👀 Watching document-text worker...");

  // 2c. Bootstrap-entry watcher (POO-413) — separate chunk, separate watcher:
  // an entry-source change rebuilds only the tiny bootstrap, never the whole
  // main bundle.
  const entryContext = await esbuild.context({
    entryPoints: [join(ROOT_DIR, "apps/electron/src/main/entry.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile: join(ROOT_DIR, "apps/electron/dist/entry.cjs"),
    external: ["electron"],
    logLevel: "info",
  });
  await entryContext.watch();
  esbuildContexts.push(entryContext);
  console.log("👀 Watching bootstrap entry...");

  // 3. Preload watcher (using esbuild watch API)
  const preloadContext = await esbuild.context({
    entryPoints: [join(ROOT_DIR, "apps/electron/src/preload/bootstrap.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile: join(ROOT_DIR, "apps/electron/dist/bootstrap-preload.cjs"),
    external: ["electron"],
    logLevel: "info",
  });
  await preloadContext.watch();
  esbuildContexts.push(preloadContext);
  console.log("👀 Watching preload...");

  const sdkPreloadContext = await esbuild.context({
    entryPoints: [join(ROOT_DIR, "apps/electron/src/preload/app-sdk.ts")], bundle: true, platform: "node", format: "cjs",
    outfile: join(DIST_DIR, "app-sdk-preload.cjs"), external: ["electron"],
  });
  await sdkPreloadContext.watch();
  esbuildContexts.push(sdkPreloadContext);

  // 4. Browser toolbar preload watcher (dedicated browser window bridge)
  const toolbarPreloadContext = await esbuild.context({
    entryPoints: [join(ROOT_DIR, "apps/electron/src/preload/browser-toolbar.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile: join(ROOT_DIR, "apps/electron/dist/browser-toolbar-preload.cjs"),
    external: ["electron"],
    logLevel: "info",
  });
  await toolbarPreloadContext.watch();
  esbuildContexts.push(toolbarPreloadContext);
  console.log("👀 Watching browser toolbar preload...");

  // 4b. Browser overlay preload watcher (agent capsule bridge, POO-265 U3b)
  const overlayPreloadContext = await esbuild.context({
    entryPoints: [join(ROOT_DIR, "apps/electron/src/preload/browser-overlay.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile: join(ROOT_DIR, "apps/electron/dist/browser-overlay-preload.cjs"),
    external: ["electron"],
    logLevel: "info",
  });
  await overlayPreloadContext.watch();
  esbuildContexts.push(overlayPreloadContext);
  console.log("👀 Watching browser overlay preload...");

  // 4c. Browser file-tab preload watcher (trusted-click bridge, POO-265 U8)
  const fileTabPreloadContext = await esbuild.context({
    entryPoints: [join(ROOT_DIR, "apps/electron/src/preload/browser-file-tab.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile: join(ROOT_DIR, "apps/electron/dist/browser-file-tab-preload.cjs"),
    external: ["electron"],
    logLevel: "info",
  });
  await fileTabPreloadContext.watch();
  esbuildContexts.push(fileTabPreloadContext);
  console.log("👀 Watching browser file-tab preload...");

  // 5. Start Electron (build already verified)
  console.log("🚀 Starting Electron...\n");

  // ELECTRON_EXTRA_ARGS: space-separated extra Chromium/Electron switches for
  // local driving (e.g. --remote-debugging-port=9222). Never forwarded in
  // packaged builds; dev orchestration only.
  const electronExtraArgs = (process.env.ELECTRON_EXTRA_ARGS || "").split(" ").filter(Boolean);
  const electronProc = spawn({
    cmd: [ELECTRON_BIN, "apps/electron", ...electronExtraArgs],
    cwd: ROOT_DIR,
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
    env: getElectronEnv(),
  });
  processes.push(electronProc);

  // Handle cleanup on exit
  const cleanup = async () => {
    console.log("\n🛑 Shutting down...");
    // Dispose esbuild contexts
    for (const ctx of esbuildContexts) {
      try {
        await ctx.dispose();
      } catch {
        // Context may already be disposed
      }
    }
    // Kill subprocesses
    for (const proc of processes) {
      try {
        proc.kill();
      } catch {
        // Process may already be dead
      }
    }
    process.exit(0);
  };

  process.on("SIGINT", () => cleanup());
  process.on("SIGTERM", () => cleanup());

  // Windows doesn't have SIGINT/SIGTERM in the same way
  if (process.platform === "win32") {
    process.on("SIGHUP", () => cleanup());
  }

  // Wait for electron to exit (main process)
  await electronProc.exited;
  await cleanup();
}

main().catch((err) => {
  console.error("❌ Error:", err);
  process.exit(1);
});

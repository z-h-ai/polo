/**
 * WeChat worker build script.
 *
 * Bundles the ClawBot/iLink-backed WeChat subprocess into a single CJS file
 * at packages/messaging-wechat-worker/dist/worker.cjs.
 *
 * The worker uses ONLY Node built-ins (no runtime npm dependencies), so the
 * bundle is self-contained by construction. It is spawned as a Node
 * subprocess by the WeChatAdapter:
 *   - Electron: re-enters its embedded Node via ELECTRON_RUN_AS_NODE=1.
 * Output ships as an extraResource at resources/messaging-wechat-worker/worker.cjs
 * (see apps/electron/electron-builder.yml).
 */

import { spawn } from "bun";
import { existsSync, mkdirSync, statSync } from "fs";
import { execSync } from "child_process";
import { join } from "path";

/**
 * Resolve a short git SHA for the build, suffixed with `+dirty` when the
 * working tree has uncommitted changes. Returns `unknown` outside a git
 * checkout.
 */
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

const ROOT_DIR = join(import.meta.dir, "..");
const WORKER_DIR = join(ROOT_DIR, "packages/messaging-wechat-worker");
const SOURCE = join(WORKER_DIR, "src/worker.ts");
const DIST_DIR = join(WORKER_DIR, "dist");
const OUTPUT = join(DIST_DIR, "worker.cjs");

async function verifyJsFile(filePath: string): Promise<{ valid: boolean; error?: string }> {
  if (!existsSync(filePath)) return { valid: false, error: "File does not exist" };
  const stats = statSync(filePath);
  if (stats.size === 0) return { valid: false, error: "File is empty" };

  const proc = spawn({
    cmd: ["node", "--check", filePath],
    stdout: "pipe",
    stderr: "pipe",
  });
  const stderr = await new Response(proc.stderr).text();
  const exitCode = await proc.exited;
  if (exitCode !== 0) return { valid: false, error: stderr || "Syntax error" };
  return { valid: true };
}

async function main(): Promise<void> {
  if (!existsSync(SOURCE)) {
    console.error("❌ WeChat worker source not found at", SOURCE);
    process.exit(1);
  }

  if (!existsSync(DIST_DIR)) {
    mkdirSync(DIST_DIR, { recursive: true });
  }

  const buildId = new Date().toISOString();
  const gitSha = resolveGitSha(ROOT_DIR);
  console.log(`📨 Building WeChat worker — build ${buildId} (${gitSha})...`);

  const proc = spawn({
    cmd: [
      "bun", "run", "esbuild",
      SOURCE,
      "--bundle",
      "--platform=node",
      "--format=cjs",
      "--target=node20",
      `--outfile=${OUTPUT}`,
      // Inject build provenance. The worker logs these on startup so an
      // operator can confirm a rebuild actually propagated to the running
      // subprocess after `bun run build:wechat-worker`.
      `--define:__WECHAT_WORKER_BUILD_ID__=${JSON.stringify(buildId)}`,
      `--define:__WECHAT_WORKER_GIT_SHA__=${JSON.stringify(gitSha)}`,
      "--external:electron",
    ],
    cwd: ROOT_DIR,
    stdout: "inherit",
    stderr: "inherit",
  });

  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    console.error("❌ WeChat worker build failed with exit code", exitCode);
    process.exit(exitCode);
  }

  console.log("🔍 Verifying worker output...");
  const verification = await verifyJsFile(OUTPUT);
  if (!verification.valid) {
    console.error("❌ Worker build verification failed:", verification.error);
    process.exit(1);
  }

  const { size } = statSync(OUTPUT);
  console.log(`✅ WeChat worker built (${(size / 1024).toFixed(1)} KB) → ${OUTPUT}`);
}

main().catch((err) => {
  console.error("❌ Unexpected error:", err);
  process.exit(1);
});

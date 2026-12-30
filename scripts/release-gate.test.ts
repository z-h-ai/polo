import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";

// POO-492 review P1-17: pin the gate's step list (order included) and the
// --list/--only semantics without executing any real gate step — --list and
// bad arguments are cheap, and the full gate only ever runs unattended.
const scriptPath = join(import.meta.dir, "release-gate.sh");
const script = readFileSync(scriptPath, "utf8");

// 指向一次性目录的替身 HOME：被测脚本顶层会 `[ -d "$HOME/.polo-ai" ]` 解析
// 真实配置目录——泳道沙箱 deny 真实目录时那是元数据触碰、会进 log show 审计
// （POO-579 U1 复审条目 7）。--list/--dry-run/参数校验不依赖真实路径本身，
// 用替身 HOME 让子脚本解析到替身目录，避免审计窗口内的触碰。
const fakeHomeForGate = `${process.env.TMPDIR ?? "/tmp"}poo579-gate-fake-home`;

function runGate(args: string[]): { status: number; stdout: string; stderr: string } {
  const result = spawnSync("bash", [scriptPath, ...args], {
    encoding: "utf8",
    cwd: join(import.meta.dir, ".."),
    // POO-579 U1：密封 env 也要把隔离变量与守卫标记成对传下去（复审条目 10）：
    // 本测试在 bun test preload 下跑时 POLO_AI_CONFIG_DIR 已是一次性目录，
    // POLO_AI_REAL_CONFIG_GUARD=1 让子进程里的 paths.ts 测试进程闸保持同款
    // 判定；两者都为空（无 preload 直跑）时子进程退回未标记状态，行为不变。
    env: {
      PATH: process.env.PATH ?? "",
      HOME: fakeHomeForGate, // real-config-exempt: HOME 指向一次性替身目录，不碰真实配置目录
      POLO_AI_CONFIG_DIR: process.env.POLO_AI_CONFIG_DIR ?? "",
      POLO_AI_REAL_CONFIG_GUARD: process.env.POLO_AI_REAL_CONFIG_GUARD ?? "",
    },
  });
  return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
}

describe("release-gate.sh step list", () => {
  it("declares exactly the four gate steps in gate order", () => {
    // The single source of truth is the ALL_STEPS line; the case branches
    // must map each of them to a command. POO-593: content-guard runs first.
    expect(script).toContain('ALL_STEPS=(content-guard validate-ci test-lanes isolated)');
    expect(script).toContain("content-guard) printf 'bun scripts/release-content-guard.ts check'");
    expect(script).toContain("validate-ci)   printf 'bun run validate:ci'");
    expect(script).toContain("test-lanes)    printf 'bash scripts/run-test-lanes.sh'");
    expect(script).toContain("isolated)      printf 'bash scripts/run-isolated-tests.sh'");
  });

  it("--list prints the four steps in order and runs nothing", () => {
    const result = runGate(["--list"]);
    expect(result.status).toBe(0);
    const lines = result.stdout
      .trim()
      .split("\n")
      .filter((line) => line !== "" && !line.startsWith("─") && !line.includes("repo root"));
    expect(lines[0]).toContain("content-guard");
    expect(lines[1]).toContain("validate-ci");
    expect(lines[2]).toContain("test-lanes");
    expect(lines[3]).toContain("isolated");
    expect(result.stdout).toContain("release gate: list only (nothing executed)");
    expect(result.stdout).not.toContain("门禁过");
    expect(result.stdout).not.toContain("gate step:");
  });

  it("--list wins even when it comes after --only (order independent)", () => {
    const result = runGate(["--only", "validate-ci", "--list"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("release gate: list only (nothing executed)");
    expect(result.stdout).toContain("validate-ci");
    expect(result.stdout).not.toContain("gate step:");
  });

  it("--only ends with a single-step verdict that never claims the gate (P1-9)", () => {
    // Running the cheapest real step would still execute validate:ci, so the
    // wording is pinned at the source: the success line is only printed for
    // the full run; the --only path has its own single-step line.
    expect(script).toContain('release gate: ${steps[*]} green（单步复跑不算门禁过；门禁过只能由无参数全量绿得出）');
    expect(script).toContain('echo "release gate: all green（门禁过）"');
  });

  it("POO-579 U1 review: sandbox never reads the allow switch; canary and audit are pinned", () => {
    // 复审条目 3：发版门禁不认放行开关——沙箱是更强的闸；口径说明必须出现。
    expect(script).toContain("放行开关 POLO_AI_ALLOW_REAL_CONFIG_DIR 只在门禁之外生效");
    expect(script).not.toContain("allow_real_config_dir_notice");
    // 复审条目 7：金丝雀（预期被拒的真实目录读取）+ 审计要求金丝雀条目可见。
    // 变量引用带花括号是刻意的：bash 3.2 会把紧邻的多字节标点首字节并进
    // 变量名（$X，→ 查找 X\xef），审计路径此前从未真正执行过，这里钉住。
    expect(script).toContain('sandbox-exec -p "$SANDBOX_PROFILE" /bin/ls "$REAL_CONFIG_DIR"');
    expect(script).toContain("── sandbox audit → FAILED（金丝雀 deny 条目在 log show 里找不到：拦截与审计脱节，fail-closed；日志见 ${CANARY_AUDIT_LOG}）");
    // WSID-08 裁决：审计分三类——写触碰失败；legacy 凭据位置读触碰豁免并计数；
    // 其余读触碰（尤其 config.json 本体）失败。
    expect(script).toContain('*" file-write"*)');
    expect(script).toContain('*" ${REAL_CONFIG_DIR}/credentials.enc"*|*".credentials.enc."*|*" ${REAL_CONFIG_DIR}")');
    expect(script).toContain("legacy credentials 读触碰 ${legacy_count} 条（有意保留）");
    expect(script).toContain("写触碰 ${write_count} 条、非 legacy 读触碰 ${read_count} 条");
    // 复审条目 8：非 macOS 结论行标注沙箱证明仅 macOS。
    expect(script).toContain("（沙箱证明仅 macOS）");
  });

  it("rejects an unknown step with usage", () => {
    const result = runGate(["--only", "nope"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("unknown step: nope");
    expect(result.stderr).toContain("usage:");
  });

  it("rejects unknown arguments with usage", () => {
    const result = runGate(["--wat"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("usage:");
  });
});

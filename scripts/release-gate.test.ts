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

// ---------------------------------------------------------------------------
// POO-622 — 云门 workflow 同源钉：release-gate.yml 的三段命令必须与本地门禁
// （release-gate.sh --list 的输出）逐字同源；关键结构钉沿 electron-release-
// workflow.test.ts 的文本钉先例。只读文件与 --list，不跑任何门禁段。
// ---------------------------------------------------------------------------
describe("release-gate.yml (cloud gate) pins", () => {
  const workflowPath = join(import.meta.dir, "..", ".github", "workflows", "release-gate.yml");
  const workflow = readFileSync(workflowPath, "utf8");

  function gateCommandsFromList(): Array<[string, string]> {
    const result = runGate(["--list"]);
    expect(result.status).toBe(0);
    const pairs: Array<[string, string]> = [];
    for (const line of result.stdout.split("\n")) {
      const match = /^(\S+)\s{2,}(\S.*)$/.exec(line.trimEnd());
      if (!match) continue;
      if (!["validate-ci", "test-lanes", "isolated"].includes(match[1]!)) continue;
      pairs.push([match[1]!, match[2]!]);
    }
    return pairs;
  }

  it("runs the exact three gate commands of the local gate, verbatim (same source)", () => {
    const pairs = gateCommandsFromList();
    expect(pairs.map(([step]) => step)).toEqual(["validate-ci", "test-lanes", "isolated"]);
    for (const [, command] of pairs) {
      // 逐字同源：workflow 里必须原样出现同一条命令（两份 job 都要）。
      expect(workflow.match(new RegExp(command.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"))?.length).toBeGreaterThanOrEqual(2);
    }
  });

  it("gates release/** and hotfix/** on push, dispatch with the four inputs", () => {
    expect(workflow).toContain('push:');
    expect(workflow).toContain('- "release/**"');
    expect(workflow).toContain('- "hotfix/**"');
    for (const input of ["ref:", "expected_sha:", "round_label:", "with_boot_probe:"]) {
      expect(workflow).toContain(input);
    }
    expect(workflow).toContain("type: string");
    expect(workflow).toContain("type: boolean");
  });

  it("checks out full history everywhere (shallow clone breaks updates-static-deploy)", () => {
    // r2.1 第 4 条：updates-static-deploy 测试无条件 `git rev-parse origin/dev`。
    expect(workflow.match(/fetch-depth: 0/g)?.length).toBeGreaterThanOrEqual(4);
  });

  it("binds every checkout to the sha under test, not a branch name (P0: marker tests what macos ran)", () => {
    // dispatch 测 expected_sha、push 测 github.sha（portable 与 macos 两处判据输入）；
    // marker 按 needs.macos.outputs.tested_sha 检出；boot-probe 同款绑 expected_sha。
    expect(workflow.match(/ref: \$\{\{ github\.event_name == 'workflow_dispatch' && inputs\.expected_sha \|\| github\.sha \}\}/g)?.length).toBe(2);
    expect(workflow).toContain("ref: ${{ needs.macos.outputs.tested_sha }}");
    expect(workflow).toContain("ref: ${{ inputs.expected_sha }}");
    // expected_sha 必须有消费面（曾经全文件零引用＝marker 按分支名检出会立错标）。
    expect(workflow.match(/inputs\.expected_sha/g)?.length).toBeGreaterThanOrEqual(5);
    // 派发入参一致性闸：expected_sha ≠ 派发分支头（github.sha）时 job 失败（两个判据 job 都要）。
    // 入参经 env 进 shell（inputs 是派发方可控字符串，不直接内插进脚本）。
    expect(workflow.match(/Dispatch consistency gate/g)?.length).toBe(2);
    const macosSection = workflow.slice(workflow.indexOf("  macos:"), workflow.indexOf("  marker:"));
    expect(macosSection).toContain('if [ "$EXPECTED_SHA" != "$DISPATCHED_SHA" ]');
    expect(workflow.match(/EXPECTED_SHA: \$\{\{ inputs\.expected_sha \}\}/g)?.length).toBe(2);
    // macos 输出 tested_sha（marker 绑定它的唯一来源）。
    expect(macosSection).toContain("tested_sha: ${{ steps.tested_sha.outputs.sha }}");
    expect(macosSection).toContain('echo "sha=$(git rev-parse HEAD)" >> "$GITHUB_OUTPUT"');
  });

  it("pins the macos job display name (release-gate-cloud reads j.name === 'macos')", () => {
    // 显式 name: macos 钉住显示名＝id：脚本按 job 名取挡车结论，改名漂移会让云门读不到结论而失联。
    const macosSection = workflow.slice(workflow.indexOf("  macos:"), workflow.indexOf("  marker:"));
    expect(macosSection).toContain("name: macos");
  });

  it("consumes round_label in the four-field summary line of both jobs (no silent drop)", () => {
    expect(workflow.match(/\| 轮=\$\{ROUND_LABEL:-\(push 轮无标签\)\}/g)?.length).toBe(2);
    expect(workflow.match(/ROUND_LABEL: \$\{\{ github\.event_name == 'workflow_dispatch' && inputs\.round_label \|\| '' \}\}/g)?.length).toBe(2);
  });

  it("keeps ubuntu record-only (continue-on-error) and macos-15 as the blocking verdict", () => {
    // r2.1 第 1 条：portable 只记录不判；挡车判据在 macos（钉 macos-15）。
    expect(workflow).toContain("runs-on: ubuntu-latest");
    expect(workflow).toContain("runs-on: macos-15");
    const portable = workflow.slice(workflow.indexOf("  portable:"), workflow.indexOf("  macos:"));
    expect(portable).toContain("continue-on-error: true");
    const macos = workflow.slice(workflow.indexOf("  macos:"), workflow.indexOf("  marker:"));
    expect(macos).not.toContain("continue-on-error");
  });

  it("times each gate job at the 150-minute waiting budget", () => {
    expect(workflow.match(/timeout-minutes: 150/g)?.length).toBe(4);
  });

  it("queues per branch without cancelling in-flight runs", () => {
    expect(workflow).toContain("group: release-gate-${{ github.workflow }}-${{ github.ref }}");
    expect(workflow).toContain("cancel-in-progress: false");
  });

  it("pushes the lightweight gate-green marker from a write-scoped marker job only on macos success", () => {
    const marker = workflow.slice(workflow.indexOf("  marker:"));
    expect(marker).toContain("needs: [macos]");
    expect(marker).toContain("if: needs.macos.result == 'success'");
    expect(marker).toContain("permissions:\n      contents: write");
    expect(marker).toContain("refs/release/gate-green/");
    expect(marker).not.toContain("--ancestry-path");
    // 轻量引用（无 annotated 对象）：推 HEAD 直接指提交。
    expect(marker).toContain('git push origin "HEAD:refs/release/gate-green/${head_sha}"');
  });

  it("marker pushes exactly the commit macos tested, and never auto-prunes (review r3)", () => {
    const marker = workflow.slice(workflow.indexOf("  marker:"));
    // 「推的就是测过的」：推之前断言检出 HEAD == macos 的 tested_sha，不等即终止。
    expect(marker).toContain("TESTED_SHA: ${{ needs.macos.outputs.tested_sha }}");
    expect(marker).toContain('if [ "$head_sha" != "$TESTED_SHA" ]');
    expect(marker).toContain("≠ macos 实测提交");
    // 不自动清理（按提交时间排序会误清在途旧头，临时仓已实证）：prune 面整体移除。
    expect(marker).not.toContain("tail -n +21");
    expect(marker).not.toContain("tree_needed_by_tag");
    expect(marker).not.toContain("--delete");
    expect(workflow).toContain("清理是带外手动动作");
  });

  it("keeps write permission scoped to the marker job alone", () => {
    // 顶层 contents: read；marker job 之外没有任何 contents: write。
    expect(workflow).toContain("permissions:\n  contents: read");
    const beforeMarker = workflow.slice(0, workflow.indexOf("  marker:"));
    expect(beforeMarker).not.toContain("contents: write");
    expect(workflow.match(/contents: write/g)?.length).toBe(1);
  });

  it("skips the sandbox audit entirely (POO-621 Q4) while keeping log artifacts", () => {
    expect(workflow).not.toContain("sandbox-exec");
    expect(workflow).not.toContain("log show");
    expect(workflow.match(/actions\/upload-artifact@v4/g)?.length).toBe(2);
    expect(workflow).toContain("if: always()");
    expect(workflow).toContain("tee \"$GATE_LOG_DIR/validate-ci.log\"");
    expect(workflow).toContain("tee \"$GATE_LOG_DIR/test-lanes.log\"");
    expect(workflow).toContain("tee \"$GATE_LOG_DIR/isolated.log\"");
  });

  it("prints the four-field summary plus tree hash and verdict authority per job", () => {
    expect(workflow.match(/总结论=\$verdict \| 段=\$ok\/3 绿/g)?.length).toBe(2);
    expect(workflow).toContain("树哈希=$tree");
    expect(workflow).toContain("只记录不判；挡车判据在 macos job");
    expect(workflow).toContain("挡车判据（绿由 marker job 推");
  });

  it("mounts the optional boot probe pilot on with_boot_probe only (mac pool note, bash>=4)", () => {
    const probe = workflow.slice(workflow.indexOf("  boot-probe:"));
    expect(workflow).toContain("if: github.event_name == 'workflow_dispatch' && inputs.with_boot_probe == true");
    expect(probe).toContain("runs-on: macos-15");
    expect(probe).toContain('BASH_VERSINFO[0]' );
    expect(probe).toContain("bun run electron:dist:dev:mac");
    // 产物真实路径（electron-builder output 相对 apps/electron；字面量 $app 不钉）。
    expect(probe).toContain('app="apps/electron/release/mac-arm64/Polo AI.app"');
    expect(probe).toContain('bash scripts/polo-boot-gate.sh "$app" boot02');
    expect(probe).toContain("共抢 macos-15 池");
    expect(probe).toContain("boot probe duration:");
  });
});

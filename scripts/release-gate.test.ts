import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";

// POO-492 review P1-17: pin the gate's step list (order included) and the
// --list/--only semantics without executing any real gate step — --list and
// bad arguments are cheap, and the full gate only ever runs unattended.
const scriptPath = join(import.meta.dir, "release-gate.sh");
const script = readFileSync(scriptPath, "utf8");

function runGate(args: string[]): { status: number; stdout: string; stderr: string } {
  const result = spawnSync("bash", [scriptPath, ...args], {
    encoding: "utf8",
    cwd: join(import.meta.dir, ".."),
    // POO-579 U1：密封 env 也要把隔离变量传下去（本测试在 bun test preload 下
    // 跑时 POLO_AI_CONFIG_DIR 已是一次性目录，透传即可）。
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", POLO_AI_CONFIG_DIR: process.env.POLO_AI_CONFIG_DIR ?? "" },
  });
  return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
}

describe("release-gate.sh step list", () => {
  it("declares exactly the three gate steps in gate order", () => {
    // The single source of truth is the ALL_STEPS line; the case branches
    // must map each of them to a command.
    expect(script).toContain('ALL_STEPS=(validate-ci test-lanes isolated)');
    expect(script).toContain("validate-ci) printf 'bun run validate:ci'");
    expect(script).toContain("test-lanes)  printf 'bash scripts/run-test-lanes.sh'");
    expect(script).toContain("isolated)    printf 'bash scripts/run-isolated-tests.sh'");
  });

  it("--list prints the three steps in order and runs nothing", () => {
    const result = runGate(["--list"]);
    expect(result.status).toBe(0);
    const lines = result.stdout
      .trim()
      .split("\n")
      .filter((line) => line !== "" && !line.startsWith("─") && !line.includes("repo root"));
    expect(lines[0]).toContain("validate-ci");
    expect(lines[1]).toContain("test-lanes");
    expect(lines[2]).toContain("isolated");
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

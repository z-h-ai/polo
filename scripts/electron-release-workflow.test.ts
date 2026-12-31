import { readFileSync } from "node:fs";
import { describe, expect, it } from "bun:test";
import { load } from "js-yaml";

const reusable = readFileSync(
  ".github/workflows/electron-artifact-full.yml",
  "utf8",
);
const release = readFileSync(".github/workflows/electron-release.yml", "utf8");
const scheduled = readFileSync(
  ".github/workflows/electron-scheduled-validation.yml",
  "utf8",
);
const rollback = readFileSync(
  ".github/workflows/electron-rollback.yml",
  "utf8",
);
const rollbackAction = readFileSync(
  ".github/actions/updates-rollback-failed/action.yml",
  "utf8",
);

describe("Electron release workflow boundaries", () => {
  it("uses a reusable build without release.created publication", () => {
    expect(reusable).toContain("workflow_call:");
    expect(reusable).not.toContain("release:\n    types:");
    expect(reusable).toContain("contents: read");
    expect(reusable).not.toContain("contents: write");
  });

  // POO-593 U4 step-whitelist tripwire (定案「云端新增只看树即可判的预检必须
  // 接进终检」): preflight may only contain steps that either ARE the
  // pre-tag content guard or are registered below as「非只看树即可判」with a
  // reason. A brand-new step fails here with the way out spelled out.
  // POO-593 U4 review（建议8）: each entry carries a one-line reason stating
  // the「非只看树即可判」registration semantics; `uses` is compared AFTER
  // stripping the `@version` suffix, so a routine action bump (@v4→@v5) no
  // longer trips the wire — a completely unfamiliar action name or step name
  // still does.
  it("keeps every preflight step on the tree-only whitelist (POO-593 U4 tripwire)", () => {
    const doc = load(release) as {
      jobs?: { preflight?: { steps?: Array<Record<string, unknown>> } };
    };
    const steps = doc.jobs?.preflight?.steps ?? [];
    expect(steps.length).toBeGreaterThan(0);
    const whitelist: Array<{ label: string; reason: string }> = [
      {
        label: "actions/checkout",
        reason: "基础设施步骤：为后续检查检出仓库（fetch-depth: 0 供 lane 指针与基线解析），本身不做内容检查",
      },
      {
        label: "oven-sh/setup-bun",
        reason: "基础设施步骤：安装 bun 让守卫与对账脚本可执行，本身不做内容检查",
      },
      {
        label: "Verify the tag was issued by the release lane issuer",
        reason: "非只看树即可判：要读远端 refs/release/lane 指针与本 tag 提交的绑定（POO-628 起 backend=cnb 时还要查 CNB 构建历史，经 env CNB_TOKEN——CNB env 只注入两处 lane 校验步骤，不新增 API 面步骤），树内没有该信息",
      },
      {
        label: "Re-run the pre-tag content guard against the tagged tree",
        reason: "守卫本体：这就是「只看树即可判」检查的云端落点，无需登记理由也必须存在",
      },
      {
        label: "Validate tag, versions, commit, and online predecessor",
        reason: "非只看树即可判：契约预检要读线上前序版本与已发 release 资产（online_version 指向线上），树内查不到",
      },
      {
        label: "Reconcile release notes card references against the release diff",
        reason: "非只看树即可判：对账基线取线上前序 tag（previous_tag），legacy 路径还要解析远端发布分支并写 step output",
      },
      {
        label: "Upload predecessor contract",
        reason: "非只看树即可判：把预检产物上传给 build job 复核，属跨 job 产物传递，树内无对应检查",
      },
    ];
    // 剥掉 uses 的 @版本（@v4→@v5 的例行升级不再绊线；action 名变更才拦）。
    const stripVersion = (ref: string): string => ref.replace(/@[^@]+$/, "");
    const offenders: string[] = [];
    for (const step of steps) {
      // 有 name 的步骤按 name 核对；只有 uses: 没有 name 的步骤按剥版本后的
      // uses 核对（与 Plan 的白名单口径一致）。
      const label =
        typeof step.name === "string" && step.name !== ""
          ? step.name
          : typeof step.uses === "string" && step.uses !== ""
            ? stripVersion(step.uses)
            : String(step.uses ?? "");
      if (!whitelist.some((entry) => entry.label === label)) offenders.push(label);
    }
    if (offenders.length > 0) {
      throw new Error(
        `preflight 出现白名单外的步骤「${offenders.join("、")}」：`
          + "把该检查并进发号前守卫（scripts/release-content-guard.ts 的 check 子命令），"
          + "或在本测试的白名单里登记为「非只看树即可判」并写明理由；"
          + "uses 比对已剥 @版本（版本升级请同步白名单核对理由仍成立），"
          + "只有 action 名或步骤名完全陌生才会落到这里",
      );
    }
    expect(offenders).toEqual([]);
  });

  // POO-628（r3.2）：CNB_TOKEN 只注入 preflight 与 recover-draft 两处 lane 校验
  // check 步骤（env 块），不新增步骤、不新增其他 API 面——钉「CNB env 只出现
  // 在两处 check 步骤」：两处步骤各有 env.CNB_TOKEN 指向 secret，且整个
  // workflow 文件里 secrets.CNB_TOKEN 恰好出现两次。
  it("injects CNB_TOKEN into exactly the two lane-issuer check steps and nowhere else (POO-628)", () => {
    const doc = load(release) as {
      jobs?: Record<string, { steps?: Array<Record<string, unknown>> }>;
    };
    const checkStepNames = [
      "Verify the tag was issued by the release lane issuer",
      "Verify the recovery target was issued by the release lane issuer",
    ];
    for (const jobName of ["preflight", "recover-draft"]) {
      const steps = doc.jobs?.[jobName]?.steps ?? [];
      expect(steps.length).toBeGreaterThan(0);
      const step = steps.find((s) => checkStepNames.includes(String(s.name)));
      expect(step).toBeDefined();
      const env = step?.env as Record<string, string> | undefined;
      expect(env?.CNB_TOKEN).toBe("${{ secrets.CNB_TOKEN }}");
    }
    // 全文件恰好两处（两处 check 步骤的 env 值）——别处再冒出 CNB_TOKEN 即绊线。
    const occurrences = release.split("secrets.CNB_TOKEN").length - 1;
    expect(occurrences).toBe(2);
    // 只加 env 不新增步骤：两处 check 步骤仍然存在且只有这两个名字命中。
    const allSteps = Object.values(doc.jobs ?? {})
      .flatMap((job) => job.steps ?? [])
      .map((s) => String(s.name ?? ""));
    for (const name of checkStepNames) {
      expect(allSteps.filter((n) => n === name).length).toBe(1);
    }
  });

  it("pins the pre-tag content guard step between the lane-issuer check and the contract preflight (POO-593 U4)", () => {
    const doc = load(release) as {
      jobs?: { preflight?: { steps?: Array<Record<string, unknown>> } };
    };
    const steps = doc.jobs?.preflight?.steps ?? [];
    const laneStep = steps.findIndex(
      (s) => s.name === "Verify the tag was issued by the release lane issuer",
    );
    const guardStep = steps.findIndex(
      (s) =>
        typeof s.run === "string" &&
        (s.run as string).includes("release-content-guard.ts check"),
    );
    const contractStep = steps.findIndex((s) => s.id === "release");
    expect(laneStep).toBeGreaterThan(-1);
    expect(guardStep).toBeGreaterThan(-1);
    expect(contractStep).toBeGreaterThan(-1);
    // 兜底位置（定案已核）：发号道校验之后、发布契约预检之前。
    expect(guardStep).toBeGreaterThan(laneStep);
    expect(guardStep).toBeLessThan(contractStep);
  });

  it("blocks production on all platform builds and Draft Release assembly", () => {
    expect(release).toContain("needs: [preflight, build]");
    expect(release).toContain(
      "needs: [preflight, draft-release, recover-draft]",
    );
    expect(release).toContain(
      "github.event_name == 'push' && needs.preflight.result == 'success' && needs.draft-release.result == 'success'",
    );
    expect(release).toContain("environment: production");
    expect(release).toContain("group: electron-production-release");
    expect(release).toContain("cancel-in-progress: false");
  });

  it("recovers only one exact existing Draft without rebuilding or moving its immutable tag", () => {
    const recovery = release.slice(
      release.indexOf("  recover-draft:"),
      release.indexOf("  production:"),
    );
    expect(release).toContain("workflow_dispatch:");
    expect(release).toContain("recover_tag:");
    expect(release).toContain("recover_commit:");
    expect(release).toContain(
      "Download and strictly validate existing Draft assets",
    );
    expect(release).toContain("electron-release-draft-identity.ts select");
    expect(release).toContain("releases?per_page=100");
    expect(release).not.toContain("releases/tags/$GITHUB_REF_NAME");
    expect(release).toContain("electron-release-bundle.ts validate");
    expect(release).toContain(
      "github.event_name == 'workflow_dispatch' && needs.recover-draft.result == 'success'",
    );
    expect(release).toContain("RELEASE_TAG:");
    expect(release).toContain("RELEASE_COMMIT:");
    // POO-492 review round 2 (P0): the production commit must come from the
    // recovery INPUT. needs.recover-draft has no `commit` output, so the old
    // `... outputs.commit || github.sha` fallback silently targeted the
    // dispatch branch head — the exact SHA the bundle verify compares against.
    expect(release).toContain(
      "RELEASE_COMMIT: ${{ github.event_name == 'workflow_dispatch' && inputs.recover_commit || github.sha }}",
    );
    expect(release).not.toContain("needs.recover-draft.outputs.commit");
    expect(release).not.toContain("git tag -f");
    expect(release).not.toContain("git push --force");
    expect(recovery).toContain("contents: write");
    expect(recovery).not.toContain("gh api --method");
    expect(recovery).not.toContain("gh release create");
    expect(recovery).not.toContain("gh release edit");
    expect(recovery).not.toContain("git push");
    expect(recovery).not.toContain("ZEABUR_TOKEN");
    expect(recovery).not.toContain("zeabur");
  });

  it("only lets tags issued by the release lane issuer into preflight and recovery (POO-466)", () => {
    const preflight = release.slice(
      release.indexOf("  preflight:"),
      release.indexOf("  build:"),
    );
    const preflightLaneCheck = preflight.indexOf("release-lane-check.ts check");
    expect(preflightLaneCheck).toBeGreaterThan(-1);
    // The gate compares the pushed tag's commit against refs/release/lane.
    expect(preflight).toContain('release-lane-check.ts check \\\n            --tag "$GITHUB_REF_NAME"');
    expect(preflight).toContain('--commit "$GITHUB_SHA"');
    // It runs after bun setup so the script can execute.
    expect(preflight.indexOf("oven-sh/setup-bun@v2")).toBeGreaterThan(-1);
    expect(preflightLaneCheck).toBeGreaterThan(
      preflight.indexOf("oven-sh/setup-bun@v2"),
    );
    expect(preflightLaneCheck).toBeGreaterThan(
      preflight.indexOf("actions/checkout@v4"),
    );
    const recovery = release.slice(
      release.indexOf("  recover-draft:"),
      release.indexOf("  production:"),
    );
    const recoveryLaneCheck = recovery.indexOf("release-lane-check.ts check");
    expect(recoveryLaneCheck).toBeGreaterThan(-1);
    // Recovery re-proves the same invariant against the input recover_commit.
    expect(recovery).toContain('release-lane-check.ts check \\\n            --tag "$RELEASE_TAG"');
    expect(recovery).toContain('--commit "$RELEASE_COMMIT"');
    // The anchors must be there for the ordering below to mean anything, and
    // the gate needs the checkout (git) and bun the same way preflight does.
    for (const anchor of [
      "Validate immutable Draft recovery target",
      "Download and strictly validate existing Draft assets",
      "actions/checkout@v4",
      "oven-sh/setup-bun@v2",
    ]) {
      expect(recovery.indexOf(anchor)).toBeGreaterThan(-1);
    }
    expect(recoveryLaneCheck).toBeGreaterThan(
      recovery.indexOf("Validate immutable Draft recovery target"),
    );
    expect(recoveryLaneCheck).toBeGreaterThan(recovery.indexOf("oven-sh/setup-bun@v2"));
    expect(recoveryLaneCheck).toBeGreaterThan(recovery.indexOf("actions/checkout@v4"));
    expect(recoveryLaneCheck).toBeLessThan(
      recovery.indexOf("Download and strictly validate existing Draft assets"),
    );
  });

  it("reconciles release-notes card references against the release diff in preflight (POO-492)", () => {
    const preflight = release.slice(
      release.indexOf("  preflight:"),
      release.indexOf("  build:"),
    );
    const laneCheck = preflight.indexOf("release-lane-check.ts check");
    const notesCheck = preflight.indexOf("release-notes-check.ts check");
    const contractPreflight = preflight.indexOf("electron-release-contract.ts preflight");
    expect(notesCheck).toBeGreaterThan(-1);
    // Same tag/commit inputs as the lane gate, ordered after it, and AFTER
    // the release contract preflight (POO-492 review P0-1): the baseline is
    // the online predecessor tag from that preflight, so the step must come
    // later and pass it explicitly — through env (round 2 P2-8), never an
    // inline expression inside the run block.
    expect(preflight).toContain('release-notes-check.ts check \\\n            --tag "$GITHUB_REF_NAME"');
    expect(preflight).toContain('--commit "$GITHUB_SHA"');
    expect(preflight).toContain("id: notes-check");
    expect(preflight).toContain("BASE_TAG: ${{ steps.release.outputs.previous_tag }}");
    expect(preflight).toContain('--base "$BASE_TAG"');
    expect(preflight).not.toContain('--base "${{');
    expect(notesCheck).toBeGreaterThan(laneCheck);
    expect(notesCheck).toBeGreaterThan(contractPreflight);
    // The step exposes pass/hint as its output; the preflight job surfaces it
    // for the lane's auto_deploy condition (round 2 P1b-c).
    expect(release).toContain("notes_check: ${{ steps.notes-check.outputs.result }}");
    // The repo switch turns the whole lane family off, this check included.
    expect(preflight).toContain("Reconcile release notes card references against the release diff");
  });

  it("keeps the preflight gates on the git surface: read-only token, full-history checkout (POO-622)", () => {
    // POO-622：云门树等核对（refs/release/gate-green/* 的 ls-remote/fetch/比对）
    // 长在既有的 release-lane-check.ts check 步骤里，全部走 git 面——preflight
    // 不新增 API 权限（评审实证：本 job 只有 contents: read），checkout 必须
    // fetch-depth: 0（树等比对要 fetch 云门引用；updates-static-deploy 测试还
    // 无条件读 origin/dev）。
    const preflight = release.slice(
      release.indexOf("  preflight:"),
      release.indexOf("  build:"),
    );
    expect(preflight).toContain("permissions:\n      contents: read");
    const checkout = preflight.indexOf("actions/checkout@v4");
    expect(checkout).toBeGreaterThan(-1);
    expect(preflight.slice(checkout)).toContain("fetch-depth: 0");
    const laneCheck = preflight.indexOf("release-lane-check.ts check");
    expect(laneCheck).toBeGreaterThan(checkout);
    // 写权限与 API 面不得进 preflight：机器闸的执行不依赖它们（fail-closed 靠
    // git 读不到就拒绝，不靠更多权限）。
    expect(preflight).not.toContain("contents: write");
    expect(preflight).not.toContain("gh api");
    expect(preflight).not.toContain("GITHUB_TOKEN:");
  });

  it("hints superseded release volumes after the headroom gate without gating the release (POO-492)", () => {
    const headroom = release.indexOf(
      "Check updates server disk headroom before pulling the release",
    );
    const hint = release.indexOf("List superseded release volumes eligible for safe cleanup");
    const capability = release.indexOf(
      "Check updates server publisher supports the dual-architecture release",
    );
    expect(hint).toBeGreaterThan(-1);
    // The hint sits between the headroom gate and the publisher capability
    // check: its listing is in the log right where a 70% refusal sends the
    // operator.
    expect(hint).toBeGreaterThan(headroom);
    expect(hint).toBeLessThan(capability);
    // Round 2 (P2-8/P2-9): the step uses --resolve-online — the same face as
    // disk_clean_safe_cmd — so the recovery path (no preflight, empty
    // ONLINE_VERSION) has no degraded variant to thread through.
    expect(release).toContain("updates-disk-clean.ts --resolve-online");
    // Hint only, pinned hard (POO-492 review P2-13): the step's run block
    // opens with `if !` (any failure degrades to a notice) and the cleaner
    // never runs with --apply from the workflow.
    const runBlock = release.slice(
      release.indexOf("run: |", hint) + "run: |".length,
      release.indexOf("Check updates server publisher", hint),
    );
    const firstRunLine = runBlock
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line !== "" && !line.startsWith("#"));
    expect(firstRunLine).toMatch(/^if !/);
    expect(runBlock).toContain("--resolve-online");
    expect(runBlock).not.toContain("--online-version");
    expect(runBlock).not.toContain("ONLINE_VERSION");
    expect(runBlock).toContain("read failure is a hint, not a gate");
    expect(runBlock).not.toContain("--apply");
    // No production env may thread an online version into this step anymore.
    expect(release).not.toContain("ONLINE_VERSION:");
  });

  it("uses the explicit create command when snapshotting a newly assembled Draft", () => {
    const draftIdentity = release.slice(
      release.indexOf("Snapshot approved immutable Draft identity"),
      release.indexOf("  production:"),
    );
    expect(draftIdentity).toContain(`bun scripts/electron-release-draft-identity.ts create \\
            --release-dir release`);
  });

  it("keeps Zeabur credentials and PVC writes out of scheduled validation", () => {
    expect(scheduled).not.toContain("ZEABUR_TOKEN");
    expect(scheduled).not.toContain("/data/releases");
    expect(scheduled).not.toContain("environment: production");
  });

  it("requires production approval to verify a manual rollback", () => {
    expect(rollback).toContain("workflow_dispatch:");
    expect(rollback).toContain("environment: production");
    expect(rollback).toContain("electron-release-bundle.ts verify");
    expect(rollback).not.toContain("ZEABUR_TOKEN");
    expect(rollback).not.toContain("/app/publisher rollback");
  });

  it("pulls the approved Draft Release through the sole PVC writer before public verification", () => {
    // POL-268: the release pulls /app scripts baked into the deployed
    // updates-static image, so the workflow must prove the deployed
    // publisher understands the schema-3 ten-asset contract before the pull
    // starts; deploying that image stays a manual release action.
    const capabilityCheck = release.indexOf(
      "Check updates server publisher supports the dual-architecture release",
    );
    const updatesPull = release.indexOf("Trigger updates server release pull");
    expect(capabilityCheck).toBeGreaterThan(-1);
    expect(capabilityCheck).toBeLessThan(updatesPull);
    expect(release).toContain("publish-electron-release.ts capability");
    expect(release).toContain("POLO_RELEASE_PUBLISHER_SCHEMA=3");
    expect(release).toContain("POLO_RELEASE_PUBLISHER_ASSETS=10");
    expect(release).toContain("Deploy the rebuilt infra/updates-static image first");
    expect(release).toContain("Trigger updates server release pull");
    expect(release).toContain("UPDATES_SSH_KEY");
    expect(release).toContain("UPDATES_SSH_HOST");
    expect(release).toContain("bash scripts/updates-server-exec.sh");
    expect(release).not.toContain("npx zeabur@latest service exec");
    expect(release).toContain("publish-electron-release.ts prepare");
    expect(release).toContain("/app/polo-release-job start");
    expect(release).toContain("/app/polo-release-job status");
    expect(release).toContain("POLO_RELEASE_JOB_STATUS=success");
    expect(release).toContain(
      "Updates server release pull job exceeded 30 minutes",
    );
    expect(release).toContain('--release-id "$DRAFT_RELEASE_ID"');
    expect(release).toContain('--asset-identity "$DRAFT_ASSET_IDENTITY"');
    expect(release).toContain("Snapshot approved immutable Draft identity");
    expect(release).toContain("needs.draft-release.outputs.release_id");
    expect(release).toContain("needs.draft-release.outputs.asset_identity");
    expect(release).toContain("Verify updates server updater bundle");
    expect(release).not.toContain("zeabur deploy");
    expect(release).not.toContain("/app/publisher");
    expect(release.toLowerCase()).not.toContain("zeabur");
    expect(rollbackAction.toLowerCase()).not.toContain("zeabur");
  });

  it("uses an observable fail-closed compensation state machine before publishing the Draft Release", () => {
    const pull = release.indexOf("Trigger updates server release pull");
    const pullRollback = release.indexOf(
      "Compensate failed or uncertain updates server release pull",
    );
    const verify = release.indexOf("Verify updates server updater bundle");
    const rollback = release.indexOf("Compensate failed public verification");
    const stop = release.indexOf(
      "Stop release after public verification failure",
    );
    const confirm = release.indexOf(
      "Confirm updates server release after public verification",
    );
    const pointer = release.indexOf("Verify confirmed updates server pointer");
    const finalizationRollback = release.indexOf(
      "Compensate failed or uncertain updates server finalization",
    );
    const draftRevalidate = release.indexOf(
      "Revalidate approved immutable Draft before GitHub publication",
    );
    const githubPublish = release.indexOf("Publish approved GitHub Release");
    const githubState = release.indexOf("Verify GitHub Release publication");
    const githubFinalize = release.indexOf(
      "Finalize confirmed updates server release after GitHub publication",
    );
    const githubRollback = release.indexOf(
      "Compensate failed or uncertain GitHub finalization",
    );
    const restoreDraft = release.indexOf(
      "Restore Draft after failed GitHub finalization",
    );

    expect(release).toContain(
      "# State lifecycle: Draft -> pulled (rollback marker) -> publicly verified",
    );
    expect(release).toContain("id: updates-pull");
    expect(release).toContain("id: public-verify");
    expect(release).toContain("continue-on-error: true");
    expect(release).toContain("if: steps.updates-pull.outcome == 'failure'");
    expect(release).toContain("if: steps.public-verify.outcome == 'failure'");
    expect(release).toContain("publish-electron-release.ts confirm");
    expect(release).toContain("publish-electron-release.ts assert-confirmed");
    expect(
      release.match(/uses: \.\/\.github\/actions\/updates-rollback-failed/g),
    ).toHaveLength(4);
    expect(rollbackAction).toContain(
      "publish-electron-release.ts rollback-failed",
    );
    expect(rollbackAction).toContain("/app/polo-release-job cancel");
    expect(rollbackAction).toContain(
      "publish-electron-release.ts assert-rollback-target",
    );
    expect(rollbackAction).toContain("bash scripts/updates-server-exec.sh");
    expect(rollbackAction).not.toContain("npx zeabur@latest service exec");
    expect(rollbackAction).toContain("for attempt in $(seq 1 3); do");
    expect(release).toContain("id: confirm-release");
    expect(release).toContain("id: confirm-pointer");
    expect(release).toContain(
      "if: steps.confirm-release.outcome == 'failure' || steps.confirm-pointer.outcome == 'failure'",
    );
    expect(release).toContain("id: github-publish");
    expect(release).toContain("id: github-publish-state");
    expect(release).toContain("id: github-finalization-compensation");
    expect(release).toContain("id: github-draft-restore");
    expect(release).toContain("id: approved-draft-revalidate");
    expect(release).toContain(
      "repos/$GITHUB_REPOSITORY/releases/$DRAFT_RELEASE_ID",
    );
    expect(release).toContain('--identity "$DRAFT_ASSET_IDENTITY"');
    expect(release).toContain("--draft true");
    expect(release).toContain("releases/assets/$asset_id");
    expect(release).toContain("sha256sum");
    expect(release).toContain(
      "if: steps.approved-draft-revalidate.outcome != 'success' || steps.github-publish.outcome != 'success' || steps.github-publish-state.outcome != 'success'",
    );
    const draftPatchRequests = [
      ...release.matchAll(
        /gh api --method PATCH "repos\/\$GITHUB_REPOSITORY\/releases\/\$DRAFT_RELEASE_ID" -F draft=(true|false)/g,
      ),
    ].map((match) => match[1]);
    // Capture both mutating requests so a string-form -f value can never
    // regress into the GitHub API's ambiguous form encoding.
    expect(draftPatchRequests).toEqual(["false", "true"]);
    expect(release).not.toContain(" -f draft=");
    expect(release).not.toContain('gh release edit "$GITHUB_REF_NAME"');
    expect(release).not.toContain(
      'gh release view "$GITHUB_REF_NAME" --repo "$GITHUB_REPOSITORY" --json isDraft',
    );
    expect(release).toContain("--draft either");
    expect(release).toContain("publish-electron-release.ts finalize");
    expect(release).toContain("publish-electron-release.ts assert-finalized");
    expect(pull).toBeGreaterThan(0);
    expect(pull).toBeLessThan(pullRollback);
    expect(pullRollback).toBeLessThan(verify);
    expect(verify).toBeGreaterThan(0);
    expect(verify).toBeLessThan(rollback);
    expect(rollback).toBeLessThan(stop);
    expect(stop).toBeLessThan(confirm);
    expect(confirm).toBeLessThan(pointer);
    expect(pointer).toBeLessThan(finalizationRollback);
    expect(finalizationRollback).toBeLessThan(githubPublish);
    expect(finalizationRollback).toBeLessThan(draftRevalidate);
    expect(draftRevalidate).toBeLessThan(githubPublish);
    expect(githubPublish).toBeLessThan(githubState);
    expect(githubState).toBeLessThan(githubFinalize);
    expect(githubFinalize).toBeLessThan(githubRollback);
    expect(githubState).toBeLessThan(githubRollback);
    expect(githubRollback).toBeLessThan(restoreDraft);
  });

  it("builds and verifies both macOS manual installers on their native runners (POO-597)", () => {
    // POO-597 (2026-12-29): the 12-28 cross-build switch misread the runner
    // pools — run records show the Intel pool landed the x64 job 9/9 on
    // 12-27/12-28 while the arm64 pool took the queue-time cancellations.
    // x64 is back on macos-15-intel with the upgrade-chain check restored,
    // and the arm64 leg runs the same check through its own predecessor
    // inputs. No leg carries a validation-mode override anymore: every
    // updater leg runs the same bootstrap-or-full ladder. The runner match
    // below is newline-anchored because `macos-15` is a substring of
    // `macos-15-intel`.
    expect(reusable).toContain("runner: macos-15-intel");
    expect(reusable).toContain("runner: macos-15\n");
    expect(reusable).not.toContain("upgrade_chain_check: false");
    expect(reusable).not.toContain("validation_mode");
    expect(reusable).toContain("arch: x64");
    expect(reusable).toContain("arch: arm64");
    expect(reusable).toContain("manual_installer: Polo-AI-x64.dmg");
    expect(reusable).toContain("manual_installer: Polo-AI-arm64.dmg");
    expect(reusable).toContain("Require macOS Developer ID signing audit");
    expect(reusable).toContain(
      "release-signing-audit-macos-${{ matrix.arch }}.jsonl",
    );
    expect(reusable).toContain('"label":"DMG outer"');
    expect(reusable).toContain("platform: windows");
    expect(reusable).toContain("runner: windows-latest");
    expect(reusable).toContain("Polo-AI-x64.exe");
    expect(reusable).toContain("Get-AuthenticodeSignature");
    expect(reusable).toContain("electron:dist:mac --arch=${{ matrix.arch }}");
    // POL-268: both architecture updater ZIPs are Draft assets, so the
    // recovered-Draft asset count check covers ten files.
    expect(reusable).toContain("updater: true");
    expect(release).toContain(
      'test "$(find existing-release -maxdepth 1 -type f | wc -l)" -eq 10',
    );
  });

  it("threads per-architecture macOS predecessor inputs through preflight into the build (POO-597)", () => {
    // The arm64 mac leg upgrades through the schema-3 arm64 ZIP while the
    // x64 keys keep their x64 semantics. Both new keys must survive the
    // whole chain — reusable workflow_call inputs, preflight job outputs,
    // build passthrough — or the arm64 leg silently loses its predecessor.
    for (const key of ["previous_macos_arm64_name", "previous_macos_arm64_sha256"]) {
      expect(reusable).toContain(`${key}:\n        type: string`);
      expect(release).toContain(`${key}: \${{ steps.release.outputs.${key} }}`);
      expect(release).toContain(`${key}: \${{ needs.preflight.outputs.${key} }}`);
    }
    // The scheduled caller stays bootstrap-only: it must not resolve a
    // predecessor and keeps bootstrap: true (immutable-tag releases only).
    const scheduledBuild = scheduled.slice(
      scheduled.indexOf("uses: ./.github/workflows/electron-artifact-full.yml"),
    );
    expect(scheduledBuild).toContain("bootstrap: true");
    expect(scheduledBuild).not.toContain("previous_macos_arm64");
  });

  it("grants contents write only to Draft assembly, GET-only Draft recovery, and production", () => {
    expect(release.match(/contents: write/g)).toHaveLength(3);
    expect(release).toContain("Create immutable Draft GitHub Release");
    expect(release).toContain("Publish approved GitHub Release");
  });

  it("reports the notification gap to the monitoring group, wording it by the production result (POO-343 review P3, round 2 N4)", () => {
    const notifyJob = release.slice(release.indexOf("\n  notify:"));
    expect(notifyJob).toContain("needs: [preflight, build, draft-release, recover-draft, production]");
    // The workflow-level job runs regardless of upstream results and fires
    // exactly when the production job did not itself deliver a notification:
    // no output at all for a job that never ran (skipped upstream, declined
    // approval, cancellation), and `false` when its webhook call was refused
    // after a successful release.
    expect(notifyJob).toContain(
      "if: always() && needs.production.outputs.feishu_notified != 'true'",
    );
    // The text says which of the two happened (N4) — a success must never be
    // reported as "did not complete".
    expect(notifyJob).toContain('if [ "${PRODUCTION_RESULT:-}" == "success" ]; then');
    expect(notifyJob).toContain("finished, but its Feishu notification in the production job was not delivered");
    expect(notifyJob).toContain("production job did not complete: ${PRODUCTION_RESULT}");
    // It must NOT wait on the production approval gate it reports about, and
    // it uses no token at all — empty permissions (round 2, item 9).
    expect(notifyJob).not.toContain("environment: production");
    expect(notifyJob).toContain("permissions: {}");
    // The production job hands its own step's outcome up to this job.
    expect(release).toContain("feishu_notified: ${{ steps.feishu-notify.outputs.notified }}");
  });

  it("checks the Feishu webhook answer instead of assuming delivery (POO-343 review P2-3, round 2 N5/N6)", () => {
    const notifyStep = release.slice(
      release.indexOf("Notify the polo monitoring Feishu group of the release result"),
    );
    // The HTTP status and the Feishu envelope's own code/msg are read from
    // the response; a refusal becomes a warning that carries those facts.
    expect(notifyStep).toContain("-w '%{http_code}'");
    expect(notifyStep).toContain('(.code // .statusCode // "") | tostring');
    // N5: delivered requires the Feishu envelope's code to be 0 — an empty
    // body on a 2xx is not a delivery.
    expect(notifyStep).toContain('if [ -z "$feishu_code" ] || [ "$feishu_code" != "0" ]; then delivered=false; fi');
    expect(notifyStep).toContain("::warning::The polo release notification was not delivered by the Feishu webhook (curl_exit=");
    // N6: CR/LF are stripped from the echoed values, so a hostile body
    // cannot inject a workflow-command line. Both notify blocks do it.
    expect(notifyStep).toContain('gsub("[\\\\r\\\\n]"; " ")');
    expect(notifyStep).not.toContain(".code // .statusCode // empty");
    // The warning (and every log line) carries the status and code only —
    // never the webhook URL.
    const warningLines = notifyStep.split("\n").filter((line) => line.includes("::warning::"));
    expect(warningLines.length).toBeGreaterThan(0);
    for (const line of warningLines) {
      expect(line).not.toContain("FEISHU_WEBHOOK_URL");
    }
    // A notification outcome can never change the release's conclusion.
    expect(notifyStep).toContain("exit 0");
    // The workflow-level notify job applies the same checks.
    const notifyJob = release.slice(release.indexOf("\n  notify:"));
    expect(notifyJob).toContain('if [ -z "$feishu_code" ] || [ "$feishu_code" != "0" ]; then delivered=false; fi');
    expect(notifyJob).toContain('gsub("[\\\\r\\\\n]"; " ")');
  });
});

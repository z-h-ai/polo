// POO-623 — release-gate-cnb.ts 的契约测试。
//
// 纯逻辑零网络：命令构造、CNB 输出解析（按实测响应形状）、树绑定、四字段
// 与结论行、启用指引；run() 真实路径用注入 exec 的按子命令分发 mock 走
// 端到端（出口码 0/1/2 各有覆盖）。默认执行器对缺失二进制的归一（127）用
// 真实 spawn 验证——同样零网络。

import { describe, expect, it } from 'bun:test'
import { join } from 'node:path'
import { load } from 'js-yaml'
import {
  buildClaimArgs,
  buildConclusionLine,
  buildFailureEntries,
  buildLogsBySnArgs,
  buildPollArgs,
  buildPushArgs,
  cnbCliFromArgv,
  cnbYmlGuardVerdict,
  collectClaimSns,
  parseBuildClaim,
  CNB_GIT_URL,
  CNB_REPO,
  CLAIM_BUDGET_SECS,
  DEFAULT_TIMEOUT_MINS,
  type Exec,
  type ExecResult,
  extractStages,
  GATE_STAGE_NAMES,
  MAC_COVERAGE_NOTE,
  type RunDeps,
  assertFullSha,
  assertGateBranch,
  classifyRepoLookup,
  defaultDeps,
  enableGuide,
  formatLostSummary,
  isCnbLoggedIn,
  normalizeBuildStatus,
  parseBuildLogsOutput,
  parseBuildStatusJson,
  parseCommitTree,
  parseGitRemoteList,
  resolveCnbCli,
  resolveCnbRemote,
  run,
  statusToVerdict,
  verdictExitCode,
} from './release-gate-cnb'

const sha = 'a'.repeat(40)
const builtSha = 'b'.repeat(40)
const tree = 'c'.repeat(40)
const otherTree = 'd'.repeat(40)
const sn = 'cnb-4fe-1kb34dr64'
const buildUrl = `https://cnb.cool/z-h-ai/polo/-/build/logs/${sn}`

// ---------------------------------------------------------------------------
// 命令构造
// ---------------------------------------------------------------------------

describe('command builders', () => {
  it('push argv targets the named remote with reset-then-append credential helpers', () => {
    const argv = buildPushArgs({
      cnbCli: '/opt/tools/bin/cnb',
      remote: 'cnb',
      branch: 'gate/poo623-smoke',
      sha,
    })
    expect(argv[0]).toBe('git')
    // P2-3（实测）：osxkeychain 等全局 helper 会先于脚本 helper 被调用——
    // 先 -c credential.helper= 置空清掉已累积 helper，再追加一次性 cnb helper。
    const resetAt = argv.indexOf('credential.helper=')
    const cnbHelperAt = argv.indexOf('credential.helper=!/opt/tools/bin/cnb git-credential')
    expect(resetAt).toBeGreaterThanOrEqual(0)
    expect(cnbHelperAt).toBeGreaterThan(resetAt)
    // 推送目标是命名远端（cnb CLI 的 git-credential 按 host 出凭据；URL 形式
    // 的临时远端在 origin→github.com 的仓里查不到 cnb.cool 凭据）。
    expect(argv).toContain('cnb')
    expect(argv).not.toContain(CNB_GIT_URL)
    expect(argv).toContain(`${sha}:refs/heads/gate/poo623-smoke`)
    expect(argv).not.toContain('--force')
  })

  it('push argv adds --force only when asked', () => {
    const argv = buildPushArgs({ cnbCli: 'cnb', remote: 'cnb', branch: 'dev', sha, force: true })
    expect(argv).toContain('--force')
  })

  it('claim argv queries the pushed build by sha and sourceRef', () => {
    const argv = buildClaimArgs({ cnbCli: 'cnb', repo: CNB_REPO, branch: 'dev', sha })
    expect(argv).toEqual([
      'cnb',
      'build',
      'get-build-logs',
      '-v',
      '--repo',
      CNB_REPO,
      '--sha',
      sha,
      '--sourceRef',
      'dev',
    ])
  })

  it('logs-by-sn argv re-reads the build record by sn', () => {
    const argv = buildLogsBySnArgs({ cnbCli: 'cnb', repo: CNB_REPO, sn })
    expect(argv).toEqual([
      'cnb',
      'build',
      'get-build-logs',
      '-v',
      '--repo',
      CNB_REPO,
      '--sn',
      sn,
    ])
  })

  it('poll argv queries build status by sn', () => {
    const argv = buildPollArgs({ cnbCli: 'cnb', repo: CNB_REPO, sn })
    expect(argv).toEqual([
      'cnb',
      'build',
      'get-build-status',
      '-v',
      '--repo',
      CNB_REPO,
      '--sn',
      sn,
    ])
  })
})

// ---------------------------------------------------------------------------
// 分支校验与预算（P2-7 / P2-8）
// ---------------------------------------------------------------------------

describe('branch gate and budgets', () => {
  it('accepts only dev or gate/* branches', () => {
    expect(assertGateBranch('dev')).toBe('dev')
    expect(assertGateBranch('gate/poo623-smoke')).toBe('gate/poo623-smoke')
    expect(() => assertGateBranch('main')).toThrow('gate/*')
    expect(() => assertGateBranch('gatefoo')).toThrow('gate/*')
  })

  it('poll budget covers the pipeline segment budget (>=360 minutes)', () => {
    // 流水线段预算合计 330 分钟（20+30+30+150+90+10），轮询预算必须盖住。
    expect(DEFAULT_TIMEOUT_MINS).toBeGreaterThanOrEqual(360)
    expect(CLAIM_BUDGET_SECS).toBeGreaterThan(0)
  })
})

// ---------------------------------------------------------------------------
// CNB 输出解析（形状取自 2026-12-30 实测响应）
// ---------------------------------------------------------------------------

const STATUS_JSON_RUNNING = JSON.stringify({
  status: 200,
  trace: null,
  contentType: 'application/json; charset=utf-8',
  data: {
    status: 'pending',
    pipelinesStatus: {
      [`${sn}-001`]: {
        id: `${sn}-001`,
        name: 'test-gates',
        status: 'running',
        duration: 0,
        // 实测：get-build-status 的 data 只有 status/pipelinesStatus，无 sha。
      },
    },
  },
})

/** 成功响应带完整阶段明细（数组形）：阶段级闸要求三 gate 段全 success 才放行 GREEN。 */
const STATUS_JSON_SUCCESS = JSON.stringify({
  status: 200,
  data: {
    status: 'success',
    pipelinesStatus: {
      'cnb-x-001': {
        id: 'cnb-x-001',
        name: 'test-gates',
        status: 'success',
        stages: [
          { name: 'toolchain', status: 'success' },
          { name: 'install-deps', status: 'success' },
          { name: 'gate-validate-ci', status: 'success' },
          { name: 'gate-test-lanes', status: 'success' },
          { name: 'gate-isolated', status: 'success' },
          { name: 'summary', status: 'success' },
        ],
      },
    },
  },
})

/** 构建红（测试真红）形状：gate 段照常 exit 0 标 success，红由判定段 summary
 * 的非零退出表达（它失败 → 流水线/构建 error）；stages 为实测数组形 [{name,status,…}]。 */
const STATUS_JSON_FAILURE_WITH_STAGES = JSON.stringify({
  status: 200,
  data: {
    status: 'error',
    pipelinesStatus: {
      'cnb-x-001': {
        id: 'cnb-x-001',
        name: 'test-gates',
        status: 'error',
        stages: [
          { name: 'toolchain', status: 'success' },
          { name: 'install-deps', status: 'success' },
          { name: 'gate-validate-ci', status: 'success' },
          { name: 'gate-test-lanes', status: 'success' },
          { name: 'gate-isolated', status: 'success' },
          { name: 'summary', status: 'error' },
        ],
      },
    },
  },
})

/** 段被超时杀形状（终审点名场景）：构建 error、gate-isolated 段 error——
 * 段没跑完不是测试红，按失联处理。 */
const STATUS_JSON_ISOLATED_KILLED = JSON.stringify({
  status: 200,
  data: {
    status: 'error',
    pipelinesStatus: {
      'cnb-x-001': {
        id: 'cnb-x-001',
        name: 'test-gates',
        status: 'error',
        stages: [
          { name: 'toolchain', status: 'success' },
          { name: 'install-deps', status: 'success' },
          { name: 'gate-validate-ci', status: 'success' },
          { name: 'gate-test-lanes', status: 'success' },
          { name: 'gate-isolated', status: 'error' },
          { name: 'summary', status: 'error' },
        ],
      },
    },
  },
})

/** 等锁超时形状：构建 error 但三个 gate 段没都出现在阶段明细里（不是测试红）。 */
const STATUS_JSON_LOCK_TIMEOUT = JSON.stringify({
  status: 200,
  data: {
    status: 'error',
    pipelinesStatus: {
      'cnb-x-001': {
        id: 'cnb-x-001',
        name: 'test-gates',
        status: 'error',
        stages: [
          { name: 'toolchain', status: 'success' },
          { name: 'install-deps', status: 'success' },
        ],
      },
    },
  },
})

/** 超时归类统一形状：构建与流水线状态都是 success、仅 gate 段明细有 error
 * ——gate 段没跑完不是绿也不报红，按失联处理（终审「任一 gate 段非 success
 * 即失联」）。 */
const STATUS_JSON_SUCCESS_WITH_GATE_ERROR = JSON.stringify({
  status: 200,
  data: {
    status: 'success',
    pipelinesStatus: {
      'cnb-x-001': {
        id: 'cnb-x-001',
        name: 'test-gates',
        status: 'success',
        stages: [
          { name: 'toolchain', status: 'success' },
          { name: 'install-deps', status: 'success' },
          { name: 'gate-validate-ci', status: 'success' },
          { name: 'gate-test-lanes', status: 'error' },
          { name: 'gate-isolated', status: 'success' },
          { name: 'summary', status: 'success' },
        ],
      },
    },
  },
})

/** 阶段级闸兜底形状：构建 status 滞后为 success、gate 三段全 success 但明细
 * 里有 summary:error——gate 段全绿而明细有 error，不放行 GREEN（RED 1）。 */
const STATUS_JSON_SUCCESS_WITH_SUMMARY_ERROR = JSON.stringify({
  status: 200,
  data: {
    status: 'success',
    pipelinesStatus: {
      'cnb-x-001': {
        id: 'cnb-x-001',
        name: 'test-gates',
        status: 'success',
        stages: [
          { name: 'toolchain', status: 'success' },
          { name: 'install-deps', status: 'success' },
          { name: 'gate-validate-ci', status: 'success' },
          { name: 'gate-test-lanes', status: 'success' },
          { name: 'gate-isolated', status: 'success' },
          { name: 'summary', status: 'error' },
        ],
      },
    },
  },
})

/** get-build-logs 实测形状：data.data[0] 带构建号与提交号。 */
const LOGS_JSON_BY_SN = JSON.stringify({
  status: 200,
  data: { data: [{ sn, sha: builtSha, buildLogUrl: buildUrl, status: 'success' }] },
})

describe('cnb output parsing', () => {
  it('parses build status from -v JSON without confusing the HTTP status line', () => {
    const report = parseBuildStatusJson(STATUS_JSON_RUNNING)
    expect(report.status).toBe('running')
    expect(report.pipelines).toEqual([
      { name: 'test-gates', status: 'running', stages: [] },
    ])
    expect(report.sha).toBeUndefined()
    expect(parseBuildStatusJson(STATUS_JSON_SUCCESS).status).toBe('success')
    const failed = parseBuildStatusJson(STATUS_JSON_FAILURE_WITH_STAGES)
    expect(failed.status).toBe('failure')
    expect(failed.pipelines[0]?.stages).toEqual([
      { name: 'toolchain', status: 'success' },
      { name: 'install-deps', status: 'success' },
      { name: 'gate-validate-ci', status: 'success' },
      { name: 'gate-test-lanes', status: 'success' },
      { name: 'gate-isolated', status: 'success' },
      { name: 'summary', status: 'error' },
    ])
  })

  it('treats non-JSON status output as unknown (fail-closed, never a guessed verdict)', () => {
    expect(normalizeBuildStatus('')).toBe('unknown')
    // 实测：-v 的 stdout 恒为单份 JSON 文档；非 JSON＝传输异常，按 unknown
    // （非终态）处理——绝不从文本嗅探一个结论。
    expect(parseBuildStatusJson('status: 200\ncontentType: text\n  status: success\n').status).toBe(
      'unknown',
    )
    expect(parseBuildStatusJson('not json at all')).toEqual({ status: 'unknown', pipelines: [] })
  })

  it('maps every terminal state onto the exit-code contract', () => {
    expect(verdictExitCode('success')).toBe(0)
    expect(verdictExitCode('failure')).toBe(1)
    expect(verdictExitCode('cancel')).toBe(2)
    expect(verdictExitCode('running')).toBe(2)
    expect(verdictExitCode('unknown')).toBe(2)
    expect(statusToVerdict('success')).toBe('GREEN')
    expect(statusToVerdict('failure')).toBe('RED')
    expect(statusToVerdict('cancel')).toBe('LOST')
  })

  it('extracts sn/url/sha from get-build-logs responses (data.data[0] and data array shapes)', () => {
    const fromDataData = parseBuildLogsOutput(LOGS_JSON_BY_SN)
    expect(fromDataData).toEqual({ sn, url: buildUrl, sha: builtSha })
    const fromDataArray = parseBuildLogsOutput(
      JSON.stringify({ status: 200, data: [{ sn: 'cnb-abc-123', sha: builtSha }] }),
    )
    expect(fromDataArray.sn).toBe('cnb-abc-123')
    expect(fromDataArray.sha).toBe(builtSha)
    expect(parseBuildLogsOutput(JSON.stringify({ status: 200, data: { data: [{}] } })).sn).toBeUndefined()
  })

  it('never regex-snatches sn from text (首跑教训：x-cnb-page-size 被抓成 sn=cnb-page-size)', () => {
    // 首跑事故原样回放：构建未登记时接口返回「成功＋空记录」，旧正则从 JSON
    // 头字段 x-cnb-page-size 抓出假 sn。现在结构化记录为空＝空对象（fail-closed）。
    const emptyRegistered = JSON.stringify({
      status: 200,
      header: { 'x-cnb-page': '1', 'x-cnb-page-size': '30', 'x-cnb-total': null },
      data: { hasMore: false, data: [] },
    })
    expect(parseBuildLogsOutput(emptyRegistered)).toEqual({})
    expect(parseBuildLogsOutput(`构建 sn: ${sn}\nhttps://cnb.cool/z-h-ai/polo/-/build/logs/${sn}\n${builtSha}`).sn).toBeUndefined()
    expect(parseBuildLogsOutput('nothing here').sn).toBeUndefined()
  })

  it('lists failures at stage level, falling back to pipeline level', () => {
    const withStages = parseBuildStatusJson(STATUS_JSON_FAILURE_WITH_STAGES)
    expect(buildFailureEntries(withStages)).toEqual(['test-gates/summary:error'])
    const withoutStages = parseBuildStatusJson(
      JSON.stringify({
        status: 200,
        data: {
          status: 'error',
          pipelinesStatus: {
            'cnb-x-001': { id: 'cnb-x-001', name: 'gate-isolated', status: 'error' },
            'cnb-x-002': { id: 'cnb-x-002', name: 'summary', status: 'success' },
          },
        },
      }),
    )
    expect(buildFailureEntries(withoutStages)).toEqual(['gate-isolated:error'])
  })

  it('extracts stage details from array and object-of-strings shapes', () => {
    expect(
      extractStages([{ name: 'toolchain', status: 'success' }, { name: 'lanes', status: 'error' }]),
    ).toEqual([
      { name: 'toolchain', status: 'success' },
      { name: 'lanes', status: 'error' },
    ])
    expect(extractStages({ a: 'success', b: 'error' })).toEqual([
      { name: 'a', status: 'success' },
      { name: 'b', status: 'error' },
    ])
    expect(extractStages(undefined)).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// CLI 真实行为（2026-12-30 实测）：登录判定 / 401 vs 404 / cat-file 换算树
// ---------------------------------------------------------------------------

describe('cnb cli real behaviors', () => {
  it('treats "exit 0 but stdout says 未登录" as logged out', () => {
    expect(isCnbLoggedIn({ code: 0, stdout: '已登录 z-h-ai', stderr: '' })).toBe(true)
    expect(isCnbLoggedIn({ code: 0, stdout: '未登录，请先执行 cnb login', stderr: '' })).toBe(false)
    expect(isCnbLoggedIn({ code: 127, stdout: '', stderr: 'spawn 失败' })).toBe(false)
  })

  it('classifies get-by-id failures: 401=unauthorized, 404=notFound, others=error', () => {
    expect(classifyRepoLookup({ code: 0, stdout: 'ok', stderr: '' })).toBe('ok')
    expect(classifyRepoLookup({ code: 1, stdout: '{"status":401,"data":null}', stderr: '' })).toBe('unauthorized')
    expect(classifyRepoLookup({ code: 1, stdout: '', stderr: 'repo not found (404)' })).toBe('notFound')
    expect(classifyRepoLookup({ code: 7, stdout: '', stderr: 'connection reset' })).toBe('error')
  })

  it('parses the tree line out of git cat-file commit output', () => {
    expect(parseCommitTree(`tree ${otherTree}\nparent 1111111111111111111111111111111111111111\nauthor x\n`)).toBe(otherTree)
    expect(parseCommitTree('no tree here')).toBeUndefined()
  })

  it('resolves the cnb remote from git remote -v, preferring the named cnb remote', () => {
    const list = parseGitRemoteList(
      `origin\thttps://github.com/z-h-ai/polo.git (fetch)\ncnb\thttps://cnb.cool/z-h-ai/polo.git (fetch)\norigin\thttps://github.com/z-h-ai/polo.git (push)`,
    )
    expect(list).toEqual([
      { name: 'origin', url: 'https://github.com/z-h-ai/polo.git' },
      { name: 'cnb', url: 'https://cnb.cool/z-h-ai/polo.git' },
    ])
    expect(resolveCnbRemote(list.map((r) => `${r.name}\t${r.url} (fetch)`).join('\n'), 'cnb.cool')).toEqual({
      name: 'cnb',
      url: CNB_GIT_URL,
    })
    // 没有 cnb 命名远端但另有指向 cnb.cool 的远端：退而用它。
    expect(
      resolveCnbRemote('backup\thttps://cnb.cool/z-h-ai/polo.git (fetch)', 'cnb.cool')?.name,
    ).toBe('backup')
    expect(resolveCnbRemote('origin\thttps://github.com/z-h-ai/polo.git (fetch)', 'cnb.cool')).toBeUndefined()
  })

  it('normalizes a missing binary to exit code 127 (real spawn, no network)', async () => {
    const res = await defaultDeps.exec(['poo623-definitely-missing-binary'])
    expect(res.code).toBe(127)
    expect(res.stderr).toContain('spawn 失败')
    expect(res.stdout).toBe('')
  })
})

// ---------------------------------------------------------------------------
// 四字段与结论行（POO-622 口径）
// ---------------------------------------------------------------------------

describe('four-field summary and conclusion line', () => {
  it('keeps the mac coverage note unified with the doc wording', () => {
    expect(MAC_COVERAGE_NOTE).toBe('不含 macOS 段，mac 结论未覆盖')
  })

  it('carries both verified trees plus the mac coverage note', () => {
    const line = buildConclusionLine({
      verdict: 'GREEN',
      expectedTree: tree,
      builtSha: builtSha,
      builtTree: tree,
      sn,
      url: buildUrl,
    })
    expect(line).toContain(`期望树=${tree}`)
    expect(line).toContain(`构建树=${tree}`)
    expect(line).toContain('CNB_GATE GREEN')
    expect(line).toContain(MAC_COVERAGE_NOTE)
    expect(line).toContain(`sn=${sn}`)
  })

  it('never prints the expected tree as the built tree when unverified', () => {
    const line = buildConclusionLine({ verdict: 'LOST', expectedTree: tree })
    expect(line).toContain('构建树=(未核对)')
    expect(line).toContain('构建=(响应未带)')
    expect(line).toContain('CNB_GATE LOST')
    // 期望树字段只出现一次（不冒充构建树）。
    expect(line.match(new RegExp(tree, 'g'))).toHaveLength(1)
  })

  it('formats the lost four-field line with the unified 失联 word (POO-622 alignment)', () => {
    const line = formatLostSummary({ failures: ['轮询不可达'], logPath: buildUrl })
    expect(line).toContain('总结论=失联')
    expect(line).toContain('段=CNB测试段 失联')
    expect(line).toContain('失败=轮询不可达')
    expect(line).toContain(`日志=${buildUrl}`)
    expect(line).not.toContain('总结论=lost')
    expect(formatLostSummary({ failures: [], logPath: 'x' })).toContain('失败=无')
  })
})

// ---------------------------------------------------------------------------
// 启用指引（POO-621 定案 7：不臆造凭据）
// ---------------------------------------------------------------------------

describe('enable guide', () => {
  it('lists login, web-UI repo creation, named remote, credential helper and dry-run steps', () => {
    const guide = enableGuide({ authMissing: true, cli: 'cnb', repo: CNB_REPO, gitUrl: CNB_GIT_URL })
    expect(guide).toContain('cnb status')
    // 建仓实测（2026-12-30 errcode 10025）：CLI 建仓被高风险门禁拦，指引必须
    // 让用户在网页端亲自建仓，不得给会被拦的 CLI 建仓命令当主路径。
    expect(guide).toContain('网页端')
    expect(guide).toContain('10025')
    expect(guide).toContain('Private')
    expect(guide).not.toContain('repositories create-repo')
    // P1-1：凭据链要求 cnb 命名远端（polo 仓 origin→github.com，仅靠
    // helper 查不到 cnb.cool 凭据）。
    expect(guide).toContain(`git remote add cnb ${CNB_GIT_URL}`)
    expect(guide).toContain('git-credential')
    // P3-7（实测修正）：持久化配方＝先对该键设空串重置再 --add（--unset-all
    // 在键不存在时退出码 5 且清不掉通用 osxkeychain）。
    expect(guide).toContain("credential.https://cnb.cool.helper ''")
    expect(guide).toContain('--add')
    expect(guide).toContain('--dry-run')
    // 指引不携带任何 token 形状的字符串。
    expect(guide).not.toMatch(/token\s*[:=]\s*\S+/i)
  })

  it('names the missing repo for the repo-missing path', () => {
    const guide = enableGuide({ repoMissing: true, cli: 'cnb', repo: CNB_REPO, gitUrl: CNB_GIT_URL })
    expect(guide).toContain(CNB_REPO)
    expect(guide).toContain('不存在或不可见')
  })

  it('names the missing cnb remote for the remote-missing path', () => {
    const guide = enableGuide({ remoteMissing: true, cli: 'cnb', repo: CNB_REPO, gitUrl: CNB_GIT_URL })
    expect(guide).toContain('缺 cnb 命名远端')
    expect(guide).toContain('cnb.cool')
  })
})

// ---------------------------------------------------------------------------
// 小件
// ---------------------------------------------------------------------------

describe('small parts', () => {
  it('resolves the cnb cli: flag beats env beats PATH', () => {
    const previous = process.env.CNB_CLI
    process.env.CNB_CLI = '/from/env/cnb'
    expect(resolveCnbCli()).toBe('/from/env/cnb')
    expect(resolveCnbCli('/from/flag/cnb')).toBe('/from/flag/cnb')
    delete process.env.CNB_CLI
    expect(resolveCnbCli()).toBe('cnb')
    if (previous !== undefined) process.env.CNB_CLI = previous
  })

  it('accepts only 40-hex commit ids', () => {
    expect(assertFullSha('A'.repeat(40))).toBe('a'.repeat(40))
    expect(() => assertFullSha('abc')).toThrow('40 位')
    expect(() => assertFullSha(`${sha}extra`)).toThrow('40 位')
  })

  it('knows the three gate stages for the missing-stage gate', () => {
    expect(GATE_STAGE_NAMES).toEqual(['gate-validate-ci', 'gate-test-lanes', 'gate-isolated'])
  })

  it('extracts --cnb-cli from argv for the top-level guide (space and equals forms)', () => {
    expect(cnbCliFromArgv(['--branch', 'dev', '--cnb-cli', '/x/cnb'])).toBe('/x/cnb')
    expect(cnbCliFromArgv(['--branch', 'dev', '--cnb-cli=/y/cnb'])).toBe('/y/cnb')
    expect(cnbCliFromArgv(['--branch', 'dev'])).toBeUndefined()
    expect(cnbCliFromArgv(['--cnb-cli'])).toBeUndefined()
    expect(cnbCliFromArgv(['--cnb-cli='])).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// run() 真实路径（按子命令分发的注入 mock；出口码 0/1/2 端到端）
// ---------------------------------------------------------------------------

type Handler = (cmd: string[]) => ExecResult
interface Route {
  match: (cmd: string[]) => boolean
  handler: Handler
}

function j(cmd: string[]): string {
  return cmd.join(' ')
}
const isRevParseHead = (c: string[]) => j(c) === 'git rev-parse HEAD'
const isRevParseAbbrev = (c: string[]) => j(c) === 'git rev-parse --abbrev-ref HEAD'
const isRevParseTree = (c: string[]) => c[1] === 'rev-parse' && (c[2] ?? '').endsWith('^{tree}')
// POO-628 机器守卫：被推提交与 origin/dev 的 .cnb.yml blob 核对（两处 rev-parse）。
const isRevParseCnbYml = (c: string[]) => c[1] === 'rev-parse' && (c[2] ?? '').endsWith(':.cnb.yml')
const isRemoteV = (c: string[]) => j(c) === 'git remote -v'
const isPush = (c: string[]) => c[0] === 'git' && c.includes('push')
const isCatFile = (c: string[]) => c[1] === 'cat-file' && c[2] === 'commit'
const isCnbStatus = (c: string[]) => j(c) === 'cnb status'
const isGetById = (c: string[]) => j(c).startsWith('cnb repositories get-by-id')
const isClaim = (c: string[]) => j(c).startsWith('cnb build get-build-logs') && c.includes('--sha')
const isLogsBySn = (c: string[]) => j(c).startsWith('cnb build get-build-logs') && c.includes('--sn')
const isPoll = (c: string[]) => j(c).startsWith('cnb build get-build-status')

function ok(stdout = ''): ExecResult {
  return { code: 0, stdout, stderr: '' }
}

const LOGIN_OK = ok('已登录 z-h-ai')
const REPO_OK = ok(JSON.stringify({ status: 200, data: { path: CNB_REPO } }))
const REMOTE_WITH_CNB = `origin\thttps://github.com/z-h-ai/polo.git (fetch)\ncnb\t${CNB_GIT_URL} (fetch)`

function routerDeps(routes: Route[]): {
  deps: RunDeps
  calls: string[][]
  lines: string[]
} {
  const calls: string[][] = []
  const lines: string[] = []
  let clock = 0
  const exec: Exec = async (cmd) => {
    calls.push(cmd)
    const route = routes.find((r) => r.match(cmd))
    if (!route) throw new Error(`unexpected exec: ${j(cmd)}`)
    return route.handler(cmd)
  }
  return {
    deps: {
      exec,
      // sleep 推进假时钟：等待超时用例靠它走完预算，测试瞬时完成。
      sleep: async (ms) => {
        clock += ms
      },
      now: () => clock,
      log: (l) => lines.push(l),
    },
    calls,
    lines,
  }
}

/**
 * build/logs -v 夹具（2026-12-30 首跑实测形状）：stdout 单份 JSON 文档，
 * 载荷在 data.data（记录数组，顶层 hasMore/timestamp），记录字段
 * sn/sha/status/event/sourceRef/createTime/buildLogUrl。
 * 认领匹配要求 sha 完全相等＋sourceRef=分支＋event=push——run() 夹具里
 * 分支恒为 dev，commitSha 缺省时不带 sha 字段（「响应未带 sha」容错面钉）。
 */
function claimJson(buildSn: string, commitSha: string | undefined, branch = 'dev'): string {
  return JSON.stringify({
    status: 200,
    trace: null,
    header: { 'x-cnb-page': '1', 'x-cnb-page-size': '30', 'x-cnb-total': null },
    contentType: 'application/json; charset=utf-8',
    data: {
      hasMore: false,
      timestamp: 1798650651242,
      data: [
        {
          sn: buildSn,
          createTime: '2026-12-30T17:09:17.000Z',
          status: 'pending',
          event: 'push',
          sourceRef: branch,
          targetRef: branch,
          ...(commitSha !== undefined ? { sha: commitSha } : {}),
          buildLogUrl: `https://cnb.cool/z-h-ai/polo/-/build/logs/${buildSn}`,
        },
      ],
    },
  })
}

describe('run() dry-run contract', () => {
  it('only runs local read-only git queries and never touches cnb or the remote', async () => {
    const { deps, calls, lines } = routerDeps([
      { match: isRevParseHead, handler: () => ok(`${sha}\n`) },
      { match: isRevParseTree, handler: () => ok(`${tree}\n`) },
      // 守卫比对：被推提交与 dev 的 .cnb.yml blob 相等（夹具同值＝放行）。
      { match: isRevParseCnbYml, handler: () => ok(`poo628guardblob${'0'.repeat(28)}\n`) },
      { match: isRemoteV, handler: () => ok(REMOTE_WITH_CNB) },
    ])
    const code = await run(['--dry-run', '--branch', 'gate/poo623-smoke'], deps)
    expect(code).toBe(0)
    // 只允许 git 本地只读查询；不允许任何 cnb 调用、任何 push。
    for (const cmd of calls) {
      expect(cmd[0]).toBe('git')
      expect(cmd).not.toContain('push')
    }
    const out = lines.join('\n')
    expect(out).toContain('未写任何远端')
    expect(out).toContain(`期望树=${tree}`)
    expect(out).toContain(`--sha ${sha}`)
    // 新机制进计划：命名远端推送、get-build-logs 认领、树绑定说明。
    expect(out).toContain('get-build-logs')
    expect(out).toContain('cnb')
    expect(out).not.toContain('start-build')
    // 远端已配时不出现「未配」提示。
    expect(out).not.toContain('尚未配置指向 cnb.cool 的远端')
  })

  it('still exits 0 without a cnb remote but notes that dry-run is local-only', async () => {
    const { deps, lines } = routerDeps([
      { match: isRevParseHead, handler: () => ok(`${sha}\n`) },
      { match: isRevParseTree, handler: () => ok(`${tree}\n`) },
      // 守卫比对：被推提交与 dev 的 .cnb.yml blob 相等（夹具同值＝放行）。
      { match: isRevParseCnbYml, handler: () => ok(`poo628guardblob${'0'.repeat(28)}\n`) },
      { match: isRemoteV, handler: () => ok('origin\thttps://github.com/z-h-ai/polo.git (fetch)') },
    ])
    const code = await run(['--dry-run', '--branch', 'dev'], deps)
    // 退出仍 0（dry-run 零写入自检，「尚未启用」不该和「计划有误」混码），
    // 但必须注明远端未配、dry-run 仅本地。
    expect(code).toBe(0)
    const out = lines.join('\n')
    expect(out).toContain('尚未配置指向 cnb.cool 的远端')
    expect(out).toContain('dry-run 仅本地自检')
  })

  it('exits 2 with usage help on unknown flags', async () => {
    const { deps, lines } = routerDeps([])
    const code = await run(['--no-such-flag'], deps)
    expect(code).toBe(2)
    expect(lines.join('\n')).toContain('用法')
  })
})

// ---------------------------------------------------------------------------
// .cnb.yml 结构钉（P0 复核）：判定段必须在 stages，endStages 只保底不判定
// ---------------------------------------------------------------------------

describe('.cnb.yml pinned structure', () => {
  const ymlPath = join(import.meta.dir, '..', '.cnb.yml')

  it('keeps the judging summary ($GREEN -eq 3) in stages for both pipelines, never in endStages', async () => {
    const doc = load(await Bun.file(ymlPath).text()) as Record<
      string,
      Record<string, Array<Record<string, any>>>
    >
    // ② 每分支键事件集合恰为 ['push']（拦 api_trigger_gate 复辟）。
    expect(Object.keys(doc)).toEqual(['dev', 'gate/*'])
    for (const branch of ['dev', 'gate/*']) {
      expect(Object.keys(doc[branch] ?? {})).toEqual(['push'])
      const pipelines = doc[branch]?.push ?? []
      expect(pipelines.length).toBe(1)
      const pipeline = pipelines[0] as Record<string, any>
      // 判定段（含 [ "$GREEN" -eq 3 ] 非零退出判定）在 stages 末尾，且只有一段。
      const stageScripts = (pipeline.stages as Array<Record<string, string>>).map((s) => s.script ?? '')
      const judges = stageScripts.filter((s) => s.includes('[ "$GREEN" -eq 3 ]'))
      expect(judges).toHaveLength(1)
      expect(stageScripts[stageScripts.length - 1]).toContain('[ "$GREEN" -eq 3 ]')
      // ① 末段脚本最后一个非空行严格等于判定表达式（拦「行尾 || true」与
      // 「行后加 exit 0」两种让判定退化为摆设的逃逸）。
      const lastStageLines = (stageScripts[stageScripts.length - 1] ?? '')
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length > 0)
      expect(lastStageLines[lastStageLines.length - 1]).toBe('[ "$GREEN" -eq 3 ]')
      // endStages 只做保底倾倒与信息性汇总：不含判定表达式，含补 cat 逻辑。
      const endScripts = (pipeline.endStages as Array<Record<string, string>>).map((s) => s.script ?? '')
      expect(endScripts.join('\n')).not.toContain('-eq 3')
      expect(endScripts.join('\n')).toContain('cat "$LOG"')
      // ③ 每个 gate 段先写 rc 再 cat、末行 exit 0（rc 先落盘，倾倒被杀不丢退出码）。
      // POO-673：rc/dumped 文件名必须键控（gate-rc-${SN}-<段>.txt）——裸相对
      // 路径会读到跨 runner/旧构建的残留文件（2026-12-31 班 0/3 假红事故）。
      const stageByName = new Map(
        (pipeline.stages as Array<Record<string, string>>).map((s) => [s.name, s.script ?? '']),
      )
      const stageEntries = new Map(
        (pipeline.stages as Array<Record<string, any>>).map((s) => [s.name, s]),
      )
      for (const name of GATE_STAGE_NAMES) {
        const script = stageByName.get(name)
        expect(script).toBeDefined()
        const lines = (script ?? '').split('\n').map((l) => l.trim()).filter((l) => l.length > 0)
        const suffix = name === 'gate-validate-ci' ? 'validate' : name === 'gate-test-lanes' ? 'lanes' : 'isolated'
        const rcAt = lines.findIndex((l) => l.startsWith('echo "$RC" > ') && l.includes('gate-rc-${SN}-'))
        const catAt = lines.findIndex((l) => l.startsWith(`cat gate-${suffix}.log`))
        expect(rcAt).toBeGreaterThanOrEqual(0)
        expect(catAt).toBeGreaterThan(rcAt)
        expect(lines[lines.length - 1]).toBe('exit 0')
        // 键控三件套：SN 取自构建唯一键 env（CNB_BUILD_ID，探针实证）、键缺失时
        // 段拒绝执行（fail-safe 早红）、rc 与 dumped 哨兵都带键（证据层）。
        expect(script).toContain('SN="${CNB_BUILD_ID:-')
        expect(script).toContain('构建唯一键 env 未注入')
        expect(script).toContain(`gate-dumped-\${SN}-`)
        // POO-678 判定面：每段必须经 ##[set-output] 上报 rc 与流水号哨兵（先于
        // cat 倾倒），并经段级 exports 映射到 GATE_RC_*/GATE_RUN_* 流水线级
        // 环境变量（控制面跨节点传给 summary——键控文件只作证据层）。
        expect(script).toContain('##[set-output rc_')
        expect(script).toContain('##[set-output run_')
        const exportsMap = (stageEntries.get(name)?.exports ?? {}) as Record<string, string>
        expect(exportsMap).toEqual({
          [`rc_${suffix}`]: `GATE_RC_${suffix.toUpperCase()}`,
          [`run_${suffix}`]: `GATE_RUN_${suffix.toUpperCase()}`,
        })
        // 判定段（summary）只读 env 上报：含 GATE_RC_*/GATE_RUN_* 取参、SN 同源
        // 哨兵比对（run-id 不匹配按红计）；绝不引用任何键控 rc 文件名——键控
        // 文件的判定职能由 env 通道取代（跨节点不可见面由 env 消灭，POO-678）。
        expect(stageScripts[stageScripts.length - 1]).toContain('GATE_RC_')
        expect(stageScripts[stageScripts.length - 1]).toContain('GATE_RUN_')
        expect(stageScripts[stageScripts.length - 1]).toContain('run-id 哨兵不匹配')
        expect(stageScripts[stageScripts.length - 1]).not.toContain('gate-rc-${SN}-')
        // endStages 保底倾倒仍按键控文件判断（信息性，不判定）。
        expect(endScripts.join('\n')).toContain('gate-rc-${SN}-')
      }
    }
  })
})

describe('run() real path: enablement failures exit 2 with the guide', () => {
  it('treats "cnb status exits 0 but 未登录" as logged out, without pushing', async () => {
    const { deps, calls, lines } = routerDeps([
      { match: isRevParseHead, handler: () => ok(`${sha}\n`) },
      { match: isRevParseAbbrev, handler: () => ok('dev\n') },
      { match: isRevParseTree, handler: () => ok(`${tree}\n`) },
      // 守卫比对：被推提交与 dev 的 .cnb.yml blob 相等（夹具同值＝放行）。
      { match: isRevParseCnbYml, handler: () => ok(`poo628guardblob${'0'.repeat(28)}\n`) },
      { match: isCnbStatus, handler: () => ok('未登录，请先 cnb login') }, // 实测行为：退出码 0
    ])
    const code = await run([], deps)
    expect(code).toBe(2)
    expect(lines.join('\n')).toContain('CNB 备援尚未启用')
    expect(lines.join('\n')).toContain('cnb login')
    expect(calls.some((cmd) => cmd.includes('push'))).toBe(false)
    expect(calls.some((cmd) => isClaim(cmd))).toBe(false)
  })

  it('exits 2 with the guide when the cnb binary is missing (127)', async () => {
    const { deps, lines } = routerDeps([
      { match: isRevParseHead, handler: () => ok(`${sha}\n`) },
      { match: isRevParseAbbrev, handler: () => ok('dev\n') },
      { match: isRevParseTree, handler: () => ok(`${tree}\n`) },
      // 守卫比对：被推提交与 dev 的 .cnb.yml blob 相等（夹具同值＝放行）。
      { match: isRevParseCnbYml, handler: () => ok(`poo628guardblob${'0'.repeat(28)}\n`) },
      { match: isCnbStatus, handler: () => ({ code: 127, stdout: '', stderr: 'spawn 失败' }) },
    ])
    const code = await run([], deps)
    expect(code).toBe(2)
    expect(lines.join('\n')).toContain('CNB 备援尚未启用')
    expect(lines.join('\n')).toContain('cnb login')
  })

  it('exits 2 with the login guide on get-by-id 401', async () => {
    const { deps, lines } = routerDeps([
      { match: isRevParseHead, handler: () => ok(`${sha}\n`) },
      { match: isRevParseAbbrev, handler: () => ok('dev\n') },
      { match: isRevParseTree, handler: () => ok(`${tree}\n`) },
      // 守卫比对：被推提交与 dev 的 .cnb.yml blob 相等（夹具同值＝放行）。
      { match: isRevParseCnbYml, handler: () => ok(`poo628guardblob${'0'.repeat(28)}\n`) },
      { match: isCnbStatus, handler: () => LOGIN_OK },
      { match: isGetById, handler: () => ({ code: 1, stdout: '{"status":401,"data":null}', stderr: '' }) },
    ])
    const code = await run([], deps)
    expect(code).toBe(2)
    expect(lines.join('\n')).toContain('未登录或不可用')
  })

  it('exits 2 with the repo guide on get-by-id 404', async () => {
    const { deps, lines } = routerDeps([
      { match: isRevParseHead, handler: () => ok(`${sha}\n`) },
      { match: isRevParseAbbrev, handler: () => ok('dev\n') },
      { match: isRevParseTree, handler: () => ok(`${tree}\n`) },
      // 守卫比对：被推提交与 dev 的 .cnb.yml blob 相等（夹具同值＝放行）。
      { match: isRevParseCnbYml, handler: () => ok(`poo628guardblob${'0'.repeat(28)}\n`) },
      { match: isCnbStatus, handler: () => LOGIN_OK },
      { match: isGetById, handler: () => ({ code: 1, stdout: '', stderr: '{"status":404}' }) },
    ])
    const code = await run([], deps)
    expect(code).toBe(2)
    expect(lines.join('\n')).toContain(`${CNB_REPO} 不存在或不可见`)
  })

  it('exits 2 with the guide when no remote points at cnb.cool', async () => {
    const { deps, lines } = routerDeps([
      { match: isRevParseHead, handler: () => ok(`${sha}\n`) },
      { match: isRevParseAbbrev, handler: () => ok('dev\n') },
      { match: isRevParseTree, handler: () => ok(`${tree}\n`) },
      // 守卫比对：被推提交与 dev 的 .cnb.yml blob 相等（夹具同值＝放行）。
      { match: isRevParseCnbYml, handler: () => ok(`poo628guardblob${'0'.repeat(28)}\n`) },
      { match: isCnbStatus, handler: () => LOGIN_OK },
      { match: isGetById, handler: () => REPO_OK },
      { match: isRemoteV, handler: () => ok('origin\thttps://github.com/z-h-ai/polo.git (fetch)') },
    ])
    const code = await run([], deps)
    expect(code).toBe(2)
    const out = lines.join('\n')
    expect(out).toContain('缺 cnb 命名远端')
    expect(out).toContain(`git remote add cnb ${CNB_GIT_URL}`)
  })

  it('exits 2 with the guide when the push is rejected', async () => {
    const { deps, calls, lines } = routerDeps([
      { match: isRevParseHead, handler: () => ok(`${sha}\n`) },
      { match: isRevParseAbbrev, handler: () => ok('dev\n') },
      { match: isRevParseTree, handler: () => ok(`${tree}\n`) },
      // 守卫比对：被推提交与 dev 的 .cnb.yml blob 相等（夹具同值＝放行）。
      { match: isRevParseCnbYml, handler: () => ok(`poo628guardblob${'0'.repeat(28)}\n`) },
      { match: isCnbStatus, handler: () => LOGIN_OK },
      { match: isGetById, handler: () => REPO_OK },
      { match: isRemoteV, handler: () => ok(REMOTE_WITH_CNB) },
      { match: isPush, handler: () => ({ code: 1, stdout: '', stderr: '! [rejected] dev -> dev' }) },
    ])
    const code = await run([], deps)
    expect(code).toBe(2)
    expect(lines.join('\n')).toContain('直推被拒')
    // 推送走命名远端 cnb，且仍是一次性 -c credential helper。
    const push = calls.find(isPush)
    expect(push).toContain('cnb')
    expect(push?.some((a) => a.startsWith('credential.helper=!'))).toBe(true)
    expect(calls.some(isClaim)).toBe(false)
  })
})

describe('run() real path: branch validation', () => {
  it('rejects branches outside dev|gate/* with exit 2', async () => {
    const { deps, lines } = routerDeps([
      { match: isRevParseHead, handler: () => ok(`${sha}\n`) },
      { match: isRevParseAbbrev, handler: () => ok('dev\n') },
      { match: isRevParseTree, handler: () => ok(`${tree}\n`) },
      // 守卫比对：被推提交与 dev 的 .cnb.yml blob 相等（夹具同值＝放行）。
      { match: isRevParseCnbYml, handler: () => ok(`poo628guardblob${'0'.repeat(28)}\n`) },
    ])
    const code = await run(['--branch', 'main'], deps)
    expect(code).toBe(2)
    expect(lines.join('\n')).toContain('不在流水线分支键上')
  })

  it('errors out instead of silently falling back to dev when the branch is unreadable', async () => {
    const { deps, calls, lines } = routerDeps([
      { match: isRevParseHead, handler: () => ok(`${sha}\n`) },
      { match: isRevParseAbbrev, handler: () => ({ code: 128, stdout: '', stderr: 'fatal' }) },
    ])
    const code = await run([], deps)
    expect(code).toBe(2)
    expect(lines.join('\n')).toContain('无法确定当前分支')
    // 不存在静默 dev 回落：既无 push 也无后续 cnb 调用。
    expect(calls.some(isPush)).toBe(false)
    expect(calls.some(isCnbStatus)).toBe(false)
  })
})

describe('run() real path: terminal outcomes (exit 0/1/2)', () => {
  function happyPathRoutes(overrides: {
    poll: () => ExecResult
    logsBySn?: () => ExecResult
    catFile?: (cmd: string[]) => ExecResult
  }): Route[] {
    return [
      { match: isRevParseHead, handler: () => ok(`${sha}\n`) },
      { match: isRevParseAbbrev, handler: () => ok('dev\n') },
      { match: isRevParseTree, handler: () => ok(`${tree}\n`) },
      // 守卫比对：被推提交与 dev 的 .cnb.yml blob 相等（夹具同值＝放行）。
      { match: isRevParseCnbYml, handler: () => ok(`poo628guardblob${'0'.repeat(28)}\n`) },
      { match: isCnbStatus, handler: () => LOGIN_OK },
      { match: isGetById, handler: () => REPO_OK },
      { match: isRemoteV, handler: () => ok(REMOTE_WITH_CNB) },
      { match: isPush, handler: () => ok() },
      { match: isClaim, handler: () => ok(claimJson(sn, sha)) },
      { match: isPoll, handler: overrides.poll },
      {
        match: isLogsBySn,
        handler: overrides.logsBySn ?? (() => ok(claimJson(sn, builtSha))),
      },
      {
        match: isCatFile,
        handler: overrides.catFile ?? (() => ok(`tree ${tree}\nparent 1111111111111111111111111111111111111111\n`)),
      },
    ]
  }

  it('goes green when the poll succeeds and the built tree matches (exit 0)', async () => {
    const { deps, lines } = routerDeps(
      happyPathRoutes({
        poll: () => ok(STATUS_JSON_SUCCESS),
      }),
    )
    const code = await run([], deps)
    expect(code).toBe(0)
    const out = lines.join('\n')
    expect(out).toContain('总结论=green')
    expect(out).toContain('CNB_GATE GREEN')
    // 树绑定走真实核对路径：结论行的构建树来自 cat-file 换算，不再是期望树冒充。
    expect(out).toContain(`构建树=${tree}`)
    expect(out).toContain(`构建=${builtSha}`)
    expect(out).toContain(MAC_COVERAGE_NOTE)
  })

  it('goes red with stage-level failures when the poll fails (exit 1)', async () => {
    const { deps, lines } = routerDeps(
      happyPathRoutes({
        poll: () => ok(STATUS_JSON_FAILURE_WITH_STAGES),
      }),
    )
    const code = await run([], deps)
    expect(code).toBe(1)
    const out = lines.join('\n')
    expect(out).toContain('总结论=red')
    expect(out).toContain('CNB_GATE RED')
    // P2-10：失败清单列到阶段级（红来自判定段 summary 的退出码）。
    expect(out).toContain('test-gates/summary:error')
  })

  it('goes red on a tree mismatch even when the build succeeded (exit 1)', async () => {
    const { deps, lines } = routerDeps(
      happyPathRoutes({
        poll: () => ok(STATUS_JSON_SUCCESS),
        catFile: () => ok(`tree ${otherTree}\n`),
      }),
    )
    const code = await run([], deps)
    expect(code).toBe(1)
    const out = lines.join('\n')
    expect(out).toContain('CNB_GATE RED')
    expect(out).toContain(`树不匹配 期望=${tree} 构建=${otherTree}`)
  })

  it('refuses GREEN when the built tree cannot be verified (exit 2, lost)', async () => {
    const { deps, lines } = routerDeps(
      happyPathRoutes({
        poll: () => ok(STATUS_JSON_SUCCESS),
        logsBySn: () => ok(claimJson(sn, undefined)), // 响应不带 sha（容错面）
        catFile: () => ({ code: 128, stdout: '', stderr: 'not a valid object' }),
      }),
    )
    const code = await run([], deps)
    expect(code).toBe(2)
    const out = lines.join('\n')
    expect(out).toContain('构建树未核对')
    expect(out).toContain('总结论=失联')
    expect(out).toContain('构建树=(未核对)')
    expect(out).not.toContain('CNB_GATE GREEN')
  })

  it('goes red (exit 1) when the build is red even if the sha lookup fails (P3-6)', async () => {
    // 树核对只在成功路径强制：构建本身红、终态查不到 sha → RED 1，不是 LOST。
    const { deps, lines } = routerDeps(
      happyPathRoutes({
        poll: () => ok(STATUS_JSON_FAILURE_WITH_STAGES),
        logsBySn: () => ok(claimJson(sn, undefined)),
        catFile: () => ({ code: 128, stdout: '', stderr: 'not a valid object' }),
      }),
    )
    const code = await run([], deps)
    expect(code).toBe(1)
    const out = lines.join('\n')
    expect(out).toContain('总结论=red')
    expect(out).toContain('CNB_GATE RED')
    expect(out).toContain('test-gates/summary:error')
    expect(out).not.toContain('总结论=失联')
  })

  it('adds the tree mismatch entry to the failure list when the build is red (P3-4)', async () => {
    const { deps, lines } = routerDeps(
      happyPathRoutes({
        poll: () => ok(STATUS_JSON_FAILURE_WITH_STAGES),
        catFile: () => ok(`tree ${otherTree}\n`),
      }),
    )
    const code = await run([], deps)
    expect(code).toBe(1)
    const out = lines.join('\n')
    expect(out).toContain(`树不匹配 期望=${tree} 构建=${otherTree}`)
    expect(out).toContain('test-gates/summary:error')
    expect(out.indexOf('树不匹配')).toBeLessThan(out.indexOf('test-gates/summary:error'))
  })

  it('treats a killed gate stage as lost even when the build is red (terminal review)', async () => {
    // 终审点名场景：gate-isolated 被超时杀——段没跑完不是测试红，判失联。
    const { deps, lines } = routerDeps(
      happyPathRoutes({
        poll: () => ok(STATUS_JSON_ISOLATED_KILLED),
      }),
    )
    const code = await run([], deps)
    expect(code).toBe(2)
    const out = lines.join('\n')
    expect(out).toContain('gate-isolated=error')
    expect(out).toContain('总结论=失联')
    expect(out).not.toContain('总结论=red')
  })

  it('treats a gate-stage error as lost even when build status says success (P3-3)', async () => {
    // 任一 gate 段非 success 即失联（构建 status 滞后为 success 也不放行、不报红）。
    const { deps, lines } = routerDeps(
      happyPathRoutes({
        poll: () => ok(STATUS_JSON_SUCCESS_WITH_GATE_ERROR),
      }),
    )
    const code = await run([], deps)
    expect(code).toBe(2)
    const out = lines.join('\n')
    expect(out).toContain('gate-test-lanes=error')
    expect(out).toContain('总结论=失联')
    expect(out).not.toContain('CNB_GATE GREEN')
    expect(out).not.toContain('总结论=red')
  })

  it('goes red (exit 1) via the stage-level gate when gate stages pass but summary errored (P0 fallback)', async () => {
    // gate 三段全 success 而明细里仍有 error（summary 段）且构建 status 滞后
    // 为 success——阶段级闸兜底，绝不放行 GREEN。
    const { deps, lines } = routerDeps(
      happyPathRoutes({
        poll: () => ok(STATUS_JSON_SUCCESS_WITH_SUMMARY_ERROR),
      }),
    )
    const code = await run([], deps)
    expect(code).toBe(1)
    const out = lines.join('\n')
    expect(out).toContain('总结论=red')
    expect(out).toContain('CNB_GATE RED')
    expect(out).toContain('test-gates/summary:error')
    expect(out).not.toContain('CNB_GATE GREEN')
  })

  it('treats missing gate stages as lost, not red (lock-wait timeout, exit 2)', async () => {
    const { deps, lines } = routerDeps(
      happyPathRoutes({
        poll: () => ok(STATUS_JSON_LOCK_TIMEOUT),
      }),
    )
    const code = await run([], deps)
    expect(code).toBe(2)
    const out = lines.join('\n')
    expect(out).toContain('gate 段未全部成功')
    expect(out).toContain('gate-validate-ci=(明细缺失)')
    expect(out).toContain('gate-test-lanes=(明细缺失)')
    expect(out).toContain('gate-isolated=(明细缺失)')
    expect(out).toContain('总结论=失联')
    expect(out).not.toContain('总结论=red')
  })

  it('converts repeated poll failures into lost (exit 2)', async () => {
    let polls = 0
    const { deps, lines } = routerDeps(
      happyPathRoutes({
        poll: () => {
          polls++
          return { code: 1, stdout: '', stderr: 'network unreachable' }
        },
      }),
    )
    const code = await run([], deps)
    expect(code).toBe(2)
    expect(polls).toBe(4) // 容忍 3 次以内，第 4 次判失联
    const out = lines.join('\n')
    expect(out).toContain('总结论=失联')
    expect(out).toContain('轮询不可达')
    expect(out).toContain('CNB_GATE LOST')
    expect(out).toContain('构建树=(未核对)')
  })

  it('reports lost on poll timeout within the budget (exit 2)', async () => {
    let polls = 0
    const { deps, lines } = routerDeps(
      happyPathRoutes({
        poll: () => {
          polls++
          return ok(STATUS_JSON_RUNNING)
        },
      }),
    )
    const code = await run(['--timeout-mins', '1', '--poll-secs', '30'], deps)
    expect(code).toBe(2)
    expect(polls).toBe(2) // sleep 推进假时钟：第 3 轮已越界
    const out = lines.join('\n')
    expect(out).toContain('总结论=失联')
    expect(out).toContain('等待超时（1 分钟）')
  })
})

// ---------------------------------------------------------------------------
// POO-673 --reclaim-new：同 sha 重推不触发新构建（git up-to-date，无 push
// 事件），推前快照＋只认推后新增的构建；捞不到＝显性失联＋重跑指引，绝不
// 把旧构建结论冒充「重跑了一轮」。缺省（不加参数）认领语义不变。
// ---------------------------------------------------------------------------
describe('run() real path: --reclaim-new (POO-673 reclaim semantics)', () => {
  const oldSn = 'cnb-old-1kb34dr64'
  const newSn = 'cnb-new-1kb34dr64'

  function reclaimRoutes(overrides: { claim: () => ExecResult }): Route[] {
    return [
      { match: isRevParseHead, handler: () => ok(`${sha}\n`) },
      { match: isRevParseAbbrev, handler: () => ok('gate/rerun\n') },
      { match: isRevParseTree, handler: () => ok(`${tree}\n`) },
      { match: isRevParseCnbYml, handler: () => ok(`poo628guardblob${'0'.repeat(28)}\n`) },
      { match: isCnbStatus, handler: () => LOGIN_OK },
      { match: isGetById, handler: () => REPO_OK },
      { match: isRemoteV, handler: () => ok(REMOTE_WITH_CNB) },
      { match: isClaim, handler: overrides.claim },
      { match: isPush, handler: () => ok() },
      { match: isPoll, handler: () => ok(STATUS_JSON_SUCCESS) },
      { match: isLogsBySn, handler: () => ok(claimJson(newSn, builtSha, 'gate/rerun')) },
      { match: isCatFile, handler: () => ok(`tree ${tree}\n`) },
    ]
  }

  it('goes green when the push creates a new build (snapshot excludes pre-existing sns)', async () => {
    let claimCalls = 0
    const { deps, lines } = routerDeps(
      reclaimRoutes({
        claim: () => {
          claimCalls++
          // 第 1 次＝推前快照（只有旧构建）；其后＝认领查询（新一轮已登记）。
          return claimCalls === 1 ? ok(claimJson(oldSn, sha, "gate/rerun")) : ok(claimJson(newSn, sha, "gate/rerun"))
        },
      }),
    )
    const code = await run(['--branch', 'gate/rerun', '--reclaim-new'], deps)
    expect(code).toBe(0)
    const out = lines.join('\n')
    expect(out).toContain('--reclaim-new：推前已有 1 条同构建')
    expect(out).toContain(`已认领构建 sn=${newSn}`)
    expect(out).toContain('CNB_GATE GREEN')
    // 旧构建 sn 不可能被当作认领结果。
    expect(out).not.toContain(`已认领构建 sn=${oldSn}`)
  })

  it('stays lost with rerun guidance when no new build appears (same-sha push is a no-op, exit 2)', async () => {
    let claimCalls = 0
    const { deps, lines } = routerDeps(
      reclaimRoutes({
        claim: () => {
          claimCalls++
          // 快照与之后的认领查询永远只有旧构建＝推送没触发新构建。
          return ok(claimJson(oldSn, sha, "gate/rerun"))
        },
      }),
    )
    const code = await run(['--branch', 'gate/rerun', '--reclaim-new', '--poll-secs', '30'], deps)
    expect(code).toBe(2)
    const out = lines.join('\n')
    expect(out).toContain('未等到「推后新增的构建」')
    expect(out).toContain('换一个 gate 分支名')
    expect(out).toContain('追加新提交')
    expect(out).toContain('去掉 --reclaim-new')
    expect(out).toContain('总结论=失联')
    expect(claimCalls).toBeGreaterThan(1) // 快照＋认领预算内反复查询
  })

  it('refuses to run when the pre-push snapshot cannot be read (cannot promise "new build only", exit 2)', async () => {
    const { deps, calls, lines } = routerDeps(
      reclaimRoutes({
        claim: () => ({ code: 1, stdout: '', stderr: 'api unreachable' }),
      }),
    )
    const code = await run(['--branch', 'gate/rerun', '--reclaim-new', '--poll-secs', '1'], deps)
    expect(code).toBe(2)
    const out = lines.join('\n')
    expect(out).toContain('推前快照查询连续失败')
    expect(out).toContain('总结论=失联')
    // 快照失败必须在推送前拦下——全程零 push。
    expect(calls.some(isPush)).toBe(false)
  })

  it('dry-run previews the reclaim-new plan without touching the remote', async () => {
    const { deps, calls, lines } = routerDeps([
      { match: isRevParseHead, handler: () => ok(`${sha}\n`) },
      { match: isRevParseTree, handler: () => ok(`${tree}\n`) },
      { match: isRevParseCnbYml, handler: () => ok(`poo628guardblob${'0'.repeat(28)}\n`) },
      { match: isRemoteV, handler: () => ok(REMOTE_WITH_CNB) },
    ])
    const code = await run(['--dry-run', '--branch', 'gate/rerun', '--reclaim-new'], deps)
    expect(code).toBe(0)
    expect(lines.join('\n')).toContain('--reclaim-new：推前快照同构建 sn')
    for (const cmd of calls) {
      expect(cmd[0]).toBe('git')
      expect(cmd).not.toContain('push')
    }
  })
})

// ---------------------------------------------------------------------------
// POO-628（r3.2 第 2 条）机器守卫：拒推 .cnb.yml blob ≠ origin/dev 的分支。
// ---------------------------------------------------------------------------
describe('cnbYmlGuardVerdict (POO-628 push guard)', () => {
  const blobA = 'a'.repeat(40)
  const blobB = 'b'.repeat(40)

  it('一致＝放行', () => {
    expect(cnbYmlGuardVerdict({ headBlob: blobA, devBlob: blobA })).toEqual({ ok: true })
  })
  it('不一致＝拒推，说明伪造面与「先改 dev」出路，并注明补轮被拒属设计内', () => {
    const verdict = cnbYmlGuardVerdict({ headBlob: blobA, devBlob: blobB })
    expect(verdict.ok).toBe(false)
    if (!verdict.ok) {
      expect(verdict.message).toContain('.cnb.yml 与 origin/dev 不一致')
      expect(verdict.message).toContain('显性可审计伪造')
      expect(verdict.message).toContain('先改 dev')
      expect(verdict.message).toContain('属设计内')
    }
  })
  it('读不到 origin/dev＝拒推（守卫需要比对基准）；被推提交缺 .cnb.yml＝拒推', () => {
    const noDev = cnbYmlGuardVerdict({ headBlob: blobA, devBlob: null })
    expect(noDev.ok).toBe(false)
    if (!noDev.ok) expect(noDev.message).toContain('origin/dev')
    const noHead = cnbYmlGuardVerdict({ headBlob: null, devBlob: blobA })
    expect(noHead.ok).toBe(false)
    if (!noHead.ok) expect(noHead.message).toContain('没有流水线定义')
  })
})

describe('run() real path: .cnb.yml push guard (POO-628)', () => {
  it('refuses the push with exit 2 when the pushed commit .cnb.yml blob differs from origin/dev', async () => {
    // 夹具 sha/tree 只能用十六进制字符（assertFullSha 拒非 hex）。
    const sha = 'c'.repeat(40)
    const tree = 'd'.repeat(40)
    const sn = 'cnb-x-sn1'
    const builtSha = 'e'.repeat(40)
    const routes: Route[] = [
      { match: isRevParseHead, handler: () => ok(`${sha}\n`) },
      { match: isRevParseAbbrev, handler: () => ok('dev\n') },
      { match: isRevParseTree, handler: () => ok(`${tree}\n`) },
      // 守卫夹具：被推提交与 dev 的 blob 不同 → 拒推。
      { match: (c) => c[1] === 'rev-parse' && c[2] === `${sha}:.cnb.yml`, handler: () => ok(`${'a'.repeat(40)}\n`) },
      { match: (c) => c[1] === 'rev-parse' && c[2] === 'origin/dev:.cnb.yml', handler: () => ok(`${'b'.repeat(40)}\n`) },
      { match: isCnbStatus, handler: () => LOGIN_OK },
      { match: isGetById, handler: () => REPO_OK },
      { match: isRemoteV, handler: () => ok(REMOTE_WITH_CNB) },
    ]
    const { deps, lines } = routerDeps(routes)
    const code = await run([], deps)
    expect(code).toBe(2)
    const out = lines.join('\n')
    expect(out).toContain('拒推（POO-628 守卫）')
    expect(out).toContain('.cnb.yml 与 origin/dev 不一致')
  })
})

// ---------------------------------------------------------------------------
// POO-628 首跑实证回写（2026-12-30）：认领解析器按真实 -v 形状收敛。
// 真实链路证据：push/触发/分支键/event 全链工作（sha 4efdc8f3、
// sourceRef gate/first-run-20261230、event=push、status=pending）；
// 唯一 bug＝旧解析器把 CLI -v 输出 JSON 头字段 x-cnb-page-size 抓成
// sn=cnb-page-size（读出明细缺失→LOST）。夹具＝真实响应片段。
// ---------------------------------------------------------------------------
describe('parseBuildClaim（首跑实测口径回写）', () => {
  // 真实响应片段（GET build/logs，Bearer PAT，2026-12-30 实测；sha/分支置换为夹具常量）。
  const realClaimOutput = JSON.stringify({
    status: 200,
    trace: null,
    header: { 'x-cnb-page': '1', 'x-cnb-page-size': '30', 'x-cnb-total': null },
    contentType: 'application/json; charset=utf-8',
    data: {
      hasMore: false,
      timestamp: 1798650651242,
      data: [
        {
          sn: 'cnb-olc-1kb3uqsm0',
          createTime: '2026-12-30T17:09:17.000Z',
          groupName: 'z-h-ai',
          slug: 'z-h-ai/polo',
          sourceSlug: 'z-h-ai/polo',
          userName: 'cnb.bYNqtNUhwFA',
          status: 'pending',
          duration: 94000,
          event: 'push',
          sourceRef: 'dev',
          targetRef: 'dev',
          sha,
          buildLogUrl: `https://cnb.cool/z-h-ai/polo/-/build/logs/cnb-olc-1kb3uqsm0`,
        },
        {
          // api_trigger 造绿样本：start-build 可对任意 sha 造构建，平台强制
          // event 以 api_trigger 开头——认领必须拒收（信任链承重件）。
          sn: 'cnb-olc-api-triggered',
          createTime: '2026-12-30T18:00:00.000Z',
          status: 'success',
          event: 'api_trigger',
          sourceRef: 'dev',
          sha,
          buildLogUrl: 'https://cnb.cool/z-h-ai/polo/-/build/logs/cnb-olc-api-triggered',
        },
      ],
    },
  })

  it('认领匹配 sha+sourceRef+event=push，返回 cnb-olc 格式 sn 与 buildLogUrl', () => {
    const claimed = parseBuildClaim(realClaimOutput, { sha, branch: 'dev' })
    expect(claimed).not.toBeNull()
    expect(claimed!.sn).toBe('cnb-olc-1kb3uqsm0')
    expect(claimed!.sn).toMatch(/^cnb-[a-z0-9]+-[a-z0-9]+$/)
    expect(claimed!.url).toBe(`https://cnb.cool/z-h-ai/polo/-/build/logs/cnb-olc-1kb3uqsm0`)
    expect(claimed!.createTime).toBe('2026-12-30T17:09:17.000Z')
  })

  it('api_trigger 记录（哪怕 success 且 sha/分支匹配）不作证', () => {
    const onlyApiTrigger = JSON.stringify({
      status: 200,
      data: {
        hasMore: false,
        data: [
          {
            sn: 'cnb-olc-api-triggered',
            createTime: '2026-12-30T18:00:00.000Z',
            status: 'success',
            event: 'api_trigger',
            sourceRef: 'dev',
            sha,
          },
        ],
      },
    })
    expect(parseBuildClaim(onlyApiTrigger, { sha, branch: 'dev' })).toBeNull()
  })

  it('sha 或 sourceRef 不匹配＝null；sha 大小写不敏感', () => {
    expect(parseBuildClaim(realClaimOutput, { sha: 'f'.repeat(40), branch: 'dev' })).toBeNull()
    expect(parseBuildClaim(realClaimOutput, { sha, branch: 'gate/first-run-20261230' })).toBeNull()
    const upper = JSON.parse(realClaimOutput)
    upper.data.data[0].sha = sha.toUpperCase()
    expect(parseBuildClaim(JSON.stringify(upper), { sha, branch: 'dev' })?.sn).toBe('cnb-olc-1kb3uqsm0')
  })

  it('多条匹配取 createTime 最新（重跑认领取最新一轮）', () => {
    const two = JSON.parse(realClaimOutput)
    two.data.data.unshift({
      sn: 'cnb-olc-older-round',
      createTime: '2026-12-30T10:00:00.000Z',
      status: 'success',
      event: 'push',
      sourceRef: 'dev',
      sha,
    })
    expect(parseBuildClaim(JSON.stringify(two), { sha, branch: 'dev' })?.sn).toBe('cnb-olc-1kb3uqsm0')
  })

  it('构建未登记（成功＋空记录，首跑事故原样）＝null，绝不为凑 sn 抓 x-cnb-page-size', () => {
    const notRegistered = JSON.stringify({
      status: 200,
      trace: null,
      header: { 'x-cnb-page': '1', 'x-cnb-page-size': '30', 'x-cnb-total': null },
      contentType: 'application/json; charset=utf-8',
      data: { hasMore: false, timestamp: 1798650651242, data: [] },
    })
    expect(parseBuildClaim(notRegistered, { sha, branch: 'dev' })).toBeNull()
    // 事故向量：整个文本里唯一的 cnb-xxx-xxx 形状是头字段名 x-cnb-page-size。
    expect(parseBuildClaim(notRegistered + '\nx-cnb-page-size: 30', { sha, branch: 'dev' })).toBeNull()
  })

  it('非 JSON 输出＝null（fail-closed，不猜）', () => {
    expect(parseBuildClaim('<html>502</html>', { sha, branch: 'dev' })).toBeNull()
    expect(parseBuildClaim('', { sha, branch: 'dev' })).toBeNull()
  })
})

describe('collectClaimSns 与 excludeSns（POO-673 --reclaim-new：同 sha 重推不触发新构建）', () => {
  // 同款实测形状：两条 push 构建同 sha 同分支（旧轮＋新一轮）＋一条 api_trigger。
  function claimListJson(sns: string[]): string {
    return JSON.stringify({
      status: 200,
      data: {
        hasMore: false,
        data: sns.map((s, i) => ({
          sn: s,
          createTime: `2026-12-31T10:0${i}:00.000Z`,
          status: 'success',
          event: 'push',
          sourceRef: 'gate/rerun',
          sha,
        })),
      },
    })
  }
  const mixed = JSON.stringify({
    status: 200,
    data: {
      hasMore: false,
      data: [
        { sn: 'cnb-old-round-1', createTime: '2026-12-31T10:00:00.000Z', status: 'success', event: 'push', sourceRef: 'dev', sha },
        { sn: 'cnb-api-triggered', createTime: '2026-12-31T10:01:00.000Z', status: 'success', event: 'api_trigger', sourceRef: 'dev', sha },
        { sn: 'cnb-old-round-2', createTime: '2026-12-31T10:02:00.000Z', status: 'success', event: 'push', sourceRef: 'dev', sha },
        { sn: 'cnb-other-sha', createTime: '2026-12-31T10:03:00.000Z', status: 'success', event: 'push', sourceRef: 'dev', sha: 'e'.repeat(40) },
      ],
    },
  })

  it('collectClaimSns 只收「sha+分支+event=push」的既有构建号（api_trigger/他 sha 不收）', () => {
    const sns = collectClaimSns(mixed, { sha, branch: 'dev' })
    expect(sns.has('cnb-old-round-1')).toBe(true)
    expect(sns.has('cnb-old-round-2')).toBe(true)
    expect(sns.has('cnb-api-triggered')).toBe(false)
    expect(sns.has('cnb-other-sha')).toBe(false)
    expect(sns.size).toBe(2)
  })

  it('无既有构建＝空集合（首推场景）', () => {
    expect(collectClaimSns('', { sha, branch: 'dev' }).size).toBe(0)
    expect(
      collectClaimSns(JSON.stringify({ status: 200, data: { hasMore: false, data: [] } }), { sha, branch: 'dev' }).size,
    ).toBe(0)
  })

  it('excludeSns 排除推前快照：只剩旧构建时＝null（绝不把旧结论冒充新轮次）', () => {
    const known = new Set(['cnb-old-round-1', 'cnb-old-round-2'])
    expect(parseBuildClaim(mixed, { sha, branch: 'dev', excludeSns: known })).toBeNull()
  })

  it('excludeSns 放行推后新增的构建（认领命中新一轮）', () => {
    const known = new Set(['cnb-old-round-1', 'cnb-old-round-2'])
    const withNew = JSON.stringify({
      status: 200,
      data: {
        hasMore: false,
        data: [
          { sn: 'cnb-old-round-2', createTime: '2026-12-31T10:02:00.000Z', status: 'success', event: 'push', sourceRef: 'dev', sha },
          { sn: 'cnb-new-round-3', createTime: '2026-12-31T11:00:00.000Z', status: 'pending', event: 'push', sourceRef: 'dev', sha },
        ],
      },
    })
    expect(parseBuildClaim(withNew, { sha, branch: 'dev', excludeSns: known })?.sn).toBe('cnb-new-round-3')
  })

  it('不传 excludeSns＝缺省认领语义完全不变（重挂旧构建合法）', () => {
    expect(parseBuildClaim(mixed, { sha, branch: 'dev' })?.sn).toBe('cnb-old-round-2')
  })

  it('claimListJson 自检：collectClaimSns 与 parseBuildClaim 同一口径', () => {
    const text = claimListJson(['cnb-a', 'cnb-b'])
    const sns = collectClaimSns(text, { sha, branch: 'gate/rerun' })
    expect(sns).toEqual(new Set(['cnb-a', 'cnb-b']))
  })
})

describe('真实 status -v 形状（get-build-status 实测回写）', () => {
  it('pending 状态＝running（非终态继续轮询）；pipelinesStatus 键值对象带 stages 数组', () => {
    const realPending = JSON.stringify({
      status: 200,
      trace: null,
      header: { 'x-cnb-page': null, 'x-cnb-page-size': null, 'x-cnb-total': null },
      contentType: 'application/json; charset=utf-8',
      data: {
        status: 'pending',
        pipelinesStatus: {
          'cnb-olc-1kb3uqsm0-001': {
            id: 'cnb-olc-1kb3uqsm0-001',
            name: 'test-gates',
            status: 'pending',
            duration: 0,
            stages: [
              { status: 'success', duration: 17349, name: 'Prepare', id: 'prepare' },
              { status: 'start', duration: 0, name: 'toolchain', id: 'stage-0' },
              { status: 'pending', duration: 0, name: 'install-deps', id: 'stage-1' },
              { status: 'pending', duration: 0, name: 'gate-validate-ci', id: 'stage-2' },
              { status: 'pending', duration: 0, name: 'gate-test-lanes', id: 'stage-3' },
              { status: 'pending', duration: 0, name: 'gate-isolated', id: 'stage-4' },
            ],
          },
        },
      },
    })
    const report = parseBuildStatusJson(realPending)
    expect(report.status).toBe('running')
    expect(report.pipelines).toEqual([
      {
        name: 'test-gates',
        status: 'pending',
        stages: [
          { name: 'Prepare', status: 'success' },
          { name: 'toolchain', status: 'start' },
          { name: 'install-deps', status: 'pending' },
          { name: 'gate-validate-ci', status: 'pending' },
          { name: 'gate-test-lanes', status: 'pending' },
          { name: 'gate-isolated', status: 'pending' },
        ],
      },
    ])
    expect(report.sha).toBeUndefined()
  })
})

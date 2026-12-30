// POO-623 — release-gate-cnb.ts 的契约测试（GCB-02：dry-run 契约面）。
//
// 只覆盖纯逻辑与注入 exec 的干跑：命令构造、CNB 输出解析、树哈希绑定、
// 四字段与结论行、启用指引、凭据缺失路径不崩——零网络零真实 cnb。

import { describe, expect, it } from 'bun:test'
import {
  buildConclusionLine,
  buildPollArgs,
  buildPushArgs,
  buildStartBuildArgs,
  CNB_EVENT,
  CNB_GIT_URL,
  CNB_REPO,
  DEFAULT_BRANCH,
  MAC_COVERAGE_NOTE,
  type Exec,
  type RunDeps,
  assertFullSha,
  enableGuide,
  normalizeBuildStatus,
  parseBuildStatusJson,
  parseStartBuildOutput,
  resolveCnbCli,
  run,
  statusToVerdict,
  verdictExitCode,
} from './release-gate-cnb'

const sha = 'a'.repeat(40)
const otherSha = 'b'.repeat(40)
const tree = 'c'.repeat(40)

// ---------------------------------------------------------------------------
// 命令构造
// ---------------------------------------------------------------------------

describe('command builders', () => {
  it('push argv carries one-shot cnb credential helper and the pinned sha refspec', () => {
    const argv = buildPushArgs({
      cnbCli: '/opt/tools/bin/cnb',
      gitUrl: CNB_GIT_URL,
      branch: 'gate/poo623-smoke',
      sha,
    })
    expect(argv[0]).toBe('git')
    expect(argv).toContain('-c')
    expect(argv).toContain("credential.helper=!/opt/tools/bin/cnb git-credential")
    expect(argv).toContain(CNB_GIT_URL)
    expect(argv).toContain(`${sha}:refs/heads/gate/poo623-smoke`)
    expect(argv).not.toContain('--force')
  })

  it('push argv adds --force only when asked', () => {
    const argv = buildPushArgs({
      cnbCli: 'cnb',
      gitUrl: CNB_GIT_URL,
      branch: 'dev',
      sha,
      force: true,
    })
    expect(argv).toContain('--force')
  })

  it('start-build argv pins the commit sha and the api_trigger event', () => {
    const argv = buildStartBuildArgs({
      cnbCli: 'cnb',
      repo: CNB_REPO,
      branch: 'dev',
      sha,
    })
    expect(argv).toContain('start-build')
    expect(argv).toContain('--repo')
    expect(argv[argv.indexOf('--repo') + 1]).toBe(CNB_REPO)
    expect(argv[argv.indexOf('--event') + 1]).toBe(CNB_EVENT)
    expect(argv).toContain('--sha')
    expect(argv[argv.indexOf('--sha') + 1]).toBe(sha)
    expect(argv[argv.indexOf('--sync') + 1]).toBe('false')
  })

  it('poll argv queries build status by sn', () => {
    const argv = buildPollArgs({ cnbCli: 'cnb', repo: CNB_REPO, sn: 'cnb-4fe-1kb34dr64' })
    expect(argv).toEqual([
      'cnb',
      'build',
      'get-build-status',
      '-v',
      '--repo',
      CNB_REPO,
      '--sn',
      'cnb-4fe-1kb34dr64',
    ])
  })
})

// ---------------------------------------------------------------------------
// CNB 输出解析（格式取自 polo-admin 真实响应的形状）
// ---------------------------------------------------------------------------

const STATUS_JSON_RUNNING = JSON.stringify({
  status: 200,
  trace: null,
  contentType: 'application/json; charset=utf-8',
  data: {
    status: 'pending',
    pipelinesStatus: {
      'cnb-4fe-1kb34dr64-001': {
        id: 'cnb-4fe-1kb34dr64-001',
        name: 'test-gates',
        status: 'running',
        duration: 0,
      },
    },
  },
})

const STATUS_JSON_SUCCESS = JSON.stringify({
  status: 200,
  data: {
    status: 'success',
    pipelinesStatus: {
      'cnb-x-001': { id: 'cnb-x-001', name: 'test-gates', status: 'success' },
    },
  },
})

const STATUS_JSON_FAILURE = JSON.stringify({
  status: 200,
  data: {
    status: 'error',
    pipelinesStatus: {
      'cnb-x-001': { id: 'cnb-x-001', name: 'gate-test-lanes', status: 'error' },
      'cnb-x-002': { id: 'cnb-x-002', name: 'summary', status: 'success' },
    },
  },
})

describe('cnb output parsing', () => {
  it('parses build status from -v JSON without confusing the HTTP status line', () => {
    const report = parseBuildStatusJson(STATUS_JSON_RUNNING)
    expect(report.status).toBe('running')
    expect(report.pipelines).toEqual([{ name: 'test-gates', status: 'running' }])
    expect(parseBuildStatusJson(STATUS_JSON_SUCCESS).status).toBe('success')
    const failed = parseBuildStatusJson(STATUS_JSON_FAILURE)
    expect(failed.status).toBe('failure')
    expect(failed.pipelines).toEqual([
      { name: 'gate-test-lanes', status: 'error' },
      { name: 'summary', status: 'success' },
    ])
  })

  it('falls back to text sniffing for non-JSON output', () => {
    expect(normalizeBuildStatus('')).toBe('unknown')
    expect(parseBuildStatusJson('status: 200\ncontentType: text\n  status: success\n').status).toBe(
      'success',
    )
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

  it('extracts sn and url from a JSON start-build response', () => {
    const parsed = parseStartBuildOutput(
      JSON.stringify({ status: 200, data: { sn: 'cnb-abc-123', buildLogUrl: 'https://cnb.cool/z-h-ai/polo/-/build/logs/cnb-abc-123' } }),
    )
    expect(parsed.sn).toBe('cnb-abc-123')
    expect(parsed.url).toBe('https://cnb.cool/z-h-ai/polo/-/build/logs/cnb-abc-123')
  })

  it('falls back to regexes when start-build prints plain text', () => {
    const parsed = parseStartBuildOutput('构建已提交 sn: cnb-abc-123\nhttps://cnb.cool/z-h-ai/polo/-/build/logs/cnb-abc-123')
    expect(parsed.sn).toBe('cnb-abc-123')
    expect(parsed.url).toContain('https://cnb.cool/')
    expect(parseStartBuildOutput('nothing here').sn).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// 结论行与树绑定（POO-622 口径）
// ---------------------------------------------------------------------------

describe('conclusion line and tree binding', () => {
  it('carries both expected and built trees plus the mac coverage note', () => {
    const line = buildConclusionLine({
      verdict: 'GREEN',
      expectedTree: tree,
      builtSha: sha,
      builtTree: tree,
      sn: 'cnb-abc-123',
      url: 'https://cnb.cool/z-h-ai/polo/-/build/logs/cnb-abc-123',
    })
    expect(line).toContain(`期望树=${tree}`)
    expect(line).toContain(`构建树=${tree}`)
    expect(line).toContain('CNB_GATE GREEN')
    expect(line).toContain(MAC_COVERAGE_NOTE)
    expect(line).toContain('sn=cnb-abc-123')
  })

  it('flags a tree mismatch as RED regardless of build status', () => {
    // run() 的 mismatch 分支：构建树 ≠ 期望树 → RED＋退出码 1。
    // 这里对结论行的 RED 形态做纯断言。
    const line = buildConclusionLine({
      verdict: 'RED',
      expectedTree: tree,
      builtSha: otherSha,
      builtTree: 'd'.repeat(40),
    })
    expect(line).toContain('CNB_GATE RED')
    expect(line).toContain(`构建树=${'d'.repeat(40)}`)
  })
})

// ---------------------------------------------------------------------------
// 启用指引（POO-621 定案 7：不臆造凭据）
// ---------------------------------------------------------------------------

describe('enable guide', () => {
  it('lists login, web-UI repo creation, credential helper and dry-run steps', () => {
    const guide = enableGuide({ authMissing: true, cli: 'cnb', repo: CNB_REPO, gitUrl: CNB_GIT_URL })
    expect(guide).toContain('cnb status')
    // 建仓实测（2026-12-30 errcode 10025）：CLI 建仓被高风险门禁拦，指引必须
    // 让用户在网页端亲自建仓，不得给会被拦的 CLI 建仓命令当主路径。
    expect(guide).toContain('网页端')
    expect(guide).toContain('10025')
    expect(guide).toContain('Private')
    expect(guide).not.toContain('repositories create-repo')
    expect(guide).toContain('git-credential')
    expect(guide).toContain('--dry-run')
    // 指引不携带任何 token 形状的字符串。
    expect(guide).not.toMatch(/token\s*[:=]\s*\S+/i)
  })

  it('names the missing repo for the repo-missing path', () => {
    const guide = enableGuide({ repoMissing: true, cli: 'cnb', repo: CNB_REPO, gitUrl: CNB_GIT_URL })
    expect(guide).toContain(CNB_REPO)
    expect(guide).toContain('不存在或不可见')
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

  it('keeps the default branch on the direct-push line', () => {
    expect(DEFAULT_BRANCH).toBe('dev')
  })
})

// ---------------------------------------------------------------------------
// dry-run 与凭据缺失路径（注入 exec 的干跑，零网络）
// ---------------------------------------------------------------------------

function fakeDeps(scripted: Array<Record<string, unknown>>): {
  deps: RunDeps
  calls: string[][]
  lines: string[]
} {
  const calls: string[][] = []
  const lines: string[] = []
  const exec: Exec = async (cmd) => {
    calls.push(cmd)
    const next = scripted.shift() ?? { code: 0, stdout: '', stderr: '' }
    return {
      code: (next.code as number) ?? 0,
      stdout: (next.stdout as string) ?? '',
      stderr: (next.stderr as string) ?? '',
    }
  }
  return {
    deps: { exec, sleep: async () => {}, now: () => Date.now(), log: (l) => lines.push(l) },
    calls,
    lines,
  }
}

describe('run() dry-run contract', () => {
  it('only runs local read-only git queries and never touches cnb or the remote', async () => {
    const { deps, calls, lines } = fakeDeps([
      { code: 0, stdout: `${sha}\n` }, // git rev-parse HEAD
      { code: 0, stdout: `${tree}\n` }, // git rev-parse sha^{tree}
    ])
    const code = await run(['--dry-run', '--branch', 'gate/poo623-smoke'], deps)
    expect(code).toBe(0)
    // 只允许 git 本地只读查询；不允许任何 cnb 调用、任何 push。
    for (const cmd of calls) {
      expect(cmd[0]).toBe('git')
      expect(cmd).not.toContain('push')
    }
    expect(lines.join('\n')).toContain('未写任何远端')
    expect(lines.join('\n')).toContain(`期望树=${tree}`)
    expect(lines.join('\n')).toContain(`--sha ${sha}`)
  })

  it('exits 2 with the guide when cnb is not logged in, without pushing', async () => {
    const { deps, calls, lines } = fakeDeps([
      { code: 0, stdout: `${sha}\n` },
      { code: 0, stdout: 'dev\n' },
      { code: 0, stdout: `${tree}\n` },
      { code: 1, stdout: '', stderr: 'not logged in' }, // cnb status
    ])
    const code = await run([], deps)
    expect(code).toBe(2)
    expect(lines.join('\n')).toContain('CNB 备援尚未启用')
    expect(lines.join('\n')).toContain('cnb login')
    expect(calls.some((cmd) => cmd.includes('push'))).toBe(false)
    expect(calls.some((cmd) => cmd.includes('start-build'))).toBe(false)
  })

  it('exits 2 with the guide when the CNB repo is missing', async () => {
    const { deps, lines } = fakeDeps([
      { code: 0, stdout: `${sha}\n` },
      { code: 0, stdout: 'dev\n' },
      { code: 0, stdout: `${tree}\n` },
      { code: 0, stdout: 'ok' }, // cnb status
      { code: 1, stdout: '', stderr: '404' }, // get-by-id
    ])
    const code = await run([], deps)
    expect(code).toBe(2)
    expect(lines.join('\n')).toContain(`${CNB_REPO} 不存在或不可见`)
  })

  it('exits 2 with usage help on unknown flags', async () => {
    const { deps, lines } = fakeDeps([])
    const code = await run(['--no-such-flag'], deps)
    expect(code).toBe(2)
    expect(lines.join('\n')).toContain('用法')
  })
})

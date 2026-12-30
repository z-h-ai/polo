import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'bun:test'
import { isLaneEnabled } from '../release-lane-check'

// POO-466: the pre-push hook must only let the release lane issuer push v*
// tags. The hook is a husky shell fragment (run as `sh -e .husky/pre-push`
// with the push lines on stdin), so the tests drive it through a real shell
// subprocess with a simulated stdin and environment.
const repoRoot = join(import.meta.dir, '..', '..')
const hookPath = join(repoRoot, '.husky', 'pre-push')

const LOCAL_SHA = '1111111111111111111111111111111111111111'
const REMOTE_SHA = '0000000000000000000000000000000000000000'

const VERSION_TAG_PUSH = `refs/tags/v1.2.3 ${LOCAL_SHA} refs/tags/v1.2.3 ${REMOTE_SHA}\n`

function runHook(
  stdin: string,
  options: { laneMarker?: string; cwd?: string } = {},
): { status: number; stderr: string } {
  const env: Record<string, string> = { PATH: process.env.PATH ?? '' }
  if (options.laneMarker !== undefined) {
    env.GIT_FLOW_RELEASE_LANE = options.laneMarker
  }
  const result = spawnSync('sh', ['-e', hookPath], {
    input: stdin,
    env,
    encoding: 'utf8',
    cwd: options.cwd ?? repoRoot,
  })
  return { status: result.status ?? -1, stderr: result.stderr }
}

describe('husky pre-push release lane gate', () => {
  it('allows pushing a v* tag when GIT_FLOW_RELEASE_LANE=1 (issuer marker)', () => {
    const result = runHook(VERSION_TAG_PUSH, { laneMarker: '1' })
    expect(result.status).toBe(0)
  })

  it('rejects a manually pushed v* tag and points at the issuer commands', () => {
    const result = runHook(VERSION_TAG_PUSH)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('拒绝推送 refs/tags/v1.2.3')
    expect(result.stderr).toContain('git-flow-release-finish "<发布说明>"')
    expect(result.stderr).toContain('git-flow-release-finish --status')
    // Only the tag was in this push: nothing else needs re-pushing.
    expect(result.stderr).not.toContain('整个 push 已取消')
  })

  it('rejects the peeled ^{} line of an annotated v* tag', () => {
    const result = runHook(
      `refs/tags/v1.2.3^{} ${LOCAL_SHA} refs/tags/v1.2.3^{} ${REMOTE_SHA}\n`,
    )
    expect(result.status).toBe(1)
  })

  it('rejects deleting a remote v* tag and says why', () => {
    const result = runHook(
      `refs/tags/v1.2.3 ${REMOTE_SHA} refs/tags/v1.2.3 ${REMOTE_SHA}\n`,
    )
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('拒绝删除远端 refs/tags/v1.2.3')
    expect(result.stderr).toContain('git-flow-release-finish --abandon')
    expect(result.stderr).not.toContain('只能由发号器推送')
  })

  it('says that the whole push was cancelled when a tag rides with branches', () => {
    const result = runHook(
      `refs/heads/dev ${LOCAL_SHA} refs/heads/dev ${REMOTE_SHA}\n${VERSION_TAG_PUSH}`,
    )
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('整个 push 已取消')
  })

  it('only lets the exact issuer marker value through', () => {
    for (const marker of ['true', '0', '']) {
      expect(runHook(VERSION_TAG_PUSH, { laneMarker: marker }).status).toBe(1)
    }
  })

  it('allows branches and non-version tags without the issuer marker', () => {
    const result = runHook(
      [
        `refs/heads/main ${LOCAL_SHA} refs/heads/main ${REMOTE_SHA}\n`,
        `refs/heads/release/pre-v1.2.3 ${LOCAL_SHA} refs/heads/release/pre-v1.2.3 ${REMOTE_SHA}\n`,
        `refs/tags/shared-v1.0.0 ${LOCAL_SHA} refs/tags/shared-v1.0.0 ${REMOTE_SHA}\n`,
        `refs/tags/verify ${LOCAL_SHA} refs/tags/verify ${REMOTE_SHA}\n`,
        `refs/tags/vx ${LOCAL_SHA} refs/tags/vx ${REMOTE_SHA}\n`,
      ].join(''),
    )
    expect(result.status).toBe(0)
    expect(result.stderr).toBe('')
  })

  // POO-622: the cloud gate's green markers are CI-only (the marker job pushes
  // them); a local push of that prefix is the forge surface and must be blocked.
  it('rejects a locally pushed gate-green marker and points at the cloud paths (POO-622)', () => {
    const result = runHook(
      `refs/release/gate-green/${LOCAL_SHA} ${LOCAL_SHA} refs/release/gate-green/${LOCAL_SHA} ${REMOTE_SHA}\n`,
    )
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('拒绝推送 refs/release/gate-green/')
    expect(result.stderr).toContain('只能由云端 release-gate workflow 推')
    expect(result.stderr).toContain('release-gate-cloud.ts run')
    expect(result.stderr).toContain('refs/release/gate-override/<tag>')
  })

  it('rejects deleting a remote gate-green marker too (POO-622)', () => {
    const result = runHook(
      `refs/release/gate-green/${LOCAL_SHA} ${REMOTE_SHA} refs/release/gate-green/${LOCAL_SHA} ${LOCAL_SHA}\n`,
    )
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('拒绝推送 refs/release/gate-green/')
  })

  it('lets the gate-override prefix through (the explicit release valve, POO-622)', () => {
    const result = runHook(
      `refs/release/gate-override/v1.2.3 ${LOCAL_SHA} refs/release/gate-override/v1.2.3 ${REMOTE_SHA}\n`,
    )
    expect(result.status).toBe(0)
    expect(result.stderr).toContain('gate-override')
  })

  it('cancels the whole push when a gate-green marker rides with branches (POO-622)', () => {
    const result = runHook(
      `refs/heads/dev ${LOCAL_SHA} refs/heads/dev ${REMOTE_SHA}\nrefs/release/gate-green/${LOCAL_SHA} ${LOCAL_SHA} refs/release/gate-green/${LOCAL_SHA} ${REMOTE_SHA}\n`,
    )
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('整个 push 已取消')
  })

  // 前缀边界（复核补钉）：拦截面只到 `refs/release/gate-green/*` 为止——
  // gate-greenfoo 是普通引用、refs/heads/release/gate-green 是普通分支，都不拦。
  it('does not block lookalike prefixes: gate-greenfoo refs and the release/gate-green branch', () => {
    const result = runHook(
      [
        `refs/release/gate-greenfoo/${LOCAL_SHA} ${LOCAL_SHA} refs/release/gate-greenfoo/${LOCAL_SHA} ${REMOTE_SHA}\n`,
        `refs/heads/release/gate-green ${LOCAL_SHA} refs/heads/release/gate-green ${REMOTE_SHA}\n`,
      ].join(''),
    )
    expect(result.status).toBe(0)
    expect(result.stderr).toBe('')
  })

  it('reads the repository switch exactly like the CI gate does', () => {
    // The hook reads the switch from the worktree it is pushing from; the CI
    // gate (and the issuer) read the same file. One spelling table for all of
    // them: on only for the boolean true, off for anything else that parses,
    // on when the file is missing or cannot be read.
    const repo = mkdtempSync(join(tmpdir(), 'polo-lane-hook-'))
    const config = join(repo, '.release-lane.json')
    const spellings: Array<[string, boolean]> = [
      ['{"version":1,"enabled":true}', true],
      ['{ "version": 1, "enabled": false }', false],
      ['{ "enabled": "false" }', false],
      ['{ "enabled": "true" }', false],
      ['{ "enabled": 0 }', false],
      ['{ "version": 1 }', false],
      ['{\n  "enabled":\n    false\n}', false],
      ['{ "nested": { "enabled": false }, "enabled": true }', true],
      ['{ "enabled": ', true],
      ['null', false],
      ['{ "enabled": null }', false],
      ['[true]', false],
      ['42', false],
    ]
    try {
      expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0)
      for (const [content, on] of spellings) {
        writeFileSync(config, content)
        expect(isLaneEnabled(config)).toBe(on)
        expect(runHook(VERSION_TAG_PUSH, { cwd: repo }).status).toBe(on ? 1 : 0)
      }
      // A node that fails some other way is not a way off either: the hook
      // (which reads the switch through node) keeps the gate on.
      writeFileSync(config, '{"enabled":true}')
      const brokenNode = mkdtempSync(join(tmpdir(), 'polo-lane-node-'))
      const savedPath = process.env.PATH
      try {
        writeFileSync(join(brokenNode, 'node'), '#!/bin/sh\nexit 1\n')
        spawnSync('chmod', ['+x', join(brokenNode, 'node')])
        process.env.PATH = `${brokenNode}:${savedPath ?? ''}`
        expect(spawnSync('node', ['-e', 'process.exit(0)'], { env: { PATH: process.env.PATH ?? '' } }).status).toBe(1)
        expect(runHook(VERSION_TAG_PUSH, { cwd: repo }).status).toBe(1)
        writeFileSync(join(brokenNode, 'node'), '#!/bin/sh\nexit 3\n')
        expect(runHook(VERSION_TAG_PUSH, { cwd: repo }).status).toBe(0)
      } finally {
        process.env.PATH = savedPath
        rmSync(brokenNode, { recursive: true, force: true })
      }
      // No file at all is not a way off.
      rmSync(config)
      expect(isLaneEnabled(config)).toBe(true)
      expect(runHook(VERSION_TAG_PUSH, { cwd: repo }).status).toBe(1)
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })
})

import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { describe, expect, it } from 'bun:test'

// POO-466: the pre-push hook must only let the release lane issuer push v*
// tags. The hook is a husky shell fragment (run as `sh -e .husky/pre-push`
// with the push lines on stdin), so the tests drive it through a real shell
// subprocess with a simulated stdin and environment.
const repoRoot = join(import.meta.dir, '..', '..')
const hookPath = join(repoRoot, '.husky', 'pre-push')

const LOCAL_SHA = '1111111111111111111111111111111111111111'
const REMOTE_SHA = '0000000000000000000000000000000000000000'

function runHook(
  stdin: string,
  laneMarker?: string,
): { status: number; stderr: string } {
  const env: Record<string, string> = { PATH: process.env.PATH ?? '' }
  if (laneMarker !== undefined) {
    env.GIT_FLOW_RELEASE_LANE = laneMarker
  }
  const result = spawnSync('sh', ['-e', hookPath], {
    input: stdin,
    env,
    encoding: 'utf8',
  })
  return { status: result.status ?? -1, stderr: result.stderr }
}

describe('husky pre-push release lane gate', () => {
  it('allows pushing a v* tag when GIT_FLOW_RELEASE_LANE=1 (issuer marker)', () => {
    const result = runHook(
      `refs/heads/main ${LOCAL_SHA} refs/tags/v1.2.3 ${REMOTE_SHA}\n`,
      '1',
    )
    expect(result.status).toBe(0)
  })

  it('rejects a manually pushed v* tag and points at the issuer commands', () => {
    const result = runHook(
      `refs/tags/v1.2.3 ${LOCAL_SHA} refs/tags/v1.2.3 ${REMOTE_SHA}\n`,
    )
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('refs/tags/v1.2.3')
    expect(result.stderr).toContain('git-flow-release-finish "<发布说明>"')
    expect(result.stderr).toContain('git-flow-release-finish --status')
  })

  it('rejects the peeled ^{} line of an annotated v* tag', () => {
    const result = runHook(
      `refs/tags/v1.2.3^{} ${LOCAL_SHA} refs/tags/v1.2.3^{} ${REMOTE_SHA}\n`,
    )
    expect(result.status).toBe(1)
  })

  it('allows pushing a normal branch without the issuer marker', () => {
    const result = runHook(
      `refs/heads/main ${LOCAL_SHA} refs/heads/main ${REMOTE_SHA}\n`,
    )
    expect(result.status).toBe(0)
  })
})

import { describe, it, expect } from 'bun:test'
import { isPathInsideDirectory, isSessionLocalArtifact, isSessionRuntimeInternalFile } from '../session-dir-containment'

/**
 * POO-367 (PFU-14, 业务规则 4) as restored by POO-373: the WHOLE session
 * directory is the confirm exemption (the Agent's scratch area — root level
 * included); what stays confirm-bound is the session's RUNTIME-INTERNAL
 * state (transcript + sidecars, api-error/tool-metadata + atomic temps,
 * host notes/audit files, host-owned subtrees meta//attachments//
 * long_responses//downloads//tmp/, hidden segments). Pinned table-driven:
 * the session dir itself, ../ escapes, case folding, trailing slashes,
 * sibling-prefix traps, hidden segments, outside paths and relative inputs.
 * Pure and FS-free — the judgment is lexical by contract; the facade feeds
 * REAL paths on both sides (symlink escapes therefore confirm).
 * Run per-file: `bun test ./packages/server-core/src/project-context/__tests__/session-dir-containment.test.ts`
 */

const SESSION_DIR = '/home/tester/sessions/sess-abc'

describe('isPathInsideDirectory (the generic lexical containment)', () => {
  it('handles the same boundaries for an arbitrary directory', () => {
    expect(isPathInsideDirectory('/tmp/other/inner.md', '/tmp/other')).toBe(true)
    expect(isPathInsideDirectory('/tmp/other/../escape.md', '/tmp/other')).toBe(false)
    expect(isPathInsideDirectory('/tmp/other', '/tmp/other')).toBe(false)
    expect(isPathInsideDirectory('/tmp/other-other/x.md', '/tmp/other')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// POO-373 — the exemption covers the WHOLE session directory; only runtime
// internals are subtracted. The POO-367 data/-only narrowing is history.
// ---------------------------------------------------------------------------

describe('isSessionLocalArtifact (POO-373 confirm exemption)', () => {
  it('a plain file at the session ROOT is an artifact — the POO-367 narrowing is undone', () => {
    expect(isSessionLocalArtifact(`${SESSION_DIR}/方案R1.md`, SESSION_DIR)).toBe(true)
    expect(isSessionLocalArtifact(`${SESSION_DIR}/notes/out.md`, SESSION_DIR)).toBe(true)
  })

  it('files in Agent-owned subdirectories (data/, plans/) are artifacts', () => {
    expect(isSessionLocalArtifact(`${SESSION_DIR}/data/agent-output.json`, SESSION_DIR)).toBe(true)
    expect(isSessionLocalArtifact(`${SESSION_DIR}/plans/deep/step.md`, SESSION_DIR)).toBe(true)
    // NOT a whitelist: any other self-made subdirectory stays exempt too.
    expect(isSessionLocalArtifact(`${SESSION_DIR}/reports/自建/x.md`, SESSION_DIR)).toBe(true)
  })

  it('runtime internal files are NOT artifacts: transcript, sidecars, atomic temps, bookkeeping', () => {
    expect(isSessionLocalArtifact(`${SESSION_DIR}/session.jsonl`, SESSION_DIR)).toBe(false)
    expect(isSessionLocalArtifact(`${SESSION_DIR}/session.jsonl.bak`, SESSION_DIR)).toBe(false)
    expect(isSessionLocalArtifact(`${SESSION_DIR}/session.jsonl.4242.9f2c1a.tmp`, SESSION_DIR)).toBe(false)
    expect(isSessionLocalArtifact(`${SESSION_DIR}/api-error.json`, SESSION_DIR)).toBe(false)
    expect(isSessionLocalArtifact(`${SESSION_DIR}/api-error.json.4242.9f2c1a.tmp`, SESSION_DIR)).toBe(false)
    expect(isSessionLocalArtifact(`${SESSION_DIR}/tool-metadata.json`, SESSION_DIR)).toBe(false)
    expect(isSessionLocalArtifact(`${SESSION_DIR}/tool-metadata.json.4242.9f2c1a.tmp`, SESSION_DIR)).toBe(false)
    expect(isSessionLocalArtifact(`${SESSION_DIR}/notes.md`, SESSION_DIR)).toBe(false)
    expect(isSessionLocalArtifact(`${SESSION_DIR}/audit.jsonl`, SESSION_DIR)).toBe(false)
    expect(isSessionLocalArtifact(`${SESSION_DIR}/browser-action-audit.jsonl`, SESSION_DIR)).toBe(false)
  })

  it('host-owned subtree roots (meta/ attachments/ long_responses/ downloads/ tmp/) are internal at ANY depth beneath them', () => {
    expect(isSessionLocalArtifact(`${SESSION_DIR}/meta/pi-turn-anchors.json`, SESSION_DIR)).toBe(false)
    expect(isSessionLocalArtifact(`${SESSION_DIR}/meta/deep/state.db`, SESSION_DIR)).toBe(false)
    expect(isSessionLocalArtifact(`${SESSION_DIR}/attachments/9f2c_方案.docx`, SESSION_DIR)).toBe(false)
    expect(isSessionLocalArtifact(`${SESSION_DIR}/attachments/batch/_original_照片.png`, SESSION_DIR)).toBe(false)
    expect(isSessionLocalArtifact(`${SESSION_DIR}/long_responses/turn-42.md`, SESSION_DIR)).toBe(false)
    expect(isSessionLocalArtifact(`${SESSION_DIR}/downloads/page.html`, SESSION_DIR)).toBe(false)
    expect(isSessionLocalArtifact(`${SESSION_DIR}/tmp/resized-photo.png`, SESSION_DIR)).toBe(false)
  })

  it('the same names DEEPER under an Agent-owned directory are artifacts, not runtime state', () => {
    expect(isSessionLocalArtifact(`${SESSION_DIR}/data/meta/notes.md`, SESSION_DIR)).toBe(true)
    expect(isSessionLocalArtifact(`${SESSION_DIR}/data/attachments/x.png`, SESSION_DIR)).toBe(true)
    expect(isSessionLocalArtifact(`${SESSION_DIR}/reports/session.jsonl-copy`, SESSION_DIR)).toBe(true)
  })

  it('hidden (dot-prefixed) segments anywhere are internal', () => {
    expect(isSessionLocalArtifact(`${SESSION_DIR}/.pi-agent/x`, SESSION_DIR)).toBe(false)
    expect(isSessionLocalArtifact(`${SESSION_DIR}/.pi-sessions/inner/y`, SESSION_DIR)).toBe(false)
    expect(isSessionLocalArtifact(`${SESSION_DIR}/.pi-agent-verify/probe.json`, SESSION_DIR)).toBe(false)
    expect(isSessionLocalArtifact(`${SESSION_DIR}/data/.hidden/x`, SESSION_DIR)).toBe(false)
    expect(isSessionLocalArtifact(`${SESSION_DIR}/.hiddenfile`, SESSION_DIR)).toBe(false)
  })

  it('the session directory itself is not an artifact', () => {
    expect(isSessionLocalArtifact(SESSION_DIR, SESSION_DIR)).toBe(false)
  })

  it('paths OUTSIDE the session directory fail closed', () => {
    expect(isSessionLocalArtifact(`${SESSION_DIR}-sibling/x.md`, SESSION_DIR)).toBe(false)
    expect(isSessionLocalArtifact('/home/tester/other/report.md', SESSION_DIR)).toBe(false)
    expect(isSessionLocalArtifact(`${SESSION_DIR}/../outside.md`, SESSION_DIR)).toBe(false)
  })

  it('a ../ fold that LANDS back inside the session dir is an artifact (unless internal)', () => {
    expect(isSessionLocalArtifact(`${SESSION_DIR}/data/../方案.md`, SESSION_DIR)).toBe(true)
    expect(isSessionLocalArtifact(`${SESSION_DIR}/data/./x.json`, SESSION_DIR)).toBe(true)
    // ...but folding onto a runtime internal file still lands on internal.
    expect(isSessionLocalArtifact(`${SESSION_DIR}/data/../session.jsonl`, SESSION_DIR)).toBe(false)
  })

  it('case folding and trailing slashes on the session directory do not change the answer', () => {
    expect(isSessionLocalArtifact('/Home/Tester/Sessions/SESS-ABC/方案.md', SESSION_DIR)).toBe(true)
    expect(isSessionLocalArtifact(`${SESSION_DIR}/方案.md`, `${SESSION_DIR}/`)).toBe(true)
    expect(isSessionLocalArtifact(`${SESSION_DIR}/SESSION.JSONL`, SESSION_DIR)).toBe(false)
    expect(isSessionLocalArtifact(`${SESSION_DIR}/API-ERROR.JSON`, `${SESSION_DIR}/`)).toBe(false)
    expect(isSessionLocalArtifact(`${SESSION_DIR}/META/anchor.json`, SESSION_DIR)).toBe(false)
    expect(isSessionLocalArtifact(`${SESSION_DIR}/NOTES.MD`, SESSION_DIR)).toBe(false)
  })

  it('fails closed on empty inputs', () => {
    expect(isSessionLocalArtifact('', SESSION_DIR)).toBe(false)
    expect(isSessionLocalArtifact(`${SESSION_DIR}/方案.md`, '')).toBe(false)
    expect(isSessionLocalArtifact(`${SESSION_DIR}/方案.md`, null)).toBe(false)
    expect(isSessionLocalArtifact(`${SESSION_DIR}/方案.md`, undefined)).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// REVIEW ROUND 2 P1-2 — the session-directory RUNTIME WRITE REGISTRY. Every
// position the HOST writes under the session directory is listed here with
// its writer; a NEW session-directory writer MUST register its location in
// this table (otherwise the model can read/upload runtime state免确认).
// ---------------------------------------------------------------------------

describe('会话目录运行时写入位置登记 (runtime write registry, review P1-2)', () => {
  // [location, writer] — the comment is the pointer for future maintainers.
  const REGISTRY: Array<[string, string]> = [
    // Transcript appends + atomic-write temps.
    [`${SESSION_DIR}/session.jsonl`, 'persistence-queue.ts / jsonl.ts'],
    [`${SESSION_DIR}/session.jsonl.4242.9f2c1a.tmp`, 'persistence-queue.ts / jsonl.ts (atomic write temp)'],
    // Interceptor bookkeeping + their atomic-write temps.
    [`${SESSION_DIR}/api-error.json`, 'interceptor-common.ts'],
    [`${SESSION_DIR}/api-error.json.4242.9f2c1a.tmp`, 'interceptor-common.ts (atomic write temp)'],
    [`${SESSION_DIR}/tool-metadata.json`, 'interceptor-common.ts'],
    [`${SESSION_DIR}/tool-metadata.json.4242.9f2c1a.tmp`, 'interceptor-common.ts (atomic write temp)'],
    // Turn anchors / session state under the meta tree.
    [`${SESSION_DIR}/meta/pi-turn-anchors.json`, 'SessionManager.ts'],
    [`${SESSION_DIR}/meta/deep/state.db`, 'SessionManager.ts (whole subtree)'],
    // Agent runtime hidden state dirs.
    [`${SESSION_DIR}/.pi-sessions/inner/state.json`, 'session-server.ts'],
    [`${SESSION_DIR}/.pi-agent/state.json`, 'session-server.ts'],
    [`${SESSION_DIR}/.pi-agent-verify/probe.json`, 'session-server.ts'],
    // User-attachment session copies, original-image twins, thumbnails,
    // Office→md conversions (real user attachments never ride this module —
    // they go through isUserAttachment with the hash re-check).
    [`${SESSION_DIR}/attachments/9f2c_方案.docx`, 'handlers/rpc/files.ts (attachment copy)'],
    [`${SESSION_DIR}/attachments/batch/_original_照片.png`, 'handlers/rpc/files.ts (original image)'],
    [`${SESSION_DIR}/attachments/cover_thumb.png`, 'handlers/rpc/files.ts (_thumb.png)'],
    [`${SESSION_DIR}/attachments/合同.md`, 'handlers/rpc/files.ts (Office→md conversion)'],
    // Large-model response spills + web fetch dumps.
    [`${SESSION_DIR}/long_responses/turn-42.md`, 'large-response.ts / web-fetch.ts'],
    [`${SESSION_DIR}/long_responses/assets/inner.bin`, 'large-response.ts / web-fetch.ts'],
    // Browser downloads + asset downloads.
    [`${SESSION_DIR}/downloads/page.html`, 'binary-detection.ts / large-response.ts / browser-pane-manager.ts'],
    [`${SESSION_DIR}/downloads/assets/img.png`, 'binary-detection.ts / large-response.ts / browser-pane-manager.ts'],
    // Image resize scratch.
    [`${SESSION_DIR}/tmp/resized-photo_small.png`, 'SessionManager.ts'],
    // Session notes + audit transcripts.
    [`${SESSION_DIR}/notes.md`, 'handlers/rpc/sessions.ts'],
    [`${SESSION_DIR}/audit.jsonl`, 'main/handlers/genui.ts'],
    [`${SESSION_DIR}/browser-action-audit.jsonl`, 'browser-action-audit.ts'],
  ]

  it('every registered runtime write position is judged INTERNAL (never免确认)', () => {
    for (const [location, writer] of REGISTRY) {
      expect(isSessionRuntimeInternalFile(location, SESSION_DIR)).toBe(true)
      // And it never rides the exemption either.
      expect(isSessionLocalArtifact(location, SESSION_DIR)).toBe(false)
      void writer
    }
  })

  it('the registry does NOT swallow Agent-owned positions (the exemption is not a whitelist)', () => {
    const AGENT_OWNED: Array<[string, string]> = [
      [`${SESSION_DIR}/方案R1.md`, 'the model\'s own plan at the root (POO-373 defect 2)'],
      [`${SESSION_DIR}/data/agent-output.json`, 'POO-325 artifact area'],
      [`${SESSION_DIR}/plans/step-1.md`, 'plan scratch'],
      [`${SESSION_DIR}/reports/自建/x.md`, 'any self-made subdirectory'],
    ]
    for (const [location, why] of AGENT_OWNED) {
      expect(isSessionRuntimeInternalFile(location, SESSION_DIR)).toBe(false)
      expect(isSessionLocalArtifact(location, SESSION_DIR)).toBe(true)
      void why
    }
  })
})

describe('isSessionRuntimeInternalFile (the runtime-state half of POO-373)', () => {
  it('pins the internal set positively', () => {
    expect(isSessionRuntimeInternalFile(`${SESSION_DIR}/session.jsonl`, SESSION_DIR)).toBe(true)
    expect(isSessionRuntimeInternalFile(`${SESSION_DIR}/session.jsonl.tmp`, SESSION_DIR)).toBe(true)
    expect(isSessionRuntimeInternalFile(`${SESSION_DIR}/api-error.json`, SESSION_DIR)).toBe(true)
    expect(isSessionRuntimeInternalFile(`${SESSION_DIR}/tool-metadata.json`, SESSION_DIR)).toBe(true)
    expect(isSessionRuntimeInternalFile(`${SESSION_DIR}/meta/pi-turn-anchors.json`, SESSION_DIR)).toBe(true)
    expect(isSessionRuntimeInternalFile(`${SESSION_DIR}/.pi-agent/state.json`, SESSION_DIR)).toBe(true)
  })

  it('is false for agent artifacts and everything outside the session dir', () => {
    expect(isSessionRuntimeInternalFile(`${SESSION_DIR}/方案.md`, SESSION_DIR)).toBe(false)
    expect(isSessionRuntimeInternalFile(`${SESSION_DIR}/data/agent-output.json`, SESSION_DIR)).toBe(false)
    expect(isSessionRuntimeInternalFile(`${SESSION_DIR}`, SESSION_DIR)).toBe(false)
    expect(isSessionRuntimeInternalFile('/etc/passwd', SESSION_DIR)).toBe(false)
    expect(isSessionRuntimeInternalFile(`${SESSION_DIR}/方案.md`, null)).toBe(false)
  })
})

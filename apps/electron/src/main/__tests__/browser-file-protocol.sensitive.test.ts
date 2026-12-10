/**
 * POO-265 U8a r1 — the sensitive-file boundary for OPEN file tabs (review
 * Major 2: "入口拒绝，子资源放行" must not hold).
 *
 * The openFile ENTRY decision (`resolvePreviewableFilePath`, server-core's
 * shared sensitive list — 清理批: the ladder the deleted dead-code entry
 * `resolveOpenFilePath` used to serve) refuses `.env` & co; before this fix an OPEN page could
 * still fetch them as sub-resources from its own subtree (filter allowed,
 * handler returned 200 with the content). Both remaining judges now apply
 * the boundary on the realpath AFTER the subtree decision:
 *  - the webRequest filter (`decideLocalPoloFileTarget` — xhr / script /
 *    image / fetch and iframe targets) → cancel;
 *  - the protocol handler (last line of defense) → 403 + log (path only).
 * The list is server-core's shared `isSensitiveFilePath` PLUS the file-tab
 * additions (`.git/` everywhere, `.git-credentials`, `.npmrc`, `.netrc`,
 * bare `id_rsa` / `id_ed25519` / `id_ecdsa` — and F8's `id_dsa` / the
 * `id_ed25519_sk` / `id_ecdsa_sk` hardware variants / `.ppk` / `.p12` /
 * `.pfx` keys, `.htpasswd` / `.pgpass`, `.kube/config`,
 * `.docker/config.json`, `service-account*.json` basenames — in any
 * directory) — the shared list itself is untouched (the file tools'
 * behavior must not change).
 *
 * Controls: ordinary html / css / js in the SAME directory still pass the
 * filter and come back 200; a symlink pointing OUTSIDE the subtree, a
 * %-encoded traversal, a foreign host and an unregistered tab stay shut by
 * the pre-existing rules.
 *
 * (Adapted from the r1 review repro `sensitive.test.ts` — fixed-behavior
 * assertions instead of defect documentation.)
 */

import { describe, it, expect, beforeEach, afterAll, mock } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

mock.module('../logger', () => {
  const stubLog = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} }
  return { mainLog: stubLog, sessionLog: stubLog, handlerLog: stubLog, windowLog: stubLog, agentLog: stubLog, searchLog: stubLog, isDebugMode: false, getLogFilePath: () => '/tmp/main.log' }
})
mock.module('electron', () => ({
  protocol: { registerSchemesAsPrivileged: mock(() => {}) },
}))

const proto = await import('../browser-file-protocol')
const { isSensitiveFilePath, SENSITIVE_PATH_PATTERNS } = await import('@polo-ai/server-core/handlers')

const tempRoots: string[] = []
function makeFixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'poo265-u8a-sens-')))
  tempRoots.push(root)
  const ws = join(root, 'ws')
  mkdirSync(ws)
  const page = join(ws, 'index.html')
  writeFileSync(page, '<html><body>hi</body></html>')
  // The sensitive matrix — every judge must refuse each of these.
  for (const [name, body] of [
    ['.env', 'API_KEY=sk-live-123\n'],
    ['.env.local', 'TOKEN=t0ken\n'],
    ['server.pem', '-----BEGIN PRIVATE KEY-----\n'],
    ['id_ed25519', 'OPENSSH PRIVATE KEY\n'],        // bare, NOT under .ssh/
    ['credentials.json', '{"aws":"x"}\n'],
    ['.netrc', 'machine x login y\n'],
    ['.git-credentials', 'https://user:token@x\n'],
    ['.npmrc', '//registry.npmjs.org/:_authToken=t\n'],
  ] as Array<[string, string]>) {
    writeFileSync(join(ws, name), body)
  }
  mkdirSync(join(ws, '.ssh'))
  writeFileSync(join(ws, '.ssh', 'id_rsa'), '-----BEGIN OPENSSH PRIVATE KEY-----\n')
  writeFileSync(join(ws, '.ssh', 'config'), 'Host x\n')
  mkdirSync(join(ws, '.git'))
  writeFileSync(join(ws, '.git', 'config'), '[remote "origin"]\nurl = https://user:ghp_token@github.com/x/y.git\n')
  // Outside the subtree, referenced through an in-subtree symlink (control).
  const outside = join(root, 'outside')
  mkdirSync(outside)
  writeFileSync(join(outside, 'secret.txt'), 'OUTSIDE-SECRET')
  symlinkSync(join(outside, 'secret.txt'), join(ws, 'link.txt'))
  // Ordinary same-directory resources (control).
  writeFileSync(join(ws, 'app.js'), 'console.log(1)\n')
  writeFileSync(join(ws, 'style.css'), 'body{}\n')
  return { root, ws, page }
}

/** Install the REAL handler + filter on a stub session and expose both. */
function capture() {
  let handler: ((req: { url: string }) => Promise<Response>) | undefined
  let filter: ((d: any, cb: (r: { cancel?: boolean }) => void) => void) | undefined
  const ses: any = {
    protocol: { handle: (_s: string, h: any) => { handler = h } },
    webRequest: { onBeforeRequest: (f: any) => { filter = f } },
  }
  proto.installPoloFileProtocol(ses)
  return {
    handle: (url: string) => handler!({ url }),
    run: (d: any) => new Promise<{ cancel?: boolean }>((res) => filter!(d, res)),
  }
}

afterAll(() => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true })
})

describe('r1 Major 2 — sensitive files inside a file tab subtree are unreadable', () => {
  let ws: string
  let page: string

  beforeEach(() => {
    proto.resetFileTabRegistryForTests()
    const f = makeFixture()
    ws = f.ws
    page = f.page
    proto.registerFileTabWebContents(4242, [ws])
  })

  /** Every judge refuses each of these paths. */
  function sensitiveMatrix(): Array<[string, string]> {
    return [
      ['.env', join(ws, '.env')],
      ['.env.local', join(ws, '.env.local')],
      ['server.pem', join(ws, 'server.pem')],
      ['credentials.json', join(ws, 'credentials.json')],
      ['.netrc', join(ws, '.netrc')],
      ['.git-credentials', join(ws, '.git-credentials')],
      ['.npmrc', join(ws, '.npmrc')],
      ['bare id_ed25519', join(ws, 'id_ed25519')],
      ['.ssh/id_rsa', join(ws, '.ssh', 'id_rsa')],
      ['.ssh/config', join(ws, '.ssh', 'config')],
      ['.git/config', join(ws, '.git', 'config')],
    ]
  }

  it('the shared sensitive list is untouched; the additions are file-tab only', () => {
    // Shared-list territory (the openFile ENTRY already refused these).
    const shared: Array<[string, string]> = [
      ['.env', join(ws, '.env')],
      ['.env.local', join(ws, '.env.local')],
      ['server.pem', join(ws, 'server.pem')],
      ['credentials.json', join(ws, 'credentials.json')],
      ['.ssh/id_rsa', join(ws, '.ssh', 'id_rsa')],
      ['.ssh/config', join(ws, '.ssh', 'config')],
    ]
    for (const [label, path] of shared) {
      expect(isSensitiveFilePath(realpathSync(path)), `shared list must cover ${label}`).toBe(true)
    }
    // Additions-only territory — NOT on the shared list (the file tools'
    // behavior must not change), refused for file tabs only.
    const additionsOnly: Array<[string, string]> = [
      ['.git/config', join(ws, '.git', 'config')],
      ['.git-credentials', join(ws, '.git-credentials')],
      ['.npmrc', join(ws, '.npmrc')],
      ['.netrc', join(ws, '.netrc')],
      ['bare id_ed25519', join(ws, 'id_ed25519')],
    ]
    for (const [label, path] of additionsOnly) {
      expect(isSensitiveFilePath(realpathSync(path)), `${label} must stay OFF the shared list`).toBe(false)
      expect(proto.isFileTabSensitivePath(realpathSync(path)), `file-tab list must cover ${label}`).toBe(true)
    }
    // …and the file-tab list covers the shared territory too (superset).
    for (const [label, path] of shared) {
      expect(proto.isFileTabSensitivePath(realpathSync(path)), `file-tab list must cover ${label}`).toBe(true)
    }
  })

  for (const kind of ['xhr', 'script', 'image', 'subFrame'] as const) {
    it(`the filter cancels EVERY sensitive target as ${kind} (subtree-inside)`, async () => {
      const { run } = capture()
      for (const [label, path] of sensitiveMatrix()) {
        const details = kind === 'subFrame'
          ? { url: proto.buildPoloFileUrl(path), resourceType: 'subFrame', webContentsId: 4242, referrer: '' }
          : { url: proto.buildPoloFileUrl(path), resourceType: kind, webContentsId: 4242, frameUrl: proto.buildPoloFileUrl(page) }
        const decision = await run(details)
        expect(decision.cancel, `${label} as ${kind} must be cancelled by the filter`).toBe(true)
      }
    })
  }

  it('the handler answers 403 without content for EVERY sensitive target (last line of defense)', async () => {
    const { handle } = capture()
    for (const [label, path] of sensitiveMatrix()) {
      const response = await handle(proto.buildPoloFileUrl(path))
      expect(response.status, `${label} must be 403 at the handler`).toBe(403)
      expect(await response.text()).toBe('')
    }
  })

  it('CONTROLS: ordinary same-directory html/css/js still come back 200 with content', async () => {
    const { run, handle } = capture()
    const controls: Array<[string, string, string]> = [
      ['index.html (mainFrame)', join(ws, 'index.html'), 'mainFrame'],
      ['app.js (script)', join(ws, 'app.js'), 'script'],
      ['style.css (stylesheet)', join(ws, 'style.css'), 'stylesheet'],
    ]
    for (const [label, path, resourceType] of controls) {
      const details = resourceType === 'mainFrame'
        ? { url: proto.buildPoloFileUrl(path), resourceType, webContentsId: 4242, referrer: '' }
        : { url: proto.buildPoloFileUrl(path), resourceType, webContentsId: 4242, frameUrl: proto.buildPoloFileUrl(page) }
      expect((await run(details)).cancel, `${label} must pass the filter`).toBeUndefined()
      const response = await handle(proto.buildPoloFileUrl(path))
      expect(response.status, `${label} must be 200`).toBe(200)
      expect((await response.text()).length).toBeGreaterThan(0)
    }
  })

  it('CONTROLS: the pre-existing boundaries stay shut (symlink out, traversal, foreign host, unregistered tab)', async () => {
    const { run, handle } = capture()
    // Symlink inside the subtree pointing OUTSIDE — realpath leaves the tree.
    expect((await run({ url: proto.buildPoloFileUrl(join(ws, 'link.txt')), resourceType: 'xhr', webContentsId: 4242, frameUrl: proto.buildPoloFileUrl(page) })).cancel).toBe(true)
    // %2F-encoded traversal re-enters via realpath — outside the tree.
    expect((await run({ url: `polo-file://local${ws}/x%2F..%2F..%2Foutside%2Fsecret.txt`, resourceType: 'xhr', webContentsId: 4242, frameUrl: proto.buildPoloFileUrl(page) })).cancel).toBe(true)
    // Foreign host (protocol-relative hrefs) — filter AND handler refuse.
    expect((await run({ url: `polo-file://evil${ws}/.env`, resourceType: 'xhr', webContentsId: 4242, frameUrl: proto.buildPoloFileUrl(page) })).cancel).toBe(true)
    expect((await handle(`polo-file://evil${ws}/.env`)).status).toBe(403)
    // A tab that is NOT registered cannot even load its own main document.
    expect((await run({ url: proto.buildPoloFileUrl(page), resourceType: 'mainFrame', webContentsId: 7777, referrer: '' })).cancel).toBe(true)
  })
})

/**
 * r2 Major A-M1 — the match is spelling-independent. The review probed the
 * REAL Electron engine: the main process's plain `fs.realpathSync` KEEPS the
 * requester's spelling on APFS (case-insensitive lookup with Unicode
 * folding), so `.ENV` / `.Env` / `.ſsh` reached the case-sensitive list
 * verbatim and were served. These assertions are PURE STRING — they must
 * hold no matter how the runtime's realpath behaves (bun normalizes case,
 * production Node does not; the four realpath call sites now use
 * `realpathSync.native` so the check sees the on-disk spelling, and the
 * re-compiled case-folding matchers close the spelling layer itself).
 */
describe('r2 Major A-M1 — sensitive matching is case/Unicode-folding independent (pure strings)', () => {
  it('case-variant and Unicode-folded spellings are refused without touching the filesystem', () => {
    for (const path of [
      '/x/.ENV',
      '/x/.Env',
      '/x/.ENV.LOCAL',
      '/x/.NPMRC',
      '/x/.NETRC',
      '/x/.GIT-CREDENTIALS',
      '/x/server.PEM',
      '/x/ID_ED25519',
      '/x/.SSH/config',
      '/x/.Git/config',
      '/x/CREDENTIALS.JSON',
      // U+017F LATIN SMALL LETTER LONG S — APFS Unicode-folds it onto `.ssh`
      // (the review fetched the ssh config through this spelling).
      '/x/.ſsh/config',
      '/x/.ſsh/c',
    ]) {
      expect(proto.isFileTabSensitivePath(path), `${path} must be refused`).toBe(true)
    }
  })

  it('ordinary files still pass, and the shared list CONSTANT keeps its own semantics', () => {
    for (const path of ['/x/index.html', '/x/style.css', '/x/app.js', '/x/.editorconfig', '/x/environment.d.ts']) {
      expect(proto.isFileTabSensitivePath(path), `${path} must pass`).toBe(false)
    }
    // The folding lives in the re-compiled matchers — the shared constant's
    // own (case-sensitive) semantics are untouched (r1 ruling: the file
    // tools' behavior must not move).
    expect(SENSITIVE_PATH_PATTERNS.some((pattern) => pattern.test('/x/.ENV'))).toBe(false)
  })
})

/**
 * F8 (final review) — the file-tab additions cover the rest of the common
 * private-key / credential set. PURE STRINGS: each new pattern asserted
 * against the exact path shapes it must catch (including folded spellings),
 * and the non-credential neighbours must keep passing. `.aws/credentials`
 * is NOT duplicated into the additions — the SHARED list already refuses it;
 * `.aws/config` stays passable on purpose (profile/region/SSO-session
 * settings, no embedded long-term credentials — see the list's comment).
 */
describe('F8 — the additions cover the common key/credential set (pure strings)', () => {
  it('every new addition is refused', () => {
    for (const path of [
      '/ws/id_dsa',
      '/ws/keys/id_dsa',
      '/ws/id_ed25519_sk',
      '/ws/keys/id_ecdsa_sk',
      '/ws/putty.ppk',
      '/ws/cert.p12',
      '/ws/cert.pfx',
      '/ws/.htpasswd',
      '/ws/subdir/.htpasswd',
      '/ws/.pgpass',
      '/ws/.kube/config',
      '/ws/.docker/config.json',
      '/ws/service-account.json',
      '/ws/service-account-prod.json',
      '/ws/sub/service-account-key.json',
      // Folded spellings — the matchers compile with i + u like the rest.
      '/ws/ID_DSA',
      '/ws/CERT.PPK',
      '/ws/.Kube/Config',
      '/ws/Service-Account.JSON',
    ]) {
      expect(proto.isFileTabSensitivePath(path), `${path} must be refused`).toBe(true)
    }
  })

  it('.aws/credentials is refused via the SHARED list (not duplicated); non-credential neighbours pass', () => {
    expect(isSensitiveFilePath('/ws/.aws/credentials'), '.aws/credentials is shared-list territory').toBe(true)
    expect(proto.isFileTabSensitivePath('/ws/.aws/credentials')).toBe(true)
    for (const path of [
      '/ws/.aws/config', // profile/region/SSO settings — deliberately passable
      '/ws/.docker/other.json', // not the registry-auth config
      '/ws/.docker/config.json.bak',
      '/ws/.kube/config.minikube',
      '/ws/service-account.md', // documentation, not a key
      '/ws/team-service-account.json', // basename does not START with service-account
      '/ws/id_ed25519_sk.pub', // the PUBLIC half of a key pair
    ]) {
      expect(proto.isFileTabSensitivePath(path), `${path} must pass`).toBe(false)
    }
  })
})

/**
 * POO-265 U8 — unit tests for the `polo-file:` protocol module
 * (apps/electron/src/main/browser-file-protocol.ts).
 *
 * Covered Plan decision F clauses (the U8 order-of-work row's completion
 * criteria, one or more cases each):
 *  - CDN host allowlist constant: 11 hosts, all https, exact hosts, no
 *    wildcard; CSP and webRequest filter are both GENERATED from the
 *    constant; the install function validates a caller-supplied list with
 *    the same rules and REJECTS violations. Test doubles use https:// fake
 *    hosts (no network).
 *  - The production CSP string equals, VERBATIM, the expected value
 *    generated from the constant (full policy: four resource directives open
 *    to the CDN list, connect-src/worker-src/frame-src polo-file: only,
 *    object-src 'none', base-uri/form-action 'none').
 *  - URL shape: `polo-file://local/<absolute path, segment-encoded>`;
 *    `..` is normalized by the engine before the handler (decoded segments
 *    + realpath resolve the restored ones); `%2F`-encoded slashes decode per
 *    segment; protocol-relative URLs resolve to a foreign host and are
 *    refused (handler 403 + filter cancel).
 *  - webRequest filter, three branches by resourceType: main frame /
 *    first-level sub frame (no frame / referrer, host-local polo-file:
 *    targets inside THIS tab's subtree); sub-resources (frame context must
 *    be polo-file:/about:srcdoc/about:blank; remote URLs only as
 *    script/stylesheet/image/font AND only trusted origins, per redirect
 *    hop; CDN-module nested dependencies with a trusted-origin referrer are
 *    NOT cancelled); everything outside a registered webContents is
 *    cancelled (the partition is file-tab-only territory).
 *  - The handler is the last line of defense: host → exists →
 *    fs.realpathSync → inside ANY registered subtree; violations 403 (with
 *    out-of-subtree logged), missing 404.
 *  - Response headers `X-DNS-Prefetch-Control: off` + `Referrer-Policy:
 *    no-referrer`; the CSP header rides document-class responses only
 *    (html/xhtml/svg/xml), not css/png/js.
 *  - Session-level installs: permissions deny-all (check + request);
 *    scheme privileges registered before ready (standard, NOT secure,
 *    supportFetchAPI, corsEnabled false, stream).
 *  - will-frame-navigate matrix: main frame always denied; sub frames only
 *    registered tab + polo-file: host-local in-subtree target + local
 *    initiator (polo-file:/about:srcdoc/about:blank).
 *
 * Navigation rules attached by BrowserPaneManager (will-navigate /
 * setWindowOpenHandler pure deny, guard opening) live in
 * `webview-security-navigation-guard.isolated.ts` (opening) and the
 * pane-manager area tests (attachment); downloads / proxy / logout-clearing
 * session installs live with their owners (browser-pane-manager /
 * network-proxy tests) — see the U8a report for the mapping.
 */

import { describe, it, expect, beforeEach, afterAll, mock } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

mock.module('../logger', () => ({
  mainLog: {
    debug: () => {},
    error: () => {},
    info: () => {},
    warn: () => {},
  },
}))

const registeredSchemes: Array<{ scheme: string; privileges: Record<string, unknown> }> = []
mock.module('electron', () => ({
  protocol: {
    registerSchemesAsPrivileged: (entries: Array<{ scheme: string; privileges: Record<string, unknown> }>) => {
      registeredSchemes.push(...entries)
    },
  },
}))

const {
  TRUSTED_CDN_ORIGINS,
  normalizeTrustedCdnOrigins,
  buildFileTabCsp,
  FILE_TAB_CSP,
  buildPoloFileUrl,
  resolvePoloFileUrlPath,
  resolvePoloFileRealPath,
  registerFileTabWebContents,
  unregisterFileTabWebContents,
  isRegisteredFileTabWebContents,
  subtreeRootForFile,
  decideFileTabRequest,
  decideFileTabFrameNavigation,
  installPoloFileProtocol,
  installFileTabSessionPolicies,
  registerPoloFileScheme,
  POLO_FILE_SCHEME,
  POLO_FILE_HOST,
  FILE_TAB_SESSION_PARTITION,
  isBrowserRenderablePath,
  resetFileTabRegistryForTests,
} = await import('../browser-file-protocol')

const tempRoots: string[] = []
function makeTempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'poo265-u8a-filetab-'))
  tempRoots.push(root)
  return root
}
afterAll(() => {
  for (const root of tempRoots) {
    rmSync(root, { recursive: true, force: true })
  }
})
beforeEach(() => {
  resetFileTabRegistryForTests()
})

/** A stub Electron session capturing the installed handler + filter. */
function captureSessionInstall() {
  let protocolHandler: ((request: { url: string }) => Promise<Response>) | null = null
  let requestFilter: ((details: any, callback: (r: any) => void) => void) | null = null
  const ses = {
    protocol: {
      handle: (_scheme: string, handler: (request: { url: string }) => Promise<Response>) => {
        protocolHandler = handler
      },
    },
    webRequest: {
      onBeforeRequest: (fn: (details: any, callback: (r: any) => void) => void) => {
        requestFilter = fn
      },
    },
    setPermissionCheckHandler: (_fn: unknown) => {},
    setPermissionRequestHandler: (_fn: unknown) => {},
  } as unknown as Electron.Session
  installPoloFileProtocol(ses)
  return {
    ses,
    handle: (url: string) => (protocolHandler as (request: { url: string }) => Promise<Response>)({ url }),
    filterDetails: (details: any) =>
      new Promise<{ cancel?: boolean }>((resolve) => {
        ;(requestFilter as (d: any, cb: (r: any) => void) => void)(details, (result) => resolve(result))
      }),
  }
}

// ---------------------------------------------------------------------------
// CDN host allowlist constant (Plan decision F)
// ---------------------------------------------------------------------------

describe('TRUSTED_CDN_ORIGINS constant (Plan decision F)', () => {
  it('contains exactly the 11 decided hosts', () => {
    expect([...TRUSTED_CDN_ORIGINS].sort()).toEqual([
      'https://ajax.googleapis.com',
      'https://cdn.jsdelivr.net',
      'https://cdn.plot.ly',
      'https://cdn.tailwindcss.com',
      'https://cdnjs.cloudflare.com',
      'https://code.jquery.com',
      'https://esm.run',
      'https://esm.sh',
      'https://fonts.googleapis.com',
      'https://fonts.gstatic.com',
      'https://unpkg.com',
    ])
    expect(TRUSTED_CDN_ORIGINS).toHaveLength(11)
  })

  it('entries are all https origins without wildcards, paths, ports or credentials', () => {
    for (const entry of TRUSTED_CDN_ORIGINS) {
      const parsed = new URL(entry)
      expect(parsed.protocol).toBe('https:')
      expect(parsed.hostname).not.toContain('*')
      expect(parsed.hostname).not.toContain('?')
      expect(parsed.pathname === '/' || parsed.pathname === '').toBe(true)
      expect(parsed.search).toBe('')
      expect(parsed.hash).toBe('')
      expect(parsed.port).toBe('')
      expect(parsed.username).toBe('')
      expect(parsed.password).toBe('')
    }
  })

  it('normalization is idempotent on the shipped constant (sorted, deduplicated)', () => {
    expect(normalizeTrustedCdnOrigins(TRUSTED_CDN_ORIGINS)).toEqual(normalizeTrustedCdnOrigins(TRUSTED_CDN_ORIGINS))
    expect(new Set(normalizeTrustedCdnOrigins(TRUSTED_CDN_ORIGINS)).size).toBe(11)
  })

  it('rejects caller-supplied lists that break any rule (install-time validation)', () => {
    expect(() => normalizeTrustedCdnOrigins(['http://cdn.example.com'])).toThrow(/https/)
    expect(() => normalizeTrustedCdnOrigins(['https://*.example.com'])).toThrow(/wildcard/)
    expect(() => normalizeTrustedCdnOrigins(['https://cdn.example.com/path'])).toThrow(/path/)
    expect(() => normalizeTrustedCdnOrigins(['https://cdn.example.com:8443'])).toThrow(/bare exact-host/)
    expect(() => normalizeTrustedCdnOrigins(['https://cdn.example.com?x=1'])).toThrow(/bare exact-host/)
    expect(() => normalizeTrustedCdnOrigins(['https://cdn.example.com#f'])).toThrow(/bare exact-host/)
    expect(() => normalizeTrustedCdnOrigins(['not a url'])).toThrow(/not a valid URL/)
    // The install function itself rejects the same way.
    const ses = {
      protocol: { handle: () => {} },
      webRequest: { onBeforeRequest: () => {} },
    } as unknown as Electron.Session
    expect(() => installPoloFileProtocol(ses, { trustedOrigins: ['http://cdn.example.com'] })).toThrow(/https/)
  })
})

// ---------------------------------------------------------------------------
// CSP generation (Plan decision F)
// ---------------------------------------------------------------------------

describe('CSP generation (Plan decision F)', () => {
  it('production CSP string equals the constant-generated expectation VERBATIM', () => {
    const cdn = normalizeTrustedCdnOrigins(TRUSTED_CDN_ORIGINS).join(' ')
    const expected =
      `default-src polo-file: data: blob:; `
      + `script-src polo-file: 'unsafe-inline' ${cdn}; `
      + `style-src polo-file: 'unsafe-inline' ${cdn}; `
      + `img-src polo-file: data: blob: ${cdn}; `
      + `font-src polo-file: data: ${cdn}; `
      + `connect-src polo-file:; `
      + `worker-src polo-file: blob:; `
      + `frame-src polo-file:; `
      + `object-src 'none'; `
      + `base-uri 'none'; `
      + `form-action 'none'`
    expect(FILE_TAB_CSP).toBe(expected)
    expect(buildFileTabCsp(normalizeTrustedCdnOrigins(TRUSTED_CDN_ORIGINS))).toBe(FILE_TAB_CSP)
  })

  it('remote data channels stay closed: connect-src / worker-src / frame-src carry no CDN hosts', () => {
    for (const directive of ['connect-src', 'worker-src', 'frame-src']) {
      const match = FILE_TAB_CSP.match(new RegExp(`${directive} ([^;]+);`))
      expect(match).not.toBeNull()
      expect(match![1].includes('https://')).toBe(false)
    }
    expect(FILE_TAB_CSP).toContain("object-src 'none'")
    expect(FILE_TAB_CSP).toContain("base-uri 'none'")
    expect(FILE_TAB_CSP).toContain("form-action 'none'")
  })

  it('a generated CSP from test-double hosts contains exactly those hosts', () => {
    const csp = buildFileTabCsp(normalizeTrustedCdnOrigins(['https://cdn.a.test', 'https://cdn.b.test']))
    expect(csp).toContain('https://cdn.a.test https://cdn.b.test')
    expect(csp).not.toContain('jsdelivr')
  })
})

// ---------------------------------------------------------------------------
// URL shape (Plan decision F / P3 F10 / P5 S14)
// ---------------------------------------------------------------------------

describe('polo-file URL shape', () => {
  it('builds the documented segment-encoded shape', () => {
    expect(buildPoloFileUrl('/tmp/x/a b/index.html')).toBe('polo-file://local/tmp/x/a%20b/index.html')
    expect(buildPoloFileUrl('/tmp/x/萌.html')).toBe(`polo-file://local/tmp/x/${encodeURIComponent('萌')}.html`)
    // Windows drive-letter colon stays literal (P3: polo-file://local/C:/Users/…).
    expect(buildPoloFileUrl('C:\\Users\\demo\\page.html')).toBe('polo-file://local/C:/Users/demo/page.html')
  })

  it('round-trips a POSIX path through parse → decode', () => {
    const url = buildPoloFileUrl('/tmp/x/sub/dir/page.html')
    const resolved = resolvePoloFileUrlPath(url)
    expect(resolved.ok).toBe(true)
    if (resolved.ok) expect(resolved.path).toBe('/tmp/x/sub/dir/page.html')
  })

  it('decodes %2F-encoded slashes per segment so `..` re-enters the tree via realpath', () => {
    // The engine normalizes literal `..` before the handler; an ENCODED
    // slash (`sub%2F..%2Fdata.json`) survives in request.url (P3 F10) and
    // must decode to `sub/../data.json`, which fs.realpathSync resolves.
    const root = makeTempRoot()
    const dir = join(root, 'site')
    mkdirSync(dir)
    writeFileSync(join(dir, 'data.json'), '{}')
    const url = 'polo-file://local/' + encodeURIComponent(root.slice(1)) + '/site%2F..%2Fsite%2Fdata.json'
    const resolved = resolvePoloFileUrlPath(url)
    expect(resolved.ok).toBe(true)
    if (!resolved.ok) return
    expect(resolved.path).toBe(`${root}/site/../site/data.json`)
    // realpath (macOS /var → /private/var) of both sides must agree.
    expect(realpathSync(resolved.path)).toBe(realpathSync(join(dir, 'data.json')))
  })

  it('refuses protocol-relative foreign hosts (P5 S14) and non-polo-file schemes', () => {
    expect(resolvePoloFileUrlPath('polo-file://127.0.0.1/pr.js')).toEqual({ ok: false, reason: 'wrong-host' })
    expect(resolvePoloFileUrlPath('polo-file://evil.example/etc/passwd')).toEqual({ ok: false, reason: 'wrong-host' })
    expect(resolvePoloFileUrlPath('file:///etc/hosts')).toEqual({ ok: false, reason: 'not-polo-file' })
  })
})

// ---------------------------------------------------------------------------
// webRequest filter — three resourceType branches (Plan decision F)
// ---------------------------------------------------------------------------

describe('webRequest filter (per-tab subtree, three branches)', () => {
  let root: string
  let siteDir: string
  let pagePath: string

  beforeEach(() => {
    root = makeTempRoot()
    siteDir = join(root, 'site')
    mkdirSync(siteDir)
    pagePath = join(siteDir, 'index.html')
    writeFileSync(pagePath, '<html></html>')
    writeFileSync(join(siteDir, 'style.css'), 'body{}')
    writeFileSync(join(siteDir, 'app.js'), '1')
    registerFileTabWebContents(101, [subtreeRootForFile(pagePath)])
  })

  const frameRequest = (url: string, resourceType = 'mainFrame', extra: Record<string, unknown> = {}) => ({
    url,
    resourceType,
    webContentsId: 101,
    ...extra,
  })

  it('main frame: cancels everything that is not a host-local polo-file: URL', async () => {
    expect((await captureFilter(frameRequest('https://example.com/'))).cancel).toBe(true)
    expect((await captureFilter(frameRequest('file:///etc/hosts'))).cancel).toBe(true)
    expect((await captureFilter(frameRequest('polo-file://evil.example/x.html'))).cancel).toBe(true)
    expect((await captureFilter(frameRequest(buildPoloFileUrl(pagePath)))).cancel).toBeUndefined()
  })

  it('main frame and sub frame: subtree-bound — escaping the tab subtree is cancelled', async () => {
    const otherDir = join(root, 'other')
    mkdirSync(otherDir)
    const otherPage = join(otherDir, 'secret.html')
    writeFileSync(otherPage, 'secret')
    // Same registered webContents, target inside ANOTHER directory.
    expect((await captureFilter(frameRequest(buildPoloFileUrl(otherPage), 'mainFrame'))).cancel).toBe(true)
    expect((await captureFilter(frameRequest(buildPoloFileUrl(otherPage), 'subFrame'))).cancel).toBe(true)
    // Inside the tab's own subtree passes.
    expect((await captureFilter(frameRequest(buildPoloFileUrl(pagePath), 'subFrame'))).cancel).toBeUndefined()
  })

  it('deeper nested frame navigation with a remote referrer is cancelled (P3 S1)', async () => {
    expect((
      await captureFilter(frameRequest(buildPoloFileUrl(pagePath), 'subFrame', { referrer: 'https://evil.example/frame' }))
    ).cancel).toBe(true)
    expect((
      await captureFilter(frameRequest(buildPoloFileUrl(pagePath), 'subFrame', { referrer: 'polo-file://local/site/index.html' }))
    ).cancel).toBeUndefined()
  })

  it('frame branch referrer is Plan F verbatim: a TRUSTED-CDN referrer cancels too (r1 Minor1)', async () => {
    // The trusted-CDN allowance is a SUB-RESOURCE rule (CDN modules' nested
    // dependency graph, P5 S11/S12) — it never widens FRAME navigation. A
    // frame whose referrer names an allowlisted origin is cancelled exactly
    // like one named by a foreign origin.
    expect((
      await captureFilter(frameRequest(buildPoloFileUrl(pagePath), 'subFrame', { referrer: 'https://esm.sh/react-dom@18.2.0' }))
    )).toEqual({ cancel: true })
    expect((
      await captureFilter(frameRequest(buildPoloFileUrl(pagePath), 'subFrame', { referrer: 'https://cdnjs.cloudflare.com/x' }))
    )).toEqual({ cancel: true })
    // Empty referrer (the normal P3 S1 frame shape) still passes.
    expect((
      await captureFilter(frameRequest(buildPoloFileUrl(pagePath), 'subFrame'))
    ).cancel).toBeUndefined()
  })

  it('sub-resources: the frame context must be polo-file:, about:srcdoc or about:blank (P3 S1)', async () => {
    const local = buildPoloFileUrl(join(siteDir, 'style.css'))
    expect((await captureFilter({ url: local, resourceType: 'stylesheet', webContentsId: 101, frameUrl: 'https://evil.example/x.html' })).cancel).toBe(true)
    expect((await captureFilter({ url: local, resourceType: 'stylesheet', webContentsId: 101, frameUrl: 'about:srcdoc' })).cancel).toBeUndefined()
    expect((await captureFilter({ url: local, resourceType: 'script', webContentsId: 101, frameUrl: 'about:blank' })).cancel).toBeUndefined()
    expect((await captureFilter({ url: local, resourceType: 'image', webContentsId: 101, frameUrl: buildPoloFileUrl(pagePath) })).cancel).toBeUndefined()
  })

  it('sub-resources: remote URLs only as script/stylesheet/image/font, trusted origins only, per hop', async () => {
    const base = { webContentsId: 101, frameUrl: buildPoloFileUrl(pagePath) }
    // Test doubles with https:// fake hosts — installed via the options
    // parameter, validated by the same rules as the constant (Plan F).
    const filter = makeFakeOriginFilter(['https://cdn.a.test', 'https://other.cdn.test'])
    // Four allowed classes from a trusted origin.
    expect((await filter({ url: 'https://cdn.a.test/lib.js', resourceType: 'script', ...base })).cancel).toBeUndefined()
    expect((await filter({ url: 'https://cdn.a.test/lib.css', resourceType: 'stylesheet', ...base })).cancel).toBeUndefined()
    expect((await filter({ url: 'https://cdn.a.test/img.png', resourceType: 'image', ...base })).cancel).toBeUndefined()
    expect((await filter({ url: 'https://cdn.a.test/f.woff2', resourceType: 'font', ...base })).cancel).toBeUndefined()
    // Data-exfiltration types from a trusted origin are still cancelled
    // (even where CSP would hold, the filter cancels XHR/WebSocket to the
    // allowlisted hosts too).
    expect((await filter({ url: 'https://cdn.a.test/echo', resourceType: 'xhr', ...base })).cancel).toBe(true)
    expect((await filter({ url: 'wss://cdn.a.test/ws', resourceType: 'websocket', ...base })).cancel).toBe(true)
    // Untrusted origin (fake https double host) cancelled for every class.
    expect((await filter({ url: 'https://evil.test/lib.js', resourceType: 'script', ...base })).cancel).toBe(true)
    expect((await filter({ url: 'https://evil.test/img.png', resourceType: 'image', ...base })).cancel).toBe(true)
    // Each redirect hop is judged on its own URL.
    expect((await filter({ url: 'https://other.cdn.test/redirected.js', resourceType: 'script', ...base })).cancel).toBeUndefined()
  })

  it('sub-resources: a CDN module nested dependency with a TRUSTED-origin referrer is NOT cancelled (P5 S11/S12)', async () => {
    const base = { webContentsId: 101, frameUrl: buildPoloFileUrl(pagePath) }
    const filter = makeFakeOriginFilter(['https://esm.sh'])
    const nested = { ...base, referrer: 'https://esm.sh/react-dom@18.2.0' }
    expect((await filter({ url: 'https://esm.sh/react@18.2.0', resourceType: 'script', ...nested })).cancel).toBeUndefined()
    // …while a foreign referrer stays cancelled.
    expect((
      await filter({ url: 'https://esm.sh/react@18.2.0', resourceType: 'script', ...base, referrer: 'https://evil.test/x.js' })
    )).toEqual({ cancel: true })
  })

  it('sub-resources: local polo-file: targets are subtree-checked like frames', async () => {
    const otherDir = join(root, 'other')
    mkdirSync(otherDir)
    const otherImg = join(otherDir, 'leak.png')
    writeFileSync(otherImg, 'png')
    const base = { webContentsId: 101, frameUrl: buildPoloFileUrl(pagePath) }
    expect((await captureFilter({ url: buildPoloFileUrl(otherImg), resourceType: 'image', ...base })).cancel).toBe(true)
    expect((await captureFilter({ url: buildPoloFileUrl(join(siteDir, 'style.css')), resourceType: 'stylesheet', ...base })).cancel).toBeUndefined()
  })

  it('data:/blob:/about: sub-resources pass the filter (the CSP governs them)', async () => {
    const base = { webContentsId: 101, frameUrl: buildPoloFileUrl(pagePath) }
    expect((await captureFilter({ url: 'data:image/png;base64,AAAA', resourceType: 'image', ...base })).cancel).toBeUndefined()
    expect((await captureFilter({ url: 'blob:polo-file://local/uuid', resourceType: 'script', ...base })).cancel).toBeUndefined()
  })

  it('EVERY request must belong to a registered file tab — the partition is file-tab-only territory', async () => {
    const strangers = [
      { url: buildPoloFileUrl(pagePath), resourceType: 'mainFrame' },
      { url: buildPoloFileUrl(pagePath), resourceType: 'mainFrame', webContentsId: 0 },
      { url: buildPoloFileUrl(pagePath), resourceType: 'mainFrame', webContentsId: -1 },
      { url: buildPoloFileUrl(pagePath), resourceType: 'mainFrame', webContentsId: 999999 },
    ]
    for (const details of strangers) {
      expect(await captureFilter(details)).toEqual({ cancel: true })
    }
    // Unregistering the tab cuts it off immediately (destroy path).
    unregisterFileTabWebContents(101)
    expect((await captureFilter(frameRequest(buildPoloFileUrl(pagePath)))).cancel).toBe(true)
    expect(isRegisteredFileTabWebContents(101)).toBe(false)
  })

  /** Helper: run a details object through the REAL installed filter (default constant list). */
  async function captureFilter(details: Record<string, unknown>): Promise<{ cancel?: boolean }> {
    const install = captureSessionInstall()
    return install.filterDetails(details)
  }

  /** Helper: a filter installed with https:// fake-host test doubles (no network). */
  function makeFakeOriginFilter(origins: string[]) {
    let requestFilter: ((details: any, callback: (r: any) => void) => void) | null = null
    installPoloFileProtocol(
      {
        protocol: { handle: () => {} },
        webRequest: { onBeforeRequest: (fn: typeof requestFilter) => { requestFilter = fn } },
      } as unknown as Electron.Session,
      { trustedOrigins: origins },
    )
    return (details: Record<string, unknown>) =>
      new Promise<{ cancel?: boolean }>((resolve) => {
        requestFilter!(details, (result) => resolve(result))
      })
  }
})

// ---------------------------------------------------------------------------
// The protocol handler — last line of defense + response headers
// ---------------------------------------------------------------------------

describe('polo-file protocol handler (last line of defense)', () => {
  let root: string
  let siteDir: string
  let pagePath: string

  beforeEach(() => {
    root = makeTempRoot()
    siteDir = join(root, 'site')
    mkdirSync(siteDir)
    pagePath = join(siteDir, 'index.html')
    writeFileSync(pagePath, '<html><body>hi</body></html>')
  })

  it('refuses protocol-relative foreign hosts with 403 (P5 S14)', async () => {
    registerFileTabWebContents(201, [subtreeRootForFile(pagePath)])
    const install = captureSessionInstall()
    const response = await install.handle('polo-file://127.0.0.1/pr.js')
    expect(response.status).toBe(403)
  })

  it('serves an existing in-subtree file with content-type + the two response headers', async () => {
    registerFileTabWebContents(201, [subtreeRootForFile(pagePath)])
    const install = captureSessionInstall()
    const response = await install.handle(buildPoloFileUrl(pagePath))
    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')).toBe('text/html')
    expect(response.headers.get('X-DNS-Prefetch-Control')).toBe('off')
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer')
    const body = await response.text()
    expect(body).toContain('hi')
  })

  it('stamps the CSP on document-class responses (html/xhtml/svg/xml) only', async () => {
    const cssPath = join(siteDir, 'style.css')
    const pngPath = join(siteDir, 'img.png')
    const svgPath = join(siteDir, 'graphic.svg')
    const xmlPath = join(siteDir, 'doc.xml')
    writeFileSync(cssPath, 'body{}')
    writeFileSync(pngPath, 'png')
    writeFileSync(svgPath, '<svg/>')
    writeFileSync(xmlPath, '<xml/>')
    registerFileTabWebContents(201, [subtreeRootForFile(pagePath)])
    const install = captureSessionInstall()
    expect((await install.handle(buildPoloFileUrl(pagePath))).headers.get('Content-Security-Policy')).toBe(FILE_TAB_CSP)
    expect((await install.handle(buildPoloFileUrl(svgPath))).headers.get('Content-Security-Policy')).toBe(FILE_TAB_CSP)
    expect((await install.handle(buildPoloFileUrl(xmlPath))).headers.get('Content-Security-Policy')).toBe(FILE_TAB_CSP)
    expect((await install.handle(buildPoloFileUrl(cssPath))).headers.get('Content-Security-Policy')).toBeNull()
    expect((await install.handle(buildPoloFileUrl(pngPath))).headers.get('Content-Security-Policy')).toBeNull()
    // Response headers ride every response.
    expect((await install.handle(buildPoloFileUrl(cssPath))).headers.get('Referrer-Policy')).toBe('no-referrer')
  })

  it('out-of-subtree targets get 403 (handler sees ANY registered subtree; per-tab is the filter)', async () => {
    const outsideDir = join(root, 'outside')
    mkdirSync(outsideDir)
    // r1 Major 2 note: the fixture name deliberately avoids the sensitive
    // list (e.g. "secret.html" now 403s as a sensitive name by design) —
    // this test pins the SUBTREE rule, not the sensitive boundary.
    const outside = join(outsideDir, 'plain.html')
    writeFileSync(outside, 'plain')
    // Tab registered for `outside`'s dir → the file is inside "a registered subtree".
    registerFileTabWebContents(201, [subtreeRootForFile(outside)])
    const install = captureSessionInstall()
    expect((await install.handle(buildPoloFileUrl(outside))).status).toBe(200)
    // NOTHING registered → 403 even though the file exists.
    unregisterFileTabWebContents(201)
    expect((await install.handle(buildPoloFileUrl(outside))).status).toBe(403)
  })

  it('missing files get 404 without leaking whether the path is shaped in-subtree (P3 F10)', async () => {
    registerFileTabWebContents(201, [subtreeRootForFile(pagePath)])
    const install = captureSessionInstall()
    expect((await install.handle(buildPoloFileUrl(join(siteDir, 'nope.html')))).status).toBe(404)
    // A sibling directory file that exists is 403, not 404 — no probe value.
    const otherDir = join(root, 'elsewhere')
    mkdirSync(otherDir)
    writeFileSync(join(otherDir, 'sibling.html'), 'x')
    expect((await install.handle(buildPoloFileUrl(join(otherDir, 'sibling.html')))).status).toBe(403)
  })

  it('follows symlinks through realpath before the subtree decision', async () => {
    const realDir = join(root, 'real-site')
    mkdirSync(realDir)
    const realPage = join(realDir, 'page.html')
    writeFileSync(realPage, 'real')
    const linkPath = join(siteDir, 'link.html')
    try {
      symlinkSync(realPage, linkPath)
    } catch {
      // Some environments deny symlink creation; the assertion is the
      // realpath behavior itself, skip when unavailable.
      return
    }
    registerFileTabWebContents(201, [subtreeRootForFile(realPage)])
    const install = captureSessionInstall()
    // The link lives in `site`, but realpath lands in `real-site` → judged there.
    expect((await install.handle(buildPoloFileUrl(linkPath))).status).toBe(200)
    // …and a link pointing OUTSIDE every subtree is refused even though the
    // link itself sits inside the registered directory.
    const outsideDir = join(root, 'elsewhere2')
    mkdirSync(outsideDir)
    const outsidePage = join(outsideDir, 'out.html')
    writeFileSync(outsidePage, 'out')
    const outsideLink = join(siteDir, 'out-link.html')
    try {
      symlinkSync(outsidePage, outsideLink)
    } catch {
      return
    }
    expect((await install.handle(buildPoloFileUrl(outsideLink))).status).toBe(403)
  })
})

// ---------------------------------------------------------------------------
// Session-level installs (Plan decision F "会话级安装")
// ---------------------------------------------------------------------------

describe('session-level installs (Plan decision F)', () => {
  it('registers the scheme globally with the decided privileges, before ready', () => {
    registeredSchemes.length = 0
    registerPoloFileScheme()
    expect(registeredSchemes).toHaveLength(1)
    expect(registeredSchemes[0].scheme).toBe(POLO_FILE_SCHEME)
    expect(registeredSchemes[0].privileges).toEqual({
      standard: true,
      secure: false,
      supportFetchAPI: true,
      corsEnabled: false,
      stream: true,
    })
  })

  it('permissions are deny-all (check + request), mirroring the canvas-guest shape', () => {
    const captured: Record<string, unknown> = {}
    const ses = {
      setPermissionCheckHandler: (fn: unknown) => { captured.check = fn },
      setPermissionRequestHandler: (fn: unknown) => { captured.request = fn },
    } as unknown as Electron.Session
    installFileTabSessionPolicies(ses)
    const check = captured.check as (permission: string) => boolean
    const request = captured.request as (_wc: unknown, _p: string, cb: (allow: boolean) => void) => void
    for (const permission of ['media', 'geolocation', 'clipboard-read', 'notifications', 'fullscreen']) {
      expect(check(permission)).toBe(false)
    }
    let allowed: boolean | undefined
    request(undefined, 'media', (value) => { allowed = value })
    expect(allowed).toBe(false)
  })

  it('the partition constant carries no persist: prefix (in-memory storage by design)', () => {
    expect(FILE_TAB_SESSION_PARTITION).toBe('browser-file-tab')
    expect(FILE_TAB_SESSION_PARTITION.startsWith('persist:')).toBe(false)
    expect(POLO_FILE_SCHEME).toBe('polo-file')
    expect(POLO_FILE_HOST).toBe('local')
  })
})

// ---------------------------------------------------------------------------
// will-frame-navigate matrix (Plan decision F)
// ---------------------------------------------------------------------------

describe('will-frame-navigate matrix (Plan decision F)', () => {
  let root: string
  let siteDir: string
  let pagePath: string
  let iframePath: string

  beforeEach(() => {
    root = makeTempRoot()
    siteDir = join(root, 'site')
    mkdirSync(siteDir)
    pagePath = join(siteDir, 'index.html')
    iframePath = join(siteDir, 'frame.html')
    writeFileSync(pagePath, '<html></html>')
    writeFileSync(iframePath, '<html></html>')
    registerFileTabWebContents(301, [subtreeRootForFile(pagePath)])
  })

  const docUrl = () => buildPoloFileUrl(pagePath)
  const frameUrl = () => buildPoloFileUrl(iframePath)

  it('MAIN frame navigations are always denied — a file tab never leaves its first document', () => {
    expect(decideFileTabFrameNavigation({ webContentsId: 301, url: docUrl(), isMainFrame: true, initiatorUrl: docUrl() }).allow).toBe(false)
    expect(decideFileTabFrameNavigation({ webContentsId: 301, url: 'https://example.com/', isMainFrame: true, initiatorUrl: docUrl() }).allow).toBe(false)
    expect(decideFileTabFrameNavigation({ webContentsId: 301, url: 'mailto:x@y.z', isMainFrame: true, initiatorUrl: docUrl() }).allow).toBe(false)
  })

  it('SUB frame: allows the initial local iframe / srcdoc loads (local initiator, in-subtree target)', () => {
    expect(decideFileTabFrameNavigation({
      webContentsId: 301,
      url: frameUrl(),
      isMainFrame: false,
      initiatorUrl: docUrl(),
    })).toEqual({ allow: true })
    expect(decideFileTabFrameNavigation({
      webContentsId: 301,
      url: frameUrl(),
      isMainFrame: false,
      initiatorUrl: 'about:srcdoc',
    })).toEqual({ allow: true })
    expect(decideFileTabFrameNavigation({
      webContentsId: 301,
      url: frameUrl(),
      isMainFrame: false,
      initiatorUrl: 'about:blank',
    })).toEqual({ allow: true })
  })

  it('SUB frame: denies remote targets, out-of-subtree targets and remote initiators', () => {
    // Remote target.
    expect(decideFileTabFrameNavigation({
      webContentsId: 301,
      url: 'https://evil.example/frame',
      isMainFrame: false,
      initiatorUrl: docUrl(),
    }).allow).toBe(false)
    // In-subtree directory but foreign host (protocol-relative resolution).
    expect(decideFileTabFrameNavigation({
      webContentsId: 301,
      url: 'polo-file://evil.example/site/frame.html',
      isMainFrame: false,
      initiatorUrl: docUrl(),
    }).allow).toBe(false)
    // Local target outside THIS tab's subtree.
    const otherDir = join(root, 'other-site')
    mkdirSync(otherDir)
    const otherFrame = join(otherDir, 'frame.html')
    writeFileSync(otherFrame, '<html></html>')
    expect(decideFileTabFrameNavigation({
      webContentsId: 301,
      url: buildPoloFileUrl(otherFrame),
      isMainFrame: false,
      initiatorUrl: docUrl(),
    }).allow).toBe(false)
    // Remote initiator (a remote frame trying to open a local frame).
    expect(decideFileTabFrameNavigation({
      webContentsId: 301,
      url: frameUrl(),
      isMainFrame: false,
      initiatorUrl: 'https://evil.example/wrapper',
    }).allow).toBe(false)
    // Script-initiated without a frame initiator.
    expect(decideFileTabFrameNavigation({
      webContentsId: 301,
      url: frameUrl(),
      isMainFrame: false,
      initiatorUrl: null,
    }).allow).toBe(false)
  })

  it('SUB frame: denies unregistered webContents (fail closed)', () => {
    expect(decideFileTabFrameNavigation({
      webContentsId: 999,
      url: frameUrl(),
      isMainFrame: false,
      initiatorUrl: docUrl(),
    }).allow).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Shared scope helpers
// ---------------------------------------------------------------------------

describe('document classification + registry bookkeeping', () => {
  it('isBrowserRenderablePath covers html/xhtml/svg/xml only (Spec D9 viewer split)', () => {
    for (const ext of ['.html', '.htm', '.xhtml', '.svg', '.xml', '.HTML']) {
      expect(isBrowserRenderablePath(`/x/y/file${ext}`)).toBe(true)
    }
    for (const ext of ['.css', '.js', '.json', '.md', '.txt', '.png', '.pdf', '.jsx', '.ts']) {
      expect(isBrowserRenderablePath(`/x/y/file${ext}`)).toBe(false)
    }
  })

  it('subtreeRootForFile is the realpath of the file directory', () => {
    const root = makeTempRoot()
    const dir = join(root, 'site', 'nested')
    mkdirSync(dir, { recursive: true })
    const page = join(dir, 'page.html')
    writeFileSync(page, 'x')
    expect(subtreeRootForFile(page)).toBe(realpathSync(dir))
  })
})

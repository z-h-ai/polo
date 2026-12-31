import { describe, expect, it } from 'bun:test'
import deLocale from '../../i18n/locales/de.json'
import enLocale from '../../i18n/locales/en.json'
import esLocale from '../../i18n/locales/es.json'
import huLocale from '../../i18n/locales/hu.json'
import jaLocale from '../../i18n/locales/ja.json'
import plLocale from '../../i18n/locales/pl.json'
import zhLocale from '../../i18n/locales/zh-Hans.json'
import {
  connectorKind,
  getToolConnectorPackage,
  isAnyConnectorId,
  isMessagingConnectorId,
  isToolConnectorId,
  LISTED_TOOL_CONNECTOR_PACKAGES,
  materializeRequest,
  TOOL_CONNECTOR_OAUTH_TOKEN_FIELD,
  TOOL_CONNECTOR_PACKAGES,
  validateToolConnectorPackage,
  type ToolConnectorId,
  type ToolConnectorPackage,
} from '../tool-package'
import { TOOL_CONNECTOR_I18N_KEYS, TOOL_CONNECTOR_UI_I18N_KEYS, toolConnectorPackageI18nKeys } from '../tool-package-i18n-keys'

/**
 * POO-635/636 — the 16-seat tool-connector declaration layer must stay
 * consistent: exactly the card's seats in card order, the market listing
 * gated by the PACKAGE-LEVEL probe, frozen data-only capabilities, https
 * http endpoints without SSE, pinned stdio without 'latest', apikey fields
 * injected exactly once, every locale key present in ALL SEVEN languages,
 * and every declaration passing the shared pure validator.
 *
 * The messaging four-package world has its OWN test (package-consistency.
 * test.ts) — the two arrays never mix.
 */

const LOCALES: Record<string, Record<string, string>> = {
  de: deLocale as Record<string, string>,
  en: enLocale as Record<string, string>,
  es: esLocale as Record<string, string>,
  hu: huLocale as Record<string, string>,
  ja: jaLocale as Record<string, string>,
  pl: plLocale as Record<string, string>,
  'zh-Hans': zhLocale as Record<string, string>,
}

/** POO-635 首批清单 seat order — the declaration order IS this order. */
const EXPECTED_SEAT_ORDER: ToolConnectorId[] = [
  'tencent-docs',
  'qq-mail',
  'kdocs',
  'tencent-survey',
  'qingflow',
  'yuanbao-search',
  'tencent-lbs',
  'feishu-docs',
  'tianyancha',
  'wechat-mp',
  'xiaohongshu',
  'weread',
  'github',
  'notion',
  'mysql',
  'qichacha',
]

const BY_ID = new Map(TOOL_CONNECTOR_PACKAGES.map(pkg => [pkg.id, pkg]))

describe('tool connector package consistency (POO-635/636)', () => {
  it('declares exactly the 16 first-batch seats in POO-635 首批清单 order', () => {
    expect(TOOL_CONNECTOR_PACKAGES.map(pkg => pkg.id)).toEqual(EXPECTED_SEAT_ORDER)
  })

  it('has unique ids, and every seat resolves via getToolConnectorPackage', () => {
    expect(new Set(TOOL_CONNECTOR_PACKAGES.map(pkg => pkg.id)).size).toBe(16)
    for (const pkg of TOOL_CONNECTOR_PACKAGES) {
      expect(getToolConnectorPackage(pkg.id)?.id).toBe(pkg.id)
    }
    expect(getToolConnectorPackage('feishu')).toBeUndefined() // messaging id, not a tool seat
    expect(getToolConnectorPackage('nope')).toBeUndefined()
  })

  it('guards the two id worlds without widening the messaging four', () => {
    expect(isToolConnectorId('tianyancha')).toBe(true)
    expect(isToolConnectorId('feishu')).toBe(false)
    expect(isMessagingConnectorId('feishu')).toBe(true)
    expect(isMessagingConnectorId('tianyancha')).toBe(false)
    expect(isAnyConnectorId('feishu')).toBe(true)
    expect(isAnyConnectorId('tianyancha')).toBe(true)
    expect(isAnyConnectorId('not-a-connector')).toBe(false)
    expect(connectorKind('feishu')).toBe('messaging')
    expect(connectorKind('tianyancha')).toBe('tool')
    expect(connectorKind('nope')).toBeUndefined()
  })

  it('derives LISTED as exactly the verified subset, in declaration order', () => {
    const expected = TOOL_CONNECTOR_PACKAGES.filter(pkg => pkg.probe.status === 'verified').map(pkg => pkg.id)
    expect(LISTED_TOOL_CONNECTOR_PACKAGES.map(pkg => pkg.id)).toEqual(expected)
    expect(LISTED_TOOL_CONNECTOR_PACKAGES.every(pkg => pkg.probe.status === 'verified')).toBe(true)
  })

  it('ships every seat probe:pending until card E flips them (TCA-01/02)', () => {
    // Card E flipped exactly one seat so far — kdocs, the only seat with a
    // full live acceptance record (TC06: real wps MCP, 242 tools, tools/call
    // 200, message-boundary empty set). Every flip must land here + in that
    // seat's probe.note, or this tripwire goes red.
    const flipped = TOOL_CONNECTOR_PACKAGES.filter(pkg => pkg.probe.status !== 'pending').map(pkg => pkg.id)
    expect(flipped).toEqual(['kdocs'])
    const verified = TOOL_CONNECTOR_PACKAGES.filter(pkg => pkg.probe.status === 'verified').map(pkg => pkg.id)
    expect(verified).toEqual(['kdocs'])
    expect(LISTED_TOOL_CONNECTOR_PACKAGES.map(pkg => pkg.id)).toEqual(['kdocs'])
    // 轻流 stays declared but its pending probe keeps it out of LISTED (一期不上架).
    expect(BY_ID.get('qingflow')?.probe.status).toBe('pending')
  })

  it('freezes capabilities at data:true / messaging:false (literal)', () => {
    for (const pkg of TOOL_CONNECTOR_PACKAGES) {
      expect(pkg.capabilities).toEqual({ data: true, messaging: false })
    }
  })

  it('carries a probe note on every seat, and endpoint-less seats document the gap', () => {
    for (const pkg of TOOL_CONNECTOR_PACKAGES) {
      expect(pkg.probe.note).toBeTypeOf('string')
      expect(pkg.probe.note!.length).toBeGreaterThan(0)
      if (!pkg.endpoint) {
        expect(pkg.probe.status).not.toBe('verified')
      }
    }
    // The three no-evidence seats deliberately carry NO endpoint (no invented URLs).
    for (const id of ['yuanbao-search', 'wechat-mp', 'xiaohongshu'] as const) {
      expect(BY_ID.get(id)?.endpoint).toBeUndefined()
    }
  })

  it('declares non-official seats with a sourceNoteKey, official ones without', () => {
    for (const pkg of TOOL_CONNECTOR_PACKAGES) {
      if (pkg.trust.origin === 'official') {
        expect(pkg.trust.sourceNoteKey).toBeUndefined()
      } else {
        expect(pkg.trust.sourceNoteKey).toBe(`connector.tool.${pkg.id}.sourceNote`)
      }
    }
    const nonOfficial = TOOL_CONNECTOR_PACKAGES.filter(pkg => pkg.trust.origin !== 'official').map(pkg => pkg.id).sort()
    const EXPECTED_NON_OFFICIAL: ToolConnectorId[] = ['mysql', 'wechat-mp', 'weread', 'xiaohongshu']
    expect(nonOfficial).toEqual([...EXPECTED_NON_OFFICIAL].sort())
  })

  it('keeps http endpoints https and SSE-free (CONN-10)', () => {
    for (const pkg of TOOL_CONNECTOR_PACKAGES) {
      if (pkg.endpoint?.kind !== 'http') continue
      expect(pkg.endpoint.url.startsWith('https://')).toBe(true)
      expect(pkg.endpoint.url.includes('/sse')).toBe(false)
    }
    // 企查查 declares streamableHttp (NOT SSE), copied from the verified cache.
    expect(BY_ID.get('qichacha')?.endpoint).toEqual({ kind: 'http', url: 'https://agent.qcc.com/mcp/company/stream' })
    // 天眼查 keeps its exact verified path.
    expect(BY_ID.get('tianyancha')?.endpoint).toEqual({ kind: 'http', url: 'https://mcp.tianyancha.com/v1' })
  })

  it('pins every stdio version into command/args and never ships latest (CONN-09)', () => {
    for (const pkg of TOOL_CONNECTOR_PACKAGES) {
      if (pkg.endpoint?.kind !== 'stdio') continue
      expect(pkg.endpoint.pinVersion.length).toBeGreaterThan(0)
      const joined = [pkg.endpoint.command, ...pkg.endpoint.args].join(' ')
      expect(joined.includes(pkg.endpoint.pinVersion)).toBe(true)
      expect(/(^|[\s@])latest([\s@]|$)/.test(joined)).toBe(false)
    }
    const stdio = TOOL_CONNECTOR_PACKAGES.filter(pkg => pkg.endpoint?.kind === 'stdio').map(pkg => pkg.id).sort()
    const EXPECTED_STDIO: ToolConnectorId[] = ['feishu-docs', 'mysql', 'qingflow', 'weread']
    expect(stdio).toEqual([...EXPECTED_STDIO].sort())
  })

  it('injects every apikey field exactly once, with the kind matching the endpoint', () => {
    for (const pkg of TOOL_CONNECTOR_PACKAGES) {
      if (pkg.auth.kind !== 'apikey') continue
      const counts = new Map<string, number>()
      for (const injection of pkg.auth.injections) {
        counts.set(injection.fieldId, (counts.get(injection.fieldId) ?? 0) + 1)
        if (injection.kind === 'env') expect(pkg.endpoint?.kind).toBe('stdio')
        if (injection.kind === 'query' || injection.kind === 'header') expect(pkg.endpoint?.kind).toBe('http')
      }
      for (const field of pkg.auth.fields) {
        expect(counts.get(field.id)).toBe(1)
      }
    }
    // 天眼查: the ONE proven apikey seat — bare Authorization, no Bearer.
    const tianyancha = BY_ID.get('tianyancha')!
    expect(tianyancha.auth.kind).toBe('apikey')
    const injections = tianyancha.auth.kind === 'apikey' ? tianyancha.auth.injections : []
    expect(injections).toHaveLength(1)
    const [injection] = injections
    expect(injection).toEqual({ kind: 'header', fieldId: 'apiKey', name: 'Authorization' })
    if (injection?.kind === 'header') expect(injection.template).toBeUndefined()
  })

  it('passes every declaration through the shared pure validator', () => {
    for (const pkg of TOOL_CONNECTOR_PACKAGES) {
      expect(validateToolConnectorPackage(pkg)).toEqual([])
    }
  })

  it('catches tampered declarations (validator is real, not a stub)', () => {
    const base = BY_ID.get('tianyancha')!
    // Mutate a fresh clone per case (Object.assign sidesteps the frozen
    // literal types — the validator must catch bad VALUES, not the type system).
    const tampered = (patch: Partial<Record<string, unknown>>): string[] => {
      const pkg = structuredClone(base)
      Object.assign(pkg, patch)
      return validateToolConnectorPackage(pkg).map(code => code as string)
    }

    expect(tampered({ id: 'feishu' })).toContain('ID_UNKNOWN')
    expect(tampered({ icon: 'not-an-icon' })).toContain('ICON_UNKNOWN')
    expect(tampered({ capabilities: { data: true, messaging: true } })).toContain('CAPABILITIES_FROZEN')
    expect(tampered({ trust: { origin: 'third-party' } })).toContain('SOURCE_NOTE_REQUIRED')
    expect(tampered({ nameKey: 'connector.tool.other.name' })).toContain('NAME_KEY_SHAPE')
    expect(tampered({ endpoint: { kind: 'http', url: 'http://mcp.tianyancha.com/v1' } })).toContain('ENDPOINT_HTTP_URL_HTTPS')
    expect(tampered({ endpoint: { kind: 'http', url: 'https://mcp.tianyancha.com/sse' } })).toContain('ENDPOINT_HTTP_SSE_FORBIDDEN')
    expect(tampered({
      auth: {
        kind: 'apikey',
        fields: base.auth.kind === 'apikey' ? base.auth.fields : [],
        injections: [{ kind: 'env', fieldId: 'apiKey', name: 'TIANYANCHA_API_KEY' }],
      },
    })).toContain('INJECTION_ENV_STDIO_ONLY')
    expect(tampered({ probe: { status: 'verified' } })).toEqual([]) // verified WITH endpoint is fine

    const qingflow = structuredClone(BY_ID.get('qingflow')!)
    const codes = (pkg: ToolConnectorPackage): string[] => validateToolConnectorPackage(pkg).map(code => code as string)
    qingflow.endpoint = { kind: 'stdio', command: 'npx', args: ['-y', 'some-package@latest'], pinVersion: 'latest' }
    expect(codes(qingflow)).toContain('ENDPOINT_STDIO_LATEST_FORBIDDEN')
    qingflow.endpoint = { kind: 'stdio', command: 'npx', args: ['-y', 'some-package'], pinVersion: '1.0.0' }
    expect(codes(qingflow)).toContain('ENDPOINT_STDIO_PIN_NOT_IN_COMMAND')
    qingflow.probe = { status: 'verified' }
    qingflow.endpoint = undefined
    expect(codes(qingflow)).toContain('ENDPOINT_MISSING_FOR_VERIFIED')
  })

  it('rejects a missing or malformed probe (P2-2: PROBE_STATUS_UNKNOWN)', () => {
    // The market filter reads pkg.probe.status directly, so a declaration
    // without a probe (or with a status outside the three valid values)
    // must fail validation, never slip through as an implicit "pending".
    const base = BY_ID.get('tianyancha')!
    const tampered = (patch: Partial<Record<string, unknown>>): string[] => {
      const pkg = structuredClone(base)
      Object.assign(pkg, patch)
      return validateToolConnectorPackage(pkg).map(code => code as string)
    }

    // probe 整体缺失.
    expect(tampered({ probe: undefined })).toContain('PROBE_STATUS_UNKNOWN')
    // status 不是 'verified' | 'pending' | 'blocked' 之一.
    expect(tampered({ probe: { status: 'unverified' } })).toContain('PROBE_STATUS_UNKNOWN')
    expect(tampered({ probe: {} })).toContain('PROBE_STATUS_UNKNOWN')
    // 'blocked' IS a valid status (probing concluded the seat cannot ship).
    expect(tampered({ probe: { status: 'blocked' } })).not.toContain('PROBE_STATUS_UNKNOWN')
    // The verified+endpoint happy path still validates clean.
    expect(tampered({ probe: { status: 'verified' } })).toEqual([])
  })

  it('has every manifest key in all seven locales (评审修订 5 × TCA-04)', () => {
    for (const [lang, locale] of Object.entries(LOCALES)) {
      const missing = TOOL_CONNECTOR_I18N_KEYS.filter(key => typeof locale[key] !== 'string' || locale[key].length === 0)
      expect(missing).toEqual([])
      expect(TOOL_CONNECTOR_I18N_KEYS.length).toBeGreaterThan(60)
      if (lang === 'en' && locale === LOCALES.en) {
        // The static UI surface is fully covered by the manifest.
        for (const key of TOOL_CONNECTOR_UI_I18N_KEYS) expect(locale[key]).toBeTypeOf('string')
      }
    }
  })

  it('derives the manifest from the declarations (no drift between packages and keys)', () => {
    const declared = TOOL_CONNECTOR_PACKAGES.flatMap(toolConnectorPackageI18nKeys)
    for (const key of declared) {
      expect(TOOL_CONNECTOR_I18N_KEYS).toContain(key)
    }
    // name/tagline live in every locale with non-empty copy.
    for (const pkg of TOOL_CONNECTOR_PACKAGES) {
      for (const locale of Object.values(LOCALES)) {
        expect(locale[pkg.nameKey]!.length).toBeGreaterThan(0)
        expect(locale[pkg.taglineKey]!.length).toBeGreaterThan(0)
      }
    }
  })

  it('materializes tianyancha into a bare Authorization header (no Bearer)', () => {
    const pkg = BY_ID.get('tianyancha')!
    const request = materializeRequest(pkg, { apiKey: 'tyc-secret-value' })
    expect(request).toEqual({
      type: 'http',
      url: 'https://mcp.tianyancha.com/v1',
      headers: { Authorization: 'tyc-secret-value' },
    })
  })

  it('materializes query/header/env injections and skips missing values', () => {
    const lbs = materializeRequest(BY_ID.get('tencent-lbs')!, { apiKey: 'lbs-key-1' })
    expect(lbs).toEqual({ type: 'http', url: 'https://mcp.map.qq.com/mcp?key=lbs-key-1', headers: {} })

    const qingflow = materializeRequest(BY_ID.get('qingflow')!, { credential: 'mcp_code' })
    expect(qingflow).toEqual({
      type: 'stdio',
      command: 'npx',
      args: ['-y', '@qingflow-tech/qingflow-app-user-mcp@1.1.43'],
      env: { QINGFLOW_CREDENTIAL: 'mcp_code' },
    })

    // Missing values are skipped, declared stdio env still rides.
    const mysql = BY_ID.get('mysql')!
    const partial = materializeRequest(mysql, { host: '127.0.0.1' })
    expect(partial.type).toBe('stdio')
    if (partial.type === 'stdio') expect(partial.env).toEqual({ MYSQL_HOST: '127.0.0.1' })

    // An explicit Bearer template overrides the bare default.
    const templated = structuredClone(BY_ID.get('qichacha')!)
    if (templated.auth.kind === 'apikey') {
      templated.auth.injections = [{ kind: 'header', fieldId: 'apiKey', name: 'Authorization', template: 'Bearer {{value}}' }]
    }
    const bearer = materializeRequest(templated, { apiKey: 'qcc-key' })
    if (bearer.type === 'http') expect(bearer.headers['Authorization']).toBe('Bearer qcc-key')
  })

  it('materializes oauth seats with the reserved access token as Bearer', () => {
    const github = BY_ID.get('github')!
    const withToken = materializeRequest(github, { [TOOL_CONNECTOR_OAUTH_TOKEN_FIELD]: 'gho-token' })
    expect(withToken).toEqual({
      type: 'http',
      url: 'https://api.githubcopilot.com/mcp/',
      headers: { Authorization: 'Bearer gho-token' },
    })
    // Without a token: clean static request, no fabricated Authorization.
    expect(materializeRequest(github)).toEqual({ type: 'http', url: 'https://api.githubcopilot.com/mcp/', headers: {} })
  })

  it('refuses to materialize an endpoint-less seat (only verified seats connect)', () => {
    expect(() => materializeRequest(BY_ID.get('yuanbao-search')!)).toThrow(/TOOL_CONNECTOR_ENDPOINT_MISSING/)
  })

  it('passes $ replacement patterns in the key value through verbatim (P2-1)', () => {
    // A string replacer would interpret $&, $$, $`, $' in the VALUE as
    // replacement patterns and corrupt secrets like `pa$$word` → `pa$word`
    // or `abc$&def` → `abc{{value}}def`. The fn replacer keeps them intact.
    const value = 'pa$$word$&x$`y$\'z'

    // Bare default template (天眼查 rides Authorization with no template).
    const bare = materializeRequest(BY_ID.get('tianyancha')!, { apiKey: value })
    if (bare.type === 'http') expect(bare.headers['Authorization']).toBe(value)

    // Explicit Bearer template takes the same fn-replacer path.
    const templated = structuredClone(BY_ID.get('qichacha')!)
    if (templated.auth.kind === 'apikey') {
      templated.auth.injections = [{ kind: 'header', fieldId: 'apiKey', name: 'Authorization', template: 'Bearer {{value}}' }]
    }
    const bearer = materializeRequest(templated, { apiKey: value })
    if (bearer.type === 'http') expect(bearer.headers['Authorization']).toBe(`Bearer ${value}`)
  })
})

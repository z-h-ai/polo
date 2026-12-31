/**
 * POO-635/POO-636 — the TOOL connector package contract (pure data,
 * renderer-safe).
 *
 * 「应用连接」 seats: every package declares ONE external MCP service — its
 * card copy keys + icon (名片), its frozen capabilities (data-only), its auth
 * shape (none / apikey / oauth), its endpoint (http streamableHttp, NO SSE /
 * pinned stdio), and the package-level probe that gates the market listing.
 * This is a PARALLEL contract, not a subtype: ToolConnectorPackage shares
 * field NAMES with ConnectorPackage (id/nameKey/taglineKey/icon/capabilities)
 * so the renderer composes both behind one view-model, while the messaging
 * four-bundle world (ConnectorId, CONNECTOR_PACKAGES, ConnectorAuthFlow) stays
 * untouched — package-consistency.test pins that world at exactly four
 * packages / four flows.
 *
 * The market renders LISTED_TOOL_CONNECTOR_PACKAGES only (POO-636 评审修订 1):
 * a seat is listed only after the acceptance flow (POO-635 card E) flipped its
 * PACKAGE-LEVEL probe.status to 'verified' — for EVERY auth kind, so an
 * unverified apikey/none/stdio seat stays off the market exactly like an
 * unverified oauth seat. Every freshly declared seat ships 'pending', so the
 * 应用连接 section starts empty on purpose.
 *
 * Renderer-safe: pure data + pure functions only (no node imports) — same
 * discipline as the catalog barrel.
 */

import { isConnectorId } from './catalog'
import type { ConnectorId } from './types'
import { FEISHU_DOCS_TOOL_PACKAGE } from './tool-packages/feishu-docs'
import { GITHUB_TOOL_PACKAGE } from './tool-packages/github'
import { KDOCS_TOOL_PACKAGE } from './tool-packages/kdocs'
import { MYSQL_TOOL_PACKAGE } from './tool-packages/mysql'
import { NOTION_TOOL_PACKAGE } from './tool-packages/notion'
import { QICHACHA_TOOL_PACKAGE } from './tool-packages/qichacha'
import { QINGFLOW_TOOL_PACKAGE } from './tool-packages/qingflow'
import { QQ_MAIL_TOOL_PACKAGE } from './tool-packages/qq-mail'
import { TENCENT_DOCS_TOOL_PACKAGE } from './tool-packages/tencent-docs'
import { TENCENT_LBS_TOOL_PACKAGE } from './tool-packages/tencent-lbs'
import { TENCENT_SURVEY_TOOL_PACKAGE } from './tool-packages/tencent-survey'
import { TIANYANCHA_TOOL_PACKAGE } from './tool-packages/tianyancha'
import { WECHAT_MP_TOOL_PACKAGE } from './tool-packages/wechat-mp'
import { WEREAD_TOOL_PACKAGE } from './tool-packages/weread'
import { XIAOHONGSHU_TOOL_PACKAGE } from './tool-packages/xiaohongshu'
import { YUANBAO_SEARCH_TOOL_PACKAGE } from './tool-packages/yuanbao-search'

/**
 * The 16 first-batch tool connector ids (POO-635 首批清单, declaration order
 * = the card's seat order). `qingflow` is declared but its probe keeps it out
 * of the market (一期不上架); `qichacha` is the 递补位 seat.
 */
export type ToolConnectorId =
  | 'tencent-docs'
  | 'qq-mail'
  | 'kdocs'
  | 'tencent-survey'
  | 'qingflow'
  | 'yuanbao-search'
  | 'tencent-lbs'
  | 'feishu-docs'
  | 'tianyancha'
  | 'wechat-mp'
  | 'xiaohongshu'
  | 'weread'
  | 'github'
  | 'notion'
  | 'mysql'
  | 'qichacha'

/**
 * Every connector id across both worlds — the widened instance-row id. The
 * messaging world (ConnectorId) is NOT widened; this union only RELAXES the
 * readers (instance rows, failure pushes, instance keys), so messaging
 * dispatch keeps narrowing through isConnectorId.
 */
export type AnyConnectorId = ConnectorId | ToolConnectorId

/**
 * Card icon id for tool connectors: a lucide glyph name (the UI maps it to
 * the lucide component) or the 'tool-generic' fallback. Deliberately NOT the
 * messaging ConnectorIconId (that stays the four brand-mark ids).
 */
export type ToolConnectorIconId =
  | 'book-open'
  | 'building'
  | 'building-2'
  | 'clipboard-list'
  | 'database'
  | 'file-text'
  | 'files'
  | 'github'
  | 'heart'
  | 'library'
  | 'mail'
  | 'map-pin'
  | 'megaphone'
  | 'pen-line'
  | 'search'
  | 'tool-generic'
  | 'workflow'

/** Every icon id the market may render (alphabetical; used by the validator). */
export const TOOL_CONNECTOR_ICON_IDS: readonly ToolConnectorIconId[] = [
  'book-open',
  'building',
  'building-2',
  'clipboard-list',
  'database',
  'file-text',
  'files',
  'github',
  'heart',
  'library',
  'mail',
  'map-pin',
  'megaphone',
  'pen-line',
  'search',
  'tool-generic',
  'workflow',
]

/**
 * Where a seat's service comes from (POO-635 信任口径): 'official' = the
 * vendor's own endpoint, 'marketplace' = listed on the Tencent Cloud MCP
 * marketplace with a passed security scan, 'third-party' = any other external
 * project. Non-official seats MUST carry a sourceNoteKey (卡面标注来源).
 */
export type ToolConnectorTrustOrigin = 'official' | 'marketplace' | 'third-party'

/**
 * ONE apikey field the user fills in the credential wizard. `secret` masks
 * the input. The label/placeholder are i18n KEYS (never literals).
 */
export interface ToolConnectorField {
  id: string
  labelKey: string
  placeholderKey: string
  required: boolean
  secret: boolean
}

/**
 * How ONE apikey field reaches the endpoint. `header` rides an HTTP header —
 * `template` defaults to '{{value}}' (a BARE value), so seats refusing the
 * Bearer convention (天眼查) declare 'Authorization' with the default
 * template. `query` appends an HTTP query parameter (http seats only). `env`
 * sets a stdio environment variable (stdio seats only).
 */
export type ToolConnectorInjection =
  | { kind: 'header'; fieldId: string; name: string; template?: string }
  | { kind: 'query'; fieldId: string; name: string }
  | { kind: 'env'; fieldId: string; name: string }

/**
 * The three auth shapes of the tool world. `oauth` rides the PoloOAuth
 * sub-flow (POO-635: prepareMcpOAuth + localhost callback), `apikey` stores
 * the fields in the encrypted credential store, `none` = an open endpoint.
 * This is a SEPARATE family from ConnectorAuthFlow (which stays at exactly
 * four values).
 */
export type ToolConnectorAuth =
  | { kind: 'none' }
  | { kind: 'apikey'; fields: readonly ToolConnectorField[]; injections: readonly ToolConnectorInjection[] }
  | { kind: 'oauth'; clientId?: string }

/**
 * The two endpoint shapes. `http` = streamable HTTP ONLY — SSE is not
 * supported by the Polo MCP layer (mcp/validation.ts rides PoloMcpClient
 * HTTP-only), so the url must be https and never an /sse path. `stdio` =
 * a local subprocess with a PINNED version: pinVersion must appear in the
 * command or args and 'latest' must not (POO-635 CONN-09).
 */
export type ToolConnectorEndpoint =
  | { kind: 'http'; url: string; headers?: Record<string, string> }
  | {
      kind: 'stdio'
      command: string
      args: readonly string[]
      pinVersion: string
      env?: Record<string, string>
    }

/**
 * POO-636 评审修订 1/4 — the PACKAGE-LEVEL probe. `pending` = declared but
 * never real-connection verified (the market hides the seat), `verified` =
 * the acceptance flow proved the seat end-to-end (card E flips it, writing
 * via/checkedAt/note as evidence), `blocked` = probing concluded the seat
 * cannot ship. Applies to EVERY auth kind — 评审修订 1 lifts the probe from
 * the oauth branch to the package so an unverified seat can never reach the
 * market by「猜成非 oauth」.
 */
export interface ToolConnectorProbe {
  status: 'verified' | 'pending' | 'blocked'
  /** How the probe passed: declared client / dynamic registration / polo-ai fallback. */
  via?: 'static' | 'dynamic' | 'fallback'
  /** ISO timestamp of the verification (card E's evidence). */
  checkedAt?: string
  /** Free-form evidence note (not user-visible). */
  note?: string
}

/**
 * ONE tool connector's full declaration. Deliberately WITHOUT the messaging
 * package's components/recommended/dataPlanes: tool connectors carry no
 * session-tool components (the MCP server IS the tool source), no first-run
 * recommendation slot, no data planes.
 */
export interface ToolConnectorPackage {
  id: ToolConnectorId
  /** i18n key of the display name (e.g. connector.tool.tianyancha.name). */
  nameKey: string
  /** i18n key of the one-line value proposition. */
  taglineKey: string
  /** Card icon id; the UI maps it to a lucide glyph or the generic fallback. */
  icon: ToolConnectorIconId
  /** Where the service comes from; non-official MUST carry sourceNoteKey. */
  trust: { origin: ToolConnectorTrustOrigin; sourceNoteKey?: string }
  /** Frozen literals: tool connectors carry data tools only, never messaging. */
  capabilities: { data: true; messaging: false }
  auth: ToolConnectorAuth
  /**
   * Absent while the endpoint evidence is still unverified (the probe gates
   * listing anyway). A verified seat MUST have one.
   */
  endpoint?: ToolConnectorEndpoint
  probe: ToolConnectorProbe
}

/** All 16 first-batch declarations, in POO-635 首批清单 seat order. */
export const TOOL_CONNECTOR_PACKAGES: readonly ToolConnectorPackage[] = [
  TENCENT_DOCS_TOOL_PACKAGE,
  QQ_MAIL_TOOL_PACKAGE,
  KDOCS_TOOL_PACKAGE,
  TENCENT_SURVEY_TOOL_PACKAGE,
  QINGFLOW_TOOL_PACKAGE,
  YUANBAO_SEARCH_TOOL_PACKAGE,
  TENCENT_LBS_TOOL_PACKAGE,
  FEISHU_DOCS_TOOL_PACKAGE,
  TIANYANCHA_TOOL_PACKAGE,
  WECHAT_MP_TOOL_PACKAGE,
  XIAOHONGSHU_TOOL_PACKAGE,
  WEREAD_TOOL_PACKAGE,
  GITHUB_TOOL_PACKAGE,
  NOTION_TOOL_PACKAGE,
  MYSQL_TOOL_PACKAGE,
  QICHACHA_TOOL_PACKAGE,
]

/**
 * The market subset: exactly the seats whose PACKAGE-LEVEL probe says
 * 'verified', in declaration order. Every seat ships 'pending', so this
 * starts EMPTY — listing is flipped by POO-635 card E's acceptance flow,
 * never by a declaration edit alone.
 */
export const LISTED_TOOL_CONNECTOR_PACKAGES: readonly ToolConnectorPackage[] =
  TOOL_CONNECTOR_PACKAGES.filter(pkg => pkg.probe.status === 'verified')

const TOOL_PACKAGE_BY_ID = new Map<string, ToolConnectorPackage>(
  TOOL_CONNECTOR_PACKAGES.map(pkg => [pkg.id, pkg]),
)

/** True when the id names one of the 16 tool connector seats. */
export function isToolConnectorId(id: string): id is ToolConnectorId {
  return TOOL_PACKAGE_BY_ID.has(id)
}

/** True when the id names a connector of either world (messaging OR tool). */
export function isAnyConnectorId(id: string): id is AnyConnectorId {
  return isConnectorId(id) || isToolConnectorId(id)
}

/**
 * True when the id names a MESSAGING bundle (one of the four built-ins).
 * The connectedOnceAt backfills and the messaging dispatch narrow through
 * this predicate — tool connectors never count as messaging.
 */
export function isMessagingConnectorId(id: string): id is ConnectorId {
  return isConnectorId(id)
}

/** Which world the id belongs to: 'messaging' (four built-ins), 'tool' (16 seats), else undefined. */
export function connectorKind(id: string): 'messaging' | 'tool' | undefined {
  if (isConnectorId(id)) return 'messaging'
  if (isToolConnectorId(id)) return 'tool'
  return undefined
}

/** Tool package declaration for a connector id, or undefined for a foreign id. */
export function getToolConnectorPackage(id: string): ToolConnectorPackage | undefined {
  return TOOL_PACKAGE_BY_ID.get(id)
}

// ---------------------------------------------------------------------------
// validateToolConnectorPackage — the pure validator shared by the repo tests
// (tool-package-consistency.test) and the polo-connector-creator operator
// skill (POO-635 card E / CONN-06/08/09). Returns machine error codes; an
// EMPTY array means the declaration is well-formed.
// ---------------------------------------------------------------------------

/** Every validate error code, for exhaustive consumer handling. */
export type ToolConnectorValidationError =
  | 'APIKEY_FIELDS_EMPTY'
  | 'AUTH_KIND_UNKNOWN'
  | 'CAPABILITIES_FROZEN'
  | 'ENDPOINT_HTTP_SSE_FORBIDDEN'
  | 'ENDPOINT_HTTP_URL_HTTPS'
  | 'ENDPOINT_KIND_UNKNOWN'
  | 'ENDPOINT_MISSING_FOR_APIKEY'
  | 'ENDPOINT_MISSING_FOR_VERIFIED'
  | 'ENDPOINT_STDIO_LATEST_FORBIDDEN'
  | 'ENDPOINT_STDIO_PIN_MISSING'
  | 'ENDPOINT_STDIO_PIN_NOT_IN_COMMAND'
  | 'FIELD_ID_DUPLICATE'
  | 'FIELD_KEY_SHAPE'
  | 'FIELD_NOT_INJECTED_ONCE'
  | 'ICON_UNKNOWN'
  | 'ID_UNKNOWN'
  | 'INJECTION_FIELD_UNKNOWN'
  | 'INJECTION_HEADER_HTTP_ONLY'
  | 'INJECTION_ENV_STDIO_ONLY'
  | 'INJECTION_QUERY_HTTP_ONLY'
  | 'NAME_KEY_SHAPE'
  | 'PROBE_STATUS_UNKNOWN'
  | 'SOURCE_NOTE_FORBIDDEN_ON_OFFICIAL'
  | 'SOURCE_NOTE_REQUIRED'
  | 'TAGLINE_KEY_SHAPE'
  | 'TRUST_ORIGIN_UNKNOWN'

/**
 * Validate ONE declaration. Pure: no i18n lookups, no network — the operator
 * skill and the repo tests feed it the same object. Rules mirror POO-635's
 * acceptance list (CONN-06/09): frozen capabilities, https-only http urls
 * without SSE, pinned stdio without 'latest', every apikey field injected
 * exactly once with the injection kind matching the endpoint, non-official
 * seats carrying a source note key, and a verified probe requiring an
 * endpoint (a seat without one can never be listed).
 */
export function validateToolConnectorPackage(pkg: ToolConnectorPackage): readonly ToolConnectorValidationError[] {
  const errors: ToolConnectorValidationError[] = []

  if (!isToolConnectorId(pkg.id)) {
    return ['ID_UNKNOWN']
  }
  const id = pkg.id

  if (pkg.nameKey !== `connector.tool.${id}.name`) errors.push('NAME_KEY_SHAPE')
  if (pkg.taglineKey !== `connector.tool.${id}.tagline`) errors.push('TAGLINE_KEY_SHAPE')
  if (!TOOL_CONNECTOR_ICON_IDS.includes(pkg.icon)) errors.push('ICON_UNKNOWN')

  if (pkg.trust?.origin !== 'official' && pkg.trust?.origin !== 'marketplace' && pkg.trust?.origin !== 'third-party') {
    errors.push('TRUST_ORIGIN_UNKNOWN')
  }
  if (pkg.trust?.origin === 'official') {
    if (pkg.trust.sourceNoteKey !== undefined) errors.push('SOURCE_NOTE_FORBIDDEN_ON_OFFICIAL')
  } else if (pkg.trust?.sourceNoteKey !== `connector.tool.${id}.sourceNote`) {
    errors.push('SOURCE_NOTE_REQUIRED')
  }

  if (pkg.capabilities?.data !== true || pkg.capabilities?.messaging !== false) {
    errors.push('CAPABILITIES_FROZEN')
  }

  const auth = pkg.auth
  const endpoint = pkg.endpoint
  if (!auth || (auth.kind !== 'none' && auth.kind !== 'apikey' && auth.kind !== 'oauth')) {
    return [...errors, 'AUTH_KIND_UNKNOWN']
  }

  // The injection/field wiring of apikey seats.
  if (auth.kind === 'apikey') {
    const fields = auth.fields ?? []
    if (fields.length === 0) errors.push('APIKEY_FIELDS_EMPTY')
    const fieldIds = new Set<string>()
    for (const field of fields) {
      if (fieldIds.has(field.id)) errors.push('FIELD_ID_DUPLICATE')
      fieldIds.add(field.id)
      if (field.labelKey !== `connector.tool.${id}.fields.${field.id}.label`
        || field.placeholderKey !== `connector.tool.${id}.fields.${field.id}.placeholder`) {
        errors.push('FIELD_KEY_SHAPE')
      }
    }
    const injectionCounts = new Map<string, number>()
    for (const injection of auth.injections ?? []) {
      if (!fieldIds.has(injection.fieldId)) errors.push('INJECTION_FIELD_UNKNOWN')
      injectionCounts.set(injection.fieldId, (injectionCounts.get(injection.fieldId) ?? 0) + 1)
      const endpointKind = endpoint?.kind
      if (injection.kind === 'query' && endpointKind !== 'http') errors.push('INJECTION_QUERY_HTTP_ONLY')
      if (injection.kind === 'header' && endpointKind !== 'http') errors.push('INJECTION_HEADER_HTTP_ONLY')
      if (injection.kind === 'env' && endpointKind !== 'stdio') errors.push('INJECTION_ENV_STDIO_ONLY')
    }
    // POO-635 acceptance #3: every apikey field is referenced by EXACTLY ONE injection.
    for (const field of fields) {
      if ((injectionCounts.get(field.id) ?? 0) !== 1) errors.push('FIELD_NOT_INJECTED_ONCE')
    }
    if (!endpoint) errors.push('ENDPOINT_MISSING_FOR_APIKEY')
  }

  if (endpoint) {
    if (endpoint.kind === 'http') {
      if (!endpoint.url.startsWith('https://')) errors.push('ENDPOINT_HTTP_URL_HTTPS')
      if (endpoint.url.includes('/sse')) errors.push('ENDPOINT_HTTP_SSE_FORBIDDEN')
    } else if (endpoint.kind === 'stdio') {
      const pin = endpoint.pinVersion ?? ''
      if (pin.length === 0) errors.push('ENDPOINT_STDIO_PIN_MISSING')
      const joined = [endpoint.command ?? '', ...(endpoint.args ?? [])].join(' ')
      if (pin.length > 0 && !joined.includes(pin)) errors.push('ENDPOINT_STDIO_PIN_NOT_IN_COMMAND')
      if (/(^|[\s@])latest([\s@]|$)/.test(joined)) errors.push('ENDPOINT_STDIO_LATEST_FORBIDDEN')
    } else {
      errors.push('ENDPOINT_KIND_UNKNOWN')
    }
  }

  // POO-636 评审 P2-2: the probe is load-bearing — the market filter reads
  // pkg.probe.status, so a missing probe or a status outside the three
  // valid values is a malformed declaration, never silently "pending".
  const probeStatus = pkg.probe?.status
  if (probeStatus !== 'verified' && probeStatus !== 'pending' && probeStatus !== 'blocked') {
    errors.push('PROBE_STATUS_UNKNOWN')
  }
  if (pkg.probe?.status === 'verified' && !endpoint) errors.push('ENDPOINT_MISSING_FOR_VERIFIED')

  return errors
}

// ---------------------------------------------------------------------------
// materializeRequest — the ONE function that turns a package + resolved
// credential values into the concrete MCP transport request (POO-635 二轮评审
// X1: owned by card A, shared by the connect flow (card B) and the session
// wiring (card D)). Pure: no i18n, no store, no network.
// ---------------------------------------------------------------------------

/** Resolved field values keyed by field id; oauth seats use the reserved key below. */
export type ToolConnectorCredentialValues = Readonly<Record<string, string>>

/** The reserved credential key carrying an oauth access token (Bearer). */
export const TOOL_CONNECTOR_OAUTH_TOKEN_FIELD = 'accessToken'

/**
 * The concrete MCP transport request, shaped to line up with the backend's
 * SdkMcpServerConfig (agent/backend/types.ts): `{ type: 'http', url, headers }`
 * or `{ type: 'stdio', command, args, env }` — never sse.
 */
export type ToolConnectorRequest =
  | { type: 'http'; url: string; headers: Record<string, string> }
  | { type: 'stdio'; command: string; args: string[]; env: Record<string, string> }

const HEADER_TEMPLATE_FIELD = '{{value}}'

/**
 * Build the transport request for ONE package. `values` carries the resolved
 * credential field values (apikey seats: keyed by field id; oauth seats: the
 * reserved 'accessToken' key). Missing/empty values are SKIPPED — the caller
 * (connect flow) decides whether a required field's absence is an error.
 * A package without an endpoint has nothing to materialize — that is a
 * caller bug (only verified seats are ever connected), so it throws.
 */
export function materializeRequest(
  pkg: ToolConnectorPackage,
  values?: ToolConnectorCredentialValues,
): ToolConnectorRequest {
  const endpoint = pkg.endpoint
  if (!endpoint) throw new Error(`TOOL_CONNECTOR_ENDPOINT_MISSING:${pkg.id}`)

  if (endpoint.kind === 'http') {
    const headers: Record<string, string> = { ...(endpoint.headers ?? {}) }
    let url = endpoint.url
    if (pkg.auth.kind === 'oauth') {
      const token = values?.[TOOL_CONNECTOR_OAUTH_TOKEN_FIELD]
      if (token) headers['Authorization'] = `Bearer ${token}`
    }
    if (pkg.auth.kind === 'apikey') {
      for (const injection of pkg.auth.injections) {
        if (injection.kind !== 'header' && injection.kind !== 'query') continue
        const value = values?.[injection.fieldId]
        if (value === undefined || value === '') continue
        if (injection.kind === 'header') {
          // The replacer MUST be a function: a string replacer interprets
          // `$` patterns in the VALUE ($&, $$, $`, $'), so a secret like
          // `pa$$word` would be silently corrupted into `pa$word`.
          headers[injection.name] = (injection.template ?? HEADER_TEMPLATE_FIELD).replaceAll(HEADER_TEMPLATE_FIELD, () => value)
        } else {
          url = `${url}${url.includes('?') ? '&' : '?'}${encodeURIComponent(injection.name)}=${encodeURIComponent(value)}`
        }
      }
    }
    return { type: 'http', url, headers }
  }

  const env: Record<string, string> = { ...(endpoint.env ?? {}) }
  if (pkg.auth.kind === 'apikey') {
    for (const injection of pkg.auth.injections) {
      if (injection.kind !== 'env') continue
      const value = values?.[injection.fieldId]
      if (value === undefined || value === '') continue
      env[injection.name] = value
    }
  }
  return { type: 'stdio', command: endpoint.command, args: [...endpoint.args], env }
}

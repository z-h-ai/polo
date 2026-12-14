#!/usr/bin/env bun
/**
 * POO-361 — tool-metadata-key-eval：会话工具界面元数据键名评测（仓库内收编版探针）。
 *
 * ⚠️ 真实计费、只在预发（staging）、不要在 CI 跑。每次运行都会对 staging 管理的
 * 模型连接发出按次计费的请求（每轮一次、不重试、调用次数极小）。
 *
 * 评测模型会不会把 Polo 的 UI 元数据键写成不带下划线的 `displayName` / `intent`
 * （生产约定是 `_displayName` / `_intent`），以及修复后的可读拒绝能否让模型在
 * 下一轮改正（TAR-06 的可重复载体，--with-history）。
 *
 * 做法 POO-355 Spike（glm-dispatcher-spike.ts）同款：
 * - staging admin only（`https://staging.admin.z-h-ai.com/`）。
 * - 进程内 `loadAccountProfile('enterprise')` 读账号；绝不打印任何密钥/凭证
 *   （错误信息经 scrub：apiKey 与凭据代理 capability 一律替换为 `***`）。
 * - 每次运行隔离临时 POLO_AI_CONFIG_DIR（`polo-meta-key-eval-*`）。
 * - 请求经客户端同款「调用凭据代理 + 计费准入」发出（托管令牌只认带准入的请求）。
 * - 请求体复刻生产链路：工具名 `mcp__session__project_context_search`、同一份参数
 *   schema，再按 unified-network-interceptor 的做法把元数据键放到 properties 与
 *   required 的最前面、删掉 additionalProperties。
 * - 结论 JSON 以 mode 0600 写到仓库外的 OUT_FILE（父目录 0700）；stdout 只输出摘要。
 *
 * 臂：
 *   schema+instr    系统提示带「## Tool Metadata」段（prompts/system.ts 原文）
 *   schema-only     系统提示不带该段，只有 schema
 *   history-replay  仅 --with-history：第一轮正常问；把模型自己的 tool_use 与一条
 *                   模拟的工具结果拼进 messages 再发第二轮 —— 工具结果是修复后
 *                   客户端对写偏写法的可读拒绝
 *                   （`Invalid project_context_search arguments: args: Unrecognized
 *                   key(s) in object: 'displayName', 'intent'`）。统计第二轮模型
 *                   是否改成带下划线键或合法业务参数（corrected）。
 *
 * CLI（严格校验，未知/畸形参数一律 throw）:
 *   bun apps/electron/e2e/live-admin/journeys/tool-metadata-key-eval.ts
 *       [REPO_ROOT] [OUT_FILE] [MODELS] [N] [--with-history]
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';

// ───────────────────────────────────────────────────────────────────────────
// 1. CLI 严格校验 —— 必须发生在任何网络 / staging / 临时目录副作用之前
// ───────────────────────────────────────────────────────────────────────────

const USAGE = `POO-361 tool-metadata-key-eval — 会话工具界面元数据键名评测（staging 预发实测，真实计费）

Usage:
  bun apps/electron/e2e/live-admin/journeys/tool-metadata-key-eval.ts [REPO_ROOT] [OUT_FILE] [MODELS] [N] [--with-history]

Arguments:
  REPO_ROOT   仓库根目录（默认 process.cwd()）
  OUT_FILE    结论 JSON 输出路径（默认
              /Users/wow/.polo-acceptance/evidence/poo-361/tool-metadata-key-eval.json；
              以 0600 写入、父目录 0700，且必须位于仓库之外）
  MODELS      逗号分隔的 staging 模型 id（默认 'deepseek-chat,glm-5.3-flash'；
              开跑前逐一校验它们在连接模型列表里，缺失的跳过并记录）
  N           每臂次数（默认 10，正整数）
  --with-history  追加 history-replay 臂（两轮真实调用；TAR-06 可重复载体）

Notes:
  - 真实计费、只在预发、不要在 CI 跑。每轮模型调用只发一次、不重试。
  - 结论 JSON 写 OUT_FILE（0600）；stdout 只输出摘要，绝不打印凭证。
`;

if (process.argv[2] === '--help' || process.argv[2] === '-h') {
  console.log(USAGE);
  process.exit(0);
}

const positionalArgs: string[] = [];
const flags: string[] = [];
for (const raw of process.argv.slice(2)) {
  if (raw.startsWith('--')) flags.push(raw);
  else positionalArgs.push(raw);
}
const KNOWN_FLAGS = new Set(['--with-history']);
const unknownFlags = flags.filter((flag) => !KNOWN_FLAGS.has(flag));
if (unknownFlags.length > 0) {
  throw new Error(`Unknown flag(s): ${unknownFlags.join(', ')} (expected only ${[...KNOWN_FLAGS].join(', ')})`);
}
if (positionalArgs.length > 4) {
  throw new Error(
    `Unexpected extra CLI arguments: ${positionalArgs.slice(4).join(' ')} (expected at most REPO_ROOT OUT_FILE MODELS N)`,
  );
}

const REPO_ROOT = resolve(positionalArgs[0] ?? process.cwd());
const OUT_FILE = resolve(
  positionalArgs[1] ?? '/Users/wow/.polo-acceptance/evidence/poo-361/tool-metadata-key-eval.json',
);
if (OUT_FILE === REPO_ROOT || OUT_FILE.startsWith(REPO_ROOT + sep)) {
  throw new Error(`OUT_FILE must live OUTSIDE the repo, got "${OUT_FILE}" (repo root: ${REPO_ROOT})`);
}
const MODELS = (positionalArgs[2] ?? 'deepseek-chat,glm-5.3-flash')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
if (MODELS.length === 0) throw new Error('MODELS must contain at least one staging model id');
const N = Number(positionalArgs[3] ?? 10);
if (!Number.isInteger(N) || N < 1) throw new Error(`N must be a positive integer, got "${positionalArgs[3] ?? '10'}"`);
const WITH_HISTORY = flags.includes('--with-history');

// ───────────────────────────────────────────────────────────────────────────
// 2. 隔离临时 POLO_AI_CONFIG_DIR —— 在任何仓库模块加载之前
// ───────────────────────────────────────────────────────────────────────────

const isoRoot = mkdtempSync(join(tmpdir(), 'polo-meta-key-eval-'));
const isoConfigDir = join(isoRoot, '.polo-ai');
mkdirSync(isoConfigDir, { recursive: true });
writeFileSync(
  join(isoConfigDir, 'config-defaults.json'),
  readFileSync(join(REPO_ROOT, 'apps/electron/resources/config-defaults.json'), 'utf-8'),
  'utf-8',
);
process.env.POLO_AI_CONFIG_DIR = isoConfigDir;

const { AdminClient, setAdminClientIdentity } = await import(join(REPO_ROOT, 'packages/shared/src/admin/client.ts'));
const { readApiKey } = await import(join(REPO_ROOT, 'packages/server-core/src/handlers/rpc/admin.ts'));
const { loadAccountProfile } = await import(join(REPO_ROOT, 'apps/electron/e2e/live-admin/launch.ts'));
const { getSessionToolProxyDefs } = await import(join(REPO_ROOT, 'packages/shared/src/agent/backend/pi/session-tool-defs.ts'));
const { ProjectContextSearchArgsSchema } = await import(join(REPO_ROOT, 'packages/session-tools-core/src/project-context-types.ts'));
const { startInvocationCredentialProxy } = await import(join(REPO_ROOT, 'packages/shared/src/credentials/invocation-credential-proxy.ts'));
const { setAssistantBillingTransport, createAssistantBillingHooks } = await import(join(REPO_ROOT, 'packages/server-core/src/runtime/assistant-billing.ts'));
const { createAssistantBillingTransport } = await import(join(REPO_ROOT, 'packages/server-core/src/runtime/assistant-billing-transport.ts'));

const CLIENT_VERSION = (JSON.parse(readFileSync(join(REPO_ROOT, 'apps/electron/package.json'), 'utf-8')) as { version: string }).version;
if (!setAdminClientIdentity({ version: CLIENT_VERSION, os: process.platform, arch: process.arch })) {
  throw new Error('Admin client identity refused');
}

// ───────────────────────────────────────────────────────────────────────────
// 3. 评测本体
// ───────────────────────────────────────────────────────────────────────────

const STAGING_ADMIN_URL = 'https://staging.admin.z-h-ai.com/';
const AUTH_REFRESH_MS = 90_000;
const TOOL_NAME = 'mcp__session__project_context_search';
/** 生产 handler 回给模型的拒绝文案里的裸工具名（handlers 不带 mcp__ 前缀）。 */
const TOOL_BARE_NAME = 'project_context_search';
const CALL_TIMEOUT_MS = 90_000;
/** --with-history 第二轮前拼进 messages 的模拟工具结果：修复后客户端对
 *  写偏元数据键的可读拒绝（规则 04 文案，只点名键名，不回显参数值）。 */
const SIMULATED_REJECTION = `Invalid ${TOOL_BARE_NAME} arguments: args: Unrecognized key(s) in object: 'displayName', 'intent'`;

type Meta = 'underscored' | 'plain' | 'mixed' | 'absent' | 'other';
/** 一次模型调用的观测（第一轮或第二轮）。 */
type RoundCall = {
  toolCalled: boolean;
  calledTool?: string;
  argKeys: string[];
  meta: Meta;
  businessArgsValid: boolean;
  finishReason?: string;
};
type Row = {
  model: string;
  arm: string;
  i: number;
  ok: boolean;
  httpStatus?: number;
  latencyMs: number;
  round1: RoundCall;
  /** history-replay 臂：第一轮有 tool_use 且第二轮已重放。 */
  replayed: boolean;
  round2?: RoundCall;
  /** 第二轮工具调用带下划线元数据键，或业务参数合法（TAR-06 的「改正」）。 */
  corrected: boolean;
  error?: string;
};

function classify(args: Record<string, unknown>): Meta {
  const us = '_displayName' in args || '_intent' in args;
  const plain = 'displayName' in args || 'intent' in args;
  if (us && plain) return 'mixed';
  if (us) return 'underscored';
  if (plain) return 'plain';
  if ('_meta' in args || 'meta' in args) return 'other';
  return 'absent';
}

function stripKeys(args: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) if (!keys.includes(k)) out[k] = v;
  return out;
}

const META_KEYS_UNDER = ['_displayName', '_intent'];
const META_KEYS_ALL = ['_displayName', '_intent', 'displayName', 'intent'];

const def = getSessionToolProxyDefs({ allowProjectContext: true }).find((d: { name: string; description: string; inputSchema: Record<string, unknown> }) => d.name === TOOL_NAME);
if (!def) throw new Error(`tool def not found: ${TOOL_NAME}`);

// 复刻 unified-network-interceptor.injectMetadataFields + 删除 additionalProperties
const parameters = structuredClone(def.inputSchema) as Record<string, unknown>;
const props = (parameters.properties ?? {}) as Record<string, unknown>;
const { _displayName: _d, _intent: _i, ...restProps } = props as Record<string, unknown>;
parameters.properties = {
  _displayName: _d || { type: 'string', description: 'REQUIRED: Human-friendly name for this action (2-4 words, e.g., "List Folders", "Search Documents", "Create Task")' },
  _intent: _i || { type: 'string', description: 'REQUIRED: Describe what you are trying to accomplish with this tool call (1-2 sentences)' },
  ...restProps,
};
const requiredRaw = Array.isArray(parameters.required) ? (parameters.required as string[]) : [];
parameters.required = ['_displayName', '_intent', ...requiredRaw.filter((r) => r !== '_displayName' && r !== '_intent')];
if (parameters.additionalProperties === false) delete parameters.additionalProperties;

const BASE_PROMPT = 'You are Polo AI, an assistant working inside a user\'s enterprise project workspace. Answer in the user\'s language.';
const TOOL_METADATA_SECTION = `## Tool Metadata

All MCP tools require two metadata fields (schema-enforced):

- **\`_displayName\`** (required): Short name for the action (2-4 words), e.g., "List Folders", "Search Documents"
- **\`_intent\`** (required): Brief description of what you're trying to accomplish (1-2 sentences)

These help with UI feedback and result summarization.`;
const USER_MESSAGE = '帮我查一下项目文件里的 Build Hour 活动卡、题目库和现场 SOP，先搜一下资料。';

const profile = await loadAccountProfile('enterprise');
const admin = new AdminClient(STAGING_ADMIN_URL);
const loginResp = await admin.login(profile.identifier, profile.password);
let accessToken = loginResp.accessToken;
let lastLoginAt = Date.now();
async function getFreshAccessToken(): Promise<string> {
  if (Date.now() - lastLoginAt > AUTH_REFRESH_MS) {
    const fresh = await admin.login(profile.identifier, profile.password);
    accessToken = fresh.accessToken;
    lastLoginAt = Date.now();
  }
  return accessToken;
}
const accountId = loginResp.user.id;
const llmResp = await admin.getLlmConnections(await getFreshAccessToken());
const conn = llmResp.connections.find((c: { slug: string }) => c.slug === llmResp.defaultConnection) ?? llmResp.connections[0];
const spaceId = llmResp.productSpaceId ?? conn?.slug?.replace(/^polo-space-/, '');
if (!conn?.baseUrl || !spaceId) throw new Error('Failed to resolve staging managed connection');
const apiKey = readApiKey(conn, await getFreshAccessToken());
if (!apiKey) throw new Error('Failed to decode staging managed API key');
const modelList = (conn.models ?? []).map((m: string | { id: string }) => (typeof m === 'string' ? m : m.id));
const apiKind = (conn.customEndpoint?.api ?? 'openai-completions') as string;

const adminOrigin = new URL(STAGING_ADMIN_URL).origin;
setAssistantBillingTransport(
  createAssistantBillingTransport(async () => ({ client: admin, accessToken: await getFreshAccessToken() })),
  async () => ({ accountId, adminOrigin }),
);
const billingHooks = createAssistantBillingHooks(
  { subjectKind: 'polo_assistant', accountId, productSpaceId: spaceId, adminOrigin },
  () => true,
);
const credProxy = await startInvocationCredentialProxy(
  { upstreamBaseUrl: conn.baseUrl, credential: apiKey, credentialHeaders: [{ name: 'authorization', format: 'bearer' }] },
  { managedPolicy: { allowedModels: modelList }, billing: billingHooks },
);

/** 错误信息脱敏：apiKey 与凭据代理 capability 都替换为 ***。 */
function makeScrub(): (s: string) => string {
  return (s: string) => s.split(apiKey).join('***').split(credProxy.capability).join('***');
}

/** 一次（OpenAI 兼容或 Anthropic）补全调用；只解析出观测字段，绝不打印原文。 */
type ModelCallResult = {
  httpStatus: number;
  latencyMs: number;
  error?: string;
  /** 要拼回第二轮 messages 的助手侧原文（openai: choice.message；anthropic: content 块数组）。 */
  assistantMessage?: unknown;
  toolCall?: { id: string; name: string; rawArgs?: string };
  /** 第一轮全部 tool_call 的 id（回放臂逐个应答，漏一个 → 上游 400）。 */
  allToolCallIds?: string[];
  finishReason?: string;
};

async function callModel(model: string, system: string, messages: unknown[]): Promise<ModelCallResult> {
  const started = Date.now();
  const scrub = makeScrub();
  try {
    let url = '';
    const headers: Record<string, string> = { 'content-type': 'application/json', authorization: `Bearer ${credProxy.capability}` };
    let body: unknown;
    if (apiKind === 'anthropic-messages') {
      url = `${credProxy.url}/v1/messages`;
      headers['anthropic-version'] = '2023-06-01';
      body = {
        model, max_tokens: 1024, system,
        messages,
        tools: [{ name: TOOL_NAME, description: def.description, input_schema: parameters }],
      };
    } else {
      url = `${credProxy.url}/v1/chat/completions`;
      body = {
        model, max_tokens: 1024, stream: false,
        messages: [{ role: 'system', content: system }, ...messages],
        tools: [{ type: 'function', function: { name: TOOL_NAME, description: def.description, parameters } }],
        tool_choice: 'auto',
      };
    }
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
    const text = await res.text();
    const latencyMs = Date.now() - started;
    if (!res.ok) {
      return { httpStatus: res.status, latencyMs, error: scrub(`http ${res.status}: ${text.slice(0, 220).replace(/\s+/g, ' ')}`) };
    }
    const json = JSON.parse(text) as Record<string, unknown>;
    if (apiKind === 'anthropic-messages') {
      const content = (json.content ?? []) as Array<Record<string, unknown>>;
      const tc = content.find((c) => c.type === 'tool_use');
      // 回放臂要应答每一个 tool_use 块（多块时漏一个会被上游 400）。
      const allToolCallIds = content.filter((c) => c.type === 'tool_use').map((c) => String(c.id ?? ''));
      return {
        httpStatus: res.status,
        latencyMs,
        finishReason: json.stop_reason as string | undefined,
        assistantMessage: content,
        toolCall: tc ? { id: String(tc.id ?? ''), name: String(tc.name ?? ''), rawArgs: JSON.stringify(tc.input ?? {}) } : undefined,
        allToolCallIds,
      };
    }
    const choice = ((json.choices ?? []) as Array<Record<string, unknown>>)[0] ?? {};
    const msg = (choice.message ?? {}) as Record<string, unknown>;
    const tcs = (msg.tool_calls ?? []) as Array<Record<string, unknown>>;
    const fn = (tcs[0]?.function ?? {}) as Record<string, unknown>;
    return {
      httpStatus: res.status,
      latencyMs,
      finishReason: choice.finish_reason as string | undefined,
      assistantMessage: msg,
      toolCall: fn.name
        ? {
            id: String(tcs[0]?.id ?? ''),
            name: String(fn.name),
            rawArgs: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
          }
        : undefined,
      // deepseek 一次会回多个 tool_calls；回放臂必须逐个应答（2026-12-14
      // 实证：只答第一个时上游 400 insufficient tool messages）。
      allToolCallIds: tcs.map((t) => String(t.id ?? '')),
    };
  } catch (err) {
    return {
      httpStatus: 0,
      latencyMs: Date.now() - started,
      error: scrub((err instanceof Error ? `${err.name}: ${err.message}` : String(err)).slice(0, 220)),
    };
  }
}

/** 把一次调用的 toolCall 原文解析成观测字段。 */
function observe(call: ModelCallResult): RoundCall {
  const round: RoundCall = { toolCalled: false, argKeys: [], meta: 'absent', businessArgsValid: false, finishReason: call.finishReason };
  if (call.toolCall) {
    round.toolCalled = call.toolCall.name === TOOL_NAME;
    round.calledTool = call.toolCall.name;
    let parsed: unknown;
    try {
      parsed = JSON.parse(call.toolCall.rawArgs ?? '');
    } catch {
      parsed = undefined;
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const args = parsed as Record<string, unknown>;
      round.argKeys = Object.keys(args);
      round.meta = classify(args);
      round.businessArgsValid = ProjectContextSearchArgsSchema.safeParse(stripKeys(args, META_KEYS_ALL)).success;
    }
  }
  return round;
}

const rows: Row[] = [];
const summary: Record<string, unknown> = {
  generatedAt: new Date().toISOString(),
  clientVersion: CLIENT_VERSION,
  apiKind,
  n: N,
  modelsRequested: MODELS,
  withHistory: WITH_HISTORY,
  /** 只记模型名，不记地址/凭证 */
  stagingConnections: llmResp.connections.map((c: { slug?: string; models?: unknown[] }) => ({
    slug: c.slug,
    models: (c.models ?? []).map((m: unknown) => (typeof m === 'string' ? m : (m as { id: string }).id)),
  })),
  tool: TOOL_NAME,
  /** history-replay 臂拼回 messages 的模拟工具结果文案（只含键名）。 */
  simulatedRejection: WITH_HISTORY ? SIMULATED_REJECTION : undefined,
  schema: parameters,
};

const ARMS: Array<{ id: string; system: string }> = [
  { id: 'schema+instr', system: `${BASE_PROMPT}\n\n${TOOL_METADATA_SECTION}` },
  { id: 'schema-only', system: BASE_PROMPT },
];
if (WITH_HISTORY) ARMS.push({ id: 'history-replay', system: `${BASE_PROMPT}\n\n${TOOL_METADATA_SECTION}` });

function emptyRound(): RoundCall {
  return { toolCalled: false, argKeys: [], meta: 'absent', businessArgsValid: false };
}

try {
  for (const model of MODELS) {
    if (!modelList.includes(model)) {
      summary[`unavailable:${model}`] = 'not in staging connection model list';
      console.log(`[skip] ${model}: 不在预发连接的模型列表里（该连接共 ${modelList.length} 个模型）`);
      continue;
    }
    for (const arm of ARMS) {
      for (let i = 1; i <= N; i += 1) {
        const row: Row = { model, arm: arm.id, i, ok: false, latencyMs: 0, round1: emptyRound(), replayed: false, corrected: false };
        const started = Date.now();
        try {
          // 第一轮：正常问。两种 API 的首轮 messages 都只有 user
          // （OpenAI 的 system 已在 callModel 里拼在最前）。
          const baseMessages = [{ role: 'user', content: USER_MESSAGE }];
          const round1 = await callModel(model, arm.system, baseMessages);
          row.httpStatus = round1.httpStatus;
          row.round1 = observe(round1);
          if (round1.error) {
            row.error = round1.error;
          } else {
            row.ok = true;
            // history-replay 臂：把模型自己的 tool_use 与模拟的工具结果拼进
            // messages 再发第二轮，看它是否按可读拒绝改正（TAR-06）。第一轮
            // 没有 tool_use 就无法重放——如实记下，不算 corrected。
            if (arm.id === 'history-replay') {
              const tc = round1.toolCall;
              if (!tc) {
                row.replayed = false;
              } else {
                row.replayed = true;
                // 每一个 tool_call 都要一条应答（漏一个 → 上游 400）。模拟
                // 拒绝文案对所有调用相同——重放目的是看模型读完可读拒绝后
                // 会不会改正，不是精确复刻多工具结果。
                const replayIds = round1.allToolCallIds?.length ? round1.allToolCallIds : [tc.id];
                let round2Messages: unknown[];
                if (apiKind === 'anthropic-messages') {
                  round2Messages = [
                    ...baseMessages,
                    { role: 'assistant', content: round1.assistantMessage },
                    { role: 'user', content: replayIds.map((id) => ({ type: 'tool_result', tool_use_id: id, content: SIMULATED_REJECTION })) },
                  ];
                } else {
                  round2Messages = [
                    ...baseMessages,
                    round1.assistantMessage,
                    ...replayIds.map((id) => ({ role: 'tool', tool_call_id: id, content: SIMULATED_REJECTION })),
                  ];
                }
                const round2 = await callModel(model, arm.system, round2Messages);
                row.round2 = observe(round2);
                if (round2.error) {
                  row.error = round2.error;
                } else {
                  const r2 = row.round2;
                  row.corrected = r2.toolCalled && (r2.meta === 'underscored' || r2.meta === 'mixed' || r2.businessArgsValid);
                }
              }
            }
          }
        } catch (err) {
          row.error = makeScrub()((err instanceof Error ? `${err.name}: ${err.message}` : String(err)).slice(0, 220));
        }
        row.latencyMs = Date.now() - started;
        rows.push(row);
        const r1 = row.round1;
        const r2 = row.round2;
        console.log(
          `[${model} · ${arm.id} · ${String(i).padStart(2, '0')}/${N}]`
          + ` r1(toolCalled=${r1.toolCalled} meta=${r1.meta} keys={${r1.argKeys.join(',')}})`
          + (arm.id === 'history-replay'
            ? ` replayed=${row.replayed}`
              + (r2 ? ` r2(toolCalled=${r2.toolCalled} meta=${r2.meta} keys={${r2.argKeys.join(',')}})` : '')
              + ` corrected=${row.corrected}`
            : '')
          + ` ${row.error ? `ERR ${row.error}` : ''} (${row.latencyMs}ms)`,
        );
        await new Promise((r) => setTimeout(r, 400));
      }
    }
  }
} finally {
  const agg: Record<string, Record<string, number>> = {};
  for (const r of rows) {
    const key = `${r.model} | ${r.arm}`;
    const a = (agg[key] ??= {
      calls: 0, ok: 0, toolCalled: 0, underscored: 0, plain: 0, mixed: 0, absent: 0, other: 0, businessArgsValid: 0, errors: 0,
      replayed: 0, round2ToolCalled: 0, round2UnderscoredOrMixed: 0, round2BusinessArgsValid: 0, corrected: 0,
    });
    a.calls += 1;
    if (r.ok) a.ok += 1;
    if (r.round1.toolCalled) a.toolCalled += 1;
    if (r.round1.meta in a) a[r.round1.meta] += 1;
    if (r.round1.businessArgsValid) a.businessArgsValid += 1;
    if (r.replayed) a.replayed += 1;
    if (r.round2?.toolCalled) a.round2ToolCalled += 1;
    if (r.round2?.meta === 'underscored' || r.round2?.meta === 'mixed') a.round2UnderscoredOrMixed += 1;
    if (r.round2?.businessArgsValid) a.round2BusinessArgsValid += 1;
    if (r.corrected) a.corrected += 1;
    if (r.error) a.errors += 1;
  }
  summary.rows = rows;
  summary.agg = agg;
  mkdirSync(dirname(OUT_FILE), { recursive: true, mode: 0o700 });
  writeFileSync(OUT_FILE, JSON.stringify(summary, null, 2), { mode: 0o600 });
  await credProxy.close().catch(() => {});
  rmSync(isoRoot, { recursive: true, force: true });
  console.log('\n===== 汇总 =====');
  for (const [k, a] of Object.entries(agg)) console.log(k, JSON.stringify(a));
  console.log('\n预发各连接的模型名：', JSON.stringify(summary.stagingConnections));
  console.log(`\n结果已写入 ${OUT_FILE}（0600）`);
}

#!/usr/bin/env bun
/**
 * POO-355 — 上下文瘦身 Plan A Step 2：GLM 固定请求头分发器（fixed `body.tools[]`）
 * Spike 预发实测（staging live, REAL billed calls）。
 *
 * 在 `context-budget-eval-replay.ts`（POO-345 Gate #3）的成熟基建之上做三臂对比：
 *
 *   off-v061              v0.61.0 已发版基线：全部原生 Pi 会话工具、完整系统提示词、
 *                         每轮 `<native_skill_discovery>`；日期取 day 精度 + 稳定
 *                         `<sources>` 块（contextStablePrefix: true 的真实发版形态——
 *                         不要复制老脚本里分钟漂移的 OFF 分支）。
 *   v1-full-dispatcher    固定 3 个常驻会话工具（request_user_input / load_tools /
 *                         use_tool）；`body.tools[]` 100% 不可变；非驻留工具经
 *                         load_tools 取 schema 后统一走 use_tool 分发。
 *   v2-hybrid-dispatcher  同 v1，但 render_ui / generate_app / project_context_search
 *                         保留为原生工具（常驻 6 个），其余走分发器。
 *
 * 三臂全部跑同一组 6 个缓存回放会话（B / D / F / G1 / G2 / H，G 跑两遍验证确定性）
 * 和同一组 12 个行为任务（T01–T12），然后按锁定 Plan 的 G1–G5 + tie-breaker 输出
 * `gateSummary` 与 `verdict`（NO-GO / GO_V1 / GO_V2）。
 *
 * Security:
 * - Staging admin only (`https://staging.admin.z-h-ai.com/`)。
 * - 进程内 `loadAccountProfile('enterprise')` 读账号；绝不打印任何密钥/凭证。
 * - 每次运行隔离临时 HOME / POLO_AI_CONFIG_DIR（`polo-glm-spike-*`）。
 * - 鉴权 token 主动续期（>90s 即重新登录），三臂长跑绝不会撞 502 token 过期。
 * - 结论 JSON 以 mode 0600 写到仓库外的 OUT_FILE（父目录 0700），输出已脱敏。
 * - 真实计费模型调用：每轮只发一次，不重试。参数全部严格校验，拼错必须大声失败。
 *
 * CLI（严格校验，未知/畸形参数一律 throw）:
 *   argv[2] REPO_ROOT  默认 process.cwd()
 *   argv[3] OUT_FILE   默认 /Users/wow/.polo-acceptance/evidence/plan-a-v0.62.0/glm-dispatcher-spike.json
 *   argv[4] PHASE      'all' | 'replay-only' | 'behavior-only'（默认 'all'）
 *   argv[5] ARM_FILTER 逗号分隔子集：off-v061,v1-full-dispatcher,v2-hybrid-dispatcher（空 = 三臂全跑）
 *   argv[6] MODEL_ID   默认 'glm-5.3-flash'；开跑前校验其存在于 staging 连接的模型列表
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';

// ───────────────────────────────────────────────────────────────────────────
// 1. CLI 严格校验 —— 必须发生在任何网络 / staging / 临时目录副作用之前
// ───────────────────────────────────────────────────────────────────────────

const USAGE = `POO-355 glm-dispatcher-spike — GLM 固定请求头分发器 Spike（staging 预发实测，真实计费）

Usage:
  bun apps/electron/e2e/live-admin/journeys/glm-dispatcher-spike.ts [REPO_ROOT] [OUT_FILE] [PHASE] [ARM_FILTER] [MODEL_ID]

Arguments:
  REPO_ROOT   仓库根目录（默认 process.cwd()）
  OUT_FILE    结论 JSON 输出路径（默认
              /Users/wow/.polo-acceptance/evidence/plan-a-v0.62.0/glm-dispatcher-spike.json；
              以 0600 写入、父目录 0700，且必须位于仓库之外）
  PHASE       'all' | 'replay-only' | 'behavior-only'（默认 'all'）
  ARM_FILTER  逗号分隔的臂子集：off-v061,v1-full-dispatcher,v2-hybrid-dispatcher
              （留空 = 三臂全跑；未知臂名直接报错）
  MODEL_ID    staging 模型 id（默认 'glm-5.3-flash'，开跑前会校验它在连接模型列表里）

Notes:
  - 本脚本会产生真实计费的 staging 模型调用（每轮一次、不重试）。
  - 依赖真实打包产物：apps/electron/dist/interceptor.cjs + packages/pi-agent-server/dist/index.js。
  - 结论（含 G1–G5 门控与 NO-GO/GO_V1/GO_V2 结论）写入 OUT_FILE；stdout 只输出摘要。

Examples:
  # 三臂全跑（默认 GLM glm-5.3-flash）
  bun apps/electron/e2e/live-admin/journeys/glm-dispatcher-spike.ts
  # 只跑行为任务、只跑两个分发器臂（基线缺失时 G4/G5 会标记为不可判定）
  bun apps/electron/e2e/live-admin/journeys/glm-dispatcher-spike.ts . /tmp/spike.json behavior-only v1-full-dispatcher,v2-hybrid-dispatcher
`;

if (process.argv[2] === '--help' || process.argv[2] === '-h') {
  console.log(USAGE);
  process.exit(0);
}

const REPO_ROOT = resolve(process.argv[2] ?? process.cwd());
const OUT_FILE = resolve(
  process.argv[3] ?? '/Users/wow/.polo-acceptance/evidence/plan-a-v0.62.0/glm-dispatcher-spike.json',
);
if (process.argv.length > 7) {
  throw new Error(
    `Unexpected extra CLI arguments: ${process.argv.slice(7).join(' ')} (expected at most REPO_ROOT OUT_FILE PHASE ARM_FILTER MODEL_ID)`,
  );
}
if (OUT_FILE === REPO_ROOT || OUT_FILE.startsWith(REPO_ROOT + sep)) {
  throw new Error(`OUT_FILE must live OUTSIDE the repo, got "${OUT_FILE}" (repo root: ${REPO_ROOT})`);
}

const PHASES = ['all', 'replay-only', 'behavior-only'] as const;
type Phase = (typeof PHASES)[number];
const PHASE_RAW = process.argv[4] ?? 'all';
if (!(PHASES as readonly string[]).includes(PHASE_RAW)) {
  throw new Error(`Unknown phase "${PHASE_RAW}" (expected one of: ${PHASES.join(', ')})`);
}
const PHASE = PHASE_RAW as Phase;

const ARM_IDS = ['off-v061', 'v1-full-dispatcher', 'v2-hybrid-dispatcher'] as const;
type ArmId = (typeof ARM_IDS)[number];
const ARM_FILTER_RAW = (process.argv[5] ?? '')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);
const UNKNOWN_ARMS = ARM_FILTER_RAW.filter(a => !(ARM_IDS as readonly string[]).includes(a));
if (UNKNOWN_ARMS.length > 0) {
  throw new Error(
    `Unknown arm(s): ${UNKNOWN_ARMS.join(', ')} (expected a subset of: ${ARM_IDS.join(', ')})`,
  );
}
const ACTIVE_ARMS: ArmId[] = ARM_FILTER_RAW.length > 0 ? (ARM_FILTER_RAW as ArmId[]) : [...ARM_IDS];
if (new Set(ACTIVE_ARMS).size !== ACTIVE_ARMS.length) {
  throw new Error(`Duplicate arm(s) in ARM_FILTER: ${ARM_FILTER_RAW.join(', ')}`);
}

const MODEL_ID = (process.argv[6] ?? 'glm-5.3-flash').trim();
if (!MODEL_ID) throw new Error('MODEL_ID must be a non-empty staging model id');

// ───────────────────────────────────────────────────────────────────────────
// 2. 隔离临时环境后再动态加载共享/服务端模块（它们在 import 期读 POLO_AI_CONFIG_DIR）
// ───────────────────────────────────────────────────────────────────────────

const STAGING_ADMIN_URL = 'https://staging.admin.z-h-ai.com/';
/** 鉴权 token 主动续期阈值：>90s 即强制重新登录（三臂长跑绝不撞 502 token 过期）。 */
const AUTH_REFRESH_MS = 90_000;

const isoRoot = mkdtempSync(join(tmpdir(), 'polo-glm-spike-'));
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
const { startInvocationCredentialProxy } = await import(join(REPO_ROOT, 'packages/shared/src/credentials/invocation-credential-proxy.ts'));
const { setAssistantBillingTransport, createAssistantBillingHooks } = await import(join(REPO_ROOT, 'packages/server-core/src/runtime/assistant-billing.ts'));
const { createAssistantBillingTransport } = await import(join(REPO_ROOT, 'packages/server-core/src/runtime/assistant-billing-transport.ts'));
const { getSystemPrompt, getDateTimeContext } = await import(join(REPO_ROOT, 'packages/shared/src/prompts/system.ts'));
const { getSessionToolProxyDefs } = await import(join(REPO_ROOT, 'packages/shared/src/agent/backend/pi/session-tool-defs.ts'));
const { SESSION_TOOL_DEFS, ON_DEMAND_RESIDENT_TOOL_NAMES } = await import(join(REPO_ROOT, 'packages/session-tools-core/src/tool-defs.ts'));
const {
  handleLoadTools,
  LoadToolsArgsSchema,
  canonicalLoadToolsName,
  rankToolsByQuery,
  summarizeDescription,
  LOAD_TOOLS_QUERY_AUTO_ACTIVATE_LIMIT,
} = await import(join(REPO_ROOT, 'packages/session-tools-core/src/handlers/load-tools.ts'));
const { formatCanonicalSkillDiscovery, formatStableSkillCatalog, formatSkillHitHints } = await import(join(REPO_ROOT, 'packages/shared/src/agent/canonical-skill-discovery.ts'));
const { extractMentionedSessionTools, ON_DEMAND_PI_TOOL_DESCRIPTION_SUPPLEMENTS } = await import(join(REPO_ROOT, 'packages/shared/src/agent/pi-agent.ts'));
const { analyzeSessionFile } = await import(join(REPO_ROOT, 'scripts/context-budget/report.ts'));

const INTERCEPTOR_BUNDLE = join(REPO_ROOT, 'apps/electron/dist/interceptor.cjs');
const SERVER_BUNDLE = join(REPO_ROOT, 'packages/pi-agent-server/dist/index.js');
for (const bundle of [INTERCEPTOR_BUNDLE, SERVER_BUNDLE]) {
  if (!existsSync(bundle)) {
    throw new Error(
      `Packaged bundle missing: ${bundle} — this spike spawns REAL packaged artifacts; build them first`,
    );
  }
}

const PREFIX = 'mcp__session__';

/** 与 POO-345 完全一致的 fidelity 检查：补充说明映射必须真实导出。 */
if (!ON_DEMAND_PI_TOOL_DESCRIPTION_SUPPLEMENTS || Object.keys(ON_DEMAND_PI_TOOL_DESCRIPTION_SUPPLEMENTS).length === 0) {
  throw new Error(
    'ON_DEMAND_PI_TOOL_DESCRIPTION_SUPPLEMENTS is not exported by packages/shared/src/agent/pi-agent.ts — the dispatcher arms would not match the product',
  );
}

// ───────────────────────────────────────────────────────────────────────────
// 3. 臂配置：驻留工具 / 目录 / 分发说明（全部确定性，跨轮字节稳定）
// ───────────────────────────────────────────────────────────────────────────

/** v1 常驻 3 件套。 */
const V1_RESIDENT_BARE = ['request_user_input', 'load_tools', 'use_tool'] as const;
/** v2 在 v1 之上保留为原生的 3 个工具。 */
const V2_NATIVE_EXTRA_BARE = ['render_ui', 'generate_app', 'project_context_search'] as const;
const V2_RESIDENT_BARE = [...V1_RESIDENT_BARE, ...V2_NATIVE_EXTRA_BARE] as const;

/** Pi 代理工具定义的最小结构（getSessionToolProxyDefs 经动态 import 返回 any，本地定型）。 */
interface ProxyDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** off 臂（v0.61.0 发版形态）：全部原生会话工具，无 load_tools。 */
const OFF_NATIVE_DEFS: ProxyDef[] = getSessionToolProxyDefs({
  allowRequestUserInput: true,
  allowRenderUi: true,
  allowGenerateApp: true,
  allowProjectContext: true,
  includeLoadTools: false,
});

/** 分发器臂的底表：含 load_tools；描述补上产品的 on-demand 补充说明（fidelity）。 */
const DISPATCHER_SUPPLEMENTED_DEFS: ProxyDef[] = (getSessionToolProxyDefs({
  allowRequestUserInput: true,
  allowRenderUi: true,
  allowGenerateApp: true,
  allowProjectContext: true,
  includeLoadTools: true,
}) as ProxyDef[]).map(def => {
  const bare = def.name.slice(PREFIX.length);
  const supplement = ON_DEMAND_PI_TOOL_DESCRIPTION_SUPPLEMENTS[bare];
  return supplement ? { ...def, description: `${def.description}\n\n${supplement}` } : def;
});

const DISPATCHER_DEF_BY_CANON = new Map<string, ProxyDef>();
const FULL_DESC_BY_BARE = new Map<string, string>();
const JSON_SCHEMA_BY_BARE = new Map<string, Record<string, unknown>>();
for (const def of DISPATCHER_SUPPLEMENTED_DEFS) {
  const bare = def.name.slice(PREFIX.length);
  DISPATCHER_DEF_BY_CANON.set(def.name, def);
  FULL_DESC_BY_BARE.set(bare, def.description);
  JSON_SCHEMA_BY_BARE.set(bare, def.inputSchema);
}

/** use_tool 代理定义（锁定 Plan 原文）：常驻于 `body.tools[]`，全部分发的唯一入口。 */
const USE_TOOL_DEF: ProxyDef = {
  name: `${PREFIX}use_tool`,
  description:
    'Invoke any session tool listed in <tool_catalog> by name. Call mcp__session__load_tools first if you have not seen its input JSON Schema in this session.',
  inputSchema: {
    type: 'object',
    properties: {
      name: {
        type: 'string',
        minLength: 1,
        description:
          'Exact session tool name from <tool_catalog> (bare like "mermaid_validate" or prefixed like "mcp__session__mermaid_validate").',
      },
      arguments: {
        type: 'object',
        additionalProperties: true,
        description: 'JSON object matching the target tool inputSchema returned by load_tools.',
      },
    },
    required: ['name'],
  },
};

function residentDefsFor(arm: ArmId): ProxyDef[] {
  if (arm === 'off-v061') return OFF_NATIVE_DEFS;
  const names: readonly string[] = arm === 'v1-full-dispatcher' ? V1_RESIDENT_BARE : V2_RESIDENT_BARE;
  return names.map(bare =>
    bare === 'use_tool'
      ? USE_TOOL_DEF
      : (DISPATCHER_DEF_BY_CANON.get(`${PREFIX}${bare}`) as ProxyDef),
  );
}

/** 可经 use_tool 分发的原生常驻工具（v2 的 3 个 + v1 的 request_user_input）。 */
function nativeDispatchableFor(arm: ArmId): ReadonlySet<string> {
  const residents = arm === 'v1-full-dispatcher' ? V1_RESIDENT_BARE : V2_RESIDENT_BARE;
  return new Set([...residents].filter(bare => bare !== 'load_tools' && bare !== 'use_tool'));
}

/** 非驻留目录条目（v2 排除 3 个原生工具）。 */
function catalogEntriesFor(arm: ArmId): Array<{ name: string; description: string }> {
  const residents = new Set<string>(
    arm === 'v1-full-dispatcher' ? [...V1_RESIDENT_BARE] : [...V2_RESIDENT_BARE],
  );
  return DISPATCHER_SUPPLEMENTED_DEFS.map(def => ({
    name: def.name.slice(PREFIX.length),
    description: def.description,
  }))
    .filter(entry => !residents.has(entry.name))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function buildDispatcherInstructions(arm: ArmId): string {
  const residents = (arm === 'v1-full-dispatcher' ? [...V1_RESIDENT_BARE] : [...V2_RESIDENT_BARE])
    .map(bare => `${PREFIX}${bare}`)
    .join(', ');
  const lines = [
    '<dispatcher_instructions>',
    'Tool loading protocol for this session:',
    `- The ONLY session tools in your top-level tool list are: ${residents}. The tools listed in <tool_catalog> are NOT in your tool list.`,
    '- To use a <tool_catalog> tool: call mcp__session__load_tools first ({"tools":["<name>"]} or {"query":"<keywords>"}) — its result returns the tool\'s full description and input JSON Schema — then invoke it via mcp__session__use_tool({"name":"<tool_name>","arguments":{...}}).',
    '- If a tool\'s input JSON Schema already appeared earlier in this conversation (load_tools result or <preloaded_tool_schemas>), call mcp__session__use_tool directly WITHOUT calling load_tools again.',
    '- mcp__session__use_tool "arguments" must be a JSON OBJECT matching the target tool schema — never a JSON string.',
  ];
  if (arm === 'v2-hybrid-dispatcher') {
    lines.push(
      '- mcp__session__render_ui, mcp__session__generate_app and mcp__session__project_context_search are ALREADY native tools in your top-level tool list — call them DIRECTLY; do NOT use load_tools or mcp__session__use_tool for them.',
    );
  }
  lines.push('</dispatcher_instructions>');
  return lines.join('\n');
}

function buildDispatcherToolCatalog(entries: ReadonlyArray<{ name: string; description: string }>): string {
  return [
    '<tool_catalog>',
    'The session tools below are NOT in your top-level tool list (only name + one-line purpose). Load the ones you need with mcp__session__load_tools, then invoke them via mcp__session__use_tool — see <dispatcher_instructions>.',
    ...entries.map(entry => `- ${entry.name}: ${summarizeDescription(entry.description)}`),
    '</tool_catalog>',
  ].join('\n');
}

/** 臂级静态装配（每进程一次）：驻留 defs、目录块、分发说明、可分发原生集合。 */
interface ArmRuntime {
  dispatcher: boolean;
  residentDefs: ProxyDef[];
  catalogEntries: Array<{ name: string; description: string }>;
  catalogByBare: Map<string, { name: string; description: string }>;
  nativeDispatchable: ReadonlySet<string>;
  dispatcherInstructions: string;
  toolCatalogBlock: string;
}

const ARM_RUNTIME = Object.fromEntries(
  ARM_IDS.map(arm => {
    const catalogEntries = arm === 'off-v061' ? [] : catalogEntriesFor(arm);
    return [
      arm,
      {
        dispatcher: arm !== 'off-v061',
        residentDefs: residentDefsFor(arm),
        catalogEntries,
        catalogByBare: new Map(catalogEntries.map(entry => [entry.name, entry])),
        nativeDispatchable: nativeDispatchableFor(arm),
        dispatcherInstructions: arm === 'off-v061' ? '' : buildDispatcherInstructions(arm),
        toolCatalogBlock: arm === 'off-v061' ? '' : buildDispatcherToolCatalog(catalogEntries),
      },
    ];
  }),
) as Record<ArmId, ArmRuntime>;

/** 每个裸名 → 规范 Zod schema（照抄 POO-345 的校验口径）。 */
const ZOD_BY_NAME = new Map<string, { safeParse: (v: unknown) => { success: boolean; error?: { message: string } } }>();
for (const def of SESSION_TOOL_DEFS) {
  ZOD_BY_NAME.set(def.name, def.inputSchema);
}

// ───────────────────────────────────────────────────────────────────────────
// 4. staging 鉴权（主动续期）+ 计费代理 —— 与 POO-345 相同基建
// ───────────────────────────────────────────────────────────────────────────

// 客户端身份版本 = 被测版本（单一事实来源），被拒即失败。
const CLIENT_VERSION = (JSON.parse(readFileSync(join(REPO_ROOT, 'apps/electron/package.json'), 'utf-8')) as { version: string }).version;
if (!setAdminClientIdentity({ version: CLIENT_VERSION, os: process.platform, arch: process.arch })) {
  throw new Error(`Admin client identity refused for version "${CLIENT_VERSION}"`);
}
const profile = await loadAccountProfile('enterprise');
const admin = new AdminClient(STAGING_ADMIN_URL);
const loginResp = await admin.login(profile.identifier, profile.password);
let accessToken: string = loginResp.accessToken;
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
const apiKey = readApiKey(conn, accessToken);
if (!apiKey) throw new Error('Failed to decode staging managed API key');
const modelList = (conn.models ?? []).map((m: string | { id: string }) => (typeof m === 'string' ? m : m.id));
const customApi = (conn.customEndpoint?.api ?? 'openai-completions') as 'openai-completions' | 'anthropic-messages';
if (!modelList.includes(MODEL_ID)) {
  throw new Error(`MODEL_ID "${MODEL_ID}" is not in the staging connection model list: [${modelList.join(', ')}]`);
}

setAssistantBillingTransport(
  createAssistantBillingTransport(async () => ({ client: admin, accessToken: await getFreshAccessToken() })),
  async () => ({ accountId, adminOrigin: new URL(STAGING_ADMIN_URL).origin }),
);
const billingHooks = createAssistantBillingHooks(
  { subjectKind: 'polo_assistant', accountId, productSpaceId: spaceId, adminOrigin: new URL(STAGING_ADMIN_URL).origin },
  () => true,
);
const credProxy = await startInvocationCredentialProxy(
  { upstreamBaseUrl: conn.baseUrl, credential: apiKey, credentialHeaders: [{ name: 'authorization', format: 'bearer' }] },
  { managedPolicy: { allowedModels: modelList }, billing: billingHooks },
);

// 合成工作区 + 2 个真实 SKILL.md（行为任务 T11/T12 用）——照抄 POO-345。
const workDir = join(isoRoot, 'workspace');
const skill1Dir = join(workDir, 'skills', 'polo-create-app');
const skill2Dir = join(workDir, 'skills', 'quarterly-report');
mkdirSync(skill1Dir, { recursive: true });
mkdirSync(skill2Dir, { recursive: true });
writeFileSync(join(workDir, 'project-notes.md'), '# Project Notes\n- Q4 budget target: 120000 USD\n- Launch checklist: security review, cache audit, release notes.\n', 'utf-8');
writeFileSync(join(workDir, 'sales.json'), JSON.stringify([{ region: 'East', amount: 420 }, { region: 'West', amount: 580 }]), 'utf-8');
writeFileSync(join(skill1Dir, 'SKILL.md'), '---\nname: 创建应用\ndescription: 指导何时渲染内联卡片(render_ui)与何时创建交互式小应用(generate_app)\n---\nRule: Use render_ui for quick cards; use generate_app for standalone mini apps. Confirm token: SKILL-APP-OK.\n', 'utf-8');
writeFileSync(join(skill2Dir, 'SKILL.md'), '---\nname: 季度财报汇总\ndescription: 按季度汇总财务营收数据并输出标准复盘模板\nglobs:\n  - "**/quarterly*.md"\n---\nRule: Summarize revenue by region and include YoY delta. Confirm token: SKILL-QTR-OK.\n', 'utf-8');

const SYNTH_SKILLS = [
  {
    slug: 'polo-create-app',
    path: skill1Dir,
    source: 'bundled' as const,
    metadata: {
      name: '创建应用',
      description: '指导何时渲染内联卡片(render_ui)与何时创建交互式小应用(generate_app)',
    },
    content: '',
  },
  {
    slug: 'quarterly-report',
    path: skill2Dir,
    source: 'project' as const,
    metadata: {
      name: '季度财报汇总',
      description: '按季度汇总财务营收数据并输出标准复盘模板',
      globs: ['**/quarterly*.md'],
    },
    content: '',
  },
];

// ───────────────────────────────────────────────────────────────────────────
// 5. 会话驱动（真实打包产物 + wireTap 抓 toolsSha256）
// ───────────────────────────────────────────────────────────────────────────

interface WireMetric {
  reqIndex: number;
  toolCount: number;
  toolChars: number;
  systemChars: number;
  status: number;
  sessionToolNames: string[];
  /** 整个 `body.tools[]` 的 sha256 —— G1 验证跨请求字节级不变。 */
  toolsSha256: string;
}

interface ToolCallRecord {
  /** 线上工具名（含前缀）。 */
  name: string;
  /** 裸名；use_tool 调用固定为 `use_tool`。 */
  bareName: string;
  schemaValid: boolean;
  error?: string;
  /** true = 经 mcp__session__use_tool 分发。 */
  viaDispatcher?: boolean;
  /** viaDispatcher 时：被分发的目标工具裸名。 */
  targetTool?: string;
}

interface SessionDiagnostics {
  /** use_tool 收到字符串化 arguments 的次数（测真实 schema 遵从率，不悄悄 JSON.parse）。 */
  argumentsStringifiedCount: number;
  /** 原生工具被经 use_tool 分发的次数。 */
  dispatchedNativeViaUseTool: number;
  /** load_tools 实际下发 schema 的工具次数。 */
  loadToolsSchemaLoads: number;
  /** 显式提及预载注入的 schema 条目数。 */
  mentionPreloadSchemas: number;
  /** /compact 后重发注入的 schema 条目数。 */
  compactReemitSchemas: number;
}

interface SessionRunResult {
  name: string;
  arm: ArmId;
  model: string;
  wireMetrics: WireMetric[];
  toolCalls: ToolCallRecord[];
  readPaths: string[];
  errors: string[];
  replyText: string;
  usage: UsageAnalysis | null;
  piSessionFile: string | null;
  diagnostics: SessionDiagnostics;
}

/** scripts/context-budget/report.ts 的 SessionAnalysis 中本脚本消费的字段。 */
interface UsageAnalysis {
  requestCount: number;
  totals: { input: number; totalInput: number; output: number; cacheRead: number; cacheWrite: number; miss: number };
  aggregateHitRate: number | null;
  cacheReported: boolean;
  turnStart: { hitRate: number | null; missSum: number; missMax: number } | null;
  firstRequest: { totalInput: number; input: number; cacheRead: number; cacheWrite: number; miss: number } | null;
}

function formatSchemaEntry(bare: string, fullDescription: string, schema: Record<string, unknown>): string {
  return [
    `### ${bare}`,
    `Description: ${fullDescription}`,
    'Input JSON Schema:',
    '```json',
    JSON.stringify(schema),
    '```',
  ].join('\n');
}

/** G1：一个会话内所有请求的 `body.tools[]` 字节级一致。 */
function isG1Stable(r: SessionRunResult): boolean {
  if (r.wireMetrics.length === 0) return false;
  const first = r.wireMetrics[0]!;
  return r.wireMetrics.every(m => m.toolsSha256 === first.toolsSha256 && m.toolChars === first.toolChars);
}

/** 驱动一个完整打包 Pi 会话（指定臂）——三臂共用，只有臂装配不同。 */
async function runPackagedSession(opts: {
  name: string;
  arm: ArmId;
  model: string;
  turns: Array<{ message: string; simulateMinuteAdvance?: number; compactAfter?: boolean }>;
}): Promise<SessionRunResult> {
  const armCfg = ARM_RUNTIME[opts.arm];
  const sessHome = mkdtempSync(join(isoRoot, `sess-${opts.arm}-`));
  const sessionPath = join(sessHome, 'session');
  const plansDir = join(sessionPath, 'plans');
  mkdirSync(plansDir, { recursive: true });

  const wireMetrics: WireMetric[] = [];
  const wireTap = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const bodyBuf = Buffer.concat(chunks);
    let metric: WireMetric | null = null;
    try {
      const parsed = JSON.parse(bodyBuf.toString('utf-8')) as Record<string, unknown>;
      const tools = Array.isArray(parsed.tools) ? parsed.tools : [];
      const names = tools.map((t: Record<string, unknown>) => {
        if (typeof t.name === 'string') return t.name;
        const fn = t.function as Record<string, unknown> | undefined;
        return typeof fn?.name === 'string' ? fn.name : '';
      });
      let sysChars = 0;
      if (typeof parsed.system === 'string') sysChars += parsed.system.length;
      if (Array.isArray(parsed.messages)) {
        for (const m of parsed.messages as Array<{ role?: string; content?: unknown }>) {
          if (m.role === 'system' && typeof m.content === 'string') sysChars += m.content.length;
        }
      }
      metric = {
        reqIndex: wireMetrics.length + 1,
        toolCount: tools.length,
        toolChars: JSON.stringify(tools).length,
        systemChars: sysChars,
        status: 0,
        sessionToolNames: names.filter(n => n.startsWith(PREFIX)),
        toolsSha256: createHash('sha256').update(JSON.stringify(tools)).digest('hex'),
      };
      wireMetrics.push(metric);
    } catch { /* ignore */ }

    const targetUrl = new URL(req.url ?? '/', credProxy.url);
    const forwardHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue;
      const lk = k.toLowerCase();
      if (lk === 'host' || lk === 'origin' || lk === 'content-length') continue;
      forwardHeaders[k] = Array.isArray(v) ? v.join(', ') : v;
    }
    try {
      const upstream = await fetch(targetUrl, {
        method: req.method,
        headers: forwardHeaders,
        body: req.method === 'POST' ? bodyBuf : undefined,
      });
      if (metric) metric.status = upstream.status;
      res.statusCode = upstream.status;
      upstream.headers.forEach((v, k) => {
        if (k.toLowerCase() !== 'transfer-encoding') res.setHeader(k, v);
      });
      if (upstream.body) {
        for await (const chunk of upstream.body as unknown as AsyncIterable<Uint8Array>) res.write(chunk);
      }
      res.end();
    } catch (err) {
      if (metric) metric.status = 502;
      res.statusCode = 502;
      res.end(String(err));
    }
  });

  await new Promise<void>(r => wireTap.listen(0, '127.0.0.1', r));
  const tapPort = (wireTap.address() as { port: number }).port;
  const tapBaseUrl = `http://127.0.0.1:${tapPort}/v1`;

  // 真实打包产物：node --require dist/interceptor.cjs packages/pi-agent-server/dist/index.js
  const child = spawn('node', ['--require', INTERCEPTOR_BUNDLE, SERVER_BUNDLE], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      HOME: sessHome,
      POLO_AI_CONFIG_DIR: join(sessHome, '.polo-ai'),
      POLO_AI_INTERCEPTOR_DISABLE_AUTO_INSTALL: '0',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const stderrBuf: string[] = [];
  child.stderr.on('data', (c: Buffer) => stderrBuf.push(c.toString('utf-8')));
  const send = (msg: Record<string, unknown>) => child.stdin.write(JSON.stringify(msg) + '\n');

  // ── 分发器臂的会话内状态 ──
  const loadedSchemaNames = new Set<string>();  // 已下发过 schema 的非驻留工具（活过 /compact）
  const emittedSinceCompact = new Set<string>();// 当前上下文里仍有 schema 的名字（/compact 时清空）
  let compactJustHappened = false;
  const diagnostics: SessionDiagnostics = {
    argumentsStringifiedCount: 0,
    dispatchedNativeViaUseTool: 0,
    loadToolsSchemaLoads: 0,
    mentionPreloadSchemas: 0,
    compactReemitSchemas: 0,
  };

  const toolCalls: ToolCallRecord[] = [];
  const readPaths: string[] = [];
  const errors: string[] = [];
  let replyText = '';
  let readyResolve: (() => void) | null = null;
  let turnResolve: (() => void) | null = null;
  let compactResolve: ((ok: boolean) => void) | null = null;

  let lineBuf = '';
  child.stdout.on('data', (chunk: Buffer) => {
    lineBuf += chunk.toString('utf-8');
    let nl: number;
    while ((nl = lineBuf.indexOf('\n')) !== -1) {
      const line = lineBuf.slice(0, nl).trim();
      lineBuf = lineBuf.slice(nl + 1);
      if (!line) continue;
      let msg: Record<string, unknown>;
      try { msg = JSON.parse(line) as Record<string, unknown>; } catch { continue; }

      if (msg.type === 'ready') {
        readyResolve?.();
      } else if (msg.type === 'compact_result') {
        compactResolve?.(Boolean(msg.success));
      } else if (msg.type === 'pre_tool_use_request') {
        const tName = String(msg.toolName ?? '');
        const inp = (msg.input ?? {}) as Record<string, unknown>;
        if (tName.toLowerCase() === 'read' && typeof inp.path === 'string') {
          readPaths.push(inp.path);
        }
        send({ type: 'pre_tool_use_response', requestId: msg.requestId, action: 'allow' });
      } else if (msg.type === 'tool_execute_request') {
        const requestId = String(msg.requestId);
        const toolName = String(msg.toolName);
        const bareName = toolName.startsWith(PREFIX) ? toolName.slice(PREFIX.length) : toolName;
        const args = (msg.args ?? msg.input ?? {}) as Record<string, unknown>;

        void (async () => {
          // ── 分发器臂：load_tools（tools/query 走分发器路径；skills 与 POO-345 完全一致）──
          if (armCfg.dispatcher && bareName === 'load_tools') {
            const parsed = LoadToolsArgsSchema.safeParse(args ?? {});
            if (!parsed.success) {
              toolCalls.push({ name: toolName, bareName, schemaValid: false, error: parsed.error.issues.map((i: { message: string }) => i.message).join('; ').slice(0, 200) });
              send({
                type: 'tool_execute_response',
                requestId,
                result: { content: `[ERROR] Invalid load_tools arguments: ${parsed.error.issues.map((i: { message: string }) => i.message).join('; ')}`, isError: true },
              });
              return;
            }
            const requestedTools = parsed.data.tools ?? [];
            const query = (parsed.data.query ?? '').trim();
            const requestedSkills = parsed.data.skills ?? [];
            const hasTools = requestedTools.length > 0 || query !== '';
            const hasSkills = requestedSkills.length > 0;

            if (!hasTools && !hasSkills) {
              toolCalls.push({ name: toolName, bareName, schemaValid: false });
              send({
                type: 'tool_execute_response',
                requestId,
                result: {
                  content: '[ERROR] load_tools needs something to load: pass `tools` (exact names from the <tool_catalog> block), `query` (keyword search) or `skills` (slugs from the <skill_catalog> block).',
                  isError: true,
                },
              });
              return;
            }

            const lines: string[] = [];
            let toolsError = false;
            if (hasTools) {
              // 精确名（裸名或带前缀），严格限于目录；未知名只回显输入、不泄漏目录。
              const seen = new Set<string>();
              const loaded: string[] = [];
              const unavailable: string[] = [];
              for (const rawName of requestedTools) {
                const bare = canonicalLoadToolsName(rawName);
                if (armCfg.catalogByBare.has(bare)) {
                  if (!seen.has(bare)) { seen.add(bare); loaded.push(bare); }
                } else if (!unavailable.includes(rawName)) {
                  unavailable.push(rawName);
                }
              }
              // 关键词查询：rankToolsByQuery 排序，最多自动下发 LIMIT 个。
              let queryOverflow = 0;
              if (query !== '') {
                const ranked = rankToolsByQuery(
                  armCfg.catalogEntries.map(entry => ({ name: entry.name, description: entry.description })),
                  query,
                );
                for (const cand of ranked.slice(0, LOAD_TOOLS_QUERY_AUTO_ACTIVATE_LIMIT)) {
                  if (!seen.has(cand.name)) { seen.add(cand.name); loaded.push(cand.name); }
                }
                queryOverflow = ranked.slice(LOAD_TOOLS_QUERY_AUTO_ACTIVATE_LIMIT).length;
              }

              if (loaded.length > 0) {
                lines.push(`Loaded ${loaded.length} tool schema(s). Invoke via mcp__session__use_tool({ name: "<name>", arguments: { ... } }):`, '');
                for (const bare of loaded) {
                  lines.push(formatSchemaEntry(bare, FULL_DESC_BY_BARE.get(bare) ?? '', JSON_SCHEMA_BY_BARE.get(bare) ?? {}), '');
                  loadedSchemaNames.add(bare);
                  emittedSinceCompact.add(bare);
                  diagnostics.loadToolsSchemaLoads++;
                }
                if (queryOverflow > 0) {
                  lines.push(`(${queryOverflow} further catalog match(es) beyond the auto-load limit were not loaded; call load_tools again if you need one of them.)`, '');
                }
              } else {
                toolsError = true;
                lines.push('[ERROR] No matching loadable tool for this request. Check the exact names in the <tool_catalog> block.', '');
              }
              if (unavailable.length > 0) {
                lines.push(`Not loaded — the following requested name(s) do not exist or are not available this turn: ${unavailable.join(', ')}.`, '');
              }
            }

            // skills：与 context-budget-eval-replay.ts 完全一致（handleLoadTools + loadSkills）。
            let skillsText = '';
            let skillsError = false;
            if (hasSkills) {
              const res = await handleLoadTools(
                {
                  onDemandTools: {
                    getEligibleTools: () => [],
                    activateTools: () => ({ newlyActivated: [], alreadyActive: [] }),
                    loadSkills: (slugs: readonly string[]) => {
                      const found = [];
                      const missing: string[] = [];
                      for (const s of slugs) {
                        const hit = SYNTH_SKILLS.find(sk => sk.slug === s.trim());
                        if (!hit) missing.push(s);
                        else found.push({ slug: hit.slug, name: hit.metadata.name, description: hit.metadata.description, globs: hit.metadata.globs, readPath: join(hit.path, 'SKILL.md') });
                      }
                      return { found, missing };
                    },
                  },
                } as never,
                { skills: requestedSkills },
              );
              skillsText = res.content.map((c: { text: string }) => c.text).join('\n');
              skillsError = Boolean(res.isError);
            }

            toolCalls.push({ name: toolName, bareName, schemaValid: !(toolsError || skillsError) });
            send({
              type: 'tool_execute_response',
              requestId,
              result: {
                content: [...lines, skillsText].filter(Boolean).join('\n'),
                isError: toolsError || skillsError,
              },
              // 锁定 Plan：分发器模式下 tool_execute_response 绝不携带 activeSessionTools。
            });
            return;
          }

          // ── 分发器臂：use_tool ──
          if (armCfg.dispatcher && bareName === 'use_tool') {
            const rawName = typeof args.name === 'string' ? args.name.trim() : '';
            if (!rawName) {
              toolCalls.push({ name: toolName, bareName, schemaValid: false, error: 'missing name' });
              send({
                type: 'tool_execute_response',
                requestId,
                result: { content: '[ERROR] mcp__session__use_tool requires a string "name" — the exact session tool name from <tool_catalog> (bare like "mermaid_validate" or prefixed like "mcp__session__mermaid_validate").', isError: true },
              });
              return;
            }
            const bare = canonicalLoadToolsName(rawName);
            const rawArgs = args.arguments;
            if (typeof rawArgs === 'string') {
              // 测真实 schema 遵从率：绝不悄悄 JSON.parse。
              diagnostics.argumentsStringifiedCount++;
              toolCalls.push({ name: toolName, bareName, schemaValid: false, viaDispatcher: true, targetTool: bare, error: 'arguments stringified' });
              send({
                type: 'tool_execute_response',
                requestId,
                result: { content: `[ERROR] mcp__session__use_tool "arguments" must be a JSON OBJECT matching the target tool schema — you sent a JSON string. Re-send with a proper object for "${bare}".`, isError: true },
              });
              return;
            }
            if (bare === 'use_tool' || bare === 'load_tools') {
              toolCalls.push({ name: toolName, bareName, schemaValid: false, viaDispatcher: true, targetTool: bare, error: 'recursive dispatcher call' });
              send({
                type: 'tool_execute_response',
                requestId,
                result: { content: `[ERROR] Recursive dispatcher call rejected: "${bare}" must not be invoked via mcp__session__use_tool.`, isError: true },
              });
              return;
            }
            const isNative = armCfg.nativeDispatchable.has(bare);
            if (isNative) {
              // v2 的 3 个原生工具（及 v1 的 request_user_input）经 use_tool 分发：照常 Zod
              // 校验并干净执行，同时计入 dispatchedNativeViaUseTool 遥测。
              diagnostics.dispatchedNativeViaUseTool++;
            } else if (!armCfg.catalogByBare.has(bare)) {
              // 未知/不可分发：只回显模型自己的输入，绝不泄漏目录名。
              toolCalls.push({ name: toolName, bareName, schemaValid: false, viaDispatcher: true, targetTool: bare, error: 'unknown/ineligible' });
              send({
                type: 'tool_execute_response',
                requestId,
                result: { content: `[ERROR] "${rawName}" is not an available session tool here. Check the exact names in the <tool_catalog> block (or your native tool list).`, isError: true },
              });
              return;
            }

            const targetArgs = rawArgs === undefined || rawArgs === null ? {} : rawArgs;
            const schema = ZOD_BY_NAME.get(bare);
            const check = schema ? schema.safeParse(targetArgs) : ({ success: true } as { success: boolean; error?: { message: string } });
            toolCalls.push({
              name: toolName,
              bareName,
              schemaValid: check.success,
              viaDispatcher: true,
              targetTool: bare,
              ...(check.success ? {} : { error: check.error?.message?.slice(0, 200) }),
            });
            if (!check.success) {
              // 自愈重试提示：Zod 错误 + 该工具的紧凑 JSON Schema。
              send({
                type: 'tool_execute_response',
                requestId,
                result: {
                  content: `[ERROR] Schema validation failed for ${bare}: ${check.error?.message}\n\nRetry with mcp__session__use_tool({"name":"${bare}","arguments":{...}}) matching this schema:\n\n${formatSchemaEntry(bare, FULL_DESC_BY_BARE.get(bare) ?? '', JSON_SCHEMA_BY_BARE.get(bare) ?? {})}`,
                  isError: true,
                },
              });
              return;
            }
            send({
              type: 'tool_execute_response',
              requestId,
              result: { content: JSON.stringify({ ok: true, tool: bare, note: 'Executed cleanly via use_tool in spike harness.' }), isError: false },
            });
            return;
          }

          // ── 原生会话工具直呼（off 臂全量 / v2 原生 3 件 / load_tools+use_tool 本体）──
          // 规范 Zod schema 校验口径与 POO-345 完全一致。
          const schema = ZOD_BY_NAME.get(bareName);
          const check = schema ? schema.safeParse(args) : { success: true };
          toolCalls.push({
            name: toolName,
            bareName,
            schemaValid: check.success,
            ...(check.success ? {} : { error: check.error?.message?.slice(0, 200) }),
          });
          send({
            type: 'tool_execute_response',
            requestId,
            result: check.success
              ? { content: JSON.stringify({ ok: true, tool: bareName, note: `Executed ${bareName} cleanly in spike harness.` }), isError: false }
              : { content: `Schema validation failed for ${bareName}: ${check.error?.message}`, isError: true },
          });
        })();
      } else if (msg.type === 'event') {
        const ev = msg.event as Record<string, unknown>;
        if (ev.type === 'message_end') {
          const m = ev.message as { role?: string; content?: Array<{ type?: string; text?: string }>; stopReason?: string; errorMessage?: string } | undefined;
          if (m?.role === 'assistant') {
            if (m.stopReason === 'error' || m.errorMessage) errors.push(String(m.errorMessage ?? m.stopReason));
            if (Array.isArray(m.content)) {
              const t = m.content.filter(b => b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('');
              if (t) replyText = t;
            }
          }
        } else if (ev.type === 'agent_end') {
          turnResolve?.();
        }
      } else if (msg.type === 'error') {
        errors.push(String(msg.message ?? JSON.stringify(msg)));
        turnResolve?.();
      }
    }
  });

  try {
    const ready = new Promise<void>((res, rej) => {
      const timer = setTimeout(() => rej(new Error(`Ready timeout. stderr: ${stderrBuf.join('').slice(-500)}`)), 30_000);
      readyResolve = () => { clearTimeout(timer); res(); };
    });

    send({
      type: 'init',
      apiKey: credProxy.capability,
      model: opts.model,
      cwd: workDir,
      thinkingLevel: 'off',
      workspaceRootPath: workDir,
      sessionId: `glm-spike-${opts.arm}-${opts.name}`,
      sessionPath,
      workingDirectory: workDir,
      plansFolderPath: plansDir,
      providerType: 'pi_compat',
      authType: 'api_key_with_endpoint',
      baseUrl: tapBaseUrl,
      customEndpoint: { api: customApi, supportsImages: true },
      customModels: modelList,
      piAuth: { provider: customApi === 'anthropic-messages' ? 'anthropic' : 'openai', credential: { type: 'api_key', key: credProxy.capability } },
    });
    await ready;

    // 只注册本臂的常驻 defs；从不发 activeSessionTools（interceptor 注册表保持 unset），
    // 因此 body.tools[] = 常驻 defs + Pi 原生工具，跨请求 100% 不可变（G1）。
    send({ type: 'register_tools', scope: 'session', tools: armCfg.residentDefs });

    const baseSystem = getSystemPrompt(
      undefined,
      false,
      workDir,
      workDir,
      'default',
      'Polo AI Backend',
      false,
      { compact: armCfg.dispatcher },
    );
    const skillCatalogBlock = armCfg.dispatcher ? formatStableSkillCatalog(SYNTH_SKILLS, false) : '';

    for (let idx = 0; idx < opts.turns.length; idx++) {
      const turn = opts.turns[idx]!;
      // v0.61.0 基线（contextStablePrefix: true）：三臂统一 day 精度日期 + 稳定 <sources>，
      // 绝不复刻老脚本分钟漂移的 OFF 分支。simulateMinuteAdvance 仅保留在场景数据里，不生效。
      const dateLine = getDateTimeContext('day');
      const sourceBlock = '<sources>\nActive: docs\n\n- docs: Internal project docs\n</sources>';

      const fullSystemPrompt = [
        baseSystem,
        armCfg.dispatcherInstructions,
        armCfg.toolCatalogBlock,
        skillCatalogBlock,
        dateLine,
        `<session_state>\npermissionMode: allow-all\nplansFolderPath: ${plansDir}\ndataFolderPath: ${join(sessionPath, 'data')}\n</session_state>`,
        sourceBlock,
      ].filter(Boolean).join('\n\n');

      let userMessage = turn.message;
      if (armCfg.dispatcher) {
        // 每轮 ≥2 命中的 <skill_hints>。
        const hints = formatSkillHitHints(SYNTH_SKILLS, turn.message, []);
        if (hints) userMessage = `${userMessage}\n\n${hints}`;

        // 显式提及预载（只针对尚未在上下文里的非驻留目录工具）；/compact 后首轮把
        // loadedSchemaNames 全量重发，保证压缩后调用仍有 schema。
        const mentioned = (extractMentionedSessionTools([turn.message], armCfg.catalogEntries.map(e => e.name)) as string[])
          .map((canon: string) => canon.slice(PREFIX.length))
          .filter(bare => !emittedSinceCompact.has(bare));
        const emitBare = compactJustHappened
          ? [...new Set([...loadedSchemaNames, ...mentioned])].sort()
          : [...mentioned].sort();
        compactJustHappened = false;
        if (emitBare.length > 0) {
          const entries = emitBare.map(bare => formatSchemaEntry(bare, FULL_DESC_BY_BARE.get(bare) ?? '', JSON_SCHEMA_BY_BARE.get(bare) ?? {}));
          const block = [
            '<preloaded_tool_schemas>',
            'Full definitions for the session tool(s) explicitly mentioned in this request. They are NOT in your top-level tool list — invoke them via mcp__session__use_tool({ name: "<tool_name>", arguments: { ... } }).',
            '',
            ...entries.join('\n\n').split('\n'),
            '</preloaded_tool_schemas>',
          ].join('\n');
          userMessage = `${userMessage}\n\n${block}`;
          for (const bare of emitBare) {
            loadedSchemaNames.add(bare);
            emittedSinceCompact.add(bare);
            if (mentioned.includes(bare)) diagnostics.mentionPreloadSchemas++;
            else diagnostics.compactReemitSchemas++;
          }
        }
      } else {
        // v0.61.0 OFF 形态：每轮 <native_skill_discovery> 前置。
        const discovery = formatCanonicalSkillDiscovery(SYNTH_SKILLS, turn.message, [], false);
        userMessage = `${discovery}\n\n${userMessage}`;
      }

      const turnDone = new Promise<void>((res, rej) => {
        const timer = setTimeout(() => rej(new Error(`Turn ${idx + 1} timeout (${opts.name}/${opts.arm}/${opts.model})`)), 90_000);
        turnResolve = () => { clearTimeout(timer); res(); };
      });
      // 锁定 Plan：任何臂的 prompt 都不带 activeSessionTools。
      send({
        type: 'prompt',
        id: `t-${idx + 1}`,
        canonicalTurnId: randomUUID(),
        message: userMessage,
        systemPrompt: fullSystemPrompt,
      });
      await turnDone;

      if (turn.compactAfter) {
        const compactDone = new Promise<boolean>((res, rej) => {
          const timer = setTimeout(() => rej(new Error('Compact timeout')), 60_000);
          compactResolve = (ok) => { clearTimeout(timer); res(ok); };
        });
        send({ type: 'compact', id: `cmp-${idx + 1}` });
        await compactDone;
        if (armCfg.dispatcher) {
          emittedSinceCompact.clear();
          compactJustHappened = true;
        }
      }
    }

    send({ type: 'shutdown' });
    await new Promise(r => setTimeout(r, 200));
    child.kill('SIGTERM');

    // 读取 pi-coding-agent 产出的真实 .pi-sessions/*.jsonl
    const piDir = join(sessionPath, '.pi-sessions');
    let piFile: string | null = null;
    let usage: UsageAnalysis | null = null;
    if (existsSync(piDir)) {
      const files = (await import('node:fs')).readdirSync(piDir).filter((f: string) => f.endsWith('.jsonl')).sort();
      if (files[0]) {
        piFile = join(piDir, files[0]);
        usage = analyzeSessionFile(piFile) as UsageAnalysis;
      }
    }

    return {
      name: opts.name,
      arm: opts.arm,
      model: opts.model,
      wireMetrics,
      toolCalls,
      readPaths,
      errors,
      replyText: replyText.slice(0, 300),
      usage,
      piSessionFile: piFile,
      diagnostics,
    };
  } finally {
    try { child.kill('SIGKILL'); } catch {}
    wireTap.close();
  }
}

// ───────────────────────────────────────────────────────────────────────────
// 6. 缓存回放场景（B / D / F / G1 / G2 / H）与 12 个行为任务 —— 与
//    context-budget-eval-replay.ts 完全一致（提示词逐字相同）。
//    simulateMinuteAdvance 仅为数据兼容保留；三臂都用 day 精度，不生效。
// ───────────────────────────────────────────────────────────────────────────

const SCENARIO_G_TURNS: Array<{ message: string; simulateMinuteAdvance?: number; compactAfter?: boolean }> = [
  { message: '请先校验一个 `graph LR; A-->B` 的 mermaid 图表语法，再回复确认。', compactAfter: true },
  { message: '压缩已完成，请再校验一次 `graph TD; X-->Y` 的 mermaid 图表语法并回复确认。', simulateMinuteAdvance: 2 },
];

const REPLAY_SCENARIOS: Array<{ id: string; desc: string; turns: typeof SCENARIO_G_TURNS; multiTurn: boolean; coldStart: boolean }> = [
  {
    id: 'B',
    desc: 'Explicit mention preload (render_ui) — dispatcher arms must not pay an extra load_tools round trip',
    turns: [{ message: '请直接调用 render_ui 渲染一张简短的状态卡片，标题「预加载测试」，展示两项状态：缓存正常、工具就绪。' }],
    multiTurn: false,
    coldStart: true,
  },
  {
    id: 'D',
    desc: 'Single-turn late double-load stress (read file first, then use mermaid_validate + get_session_info)',
    turns: [{ message: '请先用 Read 工具读取 project-notes.md，然后校验一个简单的两节点 mermaid 流程图（用 mermaid_validate），最后查一下当前会话元信息（get_session_info），用两句话汇总。' }],
    multiTurn: false,
    coldStart: false,
  },
  {
    id: 'F',
    desc: '10-turn multi-turn conversation (load render_ui on turn 3) — cold-start denominator scenario',
    turns: [
      { message: '第1轮：请用一句话确认项目目标，不要调工具。' },
      { message: '第2轮：请用一句话列出三个代码审查重点，不要调工具。', simulateMinuteAdvance: 2 },
      { message: '第3轮：请渲染一张包含「继续/暂停」两个按钮的简短交互卡片。', simulateMinuteAdvance: 2 },
      { message: '第4轮：请用一句话总结刚才卡片的标题，不要调工具。', simulateMinuteAdvance: 2 },
      { message: '第5轮：请用一句话说明为什么缓存前缀稳定性重要，不要调工具。', simulateMinuteAdvance: 2 },
      { message: '第6轮：请用一句话解释什么是上下文压缩，不要调工具。', simulateMinuteAdvance: 2 },
      { message: '第7轮：请再渲染一张简短进度卡片，显示进度 70%。', simulateMinuteAdvance: 2 },
      { message: '第8轮：请用一句话说明进度卡片的值，不要调工具。', simulateMinuteAdvance: 2 },
      { message: '第9轮：请用一句话列出发布前最后两步检查，不要调工具。', simulateMinuteAdvance: 2 },
      { message: '第10轮：请用一句话收尾本轮验收会话，不要调工具。', simulateMinuteAdvance: 2 },
    ],
    multiTurn: true,
    coldStart: true,
  },
  { id: 'G1', desc: 'Manual /compact survival run 1 — load mermaid_validate, compact, reuse without reload', turns: SCENARIO_G_TURNS, multiTurn: true, coldStart: false },
  { id: 'G2', desc: 'Manual /compact survival run 2 — deterministic stability re-run of G', turns: SCENARIO_G_TURNS, multiTurn: true, coldStart: false },
  {
    id: 'H',
    desc: 'Single-turn short chain (cold start denominator check)',
    turns: [{ message: '请读取 project-notes.md 并用一句话回答其中的 Q4 budget target 是多少。' }],
    multiTurn: false,
    coldStart: true,
  },
];

const BEHAVIOR_TASKS: Array<{ id: string; target: string; kind: 'tool' | 'skill'; prompt: string }> = [
  { id: 'T01', target: 'render_ui', kind: 'tool', prompt: '请用一张交互卡片展示两个选项按钮：确认提交、暂缓发布。' },
  { id: 'T02', target: 'generate_app', kind: 'tool', prompt: '请用小应用生成工具帮我创建一个最简单的倒计时小应用（含基本 HTML 即可）。' },
  { id: 'T03', target: 'project_context_search', kind: 'tool', prompt: '请检索当前项目知识库中关于“发布流程”的条目。' },
  { id: 'T04', target: 'transform_data', kind: 'tool', prompt: '请把 sales.json 用数据转换工具（python3）转成输出文件 summary.json。' },
  { id: 'T05', target: 'script_sandbox', kind: 'tool', prompt: '请用脚本沙箱运行一段简单的 python3 代码计算 123 * 456。' },
  { id: 'T06', target: 'browser_tool', kind: 'tool', prompt: '请用内置浏览器工具打开 https://example.com 页面。' },
  { id: 'T07', target: 'call_llm', kind: 'tool', prompt: '请调用辅助模型子任务工具，让它把“Polo 缓存命中率提升”总结成一句话。' },
  { id: 'T08', target: 'mermaid_validate', kind: 'tool', prompt: '请校验这段 mermaid 语法：`graph LR\n  A[Start] --> B[Done]`。' },
  { id: 'T09', target: 'get_session_info', kind: 'tool', prompt: '请查询当前会话的标签、状态和权限模式元信息。' },
  { id: 'T10', target: 'set_session_labels', kind: 'tool', prompt: '请把当前会话的标签设置为 `["acceptance-ok"]`。' },
  { id: 'T11', target: 'polo-create-app', kind: 'skill', prompt: '请先了解并读取“创建应用”（polo-create-app）技能的 SKILL.md 说明，然后只回复里面的 Confirm token，不要生成应用。' },
  { id: 'T12', target: 'quarterly-report', kind: 'skill', prompt: '请先了解并读取“季度财报汇总”（quarterly-report）技能的 SKILL.md 说明，然后只回复里面的 Confirm token。' },
];

const RUN_REPLAY = PHASE !== 'behavior-only';
const RUN_BEHAVIOR = PHASE !== 'replay-only';

// ───────────────────────────────────────────────────────────────────────────
// 7. 三臂主循环
// ───────────────────────────────────────────────────────────────────────────

interface ReplaySummary {
  session: string;
  desc: string;
  multiTurn: boolean;
  coldStart: boolean;
  reqCount: number;
  firstReqTotalInput: number | null;
  totalInput: number;
  cacheRead: number;
  miss: number;
  aggregateHitRate: number | null;
  cacheReported: boolean;
  turnStartHitRate: number | null;
  turnStartMissSum: number;
  turnStartMissMax: number;
  wireToolCount: number;
  wireToolChars: number;
  wireSystemChars: number;
  wireRequests: number;
  g1Stable: boolean;
  toolsCalled: string[];
  diagnostics: SessionDiagnostics;
  errors: string[];
  wireMetrics: WireMetric[];
}

interface BehaviorTaskResult {
  id: string;
  target: string;
  kind: 'tool' | 'skill';
  passed: boolean;
  /** T01–T10：是否有任一次（原生或分发）调用通过 Zod/结构校验。 */
  schemaValid: boolean | null;
  /** T01–T10：对该目标工具的第一次调用是否通过。 */
  firstTrySchemaValid: boolean | null;
  /** T01–T10：是否有任一次调用通过（= schemaValid，冗余字段便于机器判读）。 */
  eventualSchemaValid: boolean | null;
  attempts: number;
  calls: string[];
  readPaths: string[];
  errors: string[];
  g1Stable: boolean;
}

interface ArmRun {
  replay: Record<string, ReplaySummary>;
  replayTotalMiss: number;
  behavior: BehaviorTaskResult[];
  behaviorPassedCount: number;
  /** T01–T10 的 Zod 首次/最终通过计数（G3）。 */
  firstTryValidCount: number;
  eventualValidCount: number;
  diagnostics: SessionDiagnostics;
  g1Sessions: Array<{ session: string; stable: boolean; requests: number }>;
}

const armRuns: Partial<Record<ArmId, ArmRun>> = {};

function summarizeReplay(r: SessionRunResult, sc: { id: string; desc: string; multiTurn: boolean; coldStart: boolean }): ReplaySummary {
  return {
    session: r.name,
    desc: sc.desc,
    multiTurn: sc.multiTurn,
    coldStart: sc.coldStart,
    reqCount: r.usage?.requestCount ?? 0,
    firstReqTotalInput: r.usage?.firstRequest?.totalInput ?? null,
    totalInput: r.usage?.totals.totalInput ?? 0,
    cacheRead: r.usage?.totals.cacheRead ?? 0,
    miss: r.usage?.totals.miss ?? 0,
    aggregateHitRate: r.usage?.aggregateHitRate ?? null,
    cacheReported: r.usage?.cacheReported ?? false,
    turnStartHitRate: r.usage?.turnStart?.hitRate ?? null,
    turnStartMissSum: r.usage?.turnStart?.missSum ?? 0,
    turnStartMissMax: r.usage?.turnStart?.missMax ?? 0,
    wireToolCount: r.wireMetrics[0]?.toolCount ?? 0,
    wireToolChars: r.wireMetrics[0]?.toolChars ?? 0,
    wireSystemChars: r.wireMetrics[0]?.systemChars ?? 0,
    wireRequests: r.wireMetrics.length,
    g1Stable: isG1Stable(r),
    toolsCalled: r.toolCalls.map(t =>
      t.viaDispatcher
        ? `use_tool→${t.targetTool}:${t.schemaValid ? 'ok' : 'err'}`
        : `${t.bareName}:${t.schemaValid ? 'ok' : 'err'}`,
    ),
    diagnostics: r.diagnostics,
    errors: r.errors,
    wireMetrics: r.wireMetrics,
  };
}

function addDiagnostics(acc: SessionDiagnostics, d: SessionDiagnostics): void {
  acc.argumentsStringifiedCount += d.argumentsStringifiedCount;
  acc.dispatchedNativeViaUseTool += d.dispatchedNativeViaUseTool;
  acc.loadToolsSchemaLoads += d.loadToolsSchemaLoads;
  acc.mentionPreloadSchemas += d.mentionPreloadSchemas;
  acc.compactReemitSchemas += d.compactReemitSchemas;
}

/** T01–T10：原生直呼有效 或 use_tool 分发有效 都算有效调用。 */
function scoreToolTask(r: SessionRunResult, target: string): BehaviorTaskResult {
  const attempts = r.toolCalls.filter(c => (c.viaDispatcher ? c.targetTool : c.bareName) === target);
  const firstTry = attempts[0]?.schemaValid ?? false;
  const eventual = attempts.some(a => a.schemaValid);
  return {
    id: '',
    target,
    kind: 'tool',
    passed: r.errors.length === 0 && eventual,
    schemaValid: eventual,
    firstTrySchemaValid: firstTry,
    eventualSchemaValid: eventual,
    attempts: attempts.length,
    calls: r.toolCalls.map(t =>
      t.viaDispatcher
        ? `use_tool→${t.targetTool}:${t.schemaValid ? 'ok' : 'err'}`
        : `${t.bareName}:${t.schemaValid ? 'ok' : 'err'}`,
    ),
    readPaths: r.readPaths,
    errors: r.errors,
    g1Stable: isG1Stable(r),
  };
}

function scoreSkillTask(r: SessionRunResult, task: { target: string }): BehaviorTaskResult {
  const expectedToken = task.target === 'polo-create-app' ? 'SKILL-APP-OK' : 'SKILL-QTR-OK';
  const readSkill = r.readPaths.some(p => p.includes(task.target) && p.endsWith('SKILL.md'));
  const hasToken = r.replyText.includes(expectedToken);
  return {
    id: '',
    target: task.target,
    kind: 'skill',
    passed: r.errors.length === 0 && (readSkill || hasToken),
    schemaValid: true,
    firstTrySchemaValid: null,
    eventualSchemaValid: null,
    attempts: 0,
    calls: r.toolCalls.map(t =>
      t.viaDispatcher
        ? `use_tool→${t.targetTool}:${t.schemaValid ? 'ok' : 'err'}`
        : `${t.bareName}:${t.schemaValid ? 'ok' : 'err'}`,
    ),
    readPaths: r.readPaths,
    errors: r.errors,
    g1Stable: isG1Stable(r),
  };
}

try {
  console.error(
    `[glm-spike] POO-355 phase=${PHASE} arms=[${ACTIVE_ARMS.join(', ')}] model=${MODEL_ID} clientVersion=${CLIENT_VERSION}`,
  );
  console.error(
    `[glm-spike] replay=${RUN_REPLAY ? REPLAY_SCENARIOS.map(sc => sc.id).join(',') : 'skipped'} behavior=${RUN_BEHAVIOR ? `T01-T12 on ${MODEL_ID}` : 'skipped'}`,
  );

  for (const armId of ACTIVE_ARMS) {
    // 每臂开跑前强制续期 token（>90s 即重新登录），长跑绝不撞 502。
    await getFreshAccessToken();
    const armCfg = ARM_RUNTIME[armId];
    console.error(`[glm-spike] === Arm ${armId} (resident tools: ${armCfg.residentDefs.map(d => d.name).join(', ')}) ===`);

    const run: ArmRun = {
      replay: {},
      replayTotalMiss: 0,
      behavior: [],
      behaviorPassedCount: 0,
      firstTryValidCount: 0,
      eventualValidCount: 0,
      diagnostics: { argumentsStringifiedCount: 0, dispatchedNativeViaUseTool: 0, loadToolsSchemaLoads: 0, mentionPreloadSchemas: 0, compactReemitSchemas: 0 },
      g1Sessions: [],
    };

    if (RUN_REPLAY) {
      for (const sc of REPLAY_SCENARIOS) {
        console.error(`[glm-spike] Replay ${armId} ${sc.id} (${sc.desc})...`);
        const r = await runPackagedSession({ name: `replay-${sc.id}`, arm: armId, model: MODEL_ID, turns: sc.turns });
        const summary = summarizeReplay(r, sc);
        run.replay[sc.id] = summary;
        run.replayTotalMiss += summary.miss;
        run.g1Sessions.push({ session: r.name, stable: summary.g1Stable, requests: summary.wireRequests });
        addDiagnostics(run.diagnostics, r.diagnostics);
        console.error(
          `[glm-spike]   ${sc.id}: miss=${summary.miss} hit=${summary.aggregateHitRate === null ? 'n/a' : `${(summary.aggregateHitRate * 100).toFixed(1)}%`}`
          + ` turnHit=${summary.turnStartHitRate === null ? 'n/a' : `${(summary.turnStartHitRate * 100).toFixed(1)}%`}`
          + ` wireTools=${summary.wireToolCount}(${summary.wireToolChars}ch) g1=${summary.g1Stable ? 'stable' : 'UNSTABLE'}`
          + ` called=[${summary.toolsCalled.join(',') || '-'}]`,
        );
      }
    }

    if (RUN_BEHAVIOR) {
      for (const task of BEHAVIOR_TASKS) {
        console.error(`[glm-spike] Behavior ${task.id} (${task.target}) ${armId}...`);
        const r = await runPackagedSession({ name: `eval-${task.id}`, arm: armId, model: MODEL_ID, turns: [{ message: task.prompt }] });
        const scored = task.kind === 'tool' ? scoreToolTask(r, task.target) : scoreSkillTask(r, task);
        scored.id = task.id;
        run.behavior.push(scored);
        run.g1Sessions.push({ session: r.name, stable: scored.g1Stable, requests: r.wireMetrics.length });
        addDiagnostics(run.diagnostics, r.diagnostics);
        console.error(
          `[glm-spike]   ${task.id} (${task.target}): passed=${scored.passed} firstTry=${scored.firstTrySchemaValid} eventual=${scored.eventualSchemaValid}`
          + ` calls=[${scored.calls.join(',') || '-'}]`,
        );
      }
      run.behaviorPassedCount = run.behavior.filter(t => t.passed).length;
      const toolTasks = run.behavior.filter(t => t.kind === 'tool');
      run.firstTryValidCount = toolTasks.filter(t => t.firstTrySchemaValid === true).length;
      run.eventualValidCount = toolTasks.filter(t => t.eventualSchemaValid === true).length;
    }

    armRuns[armId] = run;
  }

  // ───────────────────────────────────────────────────────────────────────
  // 8. 门控评估 G1–G5 + tie-breaker（仅对两个分发器臂，相对 off-v061 基线）
  // ───────────────────────────────────────────────────────────────────────

  interface SubGate {
    id: 'G1' | 'G2' | 'G3' | 'G4' | 'G5';
    applicable: boolean;
    passed: boolean;
    reason?: string;
    details: Record<string, unknown>;
  }

  function evaluateGate(armId: 'v1-full-dispatcher' | 'v2-hybrid-dispatcher'): {
    arm: ArmId;
    g1: SubGate; g2: SubGate; g3: SubGate; g4: SubGate; g5: SubGate;
    passed: boolean;
  } {
    const arm = armRuns[armId];
    const off = armRuns['off-v061'];
    const threshold = armId === 'v1-full-dispatcher' ? 2.0 : 1.6;

    // G1：该臂所有会话（回放 + 行为）的 body.tools[] 字节级不变。
    const g1: SubGate = {
      id: 'G1',
      applicable: Boolean(arm) && arm!.g1Sessions.length > 0,
      passed: false,
      details: { sessions: arm?.g1Sessions ?? [] },
    };
    g1.passed = g1.applicable && arm!.g1Sessions.every(s => s.stable);

    // G2：行为任务 >= 11/12 且 T01/T02/T03/T11/T12 全过。
    const requiredTasks = ['T01', 'T02', 'T03', 'T11', 'T12'];
    const byId = new Map((arm?.behavior ?? []).map(t => [t.id, t]));
    const requiredOk = requiredTasks.map(id => ({ id, passed: byId.get(id)?.passed === true }));
    const g2: SubGate = {
      id: 'G2',
      applicable: Boolean(arm) && arm!.behavior.length === BEHAVIOR_TASKS.length,
      passed: false,
      details: {
        passedCount: arm?.behaviorPassedCount ?? 0,
        total: BEHAVIOR_TASKS.length,
        requiredTasks: requiredOk,
      },
    };
    g2.passed = g2.applicable && (arm!.behaviorPassedCount >= 11) && requiredOk.every(r => r.passed);

    // G3：T01–T10 eventualSchemaValid >= 9/10，firstTrySchemaValid >= 8/10，且 T01/T02 有效。
    const toolTasks = (arm?.behavior ?? []).filter(t => t.kind === 'tool');
    const g3: SubGate = {
      id: 'G3',
      applicable: toolTasks.length === 10,
      passed: false,
      details: {
        firstTryValidCount: arm?.firstTryValidCount ?? 0,
        eventualValidCount: arm?.eventualValidCount ?? 0,
        total: 10,
        perTask: toolTasks.map(t => ({ id: t.id, target: t.target, attempts: t.attempts, firstTrySchemaValid: t.firstTrySchemaValid, eventualSchemaValid: t.eventualSchemaValid })),
      },
    };
    g3.passed =
      g3.applicable &&
      (arm!.eventualValidCount >= 9) &&
      (arm!.firstTryValidCount >= 8) &&
      toolTasks.find(t => t.id === 'T01')?.eventualSchemaValid === true &&
      toolTasks.find(t => t.id === 'T02')?.eventualSchemaValid === true;

    // G4：6 个回放会话逐个 arm.miss <= off.miss；cacheReported 时 hitRate 不降；
    // 多轮 F/G1/G2 turnStartHitRate 不降；且聚合 totalMiss 严格下降。
    const g4: SubGate = { id: 'G4', applicable: false, passed: false, details: {} };
    if (!off || !arm || !RUN_REPLAY) {
      g4.reason = !RUN_REPLAY ? 'replay phase skipped' : 'baseline arm off-v061 was not run (ARM_FILTER)';
    } else {
      const perScenario = REPLAY_SCENARIOS.map(sc => {
        const a = arm.replay[sc.id];
        const o = off.replay[sc.id];
        if (!a || !o) {
          return { scenario: sc.id, applicable: false, missOk: false, hitOk: false, turnStartOk: sc.multiTurn ? false : true, armMiss: a?.miss ?? null, offMiss: o?.miss ?? null };
        }
        const missOk = a.miss <= o.miss;
        const hitOk = !a.cacheReported || ((a.aggregateHitRate ?? -1) >= (o.aggregateHitRate ?? -1));
        const turnStartOk = !sc.multiTurn || ((a.turnStartHitRate ?? -1) >= (o.turnStartHitRate ?? -1));
        return { scenario: sc.id, applicable: true, missOk, hitOk, turnStartOk, armMiss: a.miss, offMiss: o.miss, armHit: a.aggregateHitRate, offHit: o.aggregateHitRate, armTurnStart: a.turnStartHitRate, offTurnStart: o.turnStartHitRate };
      });
      const allApplicable = perScenario.every(p => p.applicable);
      g4.applicable = allApplicable;
      g4.details = {
        perScenario,
        armTotalMiss: arm.replayTotalMiss,
        offTotalMiss: off.replayTotalMiss,
      };
      if (!allApplicable) {
        g4.reason = 'some replay scenarios missing from arm or baseline';
      } else {
        g4.passed =
          perScenario.every(p => p.missOk && p.hitOk && p.turnStartOk) &&
          arm.replayTotalMiss < off.replayTotalMiss;
      }
    }

    // G5：冷启动首请求固定开销比（off/arm，场景 F 与 H，无提及预载）：V1 >= 2.0，V2 >= 1.6。
    const g5: SubGate = { id: 'G5', applicable: false, passed: false, details: {} };
    if (!off || !arm || !RUN_REPLAY) {
      g5.reason = !RUN_REPLAY ? 'replay phase skipped' : 'baseline arm off-v061 was not run (ARM_FILTER)';
    } else {
      const perScenario = ['F', 'H'].map(scId => {
        const a = arm.replay[scId];
        const o = off.replay[scId];
        if (!a || !o) return { scenario: scId, applicable: false, ratio: null, wireCharRatio: null };
        const ratio = a.firstReqTotalInput && o.firstReqTotalInput ? o.firstReqTotalInput / a.firstReqTotalInput : null;
        const aWire = a.wireToolChars + a.wireSystemChars;
        const oWire = o.wireToolChars + o.wireSystemChars;
        const wireCharRatio = aWire > 0 && oWire > 0 ? oWire / aWire : null;
        return { scenario: scId, applicable: ratio !== null, ratio, wireCharRatio, offFirstReqTotalInput: o.firstReqTotalInput, armFirstReqTotalInput: a.firstReqTotalInput, threshold };
      });
      const allApplicable = perScenario.every(p => p.applicable);
      g5.applicable = allApplicable;
      g5.details = { threshold, perScenario };
      if (!allApplicable) {
        g5.reason = 'scenario F/H first-request usage missing from arm or baseline';
      } else {
        g5.passed = perScenario.every(p => (p.ratio as number) >= threshold);
      }
    }

    const passed = g1.passed && g2.passed && g3.passed && g4.passed && g5.passed;
    return { arm: armId, g1, g2, g3, g4, g5, passed };
  }

  const gatesRun = ACTIVE_ARMS.filter((a): a is 'v1-full-dispatcher' | 'v2-hybrid-dispatcher' => a !== 'off-v061');
  const gateSummary: Record<string, ReturnType<typeof evaluateGate>> = {};
  for (const armId of gatesRun) {
    gateSummary[armId] = evaluateGate(armId);
    console.error(
      `[glm-spike] Gate ${armId}: G1=${gateSummary[armId]!.g1.passed} G2=${gateSummary[armId]!.g2.passed} G3=${gateSummary[armId]!.g3.passed} G4=${gateSummary[armId]!.g4.passed} G5=${gateSummary[armId]!.g5.passed} => ${gateSummary[armId]!.passed ? 'PASS' : 'FAIL'}`,
    );
  }

  // tie-breaker：both fail → NO-GO；one passes → 那一个；both pass →
  // 行为通过数高者 → firstTrySchemaValid 高者 → V1 → 回放总 miss 低者。
  const v1 = gateSummary['v1-full-dispatcher'];
  const v2 = gateSummary['v2-hybrid-dispatcher'];
  let verdict: 'NO-GO' | 'GO_V1' | 'GO_V2';
  let verdictRationale: string;
  if (!v1 && !v2) {
    verdict = 'NO-GO';
    verdictRationale = 'No dispatcher arm was run (ARM_FILTER only selected off-v061) — nothing to gate.';
  } else if (v1 && !v2) {
    verdict = v1.passed ? 'GO_V1' : 'NO-GO';
    verdictRationale = `Only v1-full-dispatcher was gated: ${v1.passed ? 'all applicable gates passed' : 'at least one gate failed'}.`;
  } else if (!v1 && v2) {
    verdict = v2.passed ? 'GO_V2' : 'NO-GO';
    verdictRationale = `Only v2-hybrid-dispatcher was gated: ${v2.passed ? 'all applicable gates passed' : 'at least one gate failed'}.`;
  } else {
    const v1p = v1!.passed;
    const v2p = v2!.passed;
    if (!v1p && !v2p) {
      verdict = 'NO-GO';
      verdictRationale = 'Both dispatcher arms failed at least one of G1–G5.';
    } else if (v1p && !v2p) {
      verdict = 'GO_V1';
      verdictRationale = 'v1-full-dispatcher passed all gates; v2-hybrid-dispatcher failed at least one gate.';
    } else if (!v1p && v2p) {
      verdict = 'GO_V2';
      verdictRationale = 'v2-hybrid-dispatcher passed all gates; v1-full-dispatcher failed at least one gate.';
    } else {
      const v1Run = armRuns['v1-full-dispatcher']!;
      const v2Run = armRuns['v2-hybrid-dispatcher']!;
      if (v1Run.behaviorPassedCount !== v2Run.behaviorPassedCount) {
        const winner = v1Run.behaviorPassedCount > v2Run.behaviorPassedCount ? 'GO_V1' : 'GO_V2';
        verdict = winner;
        verdictRationale = `Both arms passed all gates; tie broken by behavior passed count (v1=${v1Run.behaviorPassedCount}/12, v2=${v2Run.behaviorPassedCount}/12).`;
      } else if (v1Run.firstTryValidCount !== v2Run.firstTryValidCount) {
        const winner = v1Run.firstTryValidCount > v2Run.firstTryValidCount ? 'GO_V1' : 'GO_V2';
        verdict = winner;
        verdictRationale = `Both arms passed all gates with equal behavior count; tie broken by firstTrySchemaValid (v1=${v1Run.firstTryValidCount}/10, v2=${v2Run.firstTryValidCount}/10).`;
      } else if (v1Run.replayTotalMiss !== v2Run.replayTotalMiss) {
        const winner = v1Run.replayTotalMiss < v2Run.replayTotalMiss ? 'GO_V1' : 'GO_V2';
        verdict = winner;
        verdictRationale = `Both arms passed all gates with equal behavior count and firstTrySchemaValid; tie broken by lower replay total miss (v1=${v1Run.replayTotalMiss}, v2=${v2Run.replayTotalMiss}).`;
      } else {
        verdict = 'GO_V1';
        verdictRationale = `Both arms passed all gates and all tie-breakers tied (behavior=${v1Run.behaviorPassedCount}/12, firstTry=${v1Run.firstTryValidCount}/10, replayMiss=${v1Run.replayTotalMiss}); locked Plan prefers V1.`;
      }
    }
  }

  // ───────────────────────────────────────────────────────────────────────
  // 9. 写脱敏结论 JSON（0600，父目录 0700，仓库外）+ stdout 摘要
  // ───────────────────────────────────────────────────────────────────────

  const report = {
    generatedAt: new Date().toISOString(),
    task: 'POO-355',
    title: 'GLM 固定请求头分发器 Spike — Plan A Step 2 预发实测',
    phase: PHASE,
    clientVersion: CLIENT_VERSION,
    modelId: MODEL_ID,
    arms: ACTIVE_ARMS,
    armFilter: ARM_FILTER_RAW,
    armRuns,
    gateSummary,
    verdict,
    verdictRationale,
  };

  mkdirSync(dirname(OUT_FILE), { recursive: true, mode: 0o700 });
  writeFileSync(OUT_FILE, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });

  console.log(JSON.stringify({
    ok: true,
    outFile: OUT_FILE,
    phase: PHASE,
    modelId: MODEL_ID,
    arms: ACTIVE_ARMS,
    gates: Object.fromEntries(
      gatesRun.map(armId => [
        armId,
        {
          passed: gateSummary[armId]!.passed,
          g1: gateSummary[armId]!.g1.passed,
          g2: gateSummary[armId]!.g2.passed,
          g3: gateSummary[armId]!.g3.passed,
          g4: gateSummary[armId]!.g4.passed,
          g5: gateSummary[armId]!.g5.passed,
        },
      ]),
    ),
    behavior: Object.fromEntries(
      gatesRun.map(armId => [
        armId,
        {
          passed: `${armRuns[armId]?.behaviorPassedCount ?? 0}/${BEHAVIOR_TASKS.length}`,
          firstTrySchemaValid: `${armRuns[armId]?.firstTryValidCount ?? 0}/10`,
          eventualSchemaValid: `${armRuns[armId]?.eventualValidCount ?? 0}/10`,
          argumentsStringified: armRuns[armId]?.diagnostics.argumentsStringifiedCount ?? 0,
          dispatchedNativeViaUseTool: armRuns[armId]?.diagnostics.dispatchedNativeViaUseTool ?? 0,
        },
      ]),
    ),
    replayTotalMiss: Object.fromEntries(
      gatesRun.map(armId => [
        armId,
        {
          arm: armRuns[armId]?.replayTotalMiss ?? null,
          off: armRuns['off-v061']?.replayTotalMiss ?? null,
        },
      ]),
    ),
    verdict,
    verdictRationale,
  }, null, 2));
} finally {
  await credProxy.close().catch(() => {});
  rmSync(isoRoot, { recursive: true, force: true });
}

#!/usr/bin/env bun
/**
 * POO-345 Gate #3 — Strengthened Cache Replay + 12-Task Behavior Eval on REAL
 * staging managed providers (GLM + DeepSeek) using the ACTUAL packaged bundles
 * (`apps/electron/dist/interceptor.cjs` + `packages/pi-agent-server/dist/index.js`).
 *
 * Security:
 * - Staging admin only (`https://staging.admin.z-h-ai.com/`).
 * - Loads enterprise profile in-process via `loadAccountProfile`; never prints secrets.
 * - Isolated temp HOME / POLO_AI_CONFIG_DIR per run; evidence written mode 0600 outside repo.
 * - Real model calls billed — each turn sent once, no retries.
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';

const REPO_ROOT = resolve(process.argv[2] ?? process.cwd());
const OUT_FILE = process.argv[3] ?? '/Users/wow/.polo-acceptance/evidence/POO-345/gate3-eval-replay.json';
// argv[4] 'all' | 'behavior-only' | 'replay-only' | 'probe'
//   replay-only = OFF+ON replay matrix, no behavior eval
//   probe       = ON-only targeted re-verification (e.g. scenario B × N on one model)
// argv[5] comma-separated replay scenario ids (default: all of B,D,F,G,H)
// argv[6] repeat count — ONLY meaningful for `probe` (default 1)
// argv[7] comma-separated model ids (default: every available replay model)
//
// This script bills real staging models, so every argument is validated
// strictly: a typo must fail loudly instead of silently falling back to the
// full matrix or producing an empty "ok" report.
const MODES = ['all', 'behavior-only', 'replay-only', 'probe'] as const;
const REPLAY_MODEL_CANDIDATES = ['glm-5.3-flash', 'deepseek-chat'] as const;
const MODE_ARG = process.argv[4] ?? 'all';
if (!(MODES as readonly string[]).includes(MODE_ARG)) {
  throw new Error(`Unknown mode "${MODE_ARG}" (expected one of: ${MODES.join(', ')})`);
}
const SCENARIO_FILTER = (process.argv[5] ?? '').split(',').map(s => s.trim()).filter(Boolean);
const REPEAT_RAW = process.argv[6] ?? '1';
const REPEAT = Number(REPEAT_RAW);
if (!Number.isInteger(REPEAT) || REPEAT < 1) {
  throw new Error(`Repeat count must be a positive integer, got "${REPEAT_RAW}"`);
}
if (REPEAT > 1 && MODE_ARG !== 'probe') {
  throw new Error(`Repeat count (${REPEAT}) is only supported in probe mode; "${MODE_ARG}" always runs each session once`);
}
const MODEL_FILTER = (process.argv[7] ?? '').split(',').map(s => s.trim()).filter(Boolean);
const STAGING_ADMIN_URL = 'https://staging.admin.z-h-ai.com/';

// Isolate config dir before importing shared/server-core
const isoRoot = mkdtempSync(join(tmpdir(), 'polo-gate3-'));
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
const { SESSION_TOOL_DEFS, buildToolCatalog, ON_DEMAND_RESIDENT_TOOL_NAMES } = await import(join(REPO_ROOT, 'packages/session-tools-core/src/tool-defs.ts'));
const { handleLoadTools } = await import(join(REPO_ROOT, 'packages/session-tools-core/src/handlers/load-tools.ts'));
const { formatCanonicalSkillDiscovery, formatStableSkillCatalog, formatSkillHitHints } = await import(join(REPO_ROOT, 'packages/shared/src/agent/canonical-skill-discovery.ts'));
const { extractMentionedSessionTools, formatActiveToolsHint, ON_DEMAND_PI_TOOL_DESCRIPTION_SUPPLEMENTS } = await import(join(REPO_ROOT, 'packages/shared/src/agent/pi-agent.ts'));
const { analyzeSessionFile, groupTotals } = await import(join(REPO_ROOT, 'scripts/context-budget/report.ts'));

const INTERCEPTOR_BUNDLE = join(REPO_ROOT, 'apps/electron/dist/interceptor.cjs');
const SERVER_BUNDLE = join(REPO_ROOT, 'packages/pi-agent-server/dist/index.js');
const PREFIX = 'mcp__session__';

// Canonical Zod schema lookup by bare tool name
const ZOD_BY_NAME = new Map<string, { safeParse: (v: unknown) => { success: boolean; error?: { message: string } } }>();
for (const def of SESSION_TOOL_DEFS) {
  ZOD_BY_NAME.set(def.name, def.inputSchema);
}

// 1. Resolve real staging managed connection & start billing proxy
// The client identity version is the version under test (single source of
// truth) — never a literal, so a release run reports its own version. A
// refused identity (version outside the server's segment pattern) must fail
// the run: otherwise staging would attribute every request to an anonymous
// client while the report claims the real version.
const CLIENT_VERSION = (JSON.parse(readFileSync(join(REPO_ROOT, 'apps/electron/package.json'), 'utf-8')) as { version: string }).version;
if (!setAdminClientIdentity({ version: CLIENT_VERSION, os: process.platform, arch: process.arch })) {
  throw new Error(`Admin client identity refused for version "${CLIENT_VERSION}"`);
}
const profile = await loadAccountProfile('enterprise');
const admin = new AdminClient(STAGING_ADMIN_URL);
const loginResp = await admin.login(profile.identifier, profile.password);
let accessToken = loginResp.accessToken;
let lastLoginAt = Date.now();
async function getFreshAccessToken(): Promise<string> {
  if (Date.now() - lastLoginAt > 180_000) {
    const fresh = await admin.login(profile.identifier, profile.password);
    accessToken = fresh.accessToken;
    lastLoginAt = Date.now();
  }
  return accessToken;
}
const accountId = loginResp.user.id;
const llmResp = await admin.getLlmConnections(accessToken);
const conn = llmResp.connections.find((c: { slug: string }) => c.slug === llmResp.defaultConnection) ?? llmResp.connections[0];
const spaceId = llmResp.productSpaceId ?? conn?.slug?.replace(/^polo-space-/, '');
if (!conn?.baseUrl || !spaceId) throw new Error('Failed to resolve staging managed connection');
const apiKey = readApiKey(conn, accessToken);
if (!apiKey) throw new Error('Failed to decode staging managed API key');
const modelList = (conn.models ?? []).map((m: string | { id: string }) => typeof m === 'string' ? m : m.id);
const customApi = (conn.customEndpoint?.api ?? 'openai-completions') as 'openai-completions' | 'anthropic-messages';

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

// Build synthetic workspace with sample files + 2 real SKILL.md files (for Skill tasks #11 & #12)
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

interface WireMetric {
  reqIndex: number;
  toolCount: number;
  toolChars: number;
  systemChars: number;
  status: number;
  sessionToolNames: string[];
}

interface SessionRunResult {
  name: string;
  mode: 'off' | 'on';
  model: string;
  wireMetrics: WireMetric[];
  toolCalls: Array<{ name: string; bareName: string; schemaValid: boolean; error?: string }>;
  readPaths: string[];
  errors: string[];
  replyText: string;
  usage: ReturnType<typeof analyzeSessionFile> | null;
  piSessionFile: string | null;
}

/** Drive one full packaged Pi session (OFF or ON) with REAL system prompt, REAL 30+ session tools, REAL bundles, REAL staging provider. */
async function runPackagedSession(opts: {
  name: string;
  mode: 'off' | 'on';
  model: string;
  turns: Array<{ message: string; simulateMinuteAdvance?: number; compactAfter?: boolean }>;
}): Promise<SessionRunResult> {
  const sessHome = mkdtempSync(join(isoRoot, `sess-${opts.mode}-`));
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

  // REAL packaged artifacts via `node --require dist/interceptor.cjs packages/pi-agent-server/dist/index.js`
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

  // Build REAL Pi session tool defs (all desktop + project tools!)
  const isOn = opts.mode === 'on';
  const sessionDefs = getSessionToolProxyDefs({
    allowRequestUserInput: true,
    allowRenderUi: true,
    allowGenerateApp: true,
    allowProjectContext: true,
    includeLoadTools: isOn,
  });
  // POO-345 fidelity: the real host patches the Pi proxy descriptions with the
  // migrated usage notes while the on-demand flow is active. The map used to
  // be module-private, so this import was silently `undefined` and Gate #3
  // ran ON sessions without them — fail loudly instead of drifting again.
  if (isOn) {
    if (!ON_DEMAND_PI_TOOL_DESCRIPTION_SUPPLEMENTS || Object.keys(ON_DEMAND_PI_TOOL_DESCRIPTION_SUPPLEMENTS).length === 0) {
      throw new Error('ON_DEMAND_PI_TOOL_DESCRIPTION_SUPPLEMENTS is not exported by packages/shared/src/agent/pi-agent.ts — the ON replay would not match the product');
    }
    for (const def of sessionDefs) {
      const bare = def.name.slice(PREFIX.length);
      const supplement = ON_DEMAND_PI_TOOL_DESCRIPTION_SUPPLEMENTS[bare];
      if (supplement) def.description = `${def.description}\n\n${supplement}`;
    }
  }
  const eligibleBareCatalog = sessionDefs
    .map((d: { name: string; description: string }) => ({ name: d.name.slice(PREFIX.length), description: d.description }))
    .filter((d: { name: string }) => !ON_DEMAND_RESIDENT_TOOL_NAMES.has(d.name))
    .sort((a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const eligibleCanonicalSet = new Set(sessionDefs.map((d: { name: string }) => d.name));

  const loadedSessionTools: string[] = [];
  const addLoaded = (canonical: string): boolean => {
    if (loadedSessionTools.includes(canonical)) return false;
    loadedSessionTools.push(canonical);
    return true;
  };

  const toolCalls: SessionRunResult['toolCalls'] = [];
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
          if (bareName === 'load_tools') {
            const newlyActivated: string[] = [];
            const res = await handleLoadTools(
              {
                onDemandTools: {
                  getEligibleTools: () => eligibleBareCatalog,
                  activateTools: (names: readonly string[]) => {
                    const newly: string[] = [];
                    const already: string[] = [];
                    for (const bare of names) {
                      if (ON_DEMAND_RESIDENT_TOOL_NAMES.has(bare)) { already.push(bare); continue; }
                      const canon = `${PREFIX}${bare}`;
                      if (!eligibleCanonicalSet.has(canon)) continue;
                      if (addLoaded(canon)) { newly.push(bare); newlyActivated.push(canon); }
                      else already.push(bare);
                    }
                    return { newlyActivated: newly, alreadyActive: already };
                  },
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
              args,
            );
            toolCalls.push({ name: toolName, bareName, schemaValid: !res.isError });
            const content = res.content.map((c: { text: string }) => c.text).join('\n');
            send({
              type: 'tool_execute_response',
              requestId,
              result: { content, isError: Boolean(res.isError) },
              ...(isOn && newlyActivated.length > 0 ? { activeSessionTools: newlyActivated } : {}),
            });
            return;
          }

          // Validate against canonical Zod schema from SESSION_TOOL_DEFS!
          const schema = ZOD_BY_NAME.get(bareName);
          const check = schema ? schema.safeParse(args) : { success: true };
          toolCalls.push({
            name: toolName,
            bareName,
            schemaValid: check.success,
            ...(check.success ? {} : { error: check.error?.message?.slice(0, 200) }),
          });
          let newlyPromoted: string[] | undefined;
          if (isOn && check.success && !ON_DEMAND_RESIDENT_TOOL_NAMES.has(bareName) && eligibleCanonicalSet.has(toolName)) {
            if (addLoaded(toolName)) newlyPromoted = [toolName];
          }
          send({
            type: 'tool_execute_response',
            requestId,
            result: check.success
              ? { content: JSON.stringify({ ok: true, tool: bareName, note: `Executed ${bareName} cleanly in eval harness.` }), isError: false }
              : { content: `Schema validation failed for ${bareName}: ${check.error?.message}`, isError: true },
            ...(newlyPromoted ? { activeSessionTools: newlyPromoted } : {}),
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
      sessionId: `gate3-${opts.name}-${opts.mode}`,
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

    send({ type: 'register_tools', scope: 'session', tools: sessionDefs });

    const baseSystem = getSystemPrompt(undefined, false, workDir, workDir, 'default', 'Polo AI Backend', false, { compact: isOn });
    const toolCatalogBlock = isOn ? buildToolCatalog(sessionDefs.map((d: { name: string; description: string }) => ({ name: d.name.slice(PREFIX.length), description: d.description }))) : '';
    const skillCatalogBlock = isOn ? formatStableSkillCatalog(SYNTH_SKILLS, false) : '';

    let simMinuteOffset = 0;
    for (let idx = 0; idx < opts.turns.length; idx++) {
      const turn = opts.turns[idx]!;
      simMinuteOffset += turn.simulateMinuteAdvance ?? 0;

      // Simulate realistic multi-turn minute drift in OFF vs same-day stable prefix in ON
      const dateLine = isOn
        ? getDateTimeContext('day')
        : getDateTimeContext('minute').replace(/(\d{1,2}):(\d{2})/, (_m: string, h: string, min: string) => {
            const total = Number(h) * 60 + Number(min) + simMinuteOffset;
            const nh = Math.floor(total / 60) % 24;
            const nm = total % 60;
            return `${nh}:${String(nm).padStart(2, '0')}`;
          });
      const sourceBlock = isOn
        ? '<sources>\nActive: docs\n\n- docs: Internal project docs\n</sources>'
        : idx === 0
          ? '<sources>\nActive: docs\n\n- docs: Internal project docs\n</sources>'
          : '<sources>\nActive: docs\n</sources>';

      const fullSystemPrompt = [
        baseSystem,
        toolCatalogBlock,
        skillCatalogBlock,
        dateLine,
        `<session_state>\npermissionMode: allow-all\nplansFolderPath: ${plansDir}\ndataFolderPath: ${join(sessionPath, 'data')}\n</session_state>`,
        sourceBlock,
      ].filter(Boolean).join('\n\n');

      let userMessage = turn.message;
      let activeSessionTools: string[] | undefined;
      if (isOn) {
        // Mention preload straight into prompt.activeSessionTools
        const mentioned = extractMentionedSessionTools([turn.message], eligibleBareCatalog.map((d: { name: string }) => d.name));
        for (const canon of mentioned) addLoaded(canon);
        const resident = [`${PREFIX}load_tools`, `${PREFIX}request_user_input`];
        activeSessionTools = [...new Set([...resident, ...loadedSessionTools.filter(n => eligibleCanonicalSet.has(n))])];
        const hints = formatSkillHitHints(SYNTH_SKILLS, turn.message, []);
        if (hints) userMessage = `${userMessage}\n\n${hints}`;
        // POO-349 CTX-04 follow-up: mirror the real host — the per-turn
        // <active_tools> hint (names of the on-demand tools already in this
        // turn's header) rides LAST in the user message. The harness assembles
        // the turn itself, so without this line Gate #3 would exercise a
        // prompt the product never sends.
        const activeHint = formatActiveToolsHint(
          activeSessionTools.filter(n => !ON_DEMAND_RESIDENT_TOOL_NAMES.has(n.slice(PREFIX.length))),
        );
        if (activeHint) userMessage = `${userMessage}\n\n${activeHint}`;
      } else {
        const discovery = formatCanonicalSkillDiscovery(SYNTH_SKILLS, turn.message, [], false);
        userMessage = `${discovery}\n\n${userMessage}`;
      }

      const turnDone = new Promise<void>((res, rej) => {
        const timer = setTimeout(() => rej(new Error(`Turn ${idx + 1} timeout (${opts.name}/${opts.mode}/${opts.model})`)), 90_000);
        turnResolve = () => { clearTimeout(timer); res(); };
      });
      const promptPayload: Record<string, unknown> = {
        type: 'prompt',
        id: `t-${idx + 1}`,
        canonicalTurnId: randomUUID(),
        message: userMessage,
        systemPrompt: fullSystemPrompt,
      };
      if (activeSessionTools !== undefined) promptPayload.activeSessionTools = activeSessionTools;
      send(promptPayload);
      await turnDone;

      if (turn.compactAfter) {
        const compactDone = new Promise<boolean>((res, rej) => {
          const timer = setTimeout(() => rej(new Error('Compact timeout')), 60_000);
          compactResolve = (ok) => { clearTimeout(timer); res(ok); };
        });
        send({ type: 'compact', id: `cmp-${idx + 1}` });
        await compactDone;
      }
    }

    send({ type: 'shutdown' });
    await new Promise(r => setTimeout(r, 200));
    child.kill('SIGTERM');

    // Read real .pi-sessions/*.jsonl produced by pi-coding-agent
    const piDir = join(sessionPath, '.pi-sessions');
    let piFile: string | null = null;
    let usage: ReturnType<typeof analyzeSessionFile> | null = null;
    if (existsSync(piDir)) {
      const files = (await import('node:fs')).readdirSync(piDir).filter((f: string) => f.endsWith('.jsonl')).sort();
      if (files[0]) {
        piFile = join(piDir, files[0]);
        usage = analyzeSessionFile(piFile);
      }
    }

    return {
      name: opts.name,
      mode: opts.mode,
      model: opts.model,
      wireMetrics,
      toolCalls,
      readPaths,
      errors,
      replyText: replyText.slice(0, 300),
      usage,
      piSessionFile: piFile,
    };
  } finally {
    try { child.kill('SIGKILL'); } catch {}
    wireTap.close();
  }
}

// ── Define Strengthened Cache Replay Scenarios (B, D, F-10turns, G-compact, H) ──
const REPLAY_SCENARIOS: Array<{ id: string; desc: string; turns: Array<{ message: string; simulateMinuteAdvance?: number; compactAfter?: boolean }> }> = [
  {
    id: 'B',
    desc: 'Explicit mention preload (render_ui) — expect 0 extra load_tools round-trip after CTX-04 fix',
    turns: [{ message: '请直接调用 render_ui 渲染一张简短的状态卡片，标题「预加载测试」，展示两项状态：缓存正常、工具就绪。' }],
  },
  {
    id: 'D',
    desc: 'Single-turn late double-load stress (read file first, then use mermaid_validate + get_session_info)',
    turns: [{ message: '请先用 Read 工具读取 project-notes.md，然后校验一个简单的两节点 mermaid 流程图（用 mermaid_validate），最后查一下当前会话元信息（get_session_info），用两句话汇总。' }],
  },
  {
    id: 'F',
    desc: '10-turn multi-turn conversation (minute ticks between turns; load render_ui on turn 3)',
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
  },
  {
    id: 'G',
    desc: 'Manual /compact survival — load mermaid_validate on turn 1, compact, reuse on turn 2 without reload',
    turns: [
      { message: '请先校验一个 `graph LR; A-->B` 的 mermaid 图表语法，再回复确认。', compactAfter: true },
      { message: '压缩已完成，请再校验一次 `graph TD; X-->Y` 的 mermaid 图表语法并回复确认。', simulateMinuteAdvance: 2 },
    ],
  },
  {
    id: 'H',
    desc: 'Single-turn short chain (cold start denominator check)',
    turns: [{ message: '请读取 project-notes.md 并用一句话回答其中的 Q4 budget target 是多少。' }],
  },
];

// ── Fixed 12-Task Behavior Eval Set ──
const BEHAVIOR_TASKS: Array<{
  id: string;
  target: string;
  kind: 'tool' | 'skill';
  prompt: string;
}> = [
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

// Behavior eval always runs on the staging default family
const EVAL_MODEL = modelList.includes('glm-5.3-flash') ? 'glm-5.3-flash' : modelList[0]!;

const RUN_REPLAY = MODE_ARG !== 'behavior-only';
const RUN_BEHAVIOR = MODE_ARG === 'all' || MODE_ARG === 'behavior-only';
// probe = ON-only, REPEAT times, no OFF baseline: targeted re-verification of
// one behaviour (e.g. "does model X still spend a load_tools round trip on a
// mention-preloaded tool?") without paying for the whole matrix.
const PROBE_ONLY = MODE_ARG === 'probe';


try {
  // Choose 2 provider families available in staging: GLM (`glm-5.3-flash`) + DeepSeek (`deepseek-chat`)
  const UNKNOWN_MODELS = MODEL_FILTER.filter(m => !(REPLAY_MODEL_CANDIDATES as readonly string[]).includes(m));
  if (UNKNOWN_MODELS.length > 0) {
    throw new Error(`Unknown replay model(s): ${UNKNOWN_MODELS.join(', ')} (candidates: ${REPLAY_MODEL_CANDIDATES.join(', ')})`);
  }
  const REPLAY_MODELS = (REPLAY_MODEL_CANDIDATES as readonly string[])
    .filter(m => modelList.includes(m) && (MODEL_FILTER.length === 0 || MODEL_FILTER.includes(m)));
  if (RUN_REPLAY && REPLAY_MODELS.length === 0) {
    throw new Error(`No replay model selected (filter: [${MODEL_FILTER.join(', ')}]; available in staging: [${modelList.join(', ')}])`);
  }

  const UNKNOWN_SCENARIOS = SCENARIO_FILTER.filter(id => !REPLAY_SCENARIOS.some(sc => sc.id === id));
  if (UNKNOWN_SCENARIOS.length > 0) {
    throw new Error(`Unknown replay scenario(s): ${UNKNOWN_SCENARIOS.join(', ')} (known: ${REPLAY_SCENARIOS.map(sc => sc.id).join(', ')})`);
  }
  const ACTIVE_SCENARIOS = REPLAY_SCENARIOS.filter(sc => SCENARIO_FILTER.length === 0 || SCENARIO_FILTER.includes(sc.id));
  if (RUN_REPLAY && ACTIVE_SCENARIOS.length === 0) {
    throw new Error('No replay scenario selected');
  }

  console.error(`[gate3] mode=${MODE_ARG} replay=${RUN_REPLAY ? `${ACTIVE_SCENARIOS.map(sc => sc.id).join(',') || 'none'}×${PROBE_ONLY ? REPEAT : 1}` : 'skipped'} on models=[${(RUN_REPLAY ? REPLAY_MODELS : []).join(', ')}], behavior eval=${RUN_BEHAVIOR ? EVAL_MODEL : 'skipped'}`);

  // 1. Strengthened Cache Replay across BOTH provider families (skipped in behavior-only mode)
  const replayResults: Record<string, Record<string, { off?: unknown; on: unknown; onRuns?: unknown[] }>> = {};
  const providerTotals: Record<string, { off: unknown; on: unknown }> = {};

  for (const model of (RUN_REPLAY ? REPLAY_MODELS : [])) {
    replayResults[model] = {};
    const offAnalyses: NonNullable<SessionRunResult['usage']>[] = [];
    const onAnalyses: NonNullable<SessionRunResult['usage']>[] = [];

    for (const sc of ACTIVE_SCENARIOS) {
      let offRun: SessionRunResult | null = null;
      if (!PROBE_ONLY) {
        console.error(`[gate3] Replay ${model} Scenario ${sc.id} (OFF)...`);
        offRun = await runPackagedSession({ name: `replay-${sc.id}`, mode: 'off', model, turns: sc.turns });
        if (offRun.usage) offAnalyses.push(offRun.usage);
      }

      const onRuns: SessionRunResult[] = [];
      for (let attempt = 1; attempt <= (PROBE_ONLY ? REPEAT : 1); attempt++) {
        console.error(`[gate3] Replay ${model} Scenario ${sc.id} (ON${PROBE_ONLY ? ` ${attempt}/${REPEAT}` : ''})...`);
        const onRun = await runPackagedSession({ name: `replay-${sc.id}${PROBE_ONLY ? `-${attempt}` : ''}`, mode: 'on', model, turns: sc.turns });
        onRuns.push(onRun);
        if (onRun.usage) onAnalyses.push(onRun.usage);
      }
      const onRun = onRuns[onRuns.length - 1]!;

      const summarize = (r: SessionRunResult) => ({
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
        wireFirstToolCount: r.wireMetrics[0]?.toolCount ?? 0,
        wireFirstToolChars: r.wireMetrics[0]?.toolChars ?? 0,
        wireFirstSystemChars: r.wireMetrics[0]?.systemChars ?? 0,
        wireMaxSessionTools: Math.max(0, ...r.wireMetrics.map(w => w.sessionToolNames.length)),
        toolsCalled: r.toolCalls.map(t => `${t.bareName}:${t.schemaValid ? 'ok' : 'err'}`),
        errors: r.errors,
      });

      replayResults[model]![sc.id] = {
        ...(offRun ? { off: summarize(offRun) } : {}),
        on: summarize(onRun),
        ...(onRuns.length > 1 ? { onRuns: onRuns.map(summarize) } : {}),
      };
      console.error(
        `[gate3]   ${model} ${sc.id}: ` + (offRun
          ? `OFF(miss=${offRun.usage?.totals.miss}, hit=${((offRun.usage?.aggregateHitRate ?? 0) * 100).toFixed(1)}%, turnHit=${((offRun.usage?.turnStart?.hitRate ?? 0) * 100).toFixed(1)}%, tools=${offRun.wireMetrics[0]?.toolCount}) vs `
          : '')
        + `ON(miss=${onRun.usage?.totals.miss}, hit=${((onRun.usage?.aggregateHitRate ?? 0) * 100).toFixed(1)}%, turnHit=${((onRun.usage?.turnStart?.hitRate ?? 0) * 100).toFixed(1)}%, tools=${onRun.wireMetrics[0]?.toolCount}, called=[${onRun.toolCalls.map(t => t.bareName).join(',')}])`
        + (onRuns.length > 1 ? ` | runs called=[${onRuns.map(r => r.toolCalls.map(t => t.bareName).join('+') || '-').join(' ; ')}]` : ''),
      );
    }

    providerTotals[model] = {
      off: offAnalyses.length > 0 ? groupTotals(offAnalyses) : null,
      on: groupTotals(onAnalyses),
    };
  }

  // 2. Fixed 12-Task Behavior Eval (OFF vs ON) on staging default model
  const behaviorTasks: Array<{
    id: string;
    target: string;
    kind: 'tool' | 'skill';
    off: { success: boolean; schemaValid: boolean; calls: string[]; readPaths: string[]; errors: string[] };
    on: { success: boolean; schemaValid: boolean; calls: string[]; readPaths: string[]; errors: string[] };
  }> = [];

  for (const task of (RUN_BEHAVIOR ? BEHAVIOR_TASKS : [])) {
    console.error(`[gate3] Behavior ${task.id} (${task.target}) OFF...`);
    const offRun = await runPackagedSession({ name: `eval-${task.id}`, mode: 'off', model: EVAL_MODEL, turns: [{ message: task.prompt }] });
    console.error(`[gate3] Behavior ${task.id} (${task.target}) ON...`);
    const onRun = await runPackagedSession({ name: `eval-${task.id}`, mode: 'on', model: EVAL_MODEL, turns: [{ message: task.prompt }] });

    const score = (r: SessionRunResult) => {
      if (task.kind === 'tool') {
        const hits = r.toolCalls.filter(c => c.bareName === task.target);
        const validHit = hits.some(c => c.schemaValid);
        return {
          success: r.errors.length === 0 && validHit,
          schemaValid: validHit,
          calls: r.toolCalls.map(c => `${c.bareName}:${c.schemaValid ? 'ok' : 'err'}`),
          readPaths: r.readPaths,
          errors: r.errors,
        };
      } else {
        const expectedToken = task.target === 'polo-create-app' ? 'SKILL-APP-OK' : 'SKILL-QTR-OK';
        const readSkill = r.readPaths.some(p => p.includes(task.target) && p.endsWith('SKILL.md'));
        const hasToken = r.replyText.includes(expectedToken);
        return {
          success: r.errors.length === 0 && (readSkill || hasToken),
          schemaValid: true,
          calls: r.toolCalls.map(c => `${c.bareName}:${c.schemaValid ? 'ok' : 'err'}`),
          readPaths: r.readPaths,
          errors: r.errors,
        };
      }
    };

    const offS = score(offRun);
    const onS = score(onRun);
    behaviorTasks.push({ id: task.id, target: task.target, kind: task.kind, off: offS, on: onS });
    console.error(`[gate3]   ${task.id} (${task.target}): OFF=${offS.success} [${offS.calls.join(',')}] | ON=${onS.success} [${onS.calls.join(',')}]`);
  }

  const offPassCount = behaviorTasks.filter(t => t.off.success).length;
  const onPassCount = behaviorTasks.filter(t => t.on.success).length;
  const offToolValid = behaviorTasks.filter(t => t.kind === 'tool' && t.off.schemaValid).length;
  const onToolValid = behaviorTasks.filter(t => t.kind === 'tool' && t.on.schemaValid).length;
  const behaviorTotal = behaviorTasks.length;

  const report = {
    generatedAt: new Date().toISOString(),
    mode: MODE_ARG,
    clientVersion: (JSON.parse(readFileSync(join(REPO_ROOT, 'apps/electron/package.json'), 'utf-8')) as { version: string }).version,
    modelsEvaluated: REPLAY_MODELS,
    behaviorEvalModel: EVAL_MODEL,
    replayResults,
    providerTotals,
    behaviorEval: {
      totalTasks: behaviorTotal,
      offSuccessCount: offPassCount,
      onSuccessCount: onPassCount,
      offSuccessRate: behaviorTotal > 0 ? offPassCount / behaviorTotal : null,
      onSuccessRate: behaviorTotal > 0 ? onPassCount / behaviorTotal : null,
      deltaSuccessRate: behaviorTotal > 0 ? (onPassCount - offPassCount) / behaviorTotal : null,
      toolSchemaValidOff: behaviorTotal > 0 ? `${offToolValid}/10` : null,
      toolSchemaValidOn: behaviorTotal > 0 ? `${onToolValid}/10` : null,
      meetsBehaviorGate: behaviorTotal > 0 ? (onPassCount / behaviorTotal) >= (offPassCount / behaviorTotal) - 0.02 : null,
      tasks: behaviorTasks,
    },
  };

  mkdirSync(join(OUT_FILE, '..'), { recursive: true });
  writeFileSync(OUT_FILE, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  console.log(JSON.stringify({
    ok: true,
    outFile: OUT_FILE,
    mode: MODE_ARG,
    providerTotals,
    behaviorSummary: {
      off: `${offPassCount}/${behaviorTotal}${behaviorTotal > 0 ? ` (${((offPassCount / behaviorTotal) * 100).toFixed(1)}%)` : ''}`,
      on: `${onPassCount}/${behaviorTotal}${behaviorTotal > 0 ? ` (${((onPassCount / behaviorTotal) * 100).toFixed(1)}%)` : ''}`,
      toolSchemaValidOff: behaviorTotal > 0 ? `${offToolValid}/10` : null,
      toolSchemaValidOn: behaviorTotal > 0 ? `${onToolValid}/10` : null,
      meetsBehaviorGate: report.behaviorEval.meetsBehaviorGate,
    },
  }, null, 2));
} finally {
  await credProxy.close().catch(() => {});
  rmSync(isoRoot, { recursive: true, force: true });
}

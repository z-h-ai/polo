/**
 * POO-614 — delegate 描述承载官方清单：装配路径测试（SA-C6-01…06、09）。
 *
 * 断言落在两条真实装配路径的产物上（不只测生成函数）：
 * - Claude 通道：getSessionScopedTools({allowDelegate}) 注册进 SDK 的
 *   `delegate` 描述（`instance._registeredTools['delegate'].description`，
 *   接缝先例 project-automations-visibility.test.ts）；
 * - Pi 通道：PiAgent.buildSessionToolDefs() 产物里的
 *   `mcp__session__delegate` 描述（先例同上文件 Pi 半边）。
 *
 * 覆盖：
 * - SA-C6-01 兜底态：生成描述与改前文本的差异恰四处（裁判句换、safe/ask
 *   措辞换、agent 首句重写、追加清单段）；清单段恰为兜底两行；
 * - SA-C6-02 下发 N 条：清单段恰 N 行、顺序同下发、逐行与
 *   formatSubAgentLine 逐字节相等；
 * - SA-C6-03 两通道字节相等：同一清单下两条真实装配路径产物逐字节相等；
 * - SA-C6-04 除清单名外不含条目名，不含 referee / brain library；
 * - SA-C6-05 缓存键：清单变→键变（真重建）；清单不变→同键（缓存命中，
 *   以工具 handler 引用同一为证）；allowDelegate 假→键不随清单变；
 * - SA-C6-06 Pi 漂移：会话中改写官方缓存文件，下一次 sync 重发
 *   register_tools 且描述已是新清单；清单不变不重发；
 * - SA-C6-09 批量提醒无 budget-gate 残句；
 * - review 跟进：R2 按需补充清单不含 delegate 键（两通道相等不被按需态破
 *   坏）；R3 签名↔描述字段耦合性质用例（展示字段 ⊆ 签名字段，id 超签）；
 *   R4 缓存键模板前缀金样（改前字面量 + ::sa-<签名>）。
 *
 * 沙箱：POLO_AI_CONFIG_DIR 指向临时目录（先例 delegate-official-roster.test.ts）；
 * config-defaults.json 落 FALLBACK_CONFIG_DEFAULTS（getSessionScopedTools 与
 * buildSessionToolDefs 都读 getBrowserToolEnabled）。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const sandboxConfigDir = mkdtempSync(join(tmpdir(), 'polo-delegate-desc-roster-'));
const previousConfigDir = process.env.POLO_AI_CONFIG_DIR;
process.env.POLO_AI_CONFIG_DIR = sandboxConfigDir;

const { FALLBACK_CONFIG_DEFAULTS } = await import('../../config/storage.ts');
writeFileSync(join(sandboxConfigDir, 'config-defaults.json'), JSON.stringify(FALLBACK_CONFIG_DEFAULTS, null, 2), 'utf-8');

const { writeOfficialSubAgentsCache, getOfficialSubAgentsCachePath } = await import('../../admin/official-sub-agents-cache.ts');
type OfficialSubAgentEntry = import('../../admin/official-sub-agents.ts').OfficialSubAgentEntry;
type SubAgentDefinition = import('../delegate/library/types.ts').SubAgentDefinition;
const {
  getSessionScopedTools,
  sessionScopedToolsCacheKey,
  invalidateAllSessionToolsCaches,
  cleanupSessionScopedTools,
} = await import('../session-scoped-tools.ts');
const { officialSubAgentsSignature } = await import('../delegate/library/official.ts');
const { formatSubAgentLine } = await import('../delegate/library/catalog.ts');
const { BUILTIN_SUB_AGENTS, BUILTIN_SUB_AGENT_SCOUT, BUILTIN_SUB_AGENT_GENERAL } = await import('../delegate/library/builtin-agents.ts');
const { TOOL_DESCRIPTIONS } = await import('@polo-ai/session-tools-core');
const { buildDelegateToolDescription } = await import('../delegate/delegate-tool-description.ts');
const { BATCH_DELEGATE_NUDGE_TEXT } = await import('../delegate/batch-nudge.ts');
const { createMockBackendConfig, createMockWorkspace } = await import('./test-utils.ts');
const { PiAgent, ON_DEMAND_PI_TOOL_DESCRIPTION_SUPPLEMENTS } = await import('../pi-agent.ts');

const WS = '/tmp/poo614-desc-roster-ws';
const OFFICIAL_SECTION_HEADER = 'Named sub-agents (official; pass one as \'agent\'):';
const OFFICIAL_SECTION_FOOTER = 'Each line: name — model class (strong|fast) · tools — when to use it. A sub-agent can use ONLY the tools its line lists. A line that says "read-only plus shell" can inspect with commands (for example read-only git commands) but has no file-editing tools: when a change is needed, hand over the material itself and never ask it to modify files.';

/** POO-614 改前金样（改前 tool-defs.ts 的静态描述，逐字节录自基线输出）。 */
const BEFORE_DESCRIPTION = `Hand ONE item to a clean one-shot sub-brain and wait for its structured result in this same turn.

Use this when a turn involves many similar items (one call per item — issue several calls in ONE message and they run in parallel) or when a substantial deliverable needs an independent pass over the raw material.

Rules:
- 'title' is a short item label for the step list — an item name, kept brief.
- 'task' must be self-contained: the sub-brain sees ONLY this text, never your conversation.
- 'tier': 'runner' for per-item reading/extraction, 'gatekeeper' for judgment, verification, or rule-setting.
- 'capability' picks the sub-brain's tools BY TASK TYPE: 'read' (default) for verification/research items — read, search, list, connected data sources only; 'write' for organizing material or drafting documents — the read tools plus edit/write on files inside the working directory; 'bash' for items that must run commands — the write tools plus shell commands (cwd pinned to the working directory). The file fence binds the FILE tools: read/edit/write paths outside the working directory are denied and reported back. A 'bash' brain's commands themselves are NOT path-fenced — they run like the main session's own commands (full host reach, network included). Verification/judgment items must stay on 'read' — the referee holds no pen. In restricted permission modes (safe/ask) the capability is pinned to 'read' regardless of what you ask for.
- For a batch, pass 'item' {batchId, index, total} and issue one call per item.
- Only name 'model' when the tier default genuinely cannot do the job; a named model requires 'reason'.
- The result returns status (completed / partial / no_output / timed_out / failed), progress (what is done), conclusion, evidence (sources + quotes) and uncertain items. If status is 'partial', re-dispatch exactly what is missing or do it yourself; never assume unread material was read. If status is 'timed_out' or 'failed', treat that item as NOT done: either re-dispatch it (one fresh call per item) or do it yourself before assembling the deliverable — a batch is complete only when every item returned a usable result. EXCEPTION: failure code 'in_flight_limit' means the model gateway's in-flight ceiling refused to start the brain — do NOT re-dispatch immediately; finish or collect the results already in flight first, then re-dispatch.
- The sub-brain cannot reach you: it never asks the user anything, and anything it could not do comes back in the result. Do not mention the delegation machinery in replies unless a result was affected.
- A 'bash' brain runs commands WITHOUT a default timeout: a long-lived command (a dev server, tail -f) occupies the brain until it is stopped — prefer finite commands for delegated items, or stop the delegation yourself.
- Do NOT use this for trivial one-line lookups. When a 'write'/'bash' item produces files, the sub-brain works inside the working directory — you still assemble the FINAL deliverable yourself. When the user asks for a deliverable file, resolve its path against the PROJECT WORKING DIRECTORY (the workspace root the task is about), not the session's internal directory.
- 'agent' names a stored sub-agent by EXACT name: built-ins '探查' (scout — read tools for verification/research items) and '通用' (general — bash tools for items that must run commands), plus sub-agents your past delegations distilled into the brain library. When you pass 'agent', omit 'tier' — the sub-agent's definition supplies tier and capability, and an explicitly conflicting 'tier'/'capability' is rejected rather than silently replaced. 'title' and 'task' remain required. Omitting 'agent' changes nothing: dispatch stays plain tier-based.`;

function deliveredEntries(): OfficialSubAgentEntry[] {
  return [
    {
      id: 'ag-daaaaaaaaa1',
      name: '定方案',
      description: '需求清楚后比较做法、拿定主意，给出别人照着做的结论',
      tier: 'gatekeeper',
      tools: { mode: 'custom', names: ['read', 'grep', 'find', 'ls', 'bash'] },
      brief: 'Compare approaches and settle on one.',
    },
    {
      id: 'ag-dbbbbbbbbb2',
      name: '跑腿',
      description: '找事实：东西在哪、有没有、原文是什么，带出处',
      tier: 'runner',
      tools: { mode: 'custom', names: ['read'] },
      brief: 'Locate and verify facts.',
    },
  ];
}

function resetCacheFile(): void {
  try {
    rmSync(getOfficialSubAgentsCachePath(), { force: true });
  } catch {}
}

beforeAll(() => {
  mkdirSync(sandboxConfigDir, { recursive: true, mode: 0o700 });
  expect(getOfficialSubAgentsCachePath().startsWith(sandboxConfigDir)).toBe(true);
});

beforeEach(() => {
  resetCacheFile();
  invalidateAllSessionToolsCaches();
});

afterAll(() => {
  cleanupSessionScopedTools('sa-roster-claude');
  invalidateAllSessionToolsCaches();
  if (previousConfigDir === undefined) delete process.env.POLO_AI_CONFIG_DIR;
  else process.env.POLO_AI_CONFIG_DIR = previousConfigDir;
  rmSync(sandboxConfigDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 装配路径取数
// ---------------------------------------------------------------------------

/** Claude 接缝先例：instance._registeredTools 按名取注册条目。 */
function registeredTools(server: unknown): Record<string, { description?: string; handler?: unknown }> {
  const instance = (server as { instance?: { _registeredTools?: Record<string, { description?: string; handler?: unknown }> } }).instance;
  return instance?._registeredTools ?? {};
}

/** Claude 装配路径产物：注册的 delegate 描述。rosterOverride 缺省＝活读。 */
function claudeDelegateDescription(rosterOverride?: readonly SubAgentDefinition[]): string {
  const options = {
    allowDelegate: true,
    ...(rosterOverride ? { officialSubAgents: rosterOverride } : {}),
  };
  const server = getSessionScopedTools('sa-roster-claude', WS, 'sa-roster-ws', undefined, undefined, options);
  const entry = registeredTools(server)['delegate'];
  expect(entry).toBeDefined();
  return entry!.description ?? '';
}

type PiAgentType = import('../pi-agent.ts').PiAgent;

/** Pi 装配路径产物：buildSessionToolDefs 里 mcp__session__delegate 的描述。 */
function piDelegateDescription(agent: PiAgentType): string {
  const defs = (agent as unknown as { buildSessionToolDefs: () => Array<{ name: string; description: string }> }).buildSessionToolDefs();
  const def = defs.find(d => d.name === 'mcp__session__delegate');
  expect(def).toBeDefined();
  return def!.description;
}

function makePiAgent(): PiAgentType {
  const config = createMockBackendConfig({
    provider: 'pi' as never,
    model: '',
    isHeadless: true,
    workspace: createMockWorkspace({ rootPath: '/tmp/poo614-desc-roster-pi' }),
  });
  const agent = new PiAgent(config) as PiAgentType;
  agent.allowDelegate = true;
  // 两个按需加载门与本卡无关：钉死为关（先例 pi-on-demand-tools.test.ts）。
  (agent as unknown as { isOnDemandContextActive: () => boolean }).isOnDemandContextActive = () => false;
  (agent as unknown as { isUseToolDispatcherActive: () => boolean }).isUseToolDispatcherActive = () => false;
  return agent;
}

// ---------------------------------------------------------------------------
// SA-C6-01 兜底态：与改前文本差异恰四处
// ---------------------------------------------------------------------------

describe('SA-C6-01 兜底态：生成描述与今天的差异恰四处（清单段＝兜底两行）', () => {
  it('静态基文本 + 段头 + 兜底两行 + 段尾；除两处改写行外其余行逐字节不动', () => {
    const before = BEFORE_DESCRIPTION.split('\n');
    const after = buildDelegateToolDescription(TOOL_DESCRIPTIONS.delegate, BUILTIN_SUB_AGENTS).split('\n');
    // 差异恰四处：改两行 + 追加四行（段头、两行清单、段尾）。
    expect(after).toHaveLength(before.length + 4);
    // 追加段恰为清单段。
    expect(after.slice(before.length)).toEqual([
      OFFICIAL_SECTION_HEADER,
      formatSubAgentLine(BUILTIN_SUB_AGENT_SCOUT),
      formatSubAgentLine(BUILTIN_SUB_AGENT_GENERAL),
      OFFICIAL_SECTION_FOOTER,
    ]);
    // 其余行里恰有两行被改写（capability 规则行、agent 规则行），逐字节落位。
    const changedIndexes: number[] = [];
    for (let i = 0; i < before.length; i++) {
      if (before[i] !== after[i]) changedIndexes.push(i);
    }
    expect(changedIndexes).toHaveLength(2);
    const capabilityIdx = changedIndexes[0]!;
    const agentIdx = changedIndexes[1]!;
    expect(before[capabilityIdx]!).toContain('the referee holds no pen');
    expect(after[capabilityIdx]!).toContain("A named sub-agent's tools and tier come from its definition, not from 'capability'");
    expect(after[capabilityIdx]!).toContain("In plan mode or ask mode every sub-brain is pinned to 'read'");
    expect(before[agentIdx]!).toContain('brain library');
    expect(after[agentIdx]!).toContain("Official sub-agents are listed in the 'Named sub-agents' section at the end of this description");
    // 清单段恰两行条目（追加段里以「- 」开头的行＝兜底两条；静态 Rules 行
    // 也以「- 」开头，所以只数追加段）。
    expect(after.slice(before.length).filter(l => l.startsWith('- '))).toHaveLength(2);
  });

  it('同一生成描述经 Claude 装配路径逐字节落地（真实注册产物）', () => {
    expect(claudeDelegateDescription()).toBe(buildDelegateToolDescription(TOOL_DESCRIPTIONS.delegate, BUILTIN_SUB_AGENTS));
  });

  it('SA-C6-04：兜底清单下除兜底名外不含其它条目名，不含 referee / brain library', () => {
    const description = claudeDelegateDescription();
    expect(description).toContain('探查');
    expect(description).toContain('通用');
    expect(description).not.toContain('定方案');
    expect(description).not.toContain('跑腿');
    expect(description).not.toContain('referee');
    expect(description).not.toContain('brain library');
  });
});

// ---------------------------------------------------------------------------
// SA-C6-02 下发 N 条
// ---------------------------------------------------------------------------

describe('SA-C6-02 下发 N 条：清单段恰 N 行、顺序同下发、逐字节 formatSubAgentLine', () => {
  it('三条清单经 Claude 装配路径落地', () => {
    const roster: SubAgentDefinition[] = [
      ...BUILTIN_SUB_AGENTS,
      {
        id: 'ag-dccccccccc3', name: '定方案', description: '需求清楚后比较做法、拿定主意，给出别人照着做的结论',
        capability: 'read', tier: 'gatekeeper', tools: { mode: 'custom', names: ['read', 'grep', 'find', 'ls', 'bash'] },
        brief: 'b', source: 'delivered', enabled: true, layer: 'user', createdAt: 0,
      },
    ];
    const description = claudeDelegateDescription(roster);
    const lines = description.split('\n');
    const sectionStart = lines.indexOf(OFFICIAL_SECTION_HEADER);
    expect(sectionStart).toBeGreaterThan(0);
    const section = lines.slice(sectionStart);
    expect(section).toHaveLength(1 + roster.length + 1); // 段头 + N 行 + 段尾
    for (let i = 0; i < roster.length; i++) {
      expect(section[1 + i]).toBe(formatSubAgentLine(roster[i]!));
    }
    expect(section).toEqual([OFFICIAL_SECTION_HEADER, ...roster.map(formatSubAgentLine), OFFICIAL_SECTION_FOOTER]);
  });
});

// ---------------------------------------------------------------------------
// POO-614 review R3 签名覆盖字段性质：展示字段 ⊆ 签名字段
// ---------------------------------------------------------------------------

describe('POO-614 review R3：签名（official.ts）与描述行（catalog.ts）的字段耦合', () => {
  const baseDescription = buildDelegateToolDescription(TOOL_DESCRIPTIONS.delegate, BUILTIN_SUB_AGENTS);
  const baseSignature = officialSubAgentsSignature(BUILTIN_SUB_AGENTS);

  /** 基线深副本（内层 tools 一并复制，变异只替换、不在位改写）。 */
  function copyBase(): SubAgentDefinition[] {
    return BUILTIN_SUB_AGENTS.map(def => ({ ...def, tools: { ...def.tools } }));
  }

  /**
   * 签名所读字段逐个变异。displayReads＝formatSubAgentLine（经
   * buildDelegateToolDescription）也读该字段；id 只有签名读（超签：换键换
   * 缓存，展示不读）。
   */
  const mutations: Array<{ label: string; displayReads: boolean; mutate: (roster: SubAgentDefinition[]) => SubAgentDefinition[] }> = [
    { label: 'name', displayReads: true, mutate: r => [{ ...r[0]!, name: '改名' }, r[1]!] },
    { label: 'tier', displayReads: true, mutate: r => [{ ...r[0]!, tier: 'gatekeeper' }, r[1]!] },
    { label: 'tools', displayReads: true, mutate: r => [{ ...r[0]!, tools: { mode: 'all' } }, r[1]!] },
    { label: 'description', displayReads: true, mutate: r => [{ ...r[0]!, description: '换说明' }, r[1]!] },
    { label: '顺序（整表反转）', displayReads: true, mutate: r => [r[1]!, r[0]!] },
    { label: 'id（签名超签）', displayReads: false, mutate: r => [{ ...r[0]!, id: 'ag-dzzzzzzzz9' }, r[1]!] },
  ];

  it('控制组：零变异深副本 → 签名与描述都不变', () => {
    expect(officialSubAgentsSignature(copyBase())).toBe(baseSignature);
    expect(buildDelegateToolDescription(TOOL_DESCRIPTIONS.delegate, copyBase())).toBe(baseDescription);
  });

  it('逐字段变异：展示字段签名变 ⇔ 描述变；id 签名变而描述不变', () => {
    for (const m of mutations) {
      const roster = m.mutate(copyBase());
      const sigChanged = officialSubAgentsSignature(roster) !== baseSignature;
      const descChanged = buildDelegateToolDescription(TOOL_DESCRIPTIONS.delegate, roster) !== baseDescription;
      // 子集性质（承重方向）：描述变 ⇒ 签名必变——否则缓存键命中旧描述。
      if (descChanged) expect(sigChanged, `mutation ${m.label}: descChanged ⇒ sigChanged`).toBe(true);
      if (m.displayReads) {
        expect(sigChanged, `mutation ${m.label}: sig must change`).toBe(true);
        expect(descChanged, `mutation ${m.label}: desc must change`).toBe(true);
      } else {
        expect(sigChanged, `mutation ${m.label}: sig over-signs id`).toBe(true);
        expect(descChanged, `mutation ${m.label}: desc must not read id`).toBe(false);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// SA-C6-03 两通道字节相等
// ---------------------------------------------------------------------------

describe('SA-C6-03 两通道字节相等（真实装配路径产物）', () => {
  it('兜底清单：Claude 注册描述 === Pi mcp__session__delegate 描述', () => {
    expect(claudeDelegateDescription()).toBe(piDelegateDescription(makePiAgent()));
  });

  it('下发清单（写缓存，两通道活读同一文件）：逐字节相等', () => {
    writeOfficialSubAgentsCache(deliveredEntries());
    const claude = claudeDelegateDescription();
    const pi = piDelegateDescription(makePiAgent());
    expect(claude).toBe(pi);
    // 下发清单生效：清单段是官方两条，不再有兜底名。
    expect(claude).toContain('- 定方案 — strong model · read-only plus shell — 需求清楚后比较做法、拿定主意，给出别人照着做的结论');
    expect(claude).toContain('- 跑腿 — fast model · read-only — 找事实：东西在哪、有没有、原文是什么，带出处');
    expect(claude).not.toContain('- 探查 —');
    expect(claude).not.toContain('- 通用 —');
  });
});

// ---------------------------------------------------------------------------
// POO-614 review R2 按需模式相等保障
// ---------------------------------------------------------------------------

describe('POO-614 review R2：按需补充清单不含 delegate 键', () => {
  it('ON_DEMAND_PI_TOOL_DESCRIPTION_SUPPLEMENTS 的键集不含 delegate', () => {
    // SA-C6-03 的相等用例把 isOnDemandContextActive 钉死为假；若将来有人在
    // 这里给 delegate 加按需补充段，按需态的 Pi 代理描述会多出一段而 Claude
    // 侧没有——两通道字节相等在真实按需会话里被破坏而既有用例不红。
    expect(Object.keys(ON_DEMAND_PI_TOOL_DESCRIPTION_SUPPLEMENTS)).not.toContain('delegate');
  });
});

// ---------------------------------------------------------------------------
// SA-C6-05 缓存键
// ---------------------------------------------------------------------------

describe('SA-C6-05 缓存键：清单变→键变；不变→同键；未武装→不随清单变', () => {
  function keyWithSig(officialSubAgentsKey: string, allowDelegate = true): string {
    return sessionScopedToolsCacheKey({
      sessionId: 'sa-roster-claude',
      sessionPath: `${WS}/sessions/sa-roster-claude`,
      allowRequestUserInput: false, allowRenderUi: false, allowGenerateApp: false,
      allowGoalUpdate: false, allowProjectContext: false, allowFeishuConnectorTools: false,
      allowDingtalkConnectorTools: false, allowWecomConnectorTools: false,
      projectFilesWritable: true, allowFileEditAt: false, allowProjectAutomations: false,
      allowHostTools: false, allowDelegate, allowChatFileSend: false,
      allowPlanModeRequest: false, allowPoloCapabilities: false,
      allowMemoryTools: false, renderUiCatalogKey: '', officialSubAgentsKey,
    });
  }

  it('模板末段恰为 ::sa-<签名>；清单任一字段变→键变；清单不变→键不变', () => {
    const fallbackSig = officialSubAgentsSignature(BUILTIN_SUB_AGENTS);
    const key = keyWithSig(fallbackSig);
    expect(key.endsWith(`::sa-${fallbackSig}`)).toBe(true);
    expect(key.lastIndexOf('::sa-')).toBe(key.length - '::sa-'.length - fallbackSig.length);
    // 清单不变（副本）→ 同签名 → 同键。
    expect(keyWithSig(officialSubAgentsSignature([...BUILTIN_SUB_AGENTS]))).toBe(key);
    // name/tier/tools/description 任一变化 → 新签名 → 新键。
    const renamed = [{ ...BUILTIN_SUB_AGENTS[0]!, name: '改名' }, BUILTIN_SUB_AGENTS[1]!];
    const retiered = [{ ...BUILTIN_SUB_AGENTS[0]!, tier: 'gatekeeper' as const }, BUILTIN_SUB_AGENTS[1]!];
    expect(officialSubAgentsSignature(retiered)).not.toBe(fallbackSig); // tier 字段入签
    expect(keyWithSig(officialSubAgentsSignature(renamed))).not.toBe(key);
    expect(keyWithSig(officialSubAgentsSignature([{ ...BUILTIN_SUB_AGENTS[0]!, tools: { mode: 'all' } }, BUILTIN_SUB_AGENTS[1]!]))).not.toBe(key);
    expect(keyWithSig(officialSubAgentsSignature([{ ...BUILTIN_SUB_AGENTS[0]!, description: '换说明' }, BUILTIN_SUB_AGENTS[1]!]))).not.toBe(key);
    expect(keyWithSig(officialSubAgentsSignature([BUILTIN_SUB_AGENTS[1]!, BUILTIN_SUB_AGENTS[0]!]))).not.toBe(key);
  });

  it('武装态真重建/真命中：清单变→新工具面（描述带新名）；不变→缓存命中（handler 引用同一）', () => {
    const s1 = getSessionScopedTools('sa-roster-claude', WS, 'sa-roster-ws', undefined, undefined, { allowDelegate: true });
    const p1 = registeredTools(s1)['delegate']!;
    const s2 = getSessionScopedTools('sa-roster-claude', WS, 'sa-roster-ws', undefined, undefined, { allowDelegate: true });
    const p2 = registeredTools(s2)['delegate']!;
    expect(p2.handler).toBe(p1.handler); // 同键 → 复用缓存工具面
    // 改写缓存（活读）→ 新签名 → 新键 → 重建，描述已是新清单。
    writeOfficialSubAgentsCache(deliveredEntries());
    const s3 = getSessionScopedTools('sa-roster-claude', WS, 'sa-roster-ws', undefined, undefined, { allowDelegate: true });
    const p3 = registeredTools(s3)['delegate']!;
    expect(p3.handler).not.toBe(p1.handler);
    expect(p3.description).toContain('- 定方案 — strong model · read-only plus shell');
    expect(p3.description).not.toContain('- 探查 —');
  });

  it('allowDelegate 假：键不随清单变（不同清单覆盖两次构建仍复用同一缓存工具面）', () => {
    const rosterB: SubAgentDefinition[] = [{ ...BUILTIN_SUB_AGENTS[0]!, name: '改名' }, BUILTIN_SUB_AGENTS[1]!];
    const u1 = getSessionScopedTools('sa-roster-unarmed', WS, 'sa-roster-ws', undefined, undefined, { allowDelegate: false, officialSubAgents: BUILTIN_SUB_AGENTS });
    const u2 = getSessionScopedTools('sa-roster-unarmed', WS, 'sa-roster-ws', undefined, undefined, { allowDelegate: false, officialSubAgents: rosterB });
    expect(registeredTools(u1)['delegate']).toBeUndefined();
    expect(registeredTools(u2)['delegate']).toBeUndefined();
    const cv1 = registeredTools(u1)['call_llm']!;
    const cv2 = registeredTools(u2)['call_llm']!;
    expect(cv2.handler).toBe(cv1.handler); // 未武装：清单变化不触发无谓重建
  });
});

// ---------------------------------------------------------------------------
// POO-614 review R4 缓存键前缀金样（改前字面量进仓）
// ---------------------------------------------------------------------------

/** POO-614 review R4 金样：改前（无 ::sa- 段）缓存键字面量，逐字节录自基线探针输出。
 * POO-667 C0：模板按卡在 ::pmr- 与 ::cat- 之间追加 ::cap-<0|1> 段（13 个能力
 * 工具的每回合门入键）——金样随之更新；除此之外任何段名/顺序/分隔漂移仍断。
 * POO-260 U-C6：同一区间再追加 ::mem-<0|1> 段（memory_search 的每回合门入键），
 * 金样同录两段；段序 ::pmr- → ::cap- → ::mem- → ::cat-。 */
const BEFORE_CACHE_KEY_LITERAL = 'sa-sample-session::/tmp/sa-ws/sessions/sa-sample-session::rui-0::gui-1::gap-0::goal-0::pctx-0::cntf-0::cntdk-0::cntw-0::pfw-1::fea-0::pa-0::host-0::dlg-1::cfs-0::pmr-0::cap-0::mem-0::cat-stat-card,table';

describe('POO-614 review R4：现缓存键＝改前键字面量 + ::sa-<签名>', () => {
  it('同字段键恰为金样前缀接 ::sa- 段；模板任何无意识改动（段名/顺序/分隔）都断', () => {
    const sig = officialSubAgentsSignature(BUILTIN_SUB_AGENTS);
    const key = sessionScopedToolsCacheKey({
      sessionId: 'sa-sample-session',
      sessionPath: '/tmp/sa-ws/sessions/sa-sample-session',
      allowRequestUserInput: false, allowRenderUi: true, allowGenerateApp: false,
      allowGoalUpdate: false, allowProjectContext: false, allowFeishuConnectorTools: false,
      allowDingtalkConnectorTools: false, allowWecomConnectorTools: false,
      projectFilesWritable: true, allowFileEditAt: false, allowProjectAutomations: false,
      allowHostTools: false, allowDelegate: true, allowChatFileSend: false,
      allowPlanModeRequest: false, allowPoloCapabilities: false,
      allowMemoryTools: false,
      renderUiCatalogKey: 'stat-card,table', officialSubAgentsKey: sig,
    });
    expect(key).toBe(`${BEFORE_CACHE_KEY_LITERAL}::sa-${sig}`);
  });
});

// ---------------------------------------------------------------------------
// SA-C6-06 Pi 漂移
// ---------------------------------------------------------------------------

describe('SA-C6-06 Pi 漂移：会话中改写官方缓存，下次 sync 重发且描述已新；不变不重发', () => {
  function registrationMessages(sent: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
    return sent.filter(m => m.type === 'register_tools' && m.scope === 'session');
  }

  function registeredDescription(msg: Record<string, unknown>): string {
    const def = (msg.tools as Array<{ name: string; description: string }>).find(d => d.name === 'mcp__session__delegate');
    expect(def).toBeDefined();
    return def!.description;
  }

  it('改写缓存 → 恰一次重发；再 sync（清单不变）→ 不重发', () => {
    const agent = makePiAgent();
    (agent as unknown as { subprocess: unknown }).subprocess = {} as never;
    const sent: Array<Record<string, unknown>> = [];
    (agent as unknown as { send: (cmd: unknown) => void }).send = (cmd: unknown) => { sent.push(cmd as Record<string, unknown>); };
    // 基线登记（兜底清单）。
    (agent as unknown as { sendSessionToolRegistration: () => void }).sendSessionToolRegistration();
    const baseline = registrationMessages(sent);
    expect(baseline).toHaveLength(1);
    expect(registeredDescription(baseline[0]!)).toContain('- 探查 — fast model · read-only');
    // 清单不变 → sync 早退，不重发。
    (agent as unknown as { syncSessionToolRegistration: () => void }).syncSessionToolRegistration();
    expect(registrationMessages(sent)).toHaveLength(1);
    // 会话进行中改写官方缓存文件 → 漂移 → 恰一次重发，描述已是新清单。
    writeOfficialSubAgentsCache(deliveredEntries());
    (agent as unknown as { syncSessionToolRegistration: () => void }).syncSessionToolRegistration();
    const after = registrationMessages(sent);
    expect(after).toHaveLength(2);
    const newDescription = registeredDescription(after[1]!);
    expect(newDescription).toContain('- 定方案 — strong model · read-only plus shell');
    expect(newDescription).not.toContain('- 探查 —');
    // 清单又不变 → 不重发。
    (agent as unknown as { syncSessionToolRegistration: () => void }).syncSessionToolRegistration();
    expect(registrationMessages(sent)).toHaveLength(2);
  });

  it('未武装（allowDelegate 假）↔ 未武装：清单变化不触发重发', () => {
    const config = createMockBackendConfig({
      provider: 'pi' as never,
      model: '',
      isHeadless: true,
      workspace: createMockWorkspace({ rootPath: '/tmp/poo614-desc-roster-pi' }),
    });
    const agent = new PiAgent(config) as PiAgentType;
    (agent as unknown as { subprocess: unknown }).subprocess = {} as never;
    const sent: Array<Record<string, unknown>> = [];
    (agent as unknown as { send: (cmd: unknown) => void }).send = (cmd: unknown) => { sent.push(cmd as Record<string, unknown>); };
    (agent as unknown as { sendSessionToolRegistration: () => void }).sendSessionToolRegistration();
    writeOfficialSubAgentsCache(deliveredEntries());
    (agent as unknown as { syncSessionToolRegistration: () => void }).syncSessionToolRegistration();
    expect(registrationMessages(sent)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// SA-C6-09 批量提醒
// ---------------------------------------------------------------------------

describe('SA-C6-09 批量提醒无 budget-gate 残句', () => {
  it('出场① 文案不含 (the per-turn budget gate may refuse)', () => {
    expect(BATCH_DELEGATE_NUDGE_TEXT).not.toContain('budget gate');
    expect(BATCH_DELEGATE_NUDGE_TEXT).toContain('dispatch the missing ones or do them yourself');
  });
});

// 兜底名守卫：确保沙箱内确实回落（防上游把兜底改没时本文件静默失真）。
describe('fixture 守卫', () => {
  it('兜底两条名与官方清单测试同源', () => {
    expect(BUILTIN_SUB_AGENTS.map(d => d.name)).toEqual(['探查', '通用']);
    expect(existsSync(getOfficialSubAgentsCachePath())).toBe(false);
  });
});

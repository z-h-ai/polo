/**
 * POO-558 脑库（POO-554 线卡 C）— 两层文件存储测试
 *
 * 覆盖 Plan §6「存储」清单：POLO_AI_CONFIG_DIR 临时目录 / 往返 / 损坏当空
 * / 戳不符当不存在 / 原子写 / projectId 路径逃逸拒，外加去重 / 墓碑 /
 * 保留名 / 同层重名的落盘裁决与两层隔离。引擎纯函数测试见
 * brain-library-engine.test.ts。
 *
 * 卡 C 审查回归：不可变读缓存（写失败不留幻影、listAgents 副本）、写拒
 * 不可用档（v≠1/戳不符原文件不动）、损坏改名保全、墓碑+行级损坏保全、
 * 读侧枚举校验、沉淀名清洗、写侧严格校验、个人层目录 0o700。
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import type { AccountId, ProductSpaceId } from '../../product-spaces/index.ts';
import type { SubAgentScopeStamp } from '../delegate/library/types.ts';

/**
 * 环境闭包（同 connectors/__tests__/storage.test.ts 纪律）：store 按**调用
 * 时**的 POLO_AI_CONFIG_DIR 解析个人层目录，沙箱先建好、env 先改再导入。
 */
const sandboxConfigDir = mkdtempSync(join(tmpdir(), 'polo-brain-library-store-'));
const previousConfigDir = process.env.POLO_AI_CONFIG_DIR;
process.env.POLO_AI_CONFIG_DIR = sandboxConfigDir;

const {
  BRAIN_LIBRARY_PROJECT_ID_PATTERN,
  deleteAgent,
  listAgents,
  personalLibraryFilePath,
  personalLibraryScopeKey,
  projectLibraryFilePath,
  projectLibraryStoreRoot,
  saveDeposit,
} = await import('../delegate/library/store.ts');
const { createProductSpaceContextKey } = await import('../../product-spaces/index.ts');
const { PROJECT_SKILL_PROJECT_ID_PATTERN } = await import('../../protocol/project-skills.ts');
const { SUB_AGENT_DEPOSIT_ID_PREFIX } = await import('../delegate/library/types.ts');
const { makeLibraryBucketKey } = await import('../delegate/library/engine.ts');
const { isSubAgentVisible } = await import('../delegate/library/normalize.ts');

const SCOPE: SubAgentScopeStamp = { accountId: 'acc-1', productSpaceId: 'ps-1', workspaceId: 'ws-1' };
const OTHER_WS_SCOPE: SubAgentScopeStamp = { accountId: 'acc-1', productSpaceId: 'ps-1', workspaceId: 'ws-2' };
const OTHER_ACC_SCOPE: SubAgentScopeStamp = { accountId: 'acc-2', productSpaceId: 'ps-1', workspaceId: 'ws-1' };
const PRJ_ID = 'prj_123e4567-e89b-12d3-a456-426614174000';
const PROJECT_SCOPE: SubAgentScopeStamp = { ...SCOPE, projectId: PRJ_ID };
const TITLE = '核对第3章引用';
const KEY = makeLibraryBucketKey(TITLE, 'read', 'runner')!;

const BATCH_EVIDENCE = {
  trigger: 'batch' as const,
  completedCount: 5,
  windowDays: 0,
  batchTotal: 5,
  sampleTitles: [TITLE],
  sampleDelegateIds: ['d1', 'd2', 'd3', 'd4', 'd5'],
};

function depositInput(overrides: Record<string, unknown> = {}) {
  return {
    layer: 'personal' as const,
    scope: SCOPE,
    title: TITLE,
    capability: 'read' as const,
    tier: 'runner' as const,
    evidence: BATCH_EVIDENCE,
    now: 1_000,
    ...overrides,
  };
}

beforeAll(() => {
  mkdirSync(sandboxConfigDir, { recursive: true, mode: 0o700 });
});

afterAll(() => {
  if (previousConfigDir === undefined) delete process.env.POLO_AI_CONFIG_DIR;
  else process.env.POLO_AI_CONFIG_DIR = previousConfigDir;
  rmSync(sandboxConfigDir, { recursive: true, force: true });
});

describe('路径形状与 projectId 路径守卫', () => {
  it('BRAIN_LIBRARY_PROJECT_ID_PATTERN 与 protocol 的 PROJECT_SKILL_PROJECT_ID_PATTERN 同值（防漂移钉）', () => {
    expect(BRAIN_LIBRARY_PROJECT_ID_PATTERN.source).toBe(PROJECT_SKILL_PROJECT_ID_PATTERN.source);
  });

  it('个人层路径 = <configDir>/brain-library/personal/<sha256(scopeKey)>.json，确定性且按 scope 隔离', () => {
    const expectedScopeKey = `${createProductSpaceContextKey('acc-1' as AccountId, 'ps-1' as ProductSpaceId)}::ws-1`;
    expect(personalLibraryScopeKey(SCOPE)).toBe(expectedScopeKey);
    const expectedPath = join(sandboxConfigDir, 'brain-library', 'personal', `${new Bun.CryptoHasher('sha256').update(expectedScopeKey).digest('hex')}.json`);
    expect(personalLibraryFilePath(SCOPE)).toBe(expectedPath);
    // 确定性：同 scope 同路径；不同 workspaceId 不同路径。
    expect(personalLibraryFilePath(SCOPE)).toBe(personalLibraryFilePath(SCOPE));
    expect(personalLibraryFilePath(SCOPE)).not.toBe(personalLibraryFilePath(OTHER_WS_SCOPE));
  });

  it('项目层路径 = {workspaceRoot}/project-sessions/{projectId}/brain-library.json（合法 prj_ UUID）', () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'polo-brain-library-ws-'));
    try {
      const expected = join(workspaceRoot, 'project-sessions', PRJ_ID, 'brain-library.json');
      expect(projectLibraryFilePath(workspaceRoot, PRJ_ID)).toBe(expected);
      expect(projectLibraryStoreRoot(workspaceRoot, PRJ_ID)).toBe(join(workspaceRoot, 'project-sessions', PRJ_ID));
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it('projectId 路径逃逸拒：非 prj_ UUID 模式 / 相对路径穿越一律抛错', () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'polo-brain-library-ws-'));
    try {
      expect(() => projectLibraryFilePath(workspaceRoot, 'not-a-project-id')).toThrow();
      expect(() => projectLibraryFilePath(workspaceRoot, '../escape')).toThrow();
      expect(() => projectLibraryFilePath(workspaceRoot, `${PRJ_ID}/../..`)).toThrow();
      expect(() => projectLibraryFilePath(workspaceRoot, '')).toThrow();
      // 存储操作走同一守卫。
      expect(() => saveDeposit(depositInput({ layer: 'project', scope: { ...SCOPE, projectId: '../escape' }, workspaceRoot }))).toThrow();
      expect(() => listAgents('project', { ...SCOPE, projectId: '../escape' }, workspaceRoot)).toThrow();
      expect(() => deleteAgent({ layer: 'project', scope: { ...SCOPE, projectId: '../escape' }, workspaceRoot, id: 'dep_x' })).toThrow();
      // workspaceRoot 缺失（调用方 bug）同样拒。
      expect(() => saveDeposit(depositInput({ layer: 'project', scope: PROJECT_SCOPE }))).toThrow();
      // 逃逸尝试不落任何文件。
      expect(existsSync(join(workspaceRoot, 'project-sessions'))).toBe(false);
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it('scope 戳不可信（缺 accountId/productSpaceId/workspaceId）→ 拒', () => {
    expect(() => listAgents('personal', { accountId: '', productSpaceId: 'ps', workspaceId: 'ws' })).toThrow();
    expect(() => listAgents('personal', { accountId: 'a', productSpaceId: '', workspaceId: 'ws' })).toThrow();
    expect(() => listAgents('personal', { accountId: 'a', productSpaceId: 'p', workspaceId: '' })).toThrow();
  });
});

describe('个人层：往返 / 写入裁决 / 墓碑', () => {
  it('读不落盘：缺文件读作 []，不创建目录与文件', () => {
    expect(listAgents('personal', OTHER_WS_SCOPE)).toEqual([]);
    expect(existsSync(join(sandboxConfigDir, 'brain-library'))).toBe(false);
  });

  it('沉淀创建 → 往返读回；文件 0o600；revision/updatedAt/evidence.at 冻结', () => {
    const outcome = saveDeposit(depositInput());
    expect(outcome.status).toBe('created');
    if (outcome.status !== 'created') return;
    const agent = outcome.agent;
    expect(agent.id.startsWith(SUB_AGENT_DEPOSIT_ID_PREFIX)).toBe(true);
    expect(agent.id.length).toBe(SUB_AGENT_DEPOSIT_ID_PREFIX.length + 10);
    expect(agent.name).toBe(TITLE); // 自动命名 = 原始标题
    expect(agent.capability).toBe('read');
    expect(agent.tier).toBe('runner');
    expect(agent.layer).toBe('personal');
    expect(agent.createdAt).toBe(1_000);
    expect(agent.key).toBe(KEY);
    expect(agent.evidence!.at).toBe(1_000);
    expect(agent.evidence!.completedCount).toBe(5);
    expect(agent.brief).toContain(TITLE);

    const filePath = personalLibraryFilePath(SCOPE);
    expect(existsSync(filePath)).toBe(true);
    expect(statSync(filePath).mode & 0o777).toBe(0o600);
    const raw = JSON.parse(readFileSync(filePath, 'utf8'));
    expect(raw.v).toBe(1);
    expect(raw.layer).toBe('personal');
    expect(raw.scope).toEqual(SCOPE);
    expect(raw.revision).toBe(1);
    expect(raw.updatedAt).toBe(1_000);
    expect(raw.agents).toHaveLength(1);
    expect(raw.dismissed).toEqual([]);

    expect(listAgents('personal', SCOPE)).toEqual([agent]);
  });

  it('同键去重：同键再沉淀 skipped duplicate-key，不追加不改 revision', () => {
    const outcome = saveDeposit(depositInput({ now: 2_000 }));
    expect(outcome).toEqual({ status: 'skipped', reason: 'duplicate-key' });
    const raw = JSON.parse(readFileSync(personalLibraryFilePath(SCOPE), 'utf8'));
    expect(raw.agents).toHaveLength(1);
    expect(raw.revision).toBe(1);
    expect(listAgents('personal', SCOPE)).toHaveLength(1);
  });

  it('保留名：标题撞内置保留名 → skipped reserved-name，不落盘', () => {
    const outcome = saveDeposit(depositInput({ title: '探查', capability: 'bash' }));
    expect(outcome).toEqual({ status: 'skipped', reason: 'reserved-name' });
    expect(listAgents('personal', SCOPE)).toHaveLength(1);
  });

  it('同层重名：键不同但名字相同 → skipped duplicate-name；跨层同名不冲突', () => {
    // 先沉淀「整理笔记」read。
    expect(saveDeposit(depositInput({ title: '整理笔记' })).status).toBe('created');
    // capability 不同 → 键不同，但同层名字撞 → duplicate-name。
    const outcome = saveDeposit(depositInput({ title: '整理笔记', capability: 'bash' }));
    expect(outcome).toEqual({ status: 'skipped', reason: 'duplicate-name' });
    // 项目层没有这条 → 独立成功（两层文件独立）。
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'polo-brain-library-ws-'));
    try {
      const projectOutcome = saveDeposit(depositInput({ layer: 'project', scope: PROJECT_SCOPE, title: '整理笔记', workspaceRoot }));
      expect(projectOutcome.status).toBe('created');
      expect(listAgents('project', PROJECT_SCOPE, workspaceRoot)).toHaveLength(1);
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it('删除写墓碑：条目移除、键进 dismissed、同键不再沉淀；再删 → not-found（自建数据，可 -t 单跑）', () => {
    // 卡 C 审查（P3）：本用例自建独立 scope 的数据，不依赖前面用例的沉淀。
    const scope = { accountId: 'acc-d', productSpaceId: 'ps-d', workspaceId: 'ws-d' };
    expect(saveDeposit(depositInput({ scope, title: '任务甲' })).status).toBe('created');
    expect(saveDeposit(depositInput({ scope, title: '任务乙', capability: 'bash' })).status).toBe('created');
    const before = listAgents('personal', scope);
    expect(before).toHaveLength(2);
    const target = before[0]!;
    expect(target.key).toBeTruthy(); // 沉淀行恒带 key
    const outcome = deleteAgent({ layer: 'personal', scope, id: target.id });
    expect(outcome).toEqual({ status: 'deleted', dismissedKey: target.key! });
    expect(listAgents('personal', scope)).toHaveLength(1);
    const raw = JSON.parse(readFileSync(personalLibraryFilePath(scope), 'utf8'));
    expect(raw.agents).toHaveLength(1);
    expect(raw.dismissed).toEqual([target.key]);
    // 墓碑同键不再沉淀（「删除后同任务不重新入库」）。
    expect(saveDeposit(depositInput({ scope, title: target.name, capability: target.capability })))
      .toEqual({ status: 'skipped', reason: 'dismissed' });
    // 未知 id / 缺文件 → not-found（数据态，不是错误）。
    expect(deleteAgent({ layer: 'personal', scope, id: 'dep_missing00' })).toEqual({ status: 'not-found' });
    expect(deleteAgent({ layer: 'personal', scope: OTHER_ACC_SCOPE, id: target.id })).toEqual({ status: 'not-found' });
  });

  it('不同 scope 各自独立文件，互不可见', () => {
    expect(saveDeposit(depositInput({ scope: OTHER_WS_SCOPE, title: '别的任务' })).status).toBe('created');
    expect(listAgents('personal', OTHER_WS_SCOPE)).toHaveLength(1);
    expect(listAgents('personal', SCOPE)).toHaveLength(2); // ws-1 的两条（核对第3章引用/整理笔记）不动
    expect(personalLibraryFilePath(SCOPE)).not.toBe(personalLibraryFilePath(OTHER_WS_SCOPE));
  });
});

describe('损坏 / 版本不符 / 戳不符 → 当不存在（不抛不删）', () => {
  it('损坏 JSON 读作 []，文件保留；再沉淀按空文件重建', () => {
    const scope = { accountId: 'acc-c', productSpaceId: 'ps-c', workspaceId: 'ws-c' };
    const filePath = personalLibraryFilePath(scope);
    mkdirSync(join(filePath, '..'), { recursive: true });
    writeFileSync(filePath, '{corrupt json!!', 'utf8');
    expect(listAgents('personal', scope)).toEqual([]);
    expect(existsSync(filePath)).toBe(true); // 不删
    expect(statSync(filePath).size).toBeGreaterThan(0);
    // 沉淀把坏文件当不存在，正常创建。
    expect(saveDeposit(depositInput({ scope })).status).toBe('created');
    expect(listAgents('personal', scope)).toHaveLength(1);
    expect(JSON.parse(readFileSync(filePath, 'utf8')).v).toBe(1);
  });

  it('v≠1 当不存在', () => {
    const scope = { accountId: 'acc-v', productSpaceId: 'ps-v', workspaceId: 'ws-v' };
    const filePath = personalLibraryFilePath(scope);
    mkdirSync(join(filePath, '..'), { recursive: true });
    writeFileSync(filePath, JSON.stringify({ v: 2, layer: 'personal', scope, revision: 3, updatedAt: 1, agents: [], dismissed: [] }), 'utf8');
    expect(listAgents('personal', scope)).toEqual([]);
    expect(existsSync(filePath)).toBe(true);
  });

  it('scope 戳不符当不存在：别的账号读这账号的文件读作空，文件不动', () => {
    const scope = { accountId: 'acc-s', productSpaceId: 'ps-s', workspaceId: 'ws-s' };
    expect(saveDeposit(depositInput({ scope })).status).toBe('created');
    const filePath = personalLibraryFilePath(scope);
    const before = readFileSync(filePath, 'utf8');
    // 同路径派生自 scopeKey，跨账号必然是另一个路径——直接用「文件存在但
    // 期望戳不同」的读法：以 acc-x 的 scope 去读它自己的（不存在的）文件
    // 之外，再手造一个「文件内容戳与期望不符」的场景：改写文件内 scope。
    const forged = JSON.parse(before);
    forged.scope.accountId = 'acc-其他账号';
    writeFileSync(filePath, JSON.stringify(forged, null, 2), 'utf8');
    expect(listAgents('personal', scope)).toEqual([]); // 戳不符 → 当不存在
    expect(existsSync(filePath)).toBe(true); // 不抛不删
    // 项目层同姿态：projectId 戳不符当不存在。
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'polo-brain-library-ws-'));
    try {
      expect(saveDeposit(depositInput({ layer: 'project', scope: PROJECT_SCOPE, workspaceRoot })).status).toBe('created');
      const projectFile = projectLibraryFilePath(workspaceRoot, PRJ_ID);
      const forgedProject = JSON.parse(readFileSync(projectFile, 'utf8'));
      forgedProject.scope.projectId = 'prj_ffffffff-ffff-ffff-ffff-ffffffffffff';
      writeFileSync(projectFile, JSON.stringify(forgedProject, null, 2), 'utf8');
      expect(listAgents('project', PROJECT_SCOPE, workspaceRoot)).toEqual([]);
      expect(existsSync(projectFile)).toBe(true);
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it('行级宽容：坏形状的条目行丢弃，其余行保留', () => {
    const scope = { accountId: 'acc-r', productSpaceId: 'ps-r', workspaceId: 'ws-r' };
    expect(saveDeposit(depositInput({ scope })).status).toBe('created');
    const filePath = personalLibraryFilePath(scope);
    const raw = JSON.parse(readFileSync(filePath, 'utf8'));
    raw.agents.push({ id: 'dep_badrow00', garbage: true });
    writeFileSync(filePath, JSON.stringify(raw, null, 2), 'utf8');
    const agents = listAgents('personal', scope);
    expect(agents).toHaveLength(1);
    expect(agents[0]!.id).not.toBe('dep_badrow00');
  });

  it('POO-608（SA-C1-14）：v1 旧行读入标 source=deposit、key 不必填、tools 由 capability 展开；读不写字节', () => {
    const scope = { accountId: 'acc-v1old', productSpaceId: 'ps-v1old', workspaceId: 'ws-v1old' };
    const filePath = personalLibraryFilePath(scope);
    mkdirSync(join(filePath, '..'), { recursive: true });
    // 旧 v1 行：无 key、无 description/tools/source/enabled（新形状字段全缺）。
    const original = `${JSON.stringify({
      v: 1,
      layer: 'personal',
      scope,
      revision: 2,
      updatedAt: 1,
      agents: [
        {
          id: 'dep_abcdef1234',
          name: '核对第3章引用',
          capability: 'bash',
          tier: 'runner',
          brief: 'Sub-agent distilled from repeated completed delegations ("核对第3章引用").',
          layer: 'personal',
          createdAt: 1,
        },
      ],
      dismissed: [],
    }, null, 2)}\n`;
    writeFileSync(filePath, original, 'utf8');
    const agents = listAgents('personal', scope);
    expect(agents).toHaveLength(1);
    const row = agents[0]!;
    expect(row.id).toBe('dep_abcdef1234');
    expect(row.source).toBe('deposit');
    expect(row.layer).toBe('personal'); // layer 保持 personal/project
    expect(row.key).toBeUndefined(); // key 不再必填
    expect(isSubAgentVisible(row)).toBe(false); // 旧行不可见（不显示不可引用）
    expect(row.tools).toEqual({ mode: 'custom', names: ['read', 'grep', 'find', 'ls', 'edit', 'write', 'bash'] }); // 由 capability 展开
    // 读是纯读：文件字节不变。
    expect(readFileSync(filePath, 'utf8')).toBe(original);
    // 对比：read 档旧行展开为四读。
    const scopeRead = { accountId: 'acc-v1old2', productSpaceId: 'ps-v1old2', workspaceId: 'ws-v1old2' };
    const filePathRead = personalLibraryFilePath(scopeRead);
    writeFileSync(filePathRead, original.replace('acc-v1old', 'acc-v1old2').replace('ps-v1old', 'ps-v1old2').replace('ws-v1old', 'ws-v1old2').replace('"capability": "bash"', '"capability": "read"'), 'utf8');
    expect(listAgents('personal', scopeRead)[0]!.tools)
      .toEqual({ mode: 'custom', names: ['read', 'grep', 'find', 'ls'] });
    // R4（审查）：写入后的文件里不出现 tools/source 键——v1 落盘剥离新形状
    // 键（读侧 parseAgentRow 已重新派生），内存派生值不因写回被钉进文件；
    // 新旧行都保持旧格式。
    const saved = saveDeposit(depositInput({ scope, title: '整理会议纪要' }));
    expect(saved.status).toBe('created');
    const onDisk = JSON.parse(readFileSync(filePath, 'utf8')) as { agents: Array<Record<string, unknown>> };
    expect(onDisk.agents).toHaveLength(2);
    for (const row of onDisk.agents) {
      expect(Object.keys(row)).not.toContain('tools');
      expect(Object.keys(row)).not.toContain('source');
    }
  });

  it('卡 C 审查（P2-a）：v≠1 档写入抛错拒绝（不静默覆盖），原文件字节不动；读侧仍当不存在', () => {
    const scope = { accountId: 'acc-v2', productSpaceId: 'ps-v2', workspaceId: 'ws-v2' };
    const filePath = personalLibraryFilePath(scope);
    mkdirSync(join(filePath, '..'), { recursive: true });
    const original = JSON.stringify({ v: 2, layer: 'personal', scope, revision: 3, updatedAt: 1, agents: [], dismissed: ['某墓碑'] });
    writeFileSync(filePath, original, 'utf8');
    expect(() => saveDeposit(depositInput({ scope }))).toThrow();
    expect(() => deleteAgent({ layer: 'personal', scope, id: 'dep_x' })).toThrow();
    expect(readFileSync(filePath, 'utf8')).toBe(original); // 原文件一个字节都没动
    expect(listAgents('personal', scope)).toEqual([]); // 读侧仍当不存在
  });

  it('卡 C 审查（P2-a）：戳不符档写入同样抛错拒绝，原文件不动', () => {
    const scope = { accountId: 'acc-forged', productSpaceId: 'ps-forged', workspaceId: 'ws-forged' };
    const filePath = personalLibraryFilePath(scope);
    mkdirSync(join(filePath, '..'), { recursive: true });
    const forged = {
      v: 1,
      layer: 'personal',
      scope: { ...scope, accountId: 'acc-别人' },
      revision: 1,
      updatedAt: 1,
      agents: [],
      dismissed: [],
    };
    const original = JSON.stringify(forged, null, 2);
    writeFileSync(filePath, original, 'utf8');
    expect(() => saveDeposit(depositInput({ scope }))).toThrow();
    expect(() => deleteAgent({ layer: 'personal', scope, id: 'dep_x' })).toThrow();
    expect(readFileSync(filePath, 'utf8')).toBe(original);
    expect(listAgents('personal', scope)).toEqual([]);
  });

  it('卡 C 审查（P2-a）：损坏 JSON 写前改名 <原名>.corrupt-<ts> 保全原档，再按空档重建', () => {
    const scope = { accountId: 'acc-corrupt', productSpaceId: 'ps-corrupt', workspaceId: 'ws-corrupt' };
    const filePath = personalLibraryFilePath(scope);
    const dir = join(filePath, '..');
    mkdirSync(dir, { recursive: true });
    const corrupt = '{"v":1,"layer":"personal",TRUNCATED!!';
    writeFileSync(filePath, corrupt, 'utf8');
    expect(saveDeposit(depositInput({ scope, title: '重建任务' })).status).toBe('created');
    const backups = readdirSync(dir).filter(name => name.startsWith(`${basename(filePath)}.corrupt-`));
    expect(backups).toHaveLength(1);
    expect(backups[0]).toMatch(/\.corrupt-\d+$/);
    expect(readFileSync(join(dir, backups[0]!), 'utf8')).toBe(corrupt); // 原档保全（可取证）
    // 主路径按空档重建。
    expect(JSON.parse(readFileSync(filePath, 'utf8')).agents).toHaveLength(1);
    expect(listAgents('personal', scope)).toHaveLength(1);
  });

  it('卡 C 审查（P2-a）：墓碑+行级损坏——坏墓碑条目降级、好墓碑在重建后保全（同键不复活）', () => {
    const scope = { accountId: 'acc-tomb', productSpaceId: 'ps-tomb', workspaceId: 'ws-tomb' };
    const filePath = personalLibraryFilePath(scope);
    mkdirSync(join(filePath, '..'), { recursive: true });
    const forged = {
      v: 1,
      layer: 'personal',
      scope,
      revision: 4,
      updatedAt: 100,
      agents: [{ id: 'dep_badrow00', garbage: true }], // 坏条目行
      dismissed: ['好墓碑|read|runner', 42, '', null], // 好墓碑 + 坏墓碑条目混排
    };
    writeFileSync(filePath, JSON.stringify(forged, null, 2), 'utf8');
    expect(listAgents('personal', scope)).toEqual([]); // 坏行降级，不整档判死
    expect(saveDeposit(depositInput({ scope, title: '核对第3章引用', now: 5_000 })).status).toBe('created');
    const raw = JSON.parse(readFileSync(filePath, 'utf8'));
    expect(raw.dismissed).toEqual(['好墓碑|read|runner']); // 坏墓碑剥掉、好墓碑保全
    expect(raw.revision).toBe(5);
    // 保全下来的墓碑仍然生效：同键不再沉淀。
    expect(saveDeposit(depositInput({ scope, title: '好墓碑', now: 6_000 })))
      .toEqual({ status: 'skipped', reason: 'dismissed' });
  });

  it('卡 C 审查（P2-b）：读侧枚举校验——capability/tier 非法、证据可选字段坏形状的行整行降级', () => {
    const scope = { accountId: 'acc-enum', productSpaceId: 'ps-enum', workspaceId: 'ws-enum' };
    const filePath = personalLibraryFilePath(scope);
    mkdirSync(join(filePath, '..'), { recursive: true });
    expect(saveDeposit(depositInput({ scope })).status).toBe('created');
    const raw = JSON.parse(readFileSync(filePath, 'utf8'));
    const good = raw.agents[0];
    raw.agents.push(
      { ...good, id: 'dep_badcap000', capability: 'exec' }, // capability 非成员
      { ...good, id: 'dep_badtier000', tier: 'max' }, // tier 非成员
      { ...good, id: 'dep_badids000', evidence: { ...good.evidence, sampleDelegateIds: 'garbage' } }, // 非数组
      { ...good, id: 'dep_badtotal0', evidence: { ...good.evidence, batchTotal: 0 } }, // 非正整数
      { ...good, id: 'dep_badsess00', evidence: { ...good.evidence, sessionCount: 1.5 } }, // 非整数
    );
    writeFileSync(filePath, JSON.stringify(raw, null, 2), 'utf8');
    const agents = listAgents('personal', scope);
    // capability/tier 坏枚举 → 整行降级；坏证据 → 证据剥掉、条目本身保留
    // （「证据不参与解析」的既有姿态：整行丢弃会让同键复活成重复条目）。
    expect(agents.map(a => a.id)).toEqual([good.id, 'dep_badids000', 'dep_badtotal0', 'dep_badsess00']);
    expect(agents[0]!.evidence).toBeDefined();
    expect(agents.find(a => a.id === 'dep_badids000')!.evidence).toBeUndefined();
    expect(agents.find(a => a.id === 'dep_badtotal0')!.evidence).toBeUndefined();
    expect(agents.find(a => a.id === 'dep_badsess00')!.evidence).toBeUndefined();
  });
});

describe('原子写与并发', () => {
  it('顺序两次沉淀（不同键）都保留，revision 单调递增；目录无 .tmp 残留', () => {
    const scope = { accountId: 'acc-a', productSpaceId: 'ps-a', workspaceId: 'ws-a' };
    expect(saveDeposit(depositInput({ scope, title: '任务甲' })).status).toBe('created');
    expect(saveDeposit(depositInput({ scope, title: '任务乙', capability: 'bash' })).status).toBe('created');
    const agents = listAgents('personal', scope);
    expect(agents).toHaveLength(2);
    const raw = JSON.parse(readFileSync(personalLibraryFilePath(scope), 'utf8'));
    expect(raw.revision).toBe(2);
    // createdAt 升序存放。
    expect(raw.agents[0]!.createdAt).toBeLessThanOrEqual(raw.agents[1]!.createdAt);
    // 原子写不留临时文件。
    const dir = join(personalLibraryFilePath(scope), '..');
    expect(readdirSync(dir).filter(name => name.endsWith('.tmp'))).toEqual([]);
    // 锁目录在 configDir 下（不进 personal 条目目录）。
    expect(existsSync(join(sandboxConfigDir, 'brain-library', 'locks'))).toBe(true);
  });

  it('项目层写入后文件落在 project-sessions/{projectId}/ 之下，无临时文件残留', () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'polo-brain-library-ws-'));
    try {
      expect(saveDeposit(depositInput({ layer: 'project', scope: PROJECT_SCOPE, workspaceRoot })).status).toBe('created');
      const storeRoot = join(resolve(workspaceRoot), 'project-sessions', PRJ_ID);
      expect(existsSync(join(storeRoot, 'brain-library.json'))).toBe(true);
      expect(statSync(join(storeRoot, 'brain-library.json')).mode & 0o777).toBe(0o600);
      // 交叉进程锁目录是瞬态的（操作结束即移除），目录里只该有产物文件。
      expect(readdirSync(storeRoot)).toEqual(['brain-library.json']);
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it('卡 C 审查（P3）：个人层条目目录由 store 以 0o700 创建', () => {
    const scope = { accountId: 'acc-dir', productSpaceId: 'ps-dir', workspaceId: 'ws-dir' };
    expect(saveDeposit(depositInput({ scope })).status).toBe('created');
    expect(statSync(join(personalLibraryFilePath(scope), '..')).mode & 0o777).toBe(0o700);
  });
});

describe('卡 C 审查回归（P1）：读结果不可变', () => {
// CNB runner（linux 容器）以 root 跑（-u root）：chmod 权限位对 root 不生效，本用例的「权限位失效→仍可写」语义在 root 下不可构造——显式跳过（darwin/GHA 常规用户环境照常断言；CNB run cnb-2bo-1kb41jlt4）。
  it.skipIf(process.getuid?.() === 0)('写失败不留幻影：只读目录使第二次沉淀抛错 → 恢复后读视图与磁盘一致、重试成功', () => {
    const scope = { accountId: 'acc-err', productSpaceId: 'ps-err', workspaceId: 'ws-err' };
    expect(saveDeposit(depositInput({ scope, title: '任务甲' })).status).toBe('created');
    const dir = join(personalLibraryFilePath(scope), '..');
    chmodSync(dir, 0o500); // 只读：下一次落盘必失败（EACCES）
    let threw = false;
    try {
      saveDeposit(depositInput({ scope, title: '任务乙', capability: 'bash', now: 2_000 }));
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    chmodSync(dir, 0o700); // 恢复
    // 读视图与磁盘一致：只有第一次的条目，没有没写进去的幻影（写失败前
    // 就地改缓存对象会让这里出现盘上不存在的「任务乙」）。
    const view = listAgents('personal', scope);
    const raw = JSON.parse(readFileSync(personalLibraryFilePath(scope), 'utf8'));
    expect(view).toHaveLength(1);
    expect(view.map(a => a.name)).toEqual(['任务甲']);
    expect(raw.agents).toHaveLength(1);
    // 重试成功——不会因幻影条目恒 duplicate-key 而永久丢失沉淀。
    expect(saveDeposit(depositInput({ scope, title: '任务乙', capability: 'bash', now: 3_000 })).status).toBe('created');
    expect(listAgents('personal', scope)).toHaveLength(2);
  });

  it('listAgents 返回副本：就地 reverse 不影响缓存与下一次写入顺序', () => {
    const scope = { accountId: 'acc-rev', productSpaceId: 'ps-rev', workspaceId: 'ws-rev' };
    expect(saveDeposit(depositInput({ scope, title: '任务甲', now: 1_000 })).status).toBe('created');
    expect(saveDeposit(depositInput({ scope, title: '任务乙', capability: 'bash', now: 2_000 })).status).toBe('created');
    const view = listAgents('personal', scope);
    expect(view.map(a => a.name)).toEqual(['任务甲', '任务乙']);
    view.reverse(); // 就地改写返回值——按约定不允许，但必须不影响缓存/磁盘
    // 再沉淀（走缓存命中路径）后，磁盘仍是 createdAt 升序（不被翻转顺序污染）。
    expect(saveDeposit(depositInput({ scope, title: '任务丙', capability: 'write', now: 3_000 })).status).toBe('created');
    const raw = JSON.parse(readFileSync(personalLibraryFilePath(scope), 'utf8'));
    expect((raw.agents as Array<{ name: string }>).map(a => a.name)).toEqual(['任务甲', '任务乙', '任务丙']);
    expect(listAgents('personal', scope).map(a => a.name)).toEqual(['任务甲', '任务乙', '任务丙']);
  });
});

describe('卡 C 审查回归（P2-c）：沉淀名清洗', () => {
  it('落盘名 = 清洗后的标题（trim + 剥 \\p{C}）；用 trim 后的名字能按名精确解析命中', () => {
    const scope = { accountId: 'acc-name', productSpaceId: 'ps-name', workspaceId: 'ws-name' };
    // 前后空白 + 内嵌零宽空格（\p{C}）→ 清洗后落盘（模拟卡 B 的
    // def.name === agentRef.trim()：引用侧用 '核对引用' 精确匹配命中）。
    expect(saveDeposit(depositInput({ scope, title: '  核对引用 \u200B', now: 1_000 })).status).toBe('created');
    const stored = listAgents('personal', scope)[0]!;
    expect(stored.name).toBe('核对引用');
    // 同名（trim 后）不同键 → duplicate-name（按名精确解析命中）。
    expect(saveDeposit(depositInput({ scope, title: '核对引用', capability: 'bash', now: 2_000 })))
      .toEqual({ status: 'skipped', reason: 'duplicate-name' });
    // 含控制字符的变体清洗后同名 → 同样命中。
    expect(saveDeposit(depositInput({ scope, title: '\u001B核对引用', capability: 'write', now: 3_000 })))
      .toEqual({ status: 'skipped', reason: 'duplicate-name' });
    // 清洗后为空（只剩空白与控制字符）→ 跳过沉淀。
    expect(saveDeposit(depositInput({ scope, title: '  \u200B\u001B  ', now: 4_000 })))
      .toEqual({ status: 'skipped', reason: 'empty-name' });
    expect(listAgents('personal', scope)).toHaveLength(1);
  });
});

describe('D 复查收口：不可发布名跳过（unpublishable-name）与码元长度口径', () => {
  it('保留序列标题 → skipped/unpublishable-name，且不落盘：HTML 尖括号与目录分隔符', () => {
    const scope = { accountId: 'acc-unpub', productSpaceId: 'ps-unpub', workspaceId: 'ws-unpub' };
    const filePath = personalLibraryFilePath(scope);
    // 尖括号标题是数据态不是调用方 bug：跳过沉淀，不抛错（沉淀了也进不了
    // 目录——catalog 按可发布名整条跳过，白占条目）。
    expect(saveDeposit(depositInput({ scope, title: '修复 <div> 闭合', now: 1_000 })))
      .toEqual({ status: 'skipped', reason: 'unpublishable-name' });
    // 「 — 」是目录行「名 — 徽标」的分隔符，名字里出现即无法原样解析行。
    expect(saveDeposit(depositInput({ scope, title: '对比 A — B', capability: 'bash', now: 2_000 })))
      .toEqual({ status: 'skipped', reason: 'unpublishable-name' });
    // 数据态跳过不落盘：该 scope 读作空、文件不存在。
    expect(listAgents('personal', scope)).toEqual([]);
    expect(existsSync(filePath)).toBe(false);
  });

  it('清洗改写类标题（ZWSP）：落盘名清洗一次即幂等干净名 `a b`，可发布正常沉淀', () => {
    // 说明：本用例落在 sanitizeDepositName 幂等修复**之后**的口径——修复
    // 前落盘名是 `a  b`（ZWSP 剥除暴露的双空格脏形，会被目录清洗改写 →
    // 不可发布 → 跳过）；修复后清洗一次即 `a b`（清洗不动点、可发布）。
    // 落盘名按清洗后的名字判可发布性（首尾空白类脏标题照常沉淀为干净名，
    // 不因原始标题带脏字符而丢沉淀），故此处为 created 而非 skipped。
    const scope = { accountId: 'acc-zwsp', productSpaceId: 'ps-zwsp', workspaceId: 'ws-zwsp' };
    const outcome = saveDeposit(depositInput({ scope, title: 'a \u200B b', now: 1_000 }));
    expect(outcome.status).toBe('created');
    if (outcome.status !== 'created') return;
    expect(outcome.agent.name).toBe('a b');
    expect(listAgents('personal', scope).map(a => a.name)).toEqual(['a b']);
  });

  it('码元长度口径（与 contract 引用侧一致）：61 码元拒写（抛错不落盘）、60 码元正常 created', () => {
    const scope = { accountId: 'acc-unit', productSpaceId: 'ps-unit', workspaceId: 'ws-unit' };
    // 'a'.repeat(59) + '😀' = 61 码元（60 码点）：码元超限 → 写侧校验抛错
    // （调用方 bug，同 title 超 60），不落盘（按码点口径会误放行成「目录
    // 可下发、引用必拒」的条目）。
    expect(() => saveDeposit(depositInput({ scope, title: 'a'.repeat(59) + '😀' }))).toThrow();
    expect(listAgents('personal', scope)).toEqual([]);
    // 'a'.repeat(58) + '😀' = 60 码元：恰好在上限内，正常创建。
    expect(saveDeposit(depositInput({ scope, title: 'a'.repeat(58) + '😀', now: 1_000 })).status).toBe('created');
    expect(listAgents('personal', scope).map(a => a.name)).toEqual(['a'.repeat(58) + '😀']);
  });
});

describe('卡 C 审查回归（P3-4）：写侧严格校验', () => {
  it('title 超 60、证据枚举/形状/样例上限违规 → 抛错（调用方 bug），不落任何文件', () => {
    const scope = { accountId: 'acc-strict', productSpaceId: 'ps-strict', workspaceId: 'ws-strict' };
    const strictBase = {
      layer: 'personal' as const,
      scope,
      title: '核对第3章引用',
      capability: 'read' as const,
      tier: 'runner' as const,
      evidence: BATCH_EVIDENCE,
      now: 1_000,
    };
    // 清洗后仍超 60。
    expect(() => saveDeposit({ ...strictBase, title: '甲'.repeat(61) })).toThrow();
    // 枚举成员：trigger 只认 batch/repeat。
    expect(() => saveDeposit({ ...strictBase, evidence: { ...BATCH_EVIDENCE, trigger: 'nope' } as unknown as typeof BATCH_EVIDENCE })).toThrow();
    // 数字形状：completedCount 必须 ≥ 1。
    expect(() => saveDeposit({ ...strictBase, evidence: { ...BATCH_EVIDENCE, completedCount: 0 } as unknown as typeof BATCH_EVIDENCE })).toThrow();
    // 样例上限：sampleTitles ≤3、sampleDelegateIds ≤5。
    expect(() => saveDeposit({ ...strictBase, evidence: { ...BATCH_EVIDENCE, sampleTitles: ['一', '二', '三', '四'] } as unknown as typeof BATCH_EVIDENCE })).toThrow();
    expect(() => saveDeposit({ ...strictBase, evidence: { ...BATCH_EVIDENCE, sampleDelegateIds: ['d1', 'd2', 'd3', 'd4', 'd5', 'd6'] } as unknown as typeof BATCH_EVIDENCE })).toThrow();
    // 违规写入不落任何文件（该 scope 读作空）。
    expect(listAgents('personal', scope)).toEqual([]);
  });
});

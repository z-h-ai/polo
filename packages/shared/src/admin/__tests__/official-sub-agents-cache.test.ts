/**
 * POO-611 — 官方清单设备级缓存文件（admin-official-sub-agents.json）测试。
 *
 * 存储纪律（先例 brain-library-service.test.ts）：模块导入前 mkdtempSync 并把
 * POLO_AI_CONFIG_DIR 指过去，afterAll 恢复 env 并断言落点在临时目录内、随
 * 目录一起清掉——测试永不触碰真实 `~/.polo-ai`。
 *
 * 覆盖（SA-C4-01、06）：
 * - 往返同源：write → 盘上 JSON 形状 {schemaVersion:1, syncedAt, agents} →
 *   read 原样返回；文件权限 0o600；
 * - 空数组写入＝合法回落态；enabled:false 条目写入侧就被滤掉；
 * - 损坏 / schemaVersion 不符 / agents 非数组 → 读作空、不抛（SA-C4-06）；
 * - 文件里的坏条读侧丢弃（外部改写的脏档不穿透）；
 * - 新鲜度：改写文件（mtime/size 变化）下一读即新值——活读性质（P2-8 的
 *   缓存半边；定义形状的活读在 delegate-official-roster.test.ts）；
 * - 同毫秒同长度连写：写后 stat 刷缓存，旧值不命中；
 * - read 返回副本：就地改写不污染缓存。
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const sandboxConfigDir = mkdtempSync(join(tmpdir(), 'polo-official-sub-agents-cache-'));
const previousConfigDir = process.env.POLO_AI_CONFIG_DIR;
process.env.POLO_AI_CONFIG_DIR = sandboxConfigDir;

const {
  getOfficialSubAgentsCachePath,
  readOfficialSubAgentsCache,
  resetOfficialSubAgentsCacheForTests,
  writeOfficialSubAgentsCache,
} = await import('../official-sub-agents-cache.ts');
type OfficialSubAgentEntry = import('../official-sub-agents.ts').OfficialSubAgentEntry;

/** 两条合法条目的夹具（每次调用新对象，避免用例间共享可变状态）。 */
function fixtureEntries(): OfficialSubAgentEntry[] {
  return [
    {
      id: 'ag-caaaaaaaaa1',
      name: '定方案',
      description: '需求清楚后比较做法、拿定主意，给出别人照着做的结论',
      tier: 'gatekeeper',
      tools: { mode: 'custom', names: ['read', 'grep', 'find', 'ls', 'bash'] },
      brief: 'Compare approaches and settle on one.',
    },
    {
      id: 'ag-cbbbbbbbbb2',
      name: '跑腿',
      description: '找事实：东西在哪、有没有、原文是什么，带出处',
      tier: 'runner',
      tools: { mode: 'all' },
      brief: 'Locate and verify facts, report with sources.',
    },
  ];
}

beforeAll(() => {
  mkdirSync(sandboxConfigDir, { recursive: true, mode: 0o700 });
  resetOfficialSubAgentsCacheForTests();
});

afterAll(() => {
  if (previousConfigDir === undefined) delete process.env.POLO_AI_CONFIG_DIR;
  else process.env.POLO_AI_CONFIG_DIR = previousConfigDir;
  resetOfficialSubAgentsCacheForTests();
  rmSync(sandboxConfigDir, { recursive: true, force: true });
});

describe('official-sub-agents-cache — 落盘与往返（SA-C4-01）', () => {
  it('write → 文件落在 POLO_AI_CONFIG_DIR 下、形状 {schemaVersion:1, syncedAt, agents}、0o600', () => {
    const entries = fixtureEntries();
    writeOfficialSubAgentsCache(entries);
    const path = getOfficialSubAgentsCachePath();
    expect(path.startsWith(sandboxConfigDir)).toBe(true);
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    expect(raw.schemaVersion).toBe(1);
    expect(typeof raw.syncedAt).toBe('number');
    expect(raw.agents).toEqual(entries);
    const mode = statSync(path).mode & 0o777;
    expect(mode).toBe(0o600);
    expect(readOfficialSubAgentsCache()).toEqual(entries);
  });

  it('空数组写入＝合法回落态：文件仍是合法形状、读作空', () => {
    writeOfficialSubAgentsCache([]);
    const raw = JSON.parse(readFileSync(getOfficialSubAgentsCachePath(), 'utf8')) as { agents: unknown[] };
    expect(raw.agents).toEqual([]);
    expect(readOfficialSubAgentsCache()).toEqual([]);
  });

  it('write 侧过滤：enabled:false 条目与坏条目不上盘', () => {
    const entries = [
      ...fixtureEntries(),
      { ...fixtureEntries()[0]!, id: 'ag-cccccccccc3', name: '停用', enabled: false } as unknown as OfficialSubAgentEntry,
      { id: 'BAD', name: '', description: '', tier: 'x', tools: null, brief: '' } as unknown as OfficialSubAgentEntry,
    ];
    writeOfficialSubAgentsCache(entries);
    expect(readOfficialSubAgentsCache()).toHaveLength(2);
  });

  it('write 侧跨条规则与读侧/下发解析同尺（R9 审查）：重复 id / 归一键同名 / 超 20 条不上盘', () => {
    // 调用方绕过 parser 直接传脏清单（防御面）：重复 id（第二个同 id 丢）、
    // 归一键同名（「定方案2」与「定方案」同键——归一剥数字，丢）、超 20 条
    // 封顶——盘上与读侧都只有折完的清单（文件头「读写两侧共用」对写侧成立）。
    const dirty = [
      ...fixtureEntries(),
      { ...fixtureEntries()[0]!, id: 'ag-fffffffffff9', name: '定方案2' }, // 归一键撞「定方案」→ 丢
      { ...fixtureEntries()[1]!, id: 'ag-caaaaaaaaa1' }, // id 撞首条 → 丢
    ];
    writeOfficialSubAgentsCache(dirty);
    expect(readOfficialSubAgentsCache().map(entry => entry.id)).toEqual(['ag-caaaaaaaaa1', 'ag-cbbbbbbbbb2']);
    const raw = JSON.parse(readFileSync(getOfficialSubAgentsCachePath(), 'utf8')) as { agents: Array<Record<string, unknown>> };
    expect(raw.agents).toHaveLength(2);
    // 封顶：30 条合法条目（id 唯一、名归一键唯一）只落前 20。
    const many = Array.from({ length: 30 }, (_, i) => ({
      ...fixtureEntries()[0]!,
      id: `ag-${String(i).padStart(10, '0')}`,
      name: `条目${'abcdefghijklmnopqrstuvwxyz'[i]}`,
    }));
    writeOfficialSubAgentsCache(many);
    expect(readOfficialSubAgentsCache()).toHaveLength(20);
    expect((JSON.parse(readFileSync(getOfficialSubAgentsCachePath(), 'utf8')) as { agents: unknown[] }).agents).toHaveLength(20);
  });

  it('read 返回副本：就地改写不污染缓存', () => {
    writeOfficialSubAgentsCache(fixtureEntries());
    const first = readOfficialSubAgentsCache();
    (first as OfficialSubAgentEntry[]).push({ ...fixtureEntries()[0]!, id: 'ag-dddddddddd4', name: '幽灵' });
    expect(readOfficialSubAgentsCache()).toHaveLength(2);
  });
});

describe('official-sub-agents-cache — 损坏与版本不符读作空（SA-C4-06）', () => {
  it('损坏文件（非法 JSON）→ 读作空、不抛；修好（重写）→ 读到新值', () => {
    writeOfficialSubAgentsCache(fixtureEntries());
    expect(readOfficialSubAgentsCache()).toHaveLength(2);
    writeFileSync(getOfficialSubAgentsCachePath(), '{not-json', 'utf8');
    expect(readOfficialSubAgentsCache()).toEqual([]);
    writeOfficialSubAgentsCache(fixtureEntries());
    expect(readOfficialSubAgentsCache()).toHaveLength(2);
  });

  it('schemaVersion 不符 → 读作空；agents 非数组 → 读作空', () => {
    writeFileSync(getOfficialSubAgentsCachePath(), JSON.stringify({ schemaVersion: 2, syncedAt: 1, agents: fixtureEntries() }), 'utf8');
    expect(readOfficialSubAgentsCache()).toEqual([]);
    writeFileSync(getOfficialSubAgentsCachePath(), JSON.stringify({ schemaVersion: 1, syncedAt: 1, agents: 'nope' }), 'utf8');
    expect(readOfficialSubAgentsCache()).toEqual([]);
  });

  it('文件里的坏条读侧丢弃（外部改写不穿透坏条目）', () => {
    const file = { schemaVersion: 1, syncedAt: 1, agents: [...fixtureEntries(), { id: 'BAD', name: '' }] };
    writeFileSync(getOfficialSubAgentsCachePath(), JSON.stringify(file), 'utf8');
    expect(readOfficialSubAgentsCache()).toHaveLength(2);
  });

  it('读侧跨条规则与下发解析同尺（POO-610 C4 移交②）：重复 id / 归一键同名 / 超 20 条折同一个清单', () => {
    // 外部改写的脏档带重复 id（第二个同 id 条丢弃）、归一键同名（'定方案2'
    // 与 '定方案' 同键——归一剥数字）丢弃、超 20 条封顶。
    const dirty = [
      ...fixtureEntries(),
      { ...fixtureEntries()[0]!, id: 'ag-eeeeeeeeee5', name: '定方案2' }, // 归一键撞「定方案」→ 丢
      { ...fixtureEntries()[1]!, id: 'ag-caaaaaaaaa1' }, // id 撞首条 → 丢
    ];
    writeFileSync(getOfficialSubAgentsCachePath(), JSON.stringify({ schemaVersion: 1, syncedAt: 1, agents: dirty }), 'utf8');
    const read = readOfficialSubAgentsCache();
    expect(read.map(entry => entry.id)).toEqual(['ag-caaaaaaaaa1', 'ag-cbbbbbbbbb2']);
    // 封顶：30 条合法条目（id 唯一、名归一键唯一）只留前 20。
    const many = Array.from({ length: 30 }, (_, i) => ({
      ...fixtureEntries()[0]!,
      id: `ag-${String(i).padStart(10, '0')}`,
      name: `条目${'abcdefghijklmnopqrstuvwxyz'[i]}`,
    }));
    writeFileSync(getOfficialSubAgentsCachePath(), JSON.stringify({ schemaVersion: 1, syncedAt: 1, agents: many }), 'utf8');
    expect(readOfficialSubAgentsCache()).toHaveLength(20);
  });

  it('文件缺失 → 读作空（不创建）', () => {
    rmSync(getOfficialSubAgentsCachePath(), { force: true });
    resetOfficialSubAgentsCacheForTests();
    expect(readOfficialSubAgentsCache()).toEqual([]);
    expect(() => statSync(getOfficialSubAgentsCachePath())).toThrow();
  });
});

describe('official-sub-agents-cache — 进程内新鲜度（P2-8 活读的缓存半边）', () => {
  it('会话进行中改写缓存文件，下一读即新清单（不同长度必然换 stat 戳）', () => {
    const rosterA = [fixtureEntries()[0]!];
    const rosterB = [...fixtureEntries()];
    writeOfficialSubAgentsCache(rosterA);
    expect(readOfficialSubAgentsCache().map(entry => entry.name)).toEqual(['定方案']);
    // 直接写盘（绕过 write API，模拟外部/测试改写）——mtime/size 变化穿透缓存。
    writeFileSync(
      getOfficialSubAgentsCachePath(),
      `${JSON.stringify({ schemaVersion: 1, syncedAt: 42, agents: rosterB }, null, 2)}\n`,
      'utf8',
    );
    expect(readOfficialSubAgentsCache().map(entry => entry.name)).toEqual(['定方案', '跑腿']);
  });

  it('同毫秒同长度连写：写后 stat 刷缓存，旧值不命中', () => {
    // 两个清单字节长度相同（条目数一致、名字等字节、syncedAt 等长）——同毫秒
    // 连写时 mtime/size 可能都相同，靠写后的 stat 刷新防旧值命中。
    const rosterA = [fixtureEntries()[0]!];
    const rosterB = [{ ...fixtureEntries()[0]!, name: '跑腿办' }];
    writeOfficialSubAgentsCache(rosterA);
    expect(readOfficialSubAgentsCache().map(entry => entry.name)).toEqual(['定方案']);
    writeOfficialSubAgentsCache(rosterB);
    expect(readOfficialSubAgentsCache().map(entry => entry.name)).toEqual(['跑腿办']);
  });
});

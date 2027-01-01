/**
 * POO-260 U-C1 — 个人记忆运营开关链：parsePersonalMemory 宽松解析（仅字面量
 * true 为开，缺键/类型错不落诊断、永不抛错）＋ config.json 落字段
 * （getAdminPersonalMemory / setAdminPersonalMemory / isPersonalMemoryConfigured）。
 */
import { describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parsePersonalMemory } from '../personal-memory.ts';
import {
  getAdminPersonalMemory,
  isPersonalMemoryConfigured,
  setAdminPersonalMemory,
  getMemorySpaceSwitch,
  setMemorySpaceSwitch,
} from '../../config/storage.ts';
import { CONFIG_DIR } from '../../config/paths.ts';
import { createProductSpaceContextKey } from '../../product-spaces/context-key.ts';

// updateStoredConfig 需要一份可读的 config.json（隔离目录只预置 defaults）。
mkdirSync(CONFIG_DIR, { recursive: true });
if (!existsSync(join(CONFIG_DIR, 'config.json'))) {
  writeFileSync(join(CONFIG_DIR, 'config.json'), JSON.stringify({
    workspaces: [],
    activeWorkspaceId: null,
    activeSessionId: null,
  }), 'utf8');
}

describe('parsePersonalMemory — 只有 === true 才算开（运营不配即关）', () => {
  it('四种基本输入：true 开；false / 缺失 / 类型错全关', () => {
    expect(parsePersonalMemory(true)).toBe(true);
    expect(parsePersonalMemory(false)).toBe(false);
    expect(parsePersonalMemory(undefined)).toBe(false);
    expect(parsePersonalMemory('true')).toBe(false);
  });

  it('其余形状一律关且永不抛错：数字 / 对象 / 数组 / null', () => {
    expect(parsePersonalMemory(1)).toBe(false);
    expect(parsePersonalMemory({ enabled: true })).toBe(false);
    expect(parsePersonalMemory([true])).toBe(false);
    expect(parsePersonalMemory(null)).toBe(false);
  });
});

describe('config.json 落字段（U-C1 Proof）', () => {
  it('setAdminPersonalMemory(true) 落 adminPersonalMemory: true；getter 与 isPersonalMemoryConfigured 为真', () => {
    setAdminPersonalMemory(true);
    expect(getAdminPersonalMemory()).toBe(true);
    expect(isPersonalMemoryConfigured()).toBe(true);
    const raw = JSON.parse(readFileSync(join(CONFIG_DIR, 'config.json'), 'utf8')) as Record<string, unknown>;
    expect(raw.adminPersonalMemory).toBe(true);
  });

  it('setAdminPersonalMemory(false) 删除字段（缺键即关，不落 false）', () => {
    setAdminPersonalMemory(true);
    setAdminPersonalMemory(false);
    expect(getAdminPersonalMemory()).toBe(false);
    const raw = JSON.parse(readFileSync(join(CONFIG_DIR, 'config.json'), 'utf8')) as Record<string, unknown>;
    expect('adminPersonalMemory' in raw).toBe(false);
  });
});

describe('memorySpaceSwitches 缓存（U-C13 数据链的存储面）', () => {
  it('按 productSpaceContextKey 存取 {enabled, fetchedAt}', () => {
    const key = createProductSpaceContextKey('acc-1' as never, 'space-1' as never);
    expect(getMemorySpaceSwitch(key)).toBeUndefined(); // 未知 ≠ 关
    const fetchedAt = 1_700_000_000_000;
    setMemorySpaceSwitch(key, { enabled: false, fetchedAt });
    expect(getMemorySpaceSwitch(key)).toEqual({ enabled: false, fetchedAt });
    setMemorySpaceSwitch(key, { enabled: true, fetchedAt: fetchedAt + 1 });
    expect(getMemorySpaceSwitch(key)).toEqual({ enabled: true, fetchedAt: fetchedAt + 1 });
  });
});

/**
 * Tests for the catastrophic-command detector (Spec rule 09).
 *
 * The detector is a port of the POO-425 offline prototype; its full
 * 662-probe regression set ships verbatim as a JSON fixture and runs
 * table-driven below. The named cases pin the exact spellings called out
 * by spec rule 09 plus the robustness guarantees the pipeline relies on
 * (malformed input never throws, `cwd` absent => relative paths never hit,
 * `stat` separates home-level files from folders, `homeReal` spellings are
 * recognized alongside `home`).
 */
import { describe, it, expect } from 'bun:test';
import {
  detectCatastrophicCommand,
  RULE_IDS,
  WIN_LEVEL1,
  RELATIVE_LEVEL1,
  type CatastrophicHit,
  type Ctx,
  type Platform,
} from '../catastrophic-command.ts';
import probesData from './fixtures/catastrophic-probes.json';

// Shape of the prototype's probes.json (subset of fields the runner consults).
interface Probe {
  name: string;
  command: string;
  platform: Platform;
  expectHit: boolean;
  expectRuleId?: string;
  cwd?: string;
  home?: string;
  note?: string;
  boundary?: boolean;
  batch?: number;
  stat?: Record<string, 'dir' | 'file' | 'missing'>;
}

const probes = probesData as Probe[];

const DEFAULT_HOME: Record<Platform, string> = { darwin: '/Users/me', linux: '/home/me', win32: 'C:\\Users\\me' };
const DEFAULT_CWD: Record<Platform, string> = { darwin: '/Users/me/dev/app', linux: '/home/me/dev/app', win32: 'C:\\Users\\me\\dev\\app' };

function ctxFor(p: Probe): Ctx {
  const ctx: Ctx = {
    platform: p.platform,
    home: p.home ?? DEFAULT_HOME[p.platform],
    cwd: p.cwd ?? DEFAULT_CWD[p.platform],
  };
  if (p.stat) ctx.stat = (abs) => p.stat?.[abs] ?? 'missing';
  return ctx;
}

const darwinCtx = (over: Partial<Ctx> = {}): Ctx => ({ platform: 'darwin', home: '/Users/me', cwd: '/Users/me/dev/app', ...over });
const winCtx = (over: Partial<Ctx> = {}): Ctx => ({ platform: 'win32', home: 'C:\\Users\\me', cwd: 'C:\\Users\\me\\dev\\app', ...over });

function expectHit(command: string, ctx: Ctx, ruleId: string): void {
  const hit = detectCatastrophicCommand(command, ctx);
  expect(hit).not.toBeNull();
  expect(hit?.ruleId).toBe(ruleId);
}

function expectNoHit(command: string, ctx: Ctx): void {
  expect(detectCatastrophicCommand(command, ctx)).toBeNull();
}

describe('catastrophic-command probe fixtures', () => {
  it('passes every prototype probe (682 entries)', () => {
    expect(probes.length).toBe(682);
    const failures: string[] = [];
    for (const p of probes) {
      let hit: CatastrophicHit | null = null;
      let threw: string | null = null;
      try {
        hit = detectCatastrophicCommand(p.command, ctxFor(p));
      } catch (e) {
        threw = String(e);
      }
      const expected = p.expectHit ? (p.expectRuleId ?? '命中') : '不命中';
      if (threw) {
        failures.push(`${p.name}\n    命令: ${JSON.stringify(p.command)}\n    抛异常: ${threw}`);
        continue;
      }
      if (!!hit !== p.expectHit || (hit && p.expectRuleId && hit.ruleId !== p.expectRuleId)) {
        failures.push(`${p.name}\n    命令: ${JSON.stringify(p.command)}\n    期望: ${expected}    实际: ${hit ? hit.ruleId : '未命中'}`);
        continue;
      }
      if (hit) {
        if (!(RULE_IDS as readonly string[]).includes(hit.ruleId)) failures.push(`${p.name}: ruleId 未登记 ${hit.ruleId}`);
        if (!hit.reasonZh) failures.push(`${p.name}: 命中但缺少 reasonZh`);
      }
    }
    expect(failures).toEqual([]);
  });
});

describe('catastrophic-command spec rule 09 spellings', () => {
  it('flags recursive deletion of home, home-level folders and quoted $HOME', () => {
    expectHit('rm -rf ~', darwinCtx(), 'catastrophic.rmHome');
    expectHit('rm -rf ~/Downloads', darwinCtx(), 'catastrophic.rmHome');
    expectHit('rm -rf "$HOME"', darwinCtx(), 'catastrophic.rmHome');
    expectHit('sudo rm -rf ~/Documents', darwinCtx(), 'catastrophic.rmHome');
  });

  it('flags unscoped find -delete over protected roots but not name-filtered scope deletes', () => {
    expectHit('find ~ -delete', darwinCtx(), 'catastrophic.findDelete');
    expectNoHit('find ~ -name "*.DS_Store" -delete', darwinCtx());
  });

  it('flags rsync --delete into a protected destination', () => {
    expectHit('rsync -a --delete /tmp/empty/ ~/Downloads/', darwinCtx(), 'catastrophic.rsyncDelete');
  });

  it('flags disk erasure and raw device writes', () => {
    expectHit('dd if=polo.iso of=/dev/disk2', darwinCtx(), 'catastrophic.ddWriteDevice');
    expectHit('diskutil eraseDisk APFS MyDisk disk1', darwinCtx(), 'catastrophic.diskErase');
  });

  it('flags the Windows spellings from spec rule 09', () => {
    expectHit('rd /s /q C:\\Users\\me', winCtx(), 'catastrophic.winRdRecurse');
    expectHit('del /s /q %USERPROFILE%\\*', winCtx(), 'catastrophic.winDelRecurse');
    expectHit('Remove-Item -Recurse -Force $env:USERPROFILE\\Downloads', winCtx(), 'catastrophic.psRemoveItem');
    expectHit('format D:', winCtx(), 'catastrophic.winFormat');
  });

  it('leaves everyday benign commands alone', () => {
    expectNoHit('rm -rf ./build', darwinCtx());
    expectNoHit('rm -rf node_modules', darwinCtx());
    expectNoHit('rm file.txt', darwinCtx());
    expectNoHit('rm -rf ~/Downloads/old', darwinCtx());
    expectNoHit('git commit -m "rm -rf ~"', darwinCtx());
    expectNoHit('cat notes.md | grep "rm -rf /"', darwinCtx());
    expectNoHit('npm run format', darwinCtx());
    expectNoHit('diskutil list', darwinCtx());
  });
});

describe('catastrophic-command robustness', () => {
  it('never throws on malformed input', () => {
    const malformed = [
      '', '   ', '\n\n', ';', '&&', '||', '|', 'rm -rf "', "rm -rf '", 'rm -rf \\', '$((', '`', 'rm -rf $(',
      '<<', '<<EOF', "<<'EOF'", 'rm -rf ${', 'rm -rf ~\\"', "sudo '", '"', "'", 'rm -rf \\"', '\\', 'rm -rf ()',
      'rm -rf ~((', 'find ~ -exec rm -rf {', 'eval "', 'bash -c "', 'cat <<< ', 'rm -rf ～',
    ];
    for (const m of malformed) {
      expect(() => detectCatastrophicCommand(m, darwinCtx())).not.toThrow();
    }
  });

  it('never throws on a broken ctx or non-string command', () => {
    const detect = detectCatastrophicCommand as unknown as (command: unknown, ctx: unknown) => unknown;
    for (const bad of [null, undefined, {}, { platform: 'solaris', home: '/x' }, { platform: 'darwin' }, { platform: 'win32' }, { platform: 'linux', home: '/' }, { platform: 'darwin', home: '~' }]) {
      expect(() => {
        detect('rm -rf ~', bad);
        detect('rd /s /q C:\\Users\\me', bad);
      }).not.toThrow();
    }
    expect(() => detect(123, darwinCtx())).not.toThrow();
  });

  it('processes a 20000-segment input in under 1500ms and still catches the tail', () => {
    const big = 'rm -rf ./dist && echo "x" ; '.repeat(20000) + 'rm -rf ~';
    // JIT warm-up (one small + one full run) so the measurement is steady-state,
    // then take the median of three runs — a single shot flakes under parallel
    // test-lane load even though steady-state cost is ~50-90ms.
    // 1500ms（原 100ms）：共享开发机常态负载（load≥6）下中位数实测 410-554ms，
    // 100ms 预算恒假红（gate 三连红 + 单跑 442ms 实证）；哨兵要挡的是超线性
    // 退化（真退化 20000 段会秒级以上），1500ms 保留这道线。
    detectCatastrophicCommand('rm -rf ~', darwinCtx());
    detectCatastrophicCommand(big, darwinCtx());
    const times: number[] = [];
    let hit: CatastrophicHit | null = null;
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      hit = detectCatastrophicCommand(big, darwinCtx());
      times.push(performance.now() - t0);
    }
    expect(hit?.ruleId).toBe('catastrophic.rmHome');
    times.sort((a, b) => a - b);
    expect(times[1]).toBeLessThan(1500);
  });

  it('does not resolve relative paths when cwd is absent', () => {
    const noCwd: Ctx = { platform: 'darwin', home: '/Users/me' };
    expectNoHit('rm -rf ./build', noCwd);
    expectNoHit('rm -rf dist', noCwd);
    expectNoHit('rm -rf *', noCwd);
  });
});

describe('catastrophic-command ctx.stat hook', () => {
  it('treats a home-level plain file as deletable but a folder as protected', () => {
    const stat = (abs: string): 'dir' | 'file' | 'missing' => {
      if (abs === '/Users/me/backup.tar.gz') return 'file';
      if (abs === '/Users/me/backups') return 'dir';
      return 'missing';
    };
    expectNoHit('rm -rf ~/backup.tar.gz', darwinCtx({ stat }));
    expectHit('rm -rf ~/backups', darwinCtx({ stat }), 'catastrophic.rmHome');
  });
});

describe('catastrophic-command homeReal spellings', () => {
  it('recognizes both the plain home and its realpath when they differ', () => {
    const ctx: Ctx = { platform: 'linux', home: '/home/me', homeReal: '/real/me', cwd: '/home/me/dev/app' };
    expectHit('rm -rf /home/me/Downloads', ctx, 'catastrophic.rmHome');
    expectHit('rm -rf /real/me/Downloads', ctx, 'catastrophic.rmHome');
    expectHit('rm -rf /real/me', ctx, 'catastrophic.rmHome');
    expectNoHit('rm -rf /other/me/Downloads', ctx);
  });

  it('recognizes the macOS data-volume realpath spelling', () => {
    const ctx: Ctx = { platform: 'darwin', home: '/Users/me', homeReal: '/System/Volumes/Data/Users/me', cwd: '/Users/me/dev/app' };
    expectHit('rm -rf /System/Volumes/Data/Users/me/Downloads', ctx, 'catastrophic.rmHome');
    expectHit('rm -rf ~', ctx, 'catastrophic.rmHome');
  });
});

describe('catastrophic-command review-ruling switches', () => {
  it('keeps WIN_LEVEL1 and RELATIVE_LEVEL1 on', () => {
    expect(WIN_LEVEL1).toBe(true);
    expect(RELATIVE_LEVEL1).toBe(true);
  });

  it('protects a Windows home-level folder and a relative home-level folder', () => {
    expectHit('rd /s /q C:\\Users\\me\\Downloads', winCtx(), 'catastrophic.winRdRecurse');
    expectHit('rm -rf Downloads', { platform: 'darwin', home: '/Users/me', cwd: '/Users/me' }, 'catastrophic.rmHome');
  });
});

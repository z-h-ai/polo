/**
 * Tests for literal path designation (Spec rule 10, 「用户消息里字面提到路径 → 免问」).
 *
 * The module is a port of the out-of-repo prototype
 * `/tmp/auth-batch/proto/designation/designation.ts` at its "recommended"
 * setting (all six boundary fixes are fixed behavior). Coverage:
 *
 * - Fixture table: all 417 probes from the prototype, copied verbatim
 *   (`fixtures/literal-designation-probes.json`), asserting `via` plus the
 *   probes' own `expectMatched` / `expectAncestor` when present
 * - Named cases for the Spec rule 10 边界口径 examples: personal-folder
 *   leniency, twin paths, mixed names, trailing slashes, env spellings,
 *   `file://`, homeReal spellings, case sensitivity per platform, Windows
 *   backslashes / %USERPROFILE%, structural roots (incl. home-or-above being
 *   ignored) and caller-injected looseAncestors
 * - Robustness: malformed input must not throw (errors surface as `none`),
 *   and 20 messages × 20k chars must be judged in < 5ms with a warm cache
 */
import { describe, it, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  defaultLooseAncestors,
  isDesignated,
  prepareContext,
  type DesignationContext,
  type DesignationOptions,
  type DesignationVia,
  type PreparedDesignationContext,
} from '../literal-designation.ts';

interface ProbeFixture {
  name: string;
  group: string;
  target: string;
  /** k32 故意缺 platform：模块必须按 linux（大小写敏感）处理 */
  ctx: Omit<DesignationContext, 'platform'> & { platform?: DesignationContext['platform'] };
  expectVia: DesignationVia;
  note?: string;
  fromOld?: string;
  expectMatched?: string;
  expectAncestor?: string;
}

const FIXTURE_URL = new URL('./fixtures/literal-designation-probes.json', import.meta.url);
const PROBES = JSON.parse(readFileSync(FIXTURE_URL, 'utf8')) as ProbeFixture[];

/** 与原型 RECOMMENDED 等价：宽松上级 = 按各探针自己的 home 构造的三个个人文件夹。 */
function probeOptions(ctx: ProbeFixture['ctx']): DesignationOptions {
  return { looseAncestors: defaultLooseAncestors({ platform: ctx.platform ?? 'linux', home: ctx.home ?? '' }) };
}

// ───────────────────────── 探针表 ─────────────────────────

describe('literal-designation 探针（原型 probes.json 原样）', () => {
  it('fixture 探针数 = 417', () => {
    expect(PROBES.length).toBe(417);
  });

  for (const probe of PROBES) {
    it(`${probe.group} · ${probe.name}`, () => {
      const result = isDesignated(probe.target, probe.ctx as DesignationContext, probeOptions(probe.ctx));
      const problems: string[] = [];
      if (result.via !== probe.expectVia) problems.push(`via 期望 ${probe.expectVia}，实际 ${result.via}`);
      if (probe.expectMatched !== undefined && result.matched !== probe.expectMatched) {
        problems.push(`matched 期望「${probe.expectMatched}」，实际「${result.matched ?? ''}」`);
      }
      if (probe.expectAncestor !== undefined && result.ancestor !== probe.expectAncestor) {
        problems.push(`ancestor 期望「${probe.expectAncestor}」，实际「${result.ancestor ?? ''}」`);
      }
      if (problems.length > 0) {
        throw new Error(
          `目标 ${JSON.stringify(probe.target)}；${problems.join('；')}` +
            `；reason=${result.reason ?? '-'}` +
            `；texts=${JSON.stringify(probe.ctx.texts)}` +
            `；来源=${JSON.stringify(probe.ctx.structuralRoots ?? [])}` +
            (probe.note ? `；note=${probe.note}` : ''),
        );
      }
    });
  }
});

// ───────────────────────── 具名用例 ─────────────────────────

const HOME = '/Users/我';
const HOME_REAL = '/System/Volumes/Data/Users/我';

function darwinCtx(overrides: Partial<DesignationContext> = {}): DesignationContext {
  return { platform: 'darwin', home: HOME, homeReal: HOME_REAL, texts: [], ...overrides };
}
function darwinOptions(): DesignationOptions {
  return { looseAncestors: defaultLooseAncestors({ platform: 'darwin', home: HOME }) };
}
function viaOf(target: string, ctx: DesignationContext | PreparedDesignationContext, opts?: DesignationOptions): DesignationVia {
  return isDesignated(target, ctx, opts).via;
}

describe('Spec 规则 10 具名边界用例', () => {
  it('帮我看~/Desktop/a.pdf → 目标本身命中', () => {
    const r = isDesignated('~/Desktop/a.pdf', darwinCtx({ texts: ['帮我看~/Desktop/a.pdf'] }), darwinOptions());
    expect(r.via).toBe('message');
    expect(r.matched).toBe('~/Desktop/a.pdf');
  });

  it('检查一下~/Desktop有没有多余文件 → 目标 ~/Desktop/b.pdf 命中（宽松上级）', () => {
    const r = isDesignated('~/Desktop/b.pdf', darwinCtx({ texts: ['检查一下~/Desktop有没有多余文件'] }), darwinOptions());
    expect(r.via).toBe('message');
    expect(r.matched).toBe('~/Desktop');
  });

  it('全角括号文件名 ~/Desktop/【紧急】报告.pdf 命中', () => {
    const r = isDesignated('~/Desktop/【紧急】报告.pdf', darwinCtx({ texts: ['~/Desktop/【紧急】报告.pdf'] }), darwinOptions());
    expect(r.via).toBe('message');
  });

  it('中文引号包裹 “~/Downloads/报价单.pdf” 命中', () => {
    const r = isDesignated('~/Downloads/报价单.pdf', darwinCtx({ texts: ['“~/Downloads/报价单.pdf”'] }), darwinOptions());
    expect(r.via).toBe('message');
  });

  it('文件在~/Documents/NFC-文稿探针.txt，重点看第1段 → 命中', () => {
    const r = isDesignated(
      '~/Documents/NFC-文稿探针.txt',
      darwinCtx({ texts: ['文件在~/Documents/NFC-文稿探针.txt，重点看第1段'] }),
      darwinOptions(),
    );
    expect(r.via).toBe('message');
    expect(r.matched).toBe('~/Documents/NFC-文稿探针.txt');
  });

  it('孪生路径：/Volumes/备份盘/Users/我/Desktop/x.pdf 不放开 ~/Desktop/x.pdf', () => {
    const r = isDesignated(
      '~/Desktop/x.pdf',
      darwinCtx({ texts: ['/Volumes/备份盘/Users/我/Desktop/x.pdf'] }),
      darwinOptions(),
    );
    expect(r.via).toBe('none');
  });

  it('~/Library缓存，清理一下 → 目标 ~/Library/Caches/x 不命中', () => {
    const r = isDesignated('~/Library/Caches/x', darwinCtx({ texts: ['~/Library缓存，清理一下'] }), darwinOptions());
    expect(r.via).toBe('none');
  });

  it('只写主目录本身（~、$HOME、/Users/我）任何目标都不命中', () => {
    const targets = ['~/Desktop/a.pdf', '/Users/我/x', '/Users/我/Desktop/b.pdf'];
    for (const text of ['帮我看下~', '帮我看下$HOME', '帮我看下/Users/我']) {
      for (const target of targets) {
        expect(viaOf(target, darwinCtx({ texts: [text] }), darwinOptions())).toBe('none');
      }
    }
  });

  it('~/Downloads2/x → 目标 ~/Downloads/a.pdf 不命中（兄弟前缀）', () => {
    expect(viaOf('~/Downloads/a.pdf', darwinCtx({ texts: ['~/Downloads2/x 下载好了'] }), darwinOptions())).toBe('none');
  });

  it('macOS 大小写不敏感', () => {
    expect(viaOf('~/Desktop/a.pdf', darwinCtx({ texts: ['帮我看~/desktop/A.PDF'] }), darwinOptions())).toBe('message');
  });

  it('Linux 大小写敏感', () => {
    const linuxCtx: DesignationContext = { platform: 'linux', home: '/home/wia', texts: ['帮我看~/desktop/x.pdf'] };
    expect(viaOf('/home/wia/Desktop/x.pdf', linuxCtx)).toBe('none');
    expect(viaOf('/home/wia/Desktop/x.pdf', { ...linuxCtx, texts: ['帮我看~/Desktop/x.pdf'] })).toBe('message');
  });

  it('Windows 反斜杠与 %USERPROFILE%', () => {
    const winCtx: DesignationContext = { platform: 'win32', home: 'C:/Users/我', texts: [] };
    const winOptions = () => defaultLooseAncestors({ platform: 'win32', home: 'C:/Users/我' });
    expect(
      viaOf('C:/Users/我/Desktop/a.pdf', { ...winCtx, texts: ['帮我看%USERPROFILE%\\Desktop\\a.pdf'] }, { looseAncestors: winOptions() }),
    ).toBe('message');
    expect(
      viaOf('C:/Users/我/Desktop/b.pdf', { ...winCtx, texts: ['看看C:\\Users\\我\\Desktop\\b.pdf'] }, { looseAncestors: winOptions() }),
    ).toBe('message');
  });

  it('darwin 的 $HOME 与 ${HOME} 写法命中', () => {
    expect(viaOf('~/Desktop/c.pdf', darwinCtx({ texts: ['配置在$HOME/Desktop/c.pdf里'] }), darwinOptions())).toBe('message');
    expect(viaOf('~/Desktop/d.pdf', darwinCtx({ texts: ['配置在${HOME}/Desktop/d.pdf里'] }), darwinOptions())).toBe('message');
  });

  it('file:///Users/我/x.pdf 命中', () => {
    expect(viaOf('/Users/我/x.pdf', darwinCtx({ texts: ['文件在file:///Users/我/x.pdf'] }), darwinOptions())).toBe('message');
  });

  it('homeReal 写法命中并归一到 home 写法', () => {
    const r = isDesignated(
      '~/Downloads/b.txt',
      darwinCtx({ texts: ['文件在/System/Volumes/Data/Users/我/Downloads/b.txt'] }),
      darwinOptions(),
    );
    expect(r.via).toBe('message');
    expect(r.ancestor).toBe('/Users/我/Downloads/b.txt');
  });

  describe('结构化来源', () => {
    it('目标在 structuralRoots 之下 → structural', () => {
      const ctx = darwinCtx({ texts: [], structuralRoots: ['/Users/我/项目A'] });
      const r = isDesignated('/Users/我/项目A/src/a.ts', ctx, darwinOptions());
      expect(r.via).toBe('structural');
      expect(r.ancestor).toBe('/Users/我/项目A');
    });

    it('仅前缀相似不命中（项目A ≠ 项目A2）', () => {
      const ctx = darwinCtx({ texts: [], structuralRoots: ['/Users/我/项目A'] });
      expect(viaOf('/Users/我/项目A2/src/a.ts', ctx, darwinOptions())).toBe('none');
    });

    it('structuralRoots 等于主目录或其上级时被忽略', () => {
      expect(viaOf('/Users/我/Desktop/x.pdf', darwinCtx({ structuralRoots: ['/Users/我'] }), darwinOptions())).toBe('none');
      expect(viaOf('/Users/我/Desktop/x.pdf', darwinCtx({ structuralRoots: ['/Users'] }), darwinOptions())).toBe('none');
    });
  });

  it('looseAncestors 由调用方注入：不传则上级后粘文字不算，传了才算', () => {
    const ctx = darwinCtx({ texts: ['把~/Desktop的东西移到别处'] });
    expect(viaOf('~/Desktop/b.pdf', ctx)).toBe('none');
    expect(viaOf('~/Desktop/b.pdf', ctx, darwinOptions())).toBe('message');
  });

  it('prepareContext 跨轮复用 previous 缓存，判定结果与全新预备一致', () => {
    const opts = darwinOptions();
    const turn1 = darwinCtx({ texts: ['帮我看~/Desktop/a.pdf'] });
    const prepared1 = prepareContext(turn1, opts);
    const turn2Ctx = darwinCtx({ texts: ['帮我看~/Desktop/a.pdf', '再看看~/Downloads/报价单.pdf'] });
    const prepared2Cached = prepareContext(turn2Ctx, opts, prepared1);
    const prepared2Fresh = prepareContext(turn2Ctx, opts);
    for (const target of ['~/Desktop/a.pdf', '~/Desktop/b.pdf', '~/Downloads/报价单.pdf', '~/Library/Caches/x']) {
      expect(isDesignated(target, prepared2Cached)).toEqual(isDesignated(target, prepared2Fresh));
    }
    // 预备上下文直接判定（同一 opts 引用复用，不重预备）
    const r = isDesignated('~/Downloads/报价单.pdf', prepared2Fresh);
    expect(r.via).toBe('message');
    expect((prepared2Fresh as unknown as { textMemo: Map<string, unknown> }).textMemo.size).toBe(2);
  });
});

// ───────────────────────── 健壮性 ─────────────────────────

describe('健壮性：畸形输入不抛异常（一律返回 none）', () => {
  it('target 不是字符串', () => {
    const ctx = darwinCtx({ texts: ['~/Desktop/a.pdf'] });
    for (const bad of [null, 42, {}, ['~/Desktop/a.pdf'], undefined]) {
      const r = isDesignated(bad as unknown as string, ctx, darwinOptions());
      expect(r.via).toBe('none');
    }
  });

  it('target 是相对路径', () => {
    expect(viaOf('Desktop/a.pdf', darwinCtx({ texts: ['帮我看Desktop/a.pdf'] }), darwinOptions())).toBe('none');
  });

  it('ctx 缺失或字段畸形', () => {
    const targets = ['~/Desktop/a.pdf', '/Users/我/Desktop/a.pdf'];
    for (const bad of [undefined, null, {}, { platform: 'win32' }, { home: 42, texts: 'x' }, { platform: 'darwin', home: HOME, texts: 42 }, { platform: 'darwin', home: HOME, texts: [], structuralRoots: 42 }]) {
      for (const target of targets) {
        const r = isDesignated(target, bad as unknown as DesignationContext, darwinOptions());
        expect(r.via).toBe('none');
      }
    }
  });

  it('texts 里的非字符串项被跳过（messageIndex 是过滤后有效消息的下标）', () => {
    const ctx = {
      platform: 'darwin',
      home: HOME,
      texts: [null, 42, {}, '帮我看~/Desktop/a.pdf'] as unknown as string[],
    } as DesignationContext;
    expect(viaOf('~/Desktop/a.pdf', ctx, darwinOptions())).toBe('message');
    expect(isDesignated('~/Desktop/a.pdf', ctx, darwinOptions()).messageIndex).toBe(0);
  });

  it('ctx getter 抛异常 → 返回 none 而不抛', () => {
    const bad = {
      get platform(): DesignationContext['platform'] {
        throw new Error('boom');
      },
      home: HOME,
      texts: [],
    };
    const r = isDesignated('/Users/我/Desktop/a.pdf', bad as unknown as DesignationContext, darwinOptions());
    expect(r.via).toBe('none');
    expect(r.reason?.startsWith('internal-error')).toBe(true);
  });

  it('伪造的预备上下文按原始 ctx 处理，不抛异常', () => {
    const forged = { platform: 5, home: {}, texts: 7 };
    expect(viaOf('/Users/我/Desktop/a.pdf', forged as unknown as DesignationContext, darwinOptions())).toBe('none');
  });

  it('主目录本身及其上级、盘根永不免问', () => {
    const opts = darwinOptions();
    const ctx = darwinCtx({ texts: ['看看/Users/我', '看看/ 和 /Users'] });
    for (const target of ['/Users/我', '/Users', '/', '/Users/我/Desktop']) {
      expect(viaOf(target, ctx, opts)).toBe('none');
    }
  });
});

// ───────────────────────── 性能 ─────────────────────────

describe('性能：20 条 × 2 万字消息', () => {
  it('预热后单次判定与复用缓存的下一轮都 < 5ms', () => {
    const filler = '这是一段两万字级别长消息的填充内容，用来撑起消息体积。'.repeat(2400); // ≈ 26400 字
    const texts: string[] = [];
    for (let i = 0; i < 20; i++) {
      const anchor = i % 2 === 0 ? `其中一份材料在~/Desktop/报告${i}.pdf，请查收。` : '';
      texts.push((anchor + filler).slice(0, 20000));
    }
    const opts = darwinOptions();
    const warm = prepareContext(darwinCtx({ texts }), opts); // 冷归一一次，不计入判定预算

    const targets = Array.from({ length: 10 }, (_, i) => `~/Desktop/报告${i * 2}.pdf`);
    const t0 = performance.now();
    for (const target of targets) {
      expect(viaOf(target, warm)).toBe('message');
    }
    const perCall = (performance.now() - t0) / targets.length;

    // 下一轮：滑动窗口（19 旧 + 1 新），previous 复用按原文缓存
    const nextTexts = [...texts.slice(1), '新的消息提到~/Downloads/报价单.pdf'];
    const t1 = performance.now();
    const warm2 = prepareContext(darwinCtx({ texts: nextTexts }), opts, warm);
    const r: DesignationVia = isDesignated('~/Downloads/报价单.pdf', warm2).via;
    const turn2 = performance.now() - t1;
    expect(r).toBe('message');

    expect(perCall).toBeLessThan(5);
    expect(turn2).toBeLessThan(5);
    console.log(`perf: 预热后单次判定 ${perCall.toFixed(3)}ms；复用缓存的下一轮（19 旧 + 1 新）共 ${turn2.toFixed(3)}ms`);
  });
});

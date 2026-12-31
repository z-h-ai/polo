/**
 * POO-608 — 脑子工具面声明句（brain-prompt.ts，SA-C1-02/03/04/05）
 *
 * 五个既有授予面（空、四读、四读加改写、全部、仅命令）的句子**独立手写**
 * 期望值（不从被测函数反推），逐字节钉住——现有运行路径字节不变；其余
 * 128 − 5 个子集走枚举句；含命令不含改写时追加固定尾句（只用于枚举句）；
 * isBrainToolDisclosureLine 对全部 128 子集识别（替换手抄清单），amend 追
 * 加的降级说明与尾注不被识别为声明句。
 *
 * 三档匿名派发的整份 buildBrainSystemPrompt 金样（改前录制）钉在
 * delegate-coordinator-brain-prompt-golden.test.ts（函数在 server-core，
 * 避免 shared 反向依赖）；本文件钉声明句本体。
 */
import { describe, expect, it } from 'bun:test';
import {
  amendBrainSystemPromptForGrantedSurface,
  brainToolDisclosureLine,
  isBrainToolDisclosureLine,
} from '../delegate/brain-prompt.ts';
import { SUB_AGENT_TOOL_NAMES, type BrainToolKind } from '../delegate/toolset.ts';

/** 既有五个授予面的句子（改前逐字抄录——独立手写期望，不引用实现常量）。 */
const LEGACY_DISCLOSURE = {
  none: 'You have NO file tools in this environment. Use ONLY the data-source tools you were given; report what you could not read directly instead of retrying.',
  readOnly: 'You may ONLY use the read-only tools you were given (read files, search, list directories, read connected data sources).',
  readWrite: 'Use ONLY the tools you were given (read files, search, list directories, read connected data sources, and edit/write files). Write access is fenced to the working directory: paths outside it are denied — report the boundary instead of retrying.',
  all: 'Use ONLY the tools you were given (read files, search, list directories, read connected data sources, edit/write files, and shell commands). Write access is fenced to the working directory: paths outside it are denied — report the boundary instead of retrying. Shell commands run with the working directory as their cwd; the file fence binds the FILE tools only — commands themselves are not path-fenced and can reach anything the host user can, including the network.',
  shellOnly: 'You have NO file tools in this environment. Use ONLY the shell and the data-source tools you were given; report what you could not read directly instead of retrying. Shell commands run with the working directory as their cwd.',
} as const;

/** 固定尾句（计划原文照抄；只用于枚举句）。 */
const SHELL_WITHOUT_WRITE_TAIL = 'You have NO file-editing tools and must not change files by any means, shell commands included — use commands only to inspect (for example read-only git commands); if the task needs a change, report exactly what should change instead.';

const FOUR_READS: BrainToolKind[] = ['read', 'grep', 'find', 'ls'];
const ALL_KINDS: readonly BrainToolKind[] = [...SUB_AGENT_TOOL_NAMES];

describe('SA-C1-02 — 五个既有授予面的声明句逐字节保留', () => {
  it('空清单 → 既有「无文件工具」句', () => {
    expect(brainToolDisclosureLine({ kinds: [] })).toBe(LEGACY_DISCLOSURE.none);
  });

  it('四读 → 既有只读句', () => {
    expect(brainToolDisclosureLine({ kinds: FOUR_READS })).toBe(LEGACY_DISCLOSURE.readOnly);
  });

  it('四读加改写 → 既有写句', () => {
    expect(brainToolDisclosureLine({ kinds: [...FOUR_READS, 'edit', 'write'] })).toBe(LEGACY_DISCLOSURE.readWrite);
  });

  it('全部七件 → 既有命令句', () => {
    expect(brainToolDisclosureLine({ kinds: ALL_KINDS })).toBe(LEGACY_DISCLOSURE.all);
  });

  it('仅命令 [bash] → 既有「仅命令」句（逐字节保留，不追加尾句）', () => {
    const line = brainToolDisclosureLine({ kinds: ['bash'] });
    expect(line).toBe(LEGACY_DISCLOSURE.shellOnly);
    // 固定尾句只用于枚举句：既有「仅命令」句不追加（复核修订第 10 条）。
    expect(line).not.toContain('NO file-editing tools');
    expect(line).not.toContain(SHELL_WITHOUT_WRITE_TAIL);
  });
});

describe('SA-C1-05 — 枚举句（清单驱动的新组合）', () => {
  it('[edit]：已授予只有 edit files；Not available 列其余六种；不出现 read files 的授予表述', () => {
    const line = brainToolDisclosureLine({ kinds: ['edit'] });
    // 整句手写钉住（期望值独立，不从被测函数反推）。含改写 → 追加围栏句
    // （计划：按是否有改写追加围栏句）。
    expect(line).toBe('Use ONLY the tools you were given (edit files, read connected data sources). Not available here: read, grep, find, ls, write, bash. Write access is fenced to the working directory: paths outside it are denied — report the boundary instead of retrying.');
    expect(line).not.toContain('read files');
    expect(line).not.toContain('edit/write files');
    // 无命令：不追加命令句，也不追加尾句（尾句只用于含命令不含改写的枚举句）。
    expect(line).not.toContain('Shell commands');
    expect(line).not.toContain('NO file-editing tools');
  });

  it('四读加命令 [read,grep,find,ls,bash]：枚举句 + 命令句 + 固定尾句（SA-C1-04）', () => {
    const line = brainToolDisclosureLine({ kinds: [...FOUR_READS, 'bash'] });
    expect(line).toBe('Use ONLY the tools you were given (read files, search, list directories, shell commands, read connected data sources). Not available here: edit, write. Shell commands run with the working directory as their cwd; the file fence binds the FILE tools only — commands themselves are not path-fenced and can reach anything the host user can, including the network. You have NO file-editing tools and must not change files by any means, shell commands included — use commands only to inspect (for example read-only git commands); if the task needs a change, report exactly what should change instead.');
    // SA-C1-04：含 NO file-editing tools；不含授予 edit/write 的表述。
    expect(line).toContain('NO file-editing tools');
    expect(line).not.toContain('edit files');
    expect(line).not.toContain('write files');
    expect(line).not.toContain('edit/write files');
  });

  it('枚举句含命令含改写：围栏句 + 命令句，无固定尾句（有改写不需要）', () => {
    const line = brainToolDisclosureLine({ kinds: ['edit', 'write', 'bash'] });
    expect(line).toContain('Use ONLY the tools you were given (edit/write files, shell commands, read connected data sources)');
    expect(line).toContain('Write access is fenced to the working directory');
    expect(line).toContain('Shell commands run with the working directory as their cwd');
    expect(line).not.toContain('NO file-editing tools');
  });

  it('枚举句声明已授予类别：[grep] 得 search，缺失六种按规范序', () => {
    const line = brainToolDisclosureLine({ kinds: ['grep'] });
    expect(line).toContain('(search, read connected data sources)');
    expect(line).toContain('Not available here: read, find, ls, edit, write, bash.');
  });

  it('声明句恒单行（amend 的逐行定位依赖这个形状）', () => {
    for (let mask = 0; mask < 128; mask++) {
      const kinds = ALL_KINDS.filter((_, i) => (mask & (1 << i)) !== 0);
      expect(brainToolDisclosureLine({ kinds }).split('\n')).toHaveLength(1);
    }
  });
});

describe('SA-C1-03 — isBrainToolDisclosureLine 对全部 128 子集识别', () => {
  it('每个子集的声明句都被识别，且 128 句互不相同', () => {
    const sentences = new Set<string>();
    for (let mask = 0; mask < 128; mask++) {
      const kinds = ALL_KINDS.filter((_, i) => (mask & (1 << i)) !== 0);
      const line = brainToolDisclosureLine({ kinds });
      expect(isBrainToolDisclosureLine(line)).toBe(true);
      sentences.add(line);
    }
    expect(sentences.size).toBe(128);
  });

  it('amend 追加的降级说明与尾注不被识别为声明句', () => {
    const prompt = [
      'You are a one-shot research sub-brain working on a single delegated item.',
      LEGACY_DISCLOSURE.all,
      'brief line',
    ].join('\n');
    const { prompt: amended } = amendBrainSystemPromptForGrantedSurface(prompt, []);
    const lines = amended.split('\n');
    const reduced = lines.find(line => line.startsWith('Your requested tool surface was REDUCED'))!;
    const tailNote = lines.find(line => line.startsWith('Finally: a capability brief above'))!;
    expect(isBrainToolDisclosureLine(reduced)).toBe(false);
    expect(isBrainToolDisclosureLine(tailNote)).toBe(false);
    // 枚举句的固定尾句（整行含枚举句时是声明句；单独一行不是）。
    expect(isBrainToolDisclosureLine(SHELL_WITHOUT_WRITE_TAIL)).toBe(false);
  });

  it('非声明句的普通行不误识别', () => {
    expect(isBrainToolDisclosureLine('Use ONLY the tools you were given.')).toBe(false);
    expect(isBrainToolDisclosureLine('You may ONLY use the read-only tools you were given (read files).')).toBe(false);
    expect(isBrainToolDisclosureLine('')).toBe(false);
  });
});

describe('amendBrainSystemPromptForGrantedSurface — 原位替换（128 子集识别）', () => {
  it('授予面与计划一致：原样返回，degraded false', () => {
    const prompt = ['head', LEGACY_DISCLOSURE.readOnly, 'tail'].join('\n');
    const result = amendBrainSystemPromptForGrantedSurface(prompt, FOUR_READS);
    expect(result).toEqual({ prompt, degraded: false });
  });

  it('降级（全家族被剥）：声明句原位替换为空清单句 + REDUCED 说明 + 尾注压 brief', () => {
    const prompt = [
      'You are a one-shot research sub-brain working on a single delegated item.',
      LEGACY_DISCLOSURE.all,
      'brief line',
    ].join('\n');
    const result = amendBrainSystemPromptForGrantedSurface(prompt, []);
    expect(result.degraded).toBe(true);
    const lines = result.prompt.split('\n');
    expect(lines[1]).toBe(LEGACY_DISCLOSURE.none);
    expect(lines[2]).toContain('REDUCED');
    // 尾注排在 brief 之后（POO-563）。
    const tailIndex = lines.findIndex(line => line.startsWith('Finally: a capability brief above'));
    expect(tailIndex).toBeGreaterThan(lines.indexOf('brief line'));
  });

  it('四读声明句 + 生效清单 [四读+bash]：枚举句 + 尾句替换（纯函数行为；C2 起 worker 按生效清单传入）', () => {
    const prompt = ['head', LEGACY_DISCLOSURE.readOnly, 'brief'].join('\n');
    const result = amendBrainSystemPromptForGrantedSurface(prompt, [...FOUR_READS, 'bash']);
    expect(result.degraded).toBe(true);
    const lines = result.prompt.split('\n');
    const replacement = brainToolDisclosureLine({ kinds: [...FOUR_READS, 'bash'] });
    expect(lines[1]).toBe(replacement);
    expect(lines[1]).toContain('NO file-editing tools');
    expect(lines[2]).toContain('REDUCED');
  });

  it('清单驱动的枚举声明句也能被定位替换（手抄清单时代会漏的形状）', () => {
    const narrow = brainToolDisclosureLine({ kinds: ['read', 'grep'] });
    const prompt = ['head', narrow, 'brief'].join('\n');
    const result = amendBrainSystemPromptForGrantedSurface(prompt, []);
    expect(result.degraded).toBe(true);
    expect(result.prompt.split('\n')[1]).toBe(LEGACY_DISCLOSURE.none);
  });

  it('无可识别声明句（外来单行提示词）：原样返回', () => {
    const prompt = 'a single foreign line';
    expect(amendBrainSystemPromptForGrantedSurface(prompt, []))
      .toEqual({ prompt, degraded: false });
  });
});

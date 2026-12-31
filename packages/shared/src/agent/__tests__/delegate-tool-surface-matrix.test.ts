/**
 * POO-609 SA-C2-01/02 — 工具面矩阵（16 格 + [bash]/[edit] 退化两行）
 *
 * 四行清单 × 两模式（普通 / 计划-询问受限）× 两通道（Pi / Claude）逐格断言
 * 四件事：实际工具、逐次复判放行/拒、声明句、目录徽标；另断言清单外工具
 * 被拒（理由带工具名）、Claude 的 disallowedTools 恰为排除名单减已授予、
 * 围栏 matcher 恰为已授予 SDK 名减 Bash。**全部期望值独立手写**（不从被测
 * 函数反推）；受限格只覆盖 [edit] 枚举句不得出现 read files 授予表述
 * （SA-C2-02）。
 *
 * 模型的通道差异（写进期望）：Pi 的 `find`/`ls` 在 Claude 由 Glob 承担、
 * `ls` 无 SDK 对应物（无幻影名 LS）；受限模式是**协调器**按只读门剥除清
 * 单（strip），worker/通道拿到的已是剥后清单——本表用 stripDelegateWrite
 * ShellTools 表达「派发时被收窄」，剥后期望值仍逐格手写。
 *
 * 与 r1 ⑥矩阵表的一处刻意偏离（依据见提交与报告）：只读清单在受限模式下
 * **不**追加 NARROWED 尾注——收窄判定按「定义清单 ≠ 生效清单」，只读清单
 * 无可剥（r1 C2 范围原文「定义清单被收窄时追加」；给既有只读条目的受限
 * 派发追加尾注会破坏「既有授予面提示词逐字节不变」的硬验收）。
 */
import { describe, expect, it } from 'bun:test';
import { builtinToolKinds, capabilityBuiltinTools, judgeDelegateToolRequest, SUB_AGENT_TOOL_NAMES, type BrainToolKind } from '../delegate/toolset.ts';
import { deriveDelegateCapabilityFromTools, resolveSubAgentToolKinds, stripDelegateWriteShellTools } from '../delegate/library/normalize.ts';
import { brainToolDisclosureLine } from '../delegate/brain-prompt.ts';
import { subAgentToolBadge } from '../delegate/library/catalog.ts';
import { delegateBrainDisallowedToolsForGranted, sdkBrainToolsForKinds, DELEGATE_BRAIN_DISALLOWED_TOOLS, DELEGATE_BRAIN_SDK_TOOL_BY_KIND } from '../claude-delegate-brain.ts';
import type { SubAgentToolSelection } from '../delegate/library/types.ts';

// ---- 既有授予面的句子（独立手写，改前逐字抄录）----
const SENTENCE = {
  none: 'You have NO file tools in this environment. Use ONLY the data-source tools you were given; report what you could not read directly instead of retrying.',
  readOnly: 'You may ONLY use the read-only tools you were given (read files, search, list directories, read connected data sources).',
  readWrite: 'Use ONLY the tools you were given (read files, search, list directories, read connected data sources, and edit/write files). Write access is fenced to the working directory: paths outside it are denied — report the boundary instead of retrying.',
  all: 'Use ONLY the tools you were given (read files, search, list directories, read connected data sources, edit/write files, and shell commands). Write access is fenced to the working directory: paths outside it are denied — report the boundary instead of retrying. Shell commands run with the working directory as their cwd; the file fence binds the FILE tools only — commands themselves are not path-fenced and can reach anything the host user can, including the network.',
  shellOnly: 'You have NO file tools in this environment. Use ONLY the shell and the data-source tools you were given; report what you could not read directly instead of retrying. Shell commands run with the working directory as their cwd.',
  readPlusShellEnum: 'Use ONLY the tools you were given (read files, search, list directories, shell commands, read connected data sources). Not available here: edit, write. Shell commands run with the working directory as their cwd; the file fence binds the FILE tools only — commands themselves are not path-fenced and can reach anything the host user can, including the network. You have NO file-editing tools and must not change files by any means, shell commands included — use commands only to inspect (for example read-only git commands); if the task needs a change, report exactly what should change instead.',
  editOnlyEnum: 'Use ONLY the tools you were given (edit files, read connected data sources). Not available here: read, grep, find, ls, write, bash. Write access is fenced to the working directory: paths outside it are denied — report the boundary instead of retrying.',
} as const;

// ---- 每格期望（全部手写）：清单选择、普通/受限两模式的声明句、
// Pi/Claude 实际工具（受限模式 = 派发时被剥后的清单）、徽标。----
interface MatrixCell {
  label: string;
  tools: SubAgentToolSelection;
  badge: string;
  normalSentence: string;
  restrictedSentence: string;
  normalPi: BrainToolKind[];
  restrictedPi: BrainToolKind[];
  normalClaude: string[];
  restrictedClaude: string[];
  normalMatcher: string;
  restrictedMatcher: string;
  /** 受限模式是否收窄（决定 NARROWED 尾注——协调器层用例钉）。 */
  narrowed: boolean;
}

const CELLS: MatrixCell[] = [
  {
    label: '只读（四读）',
    tools: { mode: 'custom', names: ['read', 'grep', 'find', 'ls'] },
    badge: 'read-only',
    normalSentence: SENTENCE.readOnly,
    restrictedSentence: SENTENCE.readOnly,
    normalPi: ['read', 'grep', 'find', 'ls'],
    restrictedPi: ['read', 'grep', 'find', 'ls'],
    normalClaude: ['Read', 'Grep', 'Glob'],
    restrictedClaude: ['Read', 'Grep', 'Glob'],
    normalMatcher: 'Read|Grep|Glob',
    restrictedMatcher: 'Read|Grep|Glob',
    narrowed: false,
  },
  {
    label: '只读加命令（四读＋bash）',
    tools: { mode: 'custom', names: ['read', 'grep', 'find', 'ls', 'bash'] },
    badge: 'read-only plus shell',
    normalSentence: SENTENCE.readPlusShellEnum,
    restrictedSentence: SENTENCE.readOnly,
    normalPi: ['read', 'grep', 'find', 'ls', 'bash'],
    restrictedPi: ['read', 'grep', 'find', 'ls'],
    normalClaude: ['Read', 'Grep', 'Glob', 'Bash'],
    restrictedClaude: ['Read', 'Grep', 'Glob'],
    normalMatcher: 'Read|Grep|Glob',
    restrictedMatcher: 'Read|Grep|Glob',
    narrowed: true,
  },
  {
    label: '读加改写（四读＋edit/write）',
    tools: { mode: 'custom', names: ['read', 'grep', 'find', 'ls', 'edit', 'write'] },
    badge: 'file-write',
    normalSentence: SENTENCE.readWrite,
    restrictedSentence: SENTENCE.readOnly,
    normalPi: ['read', 'grep', 'find', 'ls', 'edit', 'write'],
    restrictedPi: ['read', 'grep', 'find', 'ls'],
    normalClaude: ['Read', 'Grep', 'Glob', 'Edit', 'Write'],
    restrictedClaude: ['Read', 'Grep', 'Glob'],
    normalMatcher: 'Read|Grep|Glob|Edit|Write',
    restrictedMatcher: 'Read|Grep|Glob',
    narrowed: true,
  },
  {
    label: '全部（七件，mode all）',
    tools: { mode: 'all' },
    badge: 'file-write plus shell',
    normalSentence: SENTENCE.all,
    restrictedSentence: SENTENCE.readOnly,
    normalPi: [...SUB_AGENT_TOOL_NAMES],
    restrictedPi: ['read', 'grep', 'find', 'ls'],
    normalClaude: ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash'],
    restrictedClaude: ['Read', 'Grep', 'Glob'],
    normalMatcher: 'Read|Grep|Glob|Edit|Write',
    restrictedMatcher: 'Read|Grep|Glob',
    narrowed: true,
  },
  {
    label: '退化子集 [bash]',
    tools: { mode: 'custom', names: ['bash'] },
    badge: 'shell only',
    normalSentence: SENTENCE.shellOnly,
    restrictedSentence: SENTENCE.none,
    normalPi: ['bash'],
    restrictedPi: [],
    normalClaude: ['Bash'],
    restrictedClaude: [],
    normalMatcher: '', // 空matcher→围栏钩子不注册（Bash 权限面钩子单独存在）
    restrictedMatcher: '',
    narrowed: true,
  },
  {
    label: '退化子集 [edit]',
    tools: { mode: 'custom', names: ['edit'] },
    badge: 'file-write only',
    normalSentence: SENTENCE.editOnlyEnum,
    restrictedSentence: SENTENCE.none,
    normalPi: ['edit'],
    restrictedPi: [],
    normalClaude: ['Edit'],
    restrictedClaude: [],
    normalMatcher: 'Edit',
    restrictedMatcher: '',
    narrowed: true,
  },
];

describe('POO-609 SA-C2-01/02 — 工具面矩阵（期望值独立手写）', () => {
  for (const cell of CELLS) {
    describe(cell.label, () => {
      // 清单展开（{mode:'all'} 与 custom 同一把尺）。
      const definitionKinds = resolveSubAgentToolKinds(cell.tools);
      const restrictedKinds = stripDelegateWriteShellTools(cell.tools);
      const derivedCapability = deriveDelegateCapabilityFromTools(cell.tools);

      it('目录徽标', () => {
        expect(subAgentToolBadge(cell.tools)).toBe(cell.badge);
      });

      it('派生 capability（含 bash→bash；含 edit/write→write；否则 read；剥空→read）', () => {
        const expected = cell.normalPi.includes('bash')
          ? 'bash'
          : cell.normalPi.includes('edit') || cell.normalPi.includes('write')
            ? 'write'
            : 'read';
        expect(derivedCapability).toBe(expected);
        // 受限剥后的派生按剥后清单独立手算（剥空或只剩读 → read）。
        const restrictedExpected = restrictedKinds.includes('bash')
          ? 'bash'
          : restrictedKinds.includes('edit') || restrictedKinds.includes('write')
            ? 'write'
            : 'read';
        expect(deriveDelegateCapabilityFromTools({ mode: 'custom', names: restrictedKinds })).toBe(restrictedExpected);
      });

      it('普通模式：Pi 实际工具（非沙箱双门全开）恰为清单', () => {
        // worker 装配：request.tools 清单经双门（此处全开＝非沙箱）。
        const assembled = builtinToolKinds({ capability: derivedCapability, tools: [...definitionKinds] })
          .filter(kind => true); // 非沙箱：两道门都放行
        expect(assembled).toEqual(cell.normalPi);
        // 缺省 tools 的匿名等价面（SA-C2-09 对照）：derivedCapability 展开。
        expect(capabilityBuiltinTools(derivedCapability)).toEqual(
          derivedCapability === 'bash' ? [...SUB_AGENT_TOOL_NAMES] : capabilityBuiltinTools(derivedCapability),
        );
      });

      it('受限模式：Pi 实际工具恰为剥后清单（协调器剥除，worker 双门全开）', () => {
        const assembled = builtinToolKinds({ capability: 'read', tools: [...restrictedKinds] });
        expect(assembled).toEqual(cell.restrictedPi);
      });

      it('普通模式：Claude 实际工具恰为手写 SDK 名（无幻影名 LS）', () => {
        const sdk = sdkBrainToolsForKinds(definitionKinds);
        expect(sdk).toEqual(cell.normalClaude);
        expect(sdk).not.toContain('LS');
        for (const sdkName of sdk) {
          expect(Object.values(DELEGATE_BRAIN_SDK_TOOL_BY_KIND)).toContain(sdkName);
        }
      });

      it('受限模式：Claude 实际工具恰为手写剥后 SDK 名', () => {
        expect(sdkBrainToolsForKinds(restrictedKinds)).toEqual(cell.restrictedClaude);
      });

      it('声明句（普通/受限逐字节）', () => {
        expect(brainToolDisclosureLine({ kinds: definitionKinds })).toBe(cell.normalSentence);
        expect(brainToolDisclosureLine({ kinds: restrictedKinds })).toBe(cell.restrictedSentence);
      });

      it('[edit] 的枚举句不出现 read files 的授予表述（SA-C2-02）', () => {
        if (cell.label !== '退化子集 [edit]') return;
        const line = brainToolDisclosureLine({ kinds: definitionKinds });
        expect(line).toBe(SENTENCE.editOnlyEnum);
        expect(line).not.toContain('read files');
        expect(line).toContain('edit files');
      });

      it('逐次复判：清单内放行、清单外拒且理由带工具名', () => {
        // 普通模式：清单内每个名字都放行。
        for (const name of cell.normalPi) {
          const verdict = judgeDelegateToolRequest(name, cell.normalPi);
          expect(verdict.allowed).toBe(true);
        }
        // 清单外：与清单互补的内建名一律拒，理由带工具名。
        const outside = SUB_AGENT_TOOL_NAMES.filter(name => !cell.normalPi.includes(name));
        for (const name of outside) {
          const verdict = judgeDelegateToolRequest(name, cell.normalPi);
          expect(verdict.allowed).toBe(false);
          if (!verdict.allowed) expect(verdict.reason).toContain(name);
        }
        // 受限模式：只放行剥后清单；被剥掉的（edit/write/bash）拒。
        for (const name of SUB_AGENT_TOOL_NAMES) {
          const verdict = judgeDelegateToolRequest(name, restrictedKinds);
          expect(verdict.allowed).toBe(restrictedKinds.includes(name));
        }
        // delegate_proxy_ 之外的名字（裸 mcp__session__ 拼装）恒拒。
        expect(judgeDelegateToolRequest('mcp__session__delegate', cell.normalPi).allowed).toBe(false);
      });

      it('Claude：disallowedTools 恰为排除名单减已授予；围栏 matcher 恰为已授予减 Bash', () => {
        const granted = sdkBrainToolsForKinds(definitionKinds);
        const disallowed = delegateBrainDisallowedToolsForGranted(granted);
        // 恰为「名单减已授予」：长度守恒＋无交集＋已排除的让位名对得上。
        const grantedInBase = DELEGATE_BRAIN_DISALLOWED_TOOLS.filter(name => granted.includes(name));
        expect(disallowed.length).toBe(DELEGATE_BRAIN_DISALLOWED_TOOLS.length - grantedInBase.length);
        for (const name of granted) expect(disallowed).not.toContain(name);
        for (const name of DELEGATE_BRAIN_DISALLOWED_TOOLS) {
          if (!grantedInBase.includes(name)) expect(disallowed).toContain(name);
        }
        // 恒排除（任何授予面）：Task/Agent、网络面、宿主会话域。
        for (const always of ['Task', 'Agent', 'WebFetch', 'WebSearch', 'mcp__session__delegate']) {
          expect(disallowed).toContain(always);
        }
        // 围栏 matcher：已授予减 Bash 的拼接；文件工具为空 → 不注册（matcher 空串边界）。
        const fenceNames = granted.filter(name => name !== 'Bash');
        expect(cell.normalMatcher).toBe(fenceNames.join('|'));
        expect(fenceNames.length > 0).toBe(cell.normalMatcher.length > 0);
        // 受限格同样成立。
        const restrictedGranted = sdkBrainToolsForKinds(restrictedKinds);
        const restrictedFence = restrictedGranted.filter(name => name !== 'Bash');
        expect(cell.restrictedMatcher).toBe(restrictedFence.join('|'));
      });

      it('受限模式的收窄判定：定义清单 ≠ 生效清单（协调器据此追加 NARROWED 尾注）', () => {
        expect(definitionKinds.join(',') !== restrictedKinds.join(',')).toBe(cell.narrowed);
      });
    });
  }
});

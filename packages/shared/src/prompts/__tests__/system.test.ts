import { describe, it, expect, mock, beforeEach } from 'bun:test'

// Stub the preferences module so we can toggle `getCoAuthorPreference` per test
// without touching disk. `formatPreferencesForPrompt` is stubbed to '' because
// it's unrelated to the behavior under test here.
let mockIncludeCoAuthoredBy = true
mock.module('../../config/preferences.ts', () => ({
  getCoAuthorPreference: () => mockIncludeCoAuthoredBy,
  formatPreferencesForPrompt: () => '',
}))

// POO-534: the 换脑指引段 reads the admin delegate policy — substituted so the
// tests are deterministic on any machine (the same pattern the compact test
// uses for the browser-tool toggle).
const actualStorage = await import('../../config/storage.ts')
let delegatePolicy: unknown = undefined
mock.module('../../config/storage.ts', () => ({
  ...actualStorage,
  getAdminDelegatePolicy: () => delegatePolicy,
}))

import { formatProjectContextSystemAppend, getSystemPrompt } from '../system'

const GIT_CONVENTIONS_HEADING = '## Git Conventions'
const CO_AUTHOR_TRAILER = 'Co-Authored-By: Polo AI <agents-noreply@polo.ai>'

describe('system prompt guidance', () => {
  it('uses backend-neutral debug log querying guidance (rg/grep via Bash)', () => {
    const prompt = getSystemPrompt(
      undefined,
      { enabled: true, logFilePath: '/tmp/main.log' },
      '/tmp/workspace',
      '/tmp/workspace'
    )

    expect(prompt).toContain('Use Bash with `rg`/`grep` to search logs efficiently:')
    expect(prompt).toContain('rg -n "session" "/tmp/main.log"')
    expect(prompt).not.toContain('Use the Grep tool (if available)')
    expect(prompt).not.toContain('Grep pattern=')
  })

  it('does not mention Grep in call_llm tool-dependency guidance', () => {
    const prompt = getSystemPrompt(undefined, undefined, '/tmp/workspace', '/tmp/workspace')

    expect(prompt).toContain('The subtask needs file/shell tools (for example, Read or Bash)')
    expect(prompt).not.toContain('The subtask needs tools (Read, Bash, Grep)')
  })
})

describe('POO-365 local file access scope guidance', () => {
  const FINDING_FILES_HEADING = '## Finding files'

  /** Slice `text` from one `## Heading` up to the next `## ` heading. */
  function sectionOf(text: string, heading: string): string {
    const start = text.indexOf(heading)
    expect(start, heading).toBeGreaterThanOrEqual(0)
    const rest = text.slice(start)
    const next = rest.slice(heading.length).search(/\n## /)
    return next === -1 ? rest : rest.slice(0, next + heading.length)
  }

  /** POO-425: default and compact presets share the same section wording. */
  function assertFindingFilesGuidance(prompt: string) {
    expect(prompt).toContain(FINDING_FILES_HEADING)
    const section = sectionOf(prompt, FINDING_FILES_HEADING)
    // A named location short-circuits the search.
    expect(section).toContain('If the user says where the file is, search only there')
    // The widened search order, one personal folder at a time.
    expect(section).toContain('~/Downloads, then ~/Desktop, then ~/Documents')
    // When nothing turns up: ask where it probably is, or offer a
    // whole-computer search — never push the file back onto the user.
    expect(section).toContain('ask the user where it probably is')
    expect(section).toContain('search the whole computer')
    // The ban is unconditional: not the way out, not an alternative (a real-client
    // run saw the model offer "drag the file into the chat" after a denial).
    expect(section).toContain('Never offer to have the file attached or dragged into the chat, or its path pasted')
    expect(section).toContain('not as the way out and not as an alternative')
    // Still-valid constraint kept from the previous wording.
    expect(section).toContain('Treat these folders as read-only')
    // Ask-first places are asked in every mode; personal folders are not.
    expect(prompt).toContain('In every mode Polo asks the user first')
    expect(prompt).toContain('Desktop, Documents, Downloads and external volumes are read without asking')
    expect(prompt).toContain('never ask them to attach or drag the file in, or to paste its path')
    // Mode table rows.
    expect(prompt).toContain('Prompts before edits. Read operations run freely.')
    expect(prompt).toContain(
      'Full autonomous execution. No prompts for edits or commands; Polo still asks before a few things (see below).'
    )
    // The old ask-mode-only card wording is gone. The not-contains checks for
    // "are refused with guidance" / "attach" / "paste" are scoped to the
    // Finding files section: the mode paragraph below the table legitimately
    // says unattended sessions "are refused with guidance", and the new
    // wording itself says "attach or paste a file path".
    expect(section).not.toContain('asks the user before the first access')
    expect(section).not.toContain('attach the folder')
    expect(section).not.toContain('paste its full path')
    expect(section).not.toContain('are refused with guidance')
    expect(prompt).not.toContain('Polo asks the user before the first access to each of these folders')
    expect(prompt).not.toContain('In every mode, Polo asks before the first access')
    expect(prompt).not.toContain('Asks only before the first access')
    expect(prompt).not.toContain('which the user confirms')
    expect(prompt).not.toContain('Full autonomous execution. No prompts.')
  }

  it('default prompt carries the Finding files section with the ask-first-everywhere wording', () => {
    const prompt = getSystemPrompt(undefined, undefined, '/tmp/workspace', '/tmp/workspace')

    assertFindingFilesGuidance(prompt)
  })

  it('mini preset stays free of the Finding files section', () => {
    const mini = getSystemPrompt(undefined, undefined, '/tmp/workspace', '/tmp/workspace', 'mini')

    expect(mini).not.toContain(FINDING_FILES_HEADING)
    expect(mini).not.toContain('Treat these folders as read-only')
    expect(mini).not.toContain('In every mode Polo asks the user first')
  })

  it('compact variant carries the same Finding files section', () => {
    const compact = getSystemPrompt(
      undefined,
      undefined,
      '/tmp/workspace',
      '/tmp/workspace',
      undefined,
      undefined,
      undefined,
      { compact: true }
    )

    assertFindingFilesGuidance(compact)
  })
})

describe('POO-367 save-to-project-files routing guidance', () => {
  const SAVING_HEADING = '### Saving plans and files into the project library'
  const UPLOAD_TOOL = 'upload_project_files'
  const NO_RECONFIRM_SENTENCE =
    'Files this session just generated can be uploaded directly — no extra confirmation is needed.'
  const LOCAL_FALLBACK_SENTENCE =
    'If the user only says "save to a file" / "存一下" WITHOUT any project/team/knowledge-base/library wording, keep the file in the session\'s local folder and mention in the reply that it can be uploaded to the project library (project files).'

  function defaultPrompt(): string {
    return getSystemPrompt(undefined, undefined, '/tmp/workspace', '/tmp/workspace')
  }

  it('default prompt routes 保存到项目文件 to upload_project_files with the no-reconfirm and local-fallback rules', () => {
    const prompt = defaultPrompt()

    expect(prompt).toContain(SAVING_HEADING)
    expect(prompt).toContain('the project library, the project files, team files, or the project knowledge base')
    expect(prompt).toContain(UPLOAD_TOOL)
    expect(prompt).toContain(NO_RECONFIRM_SENTENCE)
    expect(prompt).toContain('Uploads record the session as their provenance source automatically')
    expect(prompt).toContain(LOCAL_FALLBACK_SENTENCE)
    // The Finding files section carries the same routing pointer.
    expect(prompt).toContain('saving a plan or file with explicit project/team/library wording')
  })

  it('compact variant carries the same saving guidance (shared section, byte-identical rule)', () => {
    const compact = getSystemPrompt(
      undefined,
      undefined,
      '/tmp/workspace',
      '/tmp/workspace',
      undefined,
      undefined,
      undefined,
      { compact: true }
    )

    expect(compact).toContain(SAVING_HEADING)
    expect(compact).toContain(UPLOAD_TOOL)
    expect(compact).toContain(NO_RECONFIRM_SENTENCE)
    expect(compact).toContain(LOCAL_FALLBACK_SENTENCE)
  })

  it('mini preset stays free of the saving guidance', () => {
    const mini = getSystemPrompt(undefined, undefined, '/tmp/workspace', '/tmp/workspace', 'mini')

    expect(mini).not.toContain(SAVING_HEADING)
    expect(mini).not.toContain(UPLOAD_TOOL)
  })
})

describe('includeCoAuthoredBy handling', () => {
  beforeEach(() => {
    mockIncludeCoAuthoredBy = true
  })

  it('includes the Git Conventions block when the arg is explicitly true', () => {
    const prompt = getSystemPrompt(
      undefined,
      undefined,
      '/tmp/workspace',
      '/tmp/workspace',
      undefined,
      undefined,
      true
    )

    expect(prompt).toContain(GIT_CONVENTIONS_HEADING)
    expect(prompt).toContain(CO_AUTHOR_TRAILER)
  })

  it('omits the Git Conventions block when the arg is explicitly false', () => {
    const prompt = getSystemPrompt(
      undefined,
      undefined,
      '/tmp/workspace',
      '/tmp/workspace',
      undefined,
      undefined,
      false
    )

    expect(prompt).not.toContain(GIT_CONVENTIONS_HEADING)
    expect(prompt).not.toContain(CO_AUTHOR_TRAILER)
  })

  // Regression test for #576: Pi-backed sessions called getSystemPrompt without
  // the 7th arg, and the function silently defaulted to `true`, ignoring the
  // user's preference. The defensive fallback in getSystemPrompt should now
  // resolve to getCoAuthorPreference() when the arg is omitted.
  it('falls back to getCoAuthorPreference() when the arg is omitted (#576)', () => {
    mockIncludeCoAuthoredBy = false

    const prompt = getSystemPrompt(
      undefined,
      undefined,
      '/tmp/workspace',
      '/tmp/workspace',
      undefined,
      'Polo AI Backend'
      // 7th arg omitted — must not regress to `true` default
    )

    expect(prompt).not.toContain(GIT_CONVENTIONS_HEADING)
    expect(prompt).not.toContain(CO_AUTHOR_TRAILER)
  })

  it('falls back to getCoAuthorPreference() === true when the arg is omitted and the user has not opted out', () => {
    mockIncludeCoAuthoredBy = true

    const prompt = getSystemPrompt(
      undefined,
      undefined,
      '/tmp/workspace',
      '/tmp/workspace'
    )

    expect(prompt).toContain(GIT_CONVENTIONS_HEADING)
    expect(prompt).toContain(CO_AUTHOR_TRAILER)
  })
})

describe('POO-480 unit 8 — chunked output and finish-the-task guidance', () => {
  const CHUNK_SENTENCE = 'Write Large Outputs In Chunks'
  const FINISH_SENTENCE = 'Finish The Task'
  const CHUNK_BODY = 'write it in smaller pieces'
  const FINISH_BODY = 'instead of stopping to ask whether you should continue'

  it('the pre-existing Interaction Guidelines items keep their original wording (unit 8 only ADDS 8/9)', () => {
    // POO-480 unit 8 review P2: the two added sentences must not silently
    // rewrite the neighbouring items — the website clause of item 5 is the
    // exact original text, asserted verbatim so a future edit cannot swap
    // "starting with" for "starting from" (or vice versa) unnoticed.
    const prompt = getSystemPrompt(undefined, undefined, '/tmp/workspace', '/tmp/workspace')
    const section = prompt.slice(prompt.indexOf('## Interaction Guidelines'))
    expect(section).toContain('A website: write the full address starting with http:// or https://.')
    expect(section).not.toContain('starting from http://')
    expect(section).toContain('6. **Nice Markdown Formatting**')
    expect(section).toContain('7. **Math Delimiters**')
  })

  it('the default prompt carries both sentences in the Interaction Guidelines', () => {
    const prompt = getSystemPrompt(undefined, undefined, '/tmp/workspace', '/tmp/workspace')

    const section = prompt.slice(prompt.indexOf('## Interaction Guidelines'))
    expect(section).toContain(`8. **${CHUNK_SENTENCE}**`)
    expect(section).toContain(CHUNK_BODY)
    expect(section).toContain(`9. **${FINISH_SENTENCE}**`)
    expect(section).toContain(FINISH_BODY)
  })

  it('the compact variant carries the same two sentences (the section is variant-invariant)', () => {
    const prompt = getSystemPrompt(undefined, undefined, '/tmp/workspace', '/tmp/workspace', undefined, 'Polo AI Backend', false, { compact: true })

    expect(prompt).toContain(CHUNK_SENTENCE)
    expect(prompt).toContain(CHUNK_BODY)
    expect(prompt).toContain(FINISH_SENTENCE)
    expect(prompt).toContain(FINISH_BODY)
  })

  it('the mini preset does NOT carry them', () => {
    const mini = getSystemPrompt(undefined, undefined, '/tmp/workspace', '/tmp/workspace', 'mini')

    expect(mini).not.toContain(CHUNK_SENTENCE)
    expect(mini).not.toContain(CHUNK_BODY)
    expect(mini).not.toContain(FINISH_SENTENCE)
    expect(mini).not.toContain(FINISH_BODY)
  })
})

describe('POO-503 项目自动任务（对话交办） section', () => {
  const SECTION_HEADING = '## 项目自动任务（对话交办）'
  const NEXT_HEADING = '## Diagrams and Visualization'
  const PREV_HEADING = '## Session Self-Management'
  // The copy lives inside the TS template — these five words must never
  // appear in it (copy-deck rule for this section).
  const FORBIDDEN_WORDS = ['自动化', '智能体', '事件触发', '资料库', '飞书']

  /** Slice `text` from one `## Heading` up to the next `## ` heading. */
  function sectionOf(text: string, heading: string): string {
    const start = text.indexOf(heading)
    expect(start, heading).toBeGreaterThanOrEqual(0)
    const rest = text.slice(start)
    const next = rest.slice(heading.length).search(/\n## /)
    return next === -1 ? rest : rest.slice(0, next + heading.length)
  }

  it('exists by default and when projectAutomations is explicitly true', () => {
    const def = getSystemPrompt(undefined, undefined, '/tmp/workspace', '/tmp/workspace')
    expect(def).toContain(SECTION_HEADING)
    const defSection = sectionOf(def, SECTION_HEADING)
    expect(defSection).toContain('automations_create')
    expect(defSection).toContain('先回执、再建任务')
    expect(defSection).toContain('firstRunResult')

    const on = getSystemPrompt(undefined, undefined, '/tmp/workspace', '/tmp/workspace', undefined, undefined, undefined, { projectAutomations: true })
    expect(on).toContain(SECTION_HEADING)
  })

  it('vanishes entirely when projectAutomations is false — and the neighbours still join up', () => {
    const off = getSystemPrompt(undefined, undefined, '/tmp/workspace', '/tmp/workspace', undefined, undefined, undefined, { projectAutomations: false })

    expect(off).not.toContain(SECTION_HEADING)
    expect(off).not.toContain('项目自动任务')
    expect(off).not.toContain('automations_create')
    expect(off).not.toContain('firstRunResult')
    // The section before and after are both still present.
    expect(off).toContain(PREV_HEADING)
    expect(off).toContain(NEXT_HEADING)
    // Seam check: the text between the previous section and Diagrams carries
    // no leftover of the removed section (前后文衔接正常).
    const seam = off.slice(off.indexOf(PREV_HEADING), off.indexOf(NEXT_HEADING))
    expect(seam).not.toContain('交办')
    expect(seam).not.toContain('定时任务')
  })

  it('the section body never uses the five forbidden words', () => {
    const prompt = getSystemPrompt(undefined, undefined, '/tmp/workspace', '/tmp/workspace')
    const section = sectionOf(prompt, SECTION_HEADING)
    for (const word of FORBIDDEN_WORDS) {
      expect(section, `forbidden word: ${word}`).not.toContain(word)
    }
  })

  it('the compact variant keeps the same section (and drops it with projectAutomations:false)', () => {
    const compactOn = getSystemPrompt(undefined, undefined, '/tmp/workspace', '/tmp/workspace', undefined, 'Polo AI Backend', false, { compact: true })
    expect(compactOn).toContain(SECTION_HEADING)

    const compactOff = getSystemPrompt(undefined, undefined, '/tmp/workspace', '/tmp/workspace', undefined, 'Polo AI Backend', false, { compact: true, projectAutomations: false })
    expect(compactOff).not.toContain(SECTION_HEADING)
    expect(compactOff).toContain(NEXT_HEADING)
  })
})

// ---------------------------------------------------------------------------
// POO-534 — the 换脑指引段 (delegate guidance) and the rewritten call_llm
// boundary. Two conditions gate the section: at least ONE delegate tier
// configured (两档都没配 = the admin's off switch → the whole section
// vanishes — the model must never see guidance for a nonexistent tool) and
// the delegate rollback flag. The section is DETERMINISTIC (no time, no
// session state) — the byte-level prefix gate depends on it.
// ---------------------------------------------------------------------------

const BOTH_TIERS_POLICY = {
  version: 1,
  tiers: {
    gatekeeper: { defaultModel: 'gate-1', models: ['gate-1'] },
    runner: { defaultModel: 'run-1', models: ['run-1'] },
  },
}

describe('POO-534 换脑指引段 (delegate guidance)', () => {
  beforeEach(() => {
    delegatePolicy = undefined
    mockIncludeCoAuthoredBy = false
  })

  it('两档都没配时整段不出现（等于运营的关闭开关）', () => {
    delegatePolicy = undefined
    const prompt = getSystemPrompt(undefined, undefined, '/tmp/workspace', '/tmp/workspace')
    expect(prompt).not.toContain('## Delegate（换脑）')
    expect(prompt).not.toContain('tier "gatekeeper"')
    expect(prompt).not.toContain('tier "runner"')
    // 阻塞 3 修正：call_llm 节的三处 delegate 指针也不出现——模型绝不能被
    // 指向一个不存在的工具。
    expect(prompt).not.toContain('use the `delegate` tool instead')
    expect(prompt).not.toContain('`call_llm` vs `delegate`')
    expect(prompt).not.toContain('- `delegate` = a fresh one-shot sub-brain')
    // 旧语义（subagent / Task）写回。
    expect(prompt).toContain('use the Task tool with subagents instead.')
    expect(prompt).toContain('**`call_llm` vs Task (subagents):**')
    expect(prompt).toContain('- Task = full agent with tools, multi-turn, expensive, sequential.')
  })

  it('任一档配置时整段出现：两种出场、三问定档一句话版、临时改档一句话', () => {
    delegatePolicy = BOTH_TIERS_POLICY
    const prompt = getSystemPrompt(undefined, undefined, '/tmp/workspace', '/tmp/workspace')
    expect(prompt).toContain('## Delegate（换脑）')
    expect(prompt).toContain('可数的一批')
    expect(prompt).toContain('有分量的成果交付前')
    expect(prompt).toContain('档位三问')
    expect(prompt).toContain('临时改档')
    // 另开对话只在用户明确要求时用 (NP-19)。
    expect(prompt).toContain('只在用户明确要求时用')
  })

  it('新段确定性：同一策略两次构建逐字节一致（字节级前缀闸的前提）', () => {
    delegatePolicy = BOTH_TIERS_POLICY
    const first = getSystemPrompt(undefined, undefined, '/tmp/workspace', '/tmp/workspace')
    const second = getSystemPrompt(undefined, undefined, '/tmp/workspace', '/tmp/workspace')
    expect(second).toBe(first)
  })

  it('「省钱用小模型」与「需要工具用 Task」不再出现；call_llm 边界改指 delegate', () => {
    delegatePolicy = BOTH_TIERS_POLICY
    const prompt = getSystemPrompt(undefined, undefined, '/tmp/workspace', '/tmp/workspace')
    expect(prompt).not.toContain('Cost optimization')
    expect(prompt).not.toContain('Use Haiku')
    expect(prompt).not.toContain('use the Task tool with subagents')
    expect(prompt).not.toContain('`call_llm` vs Task (subagents)')
    expect(prompt).toContain('use the `delegate` tool instead')
    expect(prompt).toContain('`call_llm` vs `delegate`')
  })
})

describe('POO-526 project id in <project_context>', () => {
  it('带 projectId 时块内出现 Project id 行（在闭合标签之前）', () => {
    const out = formatProjectContextSystemAppend({ name: 'Acme' }, 'proj-123')
    expect(out).toContain('<project_context>')
    expect(out).toContain('Project id: proj-123')
    // The id line lives INSIDE the context block, before its closer.
    expect(out.indexOf('Project id: proj-123')).toBeLessThan(out.indexOf('</project_context>'))
  })

  it('带 projectId 的整块确定性输出（行序固定）', () => {
    const out = formatProjectContextSystemAppend({ name: 'Acme', purpose: 'Plan the quarter' }, 'proj-123')
    expect(out).toBe([
      '<project_context>',
      'The session belongs to the following project. Treat the project name and introduction as authoritative project context metadata.',
      'Project name: Acme',
      'Project id: proj-123',
      'Project introduction: Plan the quarter',
      '</project_context>',
    ].join('\n'))
  })

  it('不带 projectId 时与现状逐字节一致（个人会话形状，无 Project id 行）', () => {
    const implicit = formatProjectContextSystemAppend({ name: 'Acme', purpose: 'Plan the quarter' })
    const explicitUndefined = formatProjectContextSystemAppend({ name: 'Acme', purpose: 'Plan the quarter' }, undefined)
    expect(explicitUndefined).toBe(implicit)
    expect(implicit).toBe([
      '<project_context>',
      'The session belongs to the following project. Treat the project name and introduction as authoritative project context metadata.',
      'Project name: Acme',
      'Project introduction: Plan the quarter',
      '</project_context>',
    ].join('\n'))
    expect(implicit).not.toContain('Project id')
  })
})

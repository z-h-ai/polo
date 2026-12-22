import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { createElement } from 'react'

// DOM + i18n first, then component imports (no mock.module — the real Button
// only pulls Radix Slot + cva, which is happy-dom safe and keeps this file
// free of global module pollution that destabilizes parallel full-suite runs).
// Register only when another test file in the same process hasn't already:
// plain `bun test` runs files sequentially in one process, and a double
// register() throws.
//
// The userAgent MUST be an explicit macOS UA (see
// BrowserActionPermissionRequest.test.tsx): happy-dom defaults to a Windows
// one, which would flip `isMac`/`PATH_SEP` in @/lib/platform for EVERY test
// file that runs after this one in the shared bun process.
if (typeof window === 'undefined') {
  GlobalRegistrator.register({
    settings: {
      navigator: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      },
    },
  })
}
setupI18n()

// POO-425: the card copy under `chat.permission.*` lands in the same unit's
// locale wave, so the REAL packs are exercised — no addResourceBundle overlay
// (the overlay in BrowserActionPermissionRequest.test.tsx exists only because
// its keys shipped in a different unit).

const { cleanup, render, screen, act } = await import('@testing-library/react')
const userEvent = (await import('@testing-library/user-event')).default
const { I18nextProvider } = await import('react-i18next')
const { PermissionRequest } = await import('./PermissionRequest')

// The dynamically-imported component loses precise typing across the import
// boundary; this cast restores it for createElement.
type PermissionRequestData = import('../../../../../shared/types').PermissionRequest
type PermissionResponseType = import('./types').PermissionResponse
type ComponentProps = {
  request: PermissionRequestData
  onResponse: (response: PermissionResponseType) => void
  unstyled?: boolean
}
const TypedPermissionRequest = PermissionRequest as unknown as (props: ComponentProps) => ReturnType<typeof createElement>

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeRequest(overrides: Partial<PermissionRequestData> = {}): PermissionRequestData {
  return {
    requestId: 'perm-test-1',
    sessionId: 's-1',
    toolName: 'Bash',
    type: 'bash',
    description: 'Execute: ls',
    command: 'ls',
    ...overrides,
  } as PermissionRequestData
}

interface Harness {
  responses: PermissionResponseType[]
}

function renderCard(request: PermissionRequestData) {
  const harness: Harness = { responses: [] }
  const props: ComponentProps = {
    request,
    onResponse: (response) => { harness.responses.push(response) },
  }
  const view = render(
    createElement(I18nextProvider, { i18n }, createElement(TypedPermissionRequest, props)),
  )
  return { harness, container: view.container as HTMLElement }
}

function allowButton(scope: ParentNode = document) {
  return scope.querySelector('[data-tutorial="permission-allow-button"]') as HTMLButtonElement
}

function activeElement(): Element | null {
  return document.activeElement
}

async function pressEnter(user: ReturnType<typeof userEvent.setup>) {
  await act(async () => {
    await user.keyboard('{Enter}')
  })
}

async function click(user: ReturnType<typeof userEvent.setup>, element: Element) {
  await act(async () => {
    await user.click(element as HTMLElement)
  })
}

beforeEach(() => {
  i18n.changeLanguage?.('zh-Hans')
})

afterEach(() => {
  cleanup()
})

describe('PermissionRequest — legacy requests (no grant / no subject)', () => {
  it('renders 允许 / 拒绝 with the legacy copy keys and no remember button', () => {
    const { container } = renderCard(makeRequest({ canRememberForSession: false }))

    expect(screen.getByText('允许')).toBeDefined()
    expect(screen.getByText('拒绝')).toBeDefined()
    expect(screen.queryByText('始终允许')).toBeNull()
    expect(screen.queryByText('允许一次')).toBeNull()
    expect(screen.queryByText('不允许')).toBeNull()
    expect(container.querySelector('[data-tutorial="permission-banner"]')).not.toBeNull()
    expect(allowButton(container)).not.toBeNull()
  })

  it('keeps 始终允许 and its tip when canRememberForSession is strictly true', () => {
    renderCard(makeRequest({ canRememberForSession: true }))

    expect(screen.getByText('允许')).toBeDefined()
    expect(screen.getByText('始终允许')).toBeDefined()
    expect(screen.getByText('拒绝')).toBeDefined()
    expect(screen.getByText('“始终允许”会在本会话内记住这条命令')).toBeDefined()
  })

  it('local_folder_access keeps the folderAccess copy and folder list', () => {
    const { container } = renderCard(makeRequest({
      type: 'local_folder_access',
      description: 'Access folder: …',
      folderKeys: ['~/Downloads'],
      folderPaths: ['~/Downloads'],
      command: 'ls ~/Downloads',
    }))

    // Legacy block keeps tool line + folder copy in one element (unchanged DOM).
    expect(container.textContent).toContain('访问文件夹：~/Downloads')
    expect(container.textContent).toContain('ls ~/Downloads')
  })

  it('sends the legacy payloads: allow=(true,false), alwaysAllow=(true,true), deny=(false,false)', async () => {
    const user = userEvent.setup({ document: window.document })
    const { harness } = renderCard(makeRequest({ canRememberForSession: true }))

    await click(user, allowButton())
    await click(user, screen.getByText('始终允许'))
    await click(user, screen.getByText('拒绝'))

    expect(harness.responses).toEqual([
      { type: 'permission', allowed: true, alwaysAllow: false },
      { type: 'permission', allowed: true, alwaysAllow: true },
      { type: 'permission', allowed: false, alwaysAllow: false },
    ])
  })
})

describe('PermissionRequest — grant-driven four-button cards (POO-425)', () => {
  const fullGrant = { session: true, project: true, projectTarget: { kind: 'file', path: '~/Downloads/a.txt' } as const }

  it('renders all four buttons when grant offers both remember levels', () => {
    renderCard(makeRequest({ grant: fullGrant }))

    expect(screen.getByText('允许一次')).toBeDefined()
    expect(screen.getByText('这次对话都允许')).toBeDefined()
    expect(screen.getByText('始终允许')).toBeDefined()
    expect(screen.getByText('不允许')).toBeDefined()
    // POO-473: 「始终允许」 is now the unified project-level label
    // (chat.permission.allowProject = chat.permission.alwaysAllow), so the
    // old label-leak check lost its observable and was retired. The legacy
    // short labels still never leak onto the new card.
    expect(screen.queryByText('允许')).toBeNull()
    expect(screen.queryByText('拒绝')).toBeNull()
  })

  it('hides 这次对话都允许 when grant.session is not strictly true', () => {
    renderCard(makeRequest({ grant: { ...fullGrant, session: false } }))

    expect(screen.getByText('允许一次')).toBeDefined()
    expect(screen.queryByText('这次对话都允许')).toBeNull()
    expect(screen.getByText('始终允许')).toBeDefined()
    expect(screen.getByText('不允许')).toBeDefined()
  })

  it('hides 始终允许 (and the remember line) when grant.project is not strictly true', () => {
    renderCard(makeRequest({ grant: { ...fullGrant, project: false, projectTarget: undefined } }))

    expect(screen.getByText('允许一次')).toBeDefined()
    expect(screen.getByText('这次对话都允许')).toBeDefined()
    expect(screen.queryByText('始终允许')).toBeNull()
    expect(screen.getByText('不允许')).toBeDefined()
    expect(containerText().includes('以后不再问的是：')).toBe(false)
  })

  function containerText(): string {
    return document.body.textContent ?? ''
  }

  it('sends the four payloads — the project answer carries options.persistent', async () => {
    const user = userEvent.setup({ document: window.document })
    const { harness } = renderCard(makeRequest({ grant: fullGrant }))

    await click(user, allowButton())
    await click(user, screen.getByText('这次对话都允许'))
    await click(user, screen.getByText('始终允许'))
    await click(user, screen.getByText('不允许'))

    expect(harness.responses).toEqual([
      { type: 'permission', allowed: true, alwaysAllow: false },
      { type: 'permission', allowed: true, alwaysAllow: true },
      { type: 'permission', allowed: true, alwaysAllow: true, options: { persistent: true } },
      { type: 'permission', allowed: false, alwaysAllow: false },
    ])
  })

  it('shows the「以后不再问的是」line per projectTarget.kind', () => {
    function expectLine(request: PermissionRequestData, line: string) {
      renderCard(request)
      expect(screen.getByText(line)).toBeDefined()
      cleanup()
    }

    expectLine(
      makeRequest({ grant: { session: true, project: true, projectTarget: { kind: 'app_folder', app: '微信' } } }),
      '以后不再问的是：「微信」的资料（可以在 设置 → 权限 里撤销）',
    )
    expectLine(
      makeRequest({ grant: { session: true, project: true, projectTarget: { kind: 'project', name: '年报' } } }),
      '以后不再问的是：项目「年报」的文件（可以在 设置 → 权限 里撤销）',
    )
    expectLine(
      makeRequest({ grant: { session: true, project: true, projectTarget: { kind: 'file', path: '~/Downloads/a.txt' } } }),
      '以后不再问的是：文件 ~/Downloads/a.txt（可以在 设置 → 权限 里撤销）',
    )
    expectLine(
      makeRequest({ grant: { session: true, project: true, projectTarget: { kind: 'command_prefix', command: 'git' } } }),
      '以后不再问的是：以 git 开头的命令（可以在 设置 → 权限 里撤销）',
    )
    expectLine(
      makeRequest({ grant: { session: true, project: true, projectTarget: { kind: 'command_exact', command: 'git status' } } }),
      '以后不再问的是：这条命令：git status（可以在 设置 → 权限 里撤销）',
    )
    expectLine(
      makeRequest({ grant: { session: true, project: true, projectTarget: { kind: 'mcp_tool', tool: 'calendar_create' } } }),
      '以后不再问的是：工具 calendar_create（可以在 设置 → 权限 里撤销）',
    )
  })
})

describe('PermissionRequest — subject location cards (rule 03 plain language)', () => {
  const rawPath = '/Users/test/Library/Containers/com.tencent.xinWeChat'

  // POO-425 review M4: the pipeline only ever pairs a location subject with
  // these projectTarget shapes — app_folder → { kind:'app_folder', app },
  // other_project → { kind:'project', name } — and only when grant.project
  // is strictly true.
  it('app_folder speaks the plain-language sentence and never shows the raw path', () => {
    const { container } = renderCard(makeRequest({
      type: 'local_folder_access',
      description: 'Access folder: …',
      command: `ls '${rawPath}'`,
      folderPaths: [rawPath],
      subject: { kind: 'app_folder', app: '邮件' },
      grant: { session: true, project: true, projectTarget: { kind: 'app_folder', app: '邮件' } },
    }))

    const sentence = screen.getByText('Polo 想读取「邮件」的资料')
    expect(sentence).toBeDefined()
    // Rule 03: the plain-language MAIN SENTENCE carries no raw path. The
    // command preview below it legitimately does — review M3 shows the
    // command on purpose (its own test above asserts that).
    expect((sentence as HTMLElement).textContent).not.toContain(rawPath)
    // Four buttons on a grant card.
    expect(screen.getByText('允许一次')).toBeDefined()
    expect(screen.getByText('这次对话都允许')).toBeDefined()
    expect(screen.getByText('始终允许')).toBeDefined()
    expect(screen.getByText('不允许')).toBeDefined()
    // The remember line with the real pipeline projectTarget shape (review M4).
    expect(screen.getByText('以后不再问的是：「邮件」的资料（可以在 设置 → 权限 里撤销）')).toBeDefined()
  })

  // POO-425 review M3: a location card shows the command preview whenever the
  // pipeline carries one — a deleting call must be visible on the card, not
  // paraphrased away as 「读取」.
  it('app_folder card shows the command preview when the pipeline carries a command', () => {
    const command = 'rm -rf ~/Library/Containers/com.a/Data/Library/Caches'
    const { container } = renderCard(makeRequest({
      type: 'local_folder_access',
      description: 'Access folder: …',
      command,
      subject: { kind: 'app_folder', app: '应用容器资料' },
      grant: { session: true, project: true, projectTarget: { kind: 'app_folder', app: '应用容器资料' } },
    }))

    expect(container.textContent).toContain(command)
  })

  // POO-425 review M3 + pipeline convention: file-tool triggers send NO
  // command on location cards — no preview element at all.
  it('app_folder card without a command shows no command preview', () => {
    const { container } = renderCard(makeRequest({
      type: 'local_folder_access',
      description: 'Access folder: …',
      command: undefined,
      subject: { kind: 'app_folder', app: '应用容器资料' },
      grant: { session: true, project: true, projectTarget: { kind: 'app_folder', app: '应用容器资料' } },
    }))

    // .font-mono is unique to the command preview element on this card.
    expect(container.querySelector('.font-mono')).toBeNull()
  })

  it('other_project names the other project and the remember line uses the project shape', () => {
    renderCard(makeRequest({
      type: 'local_folder_access',
      description: 'Access folder: …',
      subject: { kind: 'other_project', project: '年报' },
      grant: { session: true, project: true, projectTarget: { kind: 'project', name: '年报' } },
    }))

    expect(screen.getByText('Polo 想读取另一个项目「年报」的文件')).toBeDefined()
    expect(screen.getByText('以后不再问的是：项目「年报」的文件（可以在 设置 → 权限 里撤销）')).toBeDefined()
  })

  // POO-425 review M4: grant.project true but no projectTarget (old pipeline
  // shape) — the remember line stays hidden.
  it('location card with grant.project but no projectTarget shows no remember line', () => {
    const { container } = renderCard(makeRequest({
      type: 'local_folder_access',
      description: 'Access folder: …',
      subject: { kind: 'app_folder', app: '邮件' },
      grant: { session: true, project: true },
    }))

    expect(screen.getByText('始终允许')).toBeDefined()
    expect(container.textContent).not.toContain('以后不再问的是：')
  })

  it('location card with grant.project false shows no remember button and no remember line', () => {
    const { container } = renderCard(makeRequest({
      type: 'local_folder_access',
      description: 'Access folder: …',
      subject: { kind: 'other_project', project: '年报' },
      grant: { session: true, project: false },
    }))

    expect(screen.getByText('Polo 想读取另一个项目「年报」的文件')).toBeDefined()
    expect(screen.queryByText('始终允许')).toBeNull()
    expect(container.textContent).not.toContain('以后不再问的是：')
  })
})

describe('PermissionRequest — bash main sentence localized (fix-polish)', () => {
  it('bash card with a grant speaks the localized sentence and drops description', () => {
    const { container } = renderCard(makeRequest({
      grant: { session: true, project: true, projectTarget: { kind: 'command_exact', command: 'ls' } },
    }))

    expect(screen.getByText('Polo 想执行这条命令')).toBeDefined()
    // The backend-assembled English line never leaks onto the new card.
    expect(container.textContent).not.toContain('Execute:')
    // The command preview below stays intact (`.font-mono` is unique to it).
    expect(container.querySelector('.font-mono')?.textContent).toBe('ls')
  })

  it('legacy bash card without a grant keeps the backend description (AUF-17)', () => {
    const { container } = renderCard(makeRequest({ canRememberForSession: false }))

    expect(container.textContent).toContain('Execute: ls')
    expect(screen.queryByText('Polo 想执行这条命令')).toBeNull()
  })
})

describe('PermissionRequest — parent-directory subjects (fix-polish)', () => {
  it('app_folder parentDir speaks the parent sentence with the appId-resolved name', () => {
    renderCard(makeRequest({
      type: 'local_folder_access',
      description: 'Access folder: …',
      subject: { kind: 'app_folder', app: '应用容器、应用支持、应用组容器', appId: 'containers', parentDir: true },
      grant: { session: true, project: false },
    }))

    // appId containers resolves to the NEW appName value 应用容器, not the
    // pipeline-pinned three-directory string.
    expect(screen.getByText('Polo 想查看「应用容器」这几个目录（里面是各个应用的资料）')).toBeDefined()
  })

  it('other_project parentDir speaks the parent sentence (zh-Hans)', () => {
    renderCard(makeRequest({
      type: 'local_folder_access',
      description: 'Access folder: …',
      subject: { kind: 'other_project', project: '项目文件', parentDir: true },
      grant: { session: false, project: false },
    }))

    expect(screen.getByText('Polo 想查看「项目文件」（里面是其它项目的文件）')).toBeDefined()
    // The old "another project" phrasing never appears on a parent card.
    expect(screen.queryByText('Polo 想读取另一个项目「项目文件」的文件')).toBeNull()
  })

  it('subject without parentDir keeps the regular sentence', () => {
    renderCard(makeRequest({
      type: 'local_folder_access',
      description: 'Access folder: …',
      subject: { kind: 'other_project', project: '项目文件' },
      grant: { session: false, project: false },
    }))

    expect(screen.getByText('Polo 想读取另一个项目「项目文件」的文件')).toBeDefined()
    expect(screen.queryByText('Polo 想查看「项目文件」（里面是其它项目的文件）')).toBeNull()
  })

  it('en UI speaks the English parent sentence', () => {
    i18n.changeLanguage?.('en')
    renderCard(makeRequest({
      type: 'local_folder_access',
      description: 'Access folder: …',
      subject: { kind: 'app_folder', app: 'App containers', appId: 'containers', parentDir: true },
      grant: { session: false, project: false },
    }))

    expect(screen.getByText("Polo wants to look inside App containers (other apps' data lives there)")).toBeDefined()
  })

  it('de UI resolves appId containers to App-Container in the parent sentence', () => {
    i18n.changeLanguage?.('de')
    renderCard(makeRequest({
      type: 'local_folder_access',
      description: 'Access folder: …',
      subject: { kind: 'app_folder', app: 'Anwendungscontainer', appId: 'containers', parentDir: true },
      grant: { session: false, project: false },
    }))

    expect(screen.getByText('Polo möchte in App-Container nachsehen (dort liegen die Daten anderer Apps)')).toBeDefined()
  })
})

describe('PermissionRequest — neutral access and with-project subjects (fix-r3-ui)', () => {
  it('app_folder with access speaks the neutral access sentence, never 「想读取」', () => {
    const { container } = renderCard(makeRequest({
      type: 'local_folder_access',
      description: 'Access folder: …',
      subject: { kind: 'app_folder', app: '微信', appId: 'com.tencent.xinWeChat', access: true },
      grant: { session: true, project: false },
    }))

    expect(screen.getByText('Polo 想访问「微信」的资料')).toBeDefined()
    // A write/delete/move call must not be described as a read.
    expect(container.textContent).not.toContain('想读取')
  })

  it('other_project with access speaks the neutral access sentence', () => {
    renderCard(makeRequest({
      type: 'local_folder_access',
      description: 'Access folder: …',
      subject: { kind: 'other_project', project: '预算', access: true },
      grant: { session: true, project: false },
    }))

    expect(screen.getByText('Polo 想访问另一个项目「预算」的文件')).toBeDefined()
  })

  it('withProject speaks the combined sentence and ignores parentDir/access', () => {
    renderCard(makeRequest({
      type: 'local_folder_access',
      description: 'Access folder: …',
      subject: { kind: 'app_folder', app: '微信', withProject: '预算', parentDir: true, access: true },
      grant: { session: true, project: false },
    }))

    expect(screen.getByText('Polo 想访问「微信」的资料，还想访问另一个项目「预算」的文件')).toBeDefined()
    // The combined card only offers session-level memory — no project button.
    expect(screen.queryByText('始终允许')).toBeNull()
    expect(screen.getByText('这次对话都允许')).toBeDefined()
  })
})

describe('PermissionRequest — app name resolved in the UI language (review M5)', () => {
  // The pipeline pins subject.app to one display language; the card must
  // resolve the name from subject.appId via chat.permission.appName.*.
  it('de UI resolves appId mail to Mail, not the pinned 邮件', () => {
    i18n.changeLanguage?.('de')
    const { container } = renderCard(makeRequest({
      type: 'local_folder_access',
      description: 'Access folder: …',
      subject: { kind: 'app_folder', app: '邮件', appId: 'mail' },
      grant: { session: true, project: true, projectTarget: { kind: 'app_folder', app: '邮件' } },
    }))

    expect(screen.getByText('Polo möchte Daten von Mail lesen')).toBeDefined()
    expect(container.textContent).not.toContain('邮件')
  })

  it('en UI resolves appId mail to Mail as well', () => {
    i18n.changeLanguage?.('en')
    const { container } = renderCard(makeRequest({
      type: 'local_folder_access',
      description: 'Access folder: …',
      subject: { kind: 'app_folder', app: '邮件', appId: 'mail' },
      grant: { session: true, project: true, projectTarget: { kind: 'app_folder', app: '邮件' } },
    }))

    expect(screen.getByText('Polo wants to read data from Mail')).toBeDefined()
    expect(container.textContent).not.toContain('邮件')
  })

  it('the remember line uses the resolved app name too (de)', () => {
    i18n.changeLanguage?.('de')
    renderCard(makeRequest({
      type: 'local_folder_access',
      description: 'Access folder: …',
      subject: { kind: 'app_folder', app: '邮件', appId: 'mail' },
      grant: { session: true, project: true, projectTarget: { kind: 'app_folder', app: '邮件' } },
    }))

    expect(screen.getByText('Immer erlauben für: Daten von Mail (kann unter Einstellungen → Berechtigungen widerrufen werden)')).toBeDefined()
  })

  it('without appId the card falls back to subject.app', () => {
    renderCard(makeRequest({
      type: 'local_folder_access',
      description: 'Access folder: …',
      subject: { kind: 'app_folder', app: '邮件' },
      grant: { session: false, project: false },
    }))

    expect(screen.getByText('Polo 想读取「邮件」的资料')).toBeDefined()
  })

  it('unknown appId falls back to the pipeline-provided subject.app', () => {
    renderCard(makeRequest({
      type: 'local_folder_access',
      description: 'Access folder: …',
      subject: { kind: 'app_folder', app: '某未知应用', appId: 'totally.unknown' },
      grant: { session: false, project: false },
    }))

    expect(screen.getByText('Polo 想读取「某未知应用」的资料')).toBeDefined()
  })
})

describe('PermissionRequest — ask-once-only cards (computer_search / catastrophic_command)', () => {
  it('computer_search: two buttons, plain-language sentence, no autofocus', () => {
    const { container } = renderCard(makeRequest({
      type: 'computer_search',
      description: 'Search the whole computer',
      command: 'mdfind -i 日报',
      grant: { session: false, project: false },
    }))

    expect(screen.getByText('Polo 想搜索整台电脑，会翻到各个文件夹里的文件名')).toBeDefined()
    expect(screen.getByText('允许一次')).toBeDefined()
    expect(screen.getByText('不允许')).toBeDefined()
    expect(screen.queryByText('这次对话都允许')).toBeNull()
    expect(screen.queryByText('始终允许')).toBeNull()
    expect(allowButton(container)).not.toBeNull()
    // Never autofocuses.
    expect(activeElement()).not.toBe(allowButton(container))
  })

  it('catastrophic_command: two buttons, the FULL command and the「找不回来」hint, no autofocus', () => {
    const command = 'rm -rf ~/Downloads'
    const { container } = renderCard(makeRequest({
      type: 'catastrophic_command',
      description: 'Irreversible command',
      command,
      grant: { session: false, project: false },
    }))

    expect(screen.getByText('Polo 要做一个无法挽回的操作')).toBeDefined()
    expect(screen.getByText('删掉或覆盖的内容找不回来，请看清楚下面的命令再决定')).toBeDefined()
    // The full command, verbatim and untruncated.
    expect(container.textContent).toContain(command)
    expect(screen.getByText('允许一次')).toBeDefined()
    expect(screen.getByText('不允许')).toBeDefined()
    expect(screen.queryByText('这次对话都允许')).toBeNull()
    expect(activeElement()).not.toBe(allowButton(container))
  })

  it('ask-once-only cards still answer allow-once / deny from clicks', async () => {
    const user = userEvent.setup({ document: window.document })
    const { harness } = renderCard(makeRequest({
      type: 'computer_search',
      command: 'mdfind -i 日报',
      grant: { session: false, project: false },
    }))

    await click(user, allowButton())
    await click(user, screen.getByText('不允许'))

    expect(harness.responses).toEqual([
      { type: 'permission', allowed: true, alwaysAllow: false },
      { type: 'permission', allowed: false, alwaysAllow: false },
    ])
  })
})

describe('PermissionRequest — focus safety (POO-425 review verdict 5)', () => {
  it('does not autofocus and does not react to Enter while a text field has focus', async () => {
    const user = userEvent.setup({ document: window.document })
    // Simulate the input the card replaces: a focused editable element exists
    // when the card mounts.
    const textarea = document.createElement('textarea')
    document.body.appendChild(textarea)
    textarea.focus()

    try {
      const { harness } = renderCard(makeRequest({ grant: { session: true, project: true, projectTarget: { kind: 'file', path: '~/a.txt' } } }))

      expect(activeElement()).toBe(textarea)
      await pressEnter(user)
      expect(harness.responses).toEqual([])
    } finally {
      textarea.remove()
    }
  })

  it('autofocuses 允许一次 when no text field has focus, and Enter on the button allows once', async () => {
    const user = userEvent.setup({ document: window.document })
    const { harness } = renderCard(makeRequest({ grant: { session: true, project: false } }))

    expect(activeElement()).toBe(allowButton())
    await pressEnter(user)
    expect(harness.responses).toEqual([{ type: 'permission', allowed: true, alwaysAllow: false }])
  })

  it('Enter on the focused CARD equals 允许一次 (click-focus path)', async () => {
    const user = userEvent.setup({ document: window.document })
    const { container, harness } = renderCard(makeRequest({ grant: { session: false, project: false } }))
    const card = container.querySelector('[data-tutorial="permission-banner"]') as HTMLElement

    card.focus()
    expect(activeElement()).toBe(card)
    await pressEnter(user)
    expect(harness.responses).toEqual([{ type: 'permission', allowed: true, alwaysAllow: false }])
  })

  it('Enter reaches the card through Tab order and ignores keys on inner text nodes', async () => {
    const user = userEvent.setup({ document: window.document })
    const { container, harness } = renderCard(makeRequest({ grant: { session: true, project: true, projectTarget: { kind: 'file', path: '~/a.txt' } } }))
    const card = container.querySelector('[data-tutorial="permission-banner"]') as HTMLElement

    // Tab from the card body: first tab stop is the card itself, then buttons.
    card.focus()
    await act(async () => {
      await user.tab()
    })
    expect(activeElement()).toBe(allowButton(container))
    // A keydown that does not target the card root never approves anything.
    await pressEnter(user)
    expect(harness.responses).toEqual([{ type: 'permission', allowed: true, alwaysAllow: false }])
  })

  it('deny never triggers from Enter — only the primary action does, also on legacy cards', async () => {
    const user = userEvent.setup({ document: window.document })
    const { container, harness } = renderCard(makeRequest({ canRememberForSession: true }))

    const card = container.querySelector('[data-tutorial="permission-banner"]') as HTMLElement
    card.focus()
    await pressEnter(user)
    expect(harness.responses).toEqual([{ type: 'permission', allowed: true, alwaysAllow: false }])
  })
})

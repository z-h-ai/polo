/**
 * POO-367 unit 2/3 — the response footer's save entry (Q1-A face) and the
 * turn-file collection behind it. POO-455: the entry stays the quiet text
 * button (Q2-A); the save flow is ONE-CLICK DIRECT (Q3-B) and the saved face
 * keeps the quiet text colour (Q6-A).
 *
 * Covered here, walking the REAL user path (HappyDOM + testing-library, like
 * file-link-context-menu.test.tsx):
 * - the pure turn-file collection: completed Write/Edit tool results +
 *   ```markdown-preview block sources, deduped; plain referenced links and
 *   failed/running writes never collected;
 * - context gating (LIB-SAVE-05's entry half): no SaveToProjectContext →
 *   the button renders NOTHING (the read-only member gate itself lives on
 *   the provider side and hides the context entirely);
 * - click wiring through a MOCK controller: 0 files → beginTextSave with the
 *   reply text and the turn originKey (the controller saves DIRECTLY under
 *   its derived name — no naming dialog; asserted in the electron
 *   useProjectFileUpload.isolated.ts); 1 file → uploadFile(path, file:<path>);
 * - multiple files → a light file list opens above the button and each row
 *   uploads its own file (no「全部上传」row);
 * - the saved migration (POO-455 Q6-A): partially uploaded → normal entry;
 *   every file done → ✓ 已存入 face in the SAME muted colour (never green)
 *   and the click routes through onViewAsset, which the host adapter turns
 *   into the right-pane open (no re-upload).
 *
 * Run per-file:
 * `bun test ./packages/ui/src/components/chat/__tests__/save-to-project-entry.test.tsx`
 */

import { describe, it, expect, afterEach, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { SaveToProjectEntryActions } from '../../../context/SaveToProjectContext'

GlobalRegistrator.register()
HTMLElement.prototype.scrollIntoView ??= () => {}

const React = await import('react')
const { render, screen, fireEvent, cleanup, act } = await import('@testing-library/react')
const { I18nextProvider } = await import('react-i18next')
const i18next = (await import('i18next')).default

const { SaveToProjectTurnButton } = await import('../SaveToProjectTurnButton')
const { turnSaveToProjectFiles, saveToProjectFileOriginKey, saveToProjectTurnOriginKey, saveToProjectTurnFileOriginKey } = await import('../turn-utils')
const { SaveToProjectProvider } = await import('../../../context/SaveToProjectContext')

afterEach(cleanup)

async function makeI18n() {
  const i18n = i18next.createInstance()
  await i18n.init({
    lng: 'zh-Hans',
    resources: {
      'zh-Hans': {
        translation: {
          'projectContext.saveToProject.entryTurn': '保存到资料库',
          'projectContext.saveToProject.uploaded': '已存入项目资料库',
        },
      },
    },
    interpolation: { escapeValue: false },
  })
  return i18n
}

/** A controller stand-in: recordings + a programmable status store. */
interface MockController {
  actions: SaveToProjectEntryActions
  uploads: Array<{ filePath: string; originKey?: string }>
  textSaves: Array<{ textContent: string; suggestedName?: string; originKey?: string }>
  viewAssetIds: string[]
  setStatus(originKey: string, record: { phase: 'uploading' | 'done'; name: string; assetId: string | null; mode: 'create' | 'replace' | null } | null): void
}

function makeMockController(): MockController {
  const uploads: Array<{ filePath: string; originKey?: string }> = []
  const textSaves: Array<{ textContent: string; suggestedName?: string; originKey?: string }> = []
  const viewAssetIds: string[] = []
  const statuses = new Map<string, { phase: 'uploading' | 'done'; name: string; assetId: string | null; mode: 'create' | 'replace' | null }>()
  const listeners = new Set<() => void>()
  let version = 0
  const controller: MockController = {
    uploads,
    textSaves,
    viewAssetIds,
    setStatus(originKey, record) {
      version += 1
      if (record) statuses.set(originKey, record)
      else statuses.delete(originKey)
      for (const listener of listeners) listener()
    },
    actions: {
      uploadFile: async (filePath: string, originKey?: string) => {
        uploads.push({ filePath, originKey })
        return { status: 'uploaded' }
      },
      beginTextSave: (input) => {
        textSaves.push(input)
      },
      statusOf: (originKey: string) => statuses.get(originKey) ?? null,
      subscribeStatus: (listener: () => void) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      getStatusVersion: () => version,
      onViewAsset: (assetId: string) => {
        viewAssetIds.push(assetId)
      },
    },
  }
  return controller
}

async function renderButton(files: string[], text: string, controller: MockController | null, messageId?: string) {
  const i18n = await makeI18n()
  const children = React.createElement(SaveToProjectTurnButton, { files, text, messageId })
  render(React.createElement(
    I18nextProvider,
    { i18n },
    controller
      ? React.createElement(SaveToProjectProvider, { value: controller.actions }, children)
      : children,
  ))
}

function activity(partial: Record<string, unknown>) {
  return {
    id: 'a-1',
    type: 'tool',
    status: 'completed',
    timestamp: 0,
    ...partial,
  }
}

describe('turnSaveToProjectFiles — the footer collection (POO-367 Q1-A)', () => {
  it('collects completed Write/Edit tool file paths and preview block sources, deduped in order', () => {
    const activities = [
      activity({ toolName: 'Read', toolInput: { file_path: '/tmp/read.md' } }),
      activity({ toolName: 'Write', toolInput: { file_path: '/tmp/方案.md' } }),
      activity({ toolName: 'Bash', toolInput: { command: 'ls' } }),
      activity({ toolName: 'Edit', toolInput: { file_path: '/tmp/方案.md' } }),
      activity({ toolName: 'Write', toolInput: { file_path: '/tmp/failed.md' }, status: 'error' }),
      activity({ toolName: 'Write', toolInput: { file_path: '/tmp/running.md' }, status: 'running' }),
    ]
    const text = [
      '## 方案',
      '',
      '```markdown-preview',
      JSON.stringify({ src: '/tmp/预览.md' }),
      '```',
      '',
      '普通链接 [旧文件](file:///tmp/read.md) 不算。',
    ].join('\n')
    expect(turnSaveToProjectFiles(activities as never, text)).toEqual([
      '/tmp/方案.md',
      '/tmp/预览.md',
    ])
  })

  it('multi-item preview blocks contribute every src; text-only replies collect nothing', () => {
    const text = [
      '```markdown-preview',
      JSON.stringify({ title: '草案', items: [{ src: '/tmp/v1.md', label: 'v1' }, { src: '/tmp/v2.md', label: 'v2' }] }),
      '```',
    ].join('\n')
    expect(turnSaveToProjectFiles([], text)).toEqual(['/tmp/v1.md', '/tmp/v2.md'])
    expect(turnSaveToProjectFiles([], '没有预览块的纯文本回复')).toEqual([])
    expect(turnSaveToProjectFiles([], undefined)).toEqual([])
  })

  it('keeps the controller originKey conventions (unit 1 contract + review P2-3 turn scoping)', () => {
    expect(saveToProjectFileOriginKey('/tmp/方案.md')).toBe('file:/tmp/方案.md')
    expect(saveToProjectTurnOriginKey('msg-9')).toBe('turn:msg-9')
    expect(saveToProjectTurnFileOriginKey('msg-9', '/tmp/方案.md')).toBe('turn:msg-9:file:/tmp/方案.md')
  })
})

describe('SaveToProjectTurnButton — gating, wiring, saved migration (POO-367 Q1-A + POO-455 Q2-A/Q3-B/Q6-A)', () => {
  it('renders NOTHING without the SaveToProjectContext (个人会话/只读成员门控 — LIB-SAVE-05 的入口半边)', async () => {
    await renderButton([], '纯文本', null)
    expect(screen.queryByTestId('save-to-project-turn-entry')).toBeNull()
  })

  it('0 files: the click hands the reply text to the controller — DIRECT save (no naming dialog anywhere)', async () => {
    const controller = makeMockController()
    await renderButton([], '# 部署方案\n\n正文', controller, 'msg-1')
    await act(async () => {
      fireEvent.click(screen.getByTestId('save-to-project-turn-entry'))
    })
    expect(controller.uploads).toEqual([])
    // POO-455 (Q3-B): the controller turns this into the derived-name direct
    // save (electron useProjectFileUpload.isolated.ts asserts no dialog +
    // the derived name). The button layer stays a thin hand-over.
    expect(controller.textSaves).toEqual([
      { textContent: '# 部署方案\n\n正文', suggestedName: undefined, originKey: 'turn:msg-1' },
    ])
  })

  it('exactly 1 file: the click uploads directly with the TURN-SCOPED originKey (无弹窗)', async () => {
    const controller = makeMockController()
    await renderButton(['/tmp/方案.md'], '正文', controller, 'msg-2')
    await act(async () => {
      fireEvent.click(screen.getByTestId('save-to-project-turn-entry'))
    })
    // P2-3: keyed by the turn so a LATER turn editing the same file starts
    // fresh (its re-upload walks the conflict dialog → PFU-11).
    expect(controller.uploads).toEqual([{ filePath: '/tmp/方案.md', originKey: 'turn:msg-2:file:/tmp/方案.md' }])
    expect(controller.textSaves).toEqual([])
  })

  it('multiple files: the click opens the file list and each row uploads its own file', async () => {
    const controller = makeMockController()
    await renderButton(['/tmp/a.md', '/tmp/b.md'], '正文', controller, 'msg-3')
    const trigger = screen.getByTestId('save-to-project-turn-entry')
    // Radix DropdownMenuTrigger opens on the pointer path (down → up → click).
    await act(async () => {
      fireEvent.pointerDown(trigger, { button: 0, pointerId: 1 })
      fireEvent.pointerUp(trigger, { button: 0, pointerId: 1 })
      fireEvent.click(trigger)
    })
    // The click itself uploads nothing — it opens the light list.
    expect(controller.uploads).toEqual([])
    const rows = await act(async () => screen.getAllByTestId('save-to-project-turn-file-row'))
    expect(rows).toHaveLength(2)
    await act(async () => {
      fireEvent.click(rows[1]!)
    })
    expect(controller.uploads).toEqual([{ filePath: '/tmp/b.md', originKey: 'turn:msg-3:file:/tmp/b.md' }])
  })

  it('partial uploads keep the normal entry; rows show per-row state', async () => {
    const controller = makeMockController()
    controller.setStatus('turn:msg-4:file:/tmp/a.md', { phase: 'done', name: 'a.md', assetId: 'asset-a', mode: 'create' })
    await renderButton(['/tmp/a.md', '/tmp/b.md'], '正文', controller, 'msg-4')
    const entry = screen.getByTestId('save-to-project-turn-entry')
    expect(entry.getAttribute('data-state')).toBe('idle')
    expect(entry.textContent).not.toContain('已存入项目资料库')
    // The list marks the landed row with a ✓ (row-level state).
    await act(async () => {
      fireEvent.pointerDown(entry, { button: 0, pointerId: 1 })
      fireEvent.pointerUp(entry, { button: 0, pointerId: 1 })
      fireEvent.click(entry)
    })
    const rows = await act(async () => screen.getAllByTestId('save-to-project-turn-file-row'))
    expect(rows[0]!.querySelector('.text-success')).not.toBeNull()
    expect(rows[1]!.querySelector('.text-success')).toBeNull()
    // Clicking the DONE row opens the file instead of re-uploading (P2-3;
    // the host adapter routes it to the right pane — POO-455).
    await act(async () => { fireEvent.click(rows[0]!) })
    expect(controller.viewAssetIds).toEqual(['asset-a'])
    expect(controller.uploads).toEqual([])
  })

  it('LIB-SAVE-01: every file done → the ✓ saved face KEEPS the quiet text colour (never green) and the click routes onward (no re-upload)', async () => {
    const controller = makeMockController()
    controller.setStatus('turn:msg-5:file:/tmp/a.md', { phase: 'done', name: 'a.md', assetId: 'asset-a', mode: 'create' })
    controller.setStatus('turn:msg-5:file:/tmp/b.md', { phase: 'done', name: 'b.md', assetId: 'asset-b', mode: 'create' })
    await renderButton(['/tmp/a.md', '/tmp/b.md'], '正文', controller, 'msg-5')
    const entry = screen.getByTestId('save-to-project-turn-entry')
    expect(entry.getAttribute('data-state')).toBe('uploaded')
    expect(entry.textContent).toContain('已存入项目资料库')
    // Q6-A: the saved face keeps the muted text colour of the sibling small
    // buttons — only the ✓ and the words change, never green.
    expect(entry.className).toContain('text-muted-foreground')
    expect(entry.className).not.toContain('text-success')
    await act(async () => {
      fireEvent.click(entry)
    })
    expect(controller.viewAssetIds).toEqual(['asset-a'])
    expect(controller.uploads).toEqual([])
  })

  it('LIB-SAVE-02 (face): a done TEXT save shows the same quiet saved face via the turn originKey', async () => {
    const controller = makeMockController()
    controller.setStatus('turn:msg-6', { phase: 'done', name: '方案.md', assetId: 'asset-text', mode: 'create' })
    await renderButton([], '纯文本回复', controller, 'msg-6')
    const entry = screen.getByTestId('save-to-project-turn-entry')
    expect(entry.getAttribute('data-state')).toBe('uploaded')
    expect(entry.textContent).toContain('已存入项目资料库')
    expect(entry.className).toContain('text-muted-foreground')
    expect(entry.className).not.toContain('text-success')
    await act(async () => {
      fireEvent.click(entry)
    })
    expect(controller.viewAssetIds).toEqual(['asset-text'])
    expect(controller.textSaves).toEqual([])
  })

  it('uploading ignores re-clicks (防重复)', async () => {
    const controller = makeMockController()
    controller.setStatus('turn:msg-7:file:/tmp/x.md', { phase: 'uploading', name: 'x.md', assetId: null, mode: null })
    await renderButton(['/tmp/x.md'], '正文', controller, 'msg-7')
    const entry = screen.getByTestId('save-to-project-turn-entry')
    expect(entry.getAttribute('data-state')).toBe('uploading')
    expect((entry as HTMLButtonElement).disabled).toBe(true)
    await act(async () => {
      fireEvent.click(entry)
    })
    expect(controller.uploads).toEqual([])
  })

  it('P2-3: a row in flight swallows rapid re-clicks — one upload, no conflict walk', async () => {
    const controller = makeMockController()
    // The mock controller marks the key uploading the way the real one does
    // (synchronously at flow start).
    let uploadsStarted = 0
    controller.actions.uploadFile = async (filePath: string, originKey?: string) => {
      uploadsStarted += 1
      controller.uploads.push({ filePath, originKey })
      controller.setStatus(originKey ?? '', { phase: 'uploading', name: filePath, assetId: null, mode: null })
      return { status: 'uploaded' }
    }
    await renderButton(['/tmp/连点.md', '/tmp/另一个.md'], '正文', controller, 'msg-8')
    const entry = screen.getByTestId('save-to-project-turn-entry')
    await act(async () => {
      fireEvent.pointerDown(entry, { button: 0, pointerId: 1 })
      fireEvent.pointerUp(entry, { button: 0, pointerId: 1 })
      fireEvent.click(entry)
    })
    const rows = await act(async () => screen.getAllByTestId('save-to-project-turn-file-row'))
    expect(rows).toHaveLength(2)
    await act(async () => { fireEvent.click(rows[0]!) })
    await act(async () => { await Promise.resolve() })
    // In flight now — the rapid second click on the SAME row is swallowed
    // (the row handler guards before the status store flips to done).
    await act(async () => { fireEvent.click(rows[0]!) })
    expect(uploadsStarted).toBe(1)
    expect(controller.uploads).toHaveLength(1)
    // A DIFFERENT row still uploads normally (the radix menu closed on the
    // first select — reopen it like a user would).
    await act(async () => {
      fireEvent.pointerDown(entry, { button: 0, pointerId: 1 })
      fireEvent.pointerUp(entry, { button: 0, pointerId: 1 })
      fireEvent.click(entry)
    })
    const reopened = await act(async () => screen.getAllByTestId('save-to-project-turn-file-row'))
    await act(async () => { fireEvent.click(reopened[1]!) })
    expect(uploadsStarted).toBe(2)
  })
})

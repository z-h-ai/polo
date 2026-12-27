/**
 * AddWorkspaceStep_CreateNew — 默认位置由后端给出（POO-551）。
 *
 * 界面不再拼 `${homeDir}/.polo-ai/workspaces`：默认位置的最终路径就是
 * checkWorkspaceSlug 返回的 result.path（后端跟随配置目录解析），且与「当前
 * 已校验通过的那个 slug」绑定——slug 变了、校验还没回来时默认路径视为没有，
 * 不沿用上一个 slug 的路径。页面不再调用 getHomeDir。
 *
 * Run per-file: `bun test --isolate --timeout=30000 apps/electron/src/renderer/components/workspace/__tests__/AddWorkspaceStep_CreateNew.default-location.isolated.ts`
 */
import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'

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

mock.module('@/components/ServerDirectoryBrowser', () => ({
  ServerDirectoryBrowser: () => null,
}))
mock.module('@/hooks/useDirectoryPicker', () => ({
  useDirectoryPicker: () => ({
    pickDirectory: () => {},
    showServerBrowser: false,
    serverBrowserMode: 'manual',
    cancelServerBrowser: () => {},
    confirmServerBrowser: () => {},
    isRemote: false,
  }),
}))

// Mutable fixtures — tests reassign before a fresh render.
let slugResults: Record<string, { exists: boolean; path: string }> = {}
// Slugs whose validation request itself fails (POO-551 review: the page must
// surface the failure instead of silently disabling Create).
let slugErrors: Record<string, string> = {}
const checkSlugCalls: string[] = []
const getHomeDirCalls: number[] = []
let onCreateCalls: Array<{ folderPath: string; name: string }> = []

Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
  checkWorkspaceSlug: async (slug: string) => {
    checkSlugCalls.push(slug)
    if (slug in slugErrors) throw new Error(slugErrors[slug]!)
    return slugResults[slug] ?? { exists: false, path: `/tmp/polo-config/workspaces/${slug}` }
  },
  getHomeDir: async () => {
    getHomeDirCalls.push(1)
    return '/home/should-not-be-used'
  },
} })

const { render, screen, cleanup, fireEvent, waitFor } = await import('@testing-library/react')
const { AddWorkspaceStep_CreateNew } = await import('../AddWorkspaceStep_CreateNew')

function tree() {
  return createElement(I18nextProvider, { i18n }, createElement(AddWorkspaceStep_CreateNew, {
    onBack: () => {},
    onCreate: async (folderPath: string, name: string) => {
      onCreateCalls.push({ folderPath, name })
    },
    isCreating: false,
  }))
}

afterEach(() => {
  cleanup()
  slugResults = {}
  slugErrors = {}
  checkSlugCalls.length = 0
  getHomeDirCalls.length = 0
  onCreateCalls = []
})

async function typeName(value: string) {
  fireEvent.change(screen.getByPlaceholderText(i18n.t('workspace.myWorkspace') as string), {
    target: { value },
  })
}

function createButton(): HTMLButtonElement {
  return screen.getByText(i18n.t('common.create') as string).closest('button') as HTMLButtonElement
}

describe('AddWorkspaceStep_CreateNew default location (POO-551)', () => {
  it('默认位置就是后端返回的 path，创建时原样交给 onCreate', async () => {
    slugResults['my-project'] = { exists: false, path: '/tmp/polo-config/workspaces/my-project' }
    render(tree())

    await typeName('My Project')
    // 防抖校验（300ms）回来后 Create 才可用。
    await waitFor(() => expect(createButton().disabled).toBe(false), { timeout: 5000 })
    fireEvent.click(createButton())

    await waitFor(() => expect(onCreateCalls).toEqual([
      { folderPath: '/tmp/polo-config/workspaces/my-project', name: 'My Project' },
    ]))
  })

  it('页面不再使用 getHomeDir', async () => {
    render(tree())
    await typeName('My Project')
    await waitFor(() => expect(createButton().disabled).toBe(false), { timeout: 5000 })
    expect(getHomeDirCalls).toEqual([])
  })

  it('slug 变了、新校验没回来时默认路径视为没有（Create 回到禁用），过期响应不沿用旧路径', async () => {
    slugResults['first-slug'] = { exists: false, path: '/tmp/polo-config/workspaces/first-slug' }
    render(tree())

    await typeName('First Slug')
    await waitFor(() => expect(createButton().disabled).toBe(false), { timeout: 5000 })

    // 换名后立即检查：校验尚未回来，Create 必须再次禁用。
    await typeName('Second Slug')
    expect(createButton().disabled).toBe(true)

    // 新校验回来后可用，且路径绑定的已经是新 slug。
    await waitFor(() => expect(createButton().disabled).toBe(false), { timeout: 5000 })
    expect(checkSlugCalls).toContain('second-slug')
    fireEvent.click(createButton())
    await waitFor(() => expect(onCreateCalls).toEqual([
      { folderPath: '/tmp/polo-config/workspaces/second-slug', name: 'Second Slug' },
    ]))
  })

  it('slug 已存在时报错且不给出默认路径', async () => {
    slugResults['taken'] = { exists: true, path: '/tmp/polo-config/workspaces/taken' }
    render(tree())

    await typeName('taken')
    await waitFor(() =>
      expect(screen.getByText('A workspace named "taken" already exists')).toBeTruthy()
      , { timeout: 5000 })
    expect(createButton().disabled).toBe(true)
    expect(onCreateCalls).toEqual([])
  })

  it('校验请求本身失败时显示错误且不触发创建（POO-551 复审：不静默禁用）', async () => {
    slugErrors['broken-slug'] = 'CHANNEL_NOT_FOUND'
    render(tree())

    await typeName('Broken Slug')
    await waitFor(() =>
      expect(screen.getByText('Could not validate the workspace location')).toBeTruthy()
      , { timeout: 5000 })
    // 校验请求确实发出并被夹具拒绝过。
    expect(checkSlugCalls).toContain('broken-slug')
    // Create 保持禁用，点击也不会触发创建。
    expect(createButton().disabled).toBe(true)
    fireEvent.click(createButton())
    expect(onCreateCalls).toEqual([])
  })
})

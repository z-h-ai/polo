/**
 * AddWorkspaceStep_ConnectRemote — 本地落盘路径由后端给出（POO-551）。
 *
 * resolveUniqueSlug 的最终路径一律来自 checkWorkspaceSlug 的 result.path
 * （后端跟随配置目录解析）；名字 slugify 为空时保持「固定 remote、不做唯一性
 * 循环」的语义，但仍向后端要 remote 的路径。界面不再拼
 * `${homeDir}/.polo-ai/workspaces`、不再调用 getHomeDir。
 *
 * Run per-file: `bun test --isolate --timeout=30000 apps/electron/src/renderer/components/workspace/__tests__/AddWorkspaceStep_ConnectRemote.default-location.isolated.ts`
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

// Mutable fixtures — tests reassign before a fresh render.
const checkSlugCalls: string[] = []
const getHomeDirCalls: number[] = []
let onCreateCalls: Array<{ folderPath: string; name: string }> = []

Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
  testRemoteConnection: async () => ({ ok: true, needsWorkspace: true, serverVersion: '1.0.0' }),
  invokeOnServer: async (_url: string, _token: string, method: string, name: string) => {
    if (method === 'server:createWorkspace') return { id: 'ws-remote-1', name }
    return null
  },
  checkWorkspaceSlug: async (slug: string) => {
    checkSlugCalls.push(slug)
    return { exists: false, path: `/tmp/polo-config/workspaces/${slug}` }
  },
  getHomeDir: async () => {
    getHomeDirCalls.push(1)
    return '/home/should-not-be-used'
  },
} })

const { render, screen, cleanup, fireEvent, waitFor } = await import('@testing-library/react')
const { AddWorkspaceStep_ConnectRemote } = await import('../AddWorkspaceStep_ConnectRemote')

function tree() {
  return createElement(I18nextProvider, { i18n }, createElement(AddWorkspaceStep_ConnectRemote, {
    onBack: () => {},
    onCreate: async (folderPath: string, name: string) => {
      onCreateCalls.push({ folderPath, name })
    },
    isCreating: false,
  }))
}

afterEach(() => {
  cleanup()
  checkSlugCalls.length = 0
  getHomeDirCalls.length = 0
  onCreateCalls = []
})

async function connectFreshServer(name: string) {
  fireEvent.change(screen.getByPlaceholderText('ws://192.168.1.100:9100'), {
    target: { value: 'ws://127.0.0.1:9100' },
  })
  fireEvent.change(screen.getByPlaceholderText(i18n.t('workspace.serverAuthToken') as string), {
    target: { value: 'test-token' },
  })
  fireEvent.click(screen.getByText(i18n.t('workspace.testConnection') as string))
  // fresh server（needsWorkspace）走的是 connectedFreshServer 文案。
  await waitFor(() => expect(screen.getByText(i18n.t('workspace.connectedFreshServer', { version: '1.0.0' }) as string)).toBeTruthy(), { timeout: 5000 })

  fireEvent.change(screen.getByPlaceholderText(i18n.t('workspace.myRemoteWorkspace') as string), {
    target: { value: name },
  })
  fireEvent.click(screen.getByText(i18n.t('workspace.actionCreateAndConnect') as string))
}

describe('AddWorkspaceStep_ConnectRemote default location (POO-551)', () => {
  it('常规名字：最终路径就是后端返回的 path', async () => {
    render(tree())
    await connectFreshServer('My Remote')

    await waitFor(() => expect(checkSlugCalls).toContain('my-remote'))
    await waitFor(() => expect(onCreateCalls).toEqual([
      { folderPath: '/tmp/polo-config/workspaces/my-remote', name: 'My Remote' },
    ]))
    expect(getHomeDirCalls).toEqual([])
  })

  it('名字 slugify 为空：仍向 checkWorkspaceSlug(\'remote\') 要路径，不做唯一性循环', async () => {
    render(tree())
    await connectFreshServer('我的工作区')

    await waitFor(() => expect(onCreateCalls).toEqual([
      { folderPath: '/tmp/polo-config/workspaces/remote', name: '我的工作区' },
    ]))
    // 固定用 remote：只问一次，没有 -remote / -2 之类的唯一性循环。
    expect(checkSlugCalls).toEqual(['remote'])
  })
})

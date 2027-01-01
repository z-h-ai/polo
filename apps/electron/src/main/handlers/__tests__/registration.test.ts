import { beforeEach, describe, expect, it, mock } from 'bun:test'
import type { RpcServer } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from '../handler-deps'

const registeredChannels: string[] = []

mock.module('electron', () => ({
  ipcMain: {
    handle: () => {},
    on: () => {},
  },
  // Minimal stubs for symbols imported by IPC domain modules
  app: {
    isPackaged: false,
    getAppPath: () => '/',
    // local-app-runtime resolves its bundle root via app.getPath('userData').
    getPath: () => '/tmp/polo-registration-test',
    quit: () => {},
    dock: { setIcon: () => {}, setBadge: () => {} },
  },
  nativeTheme: { shouldUseDarkColors: false },
  nativeImage: {
    createFromPath: () => ({ isEmpty: () => true }),
    createFromDataURL: () => ({}),
  },
  dialog: {
    showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
    showMessageBox: async () => ({ response: 0 }),
  },
  shell: {
    openExternal: async () => {},
    openPath: async () => '',
    showItemInFolder: () => {},
  },
  BrowserWindow: {
    fromWebContents: () => null,
    getFocusedWindow: () => null,
    getAllWindows: () => [],
  },
  // deep-link-callback-bridge imports `webContents` at module load; without
  // this stub the whole registration suite died on a named-export error
  // before a single assertion ran.
  webContents: {
    fromId: () => undefined,
    getAllWebContents: () => [],
  },
  BrowserView: class {},
  Menu: {
    buildFromTemplate: () => ({ popup: () => {} }),
  },
  session: {},
}))

function createMockServer(): RpcServer {
  return {
    handle(channel: string, _handler: unknown) {
      registeredChannels.push(channel)
    },
    push() {},
    async invokeClient() {},
    hasClientCapability() { return false },
    findClientsWithCapability() { return [] },
  }
}

function createMockDeps(): HandlerDeps {
  return {
    sessionManager: {} as HandlerDeps['sessionManager'],
    platform: {
      appRootPath: '',
      resourcesPath: '',
      isPackaged: false,
      appVersion: '0.0.0-test',
      isDebugMode: true,
      logger: console,
      imageProcessor: {
        getMetadata: async () => null,
        process: async () => Buffer.from(''),
      },
    },
    windowManager: {} as HandlerDeps['windowManager'],
    browserPaneManager: {
      onStateChange: () => {},
      onRemoved: () => {},
      onInteracted: () => {},
      onElementPickerEvent: () => {},
      onDownloadEvent: () => {},
      // U3b's single slot — the test double was missing it (pre-existing red
      // at the U8a baseline 23597b23f; registerBrowserHandlers threw before
      // any assertion ran). Slot addition only, no behavior change.
      onAgentControlActivated: () => {},
      // POO-306 (drive-by on the same pre-existing-red pattern): U7's
      // onAreaShortcut and U9's onOpenLinkInNewTab slots are also missing
      // from this double — baseline 5c28e3b48 red. Slot additions only, no
      // behavior change.
      onAreaShortcut: () => {},
      onOpenLinkInNewTab: () => {},
      onFindResult: () => {},
    } as unknown as NonNullable<HandlerDeps['browserPaneManager']>,
    oauthFlowStore: {
      store: () => {},
      getByState: () => null,
      remove: () => {},
      cleanup: () => {},
      dispose: () => {},
      size: 0,
    } as unknown as HandlerDeps['oauthFlowStore'],
  }
}

async function getExpectedChannels(): Promise<Set<string>> {
  // Core handler channels (now in server-core)
  const [
    auth,
    automations,
    files,
    fileEdit,
    labels,
    llm,
    admin,
    memberCircles,
    oauth,
    sessions,
    coreSettings,
    skills,
    sources,
    statuses,
    coreSystem,
    coreWorkspace,
    onboarding,
    productSpace,
    projectContext,
    projectSkills,
    projectPrompts,
    projectAutomations,
    projectMembers,
    myApps,
    resources,
    transfer,
  ] = await Promise.all([
    import('@polo-ai/server-core/handlers/rpc/auth'),
    import('@polo-ai/server-core/handlers/rpc/automations'),
    import('@polo-ai/server-core/handlers/rpc/files'),
    import('@polo-ai/server-core/handlers/rpc/file-edit'),
    import('@polo-ai/server-core/handlers/rpc/labels'),
    import('@polo-ai/server-core/handlers/rpc/llm-connections'),
    import('@polo-ai/server-core/handlers/rpc/admin'),
    import('@polo-ai/server-core/handlers/rpc/member-circles'),
    import('@polo-ai/server-core/handlers/rpc/oauth'),
    import('@polo-ai/server-core/handlers/rpc/sessions'),
    import('@polo-ai/server-core/handlers/rpc/settings'),
    import('@polo-ai/server-core/handlers/rpc/skills'),
    import('@polo-ai/server-core/handlers/rpc/sources'),
    import('@polo-ai/server-core/handlers/rpc/statuses'),
    import('@polo-ai/server-core/handlers/rpc/system'),
    import('@polo-ai/server-core/handlers/rpc/workspace'),
    import('@polo-ai/server-core/handlers/rpc/onboarding'),
    import('@polo-ai/server-core/handlers/rpc/product-space'),
    import('@polo-ai/server-core/handlers/rpc/project-context'),
    import('@polo-ai/server-core/handlers/rpc/project-skills'),
    import('@polo-ai/server-core/handlers/rpc/project-prompts'),
    import('@polo-ai/server-core/handlers/rpc/project-automations'),
    import('@polo-ai/server-core/handlers/rpc/project-members'),
    import('@polo-ai/server-core/handlers/rpc/my-apps'),
    import('@polo-ai/server-core/handlers/rpc/resources'),
    import('@polo-ai/server-core/handlers/rpc/transfer'),
  ])

  // GUI handler channels (remain in electron)
  const [browser, guiSystem, guiWorkspace, guiSettings, tabBrowser, paymentCenter, subAgents, localApps, genui, support, connectors, frontDesk, handlersIndex] = await Promise.all([
    import('../browser'),
    import('../system'),
    import('../workspace'),
    import('../settings'),
    import('../tab-browser'),
    import('../payment-center'),
    import('../sub-agents'),
    import('../local-apps'),
    import('../genui'),
    import('../support'),
    import('../connectors'),
    import('../front-desk'),
    import('../index'),
  ])

  return new Set([
    ...auth.HANDLED_CHANNELS,
    ...automations.HANDLED_CHANNELS,
    ...files.HANDLED_CHANNELS,
    ...fileEdit.HANDLED_CHANNELS,
    ...labels.HANDLED_CHANNELS,
    ...llm.HANDLED_CHANNELS,
    ...admin.HANDLED_CHANNELS,
    ...memberCircles.HANDLED_CHANNELS,
    ...oauth.HANDLED_CHANNELS,
    ...sessions.HANDLED_CHANNELS,
    ...coreSettings.HANDLED_CHANNELS,
    ...skills.HANDLED_CHANNELS,
    ...sources.HANDLED_CHANNELS,
    ...statuses.HANDLED_CHANNELS,
    ...coreSystem.CORE_HANDLED_CHANNELS,
    ...coreWorkspace.CORE_HANDLED_CHANNELS,
    ...onboarding.HANDLED_CHANNELS,
    ...productSpace.HANDLED_CHANNELS,
    ...projectContext.PROJECT_CONTEXT_HANDLED_CHANNELS,
    ...projectSkills.PROJECT_SKILLS_HANDLED_CHANNELS,
    ...projectPrompts.PROJECT_PROMPTS_HANDLED_CHANNELS,
    ...projectAutomations.HANDLED_CHANNELS,
    ...projectMembers.PROJECT_MEMBERS_HANDLED_CHANNELS,
    ...myApps.MY_APPS_HANDLED_CHANNELS,
    ...resources.HANDLED_CHANNELS,
    ...transfer.HANDLED_CHANNELS,
    ...browser.HANDLED_CHANNELS,
    ...guiSystem.GUI_HANDLED_CHANNELS,
    ...guiWorkspace.GUI_HANDLED_CHANNELS,
    ...guiSettings.GUI_HANDLED_CHANNELS,
    ...tabBrowser.HANDLED_CHANNELS,
    ...paymentCenter.HANDLED_CHANNELS,
    // POO-612 (C5a) — sub-agents settings handlers (GUI group).
    ...subAgents.HANDLED_CHANNELS,
    // POO-486 U0 — connector market handlers (GUI group).
    ...connectors.HANDLED_CHANNELS,
    // POO-516 V2 — first-run SETUP + 首次认识 handlers (GUI group); the list
    // rides the ../index re-export because a standalone import('../first-run')
    // here hangs bun's module graph (see handlers/index.ts).
    ...handlersIndex.FIRST_RUN_HANDLED_CHANNELS,
    // POO-260 U-C11 — personal-memory manage page handlers (GUI group,
    // LOCAL_ONLY); same ../index re-export ride as first-run (module-graph
    // hang caution), batch 2 registered the module without listing it here.
    ...handlersIndex.MEMORY_HANDLED_CHANNELS,
    // POO-514 V8 — session-menu 钉住/解除钉住/list (front-desk).
    ...frontDesk.HANDLED_CHANNELS,
    ...localApps.HANDLED_CHANNELS,
    ...genui.HANDLED_CHANNELS,
    ...support.GUI_HANDLED_CHANNELS,
  ])
}

describe('RPC handler registration', () => {
  beforeEach(() => {
    registeredChannels.length = 0
  })

  // The registration imports the full handler surface (~540 channels) —
  // well over bun's default 5s per test on a loaded machine (observed 12s+).
  it('registers all declared handled channels exactly once', async () => {
    const expected = await getExpectedChannels()
    const { registerAllRpcHandlers } = await import('../index')

    registerAllRpcHandlers(createMockServer(), createMockDeps())

    const appChannels = registeredChannels.filter(ch => ch.includes(':'))
    const actual = new Set(appChannels)

    const missing = [...expected].filter(ch => !actual.has(ch)).sort()
    const unexpected = [...actual].filter(ch => !expected.has(ch)).sort()

    expect(missing).toEqual([])
    expect(unexpected).toEqual([])

    // Check for duplicates
    const counts = new Map<string, number>()
    for (const ch of appChannels) {
      counts.set(ch, (counts.get(ch) ?? 0) + 1)
    }
    const duplicates = [...counts.entries()]
      .filter(([, count]) => count > 1)
      .map(([channel, count]) => `${channel} (${count}x)`)
      .sort()

    expect(duplicates).toEqual([])
  }, 120_000)

  it('keeps onboarding channels in registration coverage', async () => {
    const { HANDLED_CHANNELS } = await import('@polo-ai/server-core/handlers/rpc/onboarding')
    const { registerAllRpcHandlers } = await import('../index')

    registerAllRpcHandlers(createMockServer(), createMockDeps())

    const actual = new Set(registeredChannels)
    const missingOnboarding = HANDLED_CHANNELS.filter(ch => !actual.has(ch))

    expect(missingOnboarding).toEqual([])
  })
})

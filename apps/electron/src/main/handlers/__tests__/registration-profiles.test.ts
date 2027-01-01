import { beforeEach, describe, expect, it, mock } from 'bun:test'
import type { RpcServer } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from '../handler-deps'

const registeredChannels: string[] = []

mock.module('electron', () => ({
  ipcMain: {
    handle: () => {},
    on: () => {},
  },
  app: {
    isPackaged: false,
    getAppPath: () => '/',
    getPath: () => '/',
    quit: () => {},
    dock: { setIcon: () => {}, setBadge: () => {} },
  },
  webContents: { fromId: () => null, getAllWebContents: () => [] },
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
      // POO-306 (drive-by on the same pre-existing-red pattern as the U3b
      // slot in registration.test.ts): U7's onAgentControlActivated and
      // onAreaShortcut slots are missing from this double — baseline
      // 5c28e3b48 red; registerBrowserHandlers threw before any assertion
      // ran. Slot additions only, no behavior change.
      onAgentControlActivated: () => {},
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

async function getExpectedCoreChannels(): Promise<Set<string>> {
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
    settings,
    skills,
    sources,
    statuses,
    system,
    workspace,
    onboarding,
    productSpace,
    resources,
    transfer,
    projectSkills,
    projectPrompts,
    projectAutomations,
    projectMembers,
    projectContext,
    myApps,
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
    import('@polo-ai/server-core/handlers/rpc/resources'),
    import('@polo-ai/server-core/handlers/rpc/transfer'),
    import('@polo-ai/server-core/handlers/rpc/project-skills'),
    import('@polo-ai/server-core/handlers/rpc/project-prompts'),
    import('@polo-ai/server-core/handlers/rpc/project-automations'),
    import('@polo-ai/server-core/handlers/rpc/project-members'),
    import('@polo-ai/server-core/handlers/rpc/project-context'),
    import('@polo-ai/server-core/handlers/rpc/my-apps'),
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
    ...settings.HANDLED_CHANNELS,
    ...skills.HANDLED_CHANNELS,
    ...sources.HANDLED_CHANNELS,
    ...statuses.HANDLED_CHANNELS,
    ...system.CORE_HANDLED_CHANNELS,
    ...workspace.CORE_HANDLED_CHANNELS,
    ...onboarding.HANDLED_CHANNELS,
    ...productSpace.HANDLED_CHANNELS,
    ...resources.HANDLED_CHANNELS,
    ...transfer.HANDLED_CHANNELS,
    ...projectSkills.PROJECT_SKILLS_HANDLED_CHANNELS,
    ...projectPrompts.PROJECT_PROMPTS_HANDLED_CHANNELS,
    ...projectAutomations.HANDLED_CHANNELS,
    ...projectMembers.PROJECT_MEMBERS_HANDLED_CHANNELS,
    ...projectContext.PROJECT_CONTEXT_HANDLED_CHANNELS,
    ...myApps.MY_APPS_HANDLED_CHANNELS,
  ])
}

async function getExpectedGuiChannels(): Promise<Set<string>> {
  const [browser, system, workspace, settings, tabBrowser, localApps, genui, support, paymentCenter, connectors, subAgents, firstRun, frontDesk, memory] = await Promise.all([
    import('../browser'),
    import('../system'),
    import('../workspace'),
    import('../settings'),
    import('../tab-browser'),
    import('../local-apps'),
    import('../genui'),
    import('../support'),
    import('../payment-center'),
    import('../connectors'),
    import('../sub-agents'),
    import('../first-run'),
    import('../front-desk'),
    import('../memory'),
  ])

  return new Set([
    ...browser.HANDLED_CHANNELS,
    ...system.GUI_HANDLED_CHANNELS,
    ...workspace.GUI_HANDLED_CHANNELS,
    ...settings.GUI_HANDLED_CHANNELS,
    ...tabBrowser.HANDLED_CHANNELS,
    ...localApps.HANDLED_CHANNELS,
    ...genui.HANDLED_CHANNELS,
    ...support.GUI_HANDLED_CHANNELS,
    // POO-259 — payment center handlers register in the GUI group
    // (handlers/index.ts registerGuiRpcHandlers); the POO-253 train merge
    // surfaced that this expected set never listed the module.
    ...paymentCenter.HANDLED_CHANNELS,
    // POO-486 U0 — connector market handlers register in the GUI group too.
    ...connectors.HANDLED_CHANNELS,
    // POO-612 (C5a) — sub-agents settings handlers (GUI group).
    ...subAgents.HANDLED_CHANNELS,
    // POO-516 V2 — first-run SETUP + 首次认识 handlers register in the GUI
    // group too (insight:start/cancel are the V2 placeholders).
    ...firstRun.HANDLED_CHANNELS,
    // POO-516 修复轮（P1-11 同类缺口）: the V8 pin/unpin/listPins module was
    // never listed here — the pin went stale exactly like the ipc-channels
    // snapshot did, and the profile test could only keep passing because it
    // compared against the stale pin itself.
    ...frontDesk.HANDLED_CHANNELS,
    // POO-260 U-C11 — personal-memory manage page family registers in the
    // GUI group too (the dev-merge into this line brought it in; this
    // expected set never listed the module — same gap shape as POO-259).
    ...memory.HANDLED_CHANNELS,
  ])
}

describe('RPC handler profile registration', () => {
  beforeEach(() => {
    registeredChannels.length = 0
  })

  it('registerCoreRpcHandlers registers only core channels', async () => {
    const expected = await getExpectedCoreChannels()
    const { registerCoreRpcHandlers } = await import('../index')

    registerCoreRpcHandlers(createMockServer(), createMockDeps())

    const actual = new Set(registeredChannels.filter(ch => ch.includes(':')))
    expect([...expected].filter(ch => !actual.has(ch))).toEqual([])
    expect([...actual].filter(ch => !expected.has(ch))).toEqual([])
  })

  it('registerGuiRpcHandlers registers only gui channels', async () => {
    const expected = await getExpectedGuiChannels()
    const { registerGuiRpcHandlers } = await import('../index')

    registerGuiRpcHandlers(createMockServer(), createMockDeps())

    const actual = new Set(registeredChannels.filter(ch => ch.includes(':')))
    expect([...expected].filter(ch => !actual.has(ch))).toEqual([])
    expect([...actual].filter(ch => !expected.has(ch))).toEqual([])
  })
})

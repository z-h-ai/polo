/**
 * Baseline scene registry.
 *
 * Every scene renders REAL renderer components from this branch; fixtures
 * only supply backend data (see fixtures.tsx). Settings scenes are derived
 * from the typed SETTINGS_PAGE_COMPONENTS registry, so a subpage added in
 * pages/settings/settings-pages.ts automatically appears here.
 */
import { Suspense, useEffect, useMemo, useRef, type ComponentType, type ReactNode } from 'react'
import { OnboardingWizard, type OnboardingState } from '@/components/onboarding'
import { HomePage } from '@/components/tab-browser/HomePage'
import { TabShell } from '@/components/tab-browser/TabShell'
import { MyCirclesPage } from '@/components/circles/MyCirclesPage'
import { CircleDetailPage } from '@/components/circles/CircleDetailPage'
import { CircleSupportPanel } from '@/components/circles/CircleSupportPanel'
import { ProjectSkillsListPanel } from '@/components/project-skills/ProjectSkillsListPanel'
import { ProjectPromptsPage } from '@/components/project-prompts/ProjectPromptsPage'
import { ChatDisplay } from '@/components/app-shell/ChatDisplay'
import { SessionList } from '@/components/app-shell/SessionList'
import { ProductSpaceSkillsDialog } from '@/components/product-space/ProductSpaceSkillsDialog'
import { ClientPageProvider, useClientPage } from '@/context/ClientPageContext'
import { AppShellProvider, useOptionalAppShellContext, type AppShellContextType } from '@/context/AppShellContext'
import { useTabShell } from '@/context/TabShellContext'
import { FocusProvider } from '@/context/FocusContext'
import { SETTINGS_PAGE_COMPONENTS } from '@/pages/settings/settings-pages'
import { NavigationProvider } from '@/contexts/NavigationContext'
import { ActionRegistryProvider } from '@/actions/registry'
import { chatComponents } from '@/playground/registry/chat'
import { automationComponents } from '@/playground/registry/automations'
import { messagingComponents } from '@/playground/registry/messaging'
import { productSpaceSelectComponents } from '@/playground/registry/product-space-select'
import type { ComponentEntry } from '@/playground/registry/types'
import { GenUiAppCard } from '@polo-ai/ui/chat/GenUiAppCard'
import { ChatTransferRow } from '@polo-ai/ui/chat/ChatTransferRow'
import { ImageCardStack } from '@polo-ai/ui/markdown'
import { GenUICard } from '../../../../../../packages/ui/src/components/chat/GenUICard'
import { GenUiChartView } from '../../../../../../packages/ui/src/components/chat/GenUiChart'
import { DistillSuggestionCard } from '../../../../../../packages/ui/src/components/chat/DistillSuggestionCard'
// Real built-in app constant for openApp — resolving outside the renderer
// tree on purpose: the tab id/app id pair must stay the production one.
import { POLO_APP_DEFINITION } from '../../../../../../apps/electron/src/shared/tab-browser-types'
import { ComponentGallery } from './gallery'
import {
  baselineAssistantSession,
  fixtureCircleSupportTarget,
  fixtureProjectEnablements,
  fixtureProjectPrompts,
  fixtureProjectSkillLocalStates,
  fixtureProjectSkills,
  fixtureProjectSkillsScope,
  fixtureSessionMetas,
  fixtureSpaceSkills,
  fixtureSystemSkill,
  MOCK_LABELS,
  MOCK_SESSION_STATUSES,
  MOCK_SOURCES,
  MOCK_SKILLS,
  productSpaceFixture,
  type BaselineAssistantSession,
} from './fixtures'

/**
 * Login scenes render through the REAL OnboardingWizard shell — the component
 * that owns `useClientWorkbenchStyle()` and `useClientMaterialScope()` in the
 * product (POO-105 material canvas root, centered layout geometry). Rendering
 * the bare AdminLoginStep here would drop the material scope and the actual
 * cascade, so these scenes deliberately mount the outer shell with a fixture
 * OnboardingState instead.
 */
function onboardingStateFixture(input: {
  /** POO-401: the browser-login switch (undefined = config still loading). */
  browserLoginEnabled?: boolean
  loginStatus?: 'idle' | 'waiting' | 'success' | 'error'
  errorMessage?: string
  /** The live flow's authorize URL (the waiting state's copy-link escape hatch). */
  browserLoginUrl?: string
}): OnboardingState {
  return {
    step: 'admin-login',
    loginStatus: input.loginStatus ?? 'idle',
    credentialStatus: 'missing' as OnboardingState['credentialStatus'],
    completionStatus: 'saving',
    apiSetupMethod: null,
    isExistingUser: false,
    browserLoginEnabled: input.browserLoginEnabled,
    browserLoginUrl: input.browserLoginUrl,
    errorMessage: input.errorMessage,
  }
}

const wizardHandlers = {
  onContinue: () => {},
  onBack: () => {},
  onSelectApiSetupMethod: () => {},
  onSubmitCredential: () => {},
  onFinish: () => {},
  onAdminRelogin: () => {},
  onClearError: () => {},
}

export interface BaselineScene {
  id: string
  region: string
  title: string
  /** Fixture scope note — what is simulated, what is the real component. */
  note: string
  render: () => ReactNode
  /**
   * Full-bleed scenes keep the shell's own geometry at any viewport size:
   * no catalog padding/annotation bar, just a floating link back to the
   * catalog (full-page workbench shells own h-screen).
   */
  fullBleed?: boolean
}

/** playground props contract: entry prop defaults + entry mockData(). */
function entryProps(entry: { props: Array<{ name: string; defaultValue: unknown }>; mockData?: () => Record<string, unknown> }) {
  const defaults = Object.fromEntries(entry.props.map(p => [p.name, p.defaultValue]))
  return { ...defaults, ...(entry.mockData?.() ?? {}) }
}

function chatEntryScene(id: string, entryId: string, title: string, note: string): BaselineScene | null {
  const entry = chatComponents.find(c => c.id === entryId)
  if (!entry) return null
  const Component = entry.component
  const Wrapper = entry.wrapper
  const props = entryProps(entry)
  return {
    id,
    region: '助手',
    title,
    note,
    render: () => (Wrapper ? <Wrapper><Component {...props} /></Wrapper> : <Component {...props} />),
  }
}

/**
 * POO-453 B3 U0：通用 playground 注册表场景（automations / messaging /
 * product-space-select）。整体复用注册表条目（wrapper/mockData 协议同源，
 * 与 chatEntryScene 同一路径）；propOverrides 允许场景固定某个代表变体；
 * wrapperOverride 在条目自身没有 wrapper 时补基线侧上下文（playground 全局
 * 有 NavigationProvider，基线场景层要自己挂）。
 */
function registryEntryScene(
  registry: ComponentEntry[],
  scene: { id: string; region: string; title: string; note: string },
  entryId: string,
  options?: {
    propOverrides?: Record<string, unknown>
    wrapperOverride?: (props: { children: ReactNode }) => ReactNode
  },
): BaselineScene | null {
  const entry = registry.find(c => c.id === entryId)
  if (!entry) return null
  const Component = entry.component
  const Wrapper = entry.wrapper ?? options?.wrapperOverride
  const props = { ...entryProps(entry), ...options?.propOverrides }
  return {
    id: scene.id,
    region: scene.region,
    title: scene.title,
    note: scene.note,
    render: () => (Wrapper ? <Wrapper><Component {...props} /></Wrapper> : <Component {...props} />),
  }
}

type NodeWrapper = ComponentType<{ children: ReactNode }>

function passthrough({ children }: { children: ReactNode }) {
  return <>{children}</>
}

function messagingWrapper({ children }: { children: ReactNode }) {
  return (
    <NavigationProvider
      workspaceId="playground-workspace"
      workspaceSlug="playground"
      onCreateSession={async () => {
        throw new Error('baseline fixture: session creation not wired')
      }}
    >
      {children}
    </NavigationProvider>
  )
}

// ---------------------------------------------------------------------------
// Polo assistant (chat) assembly. The production Polo tab mounts
// NavigationProvider → ChatDisplay (App.tsx renderPolo); these scenes reuse
// that exact composition. ChatDisplay reads the FocusZone context, which the
// baseline entry does not provide — scenes add FocusProvider on top.
// ---------------------------------------------------------------------------

/** Fixed fixture sessions — module-level so ChatDisplay sees stable props. */
const assistantSession = baselineAssistantSession()
const assistantSessionStreaming = baselineAssistantSession({ streaming: true })

function AssistantChatSurface(props: { session: BaselineAssistantSession }) {
  return (
    <FocusProvider>
      {messagingWrapper({
        children: (
          <div className="flex h-[680px] flex-col overflow-hidden rounded-lg border border-border bg-background">
            <ChatDisplay
              session={props.session}
              onSendMessage={() => {}}
              onOpenFile={() => {}}
              onOpenUrl={() => {}}
              currentModel="baseline-model"
              inputValue=""
              onInputChange={() => {}}
              sources={MOCK_SOURCES}
              onSourcesChange={() => {}}
              skills={MOCK_SKILLS}
              labels={MOCK_LABELS}
              onLabelsChange={() => {}}
              sessionStatuses={MOCK_SESSION_STATUSES}
              onSessionStatusChange={() => {}}
              workspaceId="playground-workspace"
              /* POO-452 B2 (D5): pin the placeholder so before/after captures
                 stay comparable — production rotates random hints by default. */
              placeholder="输入 @ 提及文件…"
            />
          </div>
        ),
      })}
    </FocusProvider>
  )
}

function assistantConversationScene(id: string, title: string, note: string, session: BaselineAssistantSession): BaselineScene {
  return {
    id,
    region: '助手',
    title,
    note,
    render: () => <AssistantChatSurface session={session} />,
  }
}

/** Session navigation (会话导航): the REAL SessionList over playground metas. */
function assistantSessionListScene(): BaselineScene {
  return {
    id: 'assistant-session-list',
    region: '助手',
    title: 'SessionList（会话导航列表）',
    note: '真实列表组件；条目来自 playground 会话 fixture（flagged/unread/archived/状态各异），回调为受控 no-op。',
    render: () => (
      <div className="h-[680px] w-[340px] overflow-hidden rounded-lg border border-border bg-background">
        <FocusProvider>
          {messagingWrapper({
            children: (
              <SessionList
                items={fixtureSessionMetas}
                onDelete={async () => false}
                onMarkUnread={() => {}}
                onSessionStatusChange={() => {}}
                onRename={() => {}}
                onFlag={() => {}}
                onUnflag={() => {}}
                onArchive={() => {}}
                onUnarchive={() => {}}
                onSessionSelect={() => {}}
                sessionStatuses={MOCK_SESSION_STATUSES}
                labels={MOCK_LABELS}
                onLabelsChange={() => {}}
                workspaceId="playground-workspace"
              />
            ),
          })}
        </FocusProvider>
      </div>
    ),
  }
}

/**
 * 管理技能 dialog (Spec-deferred page, D-ASSISTANT-REUSE): records the REAL
 * dialog's current rendering only. Catalog/enablement/preparation states come
 * from the parsed fixture catalog; writes complete in-memory. This scene is an
 * implementation-fact registration, NOT product acceptance for the page.
 */
function productSpaceSkillsDialogScene(): BaselineScene {
  return {
    id: 'product-space-skills-dialog',
    region: '助手',
    title: 'ProductSpaceSkillsDialog（管理技能）',
    note: '真实对话框组件；目录条目/授权来源/启用与准备状态由共享 schema parse 后的 fixture 提供（含授权结束条目），写操作内存完成。Spec 对该页暂缓产品验收——本场景仅登记当前实现事实。',
    render: () => <ProductSpaceSkillsDialog onClose={() => {}} />,
  }
}

/**
 * Account-security normal state (R11): the REAL page gates its password form
 * on useOptionalAppShellContext().currentAdminUser. This wrapper re-provides
 * the REAL AppShellProvider (nested over the playground shell value, which it
 * spreads unchanged) with a typed signed-in admin user. No production page or
 * context code is modified. The signed-out variant below renders the same
 * registry page WITHOUT this wrapper.
 */
const baselineAdminUser = {
  userId: 'baseline-admin',
  username: 'admin',
  displayName: 'Baseline Admin',
  avatarUrl: null,
} satisfies NonNullable<AppShellContextType['currentAdminUser']>

function adminShellWrapper({ children }: { children: ReactNode }) {
  const shell = useOptionalAppShellContext()
  const value = useMemo(
    () => (shell ? { ...shell, currentAdminUser: baselineAdminUser } : null),
    [shell],
  )
  if (!value) {
    throw new Error('account-security baseline scene must sit inside the playground AppShell context')
  }
  return <AppShellProvider value={value}>{children}</AppShellProvider>
}

/** Per-subpage extra providers, matching what AppShell mounts for each page. */
const settingsPageWrapper: Partial<Record<keyof typeof SETTINGS_PAGE_COMPONENTS, NodeWrapper>> = {
  messaging: messagingWrapper,
  shortcuts: ActionRegistryProvider,
  'account-security': adminShellWrapper,
}

function settingsScenes(): BaselineScene[] {
  const scenes = (Object.keys(SETTINGS_PAGE_COMPONENTS) as Array<keyof typeof SETTINGS_PAGE_COMPONENTS>).map((subpage) => {
    const Page = SETTINGS_PAGE_COMPONENTS[subpage]
    const Wrapper = settingsPageWrapper[subpage] ?? passthrough
    return {
      id: `settings-${subpage}`,
      region: '设置',
      title: `Settings · ${subpage}（pages/settings 注册表）`,
      note: '真实页面组件；后端调用由 playground mock + baseline fixture 提供。',
      // POO-391 U0 made four registry pages React.lazy; the registry type is
      // still plain ComponentType, so every scene renders under one Suspense
      // line (the hosts do the same). The lazy chunks are inlined into the
      // single-file bundle, so the fallback never shows in practice — null
      // keeps the scene chrome minimal.
      render: () => (
        <Suspense fallback={null}>
          <Wrapper>
            <Page />
          </Wrapper>
        </Suspense>
      ),
    }
  })
  // Explicit signed-out state of the SAME real page (R11): no admin shell
  // fixture, so the page itself renders its not-signed-in message.
  const signedOutIndex = scenes.findIndex(s => s.id === 'settings-account-security')
  if (signedOutIndex >= 0) {
    const Page = SETTINGS_PAGE_COMPONENTS['account-security']
    scenes.splice(signedOutIndex + 1, 0, {
      id: 'settings-account-security-signed-out',
      region: '设置',
      title: 'Settings · account-security（未登录独立态）',
      note: '同一真实页面组件，无管理员 shell fixture——页面自身渲染未登录提示；正常态表单见 settings-account-security。',
      render: () => <Page />,
    })
  }
  return scenes
}

// ---------------------------------------------------------------------------
// Workbench full-page scenes: the REAL shell composition in App.tsx order —
// ClientPageProvider (outside) → TabShell (TopBar + TabContent → home branch:
// MemberCircleResourceProvider + ClientHomeRouter). Home→circles→detail is the
// product's own navigate/back stack, same fixture data context as the regional
// scenes above; nothing about the shell or the router is re-implemented here.
// ---------------------------------------------------------------------------

/** The Polo tab placeholder: assistant surfaces live in the chat-* scenes. */
function workspacePoloPlaceholder() {
  return (
    <div className="flex h-full min-h-0 items-center justify-center text-sm text-muted-foreground">
      Polo 助手标签页（本场景聚焦工作台 home 分支；助手素材见 chat-* 与 assistant-* 场景）
    </div>
  )
}

/**
 * The REAL Polo tab content (App.tsx renderPolo composition): NavigationProvider
 * → ChatDisplay. Session writes are fixture no-ops; the conversation fixture is
 * the same one the assistant-* scenes render.
 */
function workspacePoloSurface() {
  return (
    <div data-testid="polo-app-root" className="flex h-full min-h-0 flex-col text-foreground">
      <div className="flex-1 min-h-0">
        <FocusProvider>
          {messagingWrapper({ children: <ChatDisplay
            session={assistantSession}
            onSendMessage={() => {}}
            onOpenFile={() => {}}
            onOpenUrl={() => {}}
            currentModel="baseline-model"
            inputValue=""
            onInputChange={() => {}}
            sources={MOCK_SOURCES}
            onSourcesChange={() => {}}
            skills={MOCK_SKILLS}
            labels={MOCK_LABELS}
            onLabelsChange={() => {}}
            sessionStatuses={MOCK_SESSION_STATUSES}
            onSessionStatusChange={() => {}}
            workspaceId="playground-workspace"
          /> })}
        </FocusProvider>
      </div>
    </div>
  )
}

/** Baseline-only deep-route helper: navigates ONCE on mount, then is inert. */
function NavigateOnceToCircleDetail(props: { circleId: string; section: 'content' | 'updates' | 'subscription' }) {
  const { navigate } = useClientPage()
  const fired = useRef(false)
  useEffect(() => {
    if (fired.current) return
    fired.current = true
    navigate({ kind: 'circle-detail', circleId: props.circleId, section: props.section })
  }, [navigate, props.circleId, props.section])
  return null
}

/** Opens the REAL built-in assistant tab once on mount (same call HomePage makes). */
function NavigateOnceToPoloTab() {
  const { openApp, isReady } = useTabShell()
  const fired = useRef(false)
  useEffect(() => {
    // TabShellProvider hydrates asynchronously and resets the active tab to
    // HOME after restore — opening before its isReady gate would be undone.
    if (!isReady || fired.current) return
    fired.current = true
    openApp(POLO_APP_DEFINITION)
  }, [isReady, openApp])
  return null
}

function workspaceShellScene(
  id: string,
  title: string,
  note: string,
  options?: {
    deepRoute?: { circleId: string; section: 'content' | 'updates' | 'subscription' }
    /** Mount with the assistant tab active instead of the home branch. */
    poloTab?: boolean
  },
): BaselineScene {
  const { deepRoute, poloTab } = options ?? {}
  return {
    id,
    region: '工作台整页',
    title,
    note,
    fullBleed: true,
    render: () => (
      <div className="h-screen">
        <ClientPageProvider
          scope={{
            accountId: productSpaceFixture.accountId,
            productSpaceId: productSpaceFixture.activeProductSpaceId,
            epoch: 1,
          }}
        >
          {deepRoute ? <NavigateOnceToCircleDetail {...deepRoute} /> : null}
          {poloTab ? <NavigateOnceToPoloTab /> : null}
          <TabShell renderPolo={poloTab ? workspacePoloSurface : workspacePoloPlaceholder} />
        </ClientPageProvider>
      </div>
    ),
  }
}

const chatScenes = [
  chatEntryScene('chat-input-container', 'input-container', 'InputContainer（聊天输入区）', '整体复用 playground chat 注册（wrapper/mockData 协议同源）。'),
  chatEntryScene('chat-turn-card', 'turn-card-flat', 'TurnCard（平铺任务卡）', '整体复用 playground chat 注册。'),
  chatEntryScene('chat-turn-card-tasks', 'turn-card-multi-task', 'TurnCard（多任务嵌套）', '整体复用 playground chat 注册。'),
].filter((s): s is BaselineScene => s !== null)

// ---------------------------------------------------------------------------
// POO-452 B2 U1 闸门：六个回复内容块件（GenUICard / GenUiAppCard / GenUiChart /
// ImageCardStack / DistillSuggestionCard / ChatTransferRow）的专用出图场景。
// 全部真实生产组件 + 最小 fixture；回调为 no-op。i18n 用 renderer 全局单例
// （ChatDisplay 场景同路径）。
// ---------------------------------------------------------------------------

/** 简单 SVG data URI（无网络依赖，深浅两态都确定）。 */
function swatchUri(fill: string, label: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480"><rect width="640" height="480" fill="${fill}"/><text x="40" y="90" font-size="44" fill="#ffffff" font-family="sans-serif">${label}</text></svg>`
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`
}

const genuiCardScene: BaselineScene = {
  id: 'genui-card',
  region: '助手',
  title: 'GenUICard（render_ui 卡家族：stat-card / alert / progress / action-buttons）',
  note: '真实 GenUICard 注册表渲染；components fixture 覆盖四种常见块型，按钮无 sessionId 时禁用。',
  render: () => (
    <div className="w-[560px] p-4 rounded-lg border border-border bg-background">
      <GenUICard
        components={[
          { type: 'stat-card', id: 's1', label: '本周会话', value: 128, unit: '次', delta: 0.152, trend: 'up' },
          { type: 'alert', id: 'a1', severity: 'warning', title: '配额提醒', message: '本月用量已到 80%，建议关注。' },
          { type: 'progress', id: 'p1', status: 'running', label: '正在部署…', percent: 62 },
          {
            type: 'action-buttons',
            id: 'ab1',
            title: '下一步',
            buttons: [
              { id: 'b1', label: '生成周报', style: 'primary', action: { kind: 'send-message', prompt: '生成本周周报' } },
              { id: 'b2', label: '展开计划', style: 'secondary', action: { kind: 'fill-input', text: '请展开部署计划' } },
            ],
          },
        ]}
      />
    </div>
  ),
}

const genuiAppCardScene: BaselineScene = {
  id: 'genui-app-card',
  region: '助手',
  title: 'GenUiAppCard（应用卡片：头部门栏 + 内容画布占位）',
  note: '真实 GenUiAppCard；基线无 electron webview，画布区显示加载占位（真机有内容）。',
  render: () => (
    <div className="w-[680px] p-4 rounded-lg border border-border bg-background">
      <GenUiAppCard
        appId="app-baseline-weekly"
        title="周报生成器"
        html="<main><h1>周报生成器</h1><p>应用本体在 Electron 会话内渲染。</p></main>"
      />
    </div>
  ),
}

const genuiChartScene: BaselineScene = {
  id: 'genui-chart',
  region: '助手',
  title: 'GenUiChartView（图表块：双系列柱状图 + 图例切换）',
  note: '真实 GenUiChartView（recharts）；fixture 为一周双系列，图例点击为真实受控交互。',
  render: () => (
    <div className="w-[640px] p-4 rounded-lg border border-border bg-background">
      <GenUiChartView
        component={{
          type: 'chart',
          id: 'c1',
          title: '本周活跃',
          chartType: 'bar',
          categories: ['周一', '周二', '周三', '周四', '周五', '周六', '周日'],
          series: [
            { name: '会话数', values: [18, 22, 31, 27, 35, 12, 9] },
            { name: '任务数', values: [7, 11, 15, 12, 19, 5, 3] },
          ],
        }}
      />
    </div>
  ),
}

const imageCardStackScene: BaselineScene = {
  id: 'image-card-stack',
  region: '助手',
  title: 'ImageCardStack（图片卡堆叠：三张卡 + 底部圆点导航）',
  note: '真实 ImageCardStack；卡片图为内联 SVG data URI（无网络依赖，深浅确定）。',
  render: () => (
    <div className="w-[520px] h-[360px] p-4 rounded-lg border border-border bg-background">
      <ImageCardStack
        items={[
          { src: swatchUri('#7c5cff', '设计稿 A'), label: '设计稿 A', ratio: 4 / 3 },
          { src: swatchUri('#2f9e6e', '设计稿 B'), label: '设计稿 B', ratio: 4 / 3 },
          { src: swatchUri('#d97a2b', '设计稿 C'), label: '设计稿 C', ratio: 4 / 3 },
        ]}
        currentIndex={0}
        onIndexChange={() => {}}
      />
    </div>
  ),
}

const distillSuggestionCardScene: BaselineScene = {
  id: 'distill-suggestion-card',
  region: '助手',
  title: 'DistillSuggestionCard（沉淀建议卡：三条建议 + 入库操作）',
  note: '真实 DistillSuggestionCard；建议 fixture 三条，入库回调 no-op。',
  render: () => (
    <div className="w-[560px] p-4 rounded-lg border border-border bg-background">
      <DistillSuggestionCard
        suggestions={[
          { id: 's1', title: '部署 SOP', body: '# 部署 SOP\n\n1. 构建\n2. 发布' },
          { id: 's2', title: '结论记录', body: '## 结论\n采用 B 计划' },
          { id: 's3', title: '会议要点', body: '- A 提案通过' },
        ]}
        onConfirm={async () => []}
      />
    </div>
  ),
}

const chatTransferRowScene: BaselineScene = {
  id: 'chat-transfer-row',
  region: '助手',
  title: 'ChatTransferRow（技能安装待确认 + 上传完成行）',
  note: '真实 ChatTransferRow：awaiting_user 安装决策行 + done 上传行（含条目与计数）。',
  render: () => (
    <div className="w-[560px] p-4 space-y-2 rounded-lg border border-border bg-background">
      <ChatTransferRow
        model={{
          key: 'msg-1',
          transferId: 'dt-1',
          kind: 'install',
          status: 'awaiting_user',
          name: '部署助手',
          items: [],
        }}
      />
      <ChatTransferRow
        model={{
          key: 'msg-2',
          transferId: 'dt-2',
          kind: 'upload',
          status: 'done',
          items: [
            { name: 'requirements.txt', size: 1280, state: 'done', assetId: 'asset-1' },
            { name: 'deploy.yml', size: 2410, state: 'done', assetId: 'asset-2' },
            { name: 'README.md', size: 980, state: 'done', assetId: 'asset-3' },
          ],
          counts: { total: 3, done: 3, failed: 0, skipped: 0 },
        }}
      />
    </div>
  ),
}

// ---------------------------------------------------------------------------
// POO-453 B3 U0：playground 注册表复用场景（自动化列表/详情、空间选择、
// 两个消息对话框）。条目缺失时 filter 掉（与 chatScenes 同一容错协议）。
// ---------------------------------------------------------------------------
const registryScenes = [
  registryEntryScene(
    automationComponents,
    {
      id: 'automations-list-panel',
      region: '技能与自动化',
      title: 'AutomationsListPanel（自动化列表）',
      note: '整体复用 playground 注册（wrapper/mockData 协议同源）：8 条混合状态 fixture，选中第一条。',
    },
    'automations-list-panel',
    { wrapperOverride: messagingWrapper },
  ),
  registryEntryScene(
    automationComponents,
    {
      id: 'automation-info-page',
      region: '技能与自动化',
      title: 'AutomationInfoPage（自动化详情）',
      note: '整体复用 playground 注册：When/Then/Settings 分区 + 执行历史（Scheduled 变体）。',
    },
    'automation-info-page',
    { wrapperOverride: messagingWrapper },
  ),
  registryEntryScene(
    productSpaceSelectComponents,
    {
      id: 'product-space-select',
      region: '空间',
      title: 'ProductSpaceSelectScreen（登录后空间选择）',
      note: '整体复用 playground 注册：个人 + 企业空间 fixture，回访默认上次空间（stored）。',
    },
    'product-space-select',
  ),
  registryEntryScene(
    messagingComponents,
    {
      id: 'messaging-pairing-code-dialog',
      region: '消息',
      title: 'PairingCodeDialog（配对码对话框 · Telegram）',
      note: '整体复用 playground 注册：6 位配对码 + 倒计时 + 打开机器人链接（对话框组件自管开合）。',
    },
    'messaging-pairing-code-dialog',
    { wrapperOverride: messagingWrapper },
  ),
  registryEntryScene(
    messagingComponents,
    {
      id: 'messaging-whatsapp-connect-dialog',
      region: '消息',
      title: 'WhatsAppConnectDialog（WhatsApp 连接二维码）',
      note: '整体复用 playground 注册：show_qr 阶段合成二维码（预览件经 messaging handle 驱动状态机）。',
    },
    'messaging-whatsapp-connect-dialog',
    { wrapperOverride: messagingWrapper },
  ),
].filter((s): s is BaselineScene => s !== null)

export const baselineScenes: BaselineScene[] = [
  {
    id: 'components-gallery',
    region: '组件画廊',
    title: '组件画廊（第二层：组件与变体浏览）',
    note: '生产组件逐条浏览（settings 12 项 + 聊天/TurnCard/输入区 + onboarding 步骤件），渲染协议与 playground 注册同源；变体切换为真实受控交互，卡片标注生产落点。',
    render: () => <ComponentGallery />,
  },
  {
    // POO-401：登录收敛一期——右栏只剩一句说明与一个「浏览器授权登录」按钮。
    id: 'login-browser',
    region: '登录',
    title: 'OnboardingWizard · 管理员登录（浏览器授权，可用态）',
    note: '真实外层壳 OnboardingWizard（含 useClientMaterialScope 材质画布与居中布局）；fixture 仅提供 state 与回调。',
    render: () => <OnboardingWizard state={onboardingStateFixture({ browserLoginEnabled: true })} {...wizardHandlers} />,
  },
  {
    id: 'login-browser-waiting',
    region: '登录',
    title: 'OnboardingWizard · 管理员登录（浏览器授权，等待确认）',
    note: '同上，loginStatus=waiting + 授权链接（复制链接/取消在等待块里，主按钮隐藏）。',
    render: () => <OnboardingWizard state={onboardingStateFixture({ browserLoginEnabled: true, loginStatus: 'waiting', browserLoginUrl: 'https://admin.example.com/desktop-login/authorize?flow=baseline' })} {...wizardHandlers} />,
  },
  {
    id: 'login-browser-disabled',
    region: '登录',
    title: 'OnboardingWizard · 管理员登录（浏览器授权，部署开关关）',
    note: '同上，browserLoginEnabled=false：按钮禁用，不可用文案由错误区承载（「报告问题」可达）。',
    render: () => <OnboardingWizard state={onboardingStateFixture({ browserLoginEnabled: false, errorMessage: '浏览器登录暂不可用，请稍后再试。' })} {...wizardHandlers} />,
  },
  {
    id: 'login-error',
    region: '登录',
    title: 'OnboardingWizard · 登录错误 + 提交中',
    note: '同上，loginStatus=error + 拒绝文案（denied 置 error；状态机不会出现 waiting+拒绝文案）。',
    render: () => <OnboardingWizard state={onboardingStateFixture({ browserLoginEnabled: true, loginStatus: 'error', errorMessage: '浏览器端拒绝了本次登录请求，请重新开始。' })} {...wizardHandlers} />,
  },
  {
    id: 'home-page',
    region: '工作台首页',
    title: 'HomePage（tab-browser，POO-70 C9 home 分支）',
    note: '真实组件；应用目录数据来自 memberCircles/catalog fixture。',
    render: () => (
      <HomePage />
    ),
  },
  {
    id: 'circles-list',
    region: '圈子',
    title: 'MyCirclesPage（我的圈子列表）',
    note: '真实组件；memberCircles.list fixture 返回两条样例（月度+免费）。',
    render: () => <MyCirclesPage />,
  },
  {
    id: 'circle-detail-content',
    region: '圈子',
    title: 'CircleDetailPage · 应用（content）',
    note: '真实组件；fixture circleId，section=content。',
    render: () => <CircleDetailPage circleId="circle-baseline-monthly" section="content" />,
  },
  {
    id: 'circle-detail-updates',
    region: '圈子',
    title: 'CircleDetailPage · 更新（updates）',
    note: '真实组件；section=updates，fixture 返回 upstream_pending 状态。',
    render: () => <CircleDetailPage circleId="circle-baseline-monthly" section="updates" />,
  },
  {
    id: 'circle-detail-subscription',
    region: '圈子',
    title: 'CircleDetailPage · 订阅（subscription）',
    note: '真实组件；section=subscription，fixture 返回可退订的月度订阅。',
    render: () => <CircleDetailPage circleId="circle-baseline-monthly" section="subscription" />,
  },
  {
    // POO-453 B3 U0：圈子支持分区（原对象例外摘要 + 回跳，C9 语义）。
    id: 'circle-detail-support',
    region: '圈子',
    title: 'CircleSupportPanel（圈子支持）',
    note: '真实组件；fixture 支持 target（原对象晨星增长圈 + 例外摘要），回跳与人工核对回调 no-op。',
    render: () => (
      <div className="w-[560px] rounded-lg border border-border bg-background">
        <CircleSupportPanel target={fixtureCircleSupportTarget} onBack={() => {}} onRecheck={() => {}} />
      </div>
    ),
  },
  // ---------------------------------------------------------------------------
  // POO-453 B3 U0：第 3 批闸门场景（技能/提示词/自动化/空间选择/消息对话框）。
  // 面板类包一层卡片容器保持截图构图稳定；自动化与消息复用 playground 注册
  // 条目（wrapper/mockData 协议同源，见下方 registryScenes）；skill/prompts
  // 走 fixtures 夹具 props。
  // ---------------------------------------------------------------------------
  {
    id: 'project-skills-list',
    region: '技能与自动化',
    title: 'ProjectSkillsListPanel（项目技能列表）',
    note: '真实组件；fixture 三条项目技能（本地改动/已保存/待审核）+ 空间技能 + 系统技能；initialSkills 直挂，不走 IPC。',
    render: () => (
      <div className="w-[420px] rounded-lg border border-border bg-background">
        <ProjectSkillsListPanel
          scope={fixtureProjectSkillsScope}
          initialSkills={fixtureProjectSkills}
          initialEnablements={fixtureProjectEnablements}
          localStates={fixtureProjectSkillLocalStates}
          spaceSkills={fixtureSpaceSkills}
          systemSkills={[fixtureSystemSkill]}
          pendingReviewCount={1}
          onSelectSkill={() => {}}
          onCreateInChat={() => {}}
        />
      </div>
    ),
  },
  {
    id: 'project-prompts-page',
    region: '技能与自动化',
    title: 'ProjectPromptsPage（常用提示词）',
    note: '真实组件；fixture 两条提示词（一条可直编、一条他人待审核），prompts 直挂不走 IPC。',
    render: () => (
      <div className="w-[420px] rounded-lg border border-border bg-background">
        <ProjectPromptsPage
          scope={fixtureProjectSkillsScope}
          prompts={fixtureProjectPrompts}
          loadFailed={false}
          onRetry={() => {}}
          pendingReviewCount={1}
          onSelectPrompt={() => {}}
          onCreate={() => {}}
        />
      </div>
    ),
  },
  ...registryScenes,
  ...chatScenes,
  genuiCardScene,
  genuiAppCardScene,
  genuiChartScene,
  imageCardStackScene,
  distillSuggestionCardScene,
  chatTransferRowScene,
  assistantConversationScene(
    'assistant-conversation',
    'ChatDisplay（会话流 · 正常态）',
    '真实 Polo 标签页装配（NavigationProvider→ChatDisplay，与 App.tsx renderPolo 同组合）；会话 fixture 为多轮 markdown/代码块，输入区/来源/标签/状态条为真实组件。',
    assistantSession,
  ),
  assistantConversationScene(
    'assistant-conversation-streaming',
    'ChatDisplay（会话流 · 流式输出中）',
    '同一装配；末条消息 isStreaming 且 isProcessing=true，展示流式渲染与运行态。',
    assistantSessionStreaming,
  ),
  assistantSessionListScene(),
  productSpaceSkillsDialogScene(),
  workspaceShellScene(
    'workspace-home',
    'TabShell 工作台整页 · 首页路由',
    '真实 TabShell（TopBar+TabContent）+ ClientPageProvider + ClientHomeRouter；首页→我的圈子→详情为产品自身 navigate/back。Polo 标签页为占位（助手见 chat-* 与 assistant-*）。',
  ),
  workspaceShellScene(
    'workspace-assistant-tab',
    'TabShell 工作台整页 · Polo 助手标签页',
    '同一壳组合；mount 后经 openApp(POLO_APP_DEFINITION) 打开真实助手标签页，标签内容为 NavigationProvider→ChatDisplay 真实装配（会话为 fixture）。',
    { poloTab: true },
  ),
  workspaceShellScene(
    'workspace-circle-detail',
    'TabShell 工作台整页 · 圈子详情深路由',
    '同一壳组合，mount 后经 useClientPage().navigate 定位到晨星增长圈详情；顶栏返回/面包屑为真实路由栈。',
    { deepRoute: { circleId: 'circle-baseline-monthly', section: 'content' } },
  ),
  ...settingsScenes(),
]

/** Layer 2 (组件画廊) first, then layer-3 page/region scenes in product order. */
export const sceneRegions = ['组件画廊', '登录', '工作台整页', '工作台首页', '圈子', '技能与自动化', '空间', '消息', '助手', '设置']

export { productSpaceFixture }

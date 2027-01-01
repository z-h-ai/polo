/**
 * POO-666 — U5 驱动模块的纯面：授权窗 URL 白名单附着、页面分类、创建页双读回门禁、
 * 空间硬核对选择、选择器常量与产品源码一致（防 testid 漂移）。
 */
import { describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import {
  AUTH_CONSENT_WORDS,
  AUTH_NAME_INPUT_SELECTORS,
  AUTH_PAGE_FN_NAMES,
  AUTH_SELECTOR_VERSION,
  authPageFn,
  classifyAuthPage,
  isAuthWindowUrl,
  stabilityHolds,
  writeBackAccepted,
} from './auth-window-drive.ts'
import { POLO_SELECTORS, pickSpaceItem, type SpaceItem } from './polo-drive.ts'

if (typeof window === 'undefined') GlobalRegistrator.register({})

const samplesDir = join(fileURLToPath(import.meta.url), '..', '..', 'fixtures', 'dom-samples')
const load = (name: string): void => {
  document.documentElement.innerHTML = readFileSync(join(samplesDir, name), 'utf8')
}
const evalAuth = <T = Record<string, unknown>>(name: string, args?: unknown): T =>
  (0, eval)(authPageFn(name, args)) as T

describe('授权窗按 URL 白名单域附着（不按标题）', () => {
  it('open.feishu.cn 及子域命中', () => {
    expect(isAuthWindowUrl('https://open.feishu.cn/document_server/oauth/verify')).toBe(true)
    expect(isAuthWindowUrl('https://abc.open.feishu.cn/create?x=1')).toBe(true)
  })

  it('larksuite.com 及子域命中', () => {
    expect(isAuthWindowUrl('https://open.larksuite.com/oauth')).toBe(true)
  })

  it('accounts.feishu.cn 命中（U8 run3 选已有实证：重授权面 v3 OAuth 落此域）', () => {
    expect(isAuthWindowUrl('https://accounts.feishu.cn/oauth/v3/authorize?flow_id=x')).toBe(true)
  })

  it('仿冒域与无关域不命中', () => {
    expect(isAuthWindowUrl('https://open.feishu.cn.evil.example.com/oauth')).toBe(false)
    expect(isAuthWindowUrl('https://evil-feishu.cn/oauth')).toBe(false)
    expect(isAuthWindowUrl('https://staging.admin.z-h-ai.com/')).toBe(false)
    expect(isAuthWindowUrl('not-a-url')).toBe(false)
  })
})

describe('授权窗 page functions（auth-create / consent / login 样本）', () => {
  it('源码串可编译；未知名抛错', () => {
    for (const name of AUTH_PAGE_FN_NAMES) {
      expect(() => new Function(authPageFn(name, { value: 'x' }))).not.toThrow()
    }
    expect(() => authPageFn('nope')).toThrow('未知授权窗 page function')
  })

  it('创建页识别 + prefill 读取（663 前提：<用户名>的Polo AI）', () => {
    load('auth-create-page.html')
    const det = classifyAuthPage(evalAuth('detectAuthPage'))
    expect(det).toMatchObject({ page: 'create', prefill: '悟知的Polo AI' })
    const read = evalAuth('readCreateName')
    expect(read).toMatchObject({ ok: true, value: '悟知的Polo AI' })
  })

  it('登录页识别（→ NEED_USER:auth_window_login）与授权页识别', () => {
    load('auth-login-page.html')
    expect(classifyAuthPage(evalAuth('detectAuthPage'))?.page).toBe('login')
    load('auth-consent-page.html')
    const det = classifyAuthPage(evalAuth('detectAuthPage'))
    expect(det?.page).toBe('consent')
    expect(typeof det?.url).toBe('string')
  })

  it('写入带标记全名：原生 setter + input 事件，读回逐字相等；不同值即拒绝', () => {
    load('auth-create-page.html')
    const input = document.querySelector<HTMLInputElement>('input.ud__native-input')!
    const fullName = '悟知的Polo AI POO666-261231-1430'
    const written = evalAuth('writeCreateName', { value: fullName })
    expect(written).toMatchObject({ ok: true, valueAfter: fullName })
    expect(input.value).toBe(fullName)
    expect(writeBackAccepted(String(written.valueAfter), fullName)).toBe(true)
    expect(writeBackAccepted(`${fullName} `, fullName)).toBe(false)
    expect(writeBackAccepted('悟知的Polo AI', fullName)).toBe(false)
  })

  it('React 受控输入可写入（属性 accessor 拦截赋值时 setter 路径仍生效）', () => {
    load('auth-create-page.html')
    const input = document.querySelector<HTMLInputElement>('input.ud__native-input')!
    // 模拟受控输入：自有 value accessor 吃掉直接赋值（不落内部槽），读取照常透原型。
    const proto = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!
    let intercepted = 0
    Object.defineProperty(input, 'value', {
      get() { return proto.get!.call(this) },
      set() { intercepted += 1 /* 吃掉直接赋值 */ },
      configurable: true,
    })
    input.value = '直接赋值会被吃掉'
    expect(proto.get!.call(input)).toBe('悟知的Polo AI')
    expect(intercepted).toBe(1)
    // page function 走原型 setter（React 受控输入的正解路径）→ 内部位真实更新，读回可见。
    const written = evalAuth('writeCreateName', { value: 'POO666 写入' })
    expect(written.valueAfter).toBe('POO666 写入')
    expect(proto.get!.call(input)).toBe('POO666 写入')
    delete (input as unknown as Record<string, unknown>).value
  })

  it('双读回稳定协议：两次读数都与全名相等才允许点创建', () => {
    const fullName = '悟知的Polo AI POO666-261231-1430'
    expect(stabilityHolds(fullName, fullName, fullName)).toBe(true)
    expect(stabilityHolds(fullName, '悟知的Polo AI', fullName)).toBe(false)
    expect(stabilityHolds('悟知的Polo AI', fullName, fullName)).toBe(false)
  })

  it('点创建/授权按钮：按文案集合（集合外不点）', () => {
    load('auth-create-page.html')
    let clicked: EventTarget | null = null
    const listener = (e: Event): void => { clicked = e.target }
    document.addEventListener('click', listener)
    try {
      const ok = evalAuth('clickCreate')
      expect(ok).toMatchObject({ ok: true, clicked: '创建' })
      expect((clicked as unknown as HTMLElement).id).toBe('createBtn')
    } finally {
      document.removeEventListener('click', listener)
    }
    load('auth-consent-page.html')
    document.addEventListener('click', listener)
    try {
      const ok = evalAuth('clickAuthorize')
      expect(ok).toMatchObject({ ok: true, clicked: '开通并授权' })
      expect((clicked as unknown as HTMLElement).id).toBe('agreeBtn')
      expect(AUTH_CONSENT_WORDS).toContain('授权')
    } finally {
      document.removeEventListener('click', listener)
    }
  })

  it('名称框缺失/按钮缺失 → 结构化失败（failedAt + sample + 版本）', () => {
    load('feed-list.html')
    const read = evalAuth('readCreateName')
    expect(read.ok).toBe(false)
    expect((read as { failedAt: string }).failedAt).toBe('name_input_not_found')
    expect((read as { selectorVersion: string }).selectorVersion).toBe(AUTH_SELECTOR_VERSION)
    const click = evalAuth('clickAuthorize')
    expect(click.ok).toBe(false)
    expect((click as { failedAt: string }).failedAt).toBe('authorize_button_not_found')
  })

  it('appIdFromLocation：URL 带 cli_ 应用 id 时提取（三源之二）', () => {
    load('auth-consent-page.html')
    // location 不可改 host——这里只钉「无 appId 时返回 null」的容错面；真实 URL 形状属 U8 实测。
    const r = evalAuth('appIdFromLocation')
    expect(r.ok).toBe(true)
    expect(r.appId).toBeNull()
  })

  it('名称输入框候选清单以活页实证的 ud__native-input 打头（活页校准改这里）', () => {
    expect(AUTH_NAME_INPUT_SELECTORS[0]).toBe('input.ud__native-input')
    // 旧合成样本选择器保留在候选尾部（样本未跟进时兜底）。
    expect(AUTH_NAME_INPUT_SELECTORS).toContain('.app-create-input')
  })
})

describe('空间硬核对选择（polo-drive 纯函数）', () => {
  const items: SpaceItem[] = [
    { spaceId: 'sp_a', label: '空间A', x: 10, y: 10 },
    { spaceId: 'sp_fixture', label: '验收空间', x: 20, y: 20 },
  ]

  it('夹具空间在列 → 命中该条目', () => {
    const picked = pickSpaceItem(items, 'sp_fixture')
    expect(picked.found).toBe(true)
    if (picked.found) expect(picked.item.spaceId).toBe('sp_fixture')
  })

  it('夹具空间不在列 → SPACE_MISMATCH 素材（列出可选空间）', () => {
    const picked = pickSpaceItem(items, 'sp_missing')
    expect(picked.found).toBe(false)
    if (!picked.found) expect(picked.available).toEqual(['sp_a', 'sp_fixture'])
  })
})

describe('polo-drive 选择器与产品源码一致（防 testid 漂移）', () => {
  const homePage = readFileSync(
    join(fileURLToPath(import.meta.url), '..', '..', '..', '..', 'src', 'renderer', 'components', 'tab-browser', 'HomePage.tsx'),
    'utf8',
  )
  const connectCard = readFileSync(
    join(fileURLToPath(import.meta.url), '..', '..', '..', '..', 'src', 'renderer', 'components', 'connectors', 'ConnectCard.tsx'),
    'utf8',
  )
  const marketView = readFileSync(
    join(fileURLToPath(import.meta.url), '..', '..', '..', '..', 'src', 'renderer', 'components', 'connectors', 'ConnectorMarketView.tsx'),
    'utf8',
  )
  const confirmDialog = readFileSync(
    join(fileURLToPath(import.meta.url), '..', '..', '..', '..', 'src', 'renderer', 'components', 'ui', 'confirm-dialog.tsx'),
    'utf8',
  )

  it('连接器行 testid（HomePage.tsx 3432 行钉死）', () => {
    expect(POLO_SELECTORS.connectorRow).toBe('[data-testid="home-apps-strip-item-connector"]')
    expect(homePage).toContain("'home-apps-strip-item-connector'")
  })

  it('卡/断开/确认/配对 testid（ConnectCard.tsx + ConnectorMarketView.tsx）', () => {
    expect(POLO_SELECTORS.card).toBe('[data-testid="connector-card-feishu"]')
    expect(connectCard).toContain('`connector-card-${pkg.id}`')
    expect(connectCard).toContain('`connector-card-disconnect-${pkg.id}`')
    expect(connectCard).toContain('`connector-card-pair-${pkg.id}`')
    expect(POLO_SELECTORS.disconnectConfirm).toBe('[data-testid="connector-disconnect-confirm"]')
    expect(marketView).toContain("'connector-disconnect-confirm'")
    // U8 联调实证：确认弹层是 popover（animate-in 期间首次采样恒 covered），真实动作
    // 按钮是弹层内的 confirm-dialog-action——旅程点它，不点容器。
    expect(POLO_SELECTORS.disconnectConfirmAction)
      .toBe('[data-testid="connector-disconnect-confirm"] [data-testid="confirm-dialog-action"]')
    expect(confirmDialog).toContain('data-testid="confirm-dialog-action"')
  })
})

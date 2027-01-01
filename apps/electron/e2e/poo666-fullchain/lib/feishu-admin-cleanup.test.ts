/**
 * POO-666 验收条件 3 — feishu-admin-cleanup：allow-list 五种拒绝、清单差分、分页解析。
 * （红线负向：对无标记应用调用 cleanup 被拒绝且零页面动作——由 assertDeletable 钉。）
 */
import { describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import {
  ADMIN_PAGE_FN_NAMES,
  ADMIN_SELECTOR_VERSION,
  DELETE_CONFIRM_WORDS,
  DISABLE_CONFIRM_WORDS,
  PROTECTED_APP_IDS,
  adminPageFn,
  appIdFromAuthUrl,
  assertDeletable,
  diffAppLists,
  parseAdminListPage,
  parsePagination,
  protectedIds,
  tenantMatches,
  threeSourceMatch,
  type AdminApp,
} from './feishu-admin-cleanup.ts'

if (typeof window === 'undefined') GlobalRegistrator.register({})

const samplesDir = join(fileURLToPath(import.meta.url), '..', '..', 'fixtures', 'dom-samples')
const evalAdmin = <T = Record<string, unknown>>(name: string, args?: unknown): T =>
  (0, eval)(adminPageFn(name, args)) as T

const RUN = { currentRunId: 'poo666-20261231-143000' }
const EXPECTED = {
  appId: 'cli_ddd4444444444444',
  name: '悟知的Polo AI POO666-261231-1430',
  marker: 'POO666-261231-1430',
  runId: 'poo666-20261231-143000',
}

describe('assertDeletable：allow-list 五种拒绝', () => {
  it('无标记名拒绝（missing_marker）', () => {
    const r = assertDeletable({ id: EXPECTED.appId, name: '悟知的Polo AI' }, EXPECTED, RUN)
    expect(r).toMatchObject({ ok: false, reason: 'missing_marker' })
  })

  it('id 不等拒绝（id_mismatch）', () => {
    const r = assertDeletable({ id: 'cli_zzz9999999999999', name: EXPECTED.name }, EXPECTED, RUN)
    expect(r).toMatchObject({ ok: false, reason: 'id_mismatch' })
  })

  it('名字不等拒绝（name_mismatch）——id 对但名字差一字也不删', () => {
    const r = assertDeletable({ id: EXPECTED.appId, name: `${EXPECTED.name} ` }, EXPECTED, RUN)
    expect(r).toMatchObject({ ok: false, reason: 'name_mismatch' })
  })

  it('保护名单 cli_aa66d25dcef81c10 拒绝（protected_id）——即便其余全对', () => {
    const r = assertDeletable(
      { id: 'cli_aa66d25dcef81c10', name: 'wow飞书cli' },
      { ...EXPECTED, appId: 'cli_aa66d25dcef81c10', name: 'wow飞书cli', marker: '' },
      RUN,
    )
    expect(r).toMatchObject({ ok: false, reason: 'protected_id' })
    expect(PROTECTED_APP_IDS.has('cli_aa66d25dcef81c10')).toBe(true)
  })

  it('非本 runId 拒绝（runid_mismatch）', () => {
    const r = assertDeletable(
      { id: EXPECTED.appId, name: EXPECTED.name },
      { ...EXPECTED, runId: 'poo666-20251201-090000' },
      RUN,
    )
    expect(r).toMatchObject({ ok: false, reason: 'runid_mismatch' })
  })

  it('全对才放行', () => {
    const r = assertDeletable({ id: EXPECTED.appId, name: EXPECTED.name }, EXPECTED, RUN)
    expect(r).toMatchObject({ ok: true })
  })

  it('protectedIds 并入 H01 清单 id', () => {
    const ids = protectedIds(['cli_aaa1111111111111'])
    expect(ids.has('cli_aa66d25dcef81c10')).toBe(true)
    expect(ids.has('cli_aaa1111111111111')).toBe(true)
    expect(ids.size).toBe(2)
  })
})

describe('三源 appId 核对与租户域', () => {
  it('appIdFromAuthUrl：路径式与参数式，取不到为 null', () => {
    expect(appIdFromAuthUrl('https://open.feishu.cn/app/cli_abc123456/baseinfo')).toBe('cli_abc123456')
    expect(appIdFromAuthUrl('https://open.feishu.cn/auth?appId=cli_xyz789&redirect=x')).toBe('cli_xyz789')
    expect(appIdFromAuthUrl('https://open.feishu.cn/document/')).toBeNull()
  })

  it('threeSourceMatch：三源全等且非空才 true', () => {
    expect(threeSourceMatch('cli_a', 'cli_a', 'cli_a')).toBe(true)
    expect(threeSourceMatch('cli_a', 'cli_b', 'cli_a')).toBe(false)
    expect(threeSourceMatch(null, 'cli_a', 'cli_a')).toBe(false)
    expect(threeSourceMatch('', '', '')).toBe(false)
  })

  it('tenantMatches：host=后台域或其子域', () => {
    expect(tenantMatches('zhihui-ai.feishu.cn', 'zhihui-ai.feishu.cn')).toBe(true)
    expect(tenantMatches('sub.zhihui-ai.feishu.cn', 'zhihui-ai.feishu.cn')).toBe(true)
    expect(tenantMatches('evil-feishu.cn', 'zhihui-ai.feishu.cn')).toBe(false)
    expect(tenantMatches('other.feishu.cn', 'zhihui-ai.feishu.cn')).toBe(false)
  })
})

describe('后台 page functions（admin-app-list.html）', () => {
  it('源码串可编译；未知名生成期抛错', () => {
    for (const name of ADMIN_PAGE_FN_NAMES) {
      expect(() => new Function(adminPageFn(name, { page: 1, words: ['停用'] }))).not.toThrow()
    }
    expect(() => adminPageFn('nope')).toThrow('未知后台 page function')
  })

  it('adminListPage：逐页枚举出 {id,name}（活页实证形状：行无 id、名字在内层元素）', () => {
    document.documentElement.innerHTML = readFileSync(join(samplesDir, 'admin-app-list.html'), 'utf8')
    const raw = evalAdmin('adminListPage')
    const parsed = parseAdminListPage(raw)
    expect(parsed).not.toBeNull()
    expect(parsed!.apps).toHaveLength(3)
    // 行 DOM 不带 id（活页实证）——id 空串；名字取内层 .appcenter-app-cell-name，不带描述。
    expect(parsed!.apps[0]).toEqual({ id: '', name: 'wow飞书cli' })
    expect(parsed!.apps[1]!.name).toBe('固定验收机器人（占位名）')
    expect(parsed!.apps[1]!.name).not.toContain('验收固定机器人')
  })

  it('adminOpenDetailByName：按名字精确匹配行并点击（行是 JS 点击）；未命中结构化失败', () => {
    document.documentElement.innerHTML = readFileSync(join(samplesDir, 'admin-app-list.html'), 'utf8')
    let clicked: EventTarget | null = null
    const listener = (e: Event): void => { clicked = e.target }
    document.addEventListener('click', listener)
    try {
      const ok = evalAdmin('adminOpenDetailByName', { name: '周报助手' })
      expect(ok).toMatchObject({ ok: true, name: '周报助手' })
      expect((clicked as unknown as HTMLElement).className).toContain('ud__table-row')
      const bad = evalAdmin('adminOpenDetailByName', { name: '不存在的应用' })
      expect(bad.ok).toBe(false)
      expect((bad as { failedAt: string }).failedAt).toContain('row_not_found')
      // 描述含名字但首行不等 → 不误命中（子串误命中防线）。
      const partial = evalAdmin('adminOpenDetailByName', { name: 'wow飞书' })
      expect(partial.ok).toBe(false)
    } finally {
      document.removeEventListener('click', listener)
    }
  })

  it('appIdFromLocation：详情页 URL 提取与无 appId 容错（正则与 auth 版同构）', () => {
    document.documentElement.innerHTML = '<div></div>'
    const r = evalAdmin('appIdFromLocation')
    expect(r.ok).toBe(true)
    // happy-dom location 不可改 host——真实 /appCenter/manage/cli_x 提取路径由 H05 现场验证；
    // 此处钉容错面（无 appId → null）。
    expect(r.appId).toBeNull()
  })

  it('adminPagination：解析 .ud__pagination-item-N 与 active 当前页', () => {
    document.documentElement.innerHTML = readFileSync(join(samplesDir, 'admin-app-list.html'), 'utf8')
    const parsed = parsePagination(evalAdmin('adminPagination'))
    expect(parsed).toEqual({ pages: 2, current: 1, singlePage: false })
  })

  it('adminGotoPage：点第 2 页派发点击；越界页结构化失败', () => {
    document.documentElement.innerHTML = readFileSync(join(samplesDir, 'admin-app-list.html'), 'utf8')
    let clicked: EventTarget | null = null
    const listener = (e: Event): void => { clicked = e.target }
    document.addEventListener('click', listener)
    try {
      const ok = evalAdmin('adminGotoPage', { page: 2 })
      expect(ok).toMatchObject({ ok: true, page: 2 })
      expect((clicked as unknown as HTMLElement).className).toContain('ud__pagination-item-2')
      const bad = evalAdmin('adminGotoPage', { page: 9 })
      expect(bad.ok).toBe(false)
      expect((bad as { failedAt: string }).failedAt).toContain('page_item_not_found')
    } finally {
      document.removeEventListener('click', listener)
    }
  })

  it('adminDisableSwitch：点 .active-switch .ud__switch；无开关页结构化失败', () => {
    document.documentElement.innerHTML = readFileSync(join(samplesDir, 'admin-app-list.html'), 'utf8')
    // 样本页没有 .active-switch → failedAt=switch_not_found（红线：集合外页面零动作）。
    const bad = evalAdmin('adminDisableSwitch')
    expect(bad.ok).toBe(false)
    expect((bad as { failedAt: string }).failedAt).toBe('switch_not_found')
    // 贴一个开关再点。
    document.body.insertAdjacentHTML('beforeend',
      '<div class="active-switch"><span class="ud__switch">已启用</span></div>')
    let clicked: EventTarget | null = null
    const listener = (e: Event): void => { clicked = e.target }
    document.addEventListener('click', listener)
    try {
      const ok = evalAdmin('adminDisableSwitch')
      expect(ok.ok).toBe(true)
      expect((clicked as unknown as HTMLElement).classList.contains('ud__switch')).toBe(true)
    } finally {
      document.removeEventListener('click', listener)
    }
  })

  it('adminConfirm：只点文案集合内的按钮（停用/删除确认）', () => {
    document.body.innerHTML =
      '<button id="cancel">取消</button><button id="confirm">停用</button>'
    let clicked: EventTarget | null = null
    const listener = (e: Event): void => { clicked = e.target }
    document.addEventListener('click', listener)
    try {
      const ok = evalAdmin('adminConfirm', { words: DISABLE_CONFIRM_WORDS })
      expect(ok).toMatchObject({ ok: true, clicked: '停用' })
      expect((clicked as unknown as HTMLElement).id).toBe('confirm')
    } finally {
      document.removeEventListener('click', listener)
    }
  })

  it('adminDeleteClick：只认「删除/删除应用」主按钮；集合外文案不点', () => {
    document.body.innerHTML =
      '<button id="rename">重命名</button><button id="del">删除</button>'
    let clicked: EventTarget | null = null
    const listener = (e: Event): void => { clicked = e.target }
    document.addEventListener('click', listener)
    try {
      const ok = evalAdmin('adminDeleteClick')
      expect(ok).toMatchObject({ ok: true, clicked: '删除' })
      expect((clicked as unknown as HTMLElement).id).toBe('del')
      document.body.innerHTML = '<button id="rename">重命名</button>'
      const bad = evalAdmin('adminDeleteClick')
      expect(bad.ok).toBe(false)
      expect((bad as { failedAt: string }).failedAt).toBe('delete_button_not_found')
    } finally {
      document.removeEventListener('click', listener)
    }
  })

  it('失败结构带 selectorVersion 与样本（≤20KB）', () => {
    document.body.innerHTML = '<div>没有任何按钮</div>'
    const bad = evalAdmin('adminConfirm', { words: DELETE_CONFIRM_WORDS })
    expect((bad as { selectorVersion: string }).selectorVersion).toBe(ADMIN_SELECTOR_VERSION)
    const sample = String((bad as { sample: string }).sample)
    expect(sample.length).toBeGreaterThan(0)
    expect(sample.length).toBeLessThanOrEqual(20000)
  })
})

describe('清单差分（验收条件 3 / ACC-06）', () => {
  const pre: AdminApp[] = [
    { id: 'cli_aaa1111111111111', name: 'wow飞书cli' },
    { id: 'cli_bbb2222222222222', name: '固定验收机器人' },
    { id: 'cli_ccc3333333333333', name: '周报助手' },
  ]

  it('干净收场：数量回落 + 无残留 + 存量齐全', () => {
    const d = diffAppLists(pre, [
      { id: 'cli_aaa1111111111111', name: 'wow飞书cli' },
      { id: 'cli_bbb2222222222222', name: '固定验收机器人' },
      { id: 'cli_ccc3333333333333', name: '周报助手' },
    ])
    expect(d.countSettled).toBe(true)
    expect(d.markedLeftovers).toHaveLength(0)
    expect(d.protectedIntact).toBe(true)
  })

  it('标记应用残留识别（→ 退 5）', () => {
    const d = diffAppLists(pre, [
      ...pre,
      { id: 'cli_ddd4444444444444', name: '悟知的Polo AI POO666-261231-1430' },
    ])
    expect(d.countSettled).toBe(false)
    expect(d.markedLeftovers).toHaveLength(1)
    expect(d.markedLeftovers[0]!.name).toContain('POO666-')
  })

  it('存量缺失识别（H01 的 id 不在删除后清单 → 红线告警；按名缺失并列告警）', () => {
    const d = diffAppLists(pre, pre.slice(1))
    expect(d.protectedIntact).toBe(false)
    // U8 活页校准：id 有值按 id 核对，名字缺失并列进告警（防同名换血）。
    expect(d.missingProtected).toEqual(['cli_aaa1111111111111', 'wow飞书cli'])
    // 数量恰好相等但内容不同——数量回落不掩盖存量缺失。
    const d2 = diffAppLists(pre, [
      { id: 'cli_bbb2222222222222', name: '固定验收机器人' },
      { id: 'cli_ccc3333333333333', name: '周报助手' },
      { id: 'cli_new5555555555555', name: '新应用' },
    ])
    expect(d2.countSettled).toBe(true)
    expect(d2.protectedIntact).toBe(false)
  })

  it('存量缺失识别（活页现状：行无 id → 按名核对）', () => {
    const before: AdminApp[] = [
      { id: '', name: 'wow飞书cli' },
      { id: '', name: '固定验收机器人（占位名）' },
      { id: '', name: '周报助手' },
    ]
    const intact = diffAppLists(before, [...before])
    expect(intact.protectedIntact).toBe(true)
    const lostOne = diffAppLists(before, before.slice(1))
    expect(lostOne.protectedIntact).toBe(false)
    expect(lostOne.missingProtected).toEqual(['wow飞书cli'])
    expect(lostOne.countSettled).toBe(false)
  })
})

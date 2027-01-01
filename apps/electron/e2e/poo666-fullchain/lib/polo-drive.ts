/**
 * POO-666 — Polo 主窗口 CDP 驱动：进连接器页、读卡状态、点「+」/断开、截图。
 *
 * 选择器全部钉自产品源码（HomePage.tsx / ConnectCard.tsx / ConnectorMarketView.tsx /
 * login.ts），改动 testid 时这里与 journeys 断言同批盘点。断开按钮默认
 * `opacity-0 pointer-events-none`、hover 才显形（ConnectCard 的 group-hover 纪律）——
 * 复刻 journeys/home-redesign.ts 的 hover 手法：真实 mouseMoved 后按条件等
 * pointerEvents 翻转，不 sleep。
 */

import {
  clickAt,
  clickSelector,
  evaluate,
  sleep,
  waitFor,
  type CdpSession,
} from '../../live-admin/cdp.ts'

export const POLO_SELECTORS = {
  homeHub: '[data-testid="home-app-hub"]',
  /** 首页连接器行（HomePage.tsx stripRows → HomeAppStripItem testId 传参，3432 行钉死）。 */
  connectorRow: '[data-testid="home-apps-strip-item-connector"]',
  /** 连接器页容器（ConnectorMarketView.tsx:188）。 */
  connectorMarket: '[data-testid="connector-market-view"]',
  card: '[data-testid="connector-card-feishu"]',
  /** 「+」：卡片直接子按钮（idle 且非 setup 形态；不依赖界面语言）。 */
  cardIdlePlus: '[data-testid="connector-card-feishu"][data-status="idle"] > button',
  /** setup 形态的连接按钮（平台被声明过时出现）。 */
  cardSetupConnect: '[data-testid="connector-setup-connect-feishu"]',
  disconnect: '[data-testid="connector-card-disconnect-feishu"]',
  /** 断开确认弹层（容器 testid；开没开用它等）。 */
  disconnectConfirm: '[data-testid="connector-disconnect-confirm"]',
  /** 弹层里的真实「断开」动作按钮（confirm-dialog.tsx 的 confirm-dialog-action；点它才确认）。 */
  disconnectConfirmAction: '[data-testid="connector-disconnect-confirm"] [data-testid="confirm-dialog-action"]',
  /** 连上即认主断言面：pair 按钮只在 owner===undefined 时出现（出现=未认主=红）。 */
  pair: '[data-testid="connector-card-pair-feishu"]',
  spaceScreen: '[data-testid="product-space-select-screen"]',
  spaceItem: '[data-testid="product-space-select-item"]',
  spaceConfirm: '[data-testid="product-space-select-confirm"]',
} as const

export interface CardStatus {
  status: 'idle' | 'connecting' | 'connected' | 'missing'
  hasPairButton: boolean
  messagingState: string
}

/** 读飞书卡状态（missing=卡片不在 DOM，常见于连接器页未加载或空间无该行）。 */
export async function readCardStatus(main: CdpSession): Promise<CardStatus> {
  const raw = await evaluate<{ status: string; hasPairButton: boolean; messagingState: string } | null>(main, `(() => {
    const card = document.querySelector(${JSON.stringify(POLO_SELECTORS.card)});
    if (!card) return null;
    return {
      status: card.getAttribute('data-status') || 'idle',
      hasPairButton: !!card.querySelector(${JSON.stringify(POLO_SELECTORS.pair)}) || !!document.querySelector(${JSON.stringify(POLO_SELECTORS.pair)}),
      messagingState: card.getAttribute('data-messaging-state') || 'unknown',
    };
  })()`)
  if (!raw) return { status: 'missing', hasPairButton: false, messagingState: 'unknown' }
  return raw as CardStatus
}

/** 等卡片翻到目标状态；超时抛错（调用方转成具名检查）。 */
export async function waitForCardStatus(main: CdpSession, status: CardStatus['status'], timeoutMs: number): Promise<CardStatus> {
  const deadline = Date.now() + timeoutMs
  let last: CardStatus | null = null
  while (Date.now() < deadline) {
    last = await readCardStatus(main).catch(() => null)
    if (last && last.status === status) return last
    await sleep(400)
  }
  throw new Error(`等待卡片状态 ${status} 超时（${timeoutMs}ms，最后：${JSON.stringify(last)}）`)
}

/** 进连接器页：滚进视口后点首页连接器行，等连接器页容器出现。 */
export async function openConnectorsPage(main: CdpSession, timeoutMs = 20_000): Promise<void> {
  await evaluate(main, `(() => {
    const el = document.querySelector(${JSON.stringify(POLO_SELECTORS.connectorRow)});
    if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center' });
    return !!el;
  })()`).catch(() => false)
  await clickSelector(main, POLO_SELECTORS.connectorRow, 10_000)
  await waitFor(main, '连接器页 connector-market-view', timeoutMs,
    `Boolean(document.querySelector(${JSON.stringify(POLO_SELECTORS.connectorMarket)}))`, 300)
}

/**
 * 真实悬停卡片（home-redesign 手法：mouseMoved 到卡片中心，不按下），等断开按钮
 * hover 显形（pointerEvents 翻转），返回显形后的按钮中心点。断开按钮默认
 * opacity-0 pointer-events-none，不 hover 直接点会被遮挡检查拒绝。
 */
export async function hoverCardToRevealDisconnect(main: CdpSession, timeoutMs = 10_000): Promise<{ x: number; y: number }> {
  const revealed = `(() => {
    const card = document.querySelector(${JSON.stringify(POLO_SELECTORS.card)});
    if (!card) return null;
    const btn = card.querySelector(${JSON.stringify(POLO_SELECTORS.disconnect)});
    if (!btn) return null;
    const st = getComputedStyle(btn);
    if (st.pointerEvents === 'none' || parseFloat(st.opacity) === 0) return null;
    const r = card.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, covered: false };
  })()`
  // 先把鼠标移到卡片上（触发 group-hover），再轮询等显形。
  const rect = await evaluate<{ x: number; y: number } | null>(main, `(() => {
    const card = document.querySelector(${JSON.stringify(POLO_SELECTORS.card)});
    if (!card) return null;
    const r = card.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`)
  if (!rect) throw new Error('悬停目标不存在：连接器页无飞书卡')
  await main.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x, y: rect.y, button: 'left', clickCount: 0, pointerType: 'mouse' }, main.sessionId)
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const point = await evaluate<{ x: number; y: number } | null>(main, revealed).catch(() => null)
    if (point) return { x: point.x, y: point.y }
    await sleep(250)
  }
  throw new Error(`断开按钮 hover 未显形（${timeoutMs}ms）——卡片是否 connected 态？`)
}

/**
 * 确保连接器页可见（U8 校准 run1b 实证：实例重启后恢复的路由不在连接器页时，
 * 连接器市场元素留在 DOM 但 0×0 不可见）——刷新渲染进程回主页（主进程通道不受
 * 渲染进程 reload 影响），再走主页连接器行进入。
 */
export async function ensureConnectorPageVisible(main: CdpSession, timeoutMs = 30_000): Promise<void> {
  const visible = await evaluate(main, `(() => {
    const card = document.querySelector('[data-testid="connector-card-feishu"]');
    if (!card) return false;
    const r = card.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  })()`).catch(() => false)
  if (visible) return
  // 首选：连接器已在标签条上（run1b 实证：它作为后台标签存在，div.hidden 容器）——
  // 点可见的「连接器」topbar 标签激活它。
  const tab = await evaluate(main, `(() => {
    const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const hits = [...document.querySelectorAll('[data-testid="topbar-tab"]')].filter((el) => vis(el) && String(el.innerText || '').trim() === '连接器');
    if (hits.length === 0) return null;
    const r = hits[0].getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`).catch(() => null)
  if (tab && typeof tab.x === 'number' && typeof tab.y === 'number') {
    await clickAt(main, tab.x, tab.y)
    const nowVisible = await evaluate(main, `(() => {
      const card = document.querySelector('[data-testid="connector-card-feishu"]');
      if (!card) return false;
      const r = card.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    })()`).catch(() => false)
    if (nowVisible) return
  }
  // 次选：reload 回主页（窗口恢复可能直接带回连接器标签）。
  await evaluate(main, 'location.reload()').catch(() => {})
  // reload 后恢复的标签可能就是连接器页（窗口恢复含标签集）——等卡片可见或主页
  // 出现，二者任一即继续；卡片可见时无需再走连接器行。
  await waitFor(main, 'reload 后主页或连接器卡可见', 75_000,
    `(() => {
      const card = document.querySelector('[data-testid="connector-card-feishu"]');
      if (card) { const r = card.getBoundingClientRect(); if (r.width > 0 && r.height > 0) return true; }
      return Boolean(document.querySelector('[data-testid="home-app-hub"]'));
    })()`, 500)
  const visibleAfter = await evaluate(main, `(() => {
    const card = document.querySelector('[data-testid="connector-card-feishu"]');
    if (!card) return false;
    const r = card.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  })()`).catch(() => false)
  if (visibleAfter) return
  await openConnectorsPage(main, timeoutMs)
}

/** ensureConnectorPageVisible 两轮（reload 完整恢复实测 >40s，单轮 30-40s 会误判）。 */
export async function ensureConnectorPageVisibleRetry(main: CdpSession, attempts = 2): Promise<void> {
  for (let i = 0; i < attempts; i++) {
    try {
      await ensureConnectorPageVisible(main)
      return
    } catch (err) {
      if (i === attempts - 1) throw err
    }
  }
}

/** 点「+」（结构选择器；setup 形态回落专用按钮）。 */
export async function clickConnectPlus(main: CdpSession): Promise<{ via: 'idle-plus' | 'setup-connect' }> {
  await ensureConnectorPageVisibleRetry(main)
  const hasPlus = await evaluate<boolean>(main,
    `Boolean(document.querySelector(${JSON.stringify(POLO_SELECTORS.cardIdlePlus)}))`).catch(() => false)
  if (hasPlus) {
    await clickSelector(main, POLO_SELECTORS.cardIdlePlus, 10_000)
    return { via: 'idle-plus' }
  }
  await clickSelector(main, POLO_SELECTORS.cardSetupConnect, 10_000)
  return { via: 'setup-connect' }
}

export interface DisconnectOutcome {
  ok: boolean
  detail: string
}

/**
 * 等元素不遮挡再点（弹层专用）：clickSelector 对「元素存在但首次采样 covered」直接
 * 抛错（waitFor 见真值即返）——确认弹层是 popover，开场 animate-in 期间中心点的
 * elementFromPoint 落在锚点/过渡层上，必须自轮询到 covered=false 再点。
 */
async function clickUncovered(main: CdpSession, selector: string, timeoutMs: number): Promise<void> {
  const expr = `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    const x = r.x + r.width / 2, y = r.y + r.height / 2;
    const hit = document.elementFromPoint(x, y);
    const covered = !(hit === el || el.contains(hit) || (hit && hit.contains(el)));
    return covered ? null : { x, y };
  })()`
  const point = await waitFor<{ x: number; y: number }>(main, `未被遮挡的 ${selector}`, timeoutMs, expr, 250)
  await clickAt(main, point.x, point.y)
}

/**
 * 产品内「断开连接」：hover 显形 → 点断开 → 等确认弹层出现 → 弹层动画落定后点其中
 * 的真实「断开」动作按钮（confirm-dialog-action；容器 testid 只证明弹层开着）→
 * 等卡片回 idle。（新建路起步烧播种身份、收尾烧测试机器人身份，都走这条真实用户路径。）
 */
export async function disconnectInProduct(main: CdpSession, timeoutMs = 30_000): Promise<DisconnectOutcome> {
  // U8 校准（run1b 实证两轮）：实例重启后连接器页元素留在 DOM 但**不可见**
  //（rect 0×0，活动标签不在连接器页）——hover 前先确认卡片**可见**，不可见则
  // 走主页连接器行重新进入（行元素本身可见）。
  const cardVisible = await evaluate(main, `(() => {
    const card = document.querySelector('[data-testid="connector-card-feishu"]');
    if (!card) return false;
    const r = card.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  })()`).catch(() => false)
  if (!cardVisible) {
    await openConnectorsPage(main)
  }
  await hoverCardToRevealDisconnect(main, timeoutMs)
  await clickSelector(main, POLO_SELECTORS.disconnect, 5_000)
  // 弹层出现（容器 testid，ConnectorMarketView.tsx:127）+ 其动作按钮不遮挡后真实点击。
  await waitFor(main, '断开确认弹层出现', 10_000,
    `Boolean(document.querySelector(${JSON.stringify(POLO_SELECTORS.disconnectConfirm)}))`, 250)
  await clickUncovered(main, POLO_SELECTORS.disconnectConfirmAction, 10_000)
  await waitForCardStatus(main, 'idle', timeoutMs)
  return { ok: true, detail: '卡片已回 idle（断开完成）' }
}

/** 截图到证据目录（Polo 主窗 CDP 可用；失败返回 null 不抛）。 */
export async function screenshotPolo(main: CdpSession, file: string): Promise<number | null> {
  try {
    const { screenshot } = await import('../../live-admin/cdp.ts')
    return await screenshot(main, file)
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// 空间硬核对（Plan 步骤 2：防新建路身份落错作用域、回采污染夹具①）
// ---------------------------------------------------------------------------

export interface SpaceItem {
  spaceId: string
  label: string
  x: number
  y: number
}

/** 读空间选择页的条目（product-space-select-item 的 data-space-id）。 */
export async function readSpaceItems(main: CdpSession): Promise<SpaceItem[]> {
  return await evaluate<SpaceItem[]>(main, `(() => {
    const nodes = document.querySelectorAll(${JSON.stringify(POLO_SELECTORS.spaceItem)});
    const items = [];
    for (const el of nodes) {
      const r = el.getBoundingClientRect();
      items.push({
        spaceId: el.getAttribute('data-space-id') || '',
        label: (el.innerText || el.textContent || '').trim().slice(0, 60),
        x: r.x + r.width / 2,
        y: r.y + r.height / 2,
      });
    }
    return items;
  })()`).catch(() => [])
}

/** 纯函数：夹具空间是否可选（单测钉）。 */
export function pickSpaceItem(
  items: readonly SpaceItem[],
  fixtureSpaceId: string,
): { found: true; item: SpaceItem } | { found: false; available: string[] } {
  const hit = items.find((i) => i.spaceId === fixtureSpaceId)
  return hit ? { found: true, item: hit } : { found: false, available: items.map((i) => i.spaceId) }
}

/**
 * 空间硬核对：在空间选择页按夹具 spaceId 选中再确认；等主页根节点出现。
 * 不等且不可选 → SPACE_MISMATCH（调用方退 2，不进后续步骤）。
 */
export async function ensureSpace(
  main: CdpSession,
  fixtureSpaceId: string,
  timeoutMs = 60_000,
): Promise<{ ok: boolean; screen: 'home' | 'space-mismatch'; detail: string }> {
  const onScreen = await evaluate<boolean>(main,
    `Boolean(document.querySelector(${JSON.stringify(POLO_SELECTORS.spaceScreen)}))`).catch(() => false)
  if (!onScreen) {
    // 已直接落主页（默认空间即唯一空间/已选空间）。种子行是否真显示由连接器页那步验。
    const home = await waitFor(main, '主页 home-app-hub', timeoutMs,
      `Boolean(document.querySelector(${JSON.stringify(POLO_SELECTORS.homeHub)}))`, 400).then(() => true).catch(() => false)
    return home
      ? { ok: true, screen: 'home', detail: '登录直达主页（无空间选择页），空间核对由连接器页种子行兜底' }
      : { ok: false, screen: 'space-mismatch', detail: '既无空间选择页也等不到主页（登录落点异常）' }
  }
  const items = await readSpaceItems(main)
  const picked = pickSpaceItem(items, fixtureSpaceId)
  if (!picked.found) {
    return { ok: false, screen: 'space-mismatch', detail: `空间选择页无夹具空间 ${fixtureSpaceId}（可选：${picked.available.join('、') || '无'}）——SPACE_MISMATCH` }
  }
  await clickAt(main, picked.item.x, picked.item.y)
  await sleep(300)
  await clickSelector(main, POLO_SELECTORS.spaceConfirm, 10_000)
  await waitFor(main, '主页 home-app-hub（选空间后）', timeoutMs,
    `Boolean(document.querySelector(${JSON.stringify(POLO_SELECTORS.homeHub)}))`, 400)
  return { ok: true, screen: 'home', detail: `已按夹具空间选中并确认：${fixtureSpaceId}` }
}

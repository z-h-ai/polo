/**
 * POO-666 — 飞书管理后台清理腿：allow-list 安全判定 + 后台 page functions + 清单差分核对。
 *
 * 安全模型（Plan「清理腿」节）：**allow-list**——销毁 handoff 只在 `assertDeletable`
 * 通过后发出；三源 appId（身份目录 auth status、创建后授权窗 URL、后台清单 id）全等
 * 才允许销毁；`PROTECTED` 硬编码存量应用（含「wow飞书cli」cli_aa66d25dcef81c10）永不删。
 * 两段式 handoff：`resolve` 读回页面身份 → 脚本核对 → 才发 `destroy`；任何不相等不销毁。
 */

/** 存量保护名单（硬编码；红线：cli_aa66d25dcef81c10「wow飞书cli」绝不删）。 */
export const PROTECTED_APP_IDS: ReadonlySet<string> = new Set([
  'cli_aa66d25dcef81c10',
])

/** 运行时保护名单＝硬编码名单 ∪ H01 清单里的全部 id（防同轮误伤存量）。 */
export function protectedIds(preListIds: readonly string[]): Set<string> {
  return new Set([...PROTECTED_APP_IDS, ...preListIds])
}

export interface AdminApp {
  id: string
  name: string
}

export interface DeletableExpectation {
  /** 三源核对过的 appId（身份目录=授权窗 URL=后台 id）。 */
  appId: string
  /** 带本 run 完整标记的创建全名。 */
  name: string
  /** 本 run 完整标记（POO666-<YYMMDD>-<HHMM>）。 */
  marker: string
  /** 本 run 的 runId。 */
  runId: string
}

export type DeletableRejectReason =
  | 'protected_id'
  | 'id_mismatch'
  | 'name_mismatch'
  | 'missing_marker'
  | 'runid_mismatch'

export type AssertDeletableResult =
  | { ok: true; app: AdminApp }
  | { ok: false; reason: DeletableRejectReason; detail: string }

/**
 * allow-list 判定（验收条件 3 的五种拒绝逐一对应）：被审应用必须同时满足
 * ①不在保护名单；②id 与三源核对值相等；③名字与创建全名逐字相等；④名字含本 run
 * 完整标记；⑤期望记录的 runId 是本 run。任一不满足 → 结构化拒绝（零页面动作）。
 */
export function assertDeletable(
  app: AdminApp,
  expected: DeletableExpectation,
  opts: { currentRunId: string },
): AssertDeletableResult {
  if (PROTECTED_APP_IDS.has(app.id)) {
    return { ok: false, reason: 'protected_id', detail: `${app.id} 在硬编码保护名单，任何情况下不删` }
  }
  if (app.id !== expected.appId) {
    return { ok: false, reason: 'id_mismatch', detail: `页面应用 id=${app.id} 与三源核对值 ${expected.appId} 不等` }
  }
  // 标记检查先于逐字名比对：无标记名字必须报 missing_marker（红线主因），不能被
  // name_mismatch 淹没。
  if (!app.name.includes(expected.marker)) {
    return { ok: false, reason: 'missing_marker', detail: `应用名不含本 run 完整标记 ${expected.marker}` }
  }
  if (app.name !== expected.name) {
    return { ok: false, reason: 'name_mismatch', detail: `页面应用名「${app.name}」与创建全名「${expected.name}」逐字不等` }
  }
  if (expected.runId !== opts.currentRunId) {
    return { ok: false, reason: 'runid_mismatch', detail: `期望记录 runId=${expected.runId} 不是本 run（${opts.currentRunId}）——跨轮清理拒绝` }
  }
  return { ok: true, app }
}

// ---------------------------------------------------------------------------
// 三源 appId 核对
// ---------------------------------------------------------------------------

/**
 * 从授权窗 URL 提取 appId（创建/授权后的地址）。容错两类形态：
 * 路径式 `…/app/cli_xxx/…` 与参数式 `?appId=cli_xxx`。真实形状属开工前实测项
 * （Plan 已列）；取不到返回 null，届时启用替代三源（H01 前无该标记名＋标记唯一＋
 * 身份 appId），此处不猜。
 */
export function appIdFromAuthUrl(url: string): string | null {
  const path = /\/app\/(cli_[A-Za-z0-9]+)/.exec(url)
  if (path) return path[1] ?? null
  const param = /[?&]appId=(cli_[A-Za-z0-9]+)/.exec(url)
  if (param) return param[1] ?? null
  return null
}

/** 三源全等核对：身份目录 appId＝创建后授权窗 URL 中的 appId＝后台清单 id。 */
export function threeSourceMatch(a: string | null, b: string | null, c: string | null): boolean {
  return a !== null && a !== '' && a === b && b === c
}

/** 租户域核对（H01）：页面 host 必须是目标后台域本身或其子域。 */
export function tenantMatches(host: string, adminBase: string): boolean {
  const h = host.toLowerCase()
  const base = adminBase.toLowerCase().replace(/:\/+/, '').replace(/\/.*$/, '')
  return h === base || h.endsWith(`.${base}`)
}

// ---------------------------------------------------------------------------
// 后台 page functions（自包含源码串；失败返回结构化 {ok:false, failedAt, sample}）
// ---------------------------------------------------------------------------

export const ADMIN_SELECTOR_VERSION = '2026-12-29'

const ADMIN_HELPERS_SRC = [
  'var __VER=' + JSON.stringify(ADMIN_SELECTOR_VERSION) + ';',
  'function __fail(stage, el){',
  '  var s="";',
  '  try { s = el && el.outerHTML ? el.outerHTML : (document.body ? document.body.outerHTML : ""); } catch (e) { s=""; }',
  '  return { ok:false, failedAt:stage, selectorVersion:__VER, sample:String(s).slice(0,20000) };',
  '}',
  'function __text(el){ return el ? String(el.innerText!==undefined?el.innerText:el.textContent||"") : ""; }',
  'function __clickSeq(el){',
  '  var r=el.getBoundingClientRect();',
  '  var o={bubbles:true,cancelable:true,view:window,clientX:r.x+r.width/2,clientY:r.y+r.height/2,button:0};',
  '  el.dispatchEvent(new MouseEvent("mouseover",o));',
  '  el.dispatchEvent(new MouseEvent("mousemove",o));',
  '  el.dispatchEvent(new MouseEvent("mousedown",o));',
  '  el.dispatchEvent(new MouseEvent("mouseup",o));',
  '  el.dispatchEvent(new MouseEvent("click",o));',
  '}',
].join('\n')

/** 枚举当前页应用行：{ok, apps:[{id,name}], url}。行=.app-item[data-app-id] + .app-item-name。 */
const ADMIN_LIST_PAGE_SRC = `(function(args){
${ADMIN_HELPERS_SRC}
  var rows=document.querySelectorAll('.app-item[data-app-id]');
  var apps=[];
  for(var i=0;i<rows.length;i++){
    var el=rows[i];
    var nameEl=el.querySelector('.app-item-name') || el;
    apps.push({ id:el.getAttribute('data-app-id')||'', name:__text(nameEl).trim() });
  }
  if(apps.length===0) return __fail('no_app_rows', document.body);
  return { ok:true, selectorVersion:__VER, url:location.href, apps:apps };
})`

/** 分页信息：{ok, pages, current}（.ud__pagination-item-N，active 类标当前页）。 */
const ADMIN_PAGINATION_SRC = `(function(args){
${ADMIN_HELPERS_SRC}
  var nodes=document.querySelectorAll('[class*="ud__pagination-item"]');
  var pages=1, current=1, sawAny=false;
  for(var i=0;i<nodes.length;i++){
    var cls=String(nodes[i].className||'');
    var m=/ud__pagination-item-(\\d+)/.exec(cls);
    if(!m) continue;
    sawAny=true;
    var n=parseInt(m[1],10);
    if(n>pages) pages=n;
    if(/ud__pagination-item-active/.test(cls) && n>0) current=n;
  }
  if(!sawAny) return { ok:true, selectorVersion:__VER, pages:1, current:1, singlePage:true };
  return { ok:true, selectorVersion:__VER, pages:pages, current:current, singlePage:false };
})`

/** 翻页：点 .ud__pagination-item-<n>。 */
const ADMIN_GOTO_PAGE_SRC = `(function(args){
${ADMIN_HELPERS_SRC}
  var n=args&&args.page;
  if(!Number.isInteger(n)||n<1) return __fail('bad_page_arg', document.body);
  var nodes=document.querySelectorAll('[class*="ud__pagination-item"]');
  for(var i=0;i<nodes.length;i++){
    var m=new RegExp('ud__pagination-item-'+n+'($|[^0-9])').exec(String(nodes[i].className||''));
    if(m){ __clickSeq(nodes[i]); return { ok:true, page:n }; }
  }
  return __fail('page_item_not_found:'+n, document.body);
})`

/**
 * 停用开关（管理后台 `…/admin/appCenter/manage/<id>`）：点 `.active-switch .ud__switch`
 * → 确认「停用」。返回开关点击后的状态文本，确认框由本函数同页查找点掉。
 */
const ADMIN_DISABLE_SWITCH_SRC = `(function(args){
${ADMIN_HELPERS_SRC}
  var sw=document.querySelector('.active-switch .ud__switch') || document.querySelector('.ud__switch.active-switch') || document.querySelector('.active-switch');
  if(!sw) return __fail('switch_not_found', document.body);
  var before=__text(sw.closest('.active-switch')||sw).trim();
  __clickSeq(sw);
  return { ok:true, selectorVersion:__VER, before:before };
})`

/** 停用/删除共用的确认按钮（页内文本匹配，集合外不点）。 */
const ADMIN_CONFIRM_SRC = `(function(args){
${ADMIN_HELPERS_SRC}
  var words=(args&&args.words)||[];
  var nodes=document.querySelectorAll('button, [role="button"], .ud__button');
  for(var i=0;i<nodes.length;i++){
    var el=nodes[i];
    var label=__text(el).trim();
    if(!label) continue;
    for(var k=0;k<words.length;k++){
      if(label===words[k]||label.indexOf(words[k])>=0){
        __clickSeq(el);
        return { ok:true, selectorVersion:__VER, clicked:label.slice(0,24) };
      }
    }
  }
  return __fail('confirm_button_not_found', document.body);
})`

/** 删除页按钮（`open.feishu.cn/app/<id>/baseinfo`）：文本「删除」的主操作按钮。 */
const ADMIN_DELETE_CLICK_SRC = `(function(args){
${ADMIN_HELPERS_SRC}
  var nodes=document.querySelectorAll('button, [role="button"], .ud__button');
  for(var i=0;i<nodes.length;i++){
    var el=nodes[i];
    var label=__text(el).trim();
    if(label==='删除'||label==='删除应用'){
      __clickSeq(el);
      return { ok:true, selectorVersion:__VER, clicked:label };
    }
  }
  return __fail('delete_button_not_found', document.body);
})`

const ADMIN_PAGE_FNS: Record<string, string> = {
  adminListPage: ADMIN_LIST_PAGE_SRC,
  adminPagination: ADMIN_PAGINATION_SRC,
  adminGotoPage: ADMIN_GOTO_PAGE_SRC,
  adminDisableSwitch: ADMIN_DISABLE_SWITCH_SRC,
  adminConfirm: ADMIN_CONFIRM_SRC,
  adminDeleteClick: ADMIN_DELETE_CLICK_SRC,
}

export const ADMIN_PAGE_FN_NAMES = Object.keys(ADMIN_PAGE_FNS).sort()

/** 取后台 page function 源码串 `(fn)(args)`；未知名生成期抛错。 */
export function adminPageFn(name: string, args?: unknown): string {
  const src = ADMIN_PAGE_FNS[name]
  if (!src) throw new Error(`未知后台 page function：${name}（可选：${ADMIN_PAGE_FN_NAMES.join(', ')}）`)
  return `${src}(${JSON.stringify(args ?? {})})`
}

// ---------------------------------------------------------------------------
// 纯解析与差分（脚本侧；单测同一份代码）
// ---------------------------------------------------------------------------

/** adminListPage 回值归一（坏形状返回 null）。 */
export function parseAdminListPage(raw: unknown): { url: string; apps: AdminApp[] } | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (r.ok !== true || !Array.isArray(r.apps)) return null
  const apps: AdminApp[] = []
  for (const a of r.apps) {
    if (!a || typeof a !== 'object') return null
    const aa = a as Record<string, unknown>
    if (typeof aa.id !== 'string' || typeof aa.name !== 'string') return null
    apps.push({ id: aa.id, name: aa.name })
  }
  return { url: typeof r.url === 'string' ? r.url : '', apps }
}

/** adminPagination 回值归一（坏形状返回 null）。 */
export function parsePagination(raw: unknown): { pages: number; current: number; singlePage: boolean } | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (r.ok !== true) return null
  if (typeof r.pages !== 'number' || typeof r.current !== 'number') return null
  return { pages: r.pages, current: r.current, singlePage: r.singlePage === true }
}

export interface ListDiff {
  /** after 数量回到 H01 数量。 */
  countSettled: boolean
  /** after 里名字含 POO666- 的应用（残留 → 退 5）。 */
  markedLeftovers: AdminApp[]
  /** H01 的 id 在 after 里缺席的（存量缺失 → 红线告警）。 */
  missingProtected: string[]
  /** H01 的每个 id 仍在列。 */
  protectedIntact: boolean
  detail: string
}

/** 删除后清单核对（Plan）：数量回落 + 无标记残留 + 存量全部仍在。 */
export function diffAppLists(
  before: readonly AdminApp[],
  after: readonly AdminApp[],
  opts: { markerPrefix?: string } = {},
): ListDiff {
  const markerPrefix = opts.markerPrefix ?? 'POO666-'
  const beforeIds = new Set(before.map((a) => a.id))
  const afterIds = new Set(after.map((a) => a.id))
  const markedLeftovers = after.filter((a) => a.name.includes(markerPrefix))
  const missingProtected = [...beforeIds].filter((id) => !afterIds.has(id))
  const countSettled = after.length === before.length
  const protectedIntact = missingProtected.length === 0
  const parts: string[] = [
    `数量 ${before.length}→${after.length}${countSettled ? '（回落）' : '（未回落）'}`,
    `标记残留 ${markedLeftovers.length} 个`,
    `存量缺失 ${missingProtected.length} 个`,
  ]
  return { countSettled, markedLeftovers, missingProtected, protectedIntact, detail: parts.join('；') }
}

/** 停用/删除两段式的确认文案集合（页内只点集合内文案，集合外不点）。 */
export const DISABLE_CONFIRM_WORDS = ['停用'] as const
export const DELETE_CONFIRM_WORDS = ['删除', '确认删除'] as const

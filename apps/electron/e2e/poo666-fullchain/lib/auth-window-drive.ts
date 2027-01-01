/**
 * POO-666 — 授权窗 CDP 驱动：按 URL（白名单域）附着、页面分类、创建页改名加标记
 * （双读回）、授权/创建代点、登录态识别、完成检测。
 *
 * 附着纪律（审查修订）：**按 URL 白名单域附着，不按标题**——窗口标题会被页面
 * <title> 覆盖，「连接飞书」前缀附着不成立（window-manager 的标题只是初值）。
 * 白名单域：open.feishu.cn / larksuite.com。
 */

import {
  attachTarget,
  listTargets,
  sleep,
  type CdpClient,
  type CdpSession,
  type CdpTargetInfo,
} from '../../live-admin/cdp.ts'

/** 授权窗页面的 URL 白名单域（host 全等或子域）。 */
export const AUTH_WINDOW_URL_HOSTS = ['open.feishu.cn', 'accounts.feishu.cn', 'larksuite.com'] as const
// U8 校准（run3 选已有实证 2027-01-01）：固定机器人走选已有时，重授权面落
// accounts.feishu.cn/oauth/v3/authorize?flow_id=…（「此前已授予，重新授权后可继续
// 使用」+拒绝/授权两钮）——白名单不含它则 attach/eval 永远够不着该面，pick 后循环
// 在旧 target 上打空直至超时（产品侧停在 connecting 等授权完成）。

/** 纯函数：URL 是否落在授权窗白名单域（单测钉）。 */
export function isAuthWindowUrl(url: string): boolean {
  try {
    const host = new URL(url).host.toLowerCase()
    return AUTH_WINDOW_URL_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`))
  } catch {
    return false
  }
}

function isAuthWindowTarget(t: CdpTargetInfo): boolean {
  return t.type === 'page' && isAuthWindowUrl(t.url)
}

/**
 * 附着授权窗：轮询 target 清单，取第一个 URL 落白名单域的 page 目标。
 * excludeTargetIds 排除 Polo 主窗等自有目标。
 */
export async function attachAuthWindow(
  cdp: CdpClient,
  opts: { excludeTargetIds?: readonly string[]; timeoutMs?: number } = {},
): Promise<CdpSession> {
  const exclude = new Set(opts.excludeTargetIds ?? [])
  const timeoutMs = opts.timeoutMs ?? 30_000
  const deadline = Date.now() + timeoutMs
  let seen = ''
  while (Date.now() < deadline) {
    const targets = await listTargets(cdp)
    seen = targets.map((t) => `${t.type}:${t.url}`).join('\n')
    const hit = targets.find((t) => isAuthWindowTarget(t) && !exclude.has(t.targetId))
    if (hit) return await attachTarget(cdp, hit)
    await sleep(400)
  }
  throw new Error(`授权窗目标未出现（白名单域 ${AUTH_WINDOW_URL_HOSTS.join('/')}，${timeoutMs}ms）。最后清单：\n${seen.slice(0, 1500)}`)
}

/** 完成检测：target 清单中已无白名单域 page 目标（结算后自动关窗）。 */
export async function waitAuthWindowGone(cdp: CdpClient, opts: { timeoutMs?: number } = {}): Promise<boolean> {
  const timeoutMs = opts.timeoutMs ?? 60_000
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const targets = await listTargets(cdp)
    if (!targets.some((t) => isAuthWindowTarget(t))) return true
    await sleep(500)
  }
  return false
}

// ---------------------------------------------------------------------------
// 授权窗 page functions（自包含源码串；失败返回结构化 {ok:false, failedAt, sample}）
// ---------------------------------------------------------------------------

export const AUTH_SELECTOR_VERSION = '2027-01-01'

const AUTH_HELPERS_SRC = [
  'var __VER=' + JSON.stringify(AUTH_SELECTOR_VERSION) + ';',
  'function __fail(stage, el){',
  '  var s="";',
  '  try { s = el && el.outerHTML ? el.outerHTML : (document.body ? document.body.outerHTML : ""); } catch (e) { s=""; }',
  '  return { ok:false, failedAt:stage, selectorVersion:__VER, sample:String(s).slice(0,20000) };',
  '}',
  'function __text(el){ return el ? String(el.innerText!==undefined?el.innerText:el.textContent||"") : ""; }',
  'function __visible(el){',
  '  if(!el||!el.isConnected) return false;',
  '  var st=null;',
  '  try{ st=window.getComputedStyle?window.getComputedStyle(el):null; }catch(e){}',
  '  if(st&&(st.visibility==="hidden"||st.display==="none")) return false;',
  '  return true;',
  '}',
  'function __first(sel){',
  '  var list=document.querySelectorAll(sel);',
  '  for(var i=0;i<list.length;i++){ if(__visible(list[i])) return list[i]; }',
  '  return null;',
  '}',
  'function __clickSeq(el){',
  '  var r=el.getBoundingClientRect();',
  '  var o={bubbles:true,cancelable:true,view:window,clientX:r.x+r.width/2,clientY:r.y+r.height/2,button:0};',
  '  el.dispatchEvent(new MouseEvent("mouseover",o));',
  '  el.dispatchEvent(new MouseEvent("mousemove",o));',
  '  el.dispatchEvent(new MouseEvent("mousedown",o));',
  '  el.dispatchEvent(new MouseEvent("mouseup",o));',
  '  el.dispatchEvent(new MouseEvent("click",o));',
  '}',
  'function __buttonByText(words){',
  '  var nodes=document.querySelectorAll("button, [role=\\"button\\"], .ud__button, a");',
  '  for(var i=0;i<nodes.length;i++){',
  '    var el=nodes[i];',
  '    if(!__visible(el)) continue;',
  '    var label=(el.getAttribute("title")||el.getAttribute("aria-label")||__text(el)).trim();',
  '    if(!label) continue;',
  '    for(var k=0;k<words.length;k++){ if(label===words[k]||label.indexOf(words[k])>=0) return el; }',
  '  }',
  '  return null;',
  '}',
].join('\n')

/** 页面分类文案集合：授权按钮（Plan 步骤 6）与创建按钮；集合外不点。 */
export const AUTH_CONSENT_WORDS = ['授权', '同意', '开通并授权', '确认授权'] as const
export const AUTH_CREATE_WORDS = ['创建', '创建应用'] as const

/**
 * 创建页名称输入框候选（版本化）。U8 活页校准（2026-12-31，instance-66 实探）钉死：
 * 真实输入框 = `input.ud__native-input[type="text"]`，占位符是应用类型名
 * （如「悟知的飞书 CLI」，不含「名称」字样——旧候选 placeholder*=名称 全不中）；
 * 预填值由 663 代改写为「<用户名>的Polo AI」。
 */
export const AUTH_NAME_INPUT_SELECTORS = [
  // 活页再校准（run1b next5 实证）：真实输入框无 type 属性（IDL 默认才是 text），
  // CSS 属性选择器 [type="text"] 不中——去掉属性限定，类名已足够特异。
  'input.ud__native-input',
  '.app-create-input',
  'input[placeholder*="应用名称"]',
  'input[placeholder*="名称"]',
  'form input[type="text"]',
  'input[type="text"]',
] as const

/**
 * 页面分类：login（二维码/登录表单）| create（名称输入框）| consent（授权按钮集合）
 * | unknown。授权按钮文案集合出自 Plan 步骤 6。登录态缺失（二维码）→
 * NEED_USER:auth_window_login。
 */
const DETECT_AUTH_PAGE_SRC = `(function(args){
${AUTH_HELPERS_SRC}
  var login = __first('[class*="qrcode" i], [class*="qr-code" i], img[src*="qrcode"], [class*="login-form" i], [class*="login-container" i]');
  if (login) return { ok:true, page:'login', selectorVersion:__VER, url:location.href };
  var nameInput = __first(${JSON.stringify(AUTH_NAME_INPUT_SELECTORS.join(', '))});
  if (nameInput && String(nameInput.tagName).toLowerCase()==='input') return { ok:true, page:'create', selectorVersion:__VER, url:location.href, prefill:nameInput.value||'' };
  var consent = __buttonByText(${JSON.stringify([...AUTH_CONSENT_WORDS])});
  if (consent) return { ok:true, page:'consent', selectorVersion:__VER, url:location.href, button:__text(consent).trim().slice(0,24) };
  return { ok:true, page:'unknown', selectorVersion:__VER, url:location.href };
})`

/** 读创建页名称输入框现值（prefill 记录用）。 */
const READ_CREATE_NAME_SRC = `(function(args){
${AUTH_HELPERS_SRC}
  var el = __first(${JSON.stringify(AUTH_NAME_INPUT_SELECTORS.join(', '))});
  if (!el) return __fail('name_input_not_found', document.body);
  return { ok:true, selectorVersion:__VER, value:String(el.value||'') };
})`

/**
 * 写入带标记全名：**原生 setter + input 事件**（React 受控输入不吃直接赋值）。
 * 读回值由调用方逐字比对（双读回的第二读在点创建前再跑一次 READ_CREATE_NAME）。
 */
const WRITE_CREATE_NAME_SRC = `(function(args){
${AUTH_HELPERS_SRC}
  var value = String(args && args.value || '');
  if (!value) return __fail('missing_value', document.body);
  var el = __first(${JSON.stringify(AUTH_NAME_INPUT_SELECTORS.join(', '))});
  if (!el) return __fail('name_input_not_found', document.body);
  var proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  var setter = Object.getOwnPropertyDescriptor(proto, 'value') && Object.getOwnPropertyDescriptor(proto, 'value').set;
  if (!setter) return __fail('no_value_setter', el);
  setter.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { ok:true, selectorVersion:__VER, valueAfter:String(el.value||'') };
})`

/** 点「创建」（文案集合 AUTH_CREATE_WORDS；读回门禁由调用方把守——绝不无标记创建）。 */
const CLICK_CREATE_SRC = `(function(args){
${AUTH_HELPERS_SRC}
  var btn = __buttonByText(${JSON.stringify([...AUTH_CREATE_WORDS])});
  if (!btn) return __fail('create_button_not_found', document.body);
  __clickSeq(btn);
  return { ok:true, selectorVersion:__VER, clicked:__text(btn).trim().slice(0,24) };
})`

/** 点授权/同意（文案集合 AUTH_CONSENT_WORDS）。 */
const CLICK_AUTHORIZE_SRC = `(function(args){
${AUTH_HELPERS_SRC}
  var btn = __buttonByText(${JSON.stringify([...AUTH_CONSENT_WORDS])});
  if (!btn) return __fail('authorize_button_not_found', document.body);
  __clickSeq(btn);
  return { ok:true, selectorVersion:__VER, clicked:__text(btn).trim().slice(0,24) };
})`

/**
 * 授权按钮矩形中心（U8 活页实证：scope-authorization 页吃合成冒泡点击不生效——
 * run1b 06 记「已点」而页面纹丝不动）。真实点击走 cdp.clickAt 的 Input 事件，
 * 本函数只负责找按钮交中心点。
 */
const AUTHORIZE_BUTTON_RECT_SRC = `(function(args){
${AUTH_HELPERS_SRC}
  // U8 活页实证第三轮：scope 页有两个同文案「开通并授权」（滚动列表内一个、常驻底栏
  // 一个），列表内那个的中心点被 simplebar 包裹层盖住——扫描全部同文案按钮，返回
  // **第一个落点不被遮挡**者；全被遮挡才回最后一个候选并如实带 covered=true。
  var words = ${JSON.stringify([...AUTH_CONSENT_WORDS])};
  var nodes = document.querySelectorAll('button, [role="button"], .ud__button, a');
  var best = null;
  for (var i = 0; i < nodes.length; i++) {
    var el = nodes[i];
    if (!__visible(el)) continue;
    var label = (el.getAttribute('title') || el.getAttribute('aria-label') || __text(el)).trim();
    if (!label) continue;
    var hitWord = null;
    for (var k = 0; k < words.length; k++) { if (label === words[k] || label.indexOf(words[k]) >= 0) { hitWord = words[k]; break; } }
    if (!hitWord) continue;
    try { el.scrollIntoView({ block: 'center' }); } catch (e) {}
    var r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;
    var x = r.x + r.width / 2, y = r.y + r.height / 2;
    var hit = null;
    try { hit = document.elementFromPoint(x, y); } catch (e) {}
    var covered = !(hit === el || el.contains(hit) || (hit && hit.contains(el)));
    if (!covered) return { ok: true, selectorVersion: __VER, x: x, y: y, covered: false, label: label.slice(0, 24) };
    best = { ok: true, selectorVersion: __VER, x: x, y: y, covered: true, label: label.slice(0, 24) };
  }
  if (best) return best;
  return __fail('authorize_button_not_found', document.body);
})`

/** 创建页上的「选择已有应用」入口（ACC-02 固定验收机器人路）。 */
export const AUTH_SELECT_EXISTING_WORDS = ['选择已有应用', '选择已有'] as const

const CLICK_SELECT_EXISTING_SRC = `(function(args){
${AUTH_HELPERS_SRC}
  var btn = __buttonByText(${JSON.stringify([...AUTH_SELECT_EXISTING_WORDS])});
  if (!btn) return __fail('select_existing_not_found', document.body);
  __clickSeq(btn);
  return { ok:true, selectorVersion:__VER, clicked:__text(btn).trim().slice(0,24) };
})`

/** 按显示名精确选中已有应用（列表行文本与 --fixed-bot 名逐字相等才点）。 */
const PICK_EXISTING_APP_SRC = `(function(args){
${AUTH_HELPERS_SRC}
  var want = String(args && args.name || '');
  if (!want) return __fail('missing_name', document.body);
  // U8 活页校准（run2 实证）：选择应用列表的行是 DIV（cursor-pointer 68px 行，
  // 无 li/option/tr 形状）——叶子文本逐字定位后向上找 cursor:pointer 祖先点击。
  function ownText(el) {
    var parts = [];
    for (var n = el.firstChild; n; n = n.nextSibling) {
      if (n.nodeType === 3) { var t = String(n.textContent||'').trim(); if (t) parts.push(t); }
    }
    return parts.join('');
  }
  var leaves = document.querySelectorAll('div, span, p');
  for (var i = 0; i < leaves.length; i++) {
    var leaf = leaves[i];
    if (!__visible(leaf)) continue;
    if (ownText(leaf) !== want) continue;
    var e = leaf;
    for (var d = 0; d < 8 && e; d++) {
      var cur = 'normal';
      try { cur = getComputedStyle(e).cursor; } catch (err) {}
      if (cur === 'pointer') {
        var r = e.getBoundingClientRect();
        __clickSeq(e);
        return { ok:true, selectorVersion:__VER, picked:want, rowW:Math.round(r.width) };
      }
      e = e.parentElement;
    }
  }
  return __fail('existing_app_not_found:' + want, document.body);
})`

/** 从 location 提取 appId（三源之二：创建/授权后的授权窗 URL）。 */
const APP_ID_FROM_LOCATION_SRC = `(function(args){
  var url = String(location.href);
  var m = /\\/(app)\\/(cli_[A-Za-z0-9]+)/.exec(url) || /[?&]appId=(cli_[A-Za-z0-9]+)/.exec(url);
  return { ok:true, url:url, appId: m ? m[2] : null };
})`

/** 诊断探针（POO-666 U8 校准，run3 选已有实证）：授权窗当前可见状态快照——
 * URL＋可见按钮文案清单＋窗文本截段。只读不点；用于「行已选中但授权点击不成」
 * 的取证（页转场/按钮文案漂移定位），不作为任何判据。 */
const PROBE_VISIBLE_STATE_SRC = `(function(args){
  var buttons = [];
  var nodes = document.querySelectorAll('button, [role="button"], .ud__btn');
  for (var i = 0; i < nodes.length && buttons.length < 12; i++) {
    var n = nodes[i];
    var r = n.getBoundingClientRect();
    var t = (n.textContent || '').trim();
    if (r.width > 0 && r.height > 0 && t) buttons.push(t.slice(0, 24));
  }
  return { ok:true, url:String(location.href).slice(0,160), buttons:buttons,
    bodyText:(document.body.innerText||'').replace(/\\s+/g,' ').slice(0,400) };
})`

const AUTH_PAGE_FNS: Record<string, string> = {
  detectAuthPage: DETECT_AUTH_PAGE_SRC,
  readCreateName: READ_CREATE_NAME_SRC,
  writeCreateName: WRITE_CREATE_NAME_SRC,
  clickCreate: CLICK_CREATE_SRC,
  clickAuthorize: CLICK_AUTHORIZE_SRC,
  authorizeButtonRect: AUTHORIZE_BUTTON_RECT_SRC,
  clickSelectExisting: CLICK_SELECT_EXISTING_SRC,
  pickExistingApp: PICK_EXISTING_APP_SRC,
  appIdFromLocation: APP_ID_FROM_LOCATION_SRC,
  probeVisibleState: PROBE_VISIBLE_STATE_SRC,
}

export const AUTH_PAGE_FN_NAMES = Object.keys(AUTH_PAGE_FNS).sort()

/** 取授权窗 page function 源码串 `(fn)(args)`；未知名生成期抛错。 */
export function authPageFn(name: string, args?: unknown): string {
  const src = AUTH_PAGE_FNS[name]
  if (!src) throw new Error(`未知授权窗 page function：${name}（可选：${AUTH_PAGE_FN_NAMES.join(', ')}）`)
  return `${src}(${JSON.stringify(args ?? {})})`
}

// ---------------------------------------------------------------------------
// 纯辅助（脚本侧；单测钉）
// ---------------------------------------------------------------------------

export type AuthPageKind = 'login' | 'create' | 'consent' | 'unknown'

/** detectAuthPage 回值归一。 */
export function classifyAuthPage(raw: unknown): { page: AuthPageKind; prefill: string; url: string } | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (r.ok !== true) return null
  const page = r.page
  if (page !== 'login' && page !== 'create' && page !== 'consent' && page !== 'unknown') return null
  return {
    page,
    prefill: typeof r.prefill === 'string' ? r.prefill : '',
    url: typeof r.url === 'string' ? r.url : '',
  }
}

/** 写入读回门禁：值必须与带标记全名逐字相等（差一字即 BOT_NAME_MARKER_REJECTED，不点创建）。 */
export function writeBackAccepted(valueAfter: string, fullName: string): boolean {
  return valueAfter === fullName
}

/**
 * 双读回协议（防 663 代改晚到覆盖）：写入后读回相等 → 等 stabilityDelayMs（≥1000）
 * 再读一次仍相等 → 才允许点创建；点创建前再读第三次。这里只提供协议判定，时序由
 * 调用方编排（禁裸 sleep 等待——两次读数之间的一次固定间隔是写入稳定观察窗，Plan 明文）。
 */
export const CREATE_NAME_STABILITY_DELAY_MS = 1_000

export function stabilityHolds(firstRead: string, secondRead: string, fullName: string): boolean {
  return firstRead === fullName && secondRead === fullName
}

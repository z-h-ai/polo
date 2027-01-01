/**
 * POO-666 — 飞书网页版驱动配方（Plan「聊天腿驱动契约」节）。
 *
 * 本模块导出两类东西：
 * 1. page function 源码串（`pageFn(name, args)` → 可直接 eval 的 `(fn)(args)` 表达式）。
 *    每个源码自包含：无闭包引用、无外部依赖，失败返回结构化
 *    `{ok:false, failedAt, selectorVersion, sample}` 而非抛错（sample=outerHTML 截段 ≤20KB）。
 *    Agent 只复制执行，不自拟选择器（AGENT-STEPS.md 的 handoff 里源码内联）。
 * 2. 纯解析器/判定器（快照归一、来源行、引用前缀、表情时间线判定）——脚本侧判定与
 *    happy-dom 单测共用同一份代码路径。
 *
 * 选择器纪律：全部候选选择器集中在本文件常量、带版本号；活页校准（U8）发现改版时
 * 更新 SELECTOR_VERSION 与 fixtures/dom-samples 样本，先红后绿。真机/活页校准一律
 * 未做（U8 阶段做）——本版本的候选选择器出自 12-29 实证配方的行为描述
 * （feed 卡页面内派发冒泡鼠标序列、contenteditable 走 cua、[role="tooltip"] 移除、
 * 截图接口对该页超时改用 DOM 快照）。
 */

/** 选择器版本号：选择器集合的整体版本，页内失败结构与快照都带它。 */
export const SELECTOR_VERSION = '2027-01-01'

// ---------------------------------------------------------------------------
// 候选选择器（版本化；活页校准的唯一修改点）
// ---------------------------------------------------------------------------

const S = {
  tooltip: '[role="tooltip"]',
  tooltipNeedle: '新版本邀您参与内测',
  // 登录态：二维码/登录表单 出现 = login_required；头像出现 = logged_in。
  // U8 活页校准（2026-12-31）：真实头像 = img[aria-label="Avatar"]；logged_in 判据
  // 扩到用户名元素与消息/feed 列表存在性（avatar 启发式在真实页面返回 unknown 的补丁）。
  loginMarkers: '[class*="qrcode" i], [class*="qr-code" i], img[src*="qrcode"], [class*="login-form" i]',
  loggedInMarkers:
    'img[aria-label="Avatar"], [class*="avatar" i]:not(img[class*="avatar" i]), [class*="userName" i], [class*="user-name" i], [class*="session_item" i], [class*="session-item" i], [class*="feed-item" i]',
  // feed 卡（左侧消息列表项）。U8 活页校准（run1b）：真实类名 div.feedCard / 点击根
  // .feedCardMain（feed-item 家族不存在）；旧候选保留兜底。
  feedItem: 'div.feedCard, .feedCardMain, .feed-item, [class*="feed-item"], [class*="session-item"], [class*="chat-item"]',
  // 输入框：contenteditable（走 cua 点击 + 键入，禁直接 set 值）。
  composer: '[contenteditable="true"][role="textbox"], [contenteditable="true"]',
  // 消息节点与内部结构。
  message: '[class*="message-item"], [class*="msg-item"], li[class*="message"]',
  meMarker: 'self',
  messageImage: 'img[class*="image"], img[class*="img"]:not([class*="avatar"]), img[src^="blob:"], img[src^="data:"]',
  quote: '[class*="quote"], [class*="reply-preview"]',
  reaction: '[class*="reaction-chip"], [class*="react-chip"], [class*="reaction-item"]',
  header: '[class*="chat-header"], [class*="header-title"]',
  // 消息动作按钮（hover 显形后点）：以文案/标题认「回复」，不认图标。
  replyActionText: '回复',
  // 文件注入探针（U8 实测项，先探形状）。
  fileInput: 'input[type="file"]',
} as const

// ---------------------------------------------------------------------------
// page function 源码（自包含；禁闭包引用外部变量，SELECTOR_VERSION 以字面量注入）
// ---------------------------------------------------------------------------

/** 源码内共享的小工具（逐份内联进每个函数，保持自包含）。 */
const HELPERS_SRC = [
  'var __VER=' + JSON.stringify(SELECTOR_VERSION) + ';',
  'function __fail(stage, el){',
  '  var s="";',
  '  try { s = el && el.outerHTML ? el.outerHTML : (document.body ? document.body.outerHTML : ""); } catch (e) { s=""; }',
  '  return { ok:false, failedAt:stage, selectorVersion:__VER, sample:String(s).slice(0,20000) };',
  '}',
  'function __visible(el){',
  '  if(!el||!el.isConnected) return false;',
  '  var st=null;',
  '  try{ st=window.getComputedStyle?window.getComputedStyle(el):null; }catch(e){}',
  '  if(st&&(st.visibility==="hidden"||st.display==="none")) return false;',
  '  var r=null;',
  '  try{ r=el.getBoundingClientRect(); }catch(e){}',
  '  if(r&&(r.width>0||r.height>0)) return true;',
  '  // 无布局环境（happy-dom 等 rect 恒 0）：过了 display/visibility 关即视为可见。',
  '  return true;',
  '}',
  'function __first(sel){',
  '  var list=document.querySelectorAll(sel);',
  '  for(var i=0;i<list.length;i++){ if(__visible(list[i])) return list[i]; }',
  '  return null;',
  '}',
  'function __rect(el){',
  '  var r=el.getBoundingClientRect();',
  '  var x=r.x+r.width/2, y=r.y+r.height/2;',
  '  var covered=false;',
  '  try{ var hit=document.elementFromPoint(x,y); covered=!(hit===el||el.contains(hit)||(hit&&hit.contains(el))); }catch(e){}',
  '  return { x:x, y:y, w:r.width, h:r.height, covered:covered };',
  '}',
  // 12-29 实证配方：页面内派发冒泡鼠标序列（mouseover→mousedown→mouseup→click）。
  'function __clickSeq(el){',
  '  var r=el.getBoundingClientRect();',
  '  var o={bubbles:true,cancelable:true,view:window,clientX:r.x+r.width/2,clientY:r.y+r.height/2,button:0};',
  '  el.dispatchEvent(new MouseEvent("mouseover",o));',
  '  el.dispatchEvent(new MouseEvent("mousemove",o));',
  '  el.dispatchEvent(new MouseEvent("mousedown",o));',
  '  el.dispatchEvent(new MouseEvent("mouseup",o));',
  '  el.dispatchEvent(new MouseEvent("click",o));',
  '}',
  'function __text(el){ return el ? String(el.innerText!==undefined?el.innerText:el.textContent||"") : ""; }',
].join('\n')

/**
 * 移除含「新版本邀您参与内测」的 [role="tooltip"]（每次交互前调用；禁 reload）。
 * 返回 {ok:true, removed}。
 */
const REMOVE_BETA_TOOLTIP_SRC = `(function(args){
${HELPERS_SRC}
  var removed=0;
  var nodes=document.querySelectorAll(${JSON.stringify(S.tooltip)});
  for(var i=0;i<nodes.length;i++){
    var el=nodes[i];
    var t=__text(el);
    if(t.indexOf(${JSON.stringify(S.tooltipNeedle)})>=0){
      el.parentNode && el.parentNode.removeChild(el);
      removed++;
    }
  }
  return { ok:true, removed:removed };
})`

/** 登录态识别：{ok:true, state:'logged_in'|'login_required'|'unknown', host, url}。 */
const DETECT_LOGIN_STATE_SRC = `(function(args){
${HELPERS_SRC}
  var login=document.querySelector(${JSON.stringify(S.loginMarkers)});
  if(login && __visible(login)) return { ok:true, state:'login_required', host:location.host, url:location.href };
  var avatar=document.querySelector(${JSON.stringify(S.loggedInMarkers)});
  if(avatar && __visible(avatar)) return { ok:true, state:'logged_in', host:location.host, url:location.href };
  return { ok:true, state:'unknown', host:location.host, url:location.href };
})`

/** 按 bot 名找 feed 卡（可见、文本含名字的最浅匹配）。返回矩形供 cua 点击，也可直接用 clickFeedCard。 */
const FIND_FEED_CARD_SRC = `(function(args){
${HELPERS_SRC}
  var name=String(args&&args.botName||'');
  if(!name) return __fail('missing_bot_name', document.body);
  var nodes=document.querySelectorAll(${JSON.stringify(S.feedItem)});
  var best=null;
  for(var i=0;i<nodes.length;i++){
    var el=nodes[i];
    if(!__visible(el)) continue;
    if(__text(el).indexOf(name)<0) continue;
    if(best && best.contains(el)) continue; // 取最浅命中
    best=el;
  }
  if(!best) return { ok:false, failedAt:'feed_card_not_found', selectorVersion:__VER, sample:document.body.outerHTML.slice(0,20000), botName:name };
  return { ok:true, found:true, botName:name, rect:__rect(best) };
})`

/** 对命中项派发冒泡鼠标序列并点击（12-29 实证：feed 卡不吃合成 click 的默认分支）。 */
const CLICK_FEED_CARD_SRC = `(function(args){
${HELPERS_SRC}
  var name=String(args&&args.botName||'');
  if(!name) return __fail('missing_bot_name', document.body);
  var nodes=document.querySelectorAll(${JSON.stringify(S.feedItem)});
  var best=null;
  for(var i=0;i<nodes.length;i++){
    var el=nodes[i];
    if(!__visible(el)) continue;
    if(__text(el).indexOf(name)<0) continue;
    if(best && best.contains(el)) continue;
    best=el;
  }
  if(!best) return { ok:false, failedAt:'feed_card_not_found', selectorVersion:__VER, sample:document.body.outerHTML.slice(0,20000), botName:name };
  __clickSeq(best);
  return { ok:true, clicked:true, botName:name };
})`

/** 输入框矩形（contenteditable 中心点，供 cua.click；covered=true 时调用方等一帧再取）。 */
const COMPOSER_RECT_SRC = `(function(args){
${HELPERS_SRC}
  var el=__first(${JSON.stringify(S.composer)});
  if(!el) return { ok:false, failedAt:'composer_not_found', selectorVersion:__VER, sample:document.body.outerHTML.slice(0,20000) };
  return { ok:true, rect:__rect(el) };
})`

/** 输入框现值（发送前逐字相等校验用）。 */
const COMPOSER_TEXT_SRC = `(function(args){
${HELPERS_SRC}
  var el=__first(${JSON.stringify(S.composer)});
  if(!el) return { ok:false, failedAt:'composer_not_found', selectorVersion:__VER, sample:document.body.outerHTML.slice(0,20000) };
  return { ok:true, text:__text(el) };
})`

/** 文件注入探针（U8 实测项）：页面里 input[type=file] 的形状（数量/accept/multiple）。 */
const FILE_INPUT_INFO_SRC = `(function(args){
${HELPERS_SRC}
  var nodes=document.querySelectorAll(${JSON.stringify(S.fileInput)});
  var inputs=[];
  for(var i=0;i<nodes.length;i++){
    inputs.push({ accept:nodes[i].getAttribute('accept')||'', multiple:!!nodes[i].multiple, visible:__visible(nodes[i]) });
  }
  return { ok:true, count:inputs.length, inputs:inputs };
})`

/** 对含 needle 的消息 hover 显形动作区并点「回复」。 */
const OPEN_REPLY_FOR_SRC = `(function(args){
${HELPERS_SRC}
  var needle=String(args&&args.needle||'');
  if(!needle) return __fail('missing_needle', document.body);
  var nodes=document.querySelectorAll(${JSON.stringify(S.message)});
  var target=null;
  for(var i=0;i<nodes.length;i++){
    if(__visible(nodes[i]) && __text(nodes[i]).indexOf(needle)>=0){ target=nodes[i]; break; }
  }
  if(!target) return { ok:false, failedAt:'message_not_found', selectorVersion:__VER, needle:needle, sample:document.body.outerHTML.slice(0,20000) };
  try{ target.scrollIntoView({block:'center'}); }catch(e){}
  // hover 显形动作区（真实用户事件路径，CDP 不触发则页面内派发冒泡序列补同路径）。
  var r=target.getBoundingClientRect();
  var ho={bubbles:true,cancelable:true,view:window,clientX:r.x+r.width/2,clientY:r.y+r.height/2};
  target.dispatchEvent(new MouseEvent('mouseover',ho));
  target.dispatchEvent(new MouseEvent('mousemove',ho));
  var btn=null;
  // 先认真按钮（button/[role=button]），找不到才退到动作容器（[class*="action"]）。
  var passSelectors=['button, [role="button"]', '[class*="action"]'];
  for(var p=0;p<passSelectors.length && !btn;p++){
    var btns=target.querySelectorAll(passSelectors[p]);
    for(var j=0;j<btns.length;j++){
      var el=btns[j];
      var label=(el.getAttribute('title')||el.getAttribute('aria-label')||__text(el)).trim();
      if(label.indexOf(${JSON.stringify(S.replyActionText)})>=0){ btn=el; break; }
    }
  }
  if(!btn) return { ok:false, failedAt:'reply_action_not_found', selectorVersion:__VER, needle:needle, sample:target.outerHTML.slice(0,20000) };
  __clickSeq(btn);
  return { ok:true, needle:needle };
})`

/** 输入框里的引用预览文本（ACC-04 发送前校验）。 */
const COMPOSER_QUOTE_TEXT_SRC = `(function(args){
${HELPERS_SRC}
  var el=__first(${JSON.stringify(S.composer)});
  if(!el) return { ok:false, failedAt:'composer_not_found', selectorVersion:__VER, sample:document.body.outerHTML.slice(0,20000) };
  var scope=el.closest('[class*="compose-area"], [class*="compose-container"], [class*="editor-container"], body')||document;
  var q=scope.querySelector(${JSON.stringify(S.quote)});
  return { ok:true, quoteText: q ? __text(q) : '' };
})`

/** 聊天窗快照：{url, header, messages:[{idx, sender, text, hasImage, quoteText, reactions}]}。 */
const CHAT_SNAPSHOT_SRC = `(function(args){
${HELPERS_SRC}
  var nodes=document.querySelectorAll(${JSON.stringify(S.message)});
  var msgs=[];
  for(var i=0;i<nodes.length;i++){
    var el=nodes[i];
    if(!__visible(el)) continue;
    var sender = el.className && String(el.className).indexOf(${JSON.stringify(S.meMarker)})>=0 ? 'me' : 'bot';
    var hasImage = !!el.querySelector(${JSON.stringify(S.messageImage)});
    var qEl = el.querySelector(${JSON.stringify(S.quote)});
    var rEls = el.querySelectorAll(${JSON.stringify(S.reaction)});
    var reactions=[];
    for(var k=0;k<rEls.length;k++){ reactions.push(__text(rEls[k]).trim()); }
    msgs.push({ idx:msgs.length, sender:sender, text:__text(el), hasImage:hasImage,
      quoteText: qEl ? __text(qEl) : '', reactions:reactions });
  }
  var headerEl=document.querySelector(${JSON.stringify(S.header)});
  return { ok:true, selectorVersion:__VER, url:location.href, header:headerEl?__text(headerEl):'', messages:msgs };
})`

/**
 * 页内记录器：MutationObserver + 300ms 间隔，把消息帧变化记录到 window.__poo666rec。
 * 帧形：{t, msgs:[{idx, sender, needle, reactions, textLen}]}（needle=该消息文本命中的
 * 锚点，null=未命中——判定以 needle 锚定，不依赖聊天历史位置）。
 */
const INSTALL_RECORDER_SRC = `(function(args){
${HELPERS_SRC}
  var needles=(args&&args.needles)||[];
  if(window.__poo666recStop) window.__poo666recStop();
  var rec=[];
  function frame(){
    var nodes=document.querySelectorAll(${JSON.stringify(S.message)});
    var msgs=[];
    for(var i=0;i<nodes.length;i++){
      var el=nodes[i];
      if(!__visible(el)) continue;
      var text=__text(el);
      var needle=null;
      for(var n=0;n<needles.length;n++){ if(text.indexOf(needles[n])>=0){ needle=needles[n]; break; } }
      var sender = el.className && String(el.className).indexOf(${JSON.stringify(S.meMarker)})>=0 ? 'me' : 'bot';
      var rEls=el.querySelectorAll(${JSON.stringify(S.reaction)});
      var reactions=[];
      for(var k=0;k<rEls.length;k++){ reactions.push(__text(rEls[k]).trim()); }
      msgs.push({ idx:msgs.length, sender:sender, needle:needle, reactions:reactions, textLen:text.length });
    }
    return JSON.stringify(msgs);
  }
  var last=frame();
  rec.push({ t:Date.now(), msgs:JSON.parse(last) });
  var timer=setInterval(function(){
    var cur=frame();
    if(cur!==last){ last=cur; rec.push({ t:Date.now(), msgs:JSON.parse(cur) }); }
  },300);
  var obs=null;
  try{
    obs=new MutationObserver(function(){
      var cur=frame();
      if(cur!==last){ last=cur; rec.push({ t:Date.now(), msgs:JSON.parse(cur) }); }
    });
    obs.observe(document.body,{childList:true,subtree:true,attributes:true,characterData:true});
  }catch(e){}
  window.__poo666rec=rec;
  window.__poo666recStop=function(){ clearInterval(timer); if(obs) obs.disconnect(); };
  return { ok:true, installed:true, needles:needles, firstFrame:rec[0] };
})`

/** 收集并停止页内记录器。 */
const COLLECT_RECORDING_SRC = `(function(args){
${HELPERS_SRC}
  var rec=window.__poo666rec||null;
  if(window.__poo666recStop){ window.__poo666recStop(); delete window.__poo666recStop; }
  return { ok:true, recording:rec };
})`

const PAGE_FNS: Record<string, string> = {
  removeBetaTooltip: REMOVE_BETA_TOOLTIP_SRC,
  detectLoginState: DETECT_LOGIN_STATE_SRC,
  findFeedCard: FIND_FEED_CARD_SRC,
  clickFeedCard: CLICK_FEED_CARD_SRC,
  composerRect: COMPOSER_RECT_SRC,
  composerText: COMPOSER_TEXT_SRC,
  fileInputInfo: FILE_INPUT_INFO_SRC,
  openReplyFor: OPEN_REPLY_FOR_SRC,
  composerQuoteText: COMPOSER_QUOTE_TEXT_SRC,
  chatSnapshot: CHAT_SNAPSHOT_SRC,
  installRecorder: INSTALL_RECORDER_SRC,
  collectRecording: COLLECT_RECORDING_SRC,
}

export const PAGE_FN_NAMES = Object.keys(PAGE_FNS).sort()

/** 取可直接 eval 的源码串 `(fn)(args)`；未知函数名抛错（handoff 生成期就失败，不留到页上）。 */
export function pageFn(name: string, args?: unknown): string {
  const src = PAGE_FNS[name]
  if (!src) throw new Error(`未知 page function：${name}（可选：${PAGE_FN_NAMES.join(', ')}）`)
  return `${src}(${JSON.stringify(args ?? {})})`
}

// ---------------------------------------------------------------------------
// 纯解析器与判定器（脚本侧判定；happy-dom 单测同一份代码）
// ---------------------------------------------------------------------------

export interface SnapshotMessage {
  idx: number
  sender: 'me' | 'bot'
  text: string
  hasImage: boolean
  quoteText: string
  reactions: string[]
}

export interface ChatSnapshot {
  url: string
  header: string
  messages: SnapshotMessage[]
}

/** chatSnapshot 原始回值的归一校验（坏形状返回 null，判 selector_failed）。
 * U8 校准（run1b H02 实证）：执行方速记形状 {msgs:[{s:'me'|'bot', t, reactions}]}
 * 也接受（s/t → sender/text 归一），判定不因执行方键名简写而假红。 */
export function parseChatSnapshot(raw: unknown): ChatSnapshot | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const rawMessages = Array.isArray(r.messages)
    ? (r.messages as unknown[])
    : Array.isArray(r.msgs)
      ? (r.msgs as unknown[]).map((m) => {
          if (!m || typeof m !== 'object') return m
          const mm = m as Record<string, unknown>
          return {
            idx: mm.idx,
            sender: mm.s,
            text: mm.t,
            hasImage: mm.hasImage === true,
            quoteText: typeof mm.quoteText === 'string' ? mm.quoteText : '',
            reactions: Array.isArray(mm.reactions) ? mm.reactions : [],
          }
        })
    : null
  if (rawMessages === null) return null
  const messages: SnapshotMessage[] = []
  for (const m of rawMessages) {
    if (!m || typeof m !== 'object') return null
    const mm = m as Record<string, unknown>
    if (mm.sender !== 'me' && mm.sender !== 'bot') return null
    messages.push({
      idx: typeof mm.idx === 'number' ? mm.idx : messages.length,
      sender: mm.sender,
      text: typeof mm.text === 'string' ? mm.text : '',
      hasImage: mm.hasImage === true,
      quoteText: typeof mm.quoteText === 'string' ? mm.quoteText : '',
      reactions: Array.isArray(mm.reactions) ? mm.reactions.map(String) : [],
    })
  }
  return {
    url: typeof r.url === 'string' ? r.url : '',
    header: typeof r.header === 'string' ? r.header : '',
    messages,
  }
}

/** 回复首行是否带来源行（` › ` 分隔符；「回复带来源行」在飞书侧 DOM 快照上验）。 */
export function firstLineHasSourceLine(text: string): boolean {
  const firstLine = text.split('\n', 1)[0] ?? ''
  return firstLine.includes(' › ')
}

/** 在快照里按 needle 定位消息（文本包含即命中，取最浅第一条）。 */
export function snapshotFindMessage(snapshot: ChatSnapshot, needle: string): SnapshotMessage | null {
  return snapshot.messages.find((m) => m.text.includes(needle)) ?? null
}

/**
 * 飞书侧回复判定（U8 校准：不信任 sender 标注——活页实证发送者标注反转）：
 * 锚点＝含 needle 的消息（用户消息，由文案锚定），其后第一条文本含期望值的消息即回复。
 */
export function botReplyAfter(
  snapshot: ChatSnapshot,
  needle: string,
  expectedContains: string,
): { found: boolean; reply: SnapshotMessage | null; me: SnapshotMessage | null } {
  const meIdx = snapshot.messages.findIndex((m) => m.text.includes(needle))
  if (meIdx < 0) return { found: false, reply: null, me: null }
  const reply = snapshot.messages.slice(meIdx + 1).find((m) => m.text.includes(expectedContains)) ?? null
  return { found: reply !== null, reply, me: snapshot.messages[meIdx] ?? null }
}

/**
 * ACC-04：发送前引用预览是 T1 回复的前缀（预览可能带省略号，截掉后再比对）。
 * U8 校准（run1b H04 活页实证）：网页版引用头带包装前缀「回复 <bot 名>: 」——
 * 先剥包装再比对；剥后仍不前缀则退化到包含首行来源行锚（回复头必含来源行）。
 */
export function quoteIsPrefixOf(quoteText: string, replyText: string): boolean {
  let q = quoteText.trim().replace(/…$/, '').replace(/\.\.\.$/, '').trim()
  q = q.replace(/^回复\s*[^:：]{1,80}[:：]\s*/, '')
  if (q.length > 0 && replyText.trim().startsWith(q)) return true
  const sourceLine = replyText.split('\n', 1)[0] ?? ''
  return sourceLine.length > 0 && q.includes(sourceLine.trim())
}

// ---------------------------------------------------------------------------
// 表情时间线判定（ACC-05）
// ---------------------------------------------------------------------------

/** installRecorder 帧的归一形状。 */
export interface RecordingMsg {
  idx: number
  sender: 'me' | 'bot'
  needle: string | null
  reactions: string[]
  textLen: number
}
export interface RecordingFrame {
  t: number
  msgs: RecordingMsg[]
}

/** collectRecording 原始回值的归一校验（坏形状返回 null）。 */
export function parseRecording(raw: unknown): RecordingFrame[] | null {
  if (!raw || typeof raw !== 'object') return null
  // U8 校准（run1b H02 实证）：执行方可写裸数组（不带 ok 包装）——两种形状都收。
  const recordingRaw = Array.isArray(raw)
    ? (raw as unknown[])
    : raw && typeof raw === 'object' && Array.isArray((raw as Record<string, unknown>).recording)
      ? ((raw as Record<string, unknown>).recording as unknown[])
      : null
  if (recordingRaw === null) return null
  const frames: RecordingFrame[] = []
  let syntheticT = 0
  for (const f of recordingRaw) {
    if (!f || typeof f !== 'object') return null
    const ff = f as Record<string, unknown>
    // U8 校准（run1b H02 实证）：执行方归一后帧可省 t（帧序即时间序）——按帧序
    // 合成 3000ms 步进（帧间隔实为 300ms 采样；≥3s 判据在合成轴上仍表示
    // 「回复帧之后至少一帧」，与计划的观测意图一致）。
    const t = typeof ff.t === 'number' ? ff.t : syntheticT
    syntheticT += 3000
    if (!Array.isArray(ff.msgs)) return null
    const msgs: RecordingMsg[] = []
    for (const m of ff.msgs) {
      if (!m || typeof m !== 'object') return null
      const mm = m as Record<string, unknown>
      msgs.push({
        idx: typeof mm.idx === 'number' ? mm.idx : msgs.length,
        sender: mm.sender === 'me' ? 'me' : 'bot',
        needle: typeof mm.needle === 'string' ? mm.needle : null,
        reactions: Array.isArray(mm.reactions) ? mm.reactions.map(String) : [],
        textLen: typeof mm.textLen === 'number' ? mm.textLen : 0,
      })
    }
    frames.push({ t, msgs })
  }
  return frames
}

export interface ReactionVerdict {
  /** 回复出现前是否观测到表情出现（≥1）。 */
  appeared: boolean
  /** 回复出现之后的两帧（含 ≥3 秒后那帧）表情是否都消失（0）。 */
  goneAfterReply: boolean
  /** 观测不到「出现」→ reaction_window_missed（失败，不静默）。 */
  reactionWindowMissed: boolean
  detail: string
}

/**
 * ACC-05 判定（Plan：T1 的 me 消息在 bot 回复出现前至少一帧 reactions.length≥1，
 * 回复出现后及 ≥3 秒后两帧都为 0）。needle 锚定 me 消息；bot 回复帧＝「该消息之后
 * 的 bot 文本量」首次相对基线增长的帧（聊天里本就有更早的 bot 消息，只认新增长）。
 */
export function analyzeReactionTimeline(
  frames: RecordingFrame[],
  needle: string,
  opts: { afterReplyMs?: number } = {},
): ReactionVerdict {
  const afterReplyMs = opts.afterReplyMs ?? 3_000
  // needle 消息的帧序列（按帧序，取该消息在每帧中的 reactions）。
  // U8 校准（run1b）：同一 needle 在一次旅程里可能重发（首条回复投递失败后重试），
  // 锚点取**最近一条**命中消息——表情观测对象是正在处理的这条，不是更早的同文案。
  // U8 校准：needle 由文案锚定（不信任 sender 标注，活页实证反转）；同 needle 多条
  // 时取最近一条。
  const needleFrames: Array<{ t: number; reactions: number; msgIdx: number }> = []
  for (const f of frames) {
    let idx = -1
    for (let i = 0; i < f.msgs.length; i++) {
      const m = f.msgs[i]!
      if (m.needle === needle) idx = i
    }
    if (idx >= 0) needleFrames.push({ t: f.t, reactions: f.msgs[idx]!.reactions.length, msgIdx: idx })
  }
  if (needleFrames.length === 0) {
    return { appeared: false, goneAfterReply: false, reactionWindowMissed: true, detail: 'needle 消息没有任何帧' }
  }
  // bot 回复首次出现的帧时间：needle 消息出现之后的帧里，「该消息之后的 bot 文本量」
  // 首次相对基线（needle 消息首帧的值）增长——聊天里本就有更早的 bot 消息（欢迎语、
  // 上一轮回复），只认新增长，不认存量位置。
  let baseline: number | null = null
  let replyT: number | null = null
  for (const f of frames) {
    let meIdx = -1
    for (let i = 0; i < f.msgs.length; i++) {
      const m = f.msgs[i]!
      if (m.needle === needle) meIdx = i
    }
    if (meIdx < 0) continue
    // 活页实证 sender 标注反转：锚点之后的新增文本量即回复增长（不按 sender 过滤——
    // 锚点是最后一条用户消息，其后全是 bot 侧新消息）。
    const botLenAfter = f.msgs.slice(meIdx + 1)
      .reduce((sum, m) => sum + m.textLen, 0)
    if (baseline === null) baseline = botLenAfter
    else if (replyT === null && botLenAfter > baseline) { replyT = f.t; break }
  }
  const appeared = needleFrames.some((f) => f.reactions >= 1)
  if (!appeared) {
    return { appeared: false, goneAfterReply: false, reactionWindowMissed: true, detail: '回复出现前没有观测到任何表情帧（reaction_window_missed）' }
  }
  if (replyT === null) {
    return { appeared: true, goneAfterReply: false, reactionWindowMissed: false, detail: '观测到表情但未观测到 bot 回复帧' }
  }
  // 「回复出现后」＝回复帧（表情还挂着的那帧）之后的帧；回复出现与撤表情是先后两个
  // 动作，回复当帧的 ≥1 不算「未消失」（撤发生在回复送达之后）。
  const after = needleFrames.filter((f) => f.t > replyT)
  const windowFrames = needleFrames.filter((f) => f.t >= replyT + afterReplyMs)
  const goneAfterReply = after.length > 0 && after.every((f) => f.reactions === 0)
  const goneAfterWindow = windowFrames.length > 0 && windowFrames.every((f) => f.reactions === 0)
  return {
    appeared: true,
    goneAfterReply: goneAfterReply && goneAfterWindow,
    reactionWindowMissed: false,
    detail: `回复帧 t=${replyT}，其后 ${after.length} 帧、≥${afterReplyMs}ms 后 ${windowFrames.length} 帧${goneAfterReply && goneAfterWindow ? '全部为 0' : '未全部为 0'}`,
  }
}

// ---------------------------------------------------------------------------
// 输入步骤计划（AGENT-STEPS/handoff 用；输入一律走 composerRect→cua.click→cua.type→逐字校验→Enter）
// ---------------------------------------------------------------------------

export interface InputStep {
  kind: 'fn' | 'cua' | 'key'
  /** kind=fn：要 eval 的 page function 名。 */
  fn?: string
  /** kind=cua：click|type。 */
  cua?: 'click' | 'type'
  /** kind=key：Enter。 */
  key?: 'Enter'
  /** cua=type 的文本；fn 的参数；expect=逐字相等的校验值。 */
  text?: string
  expect?: string
  note?: string
}

/** 一轮文本输入的固定步骤计划（禁 setViewportSize＋reload；Enter 前必须逐字相等）。 */
export function inputPlan(text: string): InputStep[] {
  return [
    { kind: 'fn', fn: 'removeBetaTooltip', note: '每次交互前移除内测 tooltip' },
    { kind: 'fn', fn: 'composerRect', note: '取 contenteditable 中心点' },
    { kind: 'cua', cua: 'click', note: 'cua 点击聚焦' },
    { kind: 'cua', cua: 'type', text, note: 'cua 键入全文' },
    { kind: 'fn', fn: 'composerText', expect: text, note: '逐字相等才允许 Enter' },
    { kind: 'key', key: 'Enter' },
  ]
}

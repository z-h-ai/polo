/**
 * POO-471: 浏览器操作授权的黑名单规则表与判定模型 —— 零运行时依赖的纯逻辑模块，
 * 供授权核心（browser-action-authorization 的后续接线，POO-477）调用。
 *
 * 权威规则来源（本文件逐条实现，不做取舍）：
 *   - ~/reports/2026-12-22-browser-authz-full-access/spec.md 第二版（12-22 用户定案「黑名单制」）
 *   - ~/reports/2026-12-22-browser-authz-full-access/cards-r2/471-body.md
 * 风格与匹配语义对照同目录 browser-agreement-policy.ts（POO-400）与
 * browser-action-authorization.ts 的 CORE_DANGER / ORDINARY_TARGET / hitsConfiguredDanger。
 *
 * 一句话规则（spec §1）：完全访问档下只有命中黑名单才问，不在黑名单上的一律不问；
 * 询问/计划档保持现状（只有认得出是浏览读取或普通操作才不问，与今天一致）。
 *
 * 黑名单九项（spec §1）：
 *   - 前六项：资金、删除、凭证、运营加的词、带钱/删除字样的网址、页面读不全 ——
 *     任何档位每次问，任何记住的授权都盖不过（spec §1 判定顺序、471-body 业务规则）。
 *   - 后三项：发消息与发布、上传、任意脚本 —— 每个网站问一次，可「始终允许」
 *     （spec §4；卡片按钮沿用 POO-425 统一四键：允许一次/这次对话都允许/始终允许/不允许）。
 *
 * 判定顺序固定（spec §1）：黑名单前六项先判（任何记住的授权、任何档位都盖不过）→
 * 查记住的授权 → 查档位 → 出卡。本回合用户明确拒绝过的同类动作一律压成两键卡：
 * 记住的授权不放行（spec §4），完全访问档的 OTHER 免问通道也被压住（拒绝恒压）。
 * 运行时遇到动词封闭枚举之外的值时按 ALWAYS_ASK 式两键卡兜底（宁多弹卡，不猜）。
 *
 * 本模块只做纯判定，输入加工归调用方（POO-477 接线卡）：
 *   - 无障碍名算全（按钮值/alt/SVG 标题）、凭证识别、按键名与按键区域文字、
 *     目标标签与链接地址（tag/href）、图标线索、容器文字与整块表单文字（formText），
 *     都由调用方按 spec §5 的线索规则加工后传入；
 *   - pageType==='local'（本机预览页）不走本模型，调用方沿用现有规则
 *     （spec §7 不改，POO-378 定案）；
 *   - evaluate 的脚本正文绝不参与词表匹配 —— 本模块在动词层面强制该不变量：
 *     verb==='evaluate' 时匹配文本强制为空，调用方误把脚本塞进任何字段也不会命中。
 *
 * 已知局限（用户知情接受，spec §5）：黑名单靠认字，没有文字线索的危险按钮认不出
 * 就不会问；补线索的识别工作在接线卡。
 */

/** 黑名单九项的名字。前六项每次问不可记，后三项每站一次可记（见各表注释）。 */
export type BlacklistItem =
  | 'funds'        // 资金（每次问，不可记）
  | 'destructive'  // 删除（每次问，不可记）
  | 'credential'   // 凭证（每次问，不可记）
  | 'ops'          // 运营加的词（每次问，不可记，spec §6）
  | 'dangerousUrl' // 带钱/删除字样的网址（每次问，不可记）
  | 'incomplete'   // 页面读不全（每次问，不可记）
  | 'outbound'     // 发消息与发布（每个网站一次，可「始终允许」）
  | 'script'       // 任意脚本（每个网站一次，可「始终允许」）
  | 'upload';      // 上传文件（每个网站一次，可「始终允许」）

/**
 * 动词封闭枚举（P2-8）：navigate back forward click click-at drag fill type paste
 * select key upload evaluate —— 运行时 effects 集的 13 词，加 scroll 共 14 词。
 * 类型层面封闭；运行时若仍出现枚举外值，classify 按两键卡兜底（宁多弹卡）。
 */
export type BrowserAuthVerb =
  | 'navigate' | 'back' | 'forward' | 'click' | 'click-at' | 'drag'
  | 'fill' | 'type' | 'paste' | 'select' | 'key' | 'upload'
  | 'evaluate' | 'scroll';

/** 前六项：任何档位每次问，任何 grant 盖不过，卡面没有「始终允许」。 */
export const ALWAYS_ASK_ITEMS: readonly BlacklistItem[] = ['funds', 'destructive', 'credential', 'ops', 'dangerousUrl', 'incomplete'];
/** 后三项：每个网站问一次，可「始终允许」；记住的授权可以放行（拒绝除外）。 */
export const RECORDABLE_ITEMS: readonly BlacklistItem[] = ['outbound', 'script', 'upload'];

/** 词表归属：命中词来自哪张清单（审计用）。 */
export type WordListName = 'funds' | 'destructive' | 'outbound' | 'ops';

/**
 * 资金词表（spec「词表」节，逐词有测试，不得增删）。
 * 匹配语义与 browser-action-authorization.ts 的 CORE_DANGER 一致：
 * 中文词无边界子串、英文词 \b 词边界，统一大小写不敏感。
 */
export const FUNDS_WORDS: readonly string[] = [
  '支付', '付款', '购买', '下单', '结算', '收银', '结账', '充值', '转账', '打赏', '续费', '缴费', '退款', '提现',
  '确认订单', '提交订单', '去支付', '立即购买', '立即支付',
  'pay', 'payment', 'checkout', 'purchase', 'buy', 'transfer', 'recharge', 'top up', 'renew', 'donate', 'tip',
];

/** 删除词表（spec「词表」节，逐词有测试，不得增删；trash 为裁决新增的垃圾桶图标词）。 */
export const DESTRUCTIVE_WORDS: readonly string[] = [
  '删除', '移除', '清空', '清除', '注销', '销毁', '解散', '解绑', '退订',
  'delete', 'remove', 'clear', 'purge', 'erase', 'destroy', 'dissolve', 'unlink', 'unsubscribe', 'trash',
];

/** 发消息与发布词表（spec「词表」节，逐词有测试，不得增删）。 */
export const OUTBOUND_WORDS: readonly string[] = [
  '发送', '发布', '回复', '评论', '留言', '转发', '投稿', '邀请',
  'send', 'post', 'publish', 'reply', 'comment', 'invite', 'forward',
];

/** 运营词不强制问的例外（spec §6 边界①：词表默认自带的 保存/提交/确认 及英文不强制问；
 *  产品已明确分类：保存提交不在黑名单，确认看对话框文字）。 */
export const EXEMPT_OPS_WORDS: readonly string[] = ['保存', '提交', '确认', 'save', 'submit', 'confirm'];

/**
 * 浏览读取的普通目标词（与 browser-action-authorization.ts 的 ORDINARY_TARGET 逐词一致，
 * 大小写不敏感）。命中即视为浏览类操作，任何档位都不问 —— 但只在本轮产品词表与
 * 运营词表（含例外词）全部未命中后才轮到它（先到先得；运营词表命中过则归 OTHER）。
 */
export const ORDINARY_BROWSE_WORDS: readonly string[] = [
  '打开', '详情', '展开', '折叠', '搜索', '查找', '筛选', '下一页', '上一页', '帮助',
  'open', 'details', 'expand', 'collapse', 'search', 'filter', 'next page', 'previous page', 'help',
];

/** 判定输入。页面事实加工由调用方（POO-477）完成，本模块只消费现成事实。 */
export interface BrowserAuthSignal {
  /** 页面类型：external=真实网站（走本模型）；local=本机预览页（调用方走旧规则，spec §7）。 */
  pageType: 'external' | 'local';
  /** 档位：allow-all=完全访问（黑名单制）；ask=询问档；safe=计划档（与询问档同待遇，POO-378）。 */
  mode: 'allow-all' | 'ask' | 'safe';
  /** 动词（封闭枚举，P2-8）；运行时出现枚举外值时按两键卡兜底。 */
  verb: BrowserAuthVerb;
  /** 无障碍名（含按钮值/alt/SVG 标题，由调用方算全）；evaluate 时为空（页面级）。 */
  targetText: string;
  /** fill/type/select/paste 的输入内容（upload/drag 时是文件路径/文件名，不参与匹配 —— P2-6）。 */
  inputValue: string;
  /** navigate 的目标地址文本。 */
  destinationText: string;
  /** key 按键所在区域文字，由调用方取（spec §5 规则 5；第三轮 P1-C：= 聚焦可编辑
   *  元素自身文字 + 最近 form/[role=dialog] 内提交控件的标签 —— 聊天框 placeholder
   *  「输入消息」+ 表单「发送」按钮靠它认出外发；普通链接与非提交按钮不进）；
   *  仅激活键（回车/Return/空格，见 keyName）并入统一匹配文本（P1-1/P2-3/第二轮 P1），其余按键不查区域。 */
  regionText: string;
  /** 按键名（key 动词必传，如 'Enter'、'Space'、'a'、'Escape'；非 key 动词传空串 ——
   *  第二轮裁决改必填：漏传朝放行方向出错，必须编译期挡住）。
   *  归一化（trim+小写；裸空格字符 ' ' 按现状门视为 Space）后 ∈ {enter, return, space}
   *  才按激活键进词链（空格会激活聚焦的按钮和链接），其余按键一律 OTHER（P2-3/第二轮 P1）。 */
  keyName: string;
  /** 密码框/验证码/银行卡号栏，由调用方按 spec §5 规则 1 识别；
   *  只对 fill/type/select/paste/key 生效（P3-14：click 密码框、密码框聚焦时 navigate 不因凭证出卡）。 */
  isCredentialTarget: boolean;
  /** 页面事实读不全（目标信息超长读不完）。 */
  factsIncomplete: boolean;
  /** 后台危险词表（运营配置；默认 19 词见 admin/browser-policy-contract.ts 的
   *  DEFAULT_BROWSER_DANGEROUS_WORDS，本模块不复制默认值以免两处漂移）。 */
  opsWords: readonly string[];
  /** 该 账号+网站+类别 的记住授权（spec §4；由调用方按维度查询后传入）。 */
  grant: { session: boolean; forever: boolean };
  /** 本回合用户明确拒绝过同类动作 —— 记住的授权与 OTHER 免问通道对此都不放行（spec §4/P2-5）。 */
  deniedThisTurn: boolean;
  /** 目标元素标签名（小写，如 'a'、'select'、'div'；无标签信息时传空串 —— 第二轮裁决改必填，
   *  漏传朝放行方向出错，必须编译期挡住）。a 标签 + http 链接按浏览读取放行；
   *  select 落在非 select 元素（含空串，即识别失败）上归 OTHER（P1-3）。 */
  tag: string;
  /** 链接目标地址（无链接传空串 —— 第二轮裁决改必填；必须由调用方并入线索：
   *  图标链接的 /checkout、/delete/123 靠它命中 —— P1-3；浏览词匹配文本也含 href —— 第二轮 P2）。 */
  href: string;
  /** 内联可变提交控件标记（输入即提交的按钮/输入框）：fill/type/select/paste 落在其上
   *  不算干净输入 → OTHER（P1-3）；无内联提交时必传 false —— 第二轮裁决改必填，
   *  漏传朝放行方向出错，必须编译期挡住。 */
  hasInlineMutation: boolean;
  /** 整块表单文字（由调用方从页面事实取 —— 第二轮裁决新增必填）：不参与主匹配文本，
   *  单独记 formTextHit —— 询问/计划档且无其他强制命中时按 OTHER 出卡（保持询问档与现状等价），
   *  完全访问档完全不参与（在结算表单填收货地址不因表单含「提交订单」被问；容器范围裁决方案 A）。 */
  formText: string;
  /** 图标线索（样式名/图标名，如 'trash' 垃圾桶），由调用方从 class/图标名提取（P2-4）。 */
  iconClueText?: string;
  /** 确认类按钮的对话框文字（spec §5 规则 4，如「删除此账户？」，P2-4）。
   *  第二轮裁决收紧填写范围：整块表单文字不再放这里，改填必填的 formText（方案 A）；
   *  第三轮裁决（P1-B）再收窄：内联 onsubmit 表单文字支已删 —— onsubmit 在提交时
   *  触发而非输入时，且波及点击/任意目标，传统站点同款误问。 */
  containerText?: string;
  /** 目标 role（如 'tab'，标签页点击按浏览读取放行）。 */
  role?: string;
}

/** 出卡时卡片上允许的按钮（POO-425 统一四键或其子集）。 */
export type CardOption = 'allow-once' | 'allow-session' | 'allow-forever' | 'deny';

/** 单个黑名单命中（审计用；reasonKey 为纯 string 常量，不做 i18n）。 */
export interface BlacklistHit {
  readonly item: BlacklistItem;
  /** 恒为 `blacklist:${item}`（如 'blacklist:funds'）；顶层 reasonKey 只在无授权出卡时与之一致 ——
   *  记住的授权放行时顶层为 grant:session/grant:forever（第二轮裁决改为准确表述，审计以本字段为准）。 */
  readonly reasonKey: string;
  /** 命中词；凭证/页面读不全/脚本/上传这类无词命中为 null。 */
  readonly matchedWord: string | null;
  /** 命中词所属清单（dangerousUrl 必带；其余为自身类别或 null）。 */
  readonly matchedList: WordListName | null;
}

/** 判定结果。kind='passthrough' 表示本机预览页：本模块不判，调用方走旧规则。 */
export interface BrowserAuthzDecision {
  readonly kind: 'execute' | 'card' | 'passthrough';
  /** 判定层：always-ask=前六项；recordable=后三项；local-passthrough=本机页。 */
  readonly tier: 'always-ask' | 'recordable' | 'browse' | 'other' | 'local-passthrough';
  /** 黑名单命中项；browse/other/passthrough 为 null。 */
  readonly blacklistItem: BlacklistHit | null;
  /** 审计键：卡时与 blacklistItem.reasonKey 一致；执行时说明为何免问。 */
  readonly reasonKey: AuthzReasonKey;
  /** 卡面按钮；execute/passthrough 时为空数组。 */
  readonly cardOptions: readonly CardOption[];
}

/** 审计 reasonKey 全集（纯 string 常量，不做 i18n）。 */
export type AuthzReasonKey =
  | `blacklist:${BlacklistItem}`
  | 'grant:session'
  | 'grant:forever'
  | 'browse'
  | 'other'
  | 'other:allow-all'
  | 'unknown-verb'
  | 'local-passthrough';

// ---------------------------------------------------------------------------
// 匹配原语
// ---------------------------------------------------------------------------

/** 纯 ASCII 词（英数与空格连字符）：英文词按 \b 词边界匹配。 */
const ASCII_WORD_PATTERN = /^[A-Za-z0-9][A-Za-z0-9\s'-]*$/;

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 单词命中：中文词直接 includes、英文词 \b 词边界，统一大小写不敏感
 *  （对照 browser-action-authorization.ts 的 CORE_DANGER 写法）。 */
function hitsWord(text: string, word: string): boolean {
  if (ASCII_WORD_PATTERN.test(word))
    return new RegExp(`\\b(?:${escapeRegExp(word)})\\b`, 'i').test(text);
  return text.toLowerCase().includes(word.toLowerCase());
}

/**
 * 运营词命中：无边界子串、大小写不敏感（P2-7，与 hitsConfiguredDanger 一致：
 * 'admin' 命中 Administrator、'export' 命中 Exportable）。空白/纯空白词跳过（P3-15：
 * 空串按子串会命中一切）。产品三表英文词仍走 hitsWord 的 \b 词边界。
 */
function hitsConfiguredWord(text: string, word: string): boolean {
  const trimmed = word.trim();
  if (trimmed === '')
    return false;
  return text.toLowerCase().includes(trimmed.toLowerCase());
}

/** 词表首个命中词；无命中返回 null。词表顺序即命中优先级。 */
function hitsAny(text: string, words: readonly string[]): string | null {
  return words.find(word => hitsWord(text, word)) ?? null;
}

const sameWord = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/**
 * 运营词是否构成「强制问」（spec §6 两条边界，先到先得链里的 ops 判定都用它）：
 * ①例外 —— 词表默认自带的 保存/提交/确认 及英文不强制问；
 * ②重叠 —— 与产品三类词表重叠的词（发送、支付、转账、删除等）按产品分类走，
 *   运营词的强制问只对产品三类词表与例外清单都不含的词生效。
 */
function isEnforcedOpsWord(word: string): boolean {
  return ![...EXEMPT_OPS_WORDS, ...FUNDS_WORDS, ...DESTRUCTIVE_WORDS, ...OUTBOUND_WORDS].some(entry => sameWord(entry, word));
}

/** 运营词表里第一个「强制问」的命中词；无则 null（空白词跳过，P3-15）。 */
function firstEnforcedOpsWord(text: string, opsWords: readonly string[]): string | null {
  return opsWords.find(word => word.trim() !== '' && isEnforcedOpsWord(word) && hitsConfiguredWord(text, word)) ?? null;
}

// ---------------------------------------------------------------------------
// 分类（先到先得，顺序即优先级）
// ---------------------------------------------------------------------------

type Classification =
  | { readonly kind: 'local-passthrough' }
  | { readonly kind: 'unrecognized-verb' }
  | { readonly kind: 'blacklist'; readonly hit: BlacklistHit; readonly recordable: boolean }
  | { readonly kind: 'browse'; readonly formTextHit: boolean }
  | { readonly kind: 'other' };

const blacklisted = (item: BlacklistItem, recordable: boolean, matchedWord: string | null = null, matchedList: WordListName | null = null): Classification =>
  ({ kind: 'blacklist', recordable, hit: { item, reasonKey: `blacklist:${item}`, matchedWord, matchedList } });

/** 运行时已知动词全集（封闭枚举 14 词）；枚举外值按未知动词兜底出卡（P2-8）。 */
const KNOWN_VERBS: readonly string[] = [
  'navigate', 'back', 'forward', 'click', 'click-at', 'drag',
  'fill', 'type', 'paste', 'select', 'key', 'upload', 'evaluate', 'scroll',
];

/** 凭证检查只对输入类动词与按键生效（P3-14；click/navigate 不再因凭证出卡）。 */
const CREDENTIAL_VERBS: readonly string[] = ['fill', 'type', 'select', 'paste', 'key'];

/** 激活键集合：回车/Return/空格（大小写不敏感）—— 与现状门
 *  browser-action-authorization.ts 的 /^(Enter|Return|Space| )$/i 等价：空格会激活
 *  聚焦的按钮和链接，因此空格与回车一样进词链，其余按键一律 OTHER（P2-3/第二轮 P1）。 */
const ACTIVATION_KEY_PATTERN = /^(enter|return|space)$/;

/** keyName 归一化（trim+小写）后是否激活键；裸空格字符 ' '（keydown 事件的原生 key 值）
 *  按现状门视为 Space。 */
function isActivationKey(keyName: string): boolean {
  const trimmed = keyName.trim();
  if (trimmed === '')
    return keyName === ' ';
  return ACTIVATION_KEY_PATTERN.test(trimmed.toLowerCase());
}

/**
 * 匹配文本按动词组合（P1-3 定案）：
 *   - evaluate / scroll → 空（脚本正文绝不参与匹配；滚动不碰任何文字线索，P3-13）；
 *   - navigate → destinationText（导航作用于目的地，不是当前焦点/表单）；
 *   - upload / drag → 仅 targetText（控件标签；文件路径/文件名在 inputValue，不参与 —— P2-6）；
 *   - 其余 → targetText + href + inputValue + containerText + iconClueText
 *     （key 另加 regionText，且只有激活键回车/空格会走到这里，其余按键已提前归 OTHER
 *     —— 第二轮 P1）。formText 不在此列：整块表单文字单独记 formTextHit（容器裁决方案 A）。
 */
function matchingText(verb: string, signal: BrowserAuthSignal): string {
  if (verb === 'evaluate' || verb === 'scroll')
    return '';
  if (verb === 'navigate')
    return signal.destinationText;
  if (verb === 'upload' || verb === 'drag')
    return signal.targetText;
  const parts = [signal.targetText, signal.href, signal.inputValue, signal.containerText, signal.iconClueText];
  if (verb === 'key')
    parts.push(signal.regionText);
  return parts.join(' ');
}

/**
 * formText 参与命中的动词集（容器范围裁决方案 A，第二轮）：与 containerText 的参与范围
 * 一致，即 matchingText 的「其余」分支 —— 导航只看目的地、上传/拖拽只看控件标签、
 * 脚本与滚动的匹配文本为空（询问档与现状等价）。
 */
const FORMTEXT_VERBS: readonly string[] = ['click', 'click-at', 'back', 'forward', 'fill', 'type', 'paste', 'select', 'key'];

/**
 * formText（整块表单文字）命中检查：未过滤地查全部词表 —— 资金/删除/强制运营/外发/
 * 任何已配置运营词（含例外词）。分类层与档位无关地记录结果，是否出卡由判定层决定
 * （完全访问档 formText 完全不参与，见 decideBrowserAuthorization）。
 */
function formTextHits(verb: string, signal: BrowserAuthSignal): boolean {
  if (!FORMTEXT_VERBS.includes(verb))
    return false;
  return hitsAny(signal.formText, FUNDS_WORDS) !== null
    || hitsAny(signal.formText, DESTRUCTIVE_WORDS) !== null
    || firstEnforcedOpsWord(signal.formText, signal.opsWords) !== null
    || hitsAny(signal.formText, OUTBOUND_WORDS) !== null
    || signal.opsWords.some(word => hitsConfiguredWord(signal.formText, word));
}

/** 不可记的命中词检查链：资金 → 删除 → 运营词（非例外且非重叠）。 */
function hitsMandatoryWord(text: string, opsWords: readonly string[]): { item: BlacklistItem; word: string; list: WordListName } | null {
  const funds = hitsAny(text, FUNDS_WORDS);
  if (funds !== null)
    return { item: 'funds', word: funds, list: 'funds' };
  const destructive = hitsAny(text, DESTRUCTIVE_WORDS);
  if (destructive !== null)
    return { item: 'destructive', word: destructive, list: 'destructive' };
  const ops = firstEnforcedOpsWord(text, opsWords);
  if (ops !== null)
    return { item: 'ops', word: ops, list: 'ops' };
  return null;
}

/**
 * 分类末段的浏览读取判定（所有档位都不问）。能走到这里的文本已无任何产品词表命中、
 * 运营词表（含例外词）也未命中过（命中过则已在前面归 OTHER，P1-2）。
 */
function isBrowse(signal: BrowserAuthSignal, verb: string): boolean {
  if (verb === 'scroll')
    return true;
  // navigate：目的地非空且无任何命中 → 浏览；空目的地是「认不出」→ OTHER（P1-3）。
  if (verb === 'navigate')
    return signal.destinationText.trim() !== '';
  if (verb === 'click' || verb === 'click-at') {
    // 浏览词匹配文本含 href（第二轮 P2 裁决）：mailto:help@… 这类链接地址里的浏览词也认得。
    if (hitsAny(`${signal.targetText} ${signal.href}`, ORDINARY_BROWSE_WORDS) !== null)
      return true;
    if (signal.role === 'tab')
      return true;
    // a 标签且 href 以 http 开头且无任何命中：明确的打开链接 → 浏览（P1-3）。
    if (signal.tag === 'a' && signal.href.startsWith('http'))
      return true;
    return false;
  }
  // back/forward 与干净输入：任何词表命中在上面已先返回，走到这里即浏览/普通操作。
  if (verb === 'back' || verb === 'forward')
    return true;
  if (verb === 'fill' || verb === 'type' || verb === 'select' || verb === 'paste') {
    // 落在内联可变提交控件（输入即提交）上的输入不算干净输入 → OTHER（P1-3）。
    if (signal.hasInlineMutation)
      return false;
    // select 落在非 select 元素上（含空串）是调用方识别失败，按「认不出」→ OTHER（P1-3）。
    if (verb === 'select' && signal.tag !== 'select')
      return false;
    return true;
  }
  return false;
}

/** 单一分类入口：先到先得，顺序即优先级（规则 1→13）。 */
function classify(signal: BrowserAuthSignal): Classification {
  const verb = String(signal.verb).trim().toLowerCase();
  // 1. 本机预览页：调用方走旧规则，本模块不判（spec §7，POO-378）。
  if (signal.pageType === 'local')
    return { kind: 'local-passthrough' };
  // 2. 封闭枚举外的未知动词：按 ALWAYS_ASK 式两键卡兜底，宁多弹卡不猜
  //    （P2-8；reasonKey 单列 unknown-verb —— 第二轮裁决）。
  if (!KNOWN_VERBS.includes(verb))
    return { kind: 'unrecognized-verb' };
  // 3. 页面读不全：每次问（spec §1）。
  if (signal.factsIncomplete)
    return blacklisted('incomplete', false);
  // 4. key 按键门（先于凭证检查 —— 第二轮裁决）：激活键 = 归一化后 ∈ {enter, return, space}
  //    （空格会激活聚焦的按钮和链接，与现状门等价）；非激活键不触发任何动作，区域文字
  //    不参与匹配，不查词表直接按「认不出」归 OTHER（P2-3）—— 密码框里的 Tab/Escape
  //    也不再因凭证出卡。
  if (verb === 'key' && !isActivationKey(signal.keyName))
    return { kind: 'other' };
  // 5. 凭证目标（密码框/验证码/银行卡号栏）：每次问，但只对输入类动词与激活键生效
  //    （P3-14：点击密码框、密码框聚焦时导航不在此出卡 —— 导航作用于目的地；
  //    第二轮：非激活键已被上面的按键门提前归 OTHER）。
  if (signal.isCredentialTarget && CREDENTIAL_VERBS.includes(verb))
    return blacklisted('credential', false);
  // 6. 匹配文本按动词组合（见 matchingText）；key 激活键（回车/空格）的区域文字已并入同一文本
  //    （P1-1/第二轮 P1）。
  const text = matchingText(verb, signal);
  // 7. 不可记词链：资金 → 删除 → 运营强制词（先到先得）。navigate 命中记为
  //    dangerousUrl（带钱/删除字样的网址；词与所属清单随命中记录）。
  const mandatory = hitsMandatoryWord(text, signal.opsWords);
  if (mandatory !== null) {
    if (verb === 'navigate')
      return blacklisted('dangerousUrl', false, mandatory.word, mandatory.list);
    return blacklisted(mandatory.item, false, mandatory.word, mandatory.list);
  }
  // 8. 外发词 → 可记。第二轮裁决：navigate 跳过外发词 —— 网址项只对 资金/删除/强制运营词
  //    出卡（dangerousUrl），/send、/compose/post、/reply?id=1 在完全访问下不问；
  //    询问档由第 11 步 anyConfiguredOpsHit 兜住（默认运营表含 发送/send）。
  if (verb !== 'navigate') {
    const outbound = hitsAny(text, OUTBOUND_WORDS);
    if (outbound !== null)
      return blacklisted('outbound', true, outbound, 'outbound');
  }
  // 9. 任意脚本：每站一次，可记（脚本正文已保证不参与匹配；
  //    凭证标记对 evaluate 不生效 —— 脚本属于任意脚本类，P3-14 裁决）。
  if (verb === 'evaluate')
    return blacklisted('script', true);
  // 10. 上传文件：每站一次，可记（匹配文本只含控件标签，文件路径/文件名不算 —— P2-6）。
  if (verb === 'upload')
    return blacklisted('upload', true);
  // 11. 运营词表（未过滤，含例外词与产品重叠词）命中过但没构成强制问 → OTHER：
  //     认得出运营意图，完全访问档放行、询问/计划档出卡（P1-2；压住 BROWSE）。
  const anyConfiguredOpsHit = signal.opsWords.some(word => hitsConfiguredWord(text, word));
  if (anyConfiguredOpsHit)
    return { kind: 'other' };
  // 12. 浏览读取：scroll、翻页、普通点击/干净输入，所有档位都不问。
  //     formTextHit 与档位无关地随分类记录，是否出卡由判定层按档位决定（方案 A）。
  if (isBrowse(signal, verb))
    return { kind: 'browse', formTextHit: formTextHits(verb, signal) };
  // 13. 其余一切（无可读文字的按钮、拖拽、认不出的操作…）→ OTHER。
  return { kind: 'other' };
}

// ---------------------------------------------------------------------------
// 判定（分类之后：查拒绝 → 查记住的授权 → 查档位 → 出卡）
// ---------------------------------------------------------------------------

/**
 * 唯一判定入口。黑名单前六项先判（任何记住的授权、任何档位都盖不过）→
 * 查记住的授权 → 查档位 → 出卡（spec §1 判定顺序；拒绝优先于记住，spec §4）。
 */
export function decideBrowserAuthorization(signal: BrowserAuthSignal): BrowserAuthzDecision {
  const classified = classify(signal);
  if (classified.kind === 'local-passthrough')
    return { kind: 'passthrough', tier: 'local-passthrough', blacklistItem: null, reasonKey: 'local-passthrough', cardOptions: [] };
  // 未知动词：ALWAYS_ASK 式两键卡，任何档位都问（宁多弹卡，P2-8；reasonKey 单列
  // unknown-verb —— 第二轮裁决，便于审计区分「认不出」与「动词不认识」）。
  if (classified.kind === 'unrecognized-verb')
    return { kind: 'card', tier: 'other', blacklistItem: null, reasonKey: 'unknown-verb', cardOptions: ['allow-once', 'deny'] };
  if (classified.kind === 'browse') {
    // 容器范围裁决方案 A：询问/计划档下表单整体文字命中任何词表（未过滤）时按
    // 「认不出」出 OTHER 卡 —— 保持询问档与现状等价；完全访问档 formText 完全不参与，
    // 浏览放行（在结算表单填收货地址不因表单含「提交订单」被问）。
    if (classified.formTextHit && signal.mode !== 'allow-all')
      return { kind: 'card', tier: 'other', blacklistItem: null, reasonKey: 'other', cardOptions: ['allow-once', 'deny'] };
    return { kind: 'execute', tier: 'browse', blacklistItem: null, reasonKey: 'browse', cardOptions: [] };
  }
  if (classified.kind === 'other') {
    // 完全访问=黑名单制：不在黑名单上的（含一切认不出的操作）一律不问（spec §1）——
    // 但本回合明确拒绝过同类动作时不放行，压成两键卡（拒绝恒压，P2-5）。
    if (signal.mode === 'allow-all' && !signal.deniedThisTurn)
      return { kind: 'execute', tier: 'other', blacklistItem: null, reasonKey: 'other:allow-all', cardOptions: [] };
    // 询问/计划档保持现状：认不出就问，只有两键（与今天一致）。
    return { kind: 'card', tier: 'other', blacklistItem: null, reasonKey: 'other', cardOptions: ['allow-once', 'deny'] };
  }
  const { hit, recordable } = classified;
  // 前六项：任何档位每次问，任何 grant 盖不过，卡面没有「始终允许」（spec §1）。
  if (!recordable)
    return { kind: 'card', tier: 'always-ask', blacklistItem: hit, reasonKey: hit.reasonKey as AuthzReasonKey, cardOptions: ['allow-once', 'deny'] };
  // 后三项：拒绝优先于记住 —— 本回合明确拒绝过，记住的授权不放行（spec §4）。
  if (signal.deniedThisTurn)
    return { kind: 'card', tier: 'recordable', blacklistItem: hit, reasonKey: hit.reasonKey as AuthzReasonKey, cardOptions: ['allow-once', 'deny'] };
  // 记住的授权先于档位判定（spec §1 判定顺序：查记住的授权 → 查档位；session 优先于 forever）。
  if (signal.grant.session)
    return { kind: 'execute', tier: 'recordable', blacklistItem: hit, reasonKey: 'grant:session', cardOptions: [] };
  if (signal.grant.forever)
    return { kind: 'execute', tier: 'recordable', blacklistItem: hit, reasonKey: 'grant:forever', cardOptions: [] };
  // 无授权：四键卡（POO-425 统一四键，P2-2 补 deny —— 拒绝按钮每张卡都在）。
  return { kind: 'card', tier: 'recordable', blacklistItem: hit, reasonKey: hit.reasonKey as AuthzReasonKey, cardOptions: ['allow-once', 'allow-session', 'allow-forever', 'deny'] };
}

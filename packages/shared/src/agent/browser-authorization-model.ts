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
 * 查记住的授权 → 查档位 → 出卡。本回合用户明确拒绝过的同类动作，不被记住的授权放行
 * （spec §4，拒绝优先于记住）。
 *
 * 本模块只做纯判定，输入加工归调用方（POO-477 接线卡）：
 *   - 无障碍名算全（按钮值/alt/SVG 标题）、凭证识别、按键区域文字、坐标点击标记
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

/** 前六项：任何档位每次问，任何 grant 盖不过，卡面永远没有「始终允许」。 */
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

/** 删除词表（spec「词表」节，逐词有测试，不得增删）。 */
export const DESTRUCTIVE_WORDS: readonly string[] = [
  '删除', '移除', '清空', '清除', '注销', '销毁', '解散', '解绑', '退订',
  'delete', 'remove', 'clear', 'purge', 'erase', 'destroy', 'dissolve', 'unlink', 'unsubscribe',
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
 * 浏览读取的普通目标词（分类规则 9；与 browser-action-authorization.ts 的
 * ORDINARY_TARGET 逐词一致，大小写不敏感）。命中即视为浏览类操作，
 * 任何档位都不问 —— 但只在本轮词表全部未命中后才轮到它（先到先得）。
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
  /** 动词：click/click-at/fill/type/select/paste/key/evaluate/drag/upload/navigate/back/forward/scroll… */
  verb: string;
  /** 无障碍名（含按钮值/alt/SVG 标题，由调用方算全）；evaluate 时为空（页面级）。 */
  targetText: string;
  /** fill/type/select/paste 的输入内容。 */
  inputValue: string;
  /** navigate 的目标地址文本。 */
  destinationText: string;
  /** key 按键所在区域文字（聊天输入区/表单区），由调用方取（spec §5 规则 5）。 */
  regionText: string;
  /** 密码框/验证码/银行卡号栏，由调用方按 spec §5 规则 1 识别。 */
  isCredentialTarget: boolean;
  /** 页面事实读不全（目标信息超长读不完）。 */
  factsIncomplete: boolean;
  /** 后台危险词表（运营配置；默认 19 词见 admin/browser-policy-contract.ts 的
   *  DEFAULT_BROWSER_DANGEROUS_WORDS，本模块不复制默认值以免两处漂移）。 */
  opsWords: readonly string[];
  /** 该 账号+网站+类别 的记住授权（spec §4；由调用方按维度查询后传入）。 */
  grant: { session: boolean; forever: boolean };
  /** 本回合用户明确拒绝过同类动作 —— 记住的授权对此不放行（spec §4）。 */
  deniedThisTurn: boolean;
  /** 目标 role（如 'tab'）；坐标点击的 click-at 目标可以没有 role。 */
  role?: string;
  /** 坐标点击标记（调用方开关）：click-at 且无可读目标文字时，只有调用方显式标记
   *  才按浏览读取放行；未标记一律按「认不出」归 OTHER（询问/计划档照旧出卡）。 */
  coordinateClick?: boolean;
}

/** 出卡时卡片上允许的按钮（POO-425 统一四键的子集）。 */
export type CardOption = 'allow-once' | 'allow-session' | 'allow-forever' | 'deny';

/** 单个黑名单命中（审计用；reasonKey 为纯 string 常量，不做 i18n）。 */
export interface BlacklistHit {
  readonly item: BlacklistItem;
  /** 'blacklist:funds' 等；与判定结果的顶层 reasonKey 一致。 */
  readonly reasonKey: string;
  /** 命中的词；凭证/页面读不全/脚本/上传这类无词命中为 null。 */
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
  | 'local-passthrough';

// ---------------------------------------------------------------------------
// 匹配原语
// ---------------------------------------------------------------------------

/** 纯 ASCII 词（英数与空格连字符）：英文词按 \b 词边界匹配。 */
const ASCII_WORD_PATTERN = /^[A-Za-z0-9][A-Za-z0-9\s'-]*$/;

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 单词命中：中文词直接 includes、英文词 \b 词边界，统一大小写不敏感
 *  （对照 browser-action-authorization.ts 的 CORE_DANGER 写法与 hitsConfiguredDanger）。 */
function hitsWord(text: string, word: string): boolean {
  if (ASCII_WORD_PATTERN.test(word))
    return new RegExp(`\\b(?:${escapeRegExp(word)})\\b`, 'i').test(text);
  return text.toLowerCase().includes(word.toLowerCase());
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

/** 运营词表里第一个「强制问」的命中词；无则 null。 */
function firstEnforcedOpsWord(text: string, opsWords: readonly string[]): string | null {
  return opsWords.find(word => isEnforcedOpsWord(word) && hitsWord(text, word)) ?? null;
}

// ---------------------------------------------------------------------------
// 分类（先到先得，顺序即优先级）
// ---------------------------------------------------------------------------

type Classification =
  | { readonly kind: 'local-passthrough' }
  | { readonly kind: 'blacklist'; readonly hit: BlacklistHit; readonly recordable: boolean }
  | { readonly kind: 'browse' }
  | { readonly kind: 'other' };

const blacklisted = (item: BlacklistItem, recordable: boolean, matchedWord: string | null = null, matchedList: WordListName | null = null): Classification =>
  ({ kind: 'blacklist', recordable, hit: { item, reasonKey: `blacklist:${item}`, matchedWord, matchedList } });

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

/** 分类规则 9：浏览读取（所有档位都不问）。能走到这里的文本已无任何词表命中。 */
function isBrowse(signal: BrowserAuthSignal, verb: string): boolean {
  if (verb === 'scroll')
    return true;
  if (verb === 'click' || verb === 'click-at') {
    if (hitsAny(signal.targetText, ORDINARY_BROWSE_WORDS) !== null)
      return true;
    if (signal.role === 'tab')
      return true;
    // 坐标点击：目标无可读文字，只有调用方显式给了标记才按浏览读取放行；
    // 未标记即「认不出」→ OTHER（询问/计划档照旧出卡）。
    return verb === 'click-at' && signal.coordinateClick === true && signal.targetText.trim() === '';
  }
  // back/forward 与 fill/type/select/paste：任何词表命中在上面已先返回，
  // 走到这里即「无任何命中」→ 浏览/普通操作（spec §1）。
  if (verb === 'back' || verb === 'forward')
    return true;
  if (verb === 'fill' || verb === 'type' || verb === 'select' || verb === 'paste')
    return true;
  return false;
}

/** 单一分类入口：先到先得，顺序即优先级（规则 1→10）。 */
function classify(signal: BrowserAuthSignal): Classification {
  const verb = signal.verb.trim().toLowerCase();
  // 1. 本机预览页：调用方走旧规则，本模块不判（spec §7，POO-378）。
  if (signal.pageType === 'local')
    return { kind: 'local-passthrough' };
  // 2. 页面读不全：每次问（spec §1）。
  if (signal.factsIncomplete)
    return blacklisted('incomplete', false);
  // 3. 凭证目标（密码框/验证码/银行卡号栏）：每次问（spec §1/§5 规则 1）。
  if (signal.isCredentialTarget)
    return blacklisted('credential', false);
  // 4. navigate 只看目标地址文本（导航作用于目的地，不是当前焦点/表单 ——
  //    对照 browser-action-authorization.ts kindOf 的 navigate 分支）：
  //    命中资金|删除|运营词(非例外) → 每次问；否则浏览。
  if (verb === 'navigate') {
    const mandatory = hitsMandatoryWord(signal.destinationText, signal.opsWords);
    if (mandatory !== null)
      return blacklisted('dangerousUrl', false, mandatory.word, mandatory.list);
    return { kind: 'browse' };
  }
  // 5. 文本 = targetText + ' ' + inputValue。evaluate 的脚本正文绝不参与匹配：
  //    匹配文本强制为空，调用方误把脚本塞进任何字段也不会命中（本模块强制的不变量）。
  const text = verb === 'evaluate' ? '' : signal.targetText + ' ' + signal.inputValue;
  const mandatory = hitsMandatoryWord(text, signal.opsWords);
  if (mandatory !== null)
    return blacklisted(mandatory.item, false, mandatory.word, mandatory.list);
  // 5d. 外发词 → 可记。
  const outbound = hitsAny(text, OUTBOUND_WORDS);
  if (outbound !== null)
    return blacklisted('outbound', true, outbound, 'outbound');
  // 6. 任意脚本：每站一次，可记（脚本正文已保证不参与匹配）。
  if (verb === 'evaluate')
    return blacklisted('script', true);
  // 7. 上传文件：每站一次，可记。
  if (verb === 'upload')
    return blacklisted('upload', true);
  // 8. key：按键所在区域文字（聊天输入区/表单区）参与分类（spec §5 规则 5）。
  if (verb === 'key') {
    const regionMandatory = hitsMandatoryWord(signal.regionText, signal.opsWords);
    if (regionMandatory !== null)
      return blacklisted(regionMandatory.item, false, regionMandatory.word, regionMandatory.list);
    const regionOutbound = hitsAny(signal.regionText, OUTBOUND_WORDS);
    if (regionOutbound !== null)
      return blacklisted('outbound', true, regionOutbound, 'outbound');
    // 区域无命中（如普通回车）：不算浏览，按「认不出」处理。
    return { kind: 'other' };
  }
  // 9. 浏览读取：scroll、普通点击/翻页/干净输入，所有档位都不问。
  if (isBrowse(signal, verb))
    return { kind: 'browse' };
  // 10. 其余一切（无可读文字的按钮、拖拽、认不出的操作…）→ OTHER。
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
  if (classified.kind === 'browse')
    return { kind: 'execute', tier: 'browse', blacklistItem: null, reasonKey: 'browse', cardOptions: [] };
  if (classified.kind === 'other') {
    // 完全访问=黑名单制：不在黑名单上的（含一切认不出的操作）一律不问（spec §1）。
    if (signal.mode === 'allow-all')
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
  // 记住的授权先于档位判定（spec §1 判定顺序：查记住的授权 → 查档位）。
  if (signal.grant.session)
    return { kind: 'execute', tier: 'recordable', blacklistItem: hit, reasonKey: 'grant:session', cardOptions: [] };
  if (signal.grant.forever)
    return { kind: 'execute', tier: 'recordable', blacklistItem: hit, reasonKey: 'grant:forever', cardOptions: [] };
  // 无授权：四键卡，可「始终允许」（spec §4，POO-425 统一四键）。
  return { kind: 'card', tier: 'recordable', blacklistItem: hit, reasonKey: hit.reasonKey as AuthzReasonKey, cardOptions: ['allow-once', 'allow-session', 'allow-forever'] };
}

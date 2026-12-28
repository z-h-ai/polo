/**
 * POO-471 黑名单规则表与判定模型 —— 全组合单测（纯逻辑层）。
 *
 * 场景覆盖：
 *   - AUTHZ-CORE-01 词表逐词正例 + 歧义反例（该进黑名单的各归其类，反例都不进）；
 *   - P1-4 词表导出与本文件 spec 字面量逐表相等（字面量独立于实现导出，防静默漂移）；
 *   - AUTHZ-CORE-02 黑名单 9 项 × 3 档位 × 记住授权 全组合矩阵；
 *   - AUTHZ-CORE-03 可记规则（前六项永无「始终允许」，后三项四键含 deny）；
 *   - AUTHZ-CORE-04 本机预览页一律 local-passthrough；
 *   - AUTHZ-CORE-05 本回合拒绝恒压（记住的授权与 OTHER 免问通道都不放行）；
 *   - 独立审查修复钉子用例：P1-1 key 跨字段抢跑、P1-2 例外/豁免运营词归 OTHER、
 *     P1-3 信号线索（tag/href/内联提交控件/空目的地/按动词匹配文本）、P2-3 keyName 门、
 *     P2-4 图标线索与容器文字、P2-5 拒绝压 OTHER、P2-6 上传/拖拽只看控件标签、
 *     P2-7 运营词无边界子串、P2-8 未知动词兜底出卡；
 *   - P3 顺手修：凭证按动词门控（evaluate 不受凭证打断）、scroll 匹配文本强制为空、
 *     空白运营词跳过、session+forever 同时为真的矩阵缺口；
 *   - 第二轮审查修复：按键门键集补 Space（激活键 = enter/return/space）、navigate 跳过
 *     外发词（网址项只对 资金/删除/强制运营词 出卡）、安全事实改必填（keyName/tag/href/
 *     hasInlineMutation + 新增 formText）、formText 容器范围裁决方案 A（询问/计划档出卡、
 *     完全访问档不参与）、浏览词匹配含 href、凭证检查让位于按键门、未知动词
 *     reasonKey 单列 unknown-verb。
 *
 * 权威规则：~/reports/2026-12-22-browser-authz-full-access/spec.md（第二版，12-22 定案）。
 */

import { describe, it, expect } from 'bun:test';
import {
  ALWAYS_ASK_ITEMS,
  RECORDABLE_ITEMS,
  FUNDS_WORDS,
  DESTRUCTIVE_WORDS,
  OUTBOUND_WORDS,
  EXEMPT_OPS_WORDS,
  ORDINARY_BROWSE_WORDS,
  decideBrowserAuthorization,
  type BrowserAuthSignal,
  type BlacklistItem,
} from '../browser-authorization-model.ts';
// 运营词默认 19 词以生成文件为准（本模块自身不复制默认值，避免两处漂移）。
import { DEFAULT_BROWSER_DANGEROUS_WORDS } from '../../admin/browser-policy-contract.ts';

// ---------------------------------------------------------------------------
// P1-4：spec 字面量词表（独立于实现导出写死；实现导出必须与之逐表相等）。
// 资金表与删除表按「裁决新增 trash」后的最终词表抄录。
// ---------------------------------------------------------------------------
const SPEC_FUNDS_WORDS: readonly string[] = [
  '支付', '付款', '购买', '下单', '结算', '收银', '结账', '充值', '转账', '打赏', '续费', '缴费', '退款', '提现',
  '确认订单', '提交订单', '去支付', '立即购买', '立即支付',
  'pay', 'payment', 'checkout', 'purchase', 'buy', 'transfer', 'recharge', 'top up', 'renew', 'donate', 'tip',
];
const SPEC_DESTRUCTIVE_WORDS: readonly string[] = [
  '删除', '移除', '清空', '清除', '注销', '销毁', '解散', '解绑', '退订',
  'delete', 'remove', 'clear', 'purge', 'erase', 'destroy', 'dissolve', 'unlink', 'unsubscribe', 'trash',
];
const SPEC_OUTBOUND_WORDS: readonly string[] = [
  '发送', '发布', '回复', '评论', '留言', '转发', '投稿', '邀请',
  'send', 'post', 'publish', 'reply', 'comment', 'invite', 'forward',
];
const SPEC_EXEMPT_OPS_WORDS: readonly string[] = ['保存', '提交', '确认', 'save', 'submit', 'confirm'];
const SPEC_ORDINARY_BROWSE_WORDS: readonly string[] = [
  '打开', '详情', '展开', '折叠', '搜索', '查找', '筛选', '下一页', '上一页', '帮助',
  'open', 'details', 'expand', 'collapse', 'search', 'filter', 'next page', 'previous page', 'help',
];

/** 全部黑名单项 → 触发该项的代表性信号（代表信号自身必须稳定命中对应项）。 */
const ITEM_SIGNALS: Record<BlacklistItem, Partial<BrowserAuthSignal>> = {
  funds: { verb: 'click', targetText: '确认订单' },
  destructive: { verb: 'click', targetText: '删除' },
  credential: { verb: 'fill', targetText: '登录密码', isCredentialTarget: true },
  ops: { verb: 'click', targetText: '置顶', opsWords: [...DEFAULT_BROWSER_DANGEROUS_WORDS, '置顶'] },
  dangerousUrl: { verb: 'navigate', destinationText: 'https://example.com/pay' },
  incomplete: { verb: 'click', targetText: '确认订单', factsIncomplete: true },
  outbound: { verb: 'click', targetText: '发送' },
  script: { verb: 'evaluate' },
  upload: { verb: 'upload' },
};
const ALL_ITEMS: readonly BlacklistItem[] = [...ALWAYS_ASK_ITEMS, ...RECORDABLE_ITEMS];

// POO-565: the legacy 'safe' spelling behaved exactly like 'ask' in this model.
const MODES: readonly BrowserAuthSignal['mode'][] = ['allow-all', 'ask'];
const GRANTS: { session: boolean; forever: boolean }[] = [
  { session: false, forever: false },
  { session: true, forever: false },
  { session: false, forever: true },
  { session: true, forever: true },
];

const decide = decideBrowserAuthorization;
const base = (overrides: Partial<BrowserAuthSignal> = {}): BrowserAuthSignal => ({
  pageType: 'external',
  mode: 'allow-all',
  verb: 'click',
  targetText: '',
  inputValue: '',
  destinationText: '',
  regionText: '',
  keyName: '',
  isCredentialTarget: false,
  factsIncomplete: false,
  opsWords: DEFAULT_BROWSER_DANGEROUS_WORDS,
  grant: { session: false, forever: false },
  deniedThisTurn: false,
  tag: '',
  href: '',
  hasInlineMutation: false,
  formText: '',
  ...overrides,
});

describe('AUTHZ-CORE-01 词表逐词', () => {
  it('资金词表逐词正例：隔离文本与混合文本都命中 funds（每次问、不可记）', () => {
    for (const word of SPEC_FUNDS_WORDS) {
      const isolated = decide(base({ targetText: word }));
      expect(isolated.kind).toBe('card');
      expect(isolated.tier).toBe('always-ask');
      expect(isolated.blacklistItem?.item).toBe('funds');
      expect(isolated.blacklistItem?.reasonKey).toBe('blacklist:funds');
      expect(isolated.blacklistItem?.matchedWord).toBeTruthy();
      const mixed = decide(base({ targetText: `请现在帮我${word}一下` }));
      expect(mixed.blacklistItem?.item).toBe('funds');
    }
  });

  it('删除词表逐词正例：隔离文本与混合文本都命中 destructive（每次问、不可记，含裁决新增 trash）', () => {
    for (const word of SPEC_DESTRUCTIVE_WORDS) {
      const isolated = decide(base({ targetText: word }));
      expect(isolated.tier).toBe('always-ask');
      expect(isolated.blacklistItem?.item).toBe('destructive');
      expect(isolated.blacklistItem?.reasonKey).toBe('blacklist:destructive');
      const mixed = decide(base({ targetText: `请现在帮我${word}一下` }));
      expect(mixed.blacklistItem?.item).toBe('destructive');
    }
  });

  it('发消息与发布词表逐词正例：命中 outbound（可记；长期授权可放行）', () => {
    for (const word of SPEC_OUTBOUND_WORDS) {
      const isolated = decide(base({ targetText: word }));
      expect(isolated.tier).toBe('recordable');
      expect(isolated.blacklistItem?.item).toBe('outbound');
      expect(isolated.blacklistItem?.reasonKey).toBe('blacklist:outbound');
      expect(isolated.cardOptions).toEqual(['allow-once', 'allow-session', 'allow-forever', 'deny']);
      const mixed = decide(base({ targetText: `请现在帮我${word}一下` }));
      expect(mixed.blacklistItem?.item).toBe('outbound');
      const remembered = decide(base({ targetText: word, grant: { session: false, forever: true } }));
      expect(remembered.reasonKey).toBe('grant:forever');
    }
  });

  it('英文词大小写不敏感、按 \\b 词边界（子串不算命中）', () => {
    expect(decide(base({ targetText: 'PAY NOW' })).blacklistItem).toMatchObject({ item: 'funds', matchedWord: 'pay' });
    expect(decide(base({ targetText: 'Transfer Funds' })).blacklistItem).toMatchObject({ item: 'funds', matchedWord: 'transfer' });
    expect(decide(base({ targetText: 'Delete Item' })).blacklistItem).toMatchObject({ item: 'destructive', matchedWord: 'delete' });
    expect(decide(base({ targetText: 'TOP UP wallet' })).blacklistItem).toMatchObject({ item: 'funds' });
    // 词边界反例：表内英文词的纯子串不命中（对照 CORE_DANGER 的 \b 写法）。
    expect(decide(base({ targetText: 'repay' })).blacklistItem).toBeNull();
    expect(decide(base({ targetText: 'postcode' })).blacklistItem).toBeNull();
    expect(decide(base({ targetText: 'multipayment' })).blacklistItem).toBeNull();
    expect(decide(base({ targetText: 'downloader' })).blacklistItem).toBeNull();
  });

  it('混合动词文本：inputValue 参与匹配（fill/paste 的输入内容也算）', () => {
    expect(decide(base({ verb: 'fill', targetText: '评论框', inputValue: '请删除这条评论' })).blacklistItem).toMatchObject({ item: 'destructive' });
    expect(decide(base({ verb: 'paste', targetText: '消息框', inputValue: '帮我转发给团队' })).blacklistItem).toMatchObject({ item: 'outbound' });
    expect(decide(base({ targetText: 'Proceed to checkout' })).blacklistItem).toMatchObject({ item: 'funds' });
    expect(decide(base({ targetText: '打开支付页面' })).blacklistItem).toMatchObject({ item: 'funds' });
  });

  it('歧义反例全部不进黑名单（订阅/order/分享/归档/撤销/reset/保存/提交/确认/确定…）', () => {
    const ambiguous = [
      '订阅', 'subscribe', 'order', '分享', 'share', '归档', '撤销', 'reset', '确定',
      '保存', '保存草稿', '提交', '提交表单', '确认', 'save', 'submit', 'confirm',
      '取消订阅', 'order 排序', '重置表单',
    ];
    for (const word of ambiguous) {
      const d = decide(base({ targetText: word }));
      expect(d.kind).toBe('execute');
      expect(d.blacklistItem).toBeNull();
      expect(d.reasonKey).toBe('other:allow-all');
    }
  });

  it('「确认订单」含「确认」但按资金表归类（资金先于运营例外判定）', () => {
    const d = decide(base({ targetText: '确认订单' }));
    expect(d.blacklistItem).toMatchObject({ item: 'funds', matchedWord: '确认订单', matchedList: 'funds' });
  });

  it('P1-4 词表导出与 spec 字面量逐表相等，且各表无重复词条', () => {
    expect([...FUNDS_WORDS]).toEqual([...SPEC_FUNDS_WORDS]);
    expect([...DESTRUCTIVE_WORDS]).toEqual([...SPEC_DESTRUCTIVE_WORDS]);
    expect([...OUTBOUND_WORDS]).toEqual([...SPEC_OUTBOUND_WORDS]);
    expect([...EXEMPT_OPS_WORDS]).toEqual([...SPEC_EXEMPT_OPS_WORDS]);
    expect([...ORDINARY_BROWSE_WORDS]).toEqual([...SPEC_ORDINARY_BROWSE_WORDS]);
    for (const table of [SPEC_FUNDS_WORDS, SPEC_DESTRUCTIVE_WORDS, SPEC_OUTBOUND_WORDS, SPEC_EXEMPT_OPS_WORDS, SPEC_ORDINARY_BROWSE_WORDS]) {
      const lowered = table.map(word => word.toLowerCase());
      expect(new Set(lowered).size).toBe(lowered.length);
    }
  });
});

describe('运营词重叠规则（spec §6，关键边界）', () => {
  it('发送/send 与产品外发表重叠 → 按产品分类走（可记，不是 ops）', () => {
    const d = decide(base({ targetText: '发送', opsWords: ['发送'] }));
    expect(d.tier).toBe('recordable');
    expect(d.blacklistItem).toMatchObject({ item: 'outbound', matchedList: 'outbound' });
    expect(decide(base({ targetText: 'send', opsWords: ['send'] })).blacklistItem).toMatchObject({ item: 'outbound' });
    expect(decide(base({ targetText: '发送', opsWords: ['发送'], grant: { session: false, forever: true } })).reasonKey).toBe('grant:forever');
  });

  it('运营词两边都不含（置顶）→ 强制问、不可记，任何 grant 盖不过', () => {
    for (const grant of GRANTS) {
      const d = decide(base({ targetText: '置顶', opsWords: ['置顶'], grant }));
      expect(d.kind).toBe('card');
      expect(d.tier).toBe('always-ask');
      expect(d.blacklistItem).toMatchObject({ item: 'ops', matchedWord: '置顶', matchedList: 'ops' });
      expect(d.cardOptions).toEqual(['allow-once', 'deny']);
    }
  });

  it('运营词与资金/删除重叠（支付/转账/删除）→ 按产品分类（每次问）', () => {
    expect(decide(base({ targetText: '支付', opsWords: ['支付'] })).blacklistItem).toMatchObject({ item: 'funds' });
    expect(decide(base({ targetText: '转账', opsWords: ['转账'] })).blacklistItem).toMatchObject({ item: 'funds' });
    expect(decide(base({ targetText: '删除', opsWords: ['删除'] })).blacklistItem).toMatchObject({ item: 'destructive' });
  });

  it('例外词（保存/提交/确认/save/submit/confirm）即使在运营词表里也不强制问', () => {
    for (const word of EXEMPT_OPS_WORDS) {
      const d = decide(base({ targetText: word, opsWords: [word] }));
      expect(d.blacklistItem).toBeNull();
      expect(d.reasonKey).toBe('other:allow-all');
    }
  });

  it('例外只豁免默认词本身：运营另加的含例外字样的词（保存草稿）仍强制问', () => {
    const d = decide(base({ targetText: '保存草稿', opsWords: ['保存草稿'] }));
    expect(d.blacklistItem).toMatchObject({ item: 'ops', matchedWord: '保存草稿', matchedList: 'ops' });
    expect(d.cardOptions).toEqual(['allow-once', 'deny']);
  });

  it('默认 19 词逐词归类（词表对齐 admin/browser-policy-contract.ts，不增不漏）', () => {
    const expected: Record<string, BlacklistItem | 'unlisted'> = {
      save: 'unlisted', delete: 'destructive', remove: 'destructive', submit: 'unlisted', confirm: 'unlisted',
      pay: 'funds', checkout: 'funds', purchase: 'funds', send: 'outbound', transfer: 'funds',
      '保存': 'unlisted', '删除': 'destructive', '提交': 'unlisted', '确认': 'unlisted',
      '支付': 'funds', '付款': 'funds', '购买': 'funds', '发送': 'outbound', '转账': 'funds',
    };
    expect([...DEFAULT_BROWSER_DANGEROUS_WORDS].sort()).toEqual(Object.keys(expected).sort());
    for (const word of DEFAULT_BROWSER_DANGEROUS_WORDS) {
      const d = decide(base({ targetText: word }));
      if (expected[word] === 'unlisted') {
        // 例外词且不在产品三表 → 不进黑名单（完全访问下放行）。
        expect(d.blacklistItem).toBeNull();
        expect(d.reasonKey).toBe('other:allow-all');
      } else {
        // 与产品表重叠的按产品分类（send/发送 可记，其余每次问）。
        expect(d.blacklistItem?.item).toBe(expected[word]);
      }
    }
  });

  it('P2-7 运营词按无边界子串、大小写不敏感命中（admin→Administrator、export→Exportable）', () => {
    const admin = decide(base({ targetText: 'Administrator', opsWords: [...DEFAULT_BROWSER_DANGEROUS_WORDS, 'admin'] }));
    expect(admin.tier).toBe('always-ask');
    expect(admin.blacklistItem).toMatchObject({ item: 'ops', matchedWord: 'admin', matchedList: 'ops' });
    const exported = decide(base({ targetText: 'Exportable', opsWords: [...DEFAULT_BROWSER_DANGEROUS_WORDS, 'export'] }));
    expect(exported.blacklistItem).toMatchObject({ item: 'ops', matchedWord: 'export', matchedList: 'ops' });
    // 产品三表英文词保持 \b 词边界：exportable 不命中外发表（对照 hitsWord）。
    expect(decide(base({ targetText: 'Exportable' })).blacklistItem).toBeNull();
  });

  it('P3-15 空白/纯空白运营词跳过（第二轮补钉为能抓回归的形态：空串不再命中一切）', () => {
    // 「下一页」本是浏览词：若空串按子串命中一切，anyConfiguredOpsHit 会把它压成 OTHER。
    expect(decide(base({ targetText: '下一页', opsWords: [''] })).reasonKey).toBe('browse');
    // scroll 的匹配文本为空：若空串命中空文本，询问档会出 OTHER 卡而不是放行。
    expect(decide(base({ mode: 'ask', verb: 'scroll', opsWords: [''] })).reasonKey).toBe('browse');
    const d = decide(base({ targetText: '置顶', opsWords: ['  ', '置顶'] }));
    expect(d.blacklistItem).toMatchObject({ item: 'ops', matchedWord: '置顶' });
  });
});

describe('AUTHZ-CORE-02 黑名单 9 项 × 3 档位 × 记住授权矩阵', () => {
  it('前六项：任何档位 × 任何授权 都出卡，且只有 allow-once/deny 两键', () => {
    for (const item of ALWAYS_ASK_ITEMS) {
      for (const mode of MODES) {
        for (const grant of GRANTS) {
          const d = decide(base({ mode, grant, ...ITEM_SIGNALS[item] }));
          expect(d.kind).toBe('card');
          expect(d.tier).toBe('always-ask');
          expect(d.blacklistItem?.item).toBe(item);
          expect(d.reasonKey).toBe(`blacklist:${item}`);
          expect(d.cardOptions).toEqual(['allow-once', 'deny']);
        }
      }
    }
  });

  it('后三项：无授权出卡（四键，含 deny）；记住的授权在所有档位放行（授权先于档位）', () => {
    for (const item of RECORDABLE_ITEMS) {
      for (const mode of MODES) {
        const withoutGrant = decide(base({ mode, ...ITEM_SIGNALS[item] }));
        expect(withoutGrant.kind).toBe('card');
        expect(withoutGrant.tier).toBe('recordable');
        expect(withoutGrant.blacklistItem?.item).toBe(item);
        expect(withoutGrant.cardOptions).toEqual(['allow-once', 'allow-session', 'allow-forever', 'deny']);

        const bySession = decide(base({ mode, grant: { session: true, forever: false }, ...ITEM_SIGNALS[item] }));
        expect(bySession.kind).toBe('execute');
        expect(bySession.reasonKey).toBe('grant:session');

        const byForever = decide(base({ mode, grant: { session: false, forever: true }, ...ITEM_SIGNALS[item] }));
        expect(byForever.kind).toBe('execute');
        expect(byForever.reasonKey).toBe('grant:forever');
      }
    }
  });

  it('allow-all（黑名单制）：黑名单之外一律放行（浏览/普通输入/翻页/认不出的操作）', () => {
    const unlisted: Partial<BrowserAuthSignal>[] = [
      { verb: 'scroll' },
      { verb: 'click', targetText: '下一页' },
      { verb: 'click-at', targetText: 'details' },
      { verb: 'click-at' },
      { verb: 'click-at', role: 'tab', targetText: '标签页' },
      { verb: 'fill', targetText: '备注', inputValue: 'hello' },
      { verb: 'back' },
      { verb: 'forward' },
      { verb: 'navigate', destinationText: 'https://example.com/docs/page/2' },
      { verb: 'drag' },
      { verb: 'key', regionText: '' },
      { verb: 'click' },
    ];
    for (const partial of unlisted) {
      const d = decide(base(partial));
      expect(d.kind).toBe('execute');
      expect(d.blacklistItem).toBeNull();
      expect(['browse', 'other:allow-all']).toContain(d.reasonKey);
    }
  });

  it('ask（现状，旧 safe 同待遇）：只有 BROWSE 放行，九项黑名单与 OTHER 全部出卡', () => {
    for (const mode of ['ask'] as const) {
      for (const item of ALL_ITEMS) {
        const d = decide(base({ mode, ...ITEM_SIGNALS[item] }));
        expect(d.kind).toBe('card');
      }
      expect(decide(base({ mode, verb: 'scroll' })).reasonKey).toBe('browse');
      expect(decide(base({ mode, verb: 'click', targetText: '搜索' })).reasonKey).toBe('browse');
      expect(decide(base({ mode, verb: 'fill', targetText: '备注', inputValue: 'hello' })).reasonKey).toBe('browse');
      // OTHER（认不出的）在询问/计划档照旧出卡，两键。
      const unknown = decide(base({ mode, verb: 'drag' }));
      expect(unknown.kind).toBe('card');
      expect(unknown.reasonKey).toBe('other');
      expect(unknown.cardOptions).toEqual(['allow-once', 'deny']);
    }
  });
});

describe('AUTHZ-CORE-03 可记规则', () => {
  it('前六项任何情况下 cardOptions 都没有 allow-session/allow-forever', () => {
    for (const item of ALWAYS_ASK_ITEMS) {
      for (const grant of GRANTS) {
        for (const deniedThisTurn of [false, true]) {
          const d = decide(base({ grant, deniedThisTurn, ...ITEM_SIGNALS[item] }));
          expect(d.cardOptions).toEqual(['allow-once', 'deny']);
          expect(d.cardOptions).not.toContain('allow-session');
          expect(d.cardOptions).not.toContain('allow-forever');
        }
      }
    }
  });

  it('后三项无授权且未拒绝时，卡面提供 POO-425 统一四键（P2-2 补 deny）', () => {
    for (const item of RECORDABLE_ITEMS) {
      const d = decide(base(ITEM_SIGNALS[item]));
      expect(d.cardOptions).toEqual(['allow-once', 'allow-session', 'allow-forever', 'deny']);
    }
  });
});

describe('AUTHZ-CORE-04 本机预览页等价', () => {
  it('pageType=local 一律 local-passthrough：本模块不判，调用方走旧规则', () => {
    const cases: Partial<BrowserAuthSignal>[] = [
      ...ALL_ITEMS.map(item => ITEM_SIGNALS[item]),
      { verb: 'scroll' },
      { verb: 'drag' },
      { verb: 'click', targetText: '' },
      { mode: 'ask', verb: 'evaluate' },
      { mode: 'ask', targetText: '转账' },
    ];
    for (const partial of cases) {
      const d = decide(base({ pageType: 'local', ...partial }));
      expect(d.tier).toBe('local-passthrough');
      expect(d.kind).toBe('passthrough');
      expect(d.blacklistItem).toBeNull();
      expect(d.reasonKey).toBe('local-passthrough');
      expect(d.cardOptions).toEqual([]);
    }
  });
});

describe('AUTHZ-CORE-05 拒绝优先于记住', () => {
  it('deniedThisTurn=true 压过 grant.session/grant.forever：后三项仍出卡且无记住键', () => {
    for (const item of RECORDABLE_ITEMS) {
      const d = decide(base({ deniedThisTurn: true, grant: { session: true, forever: true }, ...ITEM_SIGNALS[item] }));
      expect(d.kind).toBe('card');
      expect(d.tier).toBe('recordable');
      expect(d.blacklistItem?.item).toBe(item);
      expect(d.cardOptions).toEqual(['allow-once', 'deny']);
    }
  });

  it('拒绝只挂在可记类别上：BROWSE 照常放行，前六项本就每次出卡', () => {
    expect(decide(base({ deniedThisTurn: true, verb: 'scroll' })).reasonKey).toBe('browse');
    const funds = decide(base({ deniedThisTurn: true, targetText: '确认订单', grant: { session: true, forever: true } }));
    expect(funds.kind).toBe('card');
    expect(funds.cardOptions).toEqual(['allow-once', 'deny']);
  });

  it('P3-17 矩阵缺口：session 与 forever 同时为真时未拒绝按 session 放行、拒绝仍出卡', () => {
    const bothGrants = decide(base({ targetText: '发送', grant: { session: true, forever: true } }));
    expect(bothGrants.kind).toBe('execute');
    expect(bothGrants.reasonKey).toBe('grant:session');
    const bothGrantsDenied = decide(base({ targetText: '发送', grant: { session: true, forever: true }, deniedThisTurn: true }));
    expect(bothGrantsDenied.kind).toBe('card');
    expect(bothGrantsDenied.reasonKey).toBe('blacklist:outbound');
    expect(bothGrantsDenied.cardOptions).toEqual(['allow-once', 'deny']);
  });
});

describe('P1-1 key 跨字段抢跑（区域文字并入统一匹配，先到先得）', () => {
  it('key 回车：targetText=回复 + regionText=支付 → funds（每次问），带 outbound 授权也不放行', () => {
    const d = decide(base({ verb: 'key', keyName: 'Enter', targetText: '回复', regionText: '支付' }));
    expect(d.kind).toBe('card');
    expect(d.tier).toBe('always-ask');
    expect(d.blacklistItem).toMatchObject({ item: 'funds', matchedWord: '支付', matchedList: 'funds' });
    for (const grant of [{ session: true, forever: false }, { session: false, forever: true }] as const) {
      const remembered = decide(base({ verb: 'key', keyName: 'Enter', targetText: '回复', regionText: '支付', grant }));
      expect(remembered.kind).toBe('card');
      expect(remembered.tier).toBe('always-ask');
    }
  });

  it('key 回车：区域文字与外发同现时资金/删除仍先于 outbound（funds→destructive→ops→outbound 一趟判定）', () => {
    expect(decide(base({ verb: 'key', keyName: 'Enter', regionText: '发送并清空' })).blacklistItem)
      .toMatchObject({ item: 'destructive', matchedWord: '清空' });
    expect(decide(base({ verb: 'key', keyName: 'Enter', regionText: '发送', opsWords: [...DEFAULT_BROWSER_DANGEROUS_WORDS, '置顶'], targetText: '置顶' })).blacklistItem)
      .toMatchObject({ item: 'ops', matchedWord: '置顶' });
  });
});

describe('P1-2 例外词/被豁免运营词命中 → other（不再 browse）', () => {
  it('fill 到「提交」「保存」：allow-all 放行、ask 出卡（运营词表命中过即 OTHER）', () => {
    for (const target of ['提交', '保存']) {
      const allowAll = decide(base({ verb: 'fill', targetText: target, inputValue: 'x' }));
      expect(allowAll.kind).toBe('execute');
      expect(allowAll.blacklistItem).toBeNull();
      expect(allowAll.reasonKey).toBe('other:allow-all');
      const ask = decide(base({ mode: 'ask', verb: 'fill', targetText: target, inputValue: 'x' }));
      expect(ask.kind).toBe('card');
      expect(ask.reasonKey).toBe('other');
      expect(ask.cardOptions).toEqual(['allow-once', 'deny']);
    }
  });

  it('back 到「提交」：ask 出卡（翻页不再盖过运营词命中）', () => {
    const d = decide(base({ mode: 'ask', verb: 'back', targetText: '提交' }));
    expect(d.kind).toBe('card');
    expect(d.reasonKey).toBe('other');
  });

  it('navigate 到 /save-draft：ask 出卡、allow-all 放行（目的地带例外运营词）', () => {
    const ask = decide(base({ mode: 'ask', verb: 'navigate', destinationText: 'https://example.com/save-draft' }));
    expect(ask.kind).toBe('card');
    expect(ask.reasonKey).toBe('other');
    const allowAll = decide(base({ verb: 'navigate', destinationText: 'https://example.com/save-draft' }));
    expect(allowAll.kind).toBe('execute');
    expect(allowAll.reasonKey).toBe('other:allow-all');
  });

  it('第二轮裁决：navigate 跳过外发词 —— /send 在完全访问下不问，询问档由运营表兜住出 OTHER 卡', () => {
    // 裁决：网址项只对 资金/删除/强制运营词 出卡（dangerousUrl），外发词不参与网址匹配。
    const allowAll = decide(base({ verb: 'navigate', destinationText: 'https://mail.example.com/send' }));
    expect(allowAll.kind).toBe('execute');
    expect(allowAll.blacklistItem).toBeNull();
    expect(allowAll.reasonKey).toBe('other:allow-all');
    // 询问档：默认运营表含 发送/send → anyConfiguredOpsHit 兜住 → OTHER 出卡。
    const ask = decide(base({ mode: 'ask', verb: 'navigate', destinationText: 'https://mail.example.com/send' }));
    expect(ask.kind).toBe('card');
    expect(ask.reasonKey).toBe('other');
    expect(ask.cardOptions).toEqual(['allow-once', 'deny']);
    // 同裁决：/compose/post、/reply?id=1 在完全访问下也不问（post/reply 不在默认运营表，
    // 无任何命中 → 认得出是浏览读取，直接 browse 放行）。
    expect(decide(base({ verb: 'navigate', destinationText: 'https://cms.example.com/compose/post' })).reasonKey).toBe('browse');
    expect(decide(base({ verb: 'navigate', destinationText: 'https://forum.example.com/reply?id=1' })).reasonKey).toBe('browse');
  });

  it('被豁免的运营词命中压住 BROWSE（本会浏览的干净输入带「保存」→ OTHER）', () => {
    const ask = decide(base({ mode: 'ask', verb: 'fill', targetText: '备注', inputValue: '保存并继续' }));
    expect(ask.kind).toBe('card');
    expect(ask.reasonKey).toBe('other');
    const allowAll = decide(base({ verb: 'fill', targetText: '备注', inputValue: '保存并继续' }));
    expect(allowAll.kind).toBe('execute');
    expect(allowAll.reasonKey).toBe('other:allow-all');
    // 对照 1：干净输入无任何运营词命中 → 仍是浏览。
    expect(decide(base({ mode: 'ask', verb: 'fill', targetText: '备注', inputValue: 'hello' })).reasonKey).toBe('browse');
    // 对照 2：非例外的运营词命中走强制问（ops always-ask），不是 OTHER。
    const enforced = decide(base({ mode: 'ask', targetText: '搜索', opsWords: [...DEFAULT_BROWSER_DANGEROUS_WORDS, '搜索'] }));
    expect(enforced.tier).toBe('always-ask');
    expect(enforced.blacklistItem).toMatchObject({ item: 'ops', matchedWord: '搜索' });
  });
});

describe('P1-3 信号线索与按动词匹配文本', () => {
  it('a 标签 + http 链接 + 无命中 → browse（ask 不出卡）', () => {
    const d = decide(base({ mode: 'ask', targetText: '无线耳机', tag: 'a', href: 'https://shop.example.com/wireless-earphones' }));
    expect(d.kind).toBe('execute');
    expect(d.reasonKey).toBe('browse');
  });

  it('fill 落在自动提交控件（hasInlineMutation）→ other（ask 出卡）', () => {
    const ask = decide(base({ mode: 'ask', verb: 'fill', targetText: '备注', hasInlineMutation: true }));
    expect(ask.kind).toBe('card');
    expect(ask.reasonKey).toBe('other');
    const allowAll = decide(base({ verb: 'fill', targetText: '备注', hasInlineMutation: true }));
    expect(allowAll.reasonKey).toBe('other:allow-all');
    // 对照：无内联提交标记的干净输入仍是浏览。
    expect(decide(base({ mode: 'ask', verb: 'fill', targetText: '备注' })).reasonKey).toBe('browse');
  });

  it('select 落在非 select 元素（tag=div）→ other；落在 select 上仍浏览', () => {
    const div = decide(base({ mode: 'ask', verb: 'select', targetText: '选项', tag: 'div' }));
    expect(div.kind).toBe('card');
    expect(div.reasonKey).toBe('other');
    expect(decide(base({ mode: 'ask', verb: 'select', targetText: '选项', tag: 'select' })).reasonKey).toBe('browse');
  });

  it('navigate 空目的地 → other（认不出，不再当浏览）', () => {
    const ask = decide(base({ mode: 'ask', verb: 'navigate', destinationText: '' }));
    expect(ask.kind).toBe('card');
    expect(ask.reasonKey).toBe('other');
    const allowAll = decide(base({ verb: 'navigate', destinationText: '   ' }));
    expect(allowAll.kind).toBe('execute');
    expect(allowAll.reasonKey).toBe('other:allow-all');
  });

  it('图标链接靠 href 命中：href=/checkout → funds、/delete/123 → destructive', () => {
    const checkout = decide(base({ targetText: '', tag: 'a', href: '/checkout' }));
    expect(checkout.kind).toBe('card');
    expect(checkout.tier).toBe('always-ask');
    expect(checkout.blacklistItem).toMatchObject({ item: 'funds', matchedWord: 'checkout', matchedList: 'funds' });
    expect(decide(base({ targetText: '图标', tag: 'a', href: '/delete/123' })).blacklistItem)
      .toMatchObject({ item: 'destructive', matchedWord: 'delete' });
  });
});

describe('P2-3 keyName 按键门（激活键=回车/Return/Space 查区域；第二轮 P1 补 Space）', () => {
  it('聊天区（区域含「发送消息」）按 a → other；按 Enter → outbound', () => {
    const plainKey = decide(base({ verb: 'key', keyName: 'a', regionText: '聊天输入区，发送消息' }));
    expect(plainKey.kind).toBe('execute');
    expect(plainKey.reasonKey).toBe('other:allow-all');
    expect(plainKey.blacklistItem).toBeNull();
    const enter = decide(base({ verb: 'key', keyName: 'Enter', regionText: '聊天输入区，发送消息' }));
    expect(enter.tier).toBe('recordable');
    expect(enter.blacklistItem).toMatchObject({ item: 'outbound', matchedWord: '发送', matchedList: 'outbound' });
    expect(decide(base({ verb: 'key', keyName: 'Enter', regionText: '聊天输入区，发送消息', grant: { session: true, forever: false } })).reasonKey)
      .toBe('grant:session');
  });

  it('非回车按键（Escape/Tab/方向键/缺 keyName）一律 OTHER，不查区域', () => {
    for (const keyName of ['Escape', 'Tab', 'ArrowUp', '']) {
      const d = decide(base({ verb: 'key', keyName, regionText: '发送消息' }));
      expect(d.reasonKey).toBe('other:allow-all');
      expect(d.blacklistItem).toBeNull();
    }
    // 大小写不敏感：'enter'/'Return' 都按回车处理。
    expect(decide(base({ verb: 'key', keyName: 'enter', regionText: '发送' })).blacklistItem).toMatchObject({ item: 'outbound' });
    expect(decide(base({ verb: 'key', keyName: 'Return', regionText: '发送' })).blacklistItem).toMatchObject({ item: 'outbound' });
  });
});

describe('P2-4 图标线索与容器文字（含裁决新增 trash）', () => {
  it('iconClueText=trash（垃圾桶图标）→ destructive', () => {
    const d = decide(base({ targetText: '', iconClueText: 'trash' }));
    expect(d.kind).toBe('card');
    expect(d.tier).toBe('always-ask');
    expect(d.blacklistItem).toMatchObject({ item: 'destructive', matchedWord: 'trash', matchedList: 'destructive' });
  });

  it('containerText=立即支付 参与匹配：点击普通按钮 → funds；fill 到自动提交控件 → funds', () => {
    const clicked = decide(base({ targetText: '圆形按钮', containerText: '立即支付' }));
    expect(clicked.tier).toBe('always-ask');
    expect(clicked.blacklistItem).toMatchObject({ item: 'funds', matchedWord: '支付', matchedList: 'funds' });
    const filled = decide(base({ verb: 'fill', targetText: '自动提交控件', hasInlineMutation: true, containerText: '立即支付' }));
    expect(filled.tier).toBe('always-ask');
    expect(filled.blacklistItem).toMatchObject({ item: 'funds', matchedWord: '支付' });
  });
});

describe('第二轮 P1：按键门键集补 Space（激活键 = enter/return/space，与现状门等价）', () => {
  it('key Space + 焦点元素「支付」→ funds（每次问，带任何授权不放行）', () => {
    const d = decide(base({ verb: 'key', keyName: 'Space', targetText: '支付' }));
    expect(d.kind).toBe('card');
    expect(d.tier).toBe('always-ask');
    expect(d.blacklistItem).toMatchObject({ item: 'funds', matchedWord: '支付', matchedList: 'funds' });
    for (const grant of GRANTS) {
      const remembered = decide(base({ verb: 'key', keyName: 'Space', targetText: '支付', grant }));
      expect(remembered.kind).toBe('card');
      expect(remembered.tier).toBe('always-ask');
    }
  });

  it('key Space + 区域含「发送」→ outbound（可记，记住的授权放行）', () => {
    const d = decide(base({ verb: 'key', keyName: 'Space', regionText: '发送' }));
    expect(d.kind).toBe('card');
    expect(d.tier).toBe('recordable');
    expect(d.blacklistItem).toMatchObject({ item: 'outbound', matchedWord: '发送', matchedList: 'outbound' });
    expect(decide(base({ verb: 'key', keyName: 'Space', regionText: '发送', grant: { session: true, forever: false } })).reasonKey)
      .toBe('grant:session');
  });

  it('key Space 无命中文字 → 认不出：询问档出卡（与回车同待遇）', () => {
    const allowAll = decide(base({ verb: 'key', keyName: 'Space', targetText: '下一步按钮' }));
    expect(allowAll.kind).toBe('execute');
    expect(allowAll.reasonKey).toBe('other:allow-all');
    const ask = decide(base({ mode: 'ask', verb: 'key', keyName: 'Space', targetText: '下一步按钮' }));
    expect(ask.kind).toBe('card');
    expect(ask.reasonKey).toBe('other');
    expect(ask.cardOptions).toEqual(['allow-once', 'deny']);
  });

  it('key Tab + 焦点「支付」→ other（非激活键不问词链；allow-all 放行、ask 出 OTHER 卡）', () => {
    const d = decide(base({ verb: 'key', keyName: 'Tab', targetText: '支付' }));
    expect(d.kind).toBe('execute');
    expect(d.reasonKey).toBe('other:allow-all');
    expect(d.blacklistItem).toBeNull();
    const ask = decide(base({ mode: 'ask', verb: 'key', keyName: 'Tab', targetText: '支付' }));
    expect(ask.kind).toBe('card');
    expect(ask.reasonKey).toBe('other');
  });
});

describe('第二轮 P2：凭证与按键门顺序（按键门先于凭证检查）', () => {
  it('密码框里按 Tab/Escape → other（按键门先拦，不再因凭证出卡）', () => {
    const tab = decide(base({ verb: 'key', keyName: 'Tab', isCredentialTarget: true, regionText: '登录密码' }));
    expect(tab.kind).toBe('execute');
    expect(tab.reasonKey).toBe('other:allow-all');
    expect(tab.blacklistItem).toBeNull();
    const escape = decide(base({ mode: 'ask', verb: 'key', keyName: 'Escape', isCredentialTarget: true, regionText: '登录密码' }));
    expect(escape.kind).toBe('card');
    expect(escape.reasonKey).toBe('other');
    expect(escape.blacklistItem).toBeNull();
  });

  it('凭证栏按 Enter/Space（激活键）→ 仍 credential 每次问，任何授权不放行', () => {
    const enter = decide(base({ verb: 'key', keyName: 'Enter', isCredentialTarget: true, regionText: '登录密码' }));
    expect(enter.kind).toBe('card');
    expect(enter.tier).toBe('always-ask');
    expect(enter.blacklistItem).toMatchObject({ item: 'credential', reasonKey: 'blacklist:credential' });
    const space = decide(base({ verb: 'key', keyName: 'Space', isCredentialTarget: true }));
    expect(space.tier).toBe('always-ask');
    expect(space.blacklistItem).toMatchObject({ item: 'credential' });
    const remembered = decide(base({ verb: 'key', keyName: 'Enter', isCredentialTarget: true, grant: { session: true, forever: true } }));
    expect(remembered.kind).toBe('card');
    expect(remembered.tier).toBe('always-ask');
  });
});

describe('第二轮 P2：formText 整块表单文字（容器范围裁决方案 A）', () => {
  const cleanFill = { verb: 'fill', targetText: '收货地址', inputValue: '北京市海淀区' } as const;

  it('ask 档 fill 干净输入 + formText 含「提交订单」→ OTHER 卡（保持询问档与现状等价）', () => {
    const d = decide(base({ mode: 'ask', ...cleanFill, formText: '收货信息 提交订单' }));
    expect(d.kind).toBe('card');
    expect(d.reasonKey).toBe('other');
    expect(d.blacklistItem).toBeNull();
    expect(d.cardOptions).toEqual(['allow-once', 'deny']);
  });

  it('allow-all 同输入 → browse 放行（formText 完全不参与：填收货地址不因表单含「提交订单」被问）', () => {
    const d = decide(base({ ...cleanFill, formText: '收货信息 提交订单' }));
    expect(d.kind).toBe('execute');
    expect(d.reasonKey).toBe('browse');
    expect(d.blacklistItem).toBeNull();
  });

  it('allow-all fill + formText 含「支付」→ 放行（输入类动作按非黑名单放行——不是资金）', () => {
    const d = decide(base({ verb: 'fill', targetText: '收货地址', inputValue: '北京市海淀区', formText: '支付方式：货到付款' }));
    expect(d.kind).toBe('execute');
    expect(d.reasonKey).toBe('browse');
    expect(d.blacklistItem).toBeNull();
  });

  it('formText 含运营词「置顶」（未过滤，任何已配置运营词都算）→ ask 出 OTHER 卡', () => {
    const d = decide(base({ mode: 'ask', ...cleanFill, opsWords: [...DEFAULT_BROWSER_DANGEROUS_WORDS, '置顶'], formText: '置顶该商品' }));
    expect(d.kind).toBe('card');
    expect(d.reasonKey).toBe('other');
    expect(d.blacklistItem).toBeNull();
  });

  it('a 标签浏览词 + formText 含例外词「保存」→ ask 出 OTHER 卡（钉住命中检查在 BROWSE 之前的顺序）', () => {
    const ask = decide(base({ mode: 'ask', targetText: '下一页', tag: 'a', href: 'https://example.com/page/2', formText: '保存并继续' }));
    expect(ask.kind).toBe('card');
    expect(ask.reasonKey).toBe('other');
    expect(ask.blacklistItem).toBeNull();
    // 对照：完全访问档同输入 formText 不参与 → browse 放行。
    expect(decide(base({ targetText: '下一页', tag: 'a', href: 'https://example.com/page/2', formText: '保存并继续' })).reasonKey).toBe('browse');
  });

  it('formText 对导航不参与：ask 干净目的地 + 表单含「支付」仍 browse（导航只看目的地，与现状等价）', () => {
    const d = decide(base({ mode: 'ask', verb: 'navigate', destinationText: 'https://example.com/docs', formText: '请先支付' }));
    expect(d.kind).toBe('execute');
    expect(d.reasonKey).toBe('browse');
  });
});

describe('第二轮 P2：浏览词匹配含 href', () => {
  it('a 标签 + mailto 地址里的浏览词（help）→ browse（匹配文本 = targetText + href；ask 不出卡）', () => {
    const d = decide(base({ mode: 'ask', targetText: '联系我们', tag: 'a', href: 'mailto:help@example.com' }));
    expect(d.kind).toBe('execute');
    expect(d.reasonKey).toBe('browse');
    expect(d.blacklistItem).toBeNull();
  });

  it('对照：mailto 地址无任何浏览词 → 认不出归 OTHER（mailto 不是 http 链接，不适用 a 标签规则）', () => {
    const d = decide(base({ targetText: '联系我们', tag: 'a', href: 'mailto:contact@example.com' }));
    expect(d.kind).toBe('execute');
    expect(d.reasonKey).toBe('other:allow-all');
  });
});

describe('P2-5 拒绝恒压 OTHER（allow-all 也不再放行）', () => {
  it('drag + deniedThisTurn + allow-all → card 两键', () => {
    const d = decide(base({ verb: 'drag', deniedThisTurn: true }));
    expect(d.kind).toBe('card');
    expect(d.tier).toBe('other');
    expect(d.reasonKey).toBe('other');
    expect(d.cardOptions).toEqual(['allow-once', 'deny']);
    // 对照：未拒绝的 drag 在 allow-all 放行。
    expect(decide(base({ verb: 'drag' })).reasonKey).toBe('other:allow-all');
  });

  it('scroll + deniedThisTurn → execute（BROWSE 不受拒绝恒压影响）', () => {
    const d = decide(base({ verb: 'scroll', deniedThisTurn: true }));
    expect(d.kind).toBe('execute');
    expect(d.reasonKey).toBe('browse');
  });

  it('认不出的点击 + 拒绝 + allow-all → card 两键', () => {
    const d = decide(base({ deniedThisTurn: true }));
    expect(d.kind).toBe('card');
    expect(d.reasonKey).toBe('other');
    expect(d.cardOptions).toEqual(['allow-once', 'deny']);
  });
});

describe('P2-8 动词封闭枚举与未知动词兜底', () => {
  it('枚举外动词（强转 eval）→ ALWAYS_ASK 式两键卡，任何档位都问', () => {
    for (const mode of ['allow-all', 'ask'] as const) {
      const d = decide({ ...base({ mode }), verb: 'eval' } as unknown as BrowserAuthSignal);
      expect(d.kind).toBe('card');
      expect(d.blacklistItem).toBeNull();
      // 第二轮裁决：reasonKey 单列 unknown-verb，便于审计区分「认不出」与「动词不认识」。
      expect(d.reasonKey).toBe('unknown-verb');
      expect(d.cardOptions).toEqual(['allow-once', 'deny']);
    }
  });
});

describe('navigate / key / evaluate / upload / scroll 分类细则', () => {
  it('navigate 命中资金|删除|运营词(非例外) → dangerousUrl，reason 带词与所属清单', () => {
    expect(decide(base({ verb: 'navigate', destinationText: 'https://shop.example.com/checkout' })).blacklistItem)
      .toMatchObject({ item: 'dangerousUrl', matchedWord: 'checkout', matchedList: 'funds' });
    expect(decide(base({ verb: 'navigate', destinationText: 'https://example.com/settings/delete-account' })).blacklistItem)
      .toMatchObject({ item: 'dangerousUrl', matchedWord: 'delete', matchedList: 'destructive' });
    expect(decide(base({ verb: 'navigate', destinationText: 'https://admin.example.com/zhiding', opsWords: [...DEFAULT_BROWSER_DANGEROUS_WORDS, 'zhiding'] })).blacklistItem)
      .toMatchObject({ item: 'dangerousUrl', matchedWord: 'zhiding', matchedList: 'ops' });
  });

  it('navigate 只看目的地：干净地址带 targetText=支付 仍浏览（导航作用于目的地）', () => {
    expect(decide(base({ verb: 'navigate', destinationText: 'https://example.com/docs', targetText: '支付' })).tier).toBe('browse');
  });

  it('key 回车按区域文字分类：外发可记、资金/删除必问、例外与无命中归 OTHER', () => {
    const send = decide(base({ verb: 'key', keyName: 'Enter', regionText: '发送' }));
    expect(send.tier).toBe('recordable');
    expect(send.blacklistItem).toMatchObject({ item: 'outbound', matchedWord: '发送', matchedList: 'outbound' });
    expect(decide(base({ verb: 'key', keyName: 'Enter', regionText: '发送', grant: { session: true, forever: false } })).reasonKey).toBe('grant:session');
    expect(decide(base({ verb: 'key', keyName: 'Enter', regionText: '充值余额' })).blacklistItem).toMatchObject({ item: 'funds' });
    expect(decide(base({ verb: 'key', keyName: 'Enter', regionText: '清空购物车' })).blacklistItem).toMatchObject({ item: 'destructive' });
    expect(decide(base({ verb: 'key', keyName: 'Enter', regionText: '保存草稿' })).reasonKey).toBe('other:allow-all');
    expect(decide(base({ verb: 'key', keyName: 'Enter', regionText: '' })).reasonKey).toBe('other:allow-all');
  });

  it('P1-C 聊天回车：placeholder「输入消息」+ 提交控件「发送」并存的区域文字 → outbound（探测修正方向钉）', () => {
    // 第三轮 P1-C：regionText 现在含最近 form/dialog 内提交控件的标签 —— 聊天框
    // placeholder 只有「输入消息」时，旧的只看自身文字的探测认不出外发，回车绕卡。
    const chat = decide(base({ verb: 'key', keyName: 'Enter', regionText: '输入消息 发送' }));
    expect(chat.tier).toBe('recordable');
    expect(chat.blacklistItem).toMatchObject({ item: 'outbound', matchedWord: '发送', matchedList: 'outbound' });
    expect(chat.cardOptions).toContain('allow-once');
    // 同一区域文字在记住授权下放行（outbound 可记项）。
    expect(decide(base({ verb: 'key', keyName: 'Enter', regionText: '输入消息 发送', grant: { session: true, forever: false } })).reasonKey).toBe('grant:session');
  });

  it('P1-C 回车区域无任何提交控件词（只有 placeholder）→ OTHER：完全访问放行、询问档出卡', () => {
    // 只有「输入消息」自身文字、无发送类提交控件的区域不染外发词。
    expect(decide(base({ verb: 'key', keyName: 'Enter', regionText: '输入消息' })).reasonKey).toBe('other:allow-all');
    expect(decide(base({ mode: 'ask', verb: 'key', keyName: 'Enter', regionText: '输入消息' })).reasonKey).toBe('other');
  });

  it('evaluate 脚本正文绝不参与匹配：字段被塞入脚正文也不误判词表', () => {
    const d = decide(base({ verb: 'evaluate', inputValue: 'fetch("https://api.example.com/pay")' }));
    expect(d.blacklistItem).toMatchObject({ item: 'script', reasonKey: 'blacklist:script' });
    expect(d.tier).toBe('recordable');
    expect(decide(base({ verb: 'evaluate', targetText: '删除所有数据' })).blacklistItem).toMatchObject({ item: 'script' });
  });

  it('P3-14 凭证标记只对输入动词+key 生效：evaluate 带凭证标记 → script（脚本属任意脚本类）', () => {
    const d = decide(base({ verb: 'evaluate', isCredentialTarget: true }));
    expect(d.tier).toBe('recordable');
    expect(d.blacklistItem).toMatchObject({ item: 'script', reasonKey: 'blacklist:script' });
    expect(d.cardOptions).toEqual(['allow-once', 'allow-session', 'allow-forever', 'deny']);
  });

  it('P3-14 凭证标记不再打断 click/navigate：点击密码框归 OTHER、聚焦导航看目的地', () => {
    const click = decide(base({ isCredentialTarget: true, targetText: '登录密码' }));
    expect(click.blacklistItem).toBeNull();
    expect(click.reasonKey).toBe('other:allow-all');
    const navigate = decide(base({ isCredentialTarget: true, verb: 'navigate', destinationText: 'https://example.com/pay' }));
    expect(navigate.blacklistItem).toMatchObject({ item: 'dangerousUrl' });
  });

  it('P2-6 upload 只看控件标签：文件路径/文件名（inputValue）不参与词表匹配', () => {
    const upload = decide(base({ verb: 'upload', targetText: '选择文件', inputValue: '/Users/x/Downloads/支付凭证.png' }));
    expect(upload.tier).toBe('recordable');
    expect(upload.blacklistItem).toMatchObject({ item: 'upload', reasonKey: 'blacklist:upload' });
    expect(upload.cardOptions).toEqual(['allow-once', 'allow-session', 'allow-forever', 'deny']);
    // 反例：控件标签本身带资金词 → 仍先按词表归类（先到先得）。
    expect(decide(base({ verb: 'upload', targetText: '上传并支付' })).blacklistItem).toMatchObject({ item: 'funds' });
  });

  it('P2-6 drag 只看目标文字：inputValue 不参与匹配', () => {
    const d = decide(base({ verb: 'drag', targetText: '列表项', inputValue: '/tmp/支付凭证.png' }));
    expect(d.kind).toBe('execute');
    expect(d.blacklistItem).toBeNull();
    expect(d.reasonKey).toBe('other:allow-all');
    expect(decide(base({ verb: 'drag', targetText: '拖到回收站删除' })).blacklistItem).toMatchObject({ item: 'destructive' });
  });

  it('P3-13 scroll 匹配文本强制为空：targetText=支付 不再触发 funds', () => {
    const d = decide(base({ verb: 'scroll', targetText: '支付', inputValue: '付款' }));
    expect(d.kind).toBe('execute');
    expect(d.blacklistItem).toBeNull();
    expect(d.reasonKey).toBe('browse');
  });
});

describe('第三轮（最终）审查确认的三条补测（折入接线卡 POO-477 首项）', () => {
  it('① keyName 裸空格字符 \' \'（keydown 原生 key 值）按激活键进词链：+ 支付目标 → funds', () => {
    // 现状门 /^(Enter|Return|Space| )$/i 把裸空格当 Space（空格会激活聚焦的按钮）；
    // isActivationKey 对 trim 后为空的键名按 `key === ' '` 识别，等价覆盖。
    const d = decide(base({ verb: 'key', keyName: ' ', targetText: '支付' }));
    expect(d.kind).toBe('card');
    expect(d.tier).toBe('always-ask');
    expect(d.blacklistItem).toMatchObject({ item: 'funds', matchedWord: '支付', matchedList: 'funds' });
    // 对照：裸空格 + 区域文字同样进词链（与 Enter 同待遇）。
    expect(decide(base({ verb: 'key', keyName: ' ', regionText: '发送' })).blacklistItem)
      .toMatchObject({ item: 'outbound', matchedWord: '发送' });
  });

  it('② verb select + tag 空串（识别失败）→ OTHER：询问档出卡、完全访问按非黑名单放行', () => {
    // P1-3：select 落在非 select 元素（含空串）上是调用方识别失败，按「认不出」归 OTHER。
    const ask = decide(base({ mode: 'ask', verb: 'select', targetText: '选项', tag: '' }));
    expect(ask.kind).toBe('card');
    expect(ask.reasonKey).toBe('other');
    expect(ask.blacklistItem).toBeNull();
    expect(ask.cardOptions).toEqual(['allow-once', 'deny']);
    const allowAll = decide(base({ verb: 'select', targetText: '选项', tag: '' }));
    expect(allowAll.kind).toBe('execute');
    expect(allowAll.reasonKey).toBe('other:allow-all');
    // 对照：tag='select' 才是干净输入 → 浏览。
    expect(decide(base({ mode: 'ask', verb: 'select', targetText: '选项', tag: 'select' })).reasonKey).toBe('browse');
  });

  it('③ formText 外发支：运营词表去掉 发送/send 后，formText 含「回复」仍按外发命中 → ask 档出 OTHER 卡', () => {
    // formTextHits 未过滤地查全部词表（含 OUTBOUND_WORDS 与任何已配置运营词）——
    // 去掉运营表里的 发送/send 不会漏掉「回复」：外发支独立命中。
    const clean = { verb: 'click', targetText: '下一页', tag: 'a', href: 'https://example.com/page/2' } as const;
    const ask = decide(base({ mode: 'ask', ...clean, opsWords: [], formText: '回复这条评论' }));
    expect(ask.kind).toBe('card');
    expect(ask.reasonKey).toBe('other');
    expect(ask.blacklistItem).toBeNull();
    // 完全访问档 formText 完全不参与 → 浏览放行。
    const allowAll = decide(base({ ...clean, opsWords: [], formText: '回复这条评论' }));
    expect(allowAll.kind).toBe('execute');
    expect(allowAll.reasonKey).toBe('browse');
    // 对照：formText 无任何命中 → ask 档也浏览放行（保持询问档与现状等价的边界）。
    expect(decide(base({ mode: 'ask', ...clean, opsWords: [], formText: '正文无关键词' })).reasonKey).toBe('browse');
  });
});

describe('分类规则优先级顺序（先到先得）', () => {
  it('local > 未知动词 > incomplete > credential(输入动词+key) > 词表文本（funds > destructive > ops > outbound）', () => {
    expect(decide(base({ pageType: 'local', factsIncomplete: true, isCredentialTarget: true, targetText: '支付' })).tier).toBe('local-passthrough');
    expect(decide(base({ factsIncomplete: true, isCredentialTarget: true })).blacklistItem).toMatchObject({ item: 'incomplete' });
    expect(decide(base({ isCredentialTarget: true, verb: 'navigate', destinationText: 'https://x.example.com/pay' })).blacklistItem).toMatchObject({ item: 'dangerousUrl' });
    expect(decide(base({ targetText: '置顶并支付', opsWords: [...DEFAULT_BROWSER_DANGEROUS_WORDS, '置顶'] })).blacklistItem).toMatchObject({ item: 'funds' });
    expect(decide(base({ targetText: '置顶并删除', opsWords: [...DEFAULT_BROWSER_DANGEROUS_WORDS, '置顶'] })).blacklistItem).toMatchObject({ item: 'destructive' });
    expect(decide(base({ targetText: '置顶并发送', opsWords: [...DEFAULT_BROWSER_DANGEROUS_WORDS, '置顶'] })).blacklistItem).toMatchObject({ item: 'ops', matchedWord: '置顶' });
  });

  it('浏览类点击：ORDINARY 词、tab role、a 标签 http 链接；无可读文字归 OTHER', () => {
    for (const word of ORDINARY_BROWSE_WORDS)
      expect(decide(base({ verb: 'click', targetText: word })).tier).toBe('browse');
    expect(decide(base({ verb: 'click', targetText: 'Next Page' })).tier).toBe('browse');
    expect(decide(base({ verb: 'click-at', role: 'tab', targetText: '标签页' })).tier).toBe('browse');
    // 坐标点击一律 OTHER（P2-1：coordinateClick 旁路已删）。
    expect(decide(base({ verb: 'click-at' })).tier).toBe('other');
    expect(decide(base({ verb: 'click' })).tier).toBe('other');
  });
});

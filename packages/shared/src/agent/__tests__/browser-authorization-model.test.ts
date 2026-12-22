/**
 * POO-471 黑名单规则表与判定模型 —— 全组合单测（纯逻辑层）。
 *
 * 场景覆盖：
 *   - AUTHZ-CORE-01 词表逐词正例 + 歧义反例（该进黑名单的各归其类，反例都不进）；
 *   - AUTHZ-CORE-02 黑名单 9 项 × 3 档位 × 记住授权 全组合矩阵；
 *   - AUTHZ-CORE-03 可记规则（前六项永无「始终允许」，后三项有）；
 *   - AUTHZ-CORE-04 本机预览页一律 local-passthrough；
 *   - AUTHZ-CORE-05 本回合拒绝优先于记住的授权；
 *   - spec §6 运营词重叠规则（含默认 19 词逐词归类）与分类规则 1–10 的优先级顺序。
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

const MODES: readonly BrowserAuthSignal['mode'][] = ['allow-all', 'ask', 'safe'];
const GRANTS: { session: boolean; forever: boolean }[] = [
  { session: false, forever: false },
  { session: true, forever: false },
  { session: false, forever: true },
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
  isCredentialTarget: false,
  factsIncomplete: false,
  opsWords: DEFAULT_BROWSER_DANGEROUS_WORDS,
  grant: { session: false, forever: false },
  deniedThisTurn: false,
  ...overrides,
});

describe('AUTHZ-CORE-01 词表逐词', () => {
  it('资金词表逐词正例：隔离文本与混合文本都命中 funds（每次问、不可记）', () => {
    for (const word of FUNDS_WORDS) {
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

  it('删除词表逐词正例：隔离文本与混合文本都命中 destructive（每次问、不可记）', () => {
    for (const word of DESTRUCTIVE_WORDS) {
      const isolated = decide(base({ targetText: word }));
      expect(isolated.tier).toBe('always-ask');
      expect(isolated.blacklistItem?.item).toBe('destructive');
      expect(isolated.blacklistItem?.reasonKey).toBe('blacklist:destructive');
      const mixed = decide(base({ targetText: `请现在帮我${word}一下` }));
      expect(mixed.blacklistItem?.item).toBe('destructive');
    }
  });

  it('发消息与发布词表逐词正例：命中 outbound（可记；长期授权可放行）', () => {
    for (const word of OUTBOUND_WORDS) {
      const isolated = decide(base({ targetText: word }));
      expect(isolated.tier).toBe('recordable');
      expect(isolated.blacklistItem?.item).toBe('outbound');
      expect(isolated.blacklistItem?.reasonKey).toBe('blacklist:outbound');
      expect(isolated.cardOptions).toEqual(['allow-once', 'allow-session', 'allow-forever']);
      const mixed = decide(base({ targetText: `请现在帮我${word}一下` }));
      expect(mixed.blacklistItem?.item).toBe('outbound');
      const remembered = decide(base({ targetText: word, grant: { session: false, forever: true } }));
      expect(remembered.reasonKey).toBe('grant:forever');
    }
  });

  it('英文词大小写不敏感、按 \b 词边界（子串不算命中）', () => {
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

  it('后三项：无授权出卡（三键）；记住的授权在所有档位放行（授权先于档位）', () => {
    for (const item of RECORDABLE_ITEMS) {
      for (const mode of MODES) {
        const withoutGrant = decide(base({ mode, ...ITEM_SIGNALS[item] }));
        expect(withoutGrant.kind).toBe('card');
        expect(withoutGrant.tier).toBe('recordable');
        expect(withoutGrant.blacklistItem?.item).toBe(item);
        expect(withoutGrant.cardOptions).toEqual(['allow-once', 'allow-session', 'allow-forever']);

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
      { verb: 'click-at', coordinateClick: true },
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

  it('ask/safe（现状）：只有 BROWSE 放行，九项黑名单与 OTHER 全部出卡', () => {
    for (const mode of ['ask', 'safe'] as const) {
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

  it('后三项无授权且未拒绝时，卡面提供 allow-once + allow-session + allow-forever', () => {
    for (const item of RECORDABLE_ITEMS) {
      const d = decide(base(ITEM_SIGNALS[item]));
      expect(d.cardOptions).toEqual(['allow-once', 'allow-session', 'allow-forever']);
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
      { mode: 'safe', targetText: '转账' },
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
});

describe('navigate / key / evaluate / upload 分类细则', () => {
  it('navigate 命中资金|删除|运营词(非例外) → dangerousUrl，reason 带词与所属清单', () => {
    expect(decide(base({ verb: 'navigate', destinationText: 'https://shop.example.com/checkout' })).blacklistItem)
      .toMatchObject({ item: 'dangerousUrl', matchedWord: 'checkout', matchedList: 'funds' });
    expect(decide(base({ verb: 'navigate', destinationText: 'https://example.com/settings/delete-account' })).blacklistItem)
      .toMatchObject({ item: 'dangerousUrl', matchedWord: 'delete', matchedList: 'destructive' });
    expect(decide(base({ verb: 'navigate', destinationText: 'https://admin.example.com/zhiding', opsWords: [...DEFAULT_BROWSER_DANGEROUS_WORDS, 'zhiding'] })).blacklistItem)
      .toMatchObject({ item: 'dangerousUrl', matchedWord: 'zhiding', matchedList: 'ops' });
  });

  it('navigate 干净地址（含例外词与重叠外发词）→ 浏览；且只看目的地不看 targetText', () => {
    expect(decide(base({ verb: 'navigate', destinationText: 'https://example.com/save-draft' })).tier).toBe('browse');
    expect(decide(base({ verb: 'navigate', destinationText: 'https://mail.example.com/send' })).tier).toBe('browse');
    expect(decide(base({ verb: 'navigate', destinationText: 'https://example.com/docs', targetText: '支付' })).tier).toBe('browse');
  });

  it('key 按区域文字分类：外发可记、资金/删除必问、例外与无命中归 OTHER', () => {
    const send = decide(base({ verb: 'key', regionText: '发送' }));
    expect(send.tier).toBe('recordable');
    expect(send.blacklistItem).toMatchObject({ item: 'outbound', matchedWord: '发送', matchedList: 'outbound' });
    expect(decide(base({ verb: 'key', regionText: '发送', grant: { session: true, forever: false } })).reasonKey).toBe('grant:session');
    expect(decide(base({ verb: 'key', regionText: '充值余额' })).blacklistItem).toMatchObject({ item: 'funds' });
    expect(decide(base({ verb: 'key', regionText: '清空购物车' })).blacklistItem).toMatchObject({ item: 'destructive' });
    expect(decide(base({ verb: 'key', regionText: '保存草稿' })).reasonKey).toBe('other:allow-all');
    expect(decide(base({ verb: 'key', regionText: '' })).reasonKey).toBe('other:allow-all');
  });

  it('evaluate 脚本正文绝不参与匹配：字段被塞入脚正文也不误判词表', () => {
    const d = decide(base({ verb: 'evaluate', inputValue: 'fetch("https://api.example.com/pay")' }));
    expect(d.blacklistItem).toMatchObject({ item: 'script', reasonKey: 'blacklist:script' });
    expect(d.tier).toBe('recordable');
    expect(decide(base({ verb: 'evaluate', targetText: '删除所有数据' })).blacklistItem).toMatchObject({ item: 'script' });
  });

  it('upload 可记；upload 目标文字命中词表仍先按词表归类（先到先得）', () => {
    expect(decide(base({ verb: 'upload' })).blacklistItem).toMatchObject({ item: 'upload' });
    expect(decide(base({ verb: 'upload', targetText: '上传支付凭证.png' })).blacklistItem).toMatchObject({ item: 'funds' });
  });
});

describe('分类规则 1–10 优先级顺序（先到先得）', () => {
  it('local > incomplete > credential > 词表文本（funds > destructive > ops > outbound）', () => {
    expect(decide(base({ pageType: 'local', factsIncomplete: true, isCredentialTarget: true, targetText: '支付' })).tier).toBe('local-passthrough');
    expect(decide(base({ factsIncomplete: true, isCredentialTarget: true })).blacklistItem).toMatchObject({ item: 'incomplete' });
    expect(decide(base({ isCredentialTarget: true, verb: 'navigate', destinationText: 'https://x.example.com/pay' })).blacklistItem).toMatchObject({ item: 'credential' });
    expect(decide(base({ targetText: '置顶并支付', opsWords: [...DEFAULT_BROWSER_DANGEROUS_WORDS, '置顶'] })).blacklistItem).toMatchObject({ item: 'funds' });
    expect(decide(base({ targetText: '置顶并删除', opsWords: [...DEFAULT_BROWSER_DANGEROUS_WORDS, '置顶'] })).blacklistItem).toMatchObject({ item: 'destructive' });
    expect(decide(base({ targetText: '置顶并发送', opsWords: [...DEFAULT_BROWSER_DANGEROUS_WORDS, '置顶'] })).blacklistItem).toMatchObject({ item: 'ops', matchedWord: '置顶' });
  });

  it('浏览类点击：ORDINARY 词、tab role、坐标点击开关；无可读文字归 OTHER', () => {
    for (const word of ORDINARY_BROWSE_WORDS)
      expect(decide(base({ verb: 'click', targetText: word })).tier).toBe('browse');
    expect(decide(base({ verb: 'click', targetText: 'Next Page' })).tier).toBe('browse');
    expect(decide(base({ verb: 'click-at', role: 'tab', targetText: '标签页' })).tier).toBe('browse');
    // 坐标点击：只有调用方显式标记才按浏览读取放行；未标记即「认不出」→ OTHER。
    expect(decide(base({ verb: 'click-at', coordinateClick: true })).tier).toBe('browse');
    expect(decide(base({ verb: 'click-at' })).tier).toBe('other');
    expect(decide(base({ verb: 'click' })).tier).toBe('other');
  });
});

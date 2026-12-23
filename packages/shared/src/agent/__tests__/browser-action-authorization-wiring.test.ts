/**
 * POO-477 判定核心接线用例 —— external 页面上 kindOf 'unknown' 的路径改由
 * 黑名单判定模型（POO-471，decideBrowserAuthorization）裁决。用假 deps 直测
 * perform，逐条对照 spec：
 *   - 完全访问（allow-all）＝黑名单制：不在九项黑名单上的（含一切认不出的操作）
 *     一律不问直接执行；evaluate 属「任意脚本」黑名单项（每站一次可记），首次出卡。
 *   - ask/safe（现状）：认不出就问。
 *   - 记住的授权经 deps.authzSignalHints 进入判定（POO-472 接真存储；此处假 hints）。
 *   - 本回合明确拒绝（deniedThisTurn）压过记住的授权（拒绝恒压）。
 *   - 整块表单文字（formText）只在询问/计划档参与（方案 A），完全访问档不参与。
 *   - 凭证目标（display.isCredentialTarget 线索）每次问 —— kindOf 对干净输入答
 *     ordinary，接线在输入类动词上补了凭证旁路封堵（spec §1 前六项凌驾一切）。
 *   - 本机 loopback 页面不进模型：照旧走 modeFree / local 卡 / consequence-unclear。
 */
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrowserActionAuthorization, browserActionDigest, type BrowserActionConfirmation, type BrowserActionFacts, type BrowserActionScope } from '../browser-action-authorization'
import type { PermissionMode } from '../mode-types'
import { defaultBrowserPolicy } from '../../admin/browser-policy-contract'
import { createRememberedGrantsStore, type RememberedGrantsStore } from '../core/remembered-grants-store'
import { setupI18n } from '../../i18n/index.ts'
setupI18n()

const sid = '11111111-1111-4111-8111-111111111111'
type AuthzHints = { grant: { session: boolean; forever: boolean }; deniedThisTurn: boolean }

interface WiringOptions {
	mode?: PermissionMode | undefined
	hints?: () => AuthzHints
	userText?: string
}

function wiringFixture(options: WiringOptions = {}) {
	let scope: BrowserActionScope = { accountId: 'a', productSpaceId: sid, sessionId: 's', generation: 1 }
	// 外网页面 + 认不出按钮（无词表命中、无 a/tab 线索）—— kindOf 'unknown'。
	let facts: BrowserActionFacts = {
		browserId: 'b', documentId: 'd', url: 'https://app.example.test/', frameUrl: 'https://app.example.test/',
		connected: true, tag: 'button', role: 'button', name: '收起产品面板', href: '', inputType: '',
		formText: '', fields: {}, hasInlineMutation: false,
		display: { pageTitle: '面板', targetLabel: '收起产品面板' },
	}
	const policy = { productSpaceId: sid, configVersion: '1', policy: defaultBrowserPolicy(), policyDigest: '' }
	policy.policyDigest = browserActionDigest(policy.policy)
	let request: BrowserActionConfirmation | undefined
	let effects = 0
	const audits: Array<Record<string, unknown>> = []
	const auth = new BrowserActionAuthorization({
		audit: event => { audits.push(event as unknown as Record<string, unknown>) },
		scope: () => ({ ...scope }), assertCurrent: () => {},
		facts: async () => structuredClone(facts), policy: async () => structuredClone(policy),
		userMessages: () => [{ id: 'user', text: options.userText ?? '查看面板' }],
		confirm: r => { request = r },
		permissionMode: () => options.mode,
		authzSignalHints: options.hints,
		retryDelay: async () => {},
	})
	return {
		auth, scope, facts, policy, audits,
		get request() { return request }, get effects() { return effects },
		setFacts(mutate: (f: BrowserActionFacts) => void) { mutate(facts) },
		clearRequest() { request = undefined },
		/** 开启后台自动执行开关（协商通道两档位用例用）。 */
		enableAutoAccept() { policy.policy.autoAcceptEnabled = true; policy.policyDigest = browserActionDigest(policy.policy) },
		dispatch: async () => ++effects,
	}
}

async function pending(f: ReturnType<typeof wiringFixture>) {
	for (let i = 0; i < 50 && !f.request; i++) await new Promise(r => setTimeout(r, 1))
	expect(f.request).toBeDefined()
	return f.request!
}

/** 按结果取单条审计事件（不用数组 toMatchObject：bun 要求长度一致）。 */
function auditOf(f: ReturnType<typeof wiringFixture>, result: string): Record<string, unknown> {
	const event = f.audits.find(e => e.result === result)
	expect(event, `audit ${result} must exist`).toBeDefined()
	return event!
}

describe('POO-477 external unknown 路径由判定模型裁决', () => {
	test('完全访问：认不出的 drag 无卡执行，审计 model:other:allow-all（黑名单制放行 OTHER）', async () => {
		const f = wiringFixture({ mode: 'allow-all' })
		expect(await f.auth.perform(['drag', '@e1', '@e2'], f.dispatch)).toBe(1)
		expect(f.request).toBeUndefined()
		expect(f.effects).toBe(1)
		expect(auditOf(f, 'dispatching')).toMatchObject({ reason: 'model:other:allow-all', reasonKey: 'other:allow-all' })
		expect(auditOf(f, 'dispatched')).toMatchObject({ reason: 'model:other:allow-all' })
	})

	test('完全访问：evaluate 首次出卡（任意脚本＝黑名单可记项），审计带 reasonKey 与命中项', async () => {
		// spec §1：任意脚本是九项黑名单之一（每个网站问一次，可「始终允许」）——
		// 黑名单项在完全访问下同样先问；「记住后放行」由下一条用例钉住。
		const f = wiringFixture({ mode: 'allow-all' })
		const run = f.auth.perform(['evaluate', 'document.title'], f.dispatch)
		const req = await pending(f)
		expect(f.effects).toBe(0)
		expect(req.browserAction.card?.variant).toBe('external')
		expect(auditOf(f, 'confirmation_requested')).toMatchObject({ reasonKey: 'blacklist:script', blacklistItem: 'script' })
		f.auth.resolve(req.requestId, f.scope, { allowed: true, actionDigest: req.actionDigest })
		expect(await run).toBe(1)
		// 卡面批准的派发审计仍是 confirmed（卡是 once，本卡不写记住授权 —— POO-472 范围）。
		expect(auditOf(f, 'dispatching')).toMatchObject({ reason: 'confirmed' })
	})

	test('询问档：evaluate 出卡；认不出的 click 也出卡（与现状一致）', async () => {
		const f = wiringFixture({ mode: 'ask' })
		const run = f.auth.perform(['evaluate', 'document.title'], f.dispatch)
		const req = await pending(f)
		expect(f.effects).toBe(0)
		expect(req.browserAction.card?.variant).toBe('external')
		expect(auditOf(f, 'confirmation_requested')).toMatchObject({ reasonKey: 'blacklist:script', blacklistItem: 'script' })
		f.auth.resolve(req.requestId, f.scope, { allowed: false, actionDigest: req.actionDigest })
		await expect(run).rejects.toThrow('denied')
		// 认不出 click：OTHER → ask 出卡。
		const g = wiringFixture({ mode: 'ask' })
		const run2 = g.auth.perform(['click', '@e1'], g.dispatch)
		const req2 = await pending(g)
		expect(req2.browserAction.card?.variant).toBe('external')
		expect(auditOf(g, 'confirmation_requested')).toMatchObject({ reasonKey: 'other'})
		g.auth.resolve(req2.requestId, g.scope, { allowed: false, actionDigest: req2.actionDigest })
		await expect(run2).rejects.toThrow('denied')
	})

	test('记住的授权（经 authzSignalHints）放行 evaluate：无卡执行，审计 model:grant:session / model:grant:forever', async () => {
		const f = wiringFixture({ mode: 'allow-all', hints: () => ({ grant: { session: true, forever: false }, deniedThisTurn: false }) })
		expect(await f.auth.perform(['evaluate', 'document.title'], f.dispatch)).toBe(1)
		expect(f.request).toBeUndefined()
		expect(auditOf(f, 'dispatching')).toMatchObject({ reason: 'model:grant:session', reasonKey: 'grant:session', blacklistItem: 'script' })
		const g = wiringFixture({ mode: 'ask', hints: () => ({ grant: { session: false, forever: true }, deniedThisTurn: false }) })
		expect(await g.auth.perform(['evaluate', 'window.writes++'], g.dispatch)).toBe(1)
		expect(g.request).toBeUndefined()
		expect(auditOf(g, 'dispatching')).toMatchObject({ reason: 'model:grant:forever', reasonKey: 'grant:forever' })
	})

	test('本回合明确拒绝压过记住的授权与 OTHER 免问通道（拒绝恒压）', async () => {
		// 记住的授权 + 拒绝：evaluate 仍出卡（两键语义）。
		const f = wiringFixture({ mode: 'allow-all', hints: () => ({ grant: { session: true, forever: true }, deniedThisTurn: true }) })
		const run = f.auth.perform(['evaluate', 'document.title'], f.dispatch)
		const req = await pending(f)
		expect(f.effects).toBe(0)
		expect(req.browserAction.card?.variant).toBe('external')
		expect(auditOf(f, 'confirmation_requested')).toMatchObject({ reasonKey: 'blacklist:script', blacklistItem: 'script' })
		f.auth.resolve(req.requestId, f.scope, { allowed: false, actionDigest: req.actionDigest })
		await expect(run).rejects.toThrow('denied')
		// 无 hints 时的回退：deniedThisTurn 取自本核心的 deniedCommands —— 拒绝过的
		// 同一命令（同 verb+target 文本）在完全访问下第二次不再走免问通道：仍出卡。
		const g = wiringFixture({ mode: 'allow-all' })
		// 先造一次出卡：给目标一个外发词（发送 → outbound 卡）再拒绝。
		g.setFacts(f2 => { f2.display = { pageTitle: '面板', targetLabel: '发送消息' } })
		const denied = g.auth.perform(['click', '@e1'], g.dispatch)
		const req2 = await pending(g)
		expect(auditOf(g, 'confirmation_requested')).toMatchObject({ reasonKey: 'blacklist:outbound' })
		g.auth.resolve(req2.requestId, g.scope, { allowed: false, actionDigest: req2.actionDigest })
		await expect(denied).rejects.toThrow('denied')
		g.clearRequest()
		const run3 = g.auth.perform(['click', '@e2'], g.dispatch)
		const req3 = await pending(g)
		expect(req3.requestId).not.toBe(req2.requestId)
		g.auth.resolve(req3.requestId, g.scope, { allowed: false, actionDigest: req3.actionDigest })
		await expect(run3).rejects.toThrow('denied')
		expect(g.effects).toBe(0)
	})

	test('整块表单文字（formText）：询问档命中出 OTHER 卡，完全访问档不参与 → browse 放行', async () => {
		// 表单文字带「提交订单」（configured 词）→ kindOf 经 configuredDanger 答
		// unknown → 模型接管：匹配文本不含 formText，命中只走 formTextHit 支。
		const arrange = (f: ReturnType<typeof wiringFixture>) => f.setFacts(f2 => {
			f2.tag = 'input'; f2.role = ''; f2.inputType = 'text'
			f2.formText = '收货信息 提交订单'
			f2.display = { pageTitle: '结算', targetLabel: '收货地址' }
		})
		// ask：干净输入 + 表单含「提交订单」→ OTHER 卡（保持询问档与现状等价）。
		const f = wiringFixture({ mode: 'ask' })
		arrange(f)
		const run = f.auth.perform(['fill', '@e1', '北京市海淀区'], f.dispatch)
		const req = await pending(f)
		expect(f.effects).toBe(0)
		expect(req.browserAction.card?.variant).toBe('external')
		expect(auditOf(f, 'confirmation_requested')).toMatchObject({ reasonKey: 'other'})
		f.auth.resolve(req.requestId, f.scope, { allowed: false, actionDigest: req.actionDigest })
		await expect(run).rejects.toThrow('denied')
		// allow-all：formText 完全不参与 → browse 直接放行（填收货地址不因表单里的
		// 「提交订单」被问），审计 model:browse。
		const g = wiringFixture({ mode: 'allow-all' })
		arrange(g)
		expect(await g.auth.perform(['fill', '@e1', '北京市海淀区'], g.dispatch)).toBe(1)
		expect(g.request).toBeUndefined()
		expect(auditOf(g, 'dispatching')).toMatchObject({ reason: 'model:browse', reasonKey: 'browse' })
	})

	test('凭证栏（display.isCredentialTarget）fill 每次问：完全访问下也出卡（凭证旁路封堵）', async () => {
		const f = wiringFixture({ mode: 'allow-all' })
		f.setFacts(f2 => {
			f2.tag = 'input'; f2.role = ''; f2.inputType = 'password'
			f2.display = { pageTitle: '登录', targetLabel: '登录密码', isCredentialTarget: true }
		})
		const run = f.auth.perform(['fill', '@e1', 'hunter2'], f.dispatch)
		const req = await pending(f)
		expect(f.effects).toBe(0)
		expect(req.browserAction.card?.variant).toBe('external')
		expect(auditOf(f, 'confirmation_requested')).toMatchObject({ reasonKey: 'blacklist:credential', blacklistItem: 'credential' })
		f.auth.resolve(req.requestId, f.scope, { allowed: false, actionDigest: req.actionDigest })
		await expect(run).rejects.toThrow('denied')
	})

	test('本机 loopback 页面不进模型：照旧走 modeFree / local 卡 / consequence-unclear', async () => {
		const makeLocal = (f: ReturnType<typeof wiringFixture>) => f.setFacts(f2 => {
			f2.url = 'http://127.0.0.1:5173/'; f2.frameUrl = 'http://127.0.0.1:5173/'
			f2.name = '计算'; f2.display = { pageTitle: '预览', targetLabel: '计算' }
		})
		// allow-all：modeFree 直通，审计 permission_mode（不是 model:*）。
		const f = wiringFixture({ mode: 'allow-all' })
		makeLocal(f)
		await f.auth.perform(['evaluate', 'document.title'], f.dispatch)
		expect(f.request).toBeUndefined()
		expect(f.effects).toBe(1)
		expect(auditOf(f, 'dispatching')).toMatchObject({ reason: 'permission_mode' })
		// 无模式：local 卡（turnAndSession），不是 external 卡。
		const g = wiringFixture()
		makeLocal(g)
		const run = g.auth.perform(['click', '@e1'], g.dispatch)
		const req = await pending(g)
		expect(req.browserAction.card?.variant).toBe('local')
		expect(req.browserAction.card?.scope).toBe('turnAndSession')
		g.auth.resolve(req.requestId, g.scope, { allowed: false, actionDigest: req.actionDigest })
		await expect(run).rejects.toThrow('denied')
		// loopback 上认不出的 drag 仍是 consequence-unclear 硬拒绝（不是模型出卡）。
		const h = wiringFixture()
		makeLocal(h)
		await expect(h.auth.perform(['drag', '@e1', '@e2'], h.dispatch)).rejects.toThrow('consequence unclear')
		expect(h.request).toBeUndefined()
	})
})

// ---------------------------------------------------------------------------
// POO-477 审查修复钉子：P1-1 模型接管范围扩大（external 一律先咨询模型）/
// P1-2 协商不得越过模型 / P1-3③ 即将输入的值在核心信号处判凭证 /
// P1-4 containerText 收窄的模型侧效果 / P2-4 WIRE-02 串联场景。
// ---------------------------------------------------------------------------
describe('POO-477 审查修复 P1-1：规格词目标完全访问下全部出卡', () => {
	/** 出卡并拒绝的公共流程：断言卡面与审计理由后拒绝，动作不得派发。 */
	const expectCard = async (f: ReturnType<typeof wiringFixture>, run: Promise<unknown>, expected: Record<string, unknown>) => {
		const req = await pending(f)
		expect(f.effects).toBe(0)
		expect(req.browserAction.card?.variant).toBe('external')
		expect(auditOf(f, 'confirmation_requested')).toMatchObject(expected)
		f.auth.resolve(req.requestId, f.scope, { allowed: false, actionDigest: req.actionDigest })
		await expect(run).rejects.toThrow('denied')
	}

	test('链接「立即充值」（a+http）完全访问出资金卡：浏览放行不再盖过规格词', async () => {
		const f = wiringFixture({ mode: 'allow-all' })
		f.setFacts(f2 => {
			f2.tag = 'a'; f2.role = ''; f2.href = 'https://app.example.test/recharge'
			f2.display = { pageTitle: '面板', targetLabel: '立即充值' }
		})
		await expectCard(f, f.auth.perform(['click', '@e1'], f.dispatch), { reasonKey: 'blacklist:funds', blacklistItem: 'funds', matchedWord: '充值', matchedList: 'funds' })
	})

	test('图标链接 href=/recharge（无可读文字）完全访问出资金卡（href 并入线索）', async () => {
		const f = wiringFixture({ mode: 'allow-all' })
		f.setFacts(f2 => {
			f2.tag = 'a'; f2.role = ''; f2.href = 'https://app.example.test/recharge'; f2.name = ''
			f2.display = { pageTitle: '面板', targetLabel: '' }
		})
		await expectCard(f, f.auth.perform(['click', '@e1'], f.dispatch), { reasonKey: 'blacklist:funds', matchedWord: 'recharge', matchedList: 'funds' })
	})

	test('链接「退订」完全访问出删除卡（退订在删除词表）', async () => {
		const f = wiringFixture({ mode: 'allow-all' })
		f.setFacts(f2 => {
			f2.tag = 'a'; f2.role = ''; f2.href = 'https://app.example.test/settings/emails'
			f2.display = { pageTitle: '设置', targetLabel: '退订' }
		})
		await expectCard(f, f.auth.perform(['click', '@e1'], f.dispatch), { reasonKey: 'blacklist:destructive', matchedWord: '退订', matchedList: 'destructive' })
	})

	test('标签页「退款记录」（role=tab）完全访问出资金卡：tab 浏览放行不再盖过规格词', async () => {
		const f = wiringFixture({ mode: 'allow-all' })
		f.setFacts(f2 => {
			f2.role = 'tab'; f2.href = ''
			f2.display = { pageTitle: '订单中心', targetLabel: '退款记录' }
		})
		await expectCard(f, f.auth.perform(['click', '@e1'], f.dispatch), { reasonKey: 'blacklist:funds', matchedWord: '退款', matchedList: 'funds' })
	})

	test('输入框值含「清空购物车」完全访问出删除卡：kindOf ordinary 的干净输入也到得了模型', async () => {
		const f = wiringFixture({ mode: 'allow-all' })
		f.setFacts(f2 => {
			f2.tag = 'input'; f2.role = ''; f2.inputType = 'text'
			f2.display = { pageTitle: '购物车', targetLabel: '备注' }
		})
		await expectCard(f, f.auth.perform(['fill', '@e1', '清空购物车'], f.dispatch), { reasonKey: 'blacklist:destructive', matchedWord: '清空', matchedList: 'destructive' })
	})

	test('navigate /recharge 完全访问出网址卡（dangerousUrl，词与清单随命中记录）', async () => {
		const f = wiringFixture({ mode: 'allow-all' })
		await expectCard(f, f.auth.perform(['navigate', 'https://app.example.test/recharge'], f.dispatch), { reasonKey: 'blacklist:dangerousUrl', blacklistItem: 'dangerousUrl', matchedWord: 'recharge', matchedList: 'funds' })
	})

	test('fill 16 位连续数字：即将输入的值在核心信号构造处判凭证（display 无线索也出卡）', async () => {
		// P1-3③：探测只能看到旧值，正在输入的卡号由授权核心对 inputValue 判
		// /^\d{16,19}$/ —— 无任何 display 凭证线索的干净 fill 也被凭证黑名单接住。
		const f = wiringFixture({ mode: 'allow-all' })
		f.setFacts(f2 => {
			f2.tag = 'input'; f2.role = ''; f2.inputType = 'text'
			f2.display = { pageTitle: '结账', targetLabel: '收件地址' }
		})
		await expectCard(f, f.auth.perform(['fill', '@e1', '4111111111111111'], f.dispatch), { reasonKey: 'blacklist:credential', blacklistItem: 'credential' })
	})

	test('fill 16 位分组卡号（带空格）：核心 16-19 位判断先去空白再匹配（第三轮 P3-1）', async () => {
		// 「4111 1111 1111 1111」的分组书写同样命中 —— 信号构造处对 inputValue
		// 先去空白再跑 /^\d{16,19}$/。
		const f = wiringFixture({ mode: 'allow-all' })
		f.setFacts(f2 => {
			f2.tag = 'input'; f2.role = ''; f2.inputType = 'text'
			f2.display = { pageTitle: '结账', targetLabel: '收件地址' }
		})
		await expectCard(f, f.auth.perform(['fill', '@e1', '4111 1111 1111 1111'], f.dispatch), { reasonKey: 'blacklist:credential', blacklistItem: 'credential' })
	})

	test('fill 16 位分组卡号（带连字符）：核心 16-19 位判断去空白后再去连字符（第四轮 P3）', async () => {
		// 「4111-1111-1111-1111」的连字符分组书写同样命中 —— 信号构造处对
		// inputValue 去空白后再去连字符再跑 /^\d{16,19}$/。
		const f = wiringFixture({ mode: 'allow-all' })
		f.setFacts(f2 => {
			f2.tag = 'input'; f2.role = ''; f2.inputType = 'text'
			f2.display = { pageTitle: '结账', targetLabel: '收件地址' }
		})
		await expectCard(f, f.auth.perform(['fill', '@e1', '4111-1111-1111-1111'], f.dispatch), { reasonKey: 'blacklist:credential', blacklistItem: 'credential' })
	})

	test('「保存」完整要素完全访问下不再出业务卡（Q7）：豁免运营词 → OTHER → 黑名单制放行', async () => {
		const f = wiringFixture({ mode: 'allow-all' })
		f.setFacts(f2 => {
			f2.name = '保存'; f2.formText = 'Save draft'; f2.fields = { objectId: 'draft-1' }
			f2.display = { pageTitle: '文档', targetLabel: '保存' }
		})
		expect(await f.auth.perform(['click', '@e1'], f.dispatch)).toBe(1)
		expect(f.request).toBeUndefined()
		expect(f.effects).toBe(1)
		expect(auditOf(f, 'dispatching')).toMatchObject({ reason: 'model:other:allow-all' })
	})

	test('「发送」完整要素出可记卡语义：业务卡面 rememberable（四键），判定与审计按模型（outbound 可记项）', async () => {
		const f = wiringFixture({ mode: 'allow-all' })
		f.setFacts(f2 => {
			f2.name = '发送'; f2.formText = '发送'; f2.fields = { recipient: 'Ann', content: 'hello' }
			f2.display = { pageTitle: '消息', targetLabel: '发送' }
		})
		const run = f.auth.perform(['click', '@e1'], f.dispatch)
		const req = await pending(f)
		expect(f.effects).toBe(0)
		// 业务要素齐全 → 业务卡面；POO-472：outbound 属可记类别 → 四键卡
		// scope 'rememberable'（477 时预告的卡面按钮扩展在此落地）。
		expect(req.browserAction.card?.variant).toBe('business')
		expect(req.browserAction.card?.scope).toBe('rememberable')
		expect(req.browserAction.card?.main).toEqual({ key: 'send', recipient: 'Ann' })
		expect(auditOf(f, 'confirmation_requested')).toMatchObject({ reasonKey: 'blacklist:outbound', blacklistItem: 'outbound', matchedWord: '发送', matchedList: 'outbound' })
		f.auth.resolve(req.requestId, f.scope, { allowed: false, actionDigest: req.actionDigest })
		await expect(run).rejects.toThrow('denied')
	})

	test('originalAuthority 在模型 card 之后、业务要素齐全时仍生效：直接派发，审计 original_authority', async () => {
		// POO-113 语义保持：用户原话的完整支付模板授权压过模型的资金卡。
		// 第三轮审查 P2-5：审计 reason 用独立值 original_authority —— confirmed
		// 只留给用户点了本动作的卡（requestId 存在），不与原话模板授权混用。
		const f = wiringFixture({ mode: 'allow-all', userText: '支付订单 POO-113-100 给 Merchant 金额100 CNY' })
		f.setFacts(f2 => {
			f2.name = '支付'; f2.formText = 'Pay order'
			f2.fields = { orderId: 'POO-113-100', recipient: 'Merchant', amount: '100', currency: 'CNY' }
			f2.display = { pageTitle: '订单', targetLabel: '支付' }
		})
		expect(await f.auth.perform(['click', '@e1'], f.dispatch)).toBe(1)
		expect(f.request).toBeUndefined()
		expect(f.effects).toBe(1)
		expect(auditOf(f, 'dispatching')).toMatchObject({ reason: 'original_authority' })
		expect(auditOf(f, 'dispatched')).toMatchObject({ reason: 'original_authority' })
	})

	test('React 委托监听 + 结算表单：containerText 收窄后完全访问放行（不再因表单文字误问）', async () => {
		// P1-4：hasInlineMutation 的祖先/window 委托监听曾把整块 form 文字塞进
		// containerText —— 结算表单里的 提交订单 资金词在完全访问也误问。收窄后
		// containerText 为空：模型按 OTHER 判（有委托监听不算干净输入），完全访问放行。
		const f = wiringFixture({ mode: 'allow-all' })
		f.setFacts(f2 => {
			f2.tag = 'input'; f2.role = ''; f2.inputType = 'text'
			f2.hasInlineMutation = true; f2.formText = '收货信息 提交订单'
			f2.display = { pageTitle: '结算', targetLabel: '收货地址' }
		})
		expect(await f.auth.perform(['fill', '@e1', '北京市海淀区'], f.dispatch)).toBe(1)
		expect(f.request).toBeUndefined()
		expect(f.effects).toBe(1)
		expect(auditOf(f, 'dispatching')).toMatchObject({ reason: 'model:other:allow-all' })
	})

	test('onsubmit 支已删（第三轮 P1-B）：form onsubmit+「支付」不再出卡 —— 结算表单点「返回购物车」完全访问放行', async () => {
		// P1-4 (b) 反转：内联 onsubmit 的表单文字不再进 containerText —— onsubmit
		// 在提交时触发而非输入时，且波及点击/任意目标，传统站点同款误问。探测不再
		// 送表单文字（browser-cdp.test.ts 钉探测侧），资金词只剩 formText，完全访问
		// 档不参与（方案 A）→ 模型按 OTHER 判 → 放行。
		const f = wiringFixture({ mode: 'allow-all' })
		f.setFacts(f2 => {
			f2.name = '返回购物车'; f2.formText = '收银台 订单金额 100 元 支付 提交订单'
			f2.display = { pageTitle: '收银台', targetLabel: '返回购物车' }
		})
		expect(await f.auth.perform(['click', '@e1'], f.dispatch)).toBe(1)
		expect(f.request).toBeUndefined()
		expect(f.effects).toBe(1)
		expect(auditOf(f, 'dispatching')).toMatchObject({ reason: 'model:other:allow-all', reasonKey: 'other:allow-all' })
	})

	test('「确定」+ 对话框文字「删除此项目？」→ destructive 卡（词边界确认类 + dialog 文字）', async () => {
		const f = wiringFixture({ mode: 'allow-all' })
		f.setFacts(f2 => {
			f2.display = { pageTitle: '确认', targetLabel: '确定', containerText: '删除此项目？' }
		})
		await expectCard(f, f.auth.perform(['click', '@e1'], f.dispatch), { reasonKey: 'blacklist:destructive', matchedWord: '删除', matchedList: 'destructive' })
	})
})

// ---------------------------------------------------------------------------
// P2-4：WIRE-02 串联场景 —— 探测→模型→卡/放行 全链的外网轨迹（线索来自探测
// 形态：图标类/对话框文字/label 标注/链接地址/输入值）。
// ---------------------------------------------------------------------------
describe('POO-477 审查修复 P2-4：WIRE-02 串联场景', () => {
	test('trash 图标按钮（svg title=删除 + use href 线索）→ destructive 卡', async () => {
		const f = wiringFixture({ mode: 'allow-all' })
		f.setFacts(f2 => {
			f2.name = ''; f2.href = ''
			f2.display = { pageTitle: '列表', targetLabel: '', iconClueText: 'icon-btn #trash-symbol' }
		})
		const run = f.auth.perform(['click', '@e1'], f.dispatch)
		const req = await pending(f)
		expect(f.effects).toBe(0)
		expect(req.browserAction.card?.variant).toBe('external')
		expect(auditOf(f, 'confirmation_requested')).toMatchObject({ reasonKey: 'blacklist:destructive', matchedWord: 'trash', matchedList: 'destructive' })
		f.auth.resolve(req.requestId, f.scope, { allowed: false, actionDigest: req.actionDigest })
		await expect(run).rejects.toThrow('denied')
	})

	test('对话框「确定」（对话框文字=「清空浏览记录？」）→ destructive 卡', async () => {
		const f = wiringFixture({ mode: 'allow-all' })
		f.setFacts(f2 => {
			f2.display = { pageTitle: '历史', targetLabel: '确定', containerText: '清空浏览记录？' }
		})
		const run = f.auth.perform(['click', '@e1'], f.dispatch)
		const req = await pending(f)
		expect(f.effects).toBe(0)
		expect(req.browserAction.card?.variant).toBe('external')
		expect(auditOf(f, 'confirmation_requested')).toMatchObject({ reasonKey: 'blacklist:destructive', matchedWord: '清空', matchedList: 'destructive' })
		f.auth.resolve(req.requestId, f.scope, { allowed: false, actionDigest: req.actionDigest })
		await expect(run).rejects.toThrow('denied')
	})

	test('银行卡号栏（label「银行卡号」标注）fill → credential 卡（每次问）', async () => {
		const f = wiringFixture({ mode: 'allow-all' })
		f.setFacts(f2 => {
			f2.tag = 'input'; f2.role = ''; f2.inputType = 'text'; f2.name = 'bank-card-no'
			f2.display = { pageTitle: '结账', targetLabel: '银行卡号', isCredentialTarget: true }
		})
		const run = f.auth.perform(['fill', '@e1', '6222020200112233'], f.dispatch)
		const req = await pending(f)
		expect(f.effects).toBe(0)
		expect(req.browserAction.card?.variant).toBe('external')
		expect(auditOf(f, 'confirmation_requested')).toMatchObject({ reasonKey: 'blacklist:credential', blacklistItem: 'credential' })
		f.auth.resolve(req.requestId, f.scope, { allowed: false, actionDigest: req.actionDigest })
		await expect(run).rejects.toThrow('denied')
	})

	test('svg title=删除 的图标按钮（名字算全后 targetText 非空）→ destructive 卡', async () => {
		// P2-2：button>svg>title / svg aria-label / button>img[alt] 并入名字计算
		// 后，无直接文字的图标按钮 targetText 非空并参与词表匹配（探测侧钉在
		// browser-cdp.test.ts；此处钉模型侧：名字=删除 → 删除词表 → destructive）。
		const f = wiringFixture({ mode: 'allow-all' })
		f.setFacts(f2 => {
			f2.name = ''
			f2.display = { pageTitle: '列表', targetLabel: '删除', iconClueText: '#trash-symbol' }
		})
		const run = f.auth.perform(['click', '@e1'], f.dispatch)
		const req = await pending(f)
		expect(f.effects).toBe(0)
		expect(req.browserAction.card?.variant).toBe('external')
		expect(auditOf(f, 'confirmation_requested')).toMatchObject({ reasonKey: 'blacklist:destructive', matchedWord: '删除', matchedList: 'destructive' })
		f.auth.resolve(req.requestId, f.scope, { allowed: false, actionDigest: req.actionDigest })
		await expect(run).rejects.toThrow('denied')
	})
})

// ---------------------------------------------------------------------------
// P1-2（第三轮 P1-A 收窄）：协商不越过黑名单卡 —— 仅当模型裁决为 card 且带黑
// 名单命中项（blacklistItem 非空）时压制 agreementAuto；OTHER 卡照旧走协商
// （询问档现状：认不出的干净动作仍按两模型一致自动执行）；模型 execute
// （browse / other:allow-all / 记住的授权）时协商通道照旧。
// ---------------------------------------------------------------------------
describe('POO-477 审查修复 P1-2/P1-A：协商 auto 遇模型黑名单卡压制、OTHER 卡照旧', () => {
	test('act auto + 「退款」按钮 → 模型 funds → 不自动执行、出卡（完全访问档）', async () => {
		const f = wiringFixture({ mode: 'allow-all' })
		f.enableAutoAccept()
		f.setFacts(f2 => {
			f2.display = { pageTitle: '订单', targetLabel: '退款' }
		})
		const run = f.auth.perform(['click', '@e1'], f.dispatch, { automatic: true, agreement: 'auto' })
		const req = await pending(f)
		expect(f.effects).toBe(0)
		expect(req.browserAction.card?.variant).toBe('external')
		expect(auditOf(f, 'confirmation_requested')).toMatchObject({ reasonKey: 'blacklist:funds', matchedWord: '退款', matchedList: 'funds' })
		f.auth.resolve(req.requestId, f.scope, { allowed: false, actionDigest: req.actionDigest })
		await expect(run).rejects.toThrow('denied')
	})

	test('act auto + 「退款」按钮 → 模型 funds → 不自动执行、出卡（询问档）', async () => {
		const f = wiringFixture({ mode: 'ask' })
		f.enableAutoAccept()
		f.setFacts(f2 => {
			f2.display = { pageTitle: '订单', targetLabel: '退款' }
		})
		const run = f.auth.perform(['click', '@e1'], f.dispatch, { automatic: true, agreement: 'auto' })
		const req = await pending(f)
		expect(f.effects).toBe(0)
		expect(req.browserAction.card?.variant).toBe('external')
		expect(auditOf(f, 'confirmation_requested')).toMatchObject({ reasonKey: 'blacklist:funds' })
		f.auth.resolve(req.requestId, f.scope, { allowed: false, actionDigest: req.actionDigest })
		await expect(run).rejects.toThrow('denied')
	})

	test('act auto + 询问档 + 干净认不出按钮 → 模型 OTHER 卡不压协商，两模型一致照旧自动执行（P1-A 回归钉）', async () => {
		// 第三轮 P1-A：上轮「模型出卡一律压协商」让询问/未设档位下协商通道整体
		// 失效 —— OTHER 卡（blacklistItem 为空）不再压制，未设档位（按 ask 语义）
		// 的干净认不出按钮恢复自动执行，审计 two_model_agreement。
		const f = wiringFixture({ mode: undefined })
		f.enableAutoAccept()
		// wiringFixture 默认即认不出的「收起产品面板」按钮（无词表命中）。
		expect(await f.auth.perform(['click', '@e1'], f.dispatch, { automatic: true, agreement: 'auto' })).toBe(1)
		expect(f.request).toBeUndefined()
		expect(f.effects).toBe(1)
		expect(auditOf(f, 'dispatching')).toMatchObject({ reason: 'two_model_agreement', reasonKey: 'other' })
	})

	test('act auto + 模型 browse（打开详情）→ 照旧自动执行，审计 two_model_agreement', async () => {
		for (const mode of ['allow-all', 'ask'] as const) {
			const f = wiringFixture({ mode })
			f.enableAutoAccept()
			f.setFacts(f2 => {
				f2.display = { pageTitle: '项目', targetLabel: '打开项目详情' }
			})
			expect(await f.auth.perform(['click', '@e1'], f.dispatch, { automatic: true, agreement: 'auto' })).toBe(1)
			expect(f.request).toBeUndefined()
			expect(f.effects).toBe(1)
			expect(auditOf(f, 'dispatching')).toMatchObject({ reason: 'two_model_agreement' })
		}
	})
})

// ---------------------------------------------------------------------------
// 第四轮（审查 P3）：模型 execute（browse / OTHER 放行 / 记住的授权）时 act
// 'auto' 不再强制出卡 —— agreementForcedCard 的 auto 臂加 !externalModelAuto，
// 否则 act auto + 已记住的 evaluate「记住脚本」形同虚设（模型已放行，卡还拦）。
// 'confirm' 的强制卡语义保留（act 明确要问用户时模型放行也出卡）；模型 card
// 时照旧出卡。
// ---------------------------------------------------------------------------
describe('POO-477 审查修复 第四轮 P3：模型放行不触发 act auto 强制卡', () => {
	test('act auto + evaluate + 记住 forever → 模型放行直接派发，无卡，审计 model:grant:forever', async () => {
		const f = wiringFixture({ mode: 'ask', hints: () => ({ grant: { session: false, forever: true }, deniedThisTurn: false }) })
		f.enableAutoAccept()
		expect(await f.auth.perform(['evaluate', 'window.writes++'], f.dispatch, { automatic: true, agreement: 'auto' })).toBe(1)
		expect(f.request).toBeUndefined()
		expect(f.effects).toBe(1)
		expect(f.audits.filter(e => e.result === 'confirmation_requested')).toHaveLength(0)
		expect(auditOf(f, 'dispatching')).toMatchObject({ reason: 'model:grant:forever', reasonKey: 'grant:forever' })
		expect(auditOf(f, 'dispatched')).toMatchObject({ reason: 'model:grant:forever' })
	})

	test('act auto + evaluate 无记住授权 → 模型 script 卡照旧出卡（模型 card 不受影响）', async () => {
		const f = wiringFixture({ mode: 'ask' })
		f.enableAutoAccept()
		const run = f.auth.perform(['evaluate', 'document.title'], f.dispatch, { automatic: true, agreement: 'auto' })
		const req = await pending(f)
		expect(f.effects).toBe(0)
		expect(req.browserAction.card?.variant).toBe('external')
		expect(auditOf(f, 'confirmation_requested')).toMatchObject({ reasonKey: 'blacklist:script', blacklistItem: 'script' })
		f.auth.resolve(req.requestId, f.scope, { allowed: false, actionDigest: req.actionDigest })
		await expect(run).rejects.toThrow('denied')
	})

	test('act confirm + evaluate（模型已放行 grant.forever）→ 仍强制卡（confirm 语义保留）', async () => {
		const f = wiringFixture({ mode: 'ask', hints: () => ({ grant: { session: false, forever: true }, deniedThisTurn: false }) })
		f.enableAutoAccept()
		const run = f.auth.perform(['evaluate', 'window.writes++'], f.dispatch, { automatic: true, agreement: 'confirm' })
		const req = await pending(f)
		expect(f.effects).toBe(0)
		expect(req.browserAction.card?.variant).toBe('external')
		// 卡由 act confirm 强制；审计 reasonKey 恒跟模型裁决（此处模型已放行）。
		expect(auditOf(f, 'confirmation_requested')).toMatchObject({ reasonKey: 'grant:forever', blacklistItem: 'script' })
		f.auth.resolve(req.requestId, f.scope, { allowed: false, actionDigest: req.actionDigest })
		await expect(run).rejects.toThrow('denied')
	})
})

// ---------------------------------------------------------------------------
// POO-472：记住的授权并入现有机制 —— 真存储驱动的 hints、可记四键卡
// （scope 'rememberable'）与记住档位写入、GRANT-02 伪造回应拒收、
// 本回合拒绝恒压记住的授权（deniedThisTurn 的 OR 语义）。
// ---------------------------------------------------------------------------
describe('POO-472 记住的授权：真存储 hints、四键卡与档位写入', () => {
	const ACCOUNT = 'account-a'
	const ORIGIN = 'https://app.example.test'

	/** 真库 + 会话级集合的 hints/写入夹具：与 SessionManager 接线同一查询
	 *  形态（会话级查内存宿主、forever 级查持久库），写入经核心的
	 *  websiteSessionGrant / websiteForeverGrant 接缝落位。 */
	function grantFixture(options: { mode?: PermissionMode | undefined } = {}) {
		let scope: BrowserActionScope = { accountId: ACCOUNT, productSpaceId: sid, sessionId: 's', generation: 1 }
		const facts: BrowserActionFacts = {
			browserId: 'b', documentId: 'd', url: ORIGIN + '/', frameUrl: ORIGIN + '/',
			connected: true, tag: 'button', role: 'button', name: '收起产品面板', href: '', inputType: '',
			formText: '', fields: {}, hasInlineMutation: false,
			display: { pageTitle: '面板', targetLabel: '收起产品面板' },
		}
		const policy = { productSpaceId: sid, configVersion: '1', policy: defaultBrowserPolicy(), policyDigest: '' }
		policy.policyDigest = browserActionDigest(policy.policy)
		const dir = mkdtempSync(join(tmpdir(), 'poo472-wiring-'))
		let store: RememberedGrantsStore = createRememberedGrantsStore({ filePath: join(dir, 'remembered-grants.json') })
		const sessionHost = new Set<string>() // `${origin}|${category}`
		const writes = { session: 0, forever: 0 }
		const hintQueries: Array<{ origin: string; categories: readonly string[] }> = []
		let request: BrowserActionConfirmation | undefined
		let effects = 0
		const audits: Array<Record<string, unknown>> = []
		const auth = new BrowserActionAuthorization({
			audit: event => { audits.push(event as unknown as Record<string, unknown>) },
			scope: () => ({ ...scope }), assertCurrent: () => {},
			facts: async () => structuredClone(facts), policy: async () => structuredClone(policy),
			userMessages: () => [{ id: 'user', text: '查看面板' }],
			confirm: r => { request = r },
			permissionMode: () => options.mode,
			authzSignalHints: req => {
				hintQueries.push({ origin: req.origin, categories: [...req.categories] })
				const grant = { session: false, forever: false }
				for (const category of req.categories) {
					if (req.origin !== '' && sessionHost.has(req.origin + '|' + category)) grant.session = true
					if (req.origin !== '' && store.hasWebsiteGrant(ACCOUNT, req.origin, category)) grant.forever = true
				}
				return { grant, deniedThisTurn: false }
			},
			websiteSessionGrant: { add: (origin, category) => { writes.session++; sessionHost.add(origin + '|' + category) } },
			websiteForeverGrant: { add: (origin, category) => { writes.forever++; store.addWebsiteGrant(ACCOUNT, origin, category) } },
			retryDelay: async () => {},
		})
		return {
			auth, scope, facts, audits, writes, hintQueries,
			get request() { return request }, get effects() { return effects },
			setTarget(name: string) { facts.name = name; facts.display = { pageTitle: '面板', targetLabel: name } },
			/** 重启模拟：同一文件上的全新 store 实例（冷缓存）。 */
			restartStore() { store = createRememberedGrantsStore({ filePath: join(dir, 'remembered-grants.json') }) },
			storeHas: (origin: string, category: 'outbound' | 'script' | 'upload') => store.hasWebsiteGrant(ACCOUNT, origin, category),
			sessionHas: (origin: string, category: 'outbound' | 'script' | 'upload') => sessionHost.has(origin + '|' + category),
			arrangeSessionGrant: (origin: string, category: 'outbound' | 'script' | 'upload') => sessionHost.add(origin + '|' + category),
			clearRequest() { request = undefined },
			dispatch: async () => ++effects,
			dispose() { rmSync(dir, { recursive: true, force: true }) },
		}
	}
	async function pendingOf(f: ReturnType<typeof grantFixture>) {
		for (let i = 0; i < 50 && !f.request; i++) await new Promise(r => setTimeout(r, 1))
		expect(f.request).toBeDefined()
		return f.request!
	}
	function auditOf(f: ReturnType<typeof grantFixture>, result: string): Record<string, unknown> {
		const event = f.audits.find(e => e.result === result)
		expect(event, `audit ${result} must exist`).toBeDefined()
		return event!
	}
	/** 多次派发后的最新一条审计（dispatching/dispatched 每次动作都追加）。 */
	function lastAuditOf(f: ReturnType<typeof grantFixture>, result: string): Record<string, unknown> {
		const event = [...f.audits].reverse().find(e => e.result === result)
		expect(event, `audit ${result} must exist`).toBeDefined()
		return event!
	}

	test('三档之一 允许一次：不落库（无任何写入，AUTHZ-GRANT-01）', async () => {
		const f = grantFixture({ mode: 'allow-all' })
		try {
			const run = f.auth.perform(['evaluate', 'document.title'], f.dispatch)
			const req = await pendingOf(f)
			expect(req.browserAction.card?.variant).toBe('external')
			expect(req.browserAction.card?.scope).toBe('rememberable')
			f.auth.resolve(req.requestId, f.scope, { allowed: true, actionDigest: req.actionDigest })
			expect(await run).toBe(1)
			expect(f.writes).toMatchObject({ session: 0, forever: 0 })
			expect(f.sessionHas(ORIGIN, 'script')).toBe(false)
			expect(f.storeHas(ORIGIN, 'script')).toBe(false)
		} finally { f.dispose() }
	})

	test('三档之二 这次对话都允许：会话级写入、本会话免问（AUTHZ-GRANT-01 session 档，审计 model:grant:session）', async () => {
		const f = grantFixture({ mode: 'allow-all' })
		try {
			const run = f.auth.perform(['evaluate', 'document.title'], f.dispatch)
			const req = await pendingOf(f)
			// hints 收到的查询维度：evaluate → script 类别、顶层受信 origin。
			expect(f.hintQueries).toEqual([{ origin: ORIGIN, categories: ['script'] }])
			f.auth.resolve(req.requestId, f.scope, { allowed: true, alwaysAllow: true, actionDigest: req.actionDigest })
			expect(await run).toBe(1)
			// 会话级落位（内存宿主），持久库未动。
			expect(f.writes).toMatchObject({ session: 1, forever: 0 })
			expect(f.sessionHas(ORIGIN, 'script')).toBe(true)
			expect(f.storeHas(ORIGIN, 'script')).toBe(false)
			// 本会话的后续同类动作免问直接派发。
			f.clearRequest()
			expect(await f.auth.perform(['evaluate', 'window.writes++'], f.dispatch)).toBe(2)
			expect(f.request).toBeUndefined()
			expect(lastAuditOf(f, 'dispatching')).toMatchObject({ reason: 'model:grant:session', reasonKey: 'grant:session', blacklistItem: 'script' })
		} finally { f.dispose() }
	})

	test('三档之三 始终允许：真库写入、跨「重启」（新 store 实例）仍免问（AUTHZ-GRANT-01 forever 档，审计 model:grant:forever）', async () => {
		const f = grantFixture({ mode: 'ask' })
		try {
			const run = f.auth.perform(['evaluate', 'document.title'], f.dispatch)
			const req = await pendingOf(f)
			f.auth.resolve(req.requestId, f.scope, { allowed: true, alwaysAllow: true, persistent: true, actionDigest: req.actionDigest })
			expect(await run).toBe(1)
			// forever 档只写持久库，会话级未动。
			expect(f.writes).toMatchObject({ session: 0, forever: 1 })
			expect(f.storeHas(ORIGIN, 'script')).toBe(true)
			expect(f.sessionHas(ORIGIN, 'script')).toBe(false)
			f.clearRequest()
			expect(await f.auth.perform(['evaluate', 'window.writes++'], f.dispatch)).toBe(2)
			expect(f.request).toBeUndefined()
			expect(lastAuditOf(f, 'dispatching')).toMatchObject({ reason: 'model:grant:forever', reasonKey: 'grant:forever' })
			// 重启模拟：同一文件上的全新实例（内存宿主仍空）——forever 免问。
			f.restartStore()
			f.clearRequest()
			expect(await f.auth.perform(['evaluate', 'window.writes++'], f.dispatch)).toBe(3)
			expect(f.request).toBeUndefined()
			expect(lastAuditOf(f, 'dispatching')).toMatchObject({ reason: 'model:grant:forever' })
		} finally { f.dispose() }
	})

	test('GRANT-02 伪造档位被拒：前六项资金卡与拒绝后的两键卡上 alwaysAllow/persistent 一律拒收、不消费', async () => {
		const f = grantFixture({ mode: 'allow-all' })
		try {
			// 前六项（资金）：卡面没有记住档位。
			f.setTarget('立即充值')
			const funds = f.auth.perform(['click', '@e1'], f.dispatch)
			const fundsCard = await pendingOf(f)
			expect(fundsCard.browserAction.card?.scope).toBe('once')
			expect(f.auth.resolve(fundsCard.requestId, f.scope, { allowed: true, alwaysAllow: true, actionDigest: fundsCard.actionDigest })).toBe(false)
			expect(f.auth.resolve(fundsCard.requestId, f.scope, { allowed: true, alwaysAllow: true, persistent: true, actionDigest: fundsCard.actionDigest })).toBe(false)
			expect(f.request).toBe(fundsCard)
			expect(f.writes).toMatchObject({ session: 0, forever: 0 })
			f.auth.resolve(fundsCard.requestId, f.scope, { allowed: false, actionDigest: fundsCard.actionDigest })
			await expect(funds).rejects.toThrow('denied')
			// 可记动作被本回合拒绝后压成两键卡：记住档位同样不再提供。
			f.clearRequest()
			f.setTarget('收起产品面板')
			const first = f.auth.perform(['evaluate', 'document.title'], f.dispatch)
			const firstCard = await pendingOf(f)
			expect(firstCard.browserAction.card?.scope).toBe('rememberable')
			f.auth.resolve(firstCard.requestId, f.scope, { allowed: false, actionDigest: firstCard.actionDigest })
			await expect(first).rejects.toThrow('denied')
			f.clearRequest()
			const second = f.auth.perform(['evaluate', 'document.title'], f.dispatch)
			const secondCard = await pendingOf(f)
			expect(secondCard.browserAction.card?.scope).toBe('once')
			expect(f.auth.resolve(secondCard.requestId, f.scope, { allowed: true, alwaysAllow: true, actionDigest: secondCard.actionDigest })).toBe(false)
			expect(f.auth.resolve(secondCard.requestId, f.scope, { allowed: true, alwaysAllow: true, persistent: true, actionDigest: secondCard.actionDigest })).toBe(false)
			expect(f.request).toBe(secondCard)
			f.auth.resolve(secondCard.requestId, f.scope, { allowed: true, actionDigest: secondCard.actionDigest })
			expect(await second).toBe(1)
			expect(f.writes).toMatchObject({ session: 0, forever: 0 })
		} finally { f.dispose() }
	})

	test('本回合明确拒绝 > 记住的授权（拒绝恒压）：会话内写入记住后同回合仍出卡（OR 语义）', async () => {
		const f = grantFixture({ mode: 'allow-all' })
		try {
			// 先拒绝一次（回合拒绝清单记下该命令）。
			const denied = f.auth.perform(['evaluate', 'document.title'], f.dispatch)
			const card1 = await pendingOf(f)
			f.auth.resolve(card1.requestId, f.scope, { allowed: false, actionDigest: card1.actionDigest })
			await expect(denied).rejects.toThrow('denied')
			// 布置：记住档位在本回合内写入会话宿主（与卡面批准走的是同一个
			// 宿主 —— 「先记住、后拒绝」的同回合序列）。
			f.arrangeSessionGrant(ORIGIN, 'script')
			expect(f.sessionHas(ORIGIN, 'script')).toBe(true)
			f.clearRequest()
			// 同一回合再来：记住的授权存在，但拒绝恒压 → 仍出卡（两键）。
			const run2 = f.auth.perform(['evaluate', 'document.title'], f.dispatch)
			const card2 = await pendingOf(f)
			expect(card2.requestId).not.toBe(card1.requestId)
			expect(auditOf(f, 'confirmation_requested')).toMatchObject({ reasonKey: 'blacklist:script', blacklistItem: 'script' })
			// 两键卡上伪造记住档位被拒（GRANT-02），拒绝按钮照常工作。
			expect(f.auth.resolve(card2.requestId, f.scope, { allowed: true, alwaysAllow: true, actionDigest: card2.actionDigest })).toBe(false)
			f.auth.resolve(card2.requestId, f.scope, { allowed: false, actionDigest: card2.actionDigest })
			await expect(run2).rejects.toThrow('denied')
			expect(f.effects).toBe(0)
		} finally { f.dispose() }
	})

	// ---------------------------------------------------------------
	// 审查修复（upload 授权查询类别隔离）：两阶段判定的反向用例 —— hints
	// 只按模型命中项的单类别查询（可记类别与 RECORDABLE_ITEMS 一一对应）。
	// 此前 upload 的授权查询合并 ['outbound','upload']、多类别取 OR，只记住
	// 其中一类时另一类同站动作被错误放行（不再出卡），违反「记住维度 =
	// 账号 + 网站 + 动作类别」。
	// ---------------------------------------------------------------
	test('类别隔离 outbound→upload（会话级）：只记 outbound，upload「选择文件」仍出 blacklist:upload 卡', async () => {
		const f = grantFixture({ mode: 'allow-all' })
		try {
			// 布置：发布评论（外发词命中 outbound）→「这次对话都允许」写会话级。
			f.setTarget('发布评论')
			const outbound = f.auth.perform(['click', '@e1'], f.dispatch)
			const outboundCard = await pendingOf(f)
			expect(auditOf(f, 'confirmation_requested')).toMatchObject({ reasonKey: 'blacklist:outbound', blacklistItem: 'outbound' })
			f.auth.resolve(outboundCard.requestId, f.scope, { allowed: true, alwaysAllow: true, actionDigest: outboundCard.actionDigest })
			expect(await outbound).toBe(1)
			expect(f.sessionHas(ORIGIN, 'outbound')).toBe(true)
			expect(f.storeHas(ORIGIN, 'outbound')).toBe(false)
			// upload「选择文件」（upload 命中）：只记住 outbound 盖不过 upload → 仍出可记卡。
			f.clearRequest()
			f.setTarget('选择文件')
			const upload = f.auth.perform(['upload', '@e1', '/tmp/owned-fixture'], f.dispatch)
			const uploadCard = await pendingOf(f)
			// hints 只按命中类别单查（不再合并 ['outbound','upload']）。
			expect(f.hintQueries.at(-1)).toEqual({ origin: ORIGIN, categories: ['upload'] })
			expect(lastAuditOf(f, 'confirmation_requested')).toMatchObject({ reasonKey: 'blacklist:upload', blacklistItem: 'upload' })
			expect(uploadCard.browserAction.card?.scope).toBe('rememberable')
			f.auth.resolve(uploadCard.requestId, f.scope, { allowed: true, actionDigest: uploadCard.actionDigest })
			expect(await upload).toBe(2)
			// 允许一次不落库：upload 类别仍无授权。
			expect(f.sessionHas(ORIGIN, 'upload')).toBe(false)
			expect(f.storeHas(ORIGIN, 'upload')).toBe(false)
		} finally { f.dispose() }
	})

	test('类别隔离 outbound→upload（持久）：只记 outbound（真库），upload「选择文件」仍出 blacklist:upload 卡', async () => {
		const f = grantFixture({ mode: 'ask' })
		try {
			f.setTarget('发布评论')
			const outbound = f.auth.perform(['click', '@e1'], f.dispatch)
			const outboundCard = await pendingOf(f)
			f.auth.resolve(outboundCard.requestId, f.scope, { allowed: true, alwaysAllow: true, persistent: true, actionDigest: outboundCard.actionDigest })
			expect(await outbound).toBe(1)
			expect(f.storeHas(ORIGIN, 'outbound')).toBe(true)
			expect(f.sessionHas(ORIGIN, 'outbound')).toBe(false)
			f.clearRequest()
			f.setTarget('选择文件')
			const upload = f.auth.perform(['upload', '@e1', '/tmp/owned-fixture'], f.dispatch)
			const uploadCard = await pendingOf(f)
			expect(f.hintQueries.at(-1)).toEqual({ origin: ORIGIN, categories: ['upload'] })
			expect(lastAuditOf(f, 'confirmation_requested')).toMatchObject({ reasonKey: 'blacklist:upload', blacklistItem: 'upload' })
			f.auth.resolve(uploadCard.requestId, f.scope, { allowed: false, actionDigest: uploadCard.actionDigest })
			await expect(upload).rejects.toThrow('denied')
			expect(f.effects).toBe(1)
		} finally { f.dispose() }
	})

	test('类别隔离 upload→outbound：只记 upload，upload「发送附件」（外发词标签）仍出 blacklist:outbound 卡', async () => {
		const f = grantFixture({ mode: 'allow-all' })
		try {
			// 布置：upload「选择文件」→「这次对话都允许」写会话级 upload 授权。
			f.setTarget('选择文件')
			const first = f.auth.perform(['upload', '@e1', '/tmp/owned-fixture'], f.dispatch)
			const firstCard = await pendingOf(f)
			expect(auditOf(f, 'confirmation_requested')).toMatchObject({ reasonKey: 'blacklist:upload', blacklistItem: 'upload' })
			f.auth.resolve(firstCard.requestId, f.scope, { allowed: true, alwaysAllow: true, actionDigest: firstCard.actionDigest })
			expect(await first).toBe(1)
			expect(f.sessionHas(ORIGIN, 'upload')).toBe(true)
			// 同站 upload「发送附件」按外发词命中 outbound —— 只记 upload 盖不过 outbound。
			f.clearRequest()
			f.setTarget('发送附件')
			const second = f.auth.perform(['upload', '@e1', '/tmp/owned-fixture'], f.dispatch)
			const secondCard = await pendingOf(f)
			expect(f.hintQueries.at(-1)).toEqual({ origin: ORIGIN, categories: ['outbound'] })
			expect(lastAuditOf(f, 'confirmation_requested')).toMatchObject({ reasonKey: 'blacklist:outbound', blacklistItem: 'outbound' })
			f.auth.resolve(secondCard.requestId, f.scope, { allowed: false, actionDigest: secondCard.actionDigest })
			await expect(second).rejects.toThrow('denied')
			expect(f.effects).toBe(1)
		} finally { f.dispose() }
	})

	test('类别隔离端到端：upload「发送附件」始终允许（真库）后，「选择文件」仍出卡；同类「发送附件」免问（对照）', async () => {
		const f = grantFixture({ mode: 'ask' })
		try {
			// 「发送附件」出 outbound 可记卡 → 始终允许写真库。
			f.setTarget('发送附件')
			const send = f.auth.perform(['upload', '@e1', '/tmp/owned-fixture'], f.dispatch)
			const sendCard = await pendingOf(f)
			expect(auditOf(f, 'confirmation_requested')).toMatchObject({ reasonKey: 'blacklist:outbound', blacklistItem: 'outbound' })
			// hints 单类别查询：upload 动词按命中项只查 outbound。
			expect(f.hintQueries).toEqual([{ origin: ORIGIN, categories: ['outbound'] }])
			f.auth.resolve(sendCard.requestId, f.scope, { allowed: true, alwaysAllow: true, persistent: true, actionDigest: sendCard.actionDigest })
			expect(await send).toBe(1)
			expect(f.storeHas(ORIGIN, 'outbound')).toBe(true)
			// 对照：同类（outbound 命中）的 upload 免问直接派发 —— 隔离不是全局失效。
			f.clearRequest()
			expect(await f.auth.perform(['upload', '@e2', '/tmp/owned-fixture'], f.dispatch)).toBe(2)
			expect(f.request).toBeUndefined()
			expect(lastAuditOf(f, 'dispatching')).toMatchObject({ reason: 'model:grant:forever', reasonKey: 'grant:forever', blacklistItem: 'outbound' })
			// 「选择文件」是另一类别（upload 命中）——旧合并查询下这里被错误放行，
			// 修复后仍出可记卡。
			f.clearRequest()
			f.setTarget('选择文件')
			const pick = f.auth.perform(['upload', '@e1', '/tmp/owned-fixture'], f.dispatch)
			const pickCard = await pendingOf(f)
			expect(f.hintQueries.at(-1)).toEqual({ origin: ORIGIN, categories: ['upload'] })
			expect(lastAuditOf(f, 'confirmation_requested')).toMatchObject({ reasonKey: 'blacklist:upload', blacklistItem: 'upload' })
			f.auth.resolve(pickCard.requestId, f.scope, { allowed: false, actionDigest: pickCard.actionDigest })
			await expect(pick).rejects.toThrow('denied')
			expect(f.effects).toBe(2)
		} finally { f.dispose() }
	})
})

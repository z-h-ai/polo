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
import { BrowserActionAuthorization, browserActionDigest, type BrowserActionConfirmation, type BrowserActionFacts, type BrowserActionScope } from '../browser-action-authorization'
import type { PermissionMode } from '../mode-types'
import { defaultBrowserPolicy } from '../../admin/browser-policy-contract'
import { setupI18n } from '../../i18n/index.ts'
setupI18n()

const sid = '11111111-1111-4111-8111-111111111111'
type AuthzHints = { grant: { session: boolean; forever: boolean }; deniedThisTurn: boolean }

interface WiringOptions {
	mode?: PermissionMode | undefined
	hints?: () => AuthzHints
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
		userMessages: () => [{ id: 'user', text: '查看面板' }],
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
	test('完全访问：认不出的 drag 无卡执行，审计 model:allow-all-other（黑名单制放行 OTHER）', async () => {
		const f = wiringFixture({ mode: 'allow-all' })
		expect(await f.auth.perform(['drag', '@e1', '@e2'], f.dispatch)).toBe(1)
		expect(f.request).toBeUndefined()
		expect(f.effects).toBe(1)
		expect(auditOf(f, 'dispatching')).toMatchObject({ reason: 'model:allow-all-other', reasonKey: 'other:allow-all' })
		expect(auditOf(f, 'dispatched')).toMatchObject({ reason: 'model:allow-all-other' })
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

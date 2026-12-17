import {expect,test} from 'bun:test'
import {SessionManager} from '../SessionManager'
import {BrowserActionAuthorization,browserActionDigest,type BrowserActionConfirmation,type BrowserActionScope} from '@polo-ai/shared/agent/browser-action-authorization'
import {defaultBrowserPolicy} from '@polo-ai/shared/admin/browser-policy-contract'
import {requiresInteractiveConfirmation} from '../browser-local-grants'
const scope={accountId:'a',productSpaceId:'p',sessionId:'s',generation:1}
function fixture(){const manager=new SessionManager() as any;let native=0,legacy=0;const id='browser-action-owned';manager.pendingPermissionRequests.set(id,{sessionId:'s',type:'browser_action',browserScope:scope,actionDigest:'original'});manager.browserActionAuthorizations.set('s',{resolve:(requestId:string,actualScope:unknown,decision:unknown)=>{expect(requestId).toBe(id);expect(actualScope).toEqual(scope);expect(decision).toEqual({allowed:true,alwaysAllow:false,actionDigest:'original'});native++;return true}});manager.sessions.set('s',{agent:{respondToPermission(){legacy++}}});return{manager,id,get native(){return native},get legacy(){return legacy}}}
for(const [description,sessionId,digest,alwaysAllow,extra]of [ ['cross-session','other','original',false,{}],['wrong-digest','s','bad',false,{}],['broad-grant','s','original',true,{}],['remember-window','s','original',false,{rememberForMinutes:10}] ]as const)test('browser confirmation RPC rejects '+description+' without consuming the original',()=>{const f=fixture();expect(f.manager.respondToPermission(sessionId,f.id,true,alwaysAllow,{browserActionDigest:digest,...extra})).toBe(false);expect(f.manager.pendingPermissionRequests.has(f.id)).toBe(true);expect(f.native).toBe(0);expect(f.legacy).toBe(0)})
test('only the exact response reaches Host once; repeated and unknown responses never fall through',()=>{const f=fixture();expect(f.manager.respondToPermission('s',f.id,true,false,{browserActionDigest:'original'})).toBe(true);expect(f.native).toBe(1);expect(f.manager.respondToPermission('s',f.id,true,false,{browserActionDigest:'original'})).toBe(false);expect(f.manager.respondToPermission('s','browser-action-forged',true,false,{browserActionDigest:'original'})).toBe(false);expect(f.native).toBe(1);expect(f.legacy).toBe(0)})
test('a loopback confirmation card answered through the exact RPC plumbing reaches the Host grant once',async()=>{
	const manager=new SessionManager() as any
	const localScope:BrowserActionScope={accountId:'a',productSpaceId:'11111111-1111-4111-8111-111111111111',sessionId:'s',generation:1}
	const policy={productSpaceId:localScope.productSpaceId,configVersion:'1',policy:defaultBrowserPolicy(),policyDigest:''};policy.policyDigest=browserActionDigest(policy.policy)
	let confirmed:BrowserActionConfirmation|undefined,dispatched=0
	const auth=new BrowserActionAuthorization({
		scope:()=>({...localScope}),
		assertCurrent:()=>{},
		facts:async()=>({browserId:'b',documentId:'d',url:'http://127.0.0.1:5173/',frameUrl:'http://127.0.0.1:5173/',connected:true,tag:'button',role:'button',name:'计算',href:'',inputType:'',formText:'',fields:{},hasInlineMutation:false}),
		policy:async()=>structuredClone(policy),
		userMessages:()=>[{id:'user',text:'点测一下本机页面'}],
		confirm:r=>{confirmed=r;manager.pendingPermissionRequests.set(r.requestId,{sessionId:'s',type:'browser_action',browserScope:localScope,actionDigest:r.actionDigest})}
	})
	manager.browserActionAuthorizations.set('s',auth)
	const run=auth.perform(['click','@e1'],async()=>++dispatched)
	for(let i=0;i<50&&!confirmed;i++)await new Promise(r=>setTimeout(r,1))
	expect(confirmed).toBeDefined()
	expect(confirmed!.browserAction.fields.some(([label])=>label==='说明')).toBe(true)
	expect(dispatched).toBe(0)
	expect(manager.respondToPermission('s',confirmed!.requestId,true,false,{browserActionDigest:confirmed!.actionDigest})).toBe(true)
	expect(await run).toBe(1)
	expect(dispatched).toBe(1)
	expect(manager.respondToPermission('s',confirmed!.requestId,true,false,{browserActionDigest:confirmed!.actionDigest})).toBe(false)
	expect(dispatched).toBe(1)
})
// POO-378 U6: the alwaysAllow passthrough, wired exactly like the production
// SessionManager browser block — confirm records the unattended guard and
// whether the card OFFERED the session grant (scope 'turnAndSession'), the
// grant store is the SessionManager member, and respondToPermission forwards.
function wiredFixture(targetName: string, turnSource: string | undefined = 'desktop', hidden = false, url = 'http://127.0.0.1:5173/') {
	const manager = new SessionManager() as any
	const localScope: BrowserActionScope = { accountId: 'a', productSpaceId: '11111111-1111-4111-8111-111111111111', sessionId: 's', generation: 1 }
	const policy = { productSpaceId: localScope.productSpaceId, configVersion: '1', policy: defaultBrowserPolicy(), policyDigest: '' }; policy.policyDigest = browserActionDigest(policy.policy)
	let confirmed: BrowserActionConfirmation | undefined
	const auth = new BrowserActionAuthorization({
		scope: () => ({ ...localScope }),
		assertCurrent: () => {},
		facts: async () => ({ browserId: 'b', documentId: 'd', url, frameUrl: url, connected: true, tag: 'button', role: 'button', name: targetName, href: '', inputType: '', formText: '', fields: {}, hasInlineMutation: false }),
		policy: async () => structuredClone(policy),
		userMessages: () => [{ id: 'user', text: '点测一下本机页面' }],
		confirm: r => {
			if (requiresInteractiveConfirmation(turnSource, hidden)) throw new Error('Browser action requires an interactive user confirmation')
			manager.pendingPermissionRequests.set(r.requestId, { sessionId: 's', type: 'browser_action', browserScope: r.scope, actionDigest: r.actionDigest, offersSessionGrant: r.browserAction.card?.scope === 'turnAndSession' })
			confirmed = r
		},
		sessionGrant: {
			has: (origin: string) => manager.browserLocalSessionGrants.has('s', origin),
			add: (origin: string) => manager.browserLocalSessionGrants.add('s', origin),
		},
	})
	manager.browserActionAuthorizations.set('s', auth)
	return { manager, auth, get confirmed() { return confirmed } }
}
const waitForCard = async (fixture: ReturnType<typeof wiredFixture>) => { for (let i = 0; i < 50 && !fixture.confirmed; i++) await new Promise(r => setTimeout(r, 1)); return fixture.confirmed! }
test('always-allow reaches the Host grant only for a card that offered it', async () => {
	const f = wiredFixture('计算')
	const run = f.auth.perform(['click', '@e1'], async () => 1)
	const card = await waitForCard(f)
	expect(card.browserAction.card?.scope).toBe('turnAndSession')
	expect(f.manager.respondToPermission('s', card.requestId, true, true, { browserActionDigest: card.actionDigest })).toBe(true)
	expect(await run).toBe(1)
	// The grant lives in the SessionManager store, written by the shared layer
	// through deps.sessionGrant.add — keyed by the trusted top-level origin.
	expect(f.manager.browserLocalSessionGrants.has('s', 'http://127.0.0.1:5173')).toBe(true)
	expect(f.manager.pendingPermissionRequests.has(card.requestId)).toBe(false)
	// The "only": a dangerous-word local card (scope alwaysAsk) never offered
	// the session grant, so alwaysAllow is refused without consuming it.
	const d = wiredFixture('提交')
	const dRun = d.auth.perform(['click', '@e1'], async () => 2)
	const dCard = await waitForCard(d)
	expect(dCard.browserAction.card?.scope).toBe('alwaysAsk')
	expect(d.manager.respondToPermission('s', dCard.requestId, true, true, { browserActionDigest: dCard.actionDigest })).toBe(false)
	expect(d.manager.pendingPermissionRequests.has(dCard.requestId)).toBe(true)
	expect(d.manager.browserLocalSessionGrants.has('s', 'http://127.0.0.1:5173')).toBe(false)
	// unwind: the pending card still accepts a plain allow (no dangling timer)
	expect(d.manager.respondToPermission('s', dCard.requestId, true, false, { browserActionDigest: dCard.actionDigest })).toBe(true)
	expect(await dRun).toBe(2)
})
test('deny with alwaysAllow is refused', async () => {
	const f = wiredFixture('计算')
	const run = f.auth.perform(['click', '@e1'], async () => 1)
	const card = await waitForCard(f)
	expect(f.manager.respondToPermission('s', card.requestId, false, true, { browserActionDigest: card.actionDigest })).toBe(false)
	expect(f.manager.pendingPermissionRequests.has(card.requestId)).toBe(true)
	expect(f.manager.browserLocalSessionGrants.has('s', 'http://127.0.0.1:5173')).toBe(false)
	// unwind: the card was NOT consumed by the refused deny+alwaysAllow
	expect(f.manager.respondToPermission('s', card.requestId, true, false, { browserActionDigest: card.actionDigest })).toBe(true)
	expect(await run).toBe(1)
})
test('an unattended session is refused without a pending card', async () => {
	const f = wiredFixture('计算', 'messaging', false)
	const run = f.auth.perform(['click', '@e1'], async () => 1)
	// The confirm guard throws (pre-existing baseline behavior: the executor's
	// abort() settles the promise first, so the model sees the neutral denial).
	await expect(run).rejects.toThrow('Browser action denied or cancelled before dispatch')
	// The refusal happened BEFORE anything was enqueued or granted.
	expect(f.manager.pendingPermissionRequests.size).toBe(0)
	expect(f.manager.browserLocalSessionGrants.has('s', 'http://127.0.0.1:5173')).toBe(false)
})
// POO-400 rules 7/8 (EXT-08/EXT-12 server half): an EXTERNAL page card —
// scope 'once', it never offers (and never earns) any session grant; the
// production respondToPermission wiring must refuse alwaysAllow without
// consuming it, dispatch on a plain allow, and an unattended session must be
// refused without any pending card.
const EXTERNAL_ORIGIN = 'https://bailian.example.com'
function externalFixture(targetName = '收起产品面板', turnSource: string | undefined = 'desktop') {
	return wiredFixture(targetName, turnSource, false, EXTERNAL_ORIGIN + '/')
}
test('an external card refuses alwaysAllow and dispatches on a plain allow', async () => {
	const f = externalFixture()
	const run = f.auth.perform(['click', '@e1'], async () => 1)
	const card = await waitForCard(f)
	// The external presentation: variant 'external', once-only scope.
	expect(card.browserAction.card?.variant).toBe('external')
	expect(card.browserAction.card?.scope).toBe('once')
	// alwaysAllow is refused WITHOUT consuming the card and without a grant.
	expect(f.manager.respondToPermission('s', card.requestId, true, true, { browserActionDigest: card.actionDigest })).toBe(false)
	expect(f.manager.pendingPermissionRequests.has(card.requestId)).toBe(true)
	expect(f.manager.browserLocalSessionGrants.has('s', EXTERNAL_ORIGIN)).toBe(false)
	// The plain allow consumes it and dispatches.
	expect(f.manager.respondToPermission('s', card.requestId, true, false, { browserActionDigest: card.actionDigest })).toBe(true)
	expect(await run).toBe(1)
	expect(f.manager.browserLocalSessionGrants.has('s', EXTERNAL_ORIGIN)).toBe(false)
})
test('an unattended session refuses an external blocked action without a pending card', async () => {
	const f = externalFixture('收起产品面板', 'messaging')
	const run = f.auth.perform(['click', '@e1'], async () => 1)
	await expect(run).rejects.toThrow('Browser action denied or cancelled before dispatch')
	expect(f.manager.pendingPermissionRequests.size).toBe(0)
	expect(f.manager.browserLocalSessionGrants.has('s', EXTERNAL_ORIGIN)).toBe(false)
})

import {expect,test} from 'bun:test'
import {SessionManager} from '../SessionManager'
import {BrowserActionAuthorization,browserActionDigest,type BrowserActionConfirmation,type BrowserActionScope} from '@polo-ai/shared/agent/browser-action-authorization'
import {defaultBrowserPolicy} from '@polo-ai/shared/admin/browser-policy-contract'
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

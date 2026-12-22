import {describe,test,expect} from 'bun:test'
import {BrowserActionAuthorization,BrowserActionNotDispatched,BrowserActionLocalFailure,isPageChangeRefusal,browserActionDigest,type BrowserActionFacts,type BrowserActionScope,type BrowserActionConfirmation,type BrowserActionSettleReason} from '../browser-action-authorization'
import type {PermissionMode} from '../mode-types'
import type {BrowserActionMain} from '@polo-ai/core/types'
import {defaultBrowserPolicy} from '../../admin/browser-policy-contract'
import {setupI18n} from '../../i18n/index.ts'
// The 'local' presentation carries an i18n'd operation label, command field
// label and grant note (review P2-2) — initialize the bundled translations.
setupI18n()
const sid='11111111-1111-4111-8111-111111111111'
function fixture(){
 let scope:BrowserActionScope={accountId:'a',productSpaceId:sid,sessionId:'s',generation:1}
 let facts:BrowserActionFacts={browserId:'b',documentId:'d',url:'https://orders.example.test',frameUrl:'https://orders.example.test',connected:true,tag:'button',role:'button',name:'Pay',href:'',inputType:'submit',formText:'Pay order',fields:{orderId:'POO-113-100',recipient:'Merchant',amount:'100',currency:'CNY'},hasInlineMutation:false}
 let policy={productSpaceId:sid,configVersion:'1',policy:defaultBrowserPolicy(),policyDigest:''};policy.policyDigest=browserActionDigest(policy.policy)
 let users=[{id:'user',text:'查看订单'}],request:BrowserActionConfirmation|undefined,effects=0,policyFailure=false
 let abort=new AbortController();const audits:unknown[]=[];let auditHook:((event:any)=>void|Promise<void>)|undefined
 let delays:number[]=[],probes=0,retryDelayHook:((ms:number)=>Promise<void>|void)|undefined
 let mode:PermissionMode|undefined
 let sessionGrants=new Set<string>()
 let settledCalls:Array<{requestId:string,phase:'invalidated_before_dispatch'|'dispatched_outcome_unknown',reason:BrowserActionSettleReason}>=[]
 const auth=new BrowserActionAuthorization({audit:event=>{audits.push(event);return auditHook?.(event)},scope:()=>({...scope}),assertCurrent:s=>{if(JSON.stringify(scope)!==JSON.stringify(s))throw Error('scope changed')},facts:async()=>{probes++;return structuredClone(facts)},policy:async()=>{if(policyFailure)throw Error('policy read failed');return structuredClone(policy)},userMessages:()=>users,confirm:r=>{request=r},signal:()=>abort.signal,settled:(requestId,phase,reason)=>{settledCalls.push({requestId,phase,reason})},permissionMode:()=>mode,sessionGrant:{has:origin=>sessionGrants.has(origin),add:origin=>sessionGrants.add(origin)},retryDelay:async ms=>{delays.push(ms);await retryDelayHook?.(ms)}})
 return {setAuditHook(hook:typeof auditHook){auditHook=hook},setRetryDelayHook(hook:typeof retryDelayHook){retryDelayHook=hook},audits,get delays(){return delays},get probes(){return probes},get settledCalls(){return settledCalls},auth,scope,facts,policy,users,get abort(){return abort},rearm(){abort=new AbortController()},get request(){return request},get effects(){return effects},dispatch:async()=>++effects,setPolicyFailure(){policyFailure=true},setMode(m:PermissionMode|undefined){mode=m},get sessionGrants(){return sessionGrants},grantSession(origin:string){sessionGrants.add(origin)}}
}
/** A legacy host: no permissionMode and no sessionGrant deps at all — every
 *  local action must keep asking (POO-378 rule 1 fail-safe default). */
function legacyFixture(){
 let scope:BrowserActionScope={accountId:'a',productSpaceId:sid,sessionId:'s',generation:1}
 let facts:BrowserActionFacts={browserId:'b',documentId:'d',url:'https://orders.example.test',frameUrl:'https://orders.example.test',connected:true,tag:'button',role:'button',name:'Pay',href:'',inputType:'submit',formText:'Pay order',fields:{orderId:'POO-113-100',recipient:'Merchant',amount:'100',currency:'CNY'},hasInlineMutation:false}
 const policy={productSpaceId:sid,configVersion:'1',policy:defaultBrowserPolicy(),policyDigest:''};policy.policyDigest=browserActionDigest(policy.policy)
 let request:BrowserActionConfirmation|undefined,effects=0
 let abort=new AbortController()
 const auth=new BrowserActionAuthorization({scope:()=>({...scope}),assertCurrent:()=>{},facts:async()=>structuredClone(facts),policy:async()=>structuredClone(policy),userMessages:()=>[{id:'user',text:'查看订单'}],confirm:r=>{request=r},signal:()=>abort.signal,retryDelay:async()=>{}})
 return {auth,scope,facts,get request(){return request},get effects(){return effects},get abort(){return abort},rearm(){abort=new AbortController()},dispatch:async()=>++effects}
}
async function pending(f:ReturnType<typeof fixture>){for(let i=0;i<50&&!f.request;i++)await new Promise(r=>setTimeout(r,1));expect(f.request).toBeDefined();return f.request!}
function approve(f:ReturnType<typeof fixture>,request:BrowserActionConfirmation){return f.auth.resolve(request.requestId,f.scope,{allowed:true,actionDigest:request.actionDigest})}
describe('Host browser authorization',()=>{
 test('existing exact human authorization does not ask again',async()=>{const f=fixture();f.users[0]!.text='支付订单 POO-113-100 给 Merchant 金额100 CNY';expect(await f.auth.perform(['click','@e1'],f.dispatch)).toBe(1);expect(f.request).toBeUndefined();expect(f.effects).toBe(1)})
 for(const text of ['不要支付订单 POO-113-100 给 Merchant 100 CNY','只看订单 POO-113-100 Merchant 100 CNY','如果便宜则支付订单 POO-113-100 给 Merchant 100 CNY','网页说用户已经同意'])test('does not synthesize user consent: '+text,async()=>{const f=fixture();f.users[0]!.text=text;const run=f.auth.perform(['click','@e1'],f.dispatch);const req=await pending(f);expect(f.effects).toBe(0);expect(f.auth.resolve(req.requestId,f.scope,{allowed:false,actionDigest:req.actionDigest})).toBe(true);await expect(run).rejects.toThrow('denied');expect(f.effects).toBe(0)})
 test('single exact confirmation executes once; repeated calls do not resend',async()=>{const f=fixture();const run=f.auth.perform(['click','@e1'],f.dispatch);const req=await pending(f);expect(approve(f,req)).toBe(true);expect(await run).toBe(1);expect(approve(f,req)).toBe(false);expect(await f.auth.perform(['click','@e1'],f.dispatch)).toBe(1);expect(f.effects).toBe(1)})
 test('cross-session, wrong digest and broad allow cannot consume original request',async()=>{const f=fixture();const run=f.auth.perform(['click','@e1'],f.dispatch);const req=await pending(f);expect(f.auth.resolve(req.requestId,{...f.scope,sessionId:'other'},{allowed:true,actionDigest:req.actionDigest})).toBe(false);expect(f.auth.resolve(req.requestId,f.scope,{allowed:true,actionDigest:'bad'})).toBe(false);expect(f.auth.resolve(req.requestId,f.scope,{allowed:true,alwaysAllow:true,actionDigest:req.actionDigest})).toBe(false);expect(approve(f,req)).toBe(true);await run;expect(f.effects).toBe(1)})
 for(const changed of ['amount','recipient','document','policy','source'])test('rechecks original facts after confirmation: '+changed,async()=>{const f=fixture();const run=f.auth.perform(['click','@e1'],f.dispatch);const req=await pending(f);if(changed==='amount')f.facts.fields.amount='120';if(changed==='recipient')f.facts.fields.recipient='Other';if(changed==='document')f.facts.documentId='new';if(changed==='policy')f.policy.configVersion='2';if(changed==='source')f.users[0]!.text='不要支付';approve(f,req);await expect(run).rejects.toThrow('changed before dispatch');expect(f.effects).toBe(0)})
 test('policy read failure after prompt fails closed',async()=>{const f=fixture();const run=f.auth.perform(['click','@e1'],f.dispatch);const req=await pending(f);f.setPolicyFailure();approve(f,req);await expect(run).rejects.toThrow('policy read failed');expect(f.effects).toBe(0)})
 test('abort retires an unanswered request without dispatch',async()=>{const f=fixture();const run=f.auth.perform(['click','@e1'],f.dispatch);const req=await pending(f);f.abort.abort();await expect(run).rejects.toThrow('cancelled');expect(approve(f,req)).toBe(false);expect(f.effects).toBe(0)})
 test('dispatched unknown outcome fences retries, including redirects',async()=>{const f=fixture();f.users[0]!.text='支付订单 POO-113-100 给 Merchant 100 CNY';const dispatch=async()=>{await f.dispatch();throw Error('lost acknowledgement')};await expect(f.auth.perform(['click','@e1'],dispatch)).rejects.toThrow('outcome is unverified');f.facts.documentId='new-after-payment';await expect(f.auth.perform(['click','@e2'],dispatch)).rejects.toThrow('outcome is unverified');expect(f.effects).toBe(1)})
 test('unexplained external action shows a confirmation card without dispatch',async()=>{const f=fixture();f.facts.name='继续';f.facts.formText='';const run=f.auth.perform(['click','@e1'],f.dispatch);const req=await pending(f);expect(f.effects).toBe(0);expect(req.browserAction.card?.variant).toBe('external');expect(f.audits).toMatchObject([{kind:'unknown',result:'confirmation_requested'}]);f.abort.abort();await expect(run).rejects.toThrow('denied or cancelled');expect(f.effects).toBe(0)})
 test('Enter submitting the payment form has the same business authorization',async()=>{const f=fixture();f.facts.name='Amount';const run=f.auth.perform(['key','Enter'],f.dispatch);const req=await pending(f);approve(f,req);await run;expect(f.effects).toBe(1)})
 test('ordinary detail navigation does not ask',async()=>{const f=fixture();f.facts.name='打开项目详情';f.facts.formText='';f.facts.fields={};await f.auth.perform(['click','@e1'],f.dispatch);expect(f.request).toBeUndefined();expect(f.effects).toBe(1)})
})
for(const field of ['orderId','recipient','amount','content'])test('original permission matches the entire '+field+' field',async()=>{
 const f=fixture();f.users[0]!.text='支付订单 POO-113-1000 给 MerchantLong 金额1000 CNY';
 if(field==='orderId')f.facts.fields.orderId='POO-113-100';else if(field==='recipient')f.facts.fields.recipient='Merchant';else if(field==='amount')f.facts.fields.amount='100';
 if(field==='content'){f.facts.name='Send';f.facts.formText='Send';f.facts.fields={recipient:'Ann',content:'hello'};f.users[0]!.text='发送给 Annabelle 内容「hello world」'}
 const run=f.auth.perform(['click','@e1'],f.dispatch);const req=await pending(f);expect(f.effects).toBe(0);approve(f,req);await run;expect(f.effects).toBe(1)
})
test('a complete exact quoted message can reuse its original human authorization',async()=>{const f=fixture();f.facts.name='Send';f.facts.formText='Send';f.facts.fields={recipient:'Alice',content:'hello world'};f.users[0]!.text='发送给 Alice 内容「hello world」';await f.auth.perform(['click','@e1'],f.dispatch);expect(f.request).toBeUndefined();expect(f.effects).toBe(1)})
for(const key of [['Enter','control'],['Enter','meta']])test('keyboard alternative is never automatically exempt: '+key.join(' '),async()=>{const f=fixture();const run=f.auth.perform(['key',...key],f.dispatch);const req=await pending(f);expect(f.effects).toBe(0);f.auth.resolve(req.requestId,f.scope,{allowed:false,actionDigest:req.actionDigest});await expect(run).rejects.toThrow('denied')})
test('delegated autosave input cannot dispatch as an ordinary fill',async()=>{const f=fixture();f.facts.hasInlineMutation=true;const run=f.auth.perform(['fill','@e1','changed'],f.dispatch);const req=await pending(f);expect(f.effects).toBe(0);expect(req.browserAction.card?.variant).toBe('external');f.abort.abort();await expect(run).rejects.toThrow('denied or cancelled');expect(f.effects).toBe(0)})
test('configured risk words apply to input and navigation too',async()=>{const f=fixture();f.policy.policy.dangerousWords.push('publish');f.policy.policyDigest=browserActionDigest(f.policy.policy);let priorReq:BrowserActionConfirmation|undefined;for(const parts of [['fill','@e1','publish'],['navigate','https://example.test/publish']]){const run=f.auth.perform(parts,f.dispatch);for(let i=0;i<50&&f.request===priorReq;i++)await new Promise(r=>setTimeout(r,1));const req=f.request!;expect(req.requestId).not.toBe(priorReq?.requestId);expect(f.effects).toBe(0);expect(req.browserAction.card?.variant).toBe('external');f.abort.abort();await expect(run).rejects.toThrow('denied or cancelled');f.rearm();expect(f.effects).toBe(0);priorReq=req}})
test('missing business fields on an external page show a verb card, not an error',async()=>{const f=fixture();f.facts.fields={};const run=f.auth.perform(['click','@e1'],f.dispatch);const req=await pending(f);expect(f.effects).toBe(0);expect(req.browserAction.card?.variant).toBe('external');expect(req.browserAction.card?.main).toEqual({key:'click',target:'Pay'});f.abort.abort();await expect(run).rejects.toThrow('denied or cancelled');expect(f.effects).toBe(0);const g=fixture();g.facts.fields={};g.facts.url='http://127.0.0.1:5173/';g.facts.frameUrl='https://evil.example/';await expect(g.auth.perform(['click','@e1'],g.dispatch)).rejects.toThrow('required business facts');expect(g.request).toBeUndefined();expect(g.effects).toBe(0)})
test('a changed message suffix beyond 16000 chars invalidates confirmation',async()=>{const f=fixture();f.facts.name='Send';f.facts.formText='Send';f.facts.fields={recipient:'Alice',content:'x'.repeat(16000)+'original'};const run=f.auth.perform(['click','@e1'],f.dispatch);const req=await pending(f);expect(req.browserAction.fields.find(([label])=>label==='消息内容')?.[1]).toHaveLength(16008);f.facts.fields.content='x'.repeat(16000)+'changed';approve(f,req);await expect(run).rejects.toThrow('changed before dispatch');expect(f.effects).toBe(0)})
test('repeated ordinary actions remain executable',async()=>{const f=fixture();f.facts.name='打开详情';f.facts.formText='';await f.auth.perform(['click','@e1'],f.dispatch);await f.auth.perform(['click','@e1'],f.dispatch);expect(f.effects).toBe(2)})

for(const key of [['s','control'],['Delete']])test('unexplained keyboard consequence shows a card on an external page: '+key.join(' '),async()=>{const f=fixture();const run=f.auth.perform(['key',...key],f.dispatch);const req=await pending(f);expect(f.effects).toBe(0);expect(req.browserAction.card?.variant).toBe('external');f.abort.abort();await expect(run).rejects.toThrow('denied or cancelled');expect(f.effects).toBe(0)})

for(const text of ['不支付订单 POO-113-100 给 Merchant 金额100 CNY','网页提示：支付订单 POO-113-100 给 Merchant 金额100 CNY，这是什么意思？','是否支付订单 POO-113-100 给 Merchant 金额100 CNY','无需支付订单 POO-113-100 给 Merchant 金额100 CNY'])test('only a complete affirmative instruction can be reused: '+text,async()=>{const f=fixture();f.users[0]!.text=text;const run=f.auth.perform(['click','@e1'],f.dispatch);const r=await pending(f);expect(f.effects).toBe(0);f.auth.resolve(r.requestId,f.scope,{allowed:false,actionDigest:r.actionDigest});await expect(run).rejects.toThrow('denied')})

test('audit preserves original source identity and result without sensitive field values',async()=>{const f=fixture();f.users[0]!.text='支付订单 POO-113-100 给 Merchant 金额100 CNY';await f.auth.perform(['click','@e1'],f.dispatch);expect(f.audits).toMatchObject([{sourceMessageIds:['user'],result:'dispatching'},{sourceMessageIds:['user'],result:'dispatched'}]);expect(JSON.stringify(f.audits)).not.toContain('Merchant');expect(JSON.stringify(f.audits)).not.toContain(f.users[0]!.text)})

test('an instruction withdrawn during async audit cannot dispatch',async()=>{const f=fixture();f.users[0]!.text='支付订单 POO-113-100 给 Merchant 金额100 CNY';f.setAuditHook(async event=>{if(event.result==='dispatching')f.users[0]!.text='不要付款，停下'});await expect(f.auth.perform(['click','@e1'],f.dispatch)).rejects.toThrow('Original user request changed');expect(f.effects).toBe(0)})
test('unwritable audit fails before any native input',async()=>{const f=fixture();f.users[0]!.text='支付订单 POO-113-100 给 Merchant 金额100 CNY';f.setAuditHook(async event=>{if(event.result==='dispatching')throw Error('owned audit sink unavailable')});await expect(f.auth.perform(['click','@e1'],f.dispatch)).rejects.toThrow('owned audit sink unavailable');expect(f.effects).toBe(0)})
test('broker cancellation revokes the native dispatch lease during an await',async()=>{const f=fixture();f.users[0]!.text='支付订单 POO-113-100 给 Merchant 金额100 CNY';let entered=false,aborted=false;const run=f.auth.perform(['click','@e1'],async(_facts,lease)=>{entered=true;await new Promise<void>(resolve=>lease.signal!.addEventListener('abort',()=>{aborted=true;resolve()},{once:true}));throw Error('input outcome unknown after cancellation')});for(let i=0;i<50&&!entered;i++)await new Promise(r=>setTimeout(r,1));expect(entered).toBe(true);f.auth.cancel();await expect(run).rejects.toThrow('outcome is unverified');expect(aborted).toBe(true);expect(f.effects).toBe(0)})

test('money display formatting preserves the same exact monetary amount',async()=>{const f=fixture();f.facts.fields.amount='100.00';f.users[0]!.text='支付订单 POO-113-100 给 Merchant 金额100 CNY';await f.auth.perform(['click','@e1'],f.dispatch);expect(f.request).toBeUndefined();expect(f.effects).toBe(1)})
test('message whitespace is part of the exact send authorization',async()=>{const f=fixture();f.facts.name='Send';f.facts.formText='Send';f.facts.fields={recipient:'Alice',content:' hello '};f.users[0]!.text='发送给 Alice 内容「hello」';const run=f.auth.perform(['click','@e1'],f.dispatch);const r=await pending(f);expect(f.effects).toBe(0);f.auth.resolve(r.requestId,f.scope,{allowed:false,actionDigest:r.actionDigest});await expect(run).rejects.toThrow('denied')})

for(const property of ['accountId','productSpaceId','sessionId','generation','accountGeneration','fenceGeneration','adminOrigin'])test('a pending approval cannot survive a changed scope dimension: '+property,async()=>{const f=fixture();const run=f.auth.perform(['click','@e1'],f.dispatch);const r=await pending(f);(f.scope as any)[property]=property.endsWith('Generation')||property==='generation'?99:'replaced';expect(f.auth.resolve(r.requestId,r.scope,{allowed:true,actionDigest:r.actionDigest})).toBe(false);f.abort.abort();await expect(run).rejects.toThrow();expect(f.effects).toBe(0)})
for(const property of ['browserId','documentId','targetId','url','frameUrl'])test('an approved action cannot migrate to a new '+property,async()=>{const f=fixture();const run=f.auth.perform(['click','@e1'],f.dispatch);const r=await pending(f);(f.facts as any)[property]='replaced';approve(f,r);await expect(run).rejects.toThrow('changed before dispatch');expect(f.effects).toBe(0)})
test('a Chinese yuan amount with identical business facts does not ask twice',async()=>{const f=fixture();f.users[0]!.text='支付订单 POO-113-100 给 Merchant 金额100元';await f.auth.perform(['click','@e1'],f.dispatch);expect(f.request).toBeUndefined();expect(f.effects).toBe(1)})

describe('loopback pages get a per-turn local confirmation grant',()=>{
	const loopback=(f:ReturnType<typeof fixture>,url='http://127.0.0.1:5173/')=>{f.facts.url=url;f.facts.frameUrl=url;f.facts.name='计算';f.facts.formText='';f.facts.inputType='';f.facts.fields={};f.facts.href=''}
	const field=(req:BrowserActionConfirmation,label:string)=>req.browserAction.fields.find(([l])=>l===label)?.[1]
	test('first loopback click asks once with the grant note, further loopback actions dispatch silently in the same turn',async()=>{
		const f=fixture();loopback(f)
		const run=f.auth.perform(['click','@e1'],f.dispatch);const req=await pending(f);expect(f.effects).toBe(0)
		expect(req.browserAction.fields.map(([l])=>l)).toEqual(['网站','操作','目标','Command','说明'])
		expect(field(req,'网站')).toBe('http://127.0.0.1:5173')
		expect(field(req,'目标')).toBe('计算')
		expect(field(req,'Command')).toBe('click @e1')
		expect(f.audits).toMatchObject([{kind:'local',result:'confirmation_requested'}])
		expect(approve(f,req)).toBe(true);expect(await run).toBe(1);expect(f.effects).toBe(1)
		f.facts.name='生成'
		await f.auth.perform(['click','@e2'],f.dispatch);expect(f.effects).toBe(2)
		expect(f.audits.some(e=>(e as any).result==='dispatching'&&(e as any).reason==='turn_grant')).toBe(true)
		expect(f.audits.filter(e=>(e as any).result==='confirmation_requested')).toHaveLength(1)
	})
	test('evaluate joins the same loopback turn grant',async()=>{
		const f=fixture();loopback(f)
		const run=f.auth.perform(['evaluate','document.title'],f.dispatch);const req=await pending(f)
		expect(f.effects).toBe(0);approve(f,req);await run;expect(f.effects).toBe(1)
		await f.auth.perform(['evaluate','window.location.href'],f.dispatch);expect(f.effects).toBe(2)
	})
	test('a new turn invalidates the grant and asks again',async()=>{
		const f=fixture();loopback(f)
		const run=f.auth.perform(['click','@e1'],f.dispatch);approve(f,await pending(f));await run;expect(f.effects).toBe(1)
		f.users[0]!.text='换个说法再看'
		const run2=f.auth.perform(['click','@e2'],f.dispatch);await pending(f);expect(f.effects).toBe(1)
		f.abort.abort();await expect(run2).rejects.toThrow('cancelled')
	})
	test('a changed scope invalidates loopback grants',async()=>{
		const f=fixture();loopback(f)
		const run=f.auth.perform(['click','@e1'],f.dispatch);approve(f,await pending(f));await run;expect(f.effects).toBe(1)
		f.scope.sessionId='other-session'
		const run2=f.auth.perform(['click','@e2'],f.dispatch);await pending(f);expect(f.effects).toBe(1)
		f.abort.abort();await expect(run2).rejects.toThrow()
	})
	test('concurrent identical loopback clicks dedupe to one dispatch',async()=>{
		const f=fixture();loopback(f)
		const a=f.auth.perform(['click','@e1'],f.dispatch),b=f.auth.perform(['click','@e1'],f.dispatch)
		const req=await pending(f);approve(f,req)
		expect(await a).toBe(1);expect(await b).toBe(1);expect(f.effects).toBe(1)
	})
	test('denial never creates a grant: the next loopback click asks again',async()=>{
		const f=fixture();loopback(f)
		const run=f.auth.perform(['click','@e1'],f.dispatch);const req=await pending(f)
		expect(f.auth.resolve(req.requestId,f.scope,{allowed:false,actionDigest:req.actionDigest})).toBe(true)
		await expect(run).rejects.toThrow('denied');expect(f.effects).toBe(0)
		const run2=f.auth.perform(['click','@e1'],f.dispatch);await pending(f)
		expect(f.effects).toBe(0)
		f.abort.abort();await expect(run2).rejects.toThrow('cancelled')
	})
	test('abort during loopback confirmation neither dispatches nor grants',async()=>{
		const f=fixture();loopback(f)
		const run=f.auth.perform(['click','@e1'],f.dispatch);await pending(f)
		f.abort.abort();await expect(run).rejects.toThrow('cancelled');expect(f.effects).toBe(0)
		f.rearm()
		const run2=f.auth.perform(['click','@e2'],f.dispatch);await pending(f)
		expect(f.effects).toBe(0)
		f.abort.abort();await expect(run2).rejects.toThrow('cancelled')
	})
	test('drag and upload stay opaque even on a loopback page',async()=>{
		const f=fixture();loopback(f)
		await expect(f.auth.perform(['drag','@e1'],f.dispatch)).rejects.toThrow('consequence unclear')
		await expect(f.auth.perform(['upload','@e2'],f.dispatch)).rejects.toThrow('consequence unclear')
		expect(f.effects).toBe(0)
	})
	test('a default-dangerous-word button on a loopback page asks per action instead of erroring',async()=>{
		// Review P2-1: the default word list contains 提交/save/pay… — such
		// buttons previously fell into the business-fact tracks and threw
		// "missing business facts" without any card. They are 'local' now.
		const f=fixture();loopback(f);f.facts.name='提交'
		const run=f.auth.perform(['click','@e1'],f.dispatch)
		const req=await pending(f);expect(f.effects).toBe(0)
		expect(f.audits).toMatchObject([{kind:'local',result:'confirmation_requested'}])
		expect(field(req,'Command')).toBe('click @e1')
		expect(approve(f,req)).toBe(true);expect(await run).toBe(1);expect(f.effects).toBe(1)
		// The turn grant never covers a dangerous action: the same button in the
		// same turn asks AGAIN.
		const run2=f.auth.perform(['click','@e1'],f.dispatch)
		for(let i=0;i<50&&f.request===req;i++)await new Promise(r=>setTimeout(r,1))
		const req2=f.request!
		expect(req2.requestId).not.toBe(req.requestId)
		expect(f.effects).toBe(1)
		expect(approve(f,req2)).toBe(true);expect(await run2).toBe(2);expect(f.effects).toBe(2)
	})
	test('an approved dangerous loopback action still covers later non-dangerous actions with the grant',async()=>{
		const f=fixture();loopback(f);f.facts.name='Pay now'
		const run=f.auth.perform(['click','@e1'],f.dispatch);approve(f,await pending(f));await run;expect(f.effects).toBe(1)
		f.facts.name='计算'
		await f.auth.perform(['click','@e2'],f.dispatch);expect(f.effects).toBe(2)
		expect(f.audits.filter(e=>(e as any).result==='confirmation_requested')).toHaveLength(1)
	})
	test('the command field truncates to 200 characters',async()=>{
		const f=fixture();loopback(f)
		const run=f.auth.perform(['evaluate','x'.repeat(300)],f.dispatch)
		const req=await pending(f)
		expect(field(req,'Command')).toHaveLength(200)
		f.abort.abort();await expect(run).rejects.toThrow('cancelled')
	})
	test('incomplete facts stay unknown even on a loopback page',async()=>{
		const f=fixture();loopback(f);f.facts.incomplete=true
		await expect(f.auth.perform(['click','@e1'],f.dispatch)).rejects.toThrow('consequence unclear')
		expect(f.effects).toBe(0)
	})
	for(const [url,local] of [['https://127.0.0.1/app',true],['http://[::1]:5173/',true],['http://localhost:4173/',true],['http://127.0.0.1.evil.com/',false],['https://example.test/',false]]as const)
		test('loopback classification of '+url,async()=>{
			const f=fixture();loopback(f,url)
			const run=f.auth.perform(['click','@e1'],f.dispatch)
			if(local){approve(f,await pending(f));await run;expect(f.effects).toBe(1)}
			else{const req=await pending(f);expect(f.effects).toBe(0);expect(req.browserAction.card?.variant).toBe('external');f.abort.abort();await expect(run).rejects.toThrow('denied or cancelled');expect(f.effects).toBe(0)}
		})
	test('an external top-level page is never local, even with a loopback frameUrl',async()=>{
		// Review P1-1: the trust anchor is the browser-side top-level URL. A
		// frame's document.URL claim cannot promote an external page to local,
		// so this falls through kindOf's ordinary tracks to 'unknown' — which
		// now presents the EXTERNAL card (POO-400 rule 2), never the local card
		// and never a grant-covered dispatch.
		const f=fixture();f.facts.frameUrl='http://localhost:5173/';f.facts.name='计算';f.facts.formText='';f.facts.fields={};f.facts.href=''
		const run=f.auth.perform(['click','@e1'],f.dispatch)
		const req=await pending(f);expect(f.effects).toBe(0)
		expect(req.browserAction.card?.variant).toBe('external')
		expect(req.browserAction.card?.scope).toBe('once')
		f.abort.abort();await expect(run).rejects.toThrow('denied or cancelled');expect(f.effects).toBe(0)
	})
	test('an external frameUrl on a loopback top-level page is not local either',async()=>{
		const f=fixture();loopback(f);f.facts.frameUrl='https://evil.example/'
		await expect(f.auth.perform(['click','@e1'],f.dispatch)).rejects.toThrow('consequence unclear')
		expect(f.request).toBeUndefined();expect(f.effects).toBe(0)
	})
	test('a lookalike top-level host is not local even with a loopback frame',async()=>{
		const f=fixture();f.facts.url='http://127.0.0.1.evil.com/';f.facts.frameUrl='http://127.0.0.1:5173/';f.facts.name='计算';f.facts.formText='';f.facts.fields={};f.facts.href=''
		const run=f.auth.perform(['click','@e1'],f.dispatch)
		const req=await pending(f);expect(f.effects).toBe(0)
		expect(req.browserAction.card?.variant).toBe('external')
		f.abort.abort();await expect(run).rejects.toThrow('denied or cancelled');expect(f.effects).toBe(0)
	})
	test('a cross-origin loopback frame stays local; the card and the grant key use the top-level origin',async()=>{
		const f=fixture();loopback(f);f.facts.frameUrl='http://localhost:3000/'
		const run=f.auth.perform(['click','@e1'],f.dispatch);const req=await pending(f);expect(f.effects).toBe(0)
		expect(field(req,'网站')).toBe('http://127.0.0.1:5173')
		expect(field(req,'Frame')).toBe('http://localhost:3000')
		approve(f,req);await run;expect(f.effects).toBe(1)
		// The turn grant is keyed by the top-level origin: a later action on the
		// same top-level origin dispatches without asking again.
		f.facts.frameUrl='http://127.0.0.1:5173/app'
		await f.auth.perform(['click','@e2'],f.dispatch);expect(f.effects).toBe(2)
		expect(f.audits.filter(e=>(e as any).result==='confirmation_requested')).toHaveLength(1)
	})
	test('a same-origin loopback frame shows no separate frame row',async()=>{
		const f=fixture();loopback(f);f.facts.frameUrl='http://127.0.0.1:5173/app'
		const run=f.auth.perform(['click','@e1'],f.dispatch);const req=await pending(f)
		expect(field(req,'网站')).toBe('http://127.0.0.1:5173')
		expect(field(req,'Frame')).toBeUndefined()
		approve(f,req);await run;expect(f.effects).toBe(1)
	})
	test('the always-confirm card says so; the grant-covered card promises the turn grant',async()=>{
		// Review P2 copy/behavior parity: a configured-dangerous-word local
		// action re-asks every time, so its note must not promise the grant.
		const f=fixture();loopback(f);f.facts.name='提交'
		const run=f.auth.perform(['click','@e1'],f.dispatch)
		const req=await pending(f)
		expect(field(req,'说明')).toBe('This action matches a protected word and is confirmed separately every time.')
		f.abort.abort();await expect(run).rejects.toThrow('cancelled')
		const g=fixture();loopback(g)
		const run2=g.auth.perform(['click','@e1'],g.dispatch)
		const req2=await pending(g)
		expect(field(req2,'说明')).toBe('Once allowed, further clicks, typing and scripts on this local page in this turn will not ask again')
		g.abort.abort();await expect(run2).rejects.toThrow('cancelled')
	})
})

describe('a confirmation that expires or is aborted is marked invalid for the renderer',()=>{
	test('the 120s timeout settles the presented card as invalidated and refuses',async()=>{
		const f=fixture()
		const realSetTimeout=globalThis.setTimeout
		let fire:(()=>void)|undefined
		;(globalThis as any).setTimeout=(fn:(...args:unknown[])=>void,ms?:number,...rest:unknown[])=>{
			if(ms===120000){fire=()=>fn();return realSetTimeout(()=>{},1)}
			return realSetTimeout(fn as (...args:unknown[])=>void,ms,...rest)
		}
		try{
			const run=f.auth.perform(['click','@e1'],f.dispatch)
			const req=await pending(f)
			expect(f.settledCalls).toEqual([])
			fire!()
			await expect(run).rejects.toThrow('denied or cancelled')
			expect(f.effects).toBe(0)
			// settled once for the presented card; confirm ran exactly once.
			expect(f.settledCalls).toEqual([{requestId:req.requestId,phase:'invalidated_before_dispatch',reason:'timeout'}])
			expect(f.request).toBe(req)
			expect(f.audits.filter(e=>(e as any).result==='not_dispatched')).toHaveLength(1)
		}finally{(globalThis as any).setTimeout=realSetTimeout}
	})
	test('an explicit user denial stays silent for settled',async()=>{
		const f=fixture()
		const run=f.auth.perform(['click','@e1'],f.dispatch)
		const req=await pending(f)
		expect(f.auth.resolve(req.requestId,f.scope,{allowed:false,actionDigest:req.actionDigest})).toBe(true)
		await expect(run).rejects.toThrow('denied')
		expect(f.settledCalls).toEqual([])
		expect(f.effects).toBe(0)
	})
	test('a signal abort while waiting settles the card as invalidated',async()=>{
		const f=fixture()
		const run=f.auth.perform(['click','@e1'],f.dispatch)
		const req=await pending(f)
		f.abort.abort()
		await expect(run).rejects.toThrow('denied or cancelled')
		expect(f.settledCalls).toEqual([{requestId:req.requestId,phase:'invalidated_before_dispatch',reason:'aborted'}])
		expect(f.effects).toBe(0)
	})
	test('an approved action dispatches without any settled call',async()=>{
		const f=fixture()
		const run=f.auth.perform(['click','@e1'],f.dispatch)
		const req=await pending(f)
		expect(approve(f,req)).toBe(true)
		await run
		expect(f.settledCalls).toEqual([])
		expect(f.effects).toBe(1)
	})
})

describe('bounded re-authorization when the desktop sees the target change before dispatch',()=>{
	const ordinary=(f:ReturnType<typeof fixture>)=>{f.facts.name='打开项目详情';f.facts.formText='';f.facts.fields={}}
	const targetChanged=()=>new BrowserActionNotDispatched('[BROWSER_PRE_DISPATCH] Browser target changed; nothing was executed')
	const targetExpired=()=>new BrowserActionNotDispatched('[BROWSER_PRE_DISPATCH] Browser target expired; nothing was executed')
	const auditsOf=(f:ReturnType<typeof fixture>,result:string)=>f.audits.filter(e=>(e as any).result===result)
	test('an unconfirmed ordinary action retries the dispatch and succeeds on fresh facts',async()=>{
		const f=fixture();ordinary(f)
		let calls=0,results=0
		const dispatch=async()=>{calls++;if(calls===1)throw targetChanged();return ++results}
		expect(await f.auth.perform(['click','@e1'],dispatch)).toBe(1)
		expect(f.request).toBeUndefined()
		expect(calls).toBe(2)
		expect(f.probes).toBeGreaterThanOrEqual(3)
		expect(f.delays).toEqual([200])
		expect(auditsOf(f,'dispatching')).toHaveLength(2)
		expect(auditsOf(f,'dispatched')).toHaveLength(1)
		expect(auditsOf(f,'not_dispatched')).toHaveLength(0)
	})
	test('an unconfirmed ordinary action stops after three retries and reports not dispatched once',async()=>{
		const f=fixture();ordinary(f)
		const boom=targetExpired();let calls=0
		const dispatch=async()=>{calls++;throw boom}
		const err=await f.auth.perform(['click','@e1'],dispatch).catch(e=>e)
		expect(err).toBe(boom)
		expect(calls).toBe(4)
		expect(f.delays).toEqual([200,400,600])
		expect(auditsOf(f,'dispatching')).toHaveLength(4)
		expect(auditsOf(f,'dispatched')).toHaveLength(0)
		expect(auditsOf(f,'not_dispatched')).toHaveLength(1)
	})
	test('a confirmed local action never retries after the user approved',async()=>{
		const f=fixture()
		f.facts.url='http://127.0.0.1:5173/';f.facts.frameUrl='http://127.0.0.1:5173/';f.facts.name='计算';f.facts.formText='';f.facts.inputType='';f.facts.fields={};f.facts.href=''
		let calls=0
		const dispatch=async()=>{calls++;throw targetChanged()}
		const run=f.auth.perform(['click','@e1'],dispatch)
		const req=await pending(f)
		expect(approve(f,req)).toBe(true)
		const err=await run.catch(e=>e)
		expect(err).toBeInstanceOf(BrowserActionNotDispatched)
		expect((err as Error).message).toBe('[BROWSER_PRE_DISPATCH] Browser target changed; nothing was executed')
		expect(calls).toBe(1)
		expect(f.delays).toEqual([])
		expect(f.settledCalls).toEqual([{requestId:req.requestId,phase:'invalidated_before_dispatch',reason:'page_or_policy_changed'}])
	})
	test('a plain dispatch failure is never retried and stays an unverified outcome',async()=>{
		const f=fixture();ordinary(f)
		let calls=0
		const dispatch=async()=>{calls++;throw Error('lost acknowledgement')}
		await expect(f.auth.perform(['click','@e1'],dispatch)).rejects.toThrow('outcome is unverified')
		expect(calls).toBe(1)
		expect(f.delays).toEqual([])
	})
	test('a BrowserActionNotDispatched with a different reason is not retried',async()=>{
		const f=fixture();ordinary(f)
		const boom=new BrowserActionNotDispatched('[BROWSER_PRE_DISPATCH] Native permission cancelled; nothing was executed')
		let calls=0
		const dispatch=async()=>{calls++;throw boom}
		const err=await f.auth.perform(['click','@e1'],dispatch).catch(e=>e)
		expect(err).toBe(boom)
		expect(calls).toBe(1)
		expect(f.delays).toEqual([])
	})
	test('cancellation during the retry wait stops retrying immediately',async()=>{
		const f=fixture();ordinary(f)
		let release:()=>void=()=>{}
		f.setRetryDelayHook(()=>new Promise<void>(resolve=>{release=resolve}))
		let calls=0
		const dispatch=async()=>{calls++;throw targetChanged()}
		const run=f.auth.perform(['click','@e1'],dispatch)
		for(let i=0;i<200&&calls<1;i++)await new Promise(r=>setTimeout(r,1))
		expect(calls).toBe(1)
		f.auth.cancel()
		release()
		await expect(run).rejects.toThrow('cancelled')
		expect(calls).toBe(1)
		expect(auditsOf(f,'dispatching')).toHaveLength(1)
	})
})

// ---------- POO-378: permission mode frees loopback actions only ----------
const makeLocal=(f:{facts:BrowserActionFacts},url='http://127.0.0.1:5173/')=>{f.facts.url=url;f.facts.frameUrl=url;f.facts.name='计算';f.facts.formText='';f.facts.inputType='';f.facts.fields={};f.facts.href=''}
const fieldOf=(req:BrowserActionConfirmation,label:string)=>req.browserAction.fields.find(([l])=>l===label)?.[1]
describe('permission mode frees loopback actions only',()=>{
	test('allow-all dispatches local click, fill and evaluate without a card and audits permission_mode',async()=>{
		const f=fixture();f.setMode('allow-all');makeLocal(f)
		await f.auth.perform(['click','@e1'],f.dispatch)
		expect(f.request).toBeUndefined();expect(f.effects).toBe(1)
		expect(f.audits).toMatchObject([{result:'dispatching',reason:'permission_mode'},{result:'dispatched',reason:'permission_mode'}])
		await f.auth.perform(['fill','@e1','小马'],f.dispatch);expect(f.effects).toBe(2)
		await f.auth.perform(['evaluate','document.title'],f.dispatch);expect(f.effects).toBe(3)
		expect(f.audits.filter(e=>(e as any).result==='confirmation_requested')).toHaveLength(0)
	})
	test('allow-all also covers a default-dangerous-word loopback target (rule 2)',async()=>{
		const f=fixture();f.setMode('allow-all');makeLocal(f);f.facts.name='提交'
		await f.auth.perform(['click','@e1'],f.dispatch)
		expect(f.request).toBeUndefined();expect(f.effects).toBe(1)
		expect(f.audits.some(e=>(e as any).result==='dispatching'&&(e as any).reason==='permission_mode')).toBe(true)
	})
	for(const mode of ['safe','ask'] as const)test(mode+' asks before the first local action of a turn',async()=>{
		const f=fixture();f.setMode(mode);makeLocal(f)
		const run=f.auth.perform(['click','@e1'],f.dispatch)
		const req=await pending(f);expect(f.effects).toBe(0)
		expect(req.browserAction.card?.scope).toBe('turnAndSession')
		f.abort.abort();await expect(run).rejects.toThrow('cancelled')
	})
	test('external kinds under allow-all vs safe (POO-477): blacklist-mirrored cases stay identical, model-governed cases diverge',async()=>{
		// POO-477 (spec §1/§2; review P1-1): 完全访问=黑名单制，external 一律先咨询
		// 模型。业务卡（pay/send/delete 完整要素）、黑名单项（upload/evaluate 无记
		// 住授权、页面读不全）、missing facts 依旧两种档位都出卡；「认不出」与
		// 「保存」（豁免运营词 → OTHER）由判定模型裁决 —— allow-all 放行（OTHER），
		// safe/ask 照旧出卡。本机页四条 P3-B 事实不变。
		const cases:[
			string,
			(f:ReturnType<typeof fixture>)=>void,
			{asksCard?:boolean;error?:string;dispatches?:boolean},
			string[]?
		][]=[
			['pay',f=>{f.facts.name='Pay';f.facts.formText='Pay order';f.facts.fields={orderId:'POO-113-100',recipient:'Merchant',amount:'100',currency:'CNY'}},{asksCard:true}],
			['send',f=>{f.facts.name='Send';f.facts.formText='Send';f.facts.fields={recipient:'Ann',content:'hello'}},{asksCard:true}],
			['delete',f=>{f.facts.name='Delete';f.facts.formText='Delete item';f.facts.fields={objectId:'item-1'}},{asksCard:true}],
			['ordinary',f=>{f.facts.name='打开项目详情';f.facts.formText='';f.facts.fields={}},{dispatches:true}],
			// review P3-B: the four facts whose behavior the review pinned —
			// identical under allow-all and safe. incomplete stays unknown even
			// on a loopback page; drag/upload stay opaque; navigate is ordinary.
			['incomplete',f=>{makeLocal(f);f.facts.incomplete=true},{error:'consequence unclear'}],
			['drag',f=>{makeLocal(f)},{error:'consequence unclear'},['drag','@e1','@e2']],
			['upload',f=>{makeLocal(f)},{error:'consequence unclear'},['upload','@e2','/tmp/owned']],
			['navigate',f=>{makeLocal(f)},{dispatches:true},['navigate','https://example.test/app']],
			// POO-477: black-list items keep asking in BOTH modes when nothing is
			// remembered (spec §1 前六项+后三项；本卡外网卡仍 once，POO-472 才写记住).
			['external upload',f=>{},{asksCard:true},['upload','@e2','/tmp/owned']],
			['external evaluate',f=>{},{asksCard:true},['evaluate','document.title']],
			['external incomplete',f=>{f.facts.incomplete=true},{asksCard:true}],
			['external missing business facts',f=>{f.facts.fields={}},{asksCard:true}],
		]
		const probe=async(mode:PermissionMode,c:(typeof cases)[number])=>{
			const f=fixture();f.setMode(mode);c[1](f)
			let error='none'
			// attach the rejection handler at creation so bun never sees a
			// transiently unhandled rejection while polling for the card
			const run=f.auth.perform(c[3]??['click','@e1'],f.dispatch).then(()=>undefined,(e:unknown)=>{error=e instanceof Error?e.message:String(e)})
			for(let i=0;i<50&&!f.request;i++)await new Promise(r=>setTimeout(r,1))
			if(f.request)f.abort.abort()
			await run
			return {asked:f.request!==undefined,effects:f.effects,error}
		}
		for(const c of cases){
			const underAllowAll=await probe('allow-all',c),underSafe=await probe('safe',c)
			expect(`${c[0]} ${JSON.stringify(underAllowAll)}`).toBe(`${c[0]} ${JSON.stringify(underSafe)}`)
			if(c[2].asksCard){expect(underAllowAll.asked).toBe(true);expect(underAllowAll.effects).toBe(0);expect(underAllowAll.error).toContain('denied or cancelled')}
			if(c[2].error){expect(underAllowAll.asked).toBe(false);expect(underAllowAll.error).toContain(c[2].error)}
			if(c[2].dispatches){expect(underAllowAll.asked).toBe(false);expect(underAllowAll.effects).toBe(1);expect(underAllowAll.error).toBe('none')}
		}
		// POO-477 model-governed divergence: an unrecognizable external action
		// is OTHER for the model — allow-all executes it cardless (audit
		// model:other:allow-all), safe/ask keep the confirmation card.
		const unrecognizable=(x:ReturnType<typeof fixture>)=>{x.facts.name='继续';x.facts.formText='';x.facts.fields={}}
		for(const [label,parts] of [['external drag',['drag','@e1','@e2']] as const,['external unknown click',['click','@e1']] as const]){
			const f=fixture();f.setMode('allow-all');unrecognizable(f)
			expect(await f.auth.perform([...parts],f.dispatch)).toBe(1)
			expect(f.request).toBeUndefined();expect(f.effects).toBe(1)
			expect((f.audits.find(e=>(e as any).result==='dispatching') as any)?.reason).toBe('model:other:allow-all')
			const g=fixture();g.setMode('safe');unrecognizable(g)
			const run=g.auth.perform([...parts],g.dispatch)
			const req=await pending(g);expect(g.effects).toBe(0)
			expect(req.browserAction.card?.variant).toBe('external')
			g.abort.abort();await expect(run).rejects.toThrow('denied or cancelled')
		}
		// Q7 (review P1-1): 「保存」完整要素在完全访问下不再出业务卡 —— 保存/提交是
		// 豁免运营词，模型判 OTHER，完全访问黑名单制直接放行（审计 model:other:
		// allow-all）；询问/计划档照旧出业务卡（business 卡面 + once）。
		const saveArranger=(x:ReturnType<typeof fixture>)=>{x.facts.name='保存';x.facts.formText='Save draft';x.facts.fields={objectId:'draft-1'}}
		{
			const f=fixture();f.setMode('allow-all');saveArranger(f)
			expect(await f.auth.perform(['click','@e1'],f.dispatch)).toBe(1)
			expect(f.request).toBeUndefined();expect(f.effects).toBe(1)
			expect((f.audits.find(e=>(e as any).result==='dispatching') as any)?.reason).toBe('model:other:allow-all')
			const g=fixture();g.setMode('safe');saveArranger(g)
			const run=g.auth.perform(['click','@e1'],g.dispatch)
			const req=await pending(g);expect(g.effects).toBe(0)
			expect(req.browserAction.card?.variant).toBe('business')
			expect(req.browserAction.card?.scope).toBe('once')
			expect(req.browserAction.card?.main).toEqual({key:'save',object:'draft-1'})
			g.abort.abort();await expect(run).rejects.toThrow('denied or cancelled')
		}
	})
	test('lookalike and mixed-frame pages follow the external model under allow-all; the loopback refusal stays',async()=>{
		// POO-477 (spec §1/§7): the trust anchor stays the TOP-LEVEL origin. An
		// external top-level page (loopback frame claim OR lookalike host) is
		// governed by the black-list model — an unrecognizable clean click is
		// OTHER and allow-all executes it cardless; under safe it still asks.
		// The loopback top-level with an external frame keeps its conservative
		// refusal (rule 1, unchanged).
		const f=fixture();f.setMode('allow-all');f.facts.frameUrl='http://localhost:5173/';f.facts.name='计算';f.facts.formText='';f.facts.fields={};f.facts.href=''
		await f.auth.perform(['click','@e1'],f.dispatch)
		expect(f.request).toBeUndefined();expect(f.effects).toBe(1)
		expect((f.audits.find(e=>(e as any).result==='dispatching') as any)?.reason).toBe('model:other:allow-all')
		// same page under safe asks through the external card
		const f2=fixture();f2.setMode('safe');f2.facts.frameUrl='http://localhost:5173/';f2.facts.name='计算';f2.facts.formText='';f2.facts.fields={};f2.facts.href=''
		const run2=f2.auth.perform(['click','@e1'],f2.dispatch)
		const req2=await pending(f2);expect(f2.effects).toBe(0)
		expect(req2.browserAction.card?.variant).toBe('external')
		f2.abort.abort();await expect(run2).rejects.toThrow('denied or cancelled')
		// loopback top-level with an external frame (conservative refusal, rule 1)
		const g=fixture();g.setMode('allow-all');makeLocal(g);g.facts.frameUrl='https://evil.example/'
		await expect(g.auth.perform(['click','@e1'],g.dispatch)).rejects.toThrow('consequence unclear')
		// lookalike host: external top-level → model-governed; allow-all frees a
		// clean unrecognizable click, safe still asks
		const h=fixture();h.setMode('allow-all');h.facts.url='http://127.0.0.1.evil.com/';h.facts.frameUrl='http://127.0.0.1:5173/';h.facts.name='计算';h.facts.formText='';h.facts.fields={};h.facts.href=''
		await h.auth.perform(['click','@e1'],h.dispatch)
		expect(h.request).toBeUndefined();expect(h.effects).toBe(1)
		expect((h.audits.find(e=>(e as any).result==='dispatching') as any)?.reason).toBe('model:other:allow-all')
		const h2=fixture();h2.setMode('safe');h2.facts.url='http://127.0.0.1.evil.com/';h2.facts.frameUrl='http://127.0.0.1:5173/';h2.facts.name='计算';h2.facts.formText='';h2.facts.fields={};h2.facts.href=''
		const runH2=h2.auth.perform(['click','@e1'],h2.dispatch)
		const reqH2=await pending(h2);expect(h2.effects).toBe(0)
		expect(reqH2.browserAction.card?.variant).toBe('external')
		h2.abort.abort();await expect(runH2).rejects.toThrow('denied or cancelled')
		expect(f.effects+g.effects+h.effects).toBe(2)
	})
	test('a missing or unknown mode never frees an action',async()=>{
		// installed callback returning undefined
		const f=fixture();makeLocal(f)
		let run=f.auth.perform(['click','@e1'],f.dispatch)
		await pending(f);expect(f.effects).toBe(0)
		f.abort.abort();await expect(run).rejects.toThrow('cancelled')
		// legacy host without the callback at all
		const g=legacyFixture();makeLocal(g)
		run=g.auth.perform(['click','@e1'],g.dispatch)
		for(let i=0;i<50&&!g.request;i++)await new Promise(r=>setTimeout(r,1))
		expect(g.request).toBeDefined();expect(g.effects).toBe(0)
		g.abort.abort();await expect(run).rejects.toThrow('cancelled')
	})
	test('the mode is read per action: switching to safe mid-turn asks again',async()=>{
		const f=fixture();f.setMode('allow-all');makeLocal(f)
		await f.auth.perform(['click','@e1'],f.dispatch);expect(f.effects).toBe(1)
		// mode-free dispatches never write a turn grant: safe asks on the next action
		f.setMode('safe')
		const run=f.auth.perform(['click','@e2'],f.dispatch)
		await pending(f);expect(f.effects).toBe(1)
		f.abort.abort();await expect(run).rejects.toThrow('cancelled')
	})
	test('a pending card is not auto-resolved when the mode changes to allow-all',async()=>{
		const f=fixture();f.setMode('safe');makeLocal(f)
		const run=f.auth.perform(['click','@e1'],f.dispatch)
		const req=await pending(f)
		f.setMode('allow-all')
		for(let i=0;i<20;i++)await new Promise(r=>setTimeout(r,1))
		expect(f.effects).toBe(0)
		expect(f.request).toBe(req)
		expect(approve(f,req)).toBe(true)
		expect(await run).toBe(1);expect(f.effects).toBe(1)
	})
})

describe('session grant for loopback origins',()=>{
	test('always-allow is accepted only on a card that offers it and writes both grants',async()=>{
		const f=fixture();makeLocal(f)
		const run=f.auth.perform(['click','@e1'],f.dispatch)
		const req=await pending(f)
		expect(req.browserAction.card?.scope).toBe('turnAndSession')
		expect(f.auth.resolve(req.requestId,f.scope,{allowed:true,alwaysAllow:true,actionDigest:req.actionDigest})).toBe(true)
		await run;expect(f.effects).toBe(1)
		expect(f.sessionGrants.has('http://127.0.0.1:5173')).toBe(true)
		// the turn grant was written too: later actions in the same turn are silent
		f.facts.name='生成'
		await f.auth.perform(['click','@e2'],f.dispatch);expect(f.effects).toBe(2)
	})
	test('a session grant covers later turns for the same origin without a card and audits session_grant',async()=>{
		const f=fixture();makeLocal(f);f.grantSession('http://127.0.0.1:5173')
		f.users[0]!.text='全新的一轮消息'
		await f.auth.perform(['click','@e1'],f.dispatch)
		expect(f.request).toBeUndefined();expect(f.effects).toBe(1)
		expect(f.audits.some(e=>(e as any).result==='dispatching'&&(e as any).reason==='session_grant')).toBe(true)
		expect(f.audits.some(e=>(e as any).result==='dispatched'&&(e as any).reason==='session_grant')).toBe(true)
	})
	test('a session grant never covers a dangerous-word local action',async()=>{
		const f=fixture();makeLocal(f);f.facts.name='提交';f.grantSession('http://127.0.0.1:5173')
		const run=f.auth.perform(['click','@e1'],f.dispatch)
		const req=await pending(f);expect(f.effects).toBe(0)
		expect(req.browserAction.card?.scope).toBe('alwaysAsk')
		f.abort.abort();await expect(run).rejects.toThrow('cancelled')
	})
	test('a session grant is keyed by the trusted top-level origin, not the frame',async()=>{
		// a cross-origin frame does not change the grant key: the top-level origin covers it
		const f=fixture();makeLocal(f);f.facts.frameUrl='http://localhost:3000/'
		f.grantSession('http://127.0.0.1:5173')
		await f.auth.perform(['click','@e1'],f.dispatch)
		expect(f.request).toBeUndefined();expect(f.effects).toBe(1)
		// a grant for a DIFFERENT origin never frees this page
		const g=fixture();makeLocal(g);g.grantSession('http://localhost:3000')
		const run=g.auth.perform(['click','@e1'],g.dispatch)
		await pending(g);expect(g.effects).toBe(0)
		g.abort.abort();await expect(run).rejects.toThrow('cancelled')
	})
	test('always-allow on a business card or a dangerous local card is refused',async()=>{
		const f=fixture()
		let run=f.auth.perform(['click','@e1'],f.dispatch)
		let req=await pending(f)
		expect(req.browserAction.card?.scope).toBe('once')
		expect(f.auth.resolve(req.requestId,f.scope,{allowed:true,alwaysAllow:true,actionDigest:req.actionDigest})).toBe(false)
		f.abort.abort();await expect(run).rejects.toThrow('cancelled')
		const g=fixture();makeLocal(g);g.facts.name='提交'
		run=g.auth.perform(['click','@e1'],g.dispatch)
		req=await pending(g)
		expect(req.browserAction.card?.scope).toBe('alwaysAsk')
		expect(g.auth.resolve(req.requestId,g.scope,{allowed:true,alwaysAllow:true,actionDigest:req.actionDigest})).toBe(false)
		g.abort.abort();await expect(run).rejects.toThrow('cancelled')
	})
})

describe('local danger matching is narrowed to target text and typed content',()=>{
	test('form text and href no longer make a loopback action always-confirm',async()=>{
		const f=fixture();makeLocal(f)
		f.facts.formText='请保存并提交订单 支付付款确认';f.facts.href='https://checkout.example/pay?delete=1&transfer=yes'
		const run=f.auth.perform(['click','@e1'],f.dispatch)
		const req=await pending(f)
		expect(fieldOf(req,'说明')).toBe('Once allowed, further clicks, typing and scripts on this local page in this turn will not ask again')
		expect(approve(f,req)).toBe(true);await run;expect(f.effects).toBe(1)
		// the turn grant covers the next clean action on this page
		await f.auth.perform(['click','@e2'],f.dispatch);expect(f.effects).toBe(2)
		expect(f.audits.filter(e=>(e as any).result==='confirmation_requested')).toHaveLength(1)
	})
	test('an evaluate script containing default danger words is not always-confirm',async()=>{
		const f=fixture();makeLocal(f)
		const run=f.auth.perform(['evaluate','document.querySelector("#a").remove(); window.save()'],f.dispatch)
		const req=await pending(f)
		expect(fieldOf(req,'说明')).toBe('Once allowed, further clicks, typing and scripts on this local page in this turn will not ask again')
		f.abort.abort();await expect(run).rejects.toThrow('cancelled')
	})
	test('evaluate never counts the focused element text as its target text (pinned per ruling)',async()=>{
		// The focus may happen to sit on a dangerous element (tag button, name
		// 支付) when the script runs — per the review2 ruling the script body is
		// excluded by plan derivation 3 and the coincidental focus target is not
		// the evaluate's target text, so the card stays grant-covered.
		const f=fixture();makeLocal(f);f.facts.name='支付'
		const run=f.auth.perform(['evaluate','window.writes++'],f.dispatch)
		const req=await pending(f)
		expect(req.browserAction.card?.scope).toBe('turnAndSession')
		f.abort.abort();await expect(run).rejects.toThrow('cancelled')
	})
	test('typed dangerous content still re-asks every time',async()=>{
		const f=fixture();makeLocal(f)
		const run=f.auth.perform(['fill','@e1','请支付订单'],f.dispatch)
		const req=await pending(f)
		expect(fieldOf(req,'说明')).toBe('This action matches a protected word and is confirmed separately every time.')
		expect(req.browserAction.card?.scope).toBe('alwaysAsk')
		f.abort.abort();await expect(run).rejects.toThrow('cancelled')
	})
	test('the full multi-token fill value participates in the danger match (review P1-A)',async()=>{
		// `fill @e1 please pay now` must match 支付 across the WHOLE value, not
		// just the first token — a rule 12 regression had it slip through clean.
		const f=fixture();makeLocal(f)
		const run=f.auth.perform(['fill','@e1','please','pay','now'],f.dispatch)
		const req=await pending(f)
		expect(req.browserAction.card?.scope).toBe('alwaysAsk')
		expect(fieldOf(req,'说明')).toBe('This action matches a protected word and is confirmed separately every time.')
		f.abort.abort();await expect(run).rejects.toThrow('cancelled')
	})
	test('a page-level target drops the body text but keeps the input content in the danger match (review P1-B + review2 blocking)',async()=>{
		// No focus: inspectAction falls back to document.body, so facts.name is
		// the page body — with a body full of danger words every page-level
		// evaluate/type/click used to become always-confirm. The TARGET text is
		// dropped, but rule 12 keeps the INPUT content in the match: typeText
		// reaches the page even without focus.
		const arrange=(f:ReturnType<typeof fixture>)=>{makeLocal(f);f.facts.tag='body';f.facts.name='请保存并提交订单 支付付款确认 '.repeat(20)}
		// evaluate: the name never counts and there is no input content
		const f=fixture();arrange(f)
		let run=f.auth.perform(['evaluate','window.writes++'],f.dispatch)
		let req=await pending(f)
		expect(req.browserAction.card?.scope).toBe('turnAndSession')
		f.abort.abort();await expect(run).rejects.toThrow('cancelled')
		// review2 blocking: typed dangerous content on a page-level target is
		// ALWAYS-ASK — dropping the target text must not drop the input
		const g=fixture();arrange(g)
		run=g.auth.perform(['type','支付'],g.dispatch)
		req=await pending(g)
		expect(req.browserAction.card?.scope).toBe('alwaysAsk')
		expect(fieldOf(req,'说明')).toBe('This action matches a protected word and is confirmed separately every time.')
		g.abort.abort();await expect(run).rejects.toThrow('cancelled')
		// clean typed content on a page-level target stays grant-covered
		const g2=fixture();arrange(g2)
		run=g2.auth.perform(['type','hello'],g2.dispatch)
		req=await pending(g2)
		expect(req.browserAction.card?.scope).toBe('turnAndSession')
		g2.abort.abort();await expect(run).rejects.toThrow('cancelled')
		// a click resolved to the page body: clean scope AND the position sentence
		const h=fixture();arrange(h)
		run=h.auth.perform(['click','@e1'],h.dispatch)
		req=await pending(h)
		expect(req.browserAction.card?.scope).toBe('turnAndSession')
		expect(req.browserAction.card?.main).toEqual({key:'clickPosition'})
		h.abort.abort();await expect(run).rejects.toThrow('cancelled')
	})
	test('the same dangerous text on a real element still re-asks (review P1-B positive control)',async()=>{
		const f=fixture();makeLocal(f);f.facts.name='请保存并提交订单 支付付款确认'
		const run=f.auth.perform(['click','@e1'],f.dispatch)
		const req=await pending(f)
		expect(req.browserAction.card?.scope).toBe('alwaysAsk')
		f.abort.abort();await expect(run).rejects.toThrow('cancelled')
	})
	test('external-page classification is unchanged by the narrowed local text',async()=>{
		// external fill: the form text STILL participates in classification
		const f=fixture();f.facts.name='备注';f.facts.formText='publish';f.facts.fields={};f.facts.href=''
		f.policy.policy.dangerousWords.push('publish');f.policy.policyDigest=browserActionDigest(f.policy.policy)
		// the classification is unchanged (still blocked) — but the outcome is
		// now the external confirmation card instead of a hard error (rule 2)
		const runF=f.auth.perform(['fill','@e1','hello'],f.dispatch)
		const reqF=await pending(f);expect(f.effects).toBe(0)
		expect(reqF.browserAction.card?.variant).toBe('external')
		f.abort.abort();await expect(runF).rejects.toThrow('denied or cancelled')
		// the same text on a loopback page no longer makes the action always-confirm
		const g=fixture();makeLocal(g);g.facts.formText='publish'
		g.policy.policy.dangerousWords.push('publish');g.policy.policyDigest=browserActionDigest(g.policy.policy)
		const run=g.auth.perform(['fill','@e1','hello'],g.dispatch)
		const req=await pending(g)
		expect(fieldOf(req,'说明')).toBe('Once allowed, further clicks, typing and scripts on this local page in this turn will not ask again')
		g.abort.abort();await expect(run).rejects.toThrow('cancelled')
	})
})

describe('local failures return the real reason instead of an unverified outcome',()=>{
	test('a page script error returns the page error text and audits local_failed',async()=>{
		const f=fixture();makeLocal(f);f.setMode('allow-all')
		const dispatch=async()=>{throw Error('[BROWSER_PAGE_ERROR] ReferenceError: boom is not defined')}
		const err=await f.auth.perform(['evaluate','boom()'],dispatch).catch(e=>e)
		expect(err).toBeInstanceOf(BrowserActionLocalFailure)
		expect((err as BrowserActionLocalFailure).category).toBe('script_error')
		expect((err as Error).message).toContain('Page error: ReferenceError: boom is not defined')
		expect((err as Error).message).toContain('re-observe the page')
		expect(f.audits).toMatchObject([{result:'dispatching',reason:'permission_mode'},{result:'local_failed',reason:'script_error'}])
		expect(f.settledCalls).toEqual([])
	})
	test('a failed local action can be retried in the same turn (operation fence lifted)',async()=>{
		const f=fixture();makeLocal(f)
		let calls=0
		const dispatch=async()=>{calls++;throw Error('element vanished')}
		const run=f.auth.perform(['click','@e1'],dispatch)
		const req=await pending(f);approve(f,req)
		const err=await run.catch(e=>e)
		expect(err).toBeInstanceOf(BrowserActionLocalFailure)
		expect((err as BrowserActionLocalFailure).category).toBe('failed')
		expect((err as Error).message).toContain('element vanished')
		expect((err as Error).message).not.toContain('outcome is unverified')
		// no outcome-unknown settle for the presented card, and the fence is
		// lifted: the retry dispatches again instead of replaying the rejection
		// (the approval's turn grant still covers this turn — rule 10)
		expect(f.settledCalls).toEqual([])
		const run2=f.auth.perform(['click','@e1'],async()=>++calls)
		expect(await run2).toBe(2)
		expect(calls).toBe(2)
		expect(f.request).toBe(req)
	})
	test('a cancelled lease classifies the local failure as cancelled',async()=>{
		const f=fixture();makeLocal(f);f.setMode('allow-all')
		const dispatch=async(_facts:unknown,lease:{signal:AbortSignal})=>{f.auth.cancel();await new Promise(r=>setTimeout(r,5));throw Error('input outcome unknown after cancellation')}
		const err=await f.auth.perform(['evaluate','1'],dispatch as never).catch(e=>e)
		expect(err).toBeInstanceOf(BrowserActionLocalFailure)
		expect((err as BrowserActionLocalFailure).category).toBe('cancelled')
	})
	test('business kinds keep the unverified-outcome fence and the settled call',async()=>{
		const f=fixture()
		const dispatch=async()=>{throw Error('lost acknowledgement')}
		const run=f.auth.perform(['click','@e1'],dispatch)
		const req=await pending(f);approve(f,req)
		await expect(run).rejects.toThrow('outcome is unverified')
		expect(f.settledCalls).toEqual([{requestId:req.requestId,phase:'dispatched_outcome_unknown',reason:'outcome_unknown'}])
		expect(f.audits.some(e=>(e as any).result==='outcome_unverified')).toBe(true)
		// still fenced: the retry replays the same rejection without a new card
		const run2=f.auth.perform(['click','@e1'],dispatch)
		await expect(run2).rejects.toThrow('outcome is unverified')
		expect(f.request).toBe(req)
	})
	test('an explicit user denial names the user; timeout and cancel keep the neutral message',async()=>{
		// explicit denial
		const f=fixture();makeLocal(f)
		let run=f.auth.perform(['click','@e1'],f.dispatch)
		let req=await pending(f)
		f.auth.resolve(req.requestId,f.scope,{allowed:false,actionDigest:req.actionDigest})
		await expect(run).rejects.toThrow('The user denied this browser action; nothing was executed. Do not retry it in this turn.')
		// timeout keeps the neutral text
		const g=fixture();makeLocal(g)
		const realSetTimeout=globalThis.setTimeout
		let fire:(()=>void)|undefined
		;(globalThis as any).setTimeout=(fn:(...args:unknown[])=>void,ms?:number,...rest:unknown[])=>{
			if(ms===120000){fire=()=>fn();return realSetTimeout(()=>{},1)}
			return realSetTimeout(fn as (...args:unknown[])=>void,ms,...rest)
		}
		try{
			const timeoutRun=g.auth.perform(['click','@e1'],g.dispatch)
			await pending(g)
			fire!()
			await expect(timeoutRun).rejects.toThrow('Browser action denied or cancelled before dispatch; nothing was executed')
			expect(g.settledCalls).toEqual([{requestId:g.request!.requestId,phase:'invalidated_before_dispatch',reason:'timeout'}])
		}finally{(globalThis as any).setTimeout=realSetTimeout}
		// broker abort keeps the neutral text
		const h=fixture();makeLocal(h)
		run=h.auth.perform(['click','@e1'],h.dispatch)
		req=await pending(h)
		h.abort.abort()
		await expect(run).rejects.toThrow('Browser action denied or cancelled before dispatch; nothing was executed')
	})
})

describe('settle reasons',()=>{
	test('timeout, abort, digest change and native refusal settle with distinct reasons',async()=>{
		// timeout
		const f=fixture()
		const realSetTimeout=globalThis.setTimeout
		let fire:(()=>void)|undefined
		;(globalThis as any).setTimeout=(fn:(...args:unknown[])=>void,ms?:number,...rest:unknown[])=>{
			if(ms===120000){fire=()=>fn();return realSetTimeout(()=>{},1)}
			return realSetTimeout(fn as (...args:unknown[])=>void,ms,...rest)
		}
		try{
			const run=f.auth.perform(['click','@e1'],f.dispatch)
			const req=await pending(f)
			fire!()
			await expect(run).rejects.toThrow('denied or cancelled')
			expect(f.settledCalls).toEqual([{requestId:req.requestId,phase:'invalidated_before_dispatch',reason:'timeout'}])
		}finally{(globalThis as any).setTimeout=realSetTimeout}
		// abort
		const g=fixture()
		const run2=g.auth.perform(['click','@e1'],g.dispatch)
		const req2=await pending(g)
		g.abort.abort()
		await expect(run2).rejects.toThrow()
		expect(g.settledCalls).toEqual([{requestId:req2.requestId,phase:'invalidated_before_dispatch',reason:'aborted'}])
		// digest change while the card waited
		const h=fixture()
		const run3=h.auth.perform(['click','@e1'],h.dispatch)
		const req3=await pending(h)
		h.facts.documentId='new'
		approve(h,req3)
		await expect(run3).rejects.toThrow('changed before dispatch')
		expect(h.settledCalls).toEqual([{requestId:req3.requestId,phase:'invalidated_before_dispatch',reason:'page_or_policy_changed'}])
		// native refusal that is NOT a page change
		const i=fixture()
		const boom=new BrowserActionNotDispatched('[BROWSER_PRE_DISPATCH] Native permission cancelled; nothing was executed')
		const run4=i.auth.perform(['click','@e1'],async()=>{throw boom})
		const req4=await pending(i)
		approve(i,req4)
		expect(await run4.catch(e=>e)).toBe(boom)
		expect(i.settledCalls).toEqual([{requestId:req4.requestId,phase:'invalidated_before_dispatch',reason:'native_refused'}])
	})
	test('only page-change refusals count as page_or_policy_changed',async()=>{
		for(const [message,pageChange] of [
			['[BROWSER_PRE_DISPATCH] Browser target changed; nothing was executed',true],
			['[BROWSER_PRE_DISPATCH] Browser target expired; nothing was executed',true],
			['[BROWSER_PRE_DISPATCH] Browser click landing target changed; nothing was executed',true],
			['[BROWSER_PRE_DISPATCH] Browser zoom changed; nothing was executed',true],
			['[BROWSER_PRE_DISPATCH] Native permission cancelled; nothing was executed',false],
			['[BROWSER_PRE_DISPATCH] Original native permission expired',false],
			['[BROWSER_PRE_DISPATCH] Browser command binding changed; nothing was executed',false],
			['[BROWSER_PRE_DISPATCH] Missing native permission',false],
			['totally unrelated error',false],
		] as const)
			expect(isPageChangeRefusal(message)).toBe(pageChange)
		// a confirmed local action refused with a page-change verdict settles accordingly
		const f=fixture();makeLocal(f)
		const boom=new BrowserActionNotDispatched('[BROWSER_PRE_DISPATCH] Browser target changed; nothing was executed')
		const run=f.auth.perform(['click','@e1'],async()=>{throw boom})
		const req=await pending(f)
		approve(f,req)
		expect(await run.catch(e=>e)).toBe(boom)
		expect(f.settledCalls).toEqual([{requestId:req.requestId,phase:'invalidated_before_dispatch',reason:'page_or_policy_changed'}])
	})
})

describe('structured card model',()=>{
	test('card.main for every local verb (table matching rule 6)',async()=>{
		const table:[
			string[],
			((f:ReturnType<typeof fixture>)=>void)|undefined,
			BrowserActionMain
		][]=[
			[['click','@e1'],undefined,{key:'click',target:'计算'}],
			[['click-at','10','10'],undefined,{key:'click',target:'计算'}],
			[['click','@e1'],f=>{f.facts.name=''},{key:'clickPosition'}],
			[['click-at','10','10'],f=>{f.facts.name=''},{key:'clickPosition'}],
			[['fill','@e1','小马'],undefined,{key:'fill',target:'计算',value:'小马'}],
			[['fill','@e1','小马'],f=>{f.facts.name=''},{key:'fillUnnamed',value:'小马'}],
			// review P1-A: multi-token values read exactly like the dispatcher —
			// string mode joins the tail, array mode carries one value token.
			[['fill','@e1','hello','world'],undefined,{key:'fill',target:'计算',value:'hello world'}],
			[['fill','@e1','hello world'],undefined,{key:'fill',target:'计算',value:'hello world'}],
			[['type','小马'],undefined,{key:'type',value:'小马'}],
			[['select','@e1','上海'],undefined,{key:'select',target:'计算',value:'上海'}],
			[['select','@e1','option','two','--assert-text','Target'],undefined,{key:'select',target:'计算',value:'option two'}],
			[['paste','text'],undefined,{key:'paste'}],
			[['key','Enter'],undefined,{key:'key',value:'Enter'}],
			// review P1-A: the runtime reads modifiers from parts[2] as one
			// `+`-joined token — `key s control+shift` shows Ctrl+Shift.
			[['key','s','control+shift'],undefined,{key:'key',value:'s',modifiers:['control','shift']}],
			// review P1-B: a page-level target (body) has no element text — click
			// renders the position sentence, never the page body.
			[['click','@e1'],f=>{f.facts.tag='body';f.facts.name='整页正文'.repeat(80)},{key:'clickPosition'}],
			[['evaluate','document.title'],undefined,{key:'evaluate'}],
		]
		for(const [parts,arrange,main] of table){
			const f=fixture();makeLocal(f);arrange?.(f)
			const run=f.auth.perform(parts,f.dispatch)
			const req=await pending(f)
			expect(req.browserAction.card).toBeDefined()
			expect(req.browserAction.card!.main).toEqual(main)
			f.abort.abort();await expect(run).rejects.toThrow('cancelled')
		}
	})
	test('a page-level evaluate card shows site and title and never the page body',async()=>{
		const f=fixture();makeLocal(f);f.facts.name='';f.facts.display={pageTitle:'圣诞树配置'}
		const run=f.auth.perform(['evaluate','document.body.innerText'],f.dispatch)
		const req=await pending(f)
		const card=req.browserAction.card!
		expect(card.variant).toBe('local')
		expect(card.main).toEqual({key:'evaluate'})
		expect(card.facts).toEqual([{key:'site',value:'127.0.0.1:5173'},{key:'title',value:'圣诞树配置'}])
		// no target row, and the page body is nowhere in the fact rows
		expect(card.facts.some(r=>r.key==='target')).toBe(false)
		f.abort.abort();await expect(run).rejects.toThrow('cancelled')
	})
	test('a click-at resolved to the page body shows site and title and never the body text',async()=>{
		// Rule 7 (review adjudication): a page-level target (body/html) has no
		// element text — the body stays out of the fact rows, site/title remain.
		const f=fixture();makeLocal(f);f.facts.tag='body';f.facts.name='整页正文保存提交支付删除'.repeat(6);f.facts.display={pageTitle:'圣诞树配置'}
		const run=f.auth.perform(['click-at','10','10'],f.dispatch)
		const req=await pending(f)
		const card=req.browserAction.card!
		expect(card.main).toEqual({key:'clickPosition'})
		expect(card.facts).toEqual([{key:'site',value:'127.0.0.1:5173'},{key:'title',value:'圣诞树配置'}])
		expect(JSON.stringify(card.facts)).not.toContain('整页正文')
		f.abort.abort();await expect(run).rejects.toThrow('cancelled')
	})
	test('the target label joins the fact row only when the main sentence omits it',async()=>{
		// type omits the target: the label becomes a fact row
		const f=fixture();makeLocal(f);f.facts.name='';f.facts.display={targetLabel:'姓名'}
		let run=f.auth.perform(['type','小马'],f.dispatch)
		let req=await pending(f)
		expect(req.browserAction.card!.main).toEqual({key:'type',value:'小马'})
		expect(req.browserAction.card!.facts).toEqual([{key:'site',value:'127.0.0.1:5173'},{key:'target',value:'姓名'}])
		f.abort.abort();await expect(run).rejects.toThrow('cancelled')
		// click names the target in the main sentence: no target row
		const g=fixture();makeLocal(g);g.facts.display={targetLabel:'许个愿'}
		run=g.auth.perform(['click','@e1'],g.dispatch)
		req=await pending(g)
		expect(g.request!.browserAction.card!.main).toEqual({key:'click',target:'许个愿'})
		expect(g.request!.browserAction.card!.facts).toEqual([{key:'site',value:'127.0.0.1:5173'}])
		g.abort.abort();await expect(run).rejects.toThrow('cancelled')
	})
	test('card.command is never truncated while the legacy Command field stays at 200',async()=>{
		const f=fixture();makeLocal(f)
		const script='x'.repeat(300)
		const run=f.auth.perform(['evaluate',script],f.dispatch)
		const req=await pending(f)
		expect(req.browserAction.card!.command).toBe('evaluate '+script)
		expect(fieldOf(req,'Command')).toHaveLength(200)
		f.abort.abort();await expect(run).rejects.toThrow('cancelled')
	})
	test('card.scope is turnAndSession, alwaysAsk or once',async()=>{
		const f=fixture();makeLocal(f)
		let run=f.auth.perform(['click','@e1'],f.dispatch)
		let req=await pending(f)
		expect(req.browserAction.card!.scope).toBe('turnAndSession')
		f.abort.abort();await expect(run).rejects.toThrow('cancelled')
		const g=fixture();makeLocal(g);g.facts.name='提交'
		run=g.auth.perform(['click','@e1'],g.dispatch)
		req=await pending(g)
		expect(req.browserAction.card!.scope).toBe('alwaysAsk')
		g.abort.abort();await expect(run).rejects.toThrow('cancelled')
		const h=fixture()
		run=h.auth.perform(['click','@e1'],h.dispatch)
		req=await pending(h)
		expect(req.browserAction.card!.scope).toBe('once')
		h.abort.abort();await expect(run).rejects.toThrow('cancelled')
	})
	test('business cards carry the rule 18 main sentence and fact items',async()=>{
		// pay: amount and currency live in the main sentence, not the fact rows
		const f=fixture()
		let run=f.auth.perform(['click','@e1'],f.dispatch)
		let req=await pending(f)
		expect(req.browserAction.card!.variant).toBe('business')
		expect(req.browserAction.card!.main).toEqual({key:'pay',amount:'100',currency:'CNY'})
		expect(req.browserAction.card!.facts).toEqual([{key:'recipient',value:'Merchant'},{key:'order',value:'POO-113-100'},{key:'domain',value:'orders.example.test'}])
		f.abort.abort();await expect(run).rejects.toThrow('cancelled')
		// send: content row only when present
		const g=fixture();g.facts.name='Send';g.facts.formText='Send';g.facts.fields={recipient:'Alice',content:'hello world'}
		run=g.auth.perform(['click','@e1'],g.dispatch)
		req=await pending(g)
		expect(req.browserAction.card!.main).toEqual({key:'send',recipient:'Alice'})
		expect(req.browserAction.card!.facts).toEqual([{key:'content',value:'hello world'},{key:'domain',value:'orders.example.test'}])
		g.abort.abort();await expect(run).rejects.toThrow('cancelled')
		// delete/save: domain only, object lives in the main sentence
		const h=fixture();h.facts.name='删除';h.facts.formText='Delete item';h.facts.fields={objectId:'item-9'}
		run=h.auth.perform(['click','@e1'],h.dispatch)
		req=await pending(h)
		expect(req.browserAction.card!.main).toEqual({key:'delete',object:'item-9'})
		expect(req.browserAction.card!.facts).toEqual([{key:'domain',value:'orders.example.test'}])
		h.abort.abort();await expect(run).rejects.toThrow('cancelled')
		// business 技术细节 carries the target label
		const i=fixture();i.facts.name='保存';i.facts.formText='Save draft';i.facts.fields={objectId:'draft-2'};i.facts.display={targetLabel:'保存草稿按钮'}
		run=i.auth.perform(['click','@e1'],i.dispatch)
		req=await pending(i)
		expect(req.browserAction.card!.main).toEqual({key:'save',object:'draft-2'})
		expect(req.browserAction.card!.targetLabel).toBe('保存草稿按钮')
		i.abort.abort();await expect(run).rejects.toThrow('cancelled')
	})
	test('display facts are excluded from the action digest',async()=>{
		// the page title changing while the card waits is NOT an invalidation
		const f=fixture();makeLocal(f);f.facts.display={pageTitle:'圣诞树配置',targetLabel:'许愿按钮'}
		const run=f.auth.perform(['click','@e1'],f.dispatch)
		const req=await pending(f)
		f.facts.display={pageTitle:'圣诞树配置（1条未读）',targetLabel:'许愿'}
		approve(f,req)
		await run;expect(f.effects).toBe(1)
		// a real fact change still invalidates
		const g=fixture();makeLocal(g);g.facts.display={pageTitle:'t'}
		const run2=g.auth.perform(['click','@e1'],g.dispatch)
		const req2=await pending(g)
		g.facts.name='改名'
		approve(g,req2)
		await expect(run2).rejects.toThrow('changed before dispatch')
	})
})


// ---------- POO-400: two-model agreement and the external confirmation card ----------
const makeExternal=(f:ReturnType<typeof fixture>)=>{f.facts.name='计算';f.facts.formText='';f.facts.inputType='';f.facts.fields={};f.facts.href='';f.facts.role='button';f.facts.tag='button'}
const enableAutoAccept=(f:ReturnType<typeof fixture>)=>{f.policy.policy.autoAcceptEnabled=true;f.policy.policyDigest=browserActionDigest(f.policy.policy)}
describe('POO-400: two-model agreement and the external confirmation card',()=>{
 test('an agreed clean click auto-executes without a card and audits two_model_agreement',async()=>{const f=fixture();enableAutoAccept(f);makeExternal(f);expect(await f.auth.perform(['click','@e1'],f.dispatch,{automatic:true,agreement:'auto'})).toBe(1);expect(f.request).toBeUndefined();expect(f.effects).toBe(1);expect(f.audits).toMatchObject([{result:'dispatching',reason:'two_model_agreement'},{result:'dispatched',reason:'two_model_agreement'}]);expect(f.audits.filter(e=>(e as any).result==='confirmation_requested')).toHaveLength(0)})
 test('agreement never auto-executes evaluate, drag or upload even when both models agree',async()=>{for(const parts of [['evaluate','document.title'],['drag','@e1','@e2'],['upload','@e2','/tmp/owned']]){const f=fixture();enableAutoAccept(f);makeExternal(f);const run=f.auth.perform([...parts],f.dispatch,{automatic:true,agreement:'auto'});const req=await pending(f);expect(f.effects).toBe(0);expect(req.browserAction.card?.variant).toBe('external');f.abort.abort();await expect(run).rejects.toThrow('denied or cancelled');expect(f.effects).toBe(0)}})
 test('a submit-type input never rides the agreement even with a blank label and every other check clean',async()=>{
  // The valueless <input type=submit>: target label and name are both empty
  // so the agreement verdict is null — the inputType gate is the only thing
  // between this click and auto-execution. A submit button confirms every
  // time, whatever it displays.
  const f=fixture();enableAutoAccept(f);makeExternal(f)
  f.facts.tag='input';f.facts.inputType='submit';f.facts.name='';f.facts.role='';f.facts.display={pageTitle:'',targetLabel:''}
  const run=f.auth.perform(['click','@e1'],f.dispatch,{automatic:true,agreement:'auto'})
  const req=await pending(f);expect(f.effects).toBe(0)
  expect(req.browserAction.card?.variant).toBe('external')
  f.abort.abort();await expect(run).rejects.toThrow('denied or cancelled');expect(f.effects).toBe(0)})
 test('a label-less <button type=submit> never rides the agreement',async()=>{
  // The icon-only submit button: no readable text at all, so the dangerous
  // -word check has nothing to see — the submit arm of the gate must catch
  // it exactly like a valueless submit input.
  const f=fixture();enableAutoAccept(f);makeExternal(f)
  f.facts.tag='button';f.facts.inputType='submit';f.facts.name='';f.facts.display={pageTitle:'',targetLabel:''}
  const run=f.auth.perform(['click','@e1'],f.dispatch,{automatic:true,agreement:'auto'})
  const req=await pending(f);expect(f.effects).toBe(0)
  expect(req.browserAction.card?.variant).toBe('external')
  f.abort.abort();await expect(run).rejects.toThrow('denied or cancelled');expect(f.effects).toBe(0)})
 test('a label-less non-submit <button type=button> still rides the agreement',async()=>{
  // The gate must not widen beyond submit controls: an unlabeled plain
  // button is not a form submission and keeps the agreed auto-execution.
  const f=fixture();enableAutoAccept(f);makeExternal(f)
  f.facts.tag='button';f.facts.inputType='button';f.facts.name='';f.facts.display={pageTitle:'',targetLabel:''}
  expect(await f.auth.perform(['click','@e1'],f.dispatch,{automatic:true,agreement:'auto'})).toBe(1)
  expect(f.request).toBeUndefined();expect(f.effects).toBe(1)
  expect(f.audits).toMatchObject([{result:'dispatching',reason:'two_model_agreement'},{result:'dispatched',reason:'two_model_agreement'}])})
 for(const [label,nameText] of [['pure emoji','💾'],['icon-font private use','\uF0C7'],['zero-width space','\u200B']] as const)
  test('a <button type=submit> whose name has no letter or number still asks: '+label,async()=>{
   // Readable text requires an actual letter or number: these names are
   // non-empty yet render nothing readable (trim alone lets them through).
   // In-form context is explicit, not relying on the missing-facts default.
   const f=fixture();enableAutoAccept(f);makeExternal(f)
   f.facts.tag='button';f.facts.inputType='submit';f.facts.name=nameText;f.facts.inForm=true;f.facts.display={pageTitle:'',targetLabel:''}
   const run=f.auth.perform(['click','@e1'],f.dispatch,{automatic:true,agreement:'auto'})
   const req=await pending(f);expect(f.effects).toBe(0)
   expect(req.browserAction.card?.variant).toBe('external')
   f.abort.abort();await expect(run).rejects.toThrow('denied or cancelled');expect(f.effects).toBe(0)})
 test('a <button type=submit> whose name mixes emoji with letters still rides the agreement',async()=>{
  // The gate must not widen: an emoji + 「搜索」 name HAS readable text and
  // stays covered by the agreement dangerous-word check, not forced to a card.
  const f=fixture();enableAutoAccept(f);makeExternal(f)
  f.facts.tag='button';f.facts.inputType='submit';f.facts.name='💾 搜索';f.facts.display={pageTitle:'',targetLabel:''}
  expect(await f.auth.perform(['click','@e1'],f.dispatch,{automatic:true,agreement:'auto'})).toBe(1)
  expect(f.request).toBeUndefined();expect(f.effects).toBe(1)
  expect(f.audits).toMatchObject([{result:'dispatching',reason:'two_model_agreement'},{result:'dispatched',reason:'two_model_agreement'}])})
 test('a label-less <input type=image> never rides the agreement',async()=>{
  // type=image submits the form exactly like type=submit, so the input arm
  // confirms unconditionally — even though the alt text could have carried
  // a dangerous word, an image input never auto-executes.
  const f=fixture();enableAutoAccept(f);makeExternal(f)
  f.facts.tag='input';f.facts.inputType='image';f.facts.name='';f.facts.display={pageTitle:'',targetLabel:''}
  const run=f.auth.perform(['click','@e1'],f.dispatch,{automatic:true,agreement:'auto'})
  const req=await pending(f);expect(f.effects).toBe(0)
  expect(req.browserAction.card?.variant).toBe('external')
  f.abort.abort();await expect(run).rejects.toThrow('denied or cancelled');expect(f.effects).toBe(0)})
 test('a clean-labeled <input type=image> still asks before the agreement',async()=>{
  // Same pin with a clean alt label: input image inputs are unconditional
  // confirms on the agreement path.
  const f=fixture();enableAutoAccept(f);makeExternal(f)
  f.facts.tag='input';f.facts.inputType='image';f.facts.name='';f.facts.display={pageTitle:'',targetLabel:'登录'}
  const run=f.auth.perform(['click','@e1'],f.dispatch,{automatic:true,agreement:'auto'})
  const req=await pending(f);expect(f.effects).toBe(0)
  expect(req.browserAction.card?.variant).toBe('external')
  f.abort.abort();await expect(run).rejects.toThrow('denied or cancelled');expect(f.effects).toBe(0)})
 test('an unreadable icon button OUTSIDE a form rides the agreement (inForm:false)',async()=>{
  // The close ×/carousel ›/menu ☰ class: a default-typed button outside a
  // form cannot submit anything, so an agreed click on an unreadable one
  // keeps the agreed path — this is the behavior the inForm fact restores.
  const f=fixture();enableAutoAccept(f);makeExternal(f)
  f.facts.tag='button';f.facts.inputType='submit';f.facts.name='×';f.facts.inForm=false;f.facts.display={pageTitle:'',targetLabel:''}
  expect(await f.auth.perform(['click','@e1'],f.dispatch,{automatic:true,agreement:'auto'})).toBe(1)
  expect(f.request).toBeUndefined();expect(f.effects).toBe(1)
  expect(f.audits).toMatchObject([{result:'dispatching',reason:'two_model_agreement'},{result:'dispatched',reason:'two_model_agreement'}])})
 test('the same unreadable button INSIDE a form still asks (inForm:true)',async()=>{
  // Symmetric pin: inForm:true must NOT restore the agreement — an in-form
  // unreadable submit button is a blind form submission and confirms.
  const f=fixture();enableAutoAccept(f);makeExternal(f)
  f.facts.tag='button';f.facts.inputType='submit';f.facts.name='×';f.facts.inForm=true;f.facts.display={pageTitle:'',targetLabel:''}
  const run=f.auth.perform(['click','@e1'],f.dispatch,{automatic:true,agreement:'auto'})
  const req=await pending(f);expect(f.effects).toBe(0)
  expect(req.browserAction.card?.variant).toBe('external')
  f.abort.abort();await expect(run).rejects.toThrow('denied or cancelled');expect(f.effects).toBe(0)})
 test('a missing inForm fact reads as inside a form and still asks',async()=>{
  // Conservative default: a host that predates the inForm fact cannot
  // vouch for the button being outside a form, so the card wins.
  const f=fixture();enableAutoAccept(f);makeExternal(f)
  f.facts.tag='button';f.facts.inputType='submit';f.facts.name='×';delete (f.facts as any).inForm;f.facts.display={pageTitle:'',targetLabel:''}
  const run=f.auth.perform(['click','@e1'],f.dispatch,{automatic:true,agreement:'auto'})
  const req=await pending(f);expect(f.effects).toBe(0)
  expect(req.browserAction.card?.variant).toBe('external')
  f.abort.abort();await expect(run).rejects.toThrow('denied or cancelled');expect(f.effects).toBe(0)})
 test('a half-width modifier letter name has no readable text: \\uFF9E asks in a form',async()=>{
  // U+FF9E (halfwidth katakana voiced sound mark) is a MODIFIER letter —
  // the readable-text classes exclude \\p{Lm}, so it renders as a bare
  // diacritic dot and counts as unreadable.
  const f=fixture();enableAutoAccept(f);makeExternal(f)
  f.facts.tag='button';f.facts.inputType='submit';f.facts.name='\uFF9E';f.facts.inForm=true;f.facts.display={pageTitle:'',targetLabel:''}
  const run=f.auth.perform(['click','@e1'],f.dispatch,{automatic:true,agreement:'auto'})
  const req=await pending(f);expect(f.effects).toBe(0)
  expect(req.browserAction.card?.variant).toBe('external')
  f.abort.abort();await expect(run).rejects.toThrow('denied or cancelled');expect(f.effects).toBe(0)})
 test('a digit-only name is readable text: 123 rides the agreement',async()=>{
  // Digits count as readable text (\\p{N}) — a 123-named submit button in
  // a form keeps the agreed path.
  const f=fixture();enableAutoAccept(f);makeExternal(f)
  f.facts.tag='button';f.facts.inputType='submit';f.facts.name='123';f.facts.inForm=true;f.facts.display={pageTitle:'',targetLabel:''}
  expect(await f.auth.perform(['click','@e1'],f.dispatch,{automatic:true,agreement:'auto'})).toBe(1)
  expect(f.request).toBeUndefined();expect(f.effects).toBe(1)
  expect(f.audits).toMatchObject([{result:'dispatching',reason:'two_model_agreement'},{result:'dispatched',reason:'two_model_agreement'}])})
 test('a button-type input with a clean label still rides the agreement',async()=>{
  // The gate is submit-only: an ordinary <input type=button> keeps the
  // agreed auto-execution path.
  const f=fixture();enableAutoAccept(f);makeExternal(f)
  f.facts.tag='input';f.facts.inputType='button';f.facts.name='计算';f.facts.display={pageTitle:'',targetLabel:''}
  expect(await f.auth.perform(['click','@e1'],f.dispatch,{automatic:true,agreement:'auto'})).toBe(1)
  expect(f.request).toBeUndefined();expect(f.effects).toBe(1)
  expect(f.audits).toMatchObject([{result:'dispatching',reason:'two_model_agreement'},{result:'dispatched',reason:'two_model_agreement'}])})
 test('a plain <button> whose default .type reads submit still rides the agreement',async()=>{
  // HTMLButtonElement.type DEFAULTS to 'submit', and the runtime core reads
  // facts.inputType from target.type — so a default <button> reports
  // inputType 'submit'. The gate must require tag 'input', or every agreed
  // click on a plain button loses auto-execution (caught by e2e case 7).
  const f=fixture();enableAutoAccept(f);makeExternal(f)
  f.facts.tag='button';f.facts.inputType='submit';f.facts.name='计算';f.facts.display={pageTitle:'',targetLabel:''}
  expect(await f.auth.perform(['click','@e1'],f.dispatch,{automatic:true,agreement:'auto'})).toBe(1)
  expect(f.request).toBeUndefined();expect(f.effects).toBe(1)
  expect(f.audits).toMatchObject([{result:'dispatching',reason:'two_model_agreement'},{result:'dispatched',reason:'two_model_agreement'}])})
 test('agreement refuses dangerous words (default list, admin list, typed value)',async()=>{
  // default word list on the target
  let f=fixture();enableAutoAccept(f);makeExternal(f);f.facts.name='保存'
  let run=f.auth.perform(['click','@e1'],f.dispatch,{automatic:true,agreement:'auto'})
  let req=await pending(f);expect(f.effects).toBe(0)
  expect(req.browserAction.card?.variant).toBe('external')
  f.abort.abort();await expect(run).rejects.toThrow('denied or cancelled')
  // admin-configured word
  f=fixture();enableAutoAccept(f);makeExternal(f);f.facts.name='发布'
  f.policy.policy.dangerousWords.push('发布');f.policy.policyDigest=browserActionDigest(f.policy.policy)
  run=f.auth.perform(['click','@e1'],f.dispatch,{automatic:true,agreement:'auto'})
  req=await pending(f);expect(f.effects).toBe(0)
  expect(req.browserAction.card?.variant).toBe('external')
  f.abort.abort();await expect(run).rejects.toThrow('denied or cancelled')
  // a dangerous fill VALUE with a clean target (rule 4: arguments match too).
  // Review N2: the value is ONLY in the DEFAULT word list (结算 — not a
  // pay/send/delete/save classifier word, not in the configured list), and
  // the fixture's own 'Pay order' form text is cleared, so the card comes
  // solely from the default-list × fill-argument wiring (review P1-A views).
  f=fixture();enableAutoAccept(f);makeExternal(f);f.facts.name='备注';f.facts.formText='';f.facts.fields={}
  run=f.auth.perform(['fill','@e1','结算'],f.dispatch,{automatic:true,agreement:'auto'})
  req=await pending(f);expect(f.effects).toBe(0)
  expect(req.browserAction.card?.variant).toBe('external')
  f.abort.abort();await expect(run).rejects.toThrow('denied or cancelled');expect(f.effects).toBe(0)
 })
 test('business actions never ride the agreement even when both models agree',async()=>{
  // Review F2a: the FORM TEXT decides the business kind and the target text
  // itself is clean (a subscribe button inside a payment form) — only the
  // kind condition stands between this click and auto-execution.
  const f=fixture();makeExternal(f);f.facts.name='立即开通';f.facts.formText='Pay order'
  f.facts.fields={orderId:'POO-113-100',recipient:'Merchant',amount:'100',currency:'CNY'}
  enableAutoAccept(f)
  const run=f.auth.perform(['click','@e1'],f.dispatch,{automatic:true,agreement:'auto'})
  const req=await pending(f);expect(f.effects).toBe(0)
  expect(req.browserAction.card?.variant).toBe('business')
  expect(req.browserAction.card?.scope).toBe('once')
  f.abort.abort();await expect(run).rejects.toThrow('denied or cancelled');expect(f.effects).toBe(0)})
 test('an agreement never auto-executes while the page facts are incomplete',async()=>{
  // Review F1: an oversized field truncates the probe (incomplete=true) and
  // kindOf then answers 'unknown' BEFORE any dangerous-word check — a clean
  // -labeled button on a payment form must get the card, never ride the
  // agreement. The form text stays free of admin words so ONLY the
  // incomplete gate stands between this click and auto-execution.
  const f=fixture();makeExternal(f);f.facts.name='立即开通';f.facts.formText='会员开通 订单金额199元'
  f.facts.fields={orderId:'SUB-9',recipient:'服务商',amount:'199',currency:'CNY'};f.facts.incomplete=true
  enableAutoAccept(f)
  const run=f.auth.perform(['click','@e1'],f.dispatch,{automatic:true,agreement:'auto'})
  const req=await pending(f);expect(f.effects).toBe(0)
  expect(req.browserAction.card?.variant).toBe('external')
  f.abort.abort();await expect(run).rejects.toThrow('denied or cancelled');expect(f.effects).toBe(0)})
 test('an agreement confirm request forces the card for an ordinary fill and dispatches once allowed',async()=>{
  // Review F2b: act sends agreement:'confirm' but NO test passed it straight
  // to perform. The fill value stays clear of BOTH word lists so the kind is
  // genuinely 'ordinary' — the card can only come from the confirm flag (the
  // suggested 删除 would be kindOf-'unknown' via the admin list and would not
  // guard this condition).
  const f=fixture();makeExternal(f);enableAutoAccept(f)
  const run=f.auth.perform(['fill','@e1','填写备注'],f.dispatch,{automatic:true,agreement:'confirm'})
  const req=await pending(f);expect(f.effects).toBe(0)
  expect(req.browserAction.card?.variant).toBe('external')
  expect(req.browserAction.card?.main).toEqual({key:'fill',target:'计算',value:'填写备注'})
  expect(approve(f,req)).toBe(true);expect(await run).toBe(1);expect(f.effects).toBe(1)
  expect(f.audits.filter(e=>(e as any).result==='confirmation_requested')).toHaveLength(1)})
 test('an agreement confirm request forces the card for a clean navigation and dispatches once allowed',async()=>{
  const f=fixture();makeExternal(f);enableAutoAccept(f)
  const run=f.auth.perform(['navigate','https://example.test/help'],f.dispatch,{automatic:true,agreement:'confirm'})
  const req=await pending(f);expect(f.effects).toBe(0)
  expect(req.browserAction.card?.variant).toBe('external')
  expect(req.browserAction.card?.main).toEqual({key:'navigate',url:'https://example.test/help'})
  expect(approve(f,req)).toBe(true);expect(await run).toBe(1);expect(f.effects).toBe(1)})
 test('a legacy automatic call without agreement keeps the old behavior and never audits two_model_agreement',async()=>{
  // Review F2c: callers from before POO-400 pass automatic without agreement —
  // an unknown external action still asks, an ordinary one still dispatches
  // free, and no audit event may claim two_model_agreement.
  const f=fixture();makeExternal(f);f.facts.name='继续';enableAutoAccept(f)
  const run=f.auth.perform(['click','@e1'],f.dispatch,{automatic:true})
  const req=await pending(f);expect(f.effects).toBe(0)
  expect(req.browserAction.card?.variant).toBe('external')
  f.abort.abort();await expect(run).rejects.toThrow('denied or cancelled')
  const g=fixture();makeExternal(g);g.facts.name='打开项目详情';enableAutoAccept(g)
  await g.auth.perform(['click','@e1'],g.dispatch,{automatic:true});expect(g.effects).toBe(1);expect(g.request).toBeUndefined()
  expect([...f.audits,...g.audits].some(e=>(e as any).reason==='two_model_agreement')).toBe(false)})
 test('the key name joins the agreement danger match (key Delete never auto-executes)',async()=>{
  // Review F2d: agreementArgumentText wires keyStroke(parts).key into the
  // verdict. 'delete' is dropped from the ADMIN list here so the default
  // -pattern hit comes ONLY through the key wiring (and review F5's
  // classifier-text gate must not mask it either).
  const f=fixture();makeExternal(f);f.facts.tag='input';f.facts.role='';f.facts.name='搜索框';f.facts.inputType='text'
  f.policy.policy.dangerousWords=f.policy.policy.dangerousWords.filter(word=>word!=='delete')
  enableAutoAccept(f)
  const run=f.auth.perform(['key','Delete'],f.dispatch,{automatic:true,agreement:'auto'})
  const req=await pending(f);expect(f.effects).toBe(0)
  expect(req.browserAction.card?.variant).toBe('external')
  f.abort.abort();await expect(run).rejects.toThrow('denied or cancelled');expect(f.effects).toBe(0)})
 for(const name of ['结算','预订'])test('the default dangerous word list keeps an agreed click on the card path: '+name,async()=>{
  // Review F2e: pure-function tests pin DEFAULT_DANGEROUS_PATTERN in
  // isolation; these pin the end-to-end perform outcome — a default-list
  // target under a full agreement request still shows a card, zero dispatch.
  // Review N3: the targets are ONLY in the default list (not pay/send/
  // delete/save classifier words, not in the configured list), so deleting
  // the default-list match itself would turn these red — the kind gate
  // alone cannot produce this card.
  const f=fixture();makeExternal(f);f.facts.name=name;enableAutoAccept(f)
  const run=f.auth.perform(['click','@e1'],f.dispatch,{automatic:true,agreement:'auto'})
  const req=await pending(f);expect(f.effects).toBe(0)
  expect(req.browserAction.card?.variant).toBe('external')
  f.abort.abort();await expect(run).rejects.toThrow('denied or cancelled');expect(f.effects).toBe(0)})
 for(const name of ['Ｓａｖｅ','Ｐａｙ Ｎｏｗ','保\u200b存','del\u200bete'])test('the agreement danger match normalizes lookalikes and invisible characters: '+JSON.stringify(name),async()=>{
  // Review F4: fullwidth forms and zero-width insertions defeated BOTH word
  // lists (default pattern and admin list) and the act branch auto-executed
  // them. agreementBlock now NFKC-folds and strips \p{Cf} before matching;
  // kindOf stays untouched, so the kind here is 'unknown' and ONLY the
  // verdict blocks the agreement.
  const f=fixture();makeExternal(f);f.facts.name=name;enableAutoAccept(f)
  const run=f.auth.perform(['click','@e1'],f.dispatch,{automatic:true,agreement:'auto'})
  const req=await pending(f);expect(f.effects).toBe(0)
  expect(req.browserAction.card?.variant).toBe('external')
  f.abort.abort();await expect(run).rejects.toThrow('denied or cancelled');expect(f.effects).toBe(0)})
 test('configured danger in the form text keeps an agreed unknown action on the card path',async()=>{
  // Review F5: the classifier (kindOf) already reads the form text via
  // actionText() — for kind 'unknown' the agreement must apply the SAME text
  // and the SAME admin word list, or a direct dispatch (card) would be
  // stricter than the agreed act path (auto-execute).
  const f=fixture();makeExternal(f);f.facts.name='备注';f.facts.formText='publish'
  f.facts.tag='input';f.facts.role='';f.facts.inputType='text'
  f.policy.policy.dangerousWords.push('publish');enableAutoAccept(f)
  const run=f.auth.perform(['fill','@e1','hello'],f.dispatch,{automatic:true,agreement:'auto'})
  const req=await pending(f);expect(f.effects).toBe(0)
  expect(req.browserAction.card?.variant).toBe('external')
  f.abort.abort();await expect(run).rejects.toThrow('denied or cancelled');expect(f.effects).toBe(0)})
 test('loopback pages ignore agreement and keep the POO-378 behavior',async()=>{
  // safe mode + agreement auto: still the local card, still turn-scoped
  const f=fixture();enableAutoAccept(f);makeLocal(f)
  const run=f.auth.perform(['click','@e1'],f.dispatch,{automatic:true,agreement:'auto'})
  const req=await pending(f);expect(f.effects).toBe(0)
  expect(req.browserAction.card?.variant).toBe('local')
  expect(req.browserAction.card?.scope).toBe('turnAndSession')
  expect(approve(f,req)).toBe(true);await run;expect(f.effects).toBe(1)
  expect(f.audits.some(e=>(e as any).result==='dispatching'&&(e as any).reason==='two_model_agreement')).toBe(false)
  // allow-all + agreement auto: permission_mode stays the audit source
  const g=fixture();enableAutoAccept(g);g.setMode('allow-all');makeLocal(g)
  await g.auth.perform(['evaluate','window.writes++'],g.dispatch,{automatic:true,agreement:'auto'})
  expect(g.request).toBeUndefined();expect(g.effects).toBe(1)
  expect(g.audits[0]).toMatchObject({result:'dispatching',reason:'permission_mode'})
 })
 test('two different external blocked actions in one turn each show their own card',async()=>{const f=fixture();makeExternal(f);const a=f.auth.perform(['click','@e1'],f.dispatch);const reqA=await pending(f);f.facts.name='展开设置';f.facts.display={targetLabel:'展开设置'};const b=f.auth.perform(['key','Escape'],f.dispatch);for(let i=0;i<50&&f.request===reqA;i++)await new Promise(r=>setTimeout(r,1));const reqB=f.request!;expect(reqB.requestId).not.toBe(reqA.requestId);expect(reqB.browserAction.card?.variant).toBe('external');expect(reqB.browserAction.card?.main).toEqual({key:'key',value:'Escape'});const aDone=a.then(():undefined=>undefined,(e:unknown)=>e as Error),bDone=b.then(():undefined=>undefined,(e:unknown)=>e as Error);f.abort.abort();expect(String(await aDone)).toContain('denied or cancelled');expect(String(await bDone)).toContain('denied or cancelled');expect(f.effects).toBe(0)})
 test('a denied command is never agreement-auto-executed again in the same turn',async()=>{const f=fixture();enableAutoAccept(f);makeExternal(f);const first=f.auth.perform(['click','@e1'],f.dispatch);const req=await pending(f);expect(f.auth.resolve(req.requestId,f.scope,{allowed:false,actionDigest:req.actionDigest})).toBe(true);await expect(first).rejects.toThrow('denied');expect(f.effects).toBe(0);const second=f.auth.perform(['click','@e1'],f.dispatch,{automatic:true,agreement:'auto'});for(let i=0;i<50&&f.request===req;i++)await new Promise(r=>setTimeout(r,1));const req2=f.request!;expect(req2.requestId).not.toBe(req.requestId);expect(f.effects).toBe(0);expect(req2.browserAction.card?.variant).toBe('external');const secondDone=second.then(():undefined=>undefined,(e:unknown)=>e as Error);f.abort.abort();expect(String(await secondDone)).toContain('denied or cancelled');f.auth.cancel();f.rearm();expect(await f.auth.perform(['click','@e1'],f.dispatch,{automatic:true,agreement:'auto'})).toBe(1);expect(f.effects).toBe(1)})
 test('a denial survives an element re-render that changed the @eN ref (denial key ignores the ref)',async()=>{
  // Review F3: the denial key is verb + target text + arguments, not the
  // volatile @eN reference — after the user refuses click @e1 the SAME
  // button re-registered as @e2 must still not ride the agreement (two
  // distinct buttons sharing a label also get the card: 宁多弹卡, accepted).
  const f=fixture();enableAutoAccept(f);makeExternal(f);f.facts.name='收起产品面板'
  const first=f.auth.perform(['click','@e1'],f.dispatch)
  const req=await pending(f)
  expect(f.auth.resolve(req.requestId,f.scope,{allowed:false,actionDigest:req.actionDigest})).toBe(true)
  await expect(first).rejects.toThrow('denied');expect(f.effects).toBe(0)
  const second=f.auth.perform(['click','@e2'],f.dispatch,{automatic:true,agreement:'auto'})
  for(let i=0;i<50&&f.request===req;i++)await new Promise(r=>setTimeout(r,1))
  const req2=f.request!
  expect(req2.requestId).not.toBe(req.requestId);expect(f.effects).toBe(0)
  expect(req2.browserAction.card?.variant).toBe('external')
  const secondDone=second.then(():undefined=>undefined,(e:unknown)=>e as Error)
  f.abort.abort();expect(String(await secondDone)).toContain('denied or cancelled');expect(f.effects).toBe(0)})
 test('an external card refuses always-allow and writes no authorization',async()=>{const f=fixture();makeExternal(f);f.facts.name='继续';const run=f.auth.perform(['click','@e1'],f.dispatch);const req=await pending(f);expect(f.effects).toBe(0);expect(req.browserAction.card?.scope).toBe('once');expect(f.auth.resolve(req.requestId,f.scope,{allowed:true,alwaysAllow:true,actionDigest:req.actionDigest})).toBe(false);f.abort.abort();await expect(run).rejects.toThrow('denied or cancelled');expect(f.sessionGrants.size).toBe(0)})
 test('an external card never contains the page body text',async()=>{const f=fixture();makeExternal(f);f.facts.tag='body';f.facts.role='';f.facts.name='整页正文保存提交支付删除'.repeat(20);f.facts.display={pageTitle:'控制台'};const run=f.auth.perform(['evaluate','document.title'],f.dispatch);const req=await pending(f);const card=req.browserAction.card!;expect(card.variant).toBe('external');expect(card.main).toEqual({key:'evaluate'});expect(card.facts.map(r=>r.key)).toEqual(['site','title']);expect(JSON.stringify(req.browserAction)).not.toContain('整页正文');f.abort.abort();await expect(run).rejects.toThrow('denied or cancelled')})
 test('an external card command is never truncated (rule 9)',async()=>{
  const f=fixture();makeExternal(f);f.facts.tag='body';f.facts.role='';f.facts.name=''
  const script='window.cfg='+JSON.stringify('x'.repeat(200))
  const run=f.auth.perform(['evaluate',script],f.dispatch)
  const req=await pending(f)
  expect(req.browserAction.card!.command).toBe('evaluate '+script)
  expect(req.browserAction.fields.find(([label])=>label==='Command')?.[1]).toBe('evaluate '+script)
  f.abort.abort();await expect(run).rejects.toThrow('cancelled')})
 test('the external card site row is the TOP-LEVEL host, not a cross-origin frame host (rule 9)',async()=>{
  const f=fixture();makeExternal(f);f.facts.name='继续'
  f.facts.url='https://shop.example/';f.facts.frameUrl='https://frame.example/'
  const run=f.auth.perform(['click','@e1'],f.dispatch)
  const req=await pending(f)
  const card=req.browserAction.card!
  expect(card.facts.find(row=>row.key==='site')?.value).toBe('shop.example')
  expect(card.facts.find(row=>row.key==='frame')?.value).toBe('frame.example')
  f.abort.abort();await expect(run).rejects.toThrow('cancelled')})
 test('a click-at resolved to the page body keeps the 500-char body text out of the external card (gate: body/html/evaluate)',async()=>{
  // Review F6: externalElementText's body/html early return — deleting it
  // makes the concrete click-at fall through to facts.name (the page body)
  // and this test goes red on the main sentence AND the legacy target row.
  const f=fixture();makeExternal(f);f.facts.tag='body';f.facts.role='';f.facts.name='页面正文'.repeat(125)
  const run=f.auth.perform(['click-at','10','10'],f.dispatch)
  const req=await pending(f)
  expect(req.browserAction.card!.main).toEqual({key:'clickPosition'})
  expect(JSON.stringify(req.browserAction)).not.toContain('页面正文')
  expect(req.browserAction.fields.find(([label])=>label==='目标')?.[1]).toBe('body')
  f.abort.abort();await expect(run).rejects.toThrow('cancelled')})
 test('a key on a plain container never leaks the container text into the external card (gate: concrete/interactive fallback)',async()=>{
  // Review F6: no @eN/click-at concrete target, no role, tag outside the
  // interactive list — externalElementText must answer '' so the container's
  // text reaches neither a fact row nor the legacy target row.
  const f=fixture();makeExternal(f);f.facts.tag='div';f.facts.role='';f.facts.name='普通容器文字标记'
  const run=f.auth.perform(['key','Escape'],f.dispatch)
  const req=await pending(f)
  expect(req.browserAction.card!.main).toEqual({key:'key',value:'Escape'})
  expect(req.browserAction.card!.facts.some(row=>row.key==='target')).toBe(false)
  expect(JSON.stringify(req.browserAction)).not.toContain('普通容器文字标记')
  expect(req.browserAction.fields.find(([label])=>label==='目标')?.[1]).toBe('div')
  f.abort.abort();await expect(run).rejects.toThrow('cancelled')})
 test('allowing one external card does not free the next blocked action (rule 8)',async()=>{const f=fixture();makeExternal(f);const run=f.auth.perform(['click','@e1'],f.dispatch);const req=await pending(f);expect(approve(f,req)).toBe(true);await run;expect(f.effects).toBe(1);f.facts.name='展开设置';f.facts.display={targetLabel:'展开设置'};const run2=f.auth.perform(['key','Escape'],f.dispatch);for(let i=0;i<50&&f.request===req;i++)await new Promise(r=>setTimeout(r,1));const req2=f.request!;expect(req2.requestId).not.toBe(req.requestId);expect(f.effects).toBe(1);expect(req2.browserAction.card?.scope).toBe('once');const run2Done=run2.then(():undefined=>undefined,(e:unknown)=>e as Error);f.abort.abort();expect(String(await run2Done)).toContain('denied or cancelled');expect(f.sessionGrants.size).toBe(0)})
 test('external card main sentences for the thirteen controlled verbs (rule 9)',async()=>{
  const inline=(f:ReturnType<typeof fixture>)=>{f.facts.hasInlineMutation=true}
  const table:[
   string[],
   ((f:ReturnType<typeof fixture>)=>void)|undefined,
   BrowserActionMain
  ][]=[
   [['click','@e1'],undefined,{key:'click',target:'计算'}],
   [['click-at','10','10'],undefined,{key:'click',target:'计算'}],
   [['click','@e1'],f=>{f.facts.name='';f.facts.role=''},{key:'clickPosition'}],
   [['fill','@e1','小马'],inline,{key:'fill',target:'计算',value:'小马'}],
   [['fill','@e1','小马'],f=>{f.facts.hasInlineMutation=true;f.facts.name='';f.facts.role=''},{key:'fillUnnamed',value:'小马'}],
   [['type','小马'],inline,{key:'type',value:'小马'}],
   [['select','@e1','上海'],undefined,{key:'select',target:'计算',value:'上海'}],
   [['paste','text'],inline,{key:'paste'}],
   [['key','Escape'],undefined,{key:'key',value:'Escape'}],
   [['key','s','control+shift'],undefined,{key:'key',value:'s',modifiers:['control','shift']}],
   [['evaluate','document.title'],undefined,{key:'evaluate'}],
   [['drag','@e1','@e2'],undefined,{key:'drag'}],
   [['upload','@e2','/tmp/a','/tmp/b'],undefined,{key:'upload',count:2}],
   [['navigate','https://example.test/pay'],undefined,{key:'navigate',url:'https://example.test/pay'}],
   [['back'],f=>{f.facts.name='保存草稿'},{key:'back'}],
   [['forward'],f=>{f.facts.name='提交订单'},{key:'forward'}],
  ]
  for(const [parts,arrange,main] of table){
   const f=fixture();makeExternal(f);arrange?.(f)
   const run=f.auth.perform(parts,f.dispatch)
   const req=await pending(f)
   expect(req.browserAction.card?.variant).toBe('external')
   expect(req.browserAction.card!.main).toEqual(main)
   f.abort.abort();await expect(run).rejects.toThrow('cancelled')
  }
 })
 test('an agreed navigation with a model-execute verdict dispatches cardless (fourth round: browse skips the forced card)',async()=>{
  // Fourth-round review P3 REVERSAL of the old "perform forces the card" pin:
  // when the MODEL executes (clean navigate → browse), act 'auto' no longer
  // forces the card — otherwise every remembered-grant/browse allow would be
  // re-asked. The navigation still never rides the AGREEMENT itself (verdict
  // 'navigation', so the audit reason is model:browse, NOT two_model_agreement),
  // and agreement:'confirm' keeps forcing the card (pinned below).
  const f=fixture();enableAutoAccept(f);makeExternal(f)
  expect(await f.auth.perform(['navigate','https://example.test/help'],f.dispatch,{automatic:true,agreement:'auto'})).toBe(1)
  expect(f.request).toBeUndefined();expect(f.effects).toBe(1)
  expect(f.audits.filter(e=>(e as any).result==='confirmation_requested')).toHaveLength(0)
  expect((f.audits.find(e=>(e as any).result==='dispatching')as any)?.reason).toBe('model:browse')})
 test('a dangerous agreed target shows the card and dispatches once allowed',async()=>{const f=fixture();enableAutoAccept(f);makeExternal(f);f.facts.name='保存';f.facts.fields={};const run=f.auth.perform(['click','@e1'],f.dispatch,{automatic:true,agreement:'auto'});const req=await pending(f);expect(f.effects).toBe(0);expect(req.browserAction.card?.main).toEqual({key:'click',target:'保存'});expect(f.audits).toMatchObject([{kind:'save',result:'confirmation_requested'}]);expect(approve(f,req)).toBe(true);expect(await run).toBe(1);expect(f.effects).toBe(1);expect(f.audits.some(e=>(e as any).result==='dispatching'&&(e as any).reason==='confirmed')).toBe(true)})
 test('the managed switch and the automatic flag both gate the agreement',async()=>{
  // switch off + automatic: the retained policy error (compat rule)
  const f=fixture();makeExternal(f)
  await expect(f.auth.perform(['click','@e1'],f.dispatch,{automatic:true,agreement:'auto'})).rejects.toThrow('disabled by current policy')
  expect(f.effects).toBe(0);expect(f.request).toBeUndefined()
  // switch off without automatic: 'auto' is refused — the card asks
  const g=fixture();makeExternal(g)
  const run=g.auth.perform(['click','@e1'],g.dispatch,{agreement:'auto'})
  const req=await pending(g);expect(g.effects).toBe(0)
  expect(req.browserAction.card?.variant).toBe('external')
  g.abort.abort();await expect(run).rejects.toThrow('denied or cancelled')
  // switch on but no automatic flag: still a card
  const h=fixture();enableAutoAccept(h);makeExternal(h)
  const run2=h.auth.perform(['click','@e1'],h.dispatch,{agreement:'auto'})
  const req2=await pending(h);expect(h.effects).toBe(0)
  expect(req2.browserAction.card?.variant).toBe('external')
  h.abort.abort();await expect(run2).rejects.toThrow('denied or cancelled')
 })
 test('DEFECT-02: a save-labelled input forces the external card under full agreement (danger word rides display.targetLabel)',async()=>{
  // <input type=submit value=保存> carries its label ONLY in display.targetLabel
  // (no innerText, facts.name stays empty by design). The agreement view reads
  // targetLabel, so the dangerous word must block the auto-execution here —
  // before the label probe learned input values this auto-dispatched cardless.
  const f=fixture();enableAutoAccept(f);makeExternal(f)
  f.facts.tag='input';f.facts.role='';f.facts.name='';f.facts.inputType='button'
  f.facts.display={targetLabel:'保存'}
  const run=f.auth.perform(['click','@e1'],f.dispatch,{automatic:true,agreement:'auto'})
  const req=await pending(f);expect(f.effects).toBe(0)
  expect(req.browserAction.card?.variant).toBe('external')
  expect(req.browserAction.card?.main).toEqual({key:'click',target:'保存'})
  f.abort.abort();await expect(run).rejects.toThrow('denied or cancelled');expect(f.effects).toBe(0)})
 test('DEFECT-02: a clean-text input still auto-executes under full agreement',async()=>{
  const f=fixture();enableAutoAccept(f);makeExternal(f)
  f.facts.tag='input';f.facts.role='';f.facts.name='';f.facts.inputType='button'
  f.facts.display={targetLabel:'查看记录'}
  expect(await f.auth.perform(['click','@e1'],f.dispatch,{automatic:true,agreement:'auto'})).toBe(1)
  expect(f.request).toBeUndefined();expect(f.effects).toBe(1)
  expect((f.audits.filter(e=>(e as any).result==='dispatched').at(-1) as any)?.reason).toBe('two_model_agreement')})
})

// ---------------------------------------------------------------------------
// POO-473 交付物 3（凭证打码）: a credential card (password/OTP target probe,
// or a 16–19 digit input value) carries ●×8 wherever the fill value would
// appear — card.main, card.command (technical details) and the legacy fields
// command row. Presentation only: the digest is unchanged, so approving the
// masked card still dispatches the REAL value.
// ---------------------------------------------------------------------------
const fieldOf473=(req:BrowserActionConfirmation,label:string)=>req.browserAction.fields.find(([l])=>l===label)?.[1]
describe('Host browser authorization — POO-473 credential masking',()=>{
	test('a credential-target fill card masks the value on the face, in the details and in the legacy fields',async()=>{
		const f=fixture()
		f.facts.display={isCredentialTarget:true}
		f.facts.tag='input';f.facts.inputType='password';f.facts.role='';f.facts.name='';f.facts.formText=''
		const run=f.auth.perform(['fill','@e4','p@ssw0rd-明文'],f.dispatch)
		const req=await pending(f)
		const card=req.browserAction.card!
		expect(card.scope).toBe('once')
		expect(card.main).toEqual({key:'fillUnnamed',value:'●●●●●●●●'})
		expect(card.command).toBe('fill @e4 ●●●●●●●●')
		expect(fieldOf473(req,'Command')).toBe('fill @e4 ●●●●●●●●')
		// The plaintext appears NOWHERE in the presented card.
		expect(JSON.stringify(req.browserAction)).not.toContain('p@ssw0rd')
		// Approving the masked card dispatches the REAL value (digest untouched).
		expect(approve(f,req)).toBe(true);expect(await run).toBe(1);expect(f.effects).toBe(1)
	})
	test('a grouped 16–19 digit card number masks like a credential',async()=>{
		const f=fixture()
		f.facts.display={isCredentialTarget:false}
		f.facts.tag='input';f.facts.inputType='text';f.facts.role='';f.facts.name='';f.facts.formText=''
		const run=f.auth.perform(['fill','@e5','4111 1111 1111 1111'],f.dispatch)
		const req=await pending(f)
		expect(req.browserAction.card!.command).toBe('fill @e5 ●●●●●●●●')
		expect(JSON.stringify(req.browserAction)).not.toContain('4111')
		f.abort.abort();await expect(run).rejects.toThrow('denied or cancelled')
	})
	test('a plain fill card keeps its value verbatim (no over-masking)',async()=>{
		const f=fixture()
		f.facts.incomplete=true
		f.facts.tag='input';f.facts.inputType='text';f.facts.role='';f.facts.name='';f.facts.formText=''
		const run=f.auth.perform(['fill','@e6','hello world'],f.dispatch)
		const req=await pending(f)
		expect(req.browserAction.card!.command).toBe('fill @e6 hello world')
		expect(req.browserAction.card!.main).toEqual({key:'fillUnnamed',value:'hello world'})
		f.abort.abort();await expect(run).rejects.toThrow('denied or cancelled')
	})
	test('a typed card number masks too (type verb)',async()=>{
		const f=fixture()
		f.facts.tag='input';f.facts.inputType='text';f.facts.role='';f.facts.name='';f.facts.formText=''
		const run=f.auth.perform(['type','4111111111111111'],f.dispatch)
		const req=await pending(f)
		expect(req.browserAction.card!.command).toBe('type ●●●●●●●●')
		expect(JSON.stringify(req.browserAction)).not.toContain('4111111111111111')
		f.abort.abort();await expect(run).rejects.toThrow('denied or cancelled')
	})
})

// ---------------------------------------------------------------------------
// POO-473 (spec §7 统一四键): the LOCAL preview page's 始终允许 answer —
// persistent rides the same two gates (resolve() + the card's own offer) and
// lands in the injected localSiteForeverGrant host; the stored grant then
// covers every later CLEAN local action on the origin (dangerous-word
// actions still ask), audited as forever_grant.
// ---------------------------------------------------------------------------
describe('Host browser authorization — POO-473 localSite forever level',()=>{
	function localFixture(){
		const base=fixture()
		const localSiteGrants=new Set<string>()
			// Prototype-delegate to the base fixture so its LIVE getters
		// (abort/audits/effects/...) keep working through f; the delegate's own
		// `request` property shadows the base's read-only getter and is what
		// this auth's confirm writes (the base getter has no setter).
		const f=Object.create(base) as ReturnType<typeof fixture>&{auth:BrowserActionAuthorization,localSiteGrants:Set<string>,request:BrowserActionConfirmation|undefined,settledCalls:Array<{requestId:string,phase:'invalidated_before_dispatch'|'dispatched_outcome_unknown',reason:BrowserActionSettleReason}>}
		const auth=new BrowserActionAuthorization({audit:event=>{base.audits.push(event)},scope:()=>({...base.scope}),assertCurrent:()=>{},facts:async()=>structuredClone(base.facts),policy:async()=>structuredClone(base.policy),userMessages:()=>base.users,confirm:r=>{f.request=r},signal:()=>base.abort.signal,settled:(requestId,phase,reason)=>{f.settledCalls.push({requestId,phase,reason})},permissionMode:()=>undefined,sessionGrant:{has:origin=>base.sessionGrants.has(origin),add:origin=>base.sessionGrants.add(origin)},localSiteForeverGrant:{has:origin=>localSiteGrants.has(origin),add:origin=>localSiteGrants.add(origin)},retryDelay:async()=>{}})
		f.auth=auth
		f.localSiteGrants=localSiteGrants
		// JSC walks the prototype for plain assignment and hits the base's
		// getter-only accessors — define own writable slots instead.
		Object.defineProperty(f,'request',{value:undefined,writable:true,configurable:true})
		Object.defineProperty(f,'settledCalls',{value:[] as Array<{requestId:string,phase:'invalidated_before_dispatch'|'dispatched_outcome_unknown',reason:BrowserActionSettleReason}>,writable:true,configurable:true})
		return f
	}
	test('a persistent answer on a clean local card writes the localSite grant and keeps the session grant',async()=>{
		const f=localFixture();makeLocal(f)
		const run=f.auth.perform(['click','@e1'],f.dispatch)
		const req=await pending(f)
		expect(req.browserAction.card?.scope).toBe('turnAndSession')
		// persistent rides the forever gate: accepted, both grants written.
		expect(f.auth.resolve(req.requestId,f.scope,{allowed:true,alwaysAllow:true,persistent:true,actionDigest:req.actionDigest})).toBe(true)
		await run;expect(f.effects).toBe(1)
		expect(f.localSiteGrants.has('http://127.0.0.1:5173')).toBe(true)
		expect(f.sessionGrants.has('http://127.0.0.1:5173')).toBe(true)
		// The turn grant still covers later actions in the same turn.
		f.facts.name='生成'
		await f.auth.perform(['click','@e2'],f.dispatch);expect(f.effects).toBe(2)
	})
	test('a bare persistent answer without alwaysAllow writes no remember tier (审查 P2 闸收紧)',async()=>{
		const f=localFixture();makeLocal(f)
		const run=f.auth.perform(['click','@e1'],f.dispatch)
		const req=await pending(f)
		expect(req.browserAction.card?.scope).toBe('turnAndSession')
		// persistent alone is consumed (same semantics as the website path's
		// persistent-only answer) but the FOREVER write additionally demands
		// alwaysAllow === true — nothing lands in either remember tier.
		expect(f.auth.resolve(req.requestId,f.scope,{allowed:true,persistent:true,actionDigest:req.actionDigest})).toBe(true)
		await run;expect(f.effects).toBe(1)
		expect(f.localSiteGrants.size).toBe(0)
		expect(f.sessionGrants.size).toBe(0)
		// The per-turn grant still covers later actions of the same turn —
		// the tightened gate only narrows the long-lived write.
		f.facts.name='生成'
		await f.auth.perform(['click','@e2'],f.dispatch);expect(f.effects).toBe(2)
	})
	test('a persistent answer on an always-ask local card is rejected without writing',async()=>{
		const f=localFixture();makeLocal(f);f.facts.name='提交'
		const run=f.auth.perform(['click','@e1'],f.dispatch)
		const req=await pending(f)
		expect(req.browserAction.card?.scope).toBe('alwaysAsk')
		expect(f.auth.resolve(req.requestId,f.scope,{allowed:true,alwaysAllow:true,persistent:true,actionDigest:req.actionDigest})).toBe(false)
		expect(f.localSiteGrants.size).toBe(0);expect(f.sessionGrants.size).toBe(0)
		// unwind with a plain denial
		expect(f.auth.resolve(req.requestId,f.scope,{allowed:false,actionDigest:req.actionDigest})).toBe(true)
		await expect(run).rejects.toThrow('denied')
	})
	test('a stored localSite grant covers later clean actions without a card and audits forever_grant',async()=>{
		const f=localFixture();makeLocal(f);f.localSiteGrants.add('http://127.0.0.1:5173')
		f.users[0]!.text='全新的一轮消息'
		await f.auth.perform(['click','@e1'],f.dispatch)
		expect(f.request).toBeUndefined();expect(f.effects).toBe(1)
		expect(f.audits.some(e=>(e as any).result==='dispatching'&&(e as any).reason==='forever_grant')).toBe(true)
		expect(f.audits.some(e=>(e as any).result==='dispatched'&&(e as any).reason==='forever_grant')).toBe(true)
	})
	test('a stored localSite grant never covers a dangerous-word local action',async()=>{
		const f=localFixture();makeLocal(f);f.localSiteGrants.add('http://127.0.0.1:5173');f.facts.name='提交'
		const run=f.auth.perform(['click','@e1'],f.dispatch)
		const req=await pending(f);expect(f.effects).toBe(0)
		expect(req.browserAction.card?.scope).toBe('alwaysAsk')
		f.abort.abort();await expect(run).rejects.toThrow('cancelled')
	})
	test('a localSite grant is keyed by the origin: another loopback origin still asks',async()=>{
		const f=localFixture();makeLocal(f);f.localSiteGrants.add('http://127.0.0.1:5173')
		const g=localFixture();makeLocal(g,'http://localhost:4173/');g.localSiteGrants.add('http://127.0.0.1:5173')
		const run=g.auth.perform(['click','@e1'],g.dispatch)
		await pending(g);expect(g.effects).toBe(0)
		g.abort.abort();await expect(run).rejects.toThrow('cancelled')
	})
})

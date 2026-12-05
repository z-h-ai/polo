import {describe,test,expect} from 'bun:test'
import {BrowserActionAuthorization,BrowserActionNotDispatched,browserActionDigest,type BrowserActionFacts,type BrowserActionScope,type BrowserActionConfirmation} from '../browser-action-authorization'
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
 let settledCalls:Array<{requestId:string,phase:'invalidated_before_dispatch'|'dispatched_outcome_unknown'}>=[]
 const auth=new BrowserActionAuthorization({audit:event=>{audits.push(event);return auditHook?.(event)},scope:()=>({...scope}),assertCurrent:s=>{if(JSON.stringify(scope)!==JSON.stringify(s))throw Error('scope changed')},facts:async()=>{probes++;return structuredClone(facts)},policy:async()=>{if(policyFailure)throw Error('policy read failed');return structuredClone(policy)},userMessages:()=>users,confirm:r=>{request=r},signal:()=>abort.signal,settled:(requestId,phase)=>{settledCalls.push({requestId,phase})},retryDelay:async ms=>{delays.push(ms);await retryDelayHook?.(ms)}})
 return {setAuditHook(hook:typeof auditHook){auditHook=hook},setRetryDelayHook(hook:typeof retryDelayHook){retryDelayHook=hook},audits,get delays(){return delays},get probes(){return probes},get settledCalls(){return settledCalls},auth,scope,facts,policy,users,get abort(){return abort},rearm(){abort=new AbortController()},get request(){return request},get effects(){return effects},dispatch:async()=>++effects,setPolicyFailure(){policyFailure=true}}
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
 test('unexplained action returns to the main model without dispatch',async()=>{const f=fixture();f.facts.name='继续';f.facts.formText='';await expect(f.auth.perform(['click','@e1'],f.dispatch)).rejects.toThrow('consequence unclear');expect(f.effects).toBe(0)})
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
test('delegated autosave input cannot dispatch as an ordinary fill',async()=>{const f=fixture();f.facts.hasInlineMutation=true;await expect(f.auth.perform(['fill','@e1','changed'],f.dispatch)).rejects.toThrow('consequence unclear');expect(f.effects).toBe(0)})
test('configured risk words apply to input and navigation too',async()=>{const f=fixture();f.policy.policy.dangerousWords.push('publish');f.policy.policyDigest=browserActionDigest(f.policy.policy);for(const parts of [['fill','@e1','publish'],['navigate','https://example.test/publish']])await expect(f.auth.perform(parts,f.dispatch)).rejects.toThrow('consequence unclear');expect(f.effects).toBe(0)})
test('missing business fields cannot produce a meaningless approval',async()=>{const f=fixture();f.facts.fields={};await expect(f.auth.perform(['click','@e1'],f.dispatch)).rejects.toThrow('required business facts');expect(f.request).toBeUndefined();expect(f.effects).toBe(0)})
test('a changed message suffix beyond 16000 chars invalidates confirmation',async()=>{const f=fixture();f.facts.name='Send';f.facts.formText='Send';f.facts.fields={recipient:'Alice',content:'x'.repeat(16000)+'original'};const run=f.auth.perform(['click','@e1'],f.dispatch);const req=await pending(f);expect(req.browserAction.fields.find(([label])=>label==='消息内容')?.[1]).toHaveLength(16008);f.facts.fields.content='x'.repeat(16000)+'changed';approve(f,req);await expect(run).rejects.toThrow('changed before dispatch');expect(f.effects).toBe(0)})
test('repeated ordinary actions remain executable',async()=>{const f=fixture();f.facts.name='打开详情';f.facts.formText='';await f.auth.perform(['click','@e1'],f.dispatch);await f.auth.perform(['click','@e1'],f.dispatch);expect(f.effects).toBe(2)})

for(const key of [['s','control'],['Delete']])test('unexplained keyboard consequence is denied: '+key.join(' '),async()=>{const f=fixture();await expect(f.auth.perform(['key',...key],f.dispatch)).rejects.toThrow('consequence unclear');expect(f.effects).toBe(0)})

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
			else{await expect(run).rejects.toThrow('consequence unclear');expect(f.effects).toBe(0)}
		})
	test('an external top-level page is never local, even with a loopback frameUrl',async()=>{
		// Review P1-1: the trust anchor is the browser-side top-level URL. A
		// frame's document.URL claim cannot promote an external page to local,
		// so this falls through kindOf's ordinary tracks to 'unknown'.
		const f=fixture();f.facts.frameUrl='http://localhost:5173/';f.facts.name='计算';f.facts.formText='';f.facts.fields={};f.facts.href=''
		await expect(f.auth.perform(['click','@e1'],f.dispatch)).rejects.toThrow('consequence unclear')
		expect(f.request).toBeUndefined();expect(f.effects).toBe(0)
	})
	test('an external frameUrl on a loopback top-level page is not local either',async()=>{
		const f=fixture();loopback(f);f.facts.frameUrl='https://evil.example/'
		await expect(f.auth.perform(['click','@e1'],f.dispatch)).rejects.toThrow('consequence unclear')
		expect(f.request).toBeUndefined();expect(f.effects).toBe(0)
	})
	test('a lookalike top-level host is not local even with a loopback frame',async()=>{
		const f=fixture();f.facts.url='http://127.0.0.1.evil.com/';f.facts.frameUrl='http://127.0.0.1:5173/';f.facts.name='计算';f.facts.formText='';f.facts.fields={};f.facts.href=''
		await expect(f.auth.perform(['click','@e1'],f.dispatch)).rejects.toThrow('consequence unclear')
		expect(f.request).toBeUndefined();expect(f.effects).toBe(0)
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
			expect(f.settledCalls).toEqual([{requestId:req.requestId,phase:'invalidated_before_dispatch'}])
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
		expect(f.settledCalls).toEqual([{requestId:req.requestId,phase:'invalidated_before_dispatch'}])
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
		expect(f.settledCalls).toEqual([{requestId:req.requestId,phase:'invalidated_before_dispatch'}])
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

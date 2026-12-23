import {expect,test} from 'bun:test'
import {executeBrowserToolCommand} from '../browser-tool-runtime'
import type {BrowserPaneFns} from '../browser-tools'

test('missing execution authority cannot dispatch a browser mutation',async()=>{
 let effects=0
 const fns={click:async()=>{effects++},evaluate:async()=>({url:'https://orders.example.test',title:'Orders',scrollX:0,scrollY:0,width:800,height:600}),snapshot:async()=>({url:'https://orders.example.test',title:'Orders',nodes:[{ref:'@e1',role:'button',name:'Pay'}]})} as unknown as BrowserPaneFns
 await expect(executeBrowserToolCommand({command:'click @e1',sessionId:'s',fns})).rejects.toThrow('authorization')
 expect(effects).toBe(0)
})

import {browserActionDigest,BrowserActionAuthorization} from '../browser-action-authorization'
import {defaultBrowserPolicy} from '../../admin/browser-policy-contract'
import type {FastDeciderResult} from '../browser-fast-decider'
function runtimeFixture(){
 let effects=0,authorizations=0,modelCalls=0,changed=false
 let nodes:Array<{ref:string,role:string,name:string,focused?:boolean}>=[{ref:'@e1',role:'button',name:'打开详情'}]
 const contexts:Array<{automatic?:boolean;agreement?:'auto'|'confirm'}>=[]
 const authorizedParts:string[][]=[]
 let lastInput:{snapshotText:string,substep:string}|undefined
 const policy={productSpaceId:'11111111-1111-4111-8111-111111111111',configVersion:'1',policy:{...defaultBrowserPolicy(),autoAcceptEnabled:true},policyDigest:''};policy.policyDigest=browserActionDigest(policy.policy)
 const result:FastDeciderResult={agreement:'both',suggestedCommand:'click @e1',dangerous:false,paths:[{name:'A',command:'click @e1',latencyMs:1},{name:'B',command:'click @e1',latencyMs:1}]}
 const fns={detectChallenge:async()=>({detected:false,provider:'',signals:[]}),readBrowserPolicy:async()=>policy,authorizeCommand:async<T>(parts:string[],dispatch:()=>Promise<T>,context?:{automatic?:boolean;agreement?:'auto'|'confirm'})=>{authorizations++;contexts.push(context??{});authorizedParts.push([...parts]);if(!policy.policy.autoAcceptEnabled)throw Error('disabled');return dispatch()},navigate:async()=>({url:'https://example.test',title:'Details'}),goBack:async()=>({}),goForward:async()=>({}),upload:async()=>{},getNetworkLogs:async()=>[],click:async()=>{effects++},evaluate:async()=>({url:'https://example.test',title:'Details',scrollX:0,scrollY:0,width:800,height:600}),snapshot:async()=>({url:'https://example.test',title:changed?'Changed':'Details',nodes:structuredClone(nodes)})}as unknown as BrowserPaneFns
 return {fns,policy,result,markChanged(){changed=true},setNodes(n:Array<{ref:string,role:string,name:string,focused?:boolean}>){nodes=n},setName(n:string){nodes=[{...nodes[0]!,name:n}]},get effects(){return effects},get authorizations(){return authorizations},get modelCalls(){return modelCalls},get contexts(){return contexts},get authorizedParts(){return authorizedParts},get lastInput(){return lastInput},decider:async(input:{snapshotText:string,substep:string})=>{modelCalls++;lastInput=input;return result}}
}
test('act executes one complete agreement through execution authority',async()=>{const f=runtimeFixture();const r=await executeBrowserToolCommand({command:'act 打开详情',sessionId:'s',fns:f.fns,getFastDecider:()=>f.decider});expect(r.output).toContain('Two-model action executed through browser authorization');expect(f.effects).toBe(1);expect(f.authorizations).toBe(1);expect(f.authorizedParts[0]).toEqual(['click','@e1']);expect(f.contexts[0]!.automatic).toBe(true);expect(f.contexts[0]!.agreement).toBe('auto')})
for(const mismatch of ['single','parameters','duplicate-path','injected-batch'])test('act cannot trust a partial or forged agreement: '+mismatch,async()=>{const f=runtimeFixture();if(mismatch==='single')f.result.agreement='single-A';if(mismatch==='parameters')f.result.paths[1]!.command='click @e2';if(mismatch==='duplicate-path')f.result.paths[1]!.name='A';if(mismatch==='injected-batch')f.result.suggestedCommand=f.result.paths[0]!.command=f.result.paths[1]!.command='click @e1; click @e1';await executeBrowserToolCommand({command:'act 打开详情',sessionId:'s',fns:f.fns,getFastDecider:()=>f.decider});expect(f.effects).toBe(0);expect(f.authorizations).toBe(0)})
test('disabled act returns guidance without calling auxiliary models',async()=>{const f=runtimeFixture();f.policy.policy.autoAcceptEnabled=false;const r=await executeBrowserToolCommand({command:'act 打开详情',sessionId:'s',fns:f.fns,getFastDecider:()=>f.decider});expect(r.output).toContain('Browser automatic execution is off; the fast models were not called. Nothing was executed.');expect(r.output).toContain('Plan the command yourself and dispatch it directly (find <keyword>, then click @eN). On external pages, actions that need confirmation show a confirmation card to the user.');expect(r.appendReleaseHint).toBe(true);expect(f.modelCalls).toBe(0);expect(f.effects).toBe(0)})
test('act treats a policy read failure as off',async()=>{const f=runtimeFixture();(f.fns as unknown as Record<string,unknown>).readBrowserPolicy=async()=>{throw Error('policy read failed')};const r=await executeBrowserToolCommand({command:'act 打开详情',sessionId:'s',fns:f.fns,getFastDecider:()=>f.decider});expect(r.output).toContain('Browser automatic execution is off; the fast models were not called.');expect(f.modelCalls).toBe(0);expect(f.effects).toBe(0)})
test('act without a fast decider reports no agreement with a (none) path line',async()=>{const f=runtimeFixture();const r=await executeBrowserToolCommand({command:'act 打开详情',sessionId:'s',fns:f.fns});expect(r.output).toContain('No two-model agreement; nothing was executed.');expect(r.output).toContain('  (none): (none) (0ms)');expect(r.output).toContain('On external pages, actions that need confirmation show a confirmation card to the user.');expect(f.modelCalls).toBe(0);expect(f.effects).toBe(0)})
test('act reports every path when there is no complete agreement',async()=>{const f=runtimeFixture();f.result.agreement='none';f.result.suggestedCommand=null;f.result.paths=[{name:'A',model:'deepseek-flash',command:null,latencyMs:3000,error:'timeout'},{name:'B',model:'glm-5.3-flash',command:'click @e1',latencyMs:12}];const r=await executeBrowserToolCommand({command:'act 打开详情',sessionId:'s',fns:f.fns,getFastDecider:()=>f.decider});expect(r.output).toContain('No two-model agreement; nothing was executed.');expect(r.output).toContain('Paths:');expect(r.output).toContain('  A (deepseek-flash): (none) [timeout] (3000ms)');expect(r.output).toContain('  B (glm-5.3-flash): click @e1 (12ms)');expect(f.effects).toBe(0);expect(f.authorizations).toBe(0)})
test('page change during grounding cannot dispatch stale refs',async()=>{const f=runtimeFixture();await executeBrowserToolCommand({command:'act 打开详情',sessionId:'s',fns:f.fns,getFastDecider:()=>async()=>{f.markChanged();return f.result}});expect(f.effects).toBe(0)})
test('suggest remains read-only when managed automatic execution is enabled',async()=>{const f=runtimeFixture();const r=await executeBrowserToolCommand({command:'suggest 打开详情',sessionId:'s',fns:f.fns,getFastDecider:()=>f.decider});expect(r.output).toContain('nothing was executed');expect(f.effects).toBe(0);expect(f.authorizations).toBe(0)})

for(const command of [['navigate','https://example.test'],['back'],['forward'],['click','@e1'],['click-at','10','10'],['drag','1','2','3','4'],['fill','@e1','text'],['type','text'],['paste','text'],['select','@e1','one'],['key','Enter'],['key','s','control'],['upload','@e1','/tmp/owned-fixture'],['evaluate','window.writes++']])test('every mutation entry fails before its physical callback without Host authority: '+command.join(' '),async()=>{let effects=0;const callback=async()=>{effects++};const fns={navigate:callback,goBack:callback,goForward:callback,click:callback,clickAt:callback,drag:callback,fill:callback,type:callback,setClipboard:callback,select:callback,sendKey:callback,upload:callback,evaluate:callback}as unknown as BrowserPaneFns;await expect(executeBrowserToolCommand({command,sessionId:'owned',fns})).rejects.toThrow('authorization');expect(effects).toBe(0)})
for(const mismatch of ['action','value','invalid-target','timeout'])test('act requires complete valid action and parameters: '+mismatch,async()=>{const f=runtimeFixture();if(mismatch==='action')f.result.paths[1]!.command='fill @e1 test';if(mismatch==='value'){f.result.suggestedCommand=f.result.paths[0]!.command='fill @e1 100';f.result.paths[1]!.command='fill @e1 120'}if(mismatch==='invalid-target')f.result.suggestedCommand=f.result.paths[0]!.command=f.result.paths[1]!.command='click @e999';if(mismatch==='timeout')f.result.paths[1]!.error='timeout';await executeBrowserToolCommand({command:'act planned step',sessionId:'s',fns:f.fns,getFastDecider:()=>f.decider});expect(f.effects).toBe(0);expect(f.authorizations).toBe(0)})

test('mutable caller arguments cannot replace an authorized action during an await',async()=>{const command=['fill','@e1','original'];const values:string[]=[];const fns={authorizeCommand:async(_parts:any,dispatch:any)=>{command[2]='replaced';return dispatch({}as never,{}as never)},evaluate:async()=>({}),fill:async(_ref:string,value:string)=>{values.push(value)}}as unknown as BrowserPaneFns;await executeBrowserToolCommand({command,sessionId:'owned',fns});expect(values).toEqual(['original'])})
test('the evaluate command routes through the authorized dispatch; other commands\' helper probes do not',async()=>{
	// POO-477 (承接 POO-292 遗留一): only the evaluate COMMAND's dispatch goes
	// through executeAuthorizedAction (the electron side re-checks the top-level
	// frame there); the runtime's own read probes inside other commands' dispatch
	// callbacks (post-dispatch getPageMetrics and friends) stay on plain
	// fns.evaluate — they are not the authorized mutation.
	const f=runtimeFixture()
	const methods:string[]=[]
	;(f.fns as unknown as Record<string,unknown>).executeAuthorizedAction=async(_parts:string[],_facts:unknown,method:string)=>{methods.push(method);return 'ok-evaluate'}
	await executeBrowserToolCommand({command:'evaluate document.title',sessionId:'s',fns:f.fns})
	expect(methods).toContain('evaluate')
	const g=runtimeFixture()
	const gMethods:string[]=[]
	;(g.fns as unknown as Record<string,unknown>).executeAuthorizedAction=async(_parts:string[],_facts:unknown,method:string)=>{gMethods.push(method);return undefined}
	await executeBrowserToolCommand({command:'click @e1',sessionId:'s',fns:g.fns})
	expect(gMethods).toContain('click')
	expect(gMethods).not.toContain('evaluate')
})
test('uppercase mutation names are normalized before Host and native inspection',async()=>{const seen:string[][]=[];const fns={authorizeCommand:async(parts:any,dispatch:any)=>{seen.push([...parts]);return dispatch({}as never,{}as never)},evaluate:async()=>({}),fill:async()=>{}}as unknown as BrowserPaneFns;await executeBrowserToolCommand({command:['FILL','@e1','value'],sessionId:'owned',fns});expect(seen).toEqual([['fill','@e1','value']])})

test('an act-originated loopback action follows the permission mode',async()=>{
	for(const mode of ['allow-all','safe'] as const){
		let effects=0,confirmations=0
		const policy={productSpaceId:'11111111-1111-4111-8111-111111111111',configVersion:'1',policy:{...defaultBrowserPolicy(),autoAcceptEnabled:true},policyDigest:''};policy.policyDigest=browserActionDigest(policy.policy)
		// The act path reaches the SAME authorization core through authorizeCommand:
		// a loopback click is 'local', so allow-all dispatches it without a card
		// (POO-378 rule 1) and safe raises the confirmation card instead.
		const authorization=new BrowserActionAuthorization({scope:()=>({accountId:'a',productSpaceId:'11111111-1111-4111-8111-111111111111',sessionId:'s',generation:1}),assertCurrent:()=>{},audit:async()=>{},policy:async()=>policy,facts:async()=>({browserId:'b',documentId:'d',url:'http://127.0.0.1:5173/',frameUrl:'http://127.0.0.1:5173/',connected:true,tag:'button',role:'button',name:'打开详情',href:'',inputType:'',formText:'',fields:{},hasInlineMutation:false}),userMessages:()=>[{id:'user',text:'打开详情'}],confirm:()=>{confirmations++},permissionMode:()=>mode,retryDelay:async()=>{}})
		const result:FastDeciderResult={agreement:'both',suggestedCommand:'click @e1',dangerous:false,paths:[{name:'A',command:'click @e1',latencyMs:1},{name:'B',command:'click @e1',latencyMs:1}]}
		const fns={detectChallenge:async()=>({detected:false,provider:'',signals:[]}),readBrowserPolicy:async()=>policy,authorizeCommand:(parts:string[],dispatch:()=>Promise<unknown>,context?:{automatic?:boolean})=>authorization.perform(parts,dispatch,context),click:async()=>{effects++},evaluate:async()=>({url:'http://127.0.0.1:5173/',title:'Local',scrollX:0,scrollY:0,width:800,height:600}),snapshot:async()=>({url:'http://127.0.0.1:5173/',title:'Local',nodes:[{ref:'@e1',role:'button',name:'打开详情'}]})}as unknown as BrowserPaneFns
		if(mode==='allow-all'){
			const r=await executeBrowserToolCommand({command:'act 打开详情',sessionId:'s',fns,getFastDecider:()=>async()=>result})
			expect(r.output).toContain('through browser authorization')
			expect(effects).toBe(1);expect(confirmations).toBe(0)
		}else{
			const run=executeBrowserToolCommand({command:'act 打开详情',sessionId:'s',fns,getFastDecider:()=>async()=>result})
			for(let i=0;i<50&&!confirmations;i++)await new Promise(r=>setTimeout(r,1))
			expect(confirmations).toBe(1);expect(effects).toBe(0)
			authorization.cancel()
			await expect(run).rejects.toThrow('denied or cancelled')
			expect(effects).toBe(0)
		}
	}
})
// ---------- POO-400 U2: agreement verdict, prefilter, guidance texts ----------
test('an act agreement cannot auto-execute while the page facts are incomplete',async()=>{
  // Review F1, act layer: both fast models agree on a clean-labeled button of
  // a payment form, but the probe was truncated (incomplete=true) — perform
  // must force the confirmation card instead of riding the agreement.
  let effects=0,confirmations=0
  const policy={productSpaceId:'11111111-1111-4111-8111-111111111111',configVersion:'1',policy:{...defaultBrowserPolicy(),autoAcceptEnabled:true},policyDigest:''};policy.policyDigest=browserActionDigest(policy.policy)
  const authorization=new BrowserActionAuthorization({scope:()=>({accountId:'a',productSpaceId:'11111111-1111-4111-8111-111111111111',sessionId:'s',generation:1}),assertCurrent:()=>{},policy:async()=>policy,facts:async()=>({browserId:'b',documentId:'d',url:'https://shop.example/',frameUrl:'https://shop.example/',connected:true,tag:'button',role:'button',name:'立即开通',href:'',inputType:'',formText:'会员开通 订单金额199元',fields:{orderId:'SUB-9',recipient:'服务商',amount:'199',currency:'CNY'},hasInlineMutation:false,incomplete:true}),userMessages:()=>[{id:'user',text:'开通会员'}],confirm:()=>{confirmations++},retryDelay:async()=>{}})
  const result:FastDeciderResult={agreement:'both',suggestedCommand:'click @e1',dangerous:false,paths:[{name:'A',command:'click @e1',latencyMs:1},{name:'B',command:'click @e1',latencyMs:1}]}
  const fns={detectChallenge:async()=>({detected:false,provider:'',signals:[]}),readBrowserPolicy:async()=>policy,authorizeCommand:(parts:string[],dispatch:()=>Promise<unknown>,context?:{automatic?:boolean;agreement?:'auto'|'confirm'})=>authorization.perform(parts,dispatch,context),click:async()=>{effects++},evaluate:async()=>({url:'https://shop.example/',title:'Shop',scrollX:0,scrollY:0,width:800,height:600}),snapshot:async()=>({url:'https://shop.example/',title:'Shop',nodes:[{ref:'@e1',role:'button',name:'立即开通'}]})}as unknown as BrowserPaneFns
  const run=executeBrowserToolCommand({command:'act 立即开通',sessionId:'s',fns,getFastDecider:()=>async()=>result})
  for(let i=0;i<50&&!confirmations;i++)await new Promise(r=>setTimeout(r,1))
  expect(confirmations).toBe(1);expect(effects).toBe(0)
  authorization.cancel()
  await expect(run).rejects.toThrow('denied or cancelled')
  expect(effects).toBe(0)
})
test('act carries confirm for an agreed fill whose typed value hits a dangerous word',async()=>{
  // Review F2f: the act branch parses the SAME parameter views the dispatcher
  // uses — the fill VALUE must reach agreementBlock so the authorization
  // layer is asked for 'confirm', never 'auto'.
  const f=runtimeFixture()
  f.result.suggestedCommand='fill @e1 删除'
  f.result.paths=[{name:'A',command:'fill @e1 删除',latencyMs:1},{name:'B',command:'fill @e1 删除',latencyMs:1}]
  ;(f.fns as unknown as Record<string,unknown>).fill=async()=>{}
  const r=await executeBrowserToolCommand({command:'act 清空输入框',sessionId:'s',fns:f.fns,getFastDecider:()=>f.decider})
  expect(f.contexts[0]!.agreement).toBe('confirm')
  // Review G5: one shared success prefix for both verdicts — a confirm ride
  // can execute without a card on local pages, so the old "confirmed by the
  // user" wording was not always true.
  expect(r.output).toContain('Two-model action executed through browser authorization.')
  expect(f.authorizedParts[0]).toEqual(['fill','@e1','删除'])
})
test('act carries confirm for off-whitelist verbs and dangerous targets',async()=>{
  // navigate: not on the auto whitelist
  let f=runtimeFixture()
  f.result.suggestedCommand='navigate https://example.test/help'
  f.result.paths=[{name:'A',command:'navigate https://example.test/help',latencyMs:1},{name:'B',command:'navigate https://example.test/help',latencyMs:1}]
  let r=await executeBrowserToolCommand({command:'act 打开帮助',sessionId:'s',fns:f.fns,getFastDecider:()=>f.decider})
  expect(f.contexts[0]!.agreement).toBe('confirm')
  expect(r.output).toContain('Two-model action executed through browser authorization.')
  // upload: in the fast-layer menu but never automatic (rule 6)
  f=runtimeFixture()
  f.result.suggestedCommand='upload @e1 /tmp/owned'
  f.result.paths=[{name:'A',command:'upload @e1 /tmp/owned',latencyMs:1},{name:'B',command:'upload @e1 /tmp/owned',latencyMs:1}]
  await executeBrowserToolCommand({command:'act 上传文件',sessionId:'s',fns:f.fns,getFastDecider:()=>f.decider})
  expect(f.contexts[0]!.agreement).toBe('confirm')
  // dangerous click target
  f=runtimeFixture();f.setName('保存')
  r=await executeBrowserToolCommand({command:'act 保存',sessionId:'s',fns:f.fns,getFastDecider:()=>f.decider})
  expect(f.contexts[0]!.agreement).toBe('confirm')
  expect(f.effects).toBe(1)
})
test('act prefilters snapshots above 120 elements and returns guidance on zero matches',async()=>{
  const f=runtimeFixture()
  f.setNodes(Array.from({length:130},(_,i)=>({ref:`@e${i+1}`,role:'link',name:`噪音${i+1}`})))
  const r=await executeBrowserToolCommand({command:'act 完全不相干',sessionId:'s',fns:f.fns,getFastDecider:()=>f.decider})
  expect(r.output).toContain('No local match for this sub-step among 130 page elements; the fast models were not called. Nothing was executed.')
  expect(r.output).toContain("Locate the element yourself with find <keyword> (or snapshot), then dispatch the command directly. On external pages, actions that need confirmation show a confirmation card to the user.")
  expect(r.appendReleaseHint).toBe(true)
  expect(f.modelCalls).toBe(0);expect(f.effects).toBe(0)
})
test('act sends only matching candidate lines and they satisfy isExecutableCommand',async()=>{
  const f=runtimeFixture()
  f.setNodes([{ref:'@e1',role:'button',name:'收起产品面板'},...Array.from({length:129},(_,i)=>({ref:`@e${i+2}`,role:'link',name:`噪音${i+2}`}))])
  const r=await executeBrowserToolCommand({command:'act 收起产品面板',sessionId:'s',fns:f.fns,getFastDecider:()=>f.decider})
  expect(f.modelCalls).toBe(1)
  const seen=f.lastInput!.snapshotText
  expect(seen).toContain('收起产品面板')
  expect(seen).not.toContain('噪音')
  expect(seen).toContain('Elements (1)')
  const {isExecutableCommand}=await import('../browser-fast-decider.ts')
  expect(isExecutableCommand('click @e1',seen)).toBeTrue()
  expect(f.contexts[0]!.agreement).toBe('auto')
  expect(r.output).toContain('Two-model action executed through browser authorization')
  expect(f.effects).toBe(1)
})
test('act does not prefilter at exactly 120 elements',async()=>{
  const f=runtimeFixture()
  f.setNodes([{ref:'@e1',role:'button',name:'打开详情'},...Array.from({length:119},(_,i)=>({ref:`@e${i+2}`,role:'link',name:`噪音${i+2}`}))])
  const r=await executeBrowserToolCommand({command:'act 打开详情',sessionId:'s',fns:f.fns,getFastDecider:()=>f.decider})
  expect(f.modelCalls).toBe(1)
  expect(f.lastInput!.snapshotText).toContain('Elements (120)')
  expect(f.contexts[0]!.agreement).toBe('auto')
  expect(f.effects).toBe(1)
  expect(r.output).toContain('through browser authorization')
})
// ---------- POO-400 review G2: prefiltered page-change comparison ----------
type PrefilterNode={ref:string,role:string,name:string,focused?:boolean}
const prefilterNodes=(target:PrefilterNode={ref:'@e1',role:'button',name:'收起产品面板'}):PrefilterNode[]=>[target,...Array.from({length:129},(_,i)=>({ref:`@e${i+2}`,role:'link',name:`噪音${i+2}`}))]
test('act prefiltered comparison rejects a vanished candidate ref as a page change',async()=>{
  const f=runtimeFixture()
  f.setNodes(prefilterNodes())
  const r=await executeBrowserToolCommand({command:'act 收起产品面板',sessionId:'s',fns:f.fns,getFastDecider:()=>async()=>{f.setNodes(Array.from({length:129},(_,i)=>({ref:`@e${i+2}`,role:'link',name:`噪音${i+2}`})));return f.result}})
  expect(r.output).toBe('Page changed while locating the action; re-observe. Nothing was executed.')
  expect(f.effects).toBe(0);expect(f.authorizations).toBe(0)
})
test('act prefiltered comparison rejects a renamed candidate as a page change',async()=>{
  const f=runtimeFixture()
  f.setNodes(prefilterNodes())
  const r=await executeBrowserToolCommand({command:'act 收起产品面板',sessionId:'s',fns:f.fns,getFastDecider:()=>async()=>{f.setName('关闭产品面板');return f.result}})
  expect(r.output).toBe('Page changed while locating the action; re-observe. Nothing was executed.')
  expect(f.effects).toBe(0);expect(f.authorizations).toBe(0)
})
test('act prefiltered comparison rejects a URL change as a page change',async()=>{
  const f=runtimeFixture()
  const baseNodes=prefilterNodes()
  let snapshotCalls=0
  ;(f.fns as unknown as Record<string,unknown>).snapshot=async()=>{snapshotCalls++;return{url:snapshotCalls===1?'https://example.test':'https://example.test/after',title:'Details',nodes:structuredClone(baseNodes)}}
  const r=await executeBrowserToolCommand({command:'act 收起产品面板',sessionId:'s',fns:f.fns,getFastDecider:()=>f.decider})
  expect(r.output).toBe('Page changed while locating the action; re-observe. Nothing was executed.')
  expect(f.effects).toBe(0);expect(f.authorizations).toBe(0)
})
test('act prefiltered comparison rejects focus drift behind a key suggestion',async()=>{
  // A `key` suggestion targets the FOCUSED element: the original snapshot's
  // focused node line joins the comparison, so focus moving to another node
  // between the two snapshots must read as a page change (review G2).
  const f=runtimeFixture()
  f.setNodes([{ref:'@e1',role:'button',name:'登录按钮'},{ref:'@e2',role:'textbox',name:'搜索框',focused:true},...Array.from({length:128},(_,i)=>({ref:`@e${i+3}`,role:'link',name:`噪音${i+3}`}))])
  f.result.suggestedCommand='key Enter'
  f.result.paths=[{name:'A',command:'key Enter',latencyMs:1},{name:'B',command:'key Enter',latencyMs:1}]
  let sent=0
  ;(f.fns as unknown as Record<string,unknown>).sendKey=async()=>{sent++}
  const r=await executeBrowserToolCommand({command:'act 登录',sessionId:'s',fns:f.fns,getFastDecider:()=>async()=>{f.setNodes([{ref:'@e1',role:'button',name:'登录按钮'},{ref:'@e2',role:'textbox',name:'搜索框'},{ref:'@e3',role:'textbox',name:'搜索框',focused:true},...Array.from({length:127},(_,i)=>({ref:`@e${i+4}`,role:'link',name:`噪音${i+4}`}))]);return f.result}})
  expect(r.output).toBe('Page changed while locating the action; re-observe. Nothing was executed.')
  expect(sent).toBe(0);expect(f.authorizations).toBe(0)
})
test('act prefiltered comparison passes when the focused line is unchanged',async()=>{
  const f=runtimeFixture()
  f.setNodes([{ref:'@e1',role:'button',name:'登录按钮'},{ref:'@e2',role:'textbox',name:'搜索框',focused:true},...Array.from({length:128},(_,i)=>({ref:`@e${i+3}`,role:'link',name:`噪音${i+3}`}))])
  f.result.suggestedCommand='key Enter'
  f.result.paths=[{name:'A',command:'key Enter',latencyMs:1},{name:'B',command:'key Enter',latencyMs:1}]
  let sent=0
  ;(f.fns as unknown as Record<string,unknown>).sendKey=async()=>{sent++}
  const r=await executeBrowserToolCommand({command:'act 登录',sessionId:'s',fns:f.fns,getFastDecider:()=>f.decider})
  expect(r.output).toContain('Two-model action executed through browser authorization')
  expect(sent).toBe(1);expect(f.authorizations).toBe(1);expect(f.authorizedParts[0]).toEqual(['key','Enter'])
})
test('act prefiltered comparison rejects fresh focus when the original snapshot had none',async()=>{
  // Original snapshot without a focused node → review N1 made the focused
  // row comparison SYMMETRIC: the fresh snapshot's focused line (even a
  // non-candidate node the prefilter dropped) is compared against `null`,
  // so focus landing anywhere after the models ran is a page change and the
  // `key` stroke is never sent (review G2).
  const f=runtimeFixture()
  f.setNodes(prefilterNodes())
  f.result.suggestedCommand='key Enter'
  f.result.paths=[{name:'A',command:'key Enter',latencyMs:1},{name:'B',command:'key Enter',latencyMs:1}]
  let sent=0
  ;(f.fns as unknown as Record<string,unknown>).sendKey=async()=>{sent++}
  const drifted:PrefilterNode[]=[{ref:'@e1',role:'button',name:'收起产品面板'},{ref:'@e2',role:'link',name:'噪音2',focused:true},...Array.from({length:128},(_,i)=>({ref:`@e${i+3}`,role:'link',name:`噪音${i+3}`}))]
  const r=await executeBrowserToolCommand({command:'act 收起产品面板',sessionId:'s',fns:f.fns,getFastDecider:()=>async()=>{f.setNodes(drifted);return f.result}})
  expect(r.output).toBe('Page changed while locating the action; re-observe. Nothing was executed.')
  expect(sent).toBe(0);expect(f.authorizations).toBe(0)
})
test('act prefiltered comparison rejects the focused node disappearing',async()=>{
  // Symmetric comparison's other direction (review N1): the ORIGINAL
  // snapshot has a focused node, but by the time the fresh snapshot is
  // taken that node is no longer focused and nothing else is — the current
  // snapshot renders NO focused line, so `null` must not compare equal to
  // the original focused line and the `key` stroke is never sent (G2).
  const f=runtimeFixture()
  f.setNodes([{ref:'@e1',role:'button',name:'登录按钮'},{ref:'@e2',role:'textbox',name:'搜索框',focused:true},...Array.from({length:128},(_,i)=>({ref:`@e${i+3}`,role:'link',name:`噪音${i+3}`}))])
  f.result.suggestedCommand='key Enter'
  f.result.paths=[{name:'A',command:'key Enter',latencyMs:1},{name:'B',command:'key Enter',latencyMs:1}]
  let sent=0
  ;(f.fns as unknown as Record<string,unknown>).sendKey=async()=>{sent++}
  const r=await executeBrowserToolCommand({command:'act 登录',sessionId:'s',fns:f.fns,getFastDecider:()=>async()=>{f.setNodes([{ref:'@e1',role:'button',name:'登录按钮'},{ref:'@e2',role:'textbox',name:'搜索框'},...Array.from({length:128},(_,i)=>({ref:`@e${i+3}`,role:'link',name:`噪音${i+3}`}))]);return f.result}})
  expect(r.output).toBe('Page changed while locating the action; re-observe. Nothing was executed.')
  expect(sent).toBe(0);expect(f.authorizations).toBe(0)
})
// ---------- POO-400 review G3: prefilter guards from the locked Plan ----------
test('act with no extractable keywords returns guidance instead of a top-120 fallback',async()=>{
  // A single stopword Han char extracts NO keywords; the prefilter must not
  // fall back to the first 120 lines and must not call the fast models.
  const f=runtimeFixture()
  f.setNodes(Array.from({length:130},(_,i)=>({ref:`@e${i+1}`,role:'link',name:`噪音${i+1}`})))
  const r=await executeBrowserToolCommand({command:'act 的',sessionId:'s',fns:f.fns,getFastDecider:()=>f.decider})
  expect(r.output).toContain('No local match for this sub-step among 130 page elements; the fast models were not called. Nothing was executed.')
  expect(f.modelCalls).toBe(0);expect(f.effects).toBe(0);expect(f.authorizations).toBe(0)
})
test('act caps the prefiltered candidate rows at 120 when every node matches',async()=>{
  const f=runtimeFixture()
  f.setNodes(Array.from({length:300},(_,i)=>({ref:`@e${i+1}`,role:'link',name:`项目行 ${i+1}`})))
  await executeBrowserToolCommand({command:'act 项目行',sessionId:'s',fns:f.fns,getFastDecider:()=>f.decider})
  expect(f.modelCalls).toBe(1)
  const seen=f.lastInput!.snapshotText
  expect(seen).toContain('Elements (120)')
  expect(seen.split('\n').filter((line)=>/^  @e\d+ \[/.test(line)).length).toBe(120)
})
test('act matches a Chinese target through Han bigrams when sub-step and name differ',async()=>{
  const f=runtimeFixture()
  f.setNodes([{ref:'@e1',role:'button',name:'收起产品面板按钮'},...Array.from({length:129},(_,i)=>({ref:`@e${i+2}`,role:'link',name:`噪音${i+2}`}))])
  const r=await executeBrowserToolCommand({command:'act 关闭产品面板',sessionId:'s',fns:f.fns,getFastDecider:()=>f.decider})
  expect(f.modelCalls).toBe(1)
  expect(f.lastInput!.snapshotText).toContain('收起产品面板按钮')
  expect(f.lastInput!.snapshotText).not.toContain('噪音')
  expect(f.effects).toBe(1)
})
test('the authorized upload wraps through executeAuthorizedAction with the upload method',async()=>{
  // Review G3: `upload` must stay in the authorization wrap list (RT's
  // for-loop over methods); if it is removed the raw upload callback would
  // run outside executeAuthorizedAction and the case turns red.
  const f=runtimeFixture()
  const calls:string[][]=[]
  ;(f.fns as unknown as Record<string,unknown>).executeAuthorizedAction=async(_parts:string[],_facts:unknown,method:string,values:unknown[])=>{calls.push([method,...values.map(String)]);return {}}
  ;(f.fns as unknown as Record<string,unknown>).upload=async()=>{throw Error('raw upload callback must not run')}
  await executeBrowserToolCommand({command:'upload @e1 /tmp/owned-fixture',sessionId:'s',fns:f.fns})
  expect(calls[0]?.[0]).toBe('upload')
  expect(calls[0]?.slice(1)).toEqual(['@e1','/tmp/owned-fixture'])
})
// ---------- POO-400 review G4: unicode keyword extraction ----------
test('act prefilters a katakana sub-step through unicode keyword extraction',async()=>{
  const f=runtimeFixture()
  f.setNodes([{ref:'@e1',role:'button',name:'ログインボタン'},...Array.from({length:129},(_,i)=>({ref:`@e${i+2}`,role:'link',name:`ノイズ${i+2}`}))])
  const r=await executeBrowserToolCommand({command:'act ログイン',sessionId:'s',fns:f.fns,getFastDecider:()=>f.decider})
  expect(f.modelCalls).toBe(1)
  expect(f.lastInput!.snapshotText).toContain('ログインボタン')
  expect(f.lastInput!.snapshotText).not.toContain('ノイズ')
  expect(f.effects).toBe(1)
})
test('act prefilters a hangul sub-step through unicode keyword extraction',async()=>{
  const f=runtimeFixture()
  f.setNodes([{ref:'@e1',role:'button',name:'로그인 버튼'},...Array.from({length:129},(_,i)=>({ref:`@e${i+2}`,role:'link',name:`노이즈${i+2}`}))])
  const r=await executeBrowserToolCommand({command:'act 로그인',sessionId:'s',fns:f.fns,getFastDecider:()=>f.decider})
  expect(f.modelCalls).toBe(1)
  expect(f.lastInput!.snapshotText).toContain('로그인 버튼')
  expect(f.lastInput!.snapshotText).not.toContain('노이즈')
  expect(f.effects).toBe(1)
})
test('act prefilters a cyrillic sub-step by whole words',async()=>{
  const f=runtimeFixture()
  f.setNodes([{ref:'@e1',role:'button',name:'нажмите кнопку входа'},...Array.from({length:129},(_,i)=>({ref:`@e${i+2}`,role:'link',name:`тест ${i+2}`}))])
  const r=await executeBrowserToolCommand({command:'act нажмите кнопку',sessionId:'s',fns:f.fns,getFastDecider:()=>f.decider})
  expect(f.modelCalls).toBe(1)
  expect(f.lastInput!.snapshotText).toContain('нажмите кнопку входа')
  expect(f.lastInput!.snapshotText).not.toContain('тест ')
  expect(f.effects).toBe(1)
})
// ---------- POO-400 review G9: post-dispatch reads decide the navigate verdict ----------
function navigateFixture(audits:Array<{result:string,reason?:string}>):BrowserPaneFns{
  const policy={productSpaceId:'11111111-1111-4111-8111-111111111111',configVersion:'1',policy:{...defaultBrowserPolicy(),autoAcceptEnabled:true},policyDigest:''};policy.policyDigest=browserActionDigest(policy.policy)
  const authorization=new BrowserActionAuthorization({scope:()=>({accountId:'a',productSpaceId:'11111111-1111-4111-8111-111111111111',sessionId:'s',generation:1}),assertCurrent:()=>{},audit:async(event)=>{audits.push({result:event.result,reason:event.reason})},policy:async()=>policy,facts:async()=>({browserId:'b',documentId:'d',url:'https://shop.example/',frameUrl:'https://shop.example/',connected:true,tag:'body',role:'',name:'',href:'',inputType:'',formText:'',fields:{},hasInlineMutation:false}),userMessages:()=>[{id:'user',text:'打开订单页'}],confirm:()=>{throw Error('unexpected confirmation card for a plain navigate')},permissionMode:()=>'allow-all',retryDelay:async()=>{}})
  return {authorizeCommand:(parts:string[],dispatch:()=>Promise<unknown>,context?:{automatic?:boolean})=>authorization.perform(parts,dispatch,context),navigate:async()=>({url:'https://shop.example/case/9',title:'Orders'}),evaluate:async()=>({url:'https://shop.example/case/9',title:'Orders',scrollX:0,scrollY:0,width:800,height:600}),detectChallenge:async()=>({detected:false,provider:'',signals:[]})} as unknown as BrowserPaneFns
}
test('a dispatched navigate audits outcome_unverified when the runtime lacks getNetworkLogs',async()=>{
  // G9 root cause (u6b evidence, trajectory 26 step 6, generation 32): the
  // navigate command branch calls fns.getNetworkLogs AFTER the page input was
  // sent. Production SessionManager wiring provides it; a fixture without it
  // throws a TypeError there, which perform's external fence reports as
  // "dispatched; outcome is unverified" even though the navigation happened
  // (audit outcome_unverified / dispatch_result_unknown). A DIRECT dispatch
  // without any confirmation card is affected identically — this test drives
  // a plain navigate command, proving the verdict is card-independent.
  const audits:Array<{result:string,reason?:string}>=[]
  await expect(executeBrowserToolCommand({command:'navigate https://shop.example/case/9',sessionId:'s',fns:navigateFixture(audits)})).rejects.toThrow('Browser action dispatched; outcome is unverified')
  expect(audits.at(-1)).toMatchObject({result:'outcome_unverified',reason:'dispatch_result_unknown'})
})
test('a dispatched navigate verifies once the runtime provides getNetworkLogs',async()=>{
  const audits:Array<{result:string,reason?:string}>=[]
  const fns=navigateFixture(audits)
  ;(fns as unknown as Record<string,unknown>).getNetworkLogs=async()=>[]
  const r=await executeBrowserToolCommand({command:'navigate https://shop.example/case/9',sessionId:'s',fns})
  expect(r.output).toContain('Navigated to: https://shop.example/case/9')
  expect(audits.at(-1)?.result).toBe('dispatched')
})

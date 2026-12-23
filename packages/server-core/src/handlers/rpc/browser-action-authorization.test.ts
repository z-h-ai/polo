import {beforeEach,afterEach,expect,test} from 'bun:test'
import {RPC_CHANNELS} from '@polo-ai/shared/protocol'
import {SessionManager,createManagedSession} from '../../sessions/SessionManager'
import {registerSessionsHandlers} from './sessions'
import {setRuntimeActiveProductSpace,setRuntimeActiveProductSpaceAccount} from '../../runtime/product-space-executions'
import {setSyncTrustedProductSpaceAccountId,setTrustedProductSpaceAccountProvider} from './trusted-product-space-account'
import {BrowserActionAuthorization,browserActionDigest,type BrowserActionConfirmation} from '@polo-ai/shared/agent/browser-action-authorization'
let manager:any,handlers:Map<string,Function>,effects:number
const accountId='browser-account',productSpaceId='browser-space',sessionId='browser-session',workspaceId='browser-workspace'
const requestId='browser-action-exact-rpc',digest='original-digest'
const ctx={workspaceId,clientId:'owned-renderer',webContentsId:null,signal:new AbortController().signal}
beforeEach(()=>{setSyncTrustedProductSpaceAccountId(accountId);setRuntimeActiveProductSpaceAccount(accountId);setRuntimeActiveProductSpace(productSpaceId);setTrustedProductSpaceAccountProvider(async()=>accountId);manager=new SessionManager();effects=0;handlers=new Map();registerSessionsHandlers({handle:(channel:string,fn:Function)=>handlers.set(channel,fn)}as never,{sessionManager:manager,platform:{logger:{info(){},warn(){},error(){},debug(){}}}}as never);manager.sessions.set(sessionId,createManagedSession({id:sessionId,createdAt:1},{id:workspaceId,rootPath:'/tmp/poo113-rpc-owned',name:'Owned',createdAt:1}as never,{accountId,productSpaceId}));manager.pendingPermissionRequests.set(requestId,{sessionId,type:'browser_action',browserScope:{accountId,productSpaceId,sessionId,generation:1},actionDigest:digest});manager.browserActionAuthorizations.set(sessionId,{resolve:(_id:string,_scope:unknown,decision:any)=>{expect(decision.actionDigest).toBe(digest);effects++;return true}})})
afterEach(()=>{manager.sessions.clear()})
const respond=(context=ctx,options:unknown={browserActionDigest:digest,browserActionPhase:'awaiting_authorization'})=>handlers.get(RPC_CHANNELS.sessions.RESPOND_TO_PERMISSION)!(context,sessionId,requestId,true,false,options)
test('production permission RPC carries exact browser digest/options to the Host once',async()=>{expect(await respond()).toBe(true);expect(effects).toBe(1);expect(await respond()).toBe(false);expect(effects).toBe(1)})
test('another workspace cannot consume the original browser request',async()=>{await expect(respond({...ctx,workspaceId:'other'})).rejects.toThrow();expect(effects).toBe(0);expect(manager.pendingPermissionRequests.has(requestId)).toBe(true)})
test('an account replacement cannot consume a late approval',async()=>{setSyncTrustedProductSpaceAccountId('replacement');await expect(respond()).rejects.toThrow();expect(effects).toBe(0)})
test('missing or changed browser digest is denied without legacy fallback',async()=>{expect(await respond(ctx,{})).toBe(false);expect(await respond(ctx,{browserActionDigest:'other'})).toBe(false);expect(effects).toBe(0)})
// POO-378 U6: the production RPC forwards alwaysAllow only for a card whose
// pending entry recorded that it OFFERED the session grant (clean local card).
test('always-allow travels through the production RPC only when the card offered it',async()=>{
  manager.pendingPermissionRequests.set('browser-action-offered',{sessionId,type:'browser_action',browserScope:{accountId,productSpaceId,sessionId,generation:1},actionDigest:digest,offersSessionGrant:true})
  manager.browserActionAuthorizations.set(sessionId,{resolve:(_id:string,_scope:unknown,decision:any)=>{expect(decision.actionDigest).toBe(digest);expect(decision.allowed).toBe(true);expect(decision.alwaysAllow).toBe(true);effects++;return true}})
  expect(await handlers.get(RPC_CHANNELS.sessions.RESPOND_TO_PERMISSION)!(ctx,sessionId,'browser-action-offered',true,true,{browserActionDigest:digest})).toBe(true)
  expect(effects).toBe(1)
  expect(manager.pendingPermissionRequests.has('browser-action-offered')).toBe(false)
  // The "only": the beforeEach entry (legacy shape, no offersSessionGrant) keeps rejecting alwaysAllow without consuming the original.
  expect(await handlers.get(RPC_CHANNELS.sessions.RESPOND_TO_PERMISSION)!(ctx,sessionId,requestId,true,true,{browserActionDigest:digest})).toBe(false)
  expect(effects).toBe(1)
  expect(manager.pendingPermissionRequests.has(requestId)).toBe(true)
})
// POO-400 rules 7/8 (EXT-07/EXT-08): a REAL external-page authorization driven
// through the production RPC channel — allow dispatches once, deny is final,
// and the external card never carries an always-allow grant.
test('an external page card denies and allows through the production RPC',async()=>{
  // The policy response schema pins productSpaceId to a UUID — this fixture's
  // authorization uses its own consistent pair, independent of the module ids.
  const fixtureSpaceId='11111111-2222-4333-8333-555555555555'
  const externalScope={accountId,productSpaceId:fixtureSpaceId,sessionId,generation:1}
  const policy={version:1 as const,autoAcceptEnabled:false,dangerousWords:['支付']}
  const makeAuth=()=>{
    const confirmations:BrowserActionConfirmation[]=[]
    const auth=new BrowserActionAuthorization({
      scope:()=>({...externalScope}),
      assertCurrent:()=>{},
      audit:async()=>{},
      policy:async()=>({productSpaceId:fixtureSpaceId,configVersion:'v1',policyDigest:browserActionDigest(policy),policy}),
      facts:async()=>({browserId:'b',documentId:'d',url:'https://bailian.example.com/',frameUrl:'https://bailian.example.com/',connected:true,tag:'button',role:'button',name:'收起产品面板',href:'',inputType:'',formText:'',fields:{},hasInlineMutation:false}),
      userMessages:()=>[],
      confirm:r=>{confirmations.push(r);manager.pendingPermissionRequests.set(r.requestId,{sessionId,type:'browser_action',browserScope:r.scope,actionDigest:r.actionDigest,offersSessionGrant:false})}
    })
    return{auth,confirmations}
  }
  // Deny leg: the production RPC consumes the card; perform reports the denial.
  const deny=makeAuth()
  manager.browserActionAuthorizations.set(sessionId,deny.auth)
  const denyRun=deny.auth.perform(['click','@e1'],async()=>({} as unknown))
  for(let i=0;i<50&&deny.confirmations.length===0;i++)await new Promise(r=>setTimeout(r,1))
  const denyCard=deny.confirmations[0]!
  expect(denyCard.browserAction.card?.variant).toBe('external')
  expect(denyCard.browserAction.card?.scope).toBe('once')
  expect(await handlers.get(RPC_CHANNELS.sessions.RESPOND_TO_PERMISSION)!(ctx,sessionId,denyCard.requestId,false,false,{browserActionDigest:denyCard.actionDigest})).toBe(true)
  await expect(denyRun).rejects.toThrow('The user denied this browser action')
  expect(manager.pendingPermissionRequests.has(denyCard.requestId)).toBe(false)
  // Allow leg: a fresh card, plain allow dispatches; alwaysAllow stays refused.
  const allow=makeAuth()
  manager.browserActionAuthorizations.set(sessionId,allow.auth)
  const allowRun=allow.auth.perform(['click','@e1'],async()=>'dispatched-ok')
  for(let i=0;i<50&&allow.confirmations.length===0;i++)await new Promise(r=>setTimeout(r,1))
  const allowCard=allow.confirmations[0]!
  expect(await handlers.get(RPC_CHANNELS.sessions.RESPOND_TO_PERMISSION)!(ctx,sessionId,allowCard.requestId,true,true,{browserActionDigest:allowCard.actionDigest})).toBe(false)
  expect(manager.pendingPermissionRequests.has(allowCard.requestId)).toBe(true)
  expect(await handlers.get(RPC_CHANNELS.sessions.RESPOND_TO_PERMISSION)!(ctx,sessionId,allowCard.requestId,true,false,{browserActionDigest:allowCard.actionDigest})).toBe(true)
  expect(await allowRun).toBe('dispatched-ok')
  expect(manager.pendingPermissionRequests.has(allowCard.requestId)).toBe(false)
})

// POO-473 (spec §7): a clean local card's 「始终允许」 (persistent) rides the
// production RPC when the pending entry recorded the FOREVER offer
// (scope 'turnAndSession' since POO-473, or 'rememberable'); the decision
// carries persistent:true to the Host and the entry is consumed once.
test('persistent travels through the production RPC only when the card offered the forever level',async()=>{
  manager.pendingPermissionRequests.set('browser-action-forever-offered',{sessionId,type:'browser_action',browserScope:{accountId,productSpaceId,sessionId,generation:1},actionDigest:digest,offersSessionGrant:true,offersForeverGrant:true})
  manager.browserActionAuthorizations.set(sessionId,{resolve:(_id:string,_scope:unknown,decision:any)=>{expect(decision.actionDigest).toBe(digest);expect(decision.allowed).toBe(true);expect(decision.alwaysAllow).toBe(true);expect(decision.persistent).toBe(true);effects++;return true}})
  expect(await handlers.get(RPC_CHANNELS.sessions.RESPOND_TO_PERMISSION)!(ctx,sessionId,'browser-action-forever-offered',true,true,{browserActionDigest:digest,persistent:true})).toBe(true)
  expect(effects).toBe(1)
  expect(manager.pendingPermissionRequests.has('browser-action-forever-offered')).toBe(false)
  // The "only": a pending entry without the forever offer (once / two-key
  // card) keeps rejecting persistent without consuming the original.
  expect(await handlers.get(RPC_CHANNELS.sessions.RESPOND_TO_PERMISSION)!(ctx,sessionId,requestId,true,true,{browserActionDigest:digest,persistent:true})).toBe(false)
  expect(effects).toBe(1)
  expect(manager.pendingPermissionRequests.has(requestId)).toBe(true)
})

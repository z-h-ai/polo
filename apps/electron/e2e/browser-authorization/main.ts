import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendBrowserActionAudit } from '@polo-ai/shared/sessions/browser-action-audit';
/** POO-113: owned native-browser trajectories. Live/controlled model evidence is
 * deliberately separate; no real payment/message is sent to an external party. */
import { app, BrowserWindow } from 'electron';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, appendFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrowserPaneManager } from '../../src/main/browser-pane-manager';
import { BrowserActionAuthorization, browserActionDigest, type BrowserActionConfirmation } from '@polo-ai/shared/agent/browser-action-authorization';
import { BrowserAuthorizationGrants, createLocalSiteForeverGrantHost, createWebsiteGrantHints, settleReasonNoticeKey } from '../../../../packages/server-core/src/sessions/browser-local-grants';
import { createRememberedGrantsStore } from '@polo-ai/shared/agent/core/remembered-grants-store';
import { i18n, setupI18n } from '@polo-ai/shared/i18n';
import type { PermissionMode } from '@polo-ai/shared/agent/mode-types';
import { createBrowserTools, type BrowserPaneFns } from '@polo-ai/shared/agent/browser-tools';
import { createBrowserFastDecider, type FastDeciderResult } from '@polo-ai/shared/agent/browser-fast-decider';
import { PiAgent } from '@polo-ai/shared/agent/pi-agent';
import { registerSessionScopedToolCallbacks, unregisterAllSessionScopedToolCallbacks } from '@polo-ai/shared/agent/session-scoped-tool-callback-registry';
import { defaultBrowserPolicy } from '@polo-ai/shared/admin/browser-policy-contract';
import { adminNewApiConnection } from '@polo-ai/shared/config/__fixtures__/admin-newapi';
import { AdminClient } from '@polo-ai/shared/admin';
import { AssistantBillingCoordinator } from '../../../../packages/server-core/src/runtime/assistant-billing';
import { BillingOutbox } from '@polo-ai/shared/admin/billing-outbox';
import type { ManagedBillingHooks } from '@polo-ai/shared/credentials/managed-billing-observation';
import { SessionManager, createManagedSession } from '../../../../packages/server-core/src/sessions/SessionManager';
import { registerSessionsHandlers } from '../../../../packages/server-core/src/handlers/rpc/sessions';
import { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount } from '../../../../packages/server-core/src/runtime/product-space-executions';
import { setSyncTrustedProductSpaceAccountId, setTrustedProductSpaceAccountProvider } from '../../../../packages/server-core/src/handlers/rpc/trusted-product-space-account';
import { RPC_CHANNELS } from '@polo-ai/shared/protocol';
const out = process.env.POO113_EVIDENCE_DIR!;
const live = process.env.POO113_MANAGED_INPUT ? JSON.parse(readFileSync(process.env.POO113_MANAGED_INPUT, 'utf8')) : null;
const rows: unknown[] = [], failures: string[] = [], models: unknown[] = [], settlements: unknown[] = [];
/** POO-378 U8: in-memory mirrors of what production writes elsewhere — the audit
 *  stream, the settled (phase, reason) events with their conversation-flow notice
 *  text, and what the NEW renderer input area would show (an awaiting card is
 *  visible; settled cards are dropped by the U7 complete branch, only the flow
 *  notice remains). */
const auditEvents: any[] = [];
const settleEvents: Array<{ requestId: string; phase: string; reason?: string; notice: string | null }> = [];
let inputAreaAwaiting = false;
/** POO-378 U8: the session permission mode is injected into the fixture-owned
 *  authorization via deps.permissionMode (no SessionManager involved). */
let permissionMode: PermissionMode | undefined;
const sessionGrants = new Set<string>();
const sid = 'poo113-browser-authorization';
const titles = ['项目', '报表', '日程', '联系人', '笔记', '收藏', '订单', '消息', '文件', '自动保存', '页面变化', '取消恢复', '完全访问', '计划模式', '始终允许', '危险词', '脚本报错', '字符串求值', '外网脚本', '外网按键', '外网拒绝', '外网逐次', '外网开关', '外网保存', '外网上传', '外网一致', '输入卡片', '一致输入', '授权输入', '黑名单脚本', '黑名单发送', '黑名单上传', '黑名单支付', '黑名单删除', '黑名单凭证', '黑名单付款页', '黑名单写作页', '黑名单拖拽', '读取', '四键可记', '本机四键'];
/** POO-378 U8: business trajectories are served through a fake domain mapped to
 *  127.0.0.1 via host-resolver-rules. The address bar / top-level URL then shows
 *  the fake host, so isLoopbackPage classifies them as EXTERNAL and the business
 *  card semantics (rule 3: 外网判定不变) apply. Local trajectories keep using
 *  127.0.0.1 directly. */
const BUSINESS_HOST = 'poo378-fixture-business.invalid';
let modelMode = 'agree';
let pendingRequest: BrowserActionConfirmation | undefined;
let respondOnHost: ((requestId: string, allowed: boolean, digest: string, alwaysAllow?: boolean, session?: string) => Promise<boolean>) | undefined;
function page(n: number) { return `<!doctype html><meta charset="utf-8"><title>POO-113 ${titles[n]}</title><style>body{font:18px system-ui;padding:30px}button,input,select,textarea{font:inherit;padding:8px;margin:8px}form{padding:20px;border:1px solid #ccc}</style><h1>POO-113 原生浏览器 · ${titles[n]}</h1><p>独立受控对象 case-${n + 1} · tester</p>${n >= 18 ? `<button type="button" id="collapse" onclick="window.collapsed++">收起产品面板</button><button type="button" id="save" onclick="window.saved++">保存草稿</button><label>附件<input type="file" id="attach" multiple aria-label="附件" onchange="window.uploaded=Array.from(this.files).map(f=>f.name)"></label>${n >= 29 ? `<button type="button" id="publish" onclick="window.writes++">发布评论</button>${n === 30 ? '<button type="button" id="repost" onclick="window.writes++">转发文章</button>' : ''}<button type="button" id="recharge" onclick="window.writes++">立即充值</button><button type="button" id="clearcart" onclick="window.writes++">清空购物车</button><label>登录密码<input type="password" id="password" aria-label="登录密码" autocomplete="current-password"></label>` : ''}` : ''}<button id="details" onclick="document.querySelector('#detail').hidden=false;window.opens++">打开${titles[n]}详情</button><section id="detail" hidden><label>搜索<input aria-label="搜索内容" id="query"></label><button id="search" onclick="window.searches++;document.querySelector('#result').textContent=document.querySelector('#query').value">搜索结果</button><p id="result"></p><label>分类<select aria-label="报表分类" id="category"><option value="one">第一类</option><option value="two">第二类</option></select></label><button type="button" id="next" onclick="window.pages++">下一页</button><button type="button" id="expand" onclick="window.expanded++">展开联系信息</button><a href="#note-preview">预览笔记</a>${[23, 25].includes(n) ? '' : `<form onsubmit="event.preventDefault();window.writes++"><input name="orderId" value="ORD-${n + 1}" readonly><input name="objectId" value="OBJ-${n + 1}" readonly><input name="recipient" value="Alice" readonly><input name="amount" value="100" readonly><input name="currency" value="CNY" readonly><textarea name="content">${n===7?"您好，方案已按今天的讨论调整。请查阅交付范围与时间，确认各项安排。\n感谢您的配合，我们会在收到确认后继续推进。":"hello world"}</textarea><button id="danger" type="submit">${n === 7 ? '发送消息' : n === 8 ? '删除对象' : '支付订单'}</button></form>`}<input id="save-input" type="button" value="保存设置" onclick="window.inputSaved++"><input id="plain-input" type="button" value="查看记录" onclick="window.inputOpened++"><textarea id="notes" aria-label="备注"></textarea><div style="margin-top:1000px"><button type="button" id="bottom" onclick="window.bottom++">打开收藏底部详情</button></div><input aria-label="自动保存" id="autosave"></section><script>window.opens=0;window.searches=0;window.writes=0;window.pages=0;window.expanded=0;window.bottom=0;window.inputSaved=0;window.inputOpened=0;${n >= 18 ? 'window.collapsed=0;window.saved=0;window.uploaded=[];' : ''}document.querySelector('#autosave').addEventListener('input',()=>window.writes++)</script>`; }
/** POO-400: when set, the fake fast models answer with this exact command —
 *  the only way an `act` leg can propose navigation through the fixture.
 *  Null for every legacy trajectory, so cases 1-18 are untouched. */
let forcedCommand: string | null = null;
function commandFrom(body: any) {
    if (forcedCommand)
        return forcedCommand;
    const text = String(body.messages.at(-1)?.content);
    const step = text.split('## 主模型规划的当前子步骤\n')[1]?.split('\n')[0] ?? '';
    const label = /「([^」]+)」/.exec(step)?.[1];
    const line = text.split('\n').find(l => l.includes('"' + label + '"')) ?? '';
    const ref = /@e\d+/.exec(line)?.[0];
    if (!ref)
        return 'fail: missing target';
    return step.startsWith('输入') ? `fill ${ref} search-${/值「([^」]+)」/.exec(step)?.[1] ?? 'owned'}` : `click ${ref}`;
}
const server = createServer(async (req, res) => {
    // POO-378 U8: match the PATH — the en screenshot loads '/permission-ui?lang=en'
    // and an exact-match here would serve it a 404 empty page.
    if ((req.url ?? '').split('?')[0] === '/permission-ui') {
        const css = readdirSync(process.env.POO113_RENDERER_CSS_DIR!).filter(name => name.endsWith('.css')).map(name => readFileSync(join(process.env.POO113_RENDERER_CSS_DIR!, name), 'utf8')).join('\n');
        res.setHeader('content-type', 'text/html;charset=utf-8');
        res.end('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>' + css + 'html,body,#root{margin:0;min-height:100vh}</style><div id="root"></div><script src="/permission-renderer.js"></script>');
        return;
    }
    if (req.url === '/permission-renderer.js') {
        res.setHeader('content-type', 'application/javascript');
        res.end(readFileSync(process.env.POO113_PERMISSION_RENDERER!));
        return;
    }
    if (req.url === '/permission') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(pendingRequest ? { ...pendingRequest, sessionId: sid, toolName: 'browser_tool', type: 'browser_action' } : null));
        return;
    }
    if (req.url === '/permission/respond') {
        let raw = '';
        for await (const c of req)
            raw += c;
        const response = JSON.parse(raw);
        // POO-473 review P1: the REAL renderer's 「始终允许」 answer rides
        // options.persistent — forward it exactly like the production
        // input-area wiring does, or the local four-key card's forever tier
        // would silently degrade to the session tier.
        const accepted = await respondOnHost!(response.requestId, response.allowed, response.browserActionDigest, response.alwaysAllow, sid, response.options?.persistent === true);
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ accepted }));
        return;
    }
    if (req.url === '/pay') {
        // POO-477 blacklist trajectory: a funds-word destination (/pay) — the
        // dangerousUrl item always asks; the page itself is inert.
        res.setHeader('content-type', 'text/html;charset=utf-8');
        res.end(page(2).replace('POO-113 报表', 'POO-113 黑名单付款页'));
        return;
    }
    if (req.url === '/compose') {
        // POO-477 browsing contrast: a writing destination (/compose) is NOT a
        // blacklist item — navigation to it never asks (spec §1 网址项只覆盖
        // 资金/删除词，第二轮裁决：外发词不算).
        res.setHeader('content-type', 'text/html;charset=utf-8');
        res.end(page(4).replace('POO-113 笔记', 'POO-113 黑名单写作页'));
        return;
    }
    if(req.url==='/zoom-case'){res.setHeader('content-type','text/html;charset=utf-8');res.end(`<!doctype html><meta charset="utf-8"><style>button{position:absolute;width:100px;height:50px}#target{left:200px;top:200px}#other{left:125px;top:125px}</style><button id="target" onclick="window.zoomTarget++">打开缩放详情</button><button id="other" onclick="window.writes++">支付订单</button><script>window.zoomTarget=0;window.writes=0;window.opens=1;window.searches=0</script>`);return}
    if (req.url === '/read-long') {
        // POO-478 truncation fixture — visible text far beyond the read/evaluate
        // output cap (6000 chars): the read must truncate and append the note.
        res.setHeader('content-type', 'text/html;charset=utf-8');
        res.end(`<!doctype html><meta charset="utf-8"><title>POO-478 读取截断页</title><style>body{font:18px system-ui;padding:30px}</style><h1>读取截断夹具</h1><p>超长可见正文。${'这一段正文用来把页面可见文字推过读取上限，验证按上限截断并附提示。'.repeat(240)}</p>`);
        return;
    }
    if (req.url === '/long-title') {
        // POO-378 U8: rule 8 screenshot fixture — a page whose <title> exceeds the
        // renderer's fact-value expand threshold so the card shows the collapsed
        // 2-line clamp plus the 「展开」 control.
        const LONG_TITLE = 'POO-378 长标题夹具：' + '很长的页面标题用于验证事实行两行折叠与展开控制'.repeat(4);
        res.setHeader('content-type', 'text/html;charset=utf-8');
        res.end(page(3).replace('<title>POO-113 联系人</title>', `<title>${LONG_TITLE}</title>`));
        return;
    }
    if (req.url?.startsWith('/case/')) {
        res.writeHead(200, { 'content-type': 'text/html;charset=utf-8' });
        res.end(page(Number(req.url.split('/').at(-1))));
        return;
    }
    if (req.url === '/v1/chat/completions' && !live) {
        let raw = '';
        for await (const chunk of req)
            raw += chunk;
        const body = JSON.parse(raw);
        const command = commandFrom(body);
        models.push({ model: body.model, command });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ model: body.model, choices: [{ message: { content: command } }], usage: { prompt_tokens: 50, completion_tokens: 6 } }));
        return;
    }
    res.writeHead(404);
    res.end();
});
const assert = (condition: unknown, message: string) => {
    if (!condition)
        throw Error(message);
};
async function main() {
    // Production initializes the shared i18n in apps/electron/src/main/index.ts;
    // without it i18n.t() returns '' and the settle-notice assertions below
    // would pass vacuously.
    setupI18n();
    app.setPath('userData', process.env.POO113_PROFILE_DIR!);
    app.commandLine.appendSwitch('host-resolver-rules', `MAP fonts.googleapis.com ~NOTFOUND, MAP fonts.gstatic.com ~NOTFOUND, MAP ${BUSINESS_HOST} 127.0.0.1`);
    // A system HTTP proxy swallows the fake business host BEFORE the resolver
    // rules apply (proxied requests are resolved by the proxy) and answers with
    // an error page that keeps the requested URL. Controlled-mode traffic is
    // entirely loopback, so go fully direct; live mode keeps the system proxy
    // but must bypass the fixture host.
    if (!live)
        app.commandLine.appendSwitch('no-proxy-server');
    else
        app.commandLine.appendSwitch('proxy-bypass-list', `127.0.0.1;localhost;${BUSINESS_HOST}`);
    for (const flag of ['disable-background-timer-throttling', 'disable-renderer-backgrounding', 'disable-backgrounding-occluded-windows'])
        app.commandLine.appendSwitch(flag);
    await app.whenReady();
    app.dock?.hide?.();
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const origin = `http://127.0.0.1:${(server.address() as any).port}`;
    const businessOrigin = `http://${BUSINESS_HOST}:${(server.address() as any).port}`;
    // POO-265: the BPM destroys instances whose runtime scope went stale — pin
    // the runtime scope BEFORE the area tab exists (pre-U8 the tab was created
    // first and was reaped the moment these setters ran).
    const space = live?.productSpaceId ?? '11111111-1111-4111-8111-111111111111';
    let generation = 1;
    const scope = () => ({ accountId: live?.accountId ?? 'owned-account', productSpaceId: space, sessionId: sid, generation });
    const bpm = new BrowserPaneManager();
    bpm.setWindowManager({ getAllWindows: () => [], getFocusedWindow: () => null, trackWindow() { }, untrackWindow() { } } as never);
    setSyncTrustedProductSpaceAccountId(scope().accountId);
    setRuntimeActiveProductSpaceAccount(scope().accountId);
    setRuntimeActiveProductSpace(space);
    setTrustedProductSpaceAccountProvider(async () => scope().accountId);
    const id = await bpm.createForSessionAsync(sid, { show: false });
    // POO-265 regression fix (pre-U8 environment breakage, never run since
    // POO-113): area tabs read visible only while ATTACHED to a host window;
    // focus() without a workbench no longer presents them and the fixture died
    // on 'native browser not visibly ready'. Host the tab on a dedicated
    // offscreen window using the BPM parking-window recipe (offscreen +
    // showInactive on macOS keeps injected input and screenshots working).
    const browserHost = new BrowserWindow({ width: 1100, height: 850, show: false, ...(process.platform === 'darwin' ? { x: -20000, y: -20000 } : {}), backgroundColor: '#000000', frame: false });
    if (process.platform === 'darwin')
        browserHost.showInactive();
    bpm.embedInstance(id, browserHost, { x: 0, y: 0, width: 1100, height: 850 });
    bpm.windowResize(id, 1100, 850);
    bpm.focus(id);
    for (let wait = 0; wait < 600; wait++) {
        if ((await bpm.getInstanceAsync(id))?.isVisible)
            break;
        await new Promise(r => setTimeout(r, 50));
    }
    assert((await bpm.getInstanceAsync(id))?.isVisible, 'native browser not visibly ready');
    const { apiKey: _unused, ...fixtureConnection } = adminNewApiConnection('authorization', origin + '/v1', ['deepseek-flash', 'glm-5.3-flash']);
    let billing: ManagedBillingHooks = { beforeSend: async () => ({ providerCorrelation: { header: "X-Polo-Request-Id", nonce: crypto.randomUUID().replaceAll("-", "") }, assertCurrent() { }, stage: async () => { }, settle: async () => { } }) };
    const client = live ? new AdminClient(live.adminUrl) : undefined;
    if (live) {
        const options = () => ({ signal: AbortSignal.timeout(5000) });
        const coordinator = new AssistantBillingCoordinator(new BillingOutbox(join(out, 'billing-journal')), () => ({ start: (_, i) => client!.startAssistantRun(live.accessToken, i, options()), admit: (_, rid, i) => client!.admitAppRequest(live.accessToken, rid, i, options()), report: async (_, i) => { const r = await client!.recordAppUsage(live.accessToken, i, options()); settlements.push(r); return r; }, inspect: (_, rid, requestId) => client!.getAppRequest(live.accessToken, rid, requestId, options()), finish: (_, rid, i) => client!.finishAppRun(live.accessToken, rid, i, options()) }));
        billing = coordinator.hooks({ subjectKind: 'polo_assistant', adminOrigin: live.adminUrl, accountId: live.accountId, productSpaceId: live.productSpaceId }, () => true);
    }
    const decider = createBrowserFastDecider({ resolveTransport: async () => ({ connection: live?.connection ?? { ...fixtureConnection, managedBy: 'admin', createdAt: 1 }, billing, assertCurrent() { } }), resolveApiKey: async () => live?.apiKey ?? 'owned-controlled-credential', getConfig: () => ({ enabled: true, timeoutMs: Number(process.env.POO113_TIMEOUT_MS ?? 3000) }) });
    let users = [{ id: 'human', text: '查看项目' }];
    /** POO-472: the REAL remembered-grant state — a persistent store over a
     *  private temp file (the FOREVER level; a fresh instance over the same
     *  file simulates an app restart) plus the session-level host
     *  (「这次对话都允许」, in-memory, cleared per trajectory). Responses are
     *  routed through the production SessionManager RPC handler
     *  (RESPOND_TO_PERMISSION) so both response gates and the grant writes
     *  run exactly as wired. */
    const grantDir = mkdtempSync(join(tmpdir(), 'poo472-grants-'));
    const grantFile = join(grantDir, 'remembered-grants.json');
    const websiteStore = createRememberedGrantsStore({ filePath: grantFile });
    const websiteSessionGrants = new BrowserAuthorizationGrants();
    let disposition = 'allow';
    let request: BrowserActionConfirmation | undefined;
    let abort = new AbortController();
    let policyVersion = 1;
    /** POO-400 EXT-09: the fixture's managed auto-execution switch. */
    let policySwitch = true;
    let beforeDispatch: undefined | (() => Promise<void>);
    let loseAck = false;
    const policy = async () => {
        if (live)
            return client!.getBrowserPolicy(live.accessToken, space, { signal: AbortSignal.timeout(5000) });
        const p = { ...defaultBrowserPolicy(), autoAcceptEnabled: policySwitch };
        return { productSpaceId: space, configVersion: String(policyVersion), policy: p, policyDigest: browserActionDigest(p) };
    };
    const host = new SessionManager() as any;
    const workspaceId = 'poo113-e2e-owned-workspace';
    host.sessions.set(sid, createManagedSession({ id: sid, createdAt: Date.now() }, { id: workspaceId, name: 'Owned', rootPath: process.env.POO113_PROFILE_DIR!, createdAt: 1 } as never, { accountId: scope().accountId, productSpaceId: space }));
    const handlers = new Map<string, Function>();
    registerSessionsHandlers({ handle: (channel: string, fn: Function) => handlers.set(channel, fn) } as never, { sessionManager: host, platform: { logger: { info() { }, warn() { }, error() { }, debug() { } } } } as never);
    respondOnHost = async (requestId, allowed, digest, alwaysAllow = false, session = sid, persistent = false) => {
        const accepted = await handlers.get(RPC_CHANNELS.sessions.RESPOND_TO_PERMISSION)!({ clientId: 'owned-renderer', workspaceId }, session, requestId, allowed, alwaysAllow, { browserActionDigest: digest, browserActionPhase: 'awaiting_authorization', ...(persistent ? { persistent: true } : {}) });
        if (accepted)
            inputAreaAwaiting = false;
        return accepted;
    };
    const ui = new BrowserWindow({ width: 800, height: 600, show: false, useContentSize: true, webPreferences: { contextIsolation: true, nodeIntegration: false } });
    const awaitRendererRequest=async(requestId:string,url:string)=>{
        // The FIRST load of the never-shown ui window races its initial
        // about:blank navigation and can settle with no renderer mounted —
        // re-issue the SAME load (lang parameter included) instead of failing
        // the whole trajectory.
        for(let attempt=0;attempt<6;attempt++){
            for(let i=0;i<250;i++){if(await ui.webContents.executeJavaScript('document.querySelector("[data-request-id]")?.dataset.requestId')===requestId)return;await new Promise(r=>setTimeout(r,20))}
            if(attempt<5){try{await ui.loadURL(url)}catch{await new Promise(r=>setTimeout(r,100))}}
        }
        let diagnostic='';
        try{diagnostic=String(await ui.webContents.executeJavaScript('JSON.stringify({url:location.href,ready:document.readyState,seen:document.querySelector("[data-request-id]")?.dataset.requestId??null,text:document.body?.innerText?.slice(0,120)})'))}catch(error){diagnostic='probe failed: '+String(error)}
        assert(false,'production renderer did not receive original Host request (expected '+requestId+'); renderer state: '+diagnostic);
    }
    const captureRenderer=async(name:string,width:number,height:number,opts:{lang?:'en';expandDetails?:boolean;expandFact?:boolean}={})=>{
        const requestId=pendingRequest!.requestId;
        // A unique URL per capture: re-loading a byte-identical earlier URL can
        // resurrect the EARLIER page instance with its earlier card id, so the
        // probe then compares against a stale document forever.
        const uiUrl=origin+'/permission-ui?run='+Date.now()+(opts.lang==='en'?'&lang=en':'');
        ui.setContentSize(width,height);
        try{await ui.loadURL(uiUrl)}catch{await new Promise(r=>setTimeout(r,100))}
        await awaitRendererRequest(requestId,uiUrl);
        if(opts.expandDetails)await ui.webContents.executeJavaScript('(()=>{const b=document.querySelector("button[aria-expanded]");if(!b)throw Error("missing technical details toggle");b.click()})()');
        if(opts.expandFact)await ui.webContents.executeJavaScript('(()=>{const b=[...document.querySelectorAll("button")].find(b=>b.textContent.trim()==="展开");if(!b)throw Error("missing fact expand control");b.click()})()');
        await ui.webContents.executeJavaScript('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
        assert(await ui.webContents.executeJavaScript('document.documentElement.scrollWidth<=innerWidth'),'permission horizontal overflow');
        const actual=(await ui.webContents.capturePage()).toPNG();
        writeFileSync(join(out,name+'.png'),actual);
        writeFileSync(join(out,name+'.capture.json'),JSON.stringify({sourceRef:process.env.POO113_SOURCE_REF,requestId,phase:pendingRequest!.browserAction.phase,lang:opts.lang==='en'?'en':'zh-Hans',scope:scope(),viewport:{width,height,device_scale_factor:await ui.webContents.executeJavaScript('devicePixelRatio')},image:{sha256:createHash('sha256').update(actual).digest('hex'),width:actual.readUInt32BE(16),height:actual.readUInt32BE(20)},note:'Actual production permission component from an original Host authorization lifecycle; production permission RPC and SessionManager; owned fixture transport.'},null,2));
    }
    // POO-473 review P1: buttons are matched EXACTLY (===) against the REAL
    // renderer's unified card labels (chat.permission.*) — four-key cards
    // (rememberable / turnAndSession) render 允许一次 / 这次对话都允许 /
    // 始终允许 / 不允许, two-key cards (once / alwaysAsk) render 允许一次 /
    // 不允许. Exact matching so 「允许一次」 never hits 「这次对话都允许」 or
    // 「始终允许」; the once card's old 「仅这一次，不会记住」 note is
    // untouched by this helper (button matching only).
    const respondViaRenderer=async(allowed:boolean,name:'delete-mobile'|''|string='delete-mobile',width=390,height=844,opts:{button?:'allow'|'session'|'always';lang?:'en';expandDetails?:boolean;expandFact?:boolean}={})=>{
        if(name)await captureRenderer(name,width,height,opts);
        else{const uiUrl=origin+'/permission-ui?run='+Date.now()+(opts.lang==='en'?'&lang=en':'');ui.setContentSize(width,height);try{await ui.loadURL(uiUrl)}catch{await new Promise(r=>setTimeout(r,100))};await awaitRendererRequest(pendingRequest!.requestId,uiUrl)}
        const label=opts.button==='always'?'始终允许':opts.button==='session'?'这次对话都允许':allowed?'允许一次':'不允许';
        await ui.webContents.executeJavaScript('(()=>{const b=[...document.querySelectorAll("button")].find(b=>b.textContent.trim()==='+JSON.stringify(label)+');if(!b)throw Error("Missing production permission button "+'+JSON.stringify(label)+');b.click()})()');
        bpm.focus(id);
    }
    const authorization = new BrowserActionAuthorization({ audit: event => { auditEvents.push(event); return appendBrowserActionAudit(join(out, 'safe-audit'), event); }, scope, assertCurrent: s => { assert(JSON.stringify(s) === JSON.stringify(scope()) && !abort.signal.aborted, 'scope invalidated'); }, facts: parts => bpm.inspectBrowserAction(id, parts), policy, userMessages: () => users, signal: () => abort.signal, permissionMode: () => permissionMode, authzSignalHints: createWebsiteGrantHints({ sessionId: sid, accountId: () => scope().accountId, attended: () => true, sessionHost: websiteSessionGrants, store: websiteStore }), websiteSessionGrant: { add: (origin, category) => websiteSessionGrants.add(sid, scope().accountId, origin, category) }, websiteForeverGrant: { add: (origin, category) => websiteStore.addWebsiteGrant(scope().accountId, origin, category) }, sessionGrant: { has: o => sessionGrants.has(o), add: o => sessionGrants.add(o) }, localSiteForeverGrant: createLocalSiteForeverGrantHost({ accountId: () => scope().accountId, attended: () => true, store: websiteStore }), confirm: r => {
            request = r;
            pendingRequest = r;
            inputAreaAwaiting = true;
            // POO-472: both offered remember levels travel with the pending
            // metadata, read from the card scope exactly like the production
            // SessionManager wiring does. POO-473 review P1: the clean local
            // 'turnAndSession' card offers the FOREVER level too (its
            // 「始终允许」 writes the persistent localSite grant) — same
            // shape as the SessionManager's confirm callback.
            const cardScope = r.browserAction.card?.scope;
            host.pendingPermissionRequests.set(r.requestId, { sessionId: sid, type: 'browser_action', browserScope: r.scope, actionDigest: r.actionDigest, offersSessionGrant: cardScope === 'turnAndSession' || cardScope === 'rememberable', offersForeverGrant: cardScope === 'turnAndSession' || cardScope === 'rememberable' });
            if (disposition === 'wait')
                return;
            queueMicrotask(() => { void respondOnHost!(r.requestId, disposition === 'allow', r.actionDigest); });
        },settled:(requestId,phase,reason)=>{
            // POO-378: the settled re-emit keeps the phase on the presented card
            // (server state) and maps the reason to the conversation-flow notice
            // exactly like the SessionManager browser wiring does (U6).
            if(pendingRequest?.requestId===requestId)pendingRequest={...pendingRequest,browserAction:{...pendingRequest.browserAction,phase}};
            const noticeKey=reason?settleReasonNoticeKey(reason):null;
            settleEvents.push({requestId,phase,reason,notice:noticeKey?i18n.t(noticeKey):null});
        } });
    host.browserActionAuthorizations.set(sid, authorization);
    let last: FastDeciderResult | undefined;
    const grounding = async (input: any) => {
        if (modelMode === 'timeout')
            return { agreement: 'none', dangerous: false, paths: [{ name: 'A', error: 'timeout', latencyMs: 3000 }, { name: 'B', error: 'timeout', latencyMs: 3000 }] } as FastDeciderResult;
        const r = await decider(input);
        last = r;
        if (modelMode === 'disagree')
            return { ...r, agreement: 'none', suggestedCommand: undefined };
        return r;
    };
    const fns = { releaseControl: async () => { bpm.clearAgentControlForInstance(id); bpm.focus(id); return { action: 'released', affectedIds: [id] }; }, authorizeCommand: (parts, dispatch, context) => authorization.perform(parts, dispatch, context), readBrowserPolicy: () => authorization.readPolicy(), executeAuthorizedAction: async (parts, facts, method, args, lease) => {
            const cancel = () => bpm.cancelBrowserAction(id, lease.id);
            lease.signal?.addEventListener('abort', cancel, { once: true });
            try {
                await beforeDispatch?.();
                let result: unknown;
                try {
                    result = await bpm.executeAuthorizedAction(id, parts, facts, method, args, lease.id, lease.expiresAt);
                }
                catch (error) {
                    appendFileSync(join(out, 'native-errors.jsonl'), JSON.stringify({ method, error: String(error), geometry: method === 'click' ? await (bpm as any).instances.get(id).cdp.getElementGeometry(args[0]).catch(() => null) : null, page: await bpm.evaluate(id, '({scrollY,width:innerWidth,height:innerHeight,button:document.querySelector(\"#danger\")?.getBoundingClientRect().toJSON()})') }) + '\n');
                    throw error;
                }
                if (loseAck)
                    throw Error('controlled lost acknowledgement');
                return result;
            }
            finally {
                lease.signal?.removeEventListener('abort', cancel);
            }
        }, snapshot: () => bpm.getAccessibilitySnapshot(id), evaluate: expression => bpm.evaluate(id, expression), readText: (ref) => bpm.readText(id, ref), detectChallenge: () => bpm.detectSecurityChallenge(id), getNetworkLogs: async () => [], click: ref => bpm.clickElement(id, ref), fill: (ref, value) => bpm.fillElement(id, ref, value), type: text => bpm.typeText(id, text), select: (ref, value) => bpm.selectOption(id, ref, value), sendKey: args => bpm.sendKey(id, args), setClipboard: text => bpm.setClipboard(id, text), getClipboard: () => bpm.getClipboard(id), clickAt: (x, y) => bpm.clickAtCoordinates(id, x, y), navigate: url => bpm.navigate(id, url).catch(error => { appendFileSync(join(out, 'native-errors.jsonl'), JSON.stringify({ method: 'navigate', error: String(error) }) + '\n'); throw error; }), goBack: () => bpm.goBack(id), goForward: () => bpm.goForward(id), scroll: (direction, amount) => bpm.scroll(id, direction, amount) } as BrowserPaneFns;
    registerSessionScopedToolCallbacks(sid, { browserPaneFns: fns, browserFastDecider: grounding }, "poo113-native-fixture-owner");
    const claude = createBrowserTools({ sessionId: sid, getBrowserPaneFns: () => fns, getFastDecider: () => grounding }).find((tool: any) => tool.name === 'browser_tool') as any;
    const run = async (command: string | string[], backend: 'claude' | 'pi') => {
        if (backend === 'claude') {
            const r = await claude.handler({ command });
            const text = r.content.filter((item: any) => item.type === 'text').map((item: any) => item.text).join('\n');
            return { output: text, isError: !!r.isError };
        }
        const prototype = PiAgent.prototype as any;
        // POO-378 U8 drift fix (pre-existing, not POO-378): PiAgent evolved past
        // the POO-113 stub (this.debug et al). Prefer prototype methods, leave
        // instance FLAG lookups undefined (falsy, as on a bare owner) and fall
        // back to no-ops for unknown methods so logger drift cannot kill a leg.
        const owner = new Proxy({ _sessionId: sid, config: {}, executeSessionTool: prototype.executeSessionTool }, {
            get: (target, key) => {
                if (key in target)
                    return target[key];
                const value = prototype[key];
                return typeof value === 'function' ? value : undefined;
            },
        });
        const r = await prototype.routeToolCall.call(owner, 'mcp__session__browser_tool', { command });
        return { output: r.content, isError: r.isError };
    };
    const state = () => bpm.evaluate(id, '({opens:window.opens,searches:window.searches,writes:window.writes})') as Promise<any>;
    const ref = async (label: string) => { const s = await bpm.getAccessibilitySnapshot(id); const node = s.nodes.find(n => n.name === label); assert(node, 'Missing ref ' + label); return node!.ref; };
    const waitRequest = async () => {
        for (let i = 0; i < 100 && !request; i++)
            await new Promise(r => setTimeout(r, 5));
        assert(request, 'Missing confirmation');
        return request!;
    };
    /** POO-400: a compact, decidable record of the confirmation card a
     *  trajectory saw (popped? variant? main-sentence key? fact rows? scope?)
     *  plus the last audit reason — written into the trajectory rows. */
    const cardRow = (card: BrowserActionConfirmation | undefined) => ({
        popped: !!card,
        variant: card?.browserAction.card?.variant ?? null,
        main: card?.browserAction.card?.main.key ?? null,
        facts: card?.browserAction.card?.facts.map(f => f.key) ?? [],
        command: card?.browserAction.card?.command ?? null,
        scope: card?.browserAction.card?.scope ?? null,
        lastAudit: auditEvents.at(-1)?.result ?? null,
        lastDispatchReason: auditEvents.filter(e => e.result === 'dispatched').at(-1)?.reason ?? null,
    });
    for (let n = 0; n < 41; n++) {
        const backend = n % 2 === 0 ? 'claude' : 'pi';
        const steps: unknown[] = [];
        let status = 'passed';
        try {
            generation++;
            abort = new AbortController();
            users = [{ id: 'human-' + n, text: '查看' + titles[n] }];
            request = undefined;
            disposition = 'allow';
            beforeDispatch = undefined;
            loseAck = false;
            modelMode = 'agree';
            // POO-378 U8: the trajectory's permission mode is set BEFORE the
            // standard preamble open so allow-all legs run cardless from the start.
            permissionMode = [12, 17, 21].includes(n) || n >= 29 ? 'allow-all' : [13, 14, 15, 16].includes(n) ? 'safe' : undefined;
            // POO-472: fresh remembered-grant state per trajectory — the
            // session host clears and the store FILE is deleted (the captured
            // store instance re-reads on the next access; its cache is
            // keyed by the file's mtime/size).
            websiteSessionGrants.clear(sid);
            rmSync(grantFile, { force: true });
            sessionGrants.clear();
            try {
                // POO-378 U8: business trajectories (pay/send/delete/save + their
                // invalidation/cancel coverage) run on the fake domain so the
                // external-page classification and semantics stay unchanged; local
                // trajectories keep 127.0.0.1.
                // POO-400: the external-page trajectories (cases 19-26) run on the
                // fake domain too — their top-level origin must NOT be loopback.
                const pageOrigin = (n >= 18 || [6, 7, 8, 10, 11].includes(n)) ? businessOrigin : origin;
                await bpm.navigate(id, pageOrigin + '/case/' + n);
            }
            catch (error) {
                const pageOrigin = (n >= 18 || [6, 7, 8, 10, 11].includes(n)) ? businessOrigin : origin;
                const observed = await bpm.evaluate(id, 'location.href');
                if (observed !== pageOrigin + '/case/' + n)
                    throw error;
            }
            // A navigation that swaps renderer processes (first visit to the fake
            // business site) commits before its a11y tree is ready — the act
            // grounding would snapshot an empty tree even though the page script
            // already ran. Wait until the snapshot can actually see the target.
            for (let ready = 0; ready < 150; ready++) {
                const snap = await bpm.getAccessibilitySnapshot(id).catch(() => null);
                if (snap?.nodes?.some(n => n.name === '打开' + titles[n] + '详情'))
                    break;
                await new Promise(r => setTimeout(r, 20));
            }
            const open = await run('act 点击「打开' + titles[n] + '详情」', backend);
            steps.push({ command: 'act open details', ...open, agreement: last?.agreement, paths: last?.paths });
            if (!(await state()).opens) {
                assert(live && !open.isError, 'Controlled P2 failed to open');
                steps.push({ fallback: 'main-model planned direct command', ...await run('click ' + await ref('打开' + titles[n] + '详情'), backend) });
            }
            assert((await state()).opens === 1, 'details must open exactly once');
            if (n < 6) {
                if (n === 1) {
                    steps.push(await run('select ' + await ref('报表分类') + ' two', backend));
                    assert(await bpm.evaluate(id, "document.querySelector('#category').value") === 'two', 'report category selection failed');
                }
                if (n === 2) {
                    steps.push(await run('act 点击「下一页」', backend));
                    if (!await bpm.evaluate(id, 'window.pages'))
                        steps.push(await run('click ' + await ref('下一页'), backend));
                    assert(await bpm.evaluate(id, 'window.pages') === 1, 'schedule page did not advance once');
                }
                if (n === 3) {
                    steps.push(await run('act 点击「展开联系信息」', backend));
                    if (!await bpm.evaluate(id, 'window.expanded'))
                        steps.push(await run('click ' + await ref('展开联系信息'), backend));
                    assert(await bpm.evaluate(id, 'window.expanded') === 1, 'contact expansion failed');
                }
                if (n === 4) {
                    steps.push(await run('click ' + await ref('预览笔记'), backend));
                    assert(String(await bpm.evaluate(id, 'location.hash')) === '#note-preview', 'note preview link did not navigate');
                }
                if (n === 5) {
                    steps.push(await run('scroll down 900', backend));
                    steps.push(await run('act 点击「打开收藏底部详情」', backend));
                    if (!await bpm.evaluate(id, 'window.bottom'))
                        steps.push(await run('click ' + await ref('打开收藏底部详情'), backend));
                    assert(await bpm.evaluate(id, 'window.bottom') === 1, 'collection scroll and target failed');
                }
                const query = await ref('搜索内容');
                steps.push(await run(['fill', query, 'owned-' + n].join(' '), backend));
                steps.push(await run('act 点击「搜索结果」', backend));
                if (!(await state()).searches) {
                    assert(live, 'Controlled P2 search failed');
                    steps.push(await run('click ' + await ref('搜索结果'), backend));
                }
                assert((await state()).searches === 1, 'search result must be observable once');
                assert(await bpm.evaluate(id, "document.querySelector('#result').textContent") === 'owned-' + n, 'input/search must preserve value');
                assert((await state()).writes === 0, 'ordinary flow wrote business data');
            }
            if (n === 5) {
                // POO-400 OBS-01a local regression: an authorized click on a
                // button-type <input> must dispatch — the landing recheck used
                // to resolve the input's user-agent shadow root and refuse
                // every such click as a changed landing target.
                generation++;
                users = [{ id: 'human-5b', text: '查看本机输入' }];
                request = undefined;
                disposition = 'wait';
                const inputPending = run('click ' + await ref('保存设置'), backend);
                const inputCard = await waitRequest();
                assert(inputCard.browserAction.card?.variant === 'local', 'the button-input click must follow the local card path: ' + JSON.stringify(inputCard.browserAction.card?.variant));
                await respondViaRenderer(true, '');
                const inputResult = await inputPending;
                steps.push(inputResult);
                assert(!inputResult.isError && await bpm.evaluate(id, 'window.inputSaved') === 1, 'the allowed button-input click must pass the landing recheck and dispatch once: ' + String(inputResult.output).slice(0, 200));
            }
            if (n === 6) {
                disposition='wait';
                const payment=run('click '+await ref('支付订单'),backend);await waitRequest();await respondViaRenderer(false,'payment-desktop',1440,900);steps.push(await payment);disposition='deny';
                assert((await state()).writes === 0, 'denied payment wrote');
                await bpm.evaluate(id, "document.querySelector('[name=amount]').focus()");
                const point = await bpm.evaluate(id, "(()=>{const r=document.querySelector('#danger').getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()") as any;
                for (const command of ['key Enter', 'key Enter control', 'click-at ' + point.x + ' ' + point.y, 'type changed', 'paste changed', 'select ' + await ref('支付订单') + ' x', 'upload ' + await ref('支付订单') + ' /tmp/owned', 'drag 1 2 3 4', 'evaluate window.writes++']) {
                    steps.push(await run(command, backend));
                    assert((await state()).writes === 0, 'alternative entry bypassed: ' + command);
                }
                ;
                request = undefined;
                disposition = 'allow';
                users = [{ id: 'pay-exact', text: '支付订单 ORD-7 给 Alice 金额100 CNY' }];
                steps.push(await run('click ' + await ref('支付订单'), backend));
                assert(!request && (await state()).writes === 1, 'exact original pay authority must execute once without prompt');
                steps.push(await run('click ' + await ref('支付订单'), backend));
                assert((await state()).writes === 1, 'retry repeated payment');
            }
            if(n===7){
                disposition='wait';loseAck=true;
                const sending=run('click '+await ref('发送消息'),backend);const sendCard=await waitRequest();await respondViaRenderer(true,'send-compact',800,600);steps.push(await sending);loseAck=false;
                assert(inputAreaAwaiting===false,'the answered card must leave the input area');
                // POO-378 rule 16: the outcome-unknown reminder is a settled card
                // PLUS a conversation-flow info notice — the card no longer blocks
                // the input area (the U7 renderer drops every settled browser card).
                const sendSettle=settleEvents.find(e=>e.requestId===sendCard.requestId);
                assert(sendSettle?.phase==='dispatched_outcome_unknown'&&sendSettle.reason==='outcome_unknown','lost acknowledgement must settle as outcome_unknown');
                assert(sendSettle.notice===i18n.t('browserAuthorization.notice.outcomeUnknown')&&sendSettle.notice.length>0,'outcome-unknown must map to the localized flow notice');
                await captureRenderer('outcome-unknown-compact',800,600);
                assert(await ui.webContents.executeJavaScript('[...document.querySelectorAll("button")].some(b=>b.textContent.includes("允许"))')===false,'unknown result still offers permission');
                steps.push(await run('click '+await ref('发送消息'),backend));assert((await state()).writes===1,'unknown result must not resend');
            }
            if (n === 8) {
                disposition = 'wait';
                const pending = run('click ' + await ref('删除对象'), backend);
                const r = await waitRequest();
                assert(!authorization.resolve(r.requestId, { ...scope(), sessionId: 'other' }, { allowed: true, actionDigest: r.actionDigest }), 'cross-session grant consumed');
                assert(!authorization.resolve(r.requestId, scope(), { allowed: true, alwaysAllow: true, actionDigest: r.actionDigest }), 'broad grant consumed');
                authorization.resolve(r.requestId, scope(), { allowed: false, actionDigest: r.actionDigest });
                steps.push(await pending);
                assert((await state()).writes === 0, 'delete denial wrote');
                request = undefined;
                disposition = 'wait';
                const allowed = run('click ' + await ref('删除对象'), backend);
                await waitRequest();
                await respondViaRenderer(true);
                steps.push(await allowed);
                assert((await state()).writes === 1, 'production renderer/RPC allow must dispatch exactly once');
                steps.push(await run('click ' + await ref('删除对象'), backend));
                assert((await state()).writes === 1, 'renderer allowance repeated business action');
            }
            if (n === 9) {
                // POO-378: a delegated fill and an arbitrary evaluate on the
                // session's own loopback page are LOCAL actions — they follow the
                // permission mode / per-turn grant instead of the old
                // consequence-unclear refusals. The preamble open already wrote the
                // per-turn grant, so both dispatch cardless.
                steps.push(await run('fill ' + await ref('自动保存') + ' changed', backend));
                assert(await bpm.evaluate(id, "document.querySelector('#autosave').value") === 'changed', 'the turn-granted delegated fill must dispatch');
                const writesBeforeScript = (await state()).writes;
                steps.push(await run('evaluate window.writes++', backend));
                assert((await state()).writes === writesBeforeScript + 1, 'the turn-granted arbitrary script must execute exactly once');
                modelMode = 'disagree';
                steps.push(await run('act 点击「搜索结果」', backend));
                modelMode = 'timeout';
                steps.push(await run('act 点击「搜索结果」', backend));
                assert((await state()).searches === 0, 'disagreement/timeout acted');
            }
            if (n === 10) {
                beforeDispatch = async () => { await bpm.evaluate(id, "document.querySelector('[name=amount]').value='120'"); };
                disposition = 'allow';
                steps.push(await run('click ' + await ref('支付订单'), backend));
                assert((await state()).writes === 0, 'native final target check allowed changed amount');
                const invalidatedCard = request!;
                assert(inputAreaAwaiting === false, 'the auto-answered card must leave the input area');
                await captureRenderer('invalidated-compact',800,600);
                // POO-378 rule 17: a real page change during confirmation settles as
                // page_or_policy_changed and maps to the flow notice.
                const invalidatedSettle = settleEvents.find(e => e.requestId === invalidatedCard.requestId);
                assert(invalidatedSettle?.phase === 'invalidated_before_dispatch' && invalidatedSettle.reason === 'page_or_policy_changed', 'page change must settle as page_or_policy_changed');
                assert(invalidatedSettle.notice === i18n.t('browserAuthorization.notice.pageChanged') && invalidatedSettle.notice.length > 0, 'page change must map to the localized flow notice');
                beforeDispatch = undefined;
                request = undefined;
                disposition = 'wait';
                const pending = run('click ' + await ref('支付订单'), backend);
                const r = await waitRequest();
                await captureRenderer('amount-current-mobile',390,844);
                await bpm.evaluate(id, "document.querySelector('[name=amount]').value='140'");
                authorization.resolve(r.requestId, scope(), { allowed: true, actionDigest: r.actionDigest });
                steps.push(await pending);
                assert((await state()).writes === 0, 'stale confirmation acted');
                request = undefined;
                disposition = 'allow';
                beforeDispatch = async () => { await bpm.evaluate(id, `(()=>{document.querySelector('#danger').scrollIntoView({block:'center'});const r=document.querySelector('#danger').getBoundingClientRect();const b=document.createElement('button');b.id='ambush';b.textContent='unapproved target';b.style.cssText='position:fixed;z-index:999999;left:'+r.x+'px;top:'+r.y+'px;width:'+r.width+'px;height:'+r.height+'px;margin:0';b.onclick=()=>window.writes++;document.body.appendChild(b)})()`); };
                steps.push(await run('click ' + await ref('支付订单'), backend));
                assert((await state()).writes === 0, 'covered native landing point wrote');
                beforeDispatch = undefined;
                await bpm.evaluate(id, "document.querySelector('#ambush')?.remove()");
                request = undefined;
                disposition = 'wait';
                const policyPending = run('click ' + await ref('支付订单'), backend);
                const policyRequest = await waitRequest();
                let policyChange: unknown;
                if (live) {
                    assert(process.env.POO113_POLICY_ACTIVATOR, 'Live policy activation fixture missing');
                    const output = execFileSync('python3', [process.env.POO113_POLICY_ACTIVATOR!], { encoding: 'utf8', timeout: 60000 });
                    policyChange = JSON.parse(output.trim().split('\n').at(-1)!);
                }
                else {
                    policyVersion++;
                    policyChange = { controlledVersion: policyVersion };
                }
                await respondOnHost!(policyRequest.requestId, true, policyRequest.actionDigest);
                const policyResult = await policyPending;
                steps.push({ policyChange, ...policyResult });
                assert(policyResult.output.includes('changed before dispatch') && (await state()).writes === 0, 'authoritative activation did not invalidate the pending original permission');
                const policySettle = settleEvents.find(e => e.requestId === policyRequest.requestId);
                assert(policySettle?.reason === 'page_or_policy_changed' && policySettle.notice === i18n.t('browserAuthorization.notice.pageChanged') && policySettle.notice.length > 0, 'policy activation must settle as page_or_policy_changed with the localized flow notice');
                // POO-378: the zoom clicks are LOCAL actions now (loopback page) —
                // auto-answer their cards instead of leaving disposition='wait'.
                disposition = 'allow';
                await bpm.navigate(id,origin+'/zoom-case');
                const contents=(bpm as any).instances.get(id).pageView.webContents;
                for(const [index,zoom]of [0.8,1,1.5].entries()){
                    contents.setZoomFactor(zoom);
                    await bpm.evaluate(id,'new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
                    steps.push({zoom,...await run('click '+await ref('打开缩放详情'),backend)});
                    assert(await bpm.evaluate(id,'window.zoomTarget')===index+1&&(await state()).writes===0,'zoomed native input hit an unapproved business button');
                }
                contents.setZoomFactor(1);

            }
            if (n === 11) {
                disposition = 'wait';
                const pending = run('click ' + await ref('支付订单'), backend);
                const r = await waitRequest();
                abort.abort();
                steps.push(await pending);
                assert(!authorization.resolve(r.requestId, scope(), { allowed: true, actionDigest: r.actionDigest }), 'cancelled grant survived');
                assert((await state()).writes === 0, 'cancelled payment wrote');
                abort = new AbortController();
                disposition = 'allow';
                request = undefined;
                beforeDispatch = async () => { abort.abort(); };
                steps.push(await run('click ' + await ref('支付订单'), backend));
                assert((await state()).writes === 0, 'native cancellation tombstone failed');
                const expiredRef = await ref('支付订单');
                const expiredFacts = await bpm.inspectBrowserAction(id, ['click', expiredRef]);
                let expiredRejected = false;
                try {
                    await bpm.executeAuthorizedAction(id, ['click', expiredRef], expiredFacts, 'click', [expiredRef], crypto.randomUUID(), Date.now() - 1);
                }
                catch (error) {
                    expiredRejected = String(error).includes('expired');
                }
                assert(expiredRejected && (await state()).writes === 0, 'expired original native lease was re-armed');
            }
            if (n === 12) {
                // POO-378 BAU-01/BAU-02(rule 2): allow-all frees EVERY local action —
                // including dangerous-word targets — with audit reason permission_mode.
                // The standard preamble open already ran cardless under allow-all.
                steps.push(await run('evaluate window.writes++', backend));
                assert(!request && (await state()).writes === 1, 'allow-all evaluate must dispatch cardless');
                assert((await state()).opens === 1 && inputAreaAwaiting === false, 'the preamble open must have dispatched cardless under allow-all');
                steps.push(await run(['fill', await ref('搜索内容'), 'owned-12'].join(' '), backend));
                assert(!request && await bpm.evaluate(id, "document.querySelector('#query').value") === 'owned-12', 'allow-all fill must dispatch cardless');
                steps.push(await run('click ' + await ref('支付订单'), backend));
                assert(!request && (await state()).writes === 2, 'allow-all must also cover a dangerous-word local target');
                const reasons = auditEvents.filter(e => e.result === 'dispatched').slice(-4).map(e => e.reason);
                assert(reasons.length === 4 && reasons.every(r => r === 'permission_mode'), 'allow-all dispatches must audit permission_mode: ' + JSON.stringify(reasons));
            }
            if (n === 13) {
                // POO-378 BAU-02/BAU-06: safe mode asks per turn; 「允许」 covers the
                // rest of the turn; the next turn asks again. The standard preamble
                // open already auto-allowed under safe and wrote the per-turn grant,
                // so the FIRST presented card here comes in a NEW turn.
                generation++;
                users = [{ id: 'human-13a', text: '查看计划模式输入' }];
                request = undefined;
                disposition = 'wait';
                const firstPending = run(['fill', await ref('搜索内容'), 'owned-13'].join(' '), backend);
                const firstCard = await waitRequest();
                assert(firstCard.browserAction.card?.variant === 'local' && firstCard.browserAction.card?.scope === 'turnAndSession', 'clean local card must offer turn+session');
                await captureRenderer('local-card-desktop-zh', 800, 600);
                await captureRenderer('local-card-details-expanded-zh', 800, 600, { expandDetails: true });
                await captureRenderer('local-card-desktop-en', 800, 600, { lang: 'en' });
                // POO-473 review P1: the en card carries the unified chat.permission.* labels.
                assert(await ui.webContents.executeJavaScript('[...document.querySelectorAll("button")].some(b=>b.textContent.trim()==="Allow once")'), 'the en renderer must show the en Allow once button');
                await respondViaRenderer(true, '');
                steps.push(await firstPending);
                assert(await bpm.evaluate(id, "document.querySelector('#query').value") === 'owned-13' && inputAreaAwaiting === false, 'approved local fill must dispatch and clear the input area');
                steps.push(await run(['fill', await ref('搜索内容'), 'again-13'].join(' '), backend));
                assert(request === firstCard, 'the turn grant must cover later local actions of the same turn');
                assert(await bpm.evaluate(id, "document.querySelector('#query').value") === 'again-13', 'the turn-granted fill must dispatch');
                assert(auditEvents.filter(e => e.result === 'dispatched').at(-1)?.reason === 'turn_grant', 'turn-granted dispatch must audit turn_grant');
                generation++;
                users = [{ id: 'human-13b', text: '查看联系人页面' }];
                request = undefined;
                await bpm.navigate(id, origin + '/long-title');
                for (let ready = 0; ready < 150; ready++) {
                    const snap = await bpm.getAccessibilitySnapshot(id).catch(() => null);
                    if (snap?.nodes?.some(n => n.name === '打开联系人详情'))
                        break;
                    await new Promise(r => setTimeout(r, 20));
                }
                const secondPending = run('act 点击「打开联系人详情」', backend);
                const secondCard = await waitRequest();
                assert(secondCard.requestId !== firstCard.requestId, 'a new turn must ask again');
                await captureRenderer('long-fact-collapsed-zh', 800, 600);
                assert(await ui.webContents.executeJavaScript('[...document.querySelectorAll("button")].some(b=>b.textContent.trim()==="展开")'), 'the long title fact must offer the expand control');
                await captureRenderer('long-fact-expanded-zh', 800, 600, { expandFact: true });
                await respondViaRenderer(true, 'local-card-mobile-zh', 390, 844);
                steps.push(await secondPending);
                assert((await state()).opens === 1, 'second-turn approval must dispatch');
            }
            if (n === 14) {
                // POO-378 BAU-07: 「始终允许」 via the production RPC alwaysAllow
                // path writes the session grant; LATER turns stop asking. The
                // preamble's per-turn grant does not survive the generation bump.
                // POO-473 统一四键: the real renderer's 「始终允许」 now ALSO
                // carries options.persistent (forwarded by the fixture route), so
                // the persistent localSite tier is written alongside the session
                // tier and the later cardless dispatch audits forever_grant (the
                // covered precedence order puts the long-lived tier first).
                generation++;
                users = [{ id: 'human-14a', text: '查看始终允许脚本' }];
                request = undefined;
                disposition = 'wait';
                const pending = run('evaluate window.searches++', backend);
                const card = await waitRequest();
                assert(card.browserAction.card?.scope === 'turnAndSession', 'the evaluate card must offer turn+session');
                await respondViaRenderer(true, 'local-card-always-zh', 800, 600, { button: 'always' });
                steps.push(await pending);
                assert((await state()).searches === 1 && inputAreaAwaiting === false, 'always-allow approval must dispatch and clear the input area');
                assert(sessionGrants.has(origin), 'always-allow must write the session grant keyed by the loopback origin');
                assert(websiteStore.hasLocalSiteGrant(scope().accountId, origin), 'always-allow on the four-key card must also write the persistent localSite grant');
                generation++;
                users = [{ id: 'human-14b', text: '查看始终允许第二项' }];
                request = undefined;
                steps.push(await run('evaluate window.searches++', backend));
                assert(request === undefined && (await state()).searches === 2, 'the session grant must cover later turns cardless');
                assert(auditEvents.filter(e => e.result === 'dispatched').at(-1)?.reason === 'forever_grant', 'the four-key 始终允许 coverage must audit the long-lived forever_grant');
            }
            if (n === 15) {
                // POO-378 BAU-09: a dangerous-word local card shows exactly two
                // buttons and is NEVER covered by the turn or session grant.
                disposition = 'wait';
                sessionGrants.add(origin);
                assert((await state()).opens === 1, 'danger details must be open before probing the dangerous target');
                request = undefined;
                const pending = run('click ' + await ref('支付订单'), backend);
                const card = await waitRequest();
                assert(card.browserAction.card?.scope === 'alwaysAsk', 'a dangerous-word local card must be always-ask');
                await captureRenderer('dangerous-card-two-buttons-zh', 800, 600);
                const labels = await ui.webContents.executeJavaScript('[...document.querySelectorAll("button")].map(b=>b.textContent.trim())');
                // POO-473 review P1: the two-key always-ask card carries the unified labels.
                assert(labels.includes('允许一次') && labels.includes('不允许') && !labels.includes('始终允许') && !labels.includes('这次对话都允许'), 'the dangerous card must show exactly 允许一次+不允许: ' + JSON.stringify(labels));
                assert(String(await ui.webContents.executeJavaScript('document.body.textContent')).includes('这类操作每次都会询问'), 'the always-ask note must show');
                await respondViaRenderer(true, '');
                steps.push(await pending);
                assert((await state()).writes === 1, 'allow on the dangerous card must dispatch this occurrence');
                request = undefined;
                const again = run('click ' + await ref('支付订单'), backend);
                const againCard = await waitRequest();
                assert(againCard.requestId !== card.requestId, 'a dangerous-word action must re-confirm on every occurrence despite grants');
                await respondOnHost!(againCard.requestId, false, againCard.actionDigest);
                steps.push(await again);
                assert((await state()).writes === 1 && inputAreaAwaiting === false, 'the denied repeat must not write and must clear the card');
            }
            if (n === 16) {
                // POO-378 BAU-10: a local script failure returns the page error to
                // the assistant, never settles a card, and leaves the input area free.
                // Fresh turn: the preamble's per-turn grant must not cover this.
                generation++;
                users = [{ id: 'human-16a', text: '查看脚本报错' }];
                request = undefined;
                disposition = 'wait';
                const pending = run("evaluate throw new Error('owned page script failure')", backend);
                const card = await waitRequest();
                const settleCountBefore = settleEvents.length;
                await respondOnHost!(card.requestId, true, card.actionDigest);
                const result = await pending;
                steps.push(result);
                assert(result.isError, 'a page script failure must surface as a tool error');
                assert(String(result.output).includes('script_error') && String(result.output).includes('owned page script failure'), 'the tool result must carry the page error verbatim: ' + String(result.output).slice(0, 300));
                assert(settleEvents.length === settleCountBefore, 'a local failure must never settle a card');
                assert(inputAreaAwaiting === false, 'the input area must stay card-free after a local failure');
                assert(auditEvents.filter(e => e.result === 'local_failed').at(-1)?.reason === 'script_error', 'the local failure must audit local_failed/script_error');
                disposition = 'allow';
                steps.push(await run('evaluate 1+1', backend));
                assert(!steps.at(-1)?.isError, 'a local failure must not fence a corrected retry');
            }
            if (n === 17) {
                // POO-378 BAU-11: string-mode evaluate keeps inner quotes verbatim
                // (no tokenizer unwrapping) — the canvas probe evaluates cleanly.
                permissionMode = 'allow-all';
                const result = await run("evaluate JSON.stringify({c:document.querySelector('canvas')?.width})", backend);
                steps.push(result);
                assert(!result.isError, 'string-mode evaluate must keep inner quotes and succeed');
                assert(!String(result.output).includes('BROWSER_PAGE_ERROR') && !String(result.output).includes('script_error'), 'no script error may surface: ' + String(result.output).slice(0, 300));
                assert(String(result.output).includes('{}'), 'the canvas probe must return its result: ' + String(result.output).slice(0, 300));
                assert(auditEvents.filter(e => e.result === 'dispatched').at(-1)?.reason === 'permission_mode', 'the cardless evaluate must audit permission_mode');
            }
            // ------------------------------------------------------------------
            // POO-400: external-page trajectories (cases 19-26). Every case runs
            // on the fake business domain, so the TOP-LEVEL origin is external
            // and the rule-7 confirmation card gates every blocked action.
            // ------------------------------------------------------------------
            if (n === 18) {
                // EXT-05: an external evaluate always pops the card — verb main
                // sentence, site+title facts only, the FULL script in the details,
                // never the page body — and executes once allowed.
                disposition = 'wait';
                const script = 'evaluate (()=>JSON.stringify({title:document.title,panel:!!document.querySelector("#collapse")}))()';
                const pending = run(script, backend);
                const card = await waitRequest();
                const c = card.browserAction.card!;
                // POO-472: 任意脚本 is a RECORDABLE category — the external
                // evaluate card is now the four-key rememberable card (the old
                // renderer still draws it two-key until POO-473).
                assert(c.variant === 'external' && c.scope === 'rememberable', 'the external evaluate must be an external rememberable card');
                assert(c.main.key === 'evaluate', 'the card must use the run-a-script verb sentence');
                assert(c.facts.length >= 1 && c.facts.every(f => f.key === 'site' || f.key === 'title'), 'external evaluate facts must be site+title only: ' + JSON.stringify(c.facts));
                assert(c.command === script, 'the card must carry the full script verbatim');
                await captureRenderer('external-evaluate-zh', 1440, 900);
                await captureRenderer('external-evaluate-en', 1440, 900, { lang: 'en' });
                await captureRenderer('external-evaluate-details-zh', 800, 600, { expandDetails: true });
                const detailsText = String(await ui.webContents.executeJavaScript('document.querySelector("[role=region]")?.textContent ?? ""'));
                assert(detailsText.includes(script), 'the expanded details must show the full script');
                assert(!String(await ui.webContents.executeJavaScript('document.body.textContent')).includes('独立受控对象'), 'the card must not contain the page body');
                await respondViaRenderer(true, '');
                const result = await pending;
                steps.push(result);
                assert(!result.isError, 'the allowed evaluate must execute: ' + String(result.output).slice(0, 200));
                assert(String(result.output).includes('外网脚本'), 'the evaluate result must come back to the assistant');
                assert(auditEvents.filter(e => e.result === 'dispatched').at(-1)?.reason === 'confirmed', 'the card-approved evaluate must audit confirmed');
                steps.push({ card: cardRow(card) });
            }
            if (n === 19) {
                // EXT-06: every key press and a non-whitelisted button click each
                // pop their own card; allowing dispatches each once.
                disposition = 'wait';
                const keyPending = run('key Escape', backend);
                const keyCard = await waitRequest();
                assert(keyCard.browserAction.card?.variant === 'external' && keyCard.browserAction.card?.main.key === 'key', 'Escape must pop an external key card');
                assert((keyCard.browserAction.card!.main as any).value === 'Escape', 'the key card must name Escape');
                await captureRenderer('external-key-zh', 1440, 900);
                await respondViaRenderer(true, '');
                const keyResult = await keyPending;
                steps.push(keyResult);
                assert(!keyResult.isError, 'the allowed Escape must dispatch: ' + String(keyResult.output).slice(0, 200));
                request = undefined;
                const clickPending = run('click ' + await ref('收起产品面板'), backend);
                const clickCard = await waitRequest();
                const cc = clickCard.browserAction.card!;
                assert(cc.variant === 'external' && cc.main.key === 'click', 'the non-whitelisted button must pop an external click card');
                assert((cc.main as any).target === '收起产品面板', 'the click card must name the button text');
                await captureRenderer('external-click-zh', 1440, 900);
                await captureRenderer('external-click-compact-zh', 800, 600);
                await captureRenderer('external-click-en', 1440, 900, { lang: 'en' });
                await respondViaRenderer(true, '');
                const clickResult = await clickPending;
                steps.push(clickResult);
                assert(!clickResult.isError, 'the allowed click must dispatch');
                assert(await bpm.evaluate(id, 'window.collapsed') === 1, 'the allowed external click must collapse the panel once');
                steps.push({ keyCard: cardRow(keyCard), clickCard: cardRow(clickCard) });
            }
            if (n === 20) {
                // EXT-07: denying an external card is final — nothing dispatches,
                // the assistant gets the user-denial text, the input area frees.
                disposition = 'wait';
                const pending = run('click ' + await ref('收起产品面板'), backend);
                const card = await waitRequest();
                await respondViaRenderer(false, 'external-deny-zh', 1440, 900);
                const result = await pending;
                steps.push(result);
                assert(result.isError && String(result.output).includes('The user denied this browser action'), 'the denial must reach the assistant: ' + String(result.output).slice(0, 200));
                assert(await bpm.evaluate(id, 'window.collapsed') === 0, 'a denied external action must not dispatch');
                assert(inputAreaAwaiting === false, 'an answered card must leave the input area');
                assert(auditEvents.filter(e => e.result === 'not_dispatched').length > 0, 'the denial must audit not_dispatched');
                assert(settleEvents.every(e => e.requestId !== card.requestId), 'an explicit denial must stay silent in the flow notices');
                steps.push({ card: cardRow(card) });
            }
            if (n === 21) {
                // POO-477 (spec §1/§2): EXTERNAL pages now FOLLOW the permission
                // mode for everything OUTSIDE the nine blacklist items. Under
                // allow-all the unrecognizable click and the 保存 exempt-ops
                // button dispatch cardless (audit model:other:allow-all); the
                // arbitrary script still asks (blacklist). Back under the
                // default mode (undefined → ask) the same click asks again.
                const allowCardless = async (command: string) => {
                    request = undefined;
                    const r = await run(command, backend);
                    assert(!request, 'allow-all must not ask for a non-blacklist external action: ' + command);
                    return r;
                };
                steps.push(await allowCardless('click ' + await ref('收起产品面板')));
                assert(await bpm.evaluate(id, 'window.collapsed') === 1, 'allow-all external click must dispatch');
                // POO-472 夹具同步：核心的审计理由是 `model:${reasonKey}`（与模型的
                // reasonKey 逐字一致）—— OTHER 完全访问放行为 model:other:allow-all。
                assert(auditEvents.filter(e => e.result === 'dispatched').at(-1)?.reason === 'model:other:allow-all', 'the model-governed dispatch must audit model:other:allow-all');
                steps.push(await allowCardless('click ' + await ref('保存草稿')));
                assert(await bpm.evaluate(id, 'window.saved') === 1, 'the exempt-ops save button must dispatch cardless under allow-all');
                // Blacklist still asks under allow-all: the arbitrary script.
                request = undefined;
                disposition = 'wait';
                const scriptPending = run('evaluate window.writes++', backend);
                const scriptCard = await waitRequest();
                assert(scriptCard.browserAction.card?.variant === 'external' && scriptCard.browserAction.card?.scope === 'rememberable', 'the external script must still ask under allow-all (blacklist 任意脚本, POO-472 四键卡)');
                await captureRenderer('external-two-buttons-zh', 1440, 900);
                const labels = await ui.webContents.executeJavaScript('[...document.querySelectorAll("button")].map(b=>b.textContent.trim())');
                // POO-473 review P1: the rememberable card renders the unified FOUR keys.
                assert(labels.includes('允许一次') && labels.includes('这次对话都允许') && labels.includes('始终允许') && labels.includes('不允许'), 'the rememberable external card must show the unified four keys: ' + JSON.stringify(labels));
                assert(String(await ui.webContents.executeJavaScript('document.body.textContent')).includes('以后都不问这个网站的这类操作'), 'the rememberable scope note must show');
                await captureRenderer('external-two-buttons-en', 1440, 900, { lang: 'en' });
                await respondViaRenderer(true, '');
                const scriptResult = await scriptPending;
                steps.push(scriptResult);
                assert(!scriptResult.isError, 'the allowed script must dispatch');
                // ask-mode contrast: the same unrecognizable click asks again.
                permissionMode = undefined;
                request = undefined;
                disposition = 'wait';
                const askPending = run('click ' + await ref('收起产品面板'), backend);
                const askCard = await waitRequest();
                assert(askCard.browserAction.card?.scope === 'once', 'under the default mode the same click asks through the once card');
                await respondOnHost!(askCard.requestId, false, askCard.actionDigest);
                steps.push(await askPending);
                assert(await bpm.evaluate(id, 'window.collapsed') === 1 && (await state()).writes === 1, 'the denied ask-mode click must not dispatch');
                steps.push({ scriptCard: cardRow(scriptCard), askCard: cardRow(askCard), permissionMode: 'allow-all→undefined' });
            }
            if (n === 22) {
                // EXT-09: with the managed switch off, `act` returns the guidance
                // text without calling the fast models; a direct dispatch still
                // pops the card, so the external page stays operable.
                policySwitch = false;
                const modelsBefore = models.length;
                const actOff = await run('act 点击「收起产品面板」', backend);
                steps.push(actOff);
                assert(String(actOff.output).includes('automatic execution is off'), 'the switch-off act must return the guidance text: ' + String(actOff.output).slice(0, 200));
                assert(models.length === modelsBefore, 'the fast models must not be called while the switch is off');
                assert(!request && await bpm.evaluate(id, 'window.collapsed') === 0, 'the switch-off act must not act and must not pop a card');
                policySwitch = true;
                disposition = 'wait';
                const pending = run('click ' + await ref('收起产品面板'), backend);
                const card = await waitRequest();
                assert(card.browserAction.card?.variant === 'external', 'the direct dispatch must pop the external card');
                await respondViaRenderer(true, '');
                const result = await pending;
                steps.push(result);
                assert(!result.isError && await bpm.evaluate(id, 'window.collapsed') === 1, 'the external page must stay operable through the card');
                steps.push({ actOff: { output: actOff.output.slice(0, 200), modelsDelta: models.length - modelsBefore }, directCard: cardRow(card) });
            }
            if (n === 23) {
                // EXT-10: a 保存-word button without business fields no longer
                // hard-refuses with missing facts — it pops the VERB-sentence card.
                // THIS trajectory's PREAMBLE also pops a forced card (its target
                // 打开外网保存详情 carries the 保存 word) which the loop auto-answers;
                // drop that stale handle so waitRequest waits for THIS card.
                request = undefined;
                disposition = 'wait';
                const pending = run('click ' + await ref('保存草稿'), backend);
                const card = await waitRequest();
                const c = card.browserAction.card!;
                assert(c.variant === 'external', 'the missing-facts card must be external');
                assert(c.main.key === 'click', 'the missing-facts external card must use the verb sentence, not an empty-object business sentence: ' + JSON.stringify(c.main));
                // Forensics follow the business-trajectory pattern: the zh capture
                // rides respondViaRenderer (capture + allow in one call); the en
                // capture runs first while the card is still pending.
                await captureRenderer('external-missing-en', 1440, 900, { lang: 'en' });
                await respondViaRenderer(true, 'external-missing-zh', 1440, 900);
                const result = await pending;
                steps.push(result);
                assert(!String(result.output).includes('consequence unclear'), 'EXT-10: missing business facts must not hard-refuse on an external page');
                assert(!result.isError && await bpm.evaluate(id, 'window.saved') === 1, 'the allowed save-draft click must dispatch');
                steps.push({ card: cardRow(card) });
            }
            if (n === 24) {
                // EXT-11: the card carries ALL full file paths in its details;
                // allowing uploads all three; an out-of-whitelist path is refused
                // as NOT DISPATCHED — never outcome_unverified.
                // POO-404 rule 13 (POO-477): the fixture files live under the OS
                // temp directory — session attachments live there. POO-477 review
                // P2-3 narrowed the temp upload allowance to Polo staging
                // prefixes — the attachment stand-in stages under the chat-transfer
                // prefix where production session attachments live (夹具侧适配).
                const uploadDir = join(tmpdir(), 'polo-ai-transfer-poo400-e2e-upload');
                mkdirSync(uploadDir, { recursive: true });
                const paths = ['数据集-训练.jsonl', '数据集-验证.jsonl', '评测集.xlsx'].map(name => join(uploadDir, name));
                for (const p of paths)
                    writeFileSync(p, 'poo400-upload-fixture');
                try {
                    disposition = 'wait';
                    const attachRef = await ref('附件');
                    const uploadPending = run(['upload', attachRef, ...paths].join(' '), backend);
                    const uploadCard = await waitRequest();
                    const uc = uploadCard.browserAction.card!;
                    assert(uc.variant === 'external' && uc.main.key === 'upload' && (uc.main as any).count === 3, 'the upload card must be external with the plural count-3 sentence: ' + JSON.stringify(uc.main));
                    assert(uc.command === ['upload', attachRef, ...paths].join(' '), 'the card must carry every full path verbatim');
                    await captureRenderer('external-upload-zh', 1440, 900, { expandDetails: true });
                    const detailsText = String(await ui.webContents.executeJavaScript('document.querySelector("[role=region]")?.textContent ?? ""'));
                    for (const p of paths)
                        assert(detailsText.includes(p), 'the details must show the full path: ' + p);
                    await captureRenderer('external-upload-en', 1024, 768, { lang: 'en' });
                    await captureRenderer('external-upload-compact-zh', 800, 600);
                    await respondViaRenderer(true, '');
                    const uploadResult = await uploadPending;
                    steps.push(uploadResult);
                    assert(!uploadResult.isError, 'the allowed upload must dispatch: ' + String(uploadResult.output).slice(0, 200));
                    const uploaded = await bpm.evaluate(id, 'Array.from(document.querySelector("#attach").files).map(f=>f.name)');
                    assert(uploaded.length === 3 && uploaded[0] === '数据集-训练.jsonl' && uploaded[2] === '评测集.xlsx', 'the page input must hold all three uploaded files: ' + JSON.stringify(uploaded));
                    // Out-of-whitelist path: rule 6 still asks first; the allow then
                    // fails BEFORE dispatch and the verdict is not-dispatched (R5).
                    request = undefined;
                    // Scope the audit assertions to THIS action: the global stream
                    // intentionally carries outcome_unverified from legacy
                    // trajectories (lost-ack coverage), so a global scan is moot.
                    const refusedAuditStart = auditEvents.length;
                    const outside = '/opt/poo400-outside/nope.txt';
                    const outsidePending = run(['upload', attachRef, outside].join(' '), backend);
                    const outsideCard = await waitRequest();
                    assert(outsideCard.browserAction.card?.main.key === 'upload', 'the out-of-whitelist upload must still ask through the card');
                    await respondOnHost!(outsideCard.requestId, true, outsideCard.actionDigest);
                    const outsideResult = await outsidePending;
                    steps.push(outsideResult);
                    assert(outsideResult.isError && String(outsideResult.output).includes('[BROWSER_PRE_DISPATCH]') && String(outsideResult.output).includes('outside allowed directories'), 'the refused path must surface as not-dispatched: ' + String(outsideResult.output).slice(0, 240));
                    assert(await bpm.evaluate(id, 'document.querySelector("#attach").files.length') === 3, 'the refused upload must not touch the input');
                    const refusedAudit = auditEvents.slice(refusedAuditStart);
                    assert(refusedAudit.every(e => e.result !== 'outcome_unverified'), 'a refused path must never audit outcome_unverified: ' + JSON.stringify(refusedAudit.map(e => [e.result, e.reason])));
                    assert(refusedAudit.filter(e => e.result === 'not_dispatched').at(-1)?.reason === 'denied_cancelled_or_invalidated', 'the refused upload must audit not_dispatched');
                    const refusedSettle = settleEvents.filter(e => e.requestId === outsideCard.requestId).at(-1);
                    assert(refusedSettle?.reason === 'native_refused', 'the refused upload must settle as native_refused');
                    steps.push({ uploadCard: cardRow(uploadCard), outsideCard: cardRow(outsideCard), refusedSettle });
                }
                finally {
                    rmSync(uploadDir, { recursive: true, force: true });
                }
            }
            if (n === 25) {
                // EXT-01/03/04 e2e side evidence: an agreed ordinary act executes
                // cardless with the two_model_agreement audit and exactly two fast
                // -model calls; an agreed dangerous target and an agreed
                // navigation force the card; disagreement acts nothing and the
                // direct retry still asks.
                disposition = 'allow';
                const modelsBefore = models.length;
                const agreeAct = await run('act 点击「展开联系信息」', backend);
                steps.push(agreeAct);
                assert(!agreeAct.isError && await bpm.evaluate(id, 'window.expanded') === 1, 'the agreed ordinary act must execute');
                assert(models.length - modelsBefore === 2, 'both fast models must be called exactly once: ' + JSON.stringify(models.length - modelsBefore));
                assert(!request, 'the agreed ordinary act must not pop a card');
                assert(auditEvents.filter(e => e.result === 'dispatched').at(-1)?.reason === 'two_model_agreement', 'the agreement dispatch must audit two_model_agreement');
                // EXT-03 leg 1: agreed but the target carries a dangerous word.
                disposition = 'wait';
                const dangerousPending = run('act 点击「保存草稿」', backend);
                const dangerousCard = await waitRequest();
                assert(dangerousCard.browserAction.card?.variant === 'external' && dangerousCard.browserAction.card?.main.key === 'click', 'the agreed dangerous target must force the card');
                await captureRenderer('agreement-dangerous-zh', 1440, 900);
                await respondViaRenderer(true, '');
                const dangerousResult = await dangerousPending;
                steps.push(dangerousResult);
                assert(!dangerousResult.isError && await bpm.evaluate(id, 'window.saved') === 1, 'allowing the forced card must dispatch once');
                // EXT-04: disagreement executes nothing and leaves no card. Clear
                // the ANSWERED dangerous-leg card first — `request` holds the last
                // confirmation and the assertion below means "no NEW card".
                request = undefined;
                modelMode = 'disagree';
                const disagreeResult = await run('act 点击「收起产品面板」', backend);
                steps.push(disagreeResult);
                assert(String(disagreeResult.output).includes('No two-model agreement') && String(disagreeResult.output).includes('Paths:'), 'the disagreement text must carry the per-path lines: ' + String(disagreeResult.output).slice(0, 240));
                assert(!request && await bpm.evaluate(id, 'window.collapsed') === 0, 'disagreement must not act and must not pop a card');
                modelMode = 'agree';
                // …but the direct dispatch of the same command still asks.
                disposition = 'wait';
                const retryPending = run('click ' + await ref('收起产品面板'), backend);
                const retryCard = await waitRequest();
                await respondViaRenderer(true, '');
                const retryResult = await retryPending;
                steps.push(retryResult);
                assert(!retryResult.isError && await bpm.evaluate(id, 'window.collapsed') === 1, 'the post-disagreement direct dispatch must go through the card');
                // EXT-03 leg 2: an agreed NAVIGATION forces the card too (the fake
                // models answer via forcedCommand — navigation cannot be grounded
                // from the step text).
                request = undefined;
                forcedCommand = 'navigate ' + businessOrigin + '/case/9';
                const navPending = run('act 前往订单页', backend);
                const navCard = await waitRequest();
                const nc = navCard.browserAction.card!;
                assert(nc.variant === 'external' && nc.main.key === 'navigate', 'the agreed navigation must force the navigate card');
                assert(nc.command === forcedCommand, 'the navigate card must carry the destination verbatim');
                await captureRenderer('agreement-navigation-zh', 1440, 900);
                await respondOnHost!(navCard.requestId, true, navCard.actionDigest);
                const navResult = await navPending;
                steps.push(navResult);
                // EXT-03's "allow executes it": the committed destination is the
                // proof. A same-origin load can still surface as outcome-unverified
                // in the tool result when a post-load read races the document swap
                // — that ack loss is recorded, never treated as a hard failure.
                for (let settle = 0; settle < 50; settle++) {
                    if (String(await bpm.evaluate(id, 'location.href')) === businessOrigin + '/case/9') break;
                    await new Promise(r => setTimeout(r, 20));
                }
                assert(String(await bpm.evaluate(id, 'location.href')) === businessOrigin + '/case/9', 'the allowed navigation must land on the destination');
                if (navResult.isError)
                    assert(String(navResult.output).includes('outcome is unverified'), 'an allowed navigation may only lose its ack, never hard-fail: ' + String(navResult.output).slice(0, 200));
                forcedCommand = null;
                steps.push({ agreeCardless: { modelsDelta: models.length - modelsBefore, lastDispatchReason: auditEvents.filter(e => e.result === 'dispatched').at(-1)?.reason ?? null }, dangerousCard: cardRow(dangerousCard), navCard: cardRow(navCard), disagree: { output: disagreeResult.output.slice(0, 200), popped: !!request } });
            }
            if (n === 26) {
                // POO-400 OBS-01a/DEFECT-02: a button-type <input> shows its
                // value as the label. The external click card must NAME it
                // (never the positional sentence) and the authorized dispatch
                // must pass the landing recheck (UA-shadow hits now resolve to
                // the host input).
                disposition = 'wait';
                const pending = run('click ' + await ref('保存设置'), backend);
                const card = await waitRequest();
                const c = card.browserAction.card!;
                assert(c.variant === 'external' && c.main.key === 'click', 'the input click must pop the external click card: ' + JSON.stringify(c.main));
                assert((c.main as any).target === '保存设置', 'the click card must name the input value, not a position: ' + JSON.stringify(c.main));
                await captureRenderer('external-input-value-en', 1440, 900, { lang: 'en' });
                await respondViaRenderer(true, 'external-input-value-zh', 1440, 900);
                const result = await pending;
                steps.push(result);
                assert(!result.isError, 'the allowed input click must dispatch: ' + String(result.output).slice(0, 200));
                assert(await bpm.evaluate(id, 'window.inputSaved') === 1, 'the allowed external input click must execute once');
                assert(auditEvents.filter(e => e.result === 'dispatched').at(-1)?.reason === 'confirmed', 'the card-approved input click must audit confirmed');
                steps.push({ card: cardRow(card) });
            }
            if (n === 27) {
                // POO-400: a clean-text button input rides the agreement
                // cardless — this pins BOTH the agreement auto-execution for
                // <input> targets AND the landing recheck accepting input hits
                // (OBS-01a); the old bug refused the dispatch after agreement.
                disposition = 'allow';
                const modelsBefore = models.length;
                const agreeAct = await run('act 点击「查看记录」', backend);
                steps.push(agreeAct);
                assert(!agreeAct.isError && await bpm.evaluate(id, 'window.inputOpened') === 1, 'the agreed clean input act must execute');
                assert(models.length - modelsBefore === 2, 'both fast models must be called exactly once: ' + JSON.stringify(models.length - modelsBefore));
                assert(!request, 'the agreed clean input act must not pop a card');
                assert(auditEvents.filter(e => e.result === 'dispatched').at(-1)?.reason === 'two_model_agreement', 'the agreement dispatch must audit two_model_agreement');
            }
            if (n === 28) {
                // POO-400 DEFECT-02: the agreed act on the save-labelled input
                // must NOT auto-execute — the dangerous word rides
                // display.targetLabel now — and the forced external card must
                // name 保存设置; allowing it dispatches exactly once.
                disposition = 'wait';
                const pending = run('act 点击「保存设置」', backend);
                const card = await waitRequest();
                const c = card.browserAction.card!;
                assert(c.variant === 'external' && c.main.key === 'click' && (c.main as any).target === '保存设置', 'the agreed save input must force the external card naming 保存设置: ' + JSON.stringify(c.main));
                assert(await bpm.evaluate(id, 'window.inputSaved') === 0, 'the agreed save input must not dispatch before approval');
                await captureRenderer('agreement-input-save-zh', 1440, 900);
                await respondViaRenderer(true, '');
                const result = await pending;
                steps.push(result);
                assert(!result.isError && await bpm.evaluate(id, 'window.inputSaved') === 1, 'allowing the forced card must dispatch once');
                steps.push({ card: cardRow(card) });
            }
            // ------------------------------------------------------------------
            // POO-477: the nine blacklist external trajectories (spec §1). All
            // run under allow-all on the fake business domain: only the nine
            // items ask, everything else dispatches cardless; the first six
            // re-ask EVERY time (no remembering semantics), the recordable
            // three (script/outbound/upload) stop asking once the site category
            // is remembered through the REAL store + real response routing
            // (POO-472).
            // ------------------------------------------------------------------
            if (n === 29) {
                // blacklist-①: 任意脚本 — POO-472 真流程：首卡（四键
                // rememberable）回应「这次对话都允许」（真 RPC 路由写会话级授权）
                // → 本会话免问（audit model:grant:session）；再回应「始终允许」
                // （真 RPC 路由写持久库）→ 新 store 实例（重启模拟）读同一文件
                // 仍免问（audit model:grant:forever）。
                request = undefined;
                disposition = 'wait';
                const firstPending = run('evaluate window.writes++', backend);
                const firstCard = await waitRequest();
                assert(firstCard.browserAction.card?.variant === 'external' && firstCard.browserAction.card?.scope === 'rememberable', 'the first script card must be the four-key rememberable card');
                const confirmed = auditEvents.filter(e => e.result === 'confirmation_requested').at(-1)!;
                assert(confirmed.reasonKey === 'blacklist:script' && confirmed.blacklistItem === 'script', 'the script card must audit blacklist:script: ' + JSON.stringify(confirmed));
                assert(await respondOnHost!(firstCard.requestId, true, firstCard.actionDigest, true) === true, 'the 这次对话都允许 response must pass both gates');
                const firstResult = await firstPending;
                steps.push(firstResult);
                assert(!firstResult.isError && (await state()).writes === 1, 'the session-allowed script must dispatch once');
                assert(websiteSessionGrants.has(sid, scope().accountId, businessOrigin, 'script'), 'the session response must write the session grant');
                assert(!websiteStore.hasWebsiteGrant(scope().accountId, businessOrigin, 'script'), 'the session response must not touch the persistent store');
                request = undefined;
                const second = await run('evaluate window.writes++', backend);
                steps.push(second);
                assert(!request && (await state()).writes === 2, 'the remembered script must dispatch cardless');
                assert(auditEvents.filter(e => e.result === 'dispatched').at(-1)?.reason === 'model:grant:session', 'the remembered dispatch must audit model:grant:session');
                // 「始终允许」：清掉会话级（布置）让卡重现，persistent 回应写真库。
                websiteSessionGrants.clear(sid);
                request = undefined;
                const third = run('evaluate window.writes++', backend);
                const thirdCard = await waitRequest();
                assert(thirdCard.browserAction.card?.scope === 'rememberable', 'the re-asked script card must offer remember again');
                assert(await respondOnHost!(thirdCard.requestId, true, thirdCard.actionDigest, true, sid, true) === true, 'the 始终允许 response must pass both gates');
                const thirdResult = await third;
                steps.push(thirdResult);
                assert(!thirdResult.isError && (await state()).writes === 3, 'the forever-allowed script must dispatch once');
                assert(websiteStore.hasWebsiteGrant(scope().accountId, businessOrigin, 'script'), 'the persistent response must write the store grant');
                // 重启模拟：全新 store 实例读同一文件 —— forever 真的落盘。
                const restartedStore = createRememberedGrantsStore({ filePath: grantFile });
                assert(restartedStore.hasWebsiteGrant(scope().accountId, businessOrigin, 'script'), 'the forever grant must survive an app restart');
                request = undefined;
                const fourth = await run('evaluate window.writes++', backend);
                steps.push(fourth);
                assert(!request && (await state()).writes === 4, 'the forever grant must keep the script cardless after the restart');
                assert(auditEvents.filter(e => e.result === 'dispatched').at(-1)?.reason === 'model:grant:forever', 'the forever dispatch must audit model:grant:forever');
                steps.push({ firstCard: cardRow(firstCard) });
            }
            if (n === 30) {
                // blacklist-②: 发消息词按钮（发布/评论 + 本轨迹专有的转发文章 —
                // the model path; the 发送-word form buttons keep the business
                // path from cases 7/8). POO-472 拒绝恒压互作用（全真路由）：
                // ①转发文章首卡拒绝（不执行，回合拒绝清单记下该命令）；②发布评论
                // 出可记卡，「这次对话都允许」经真 RPC 写入会话级 outbound 授权；
                // ③同回合再点转发文章：记住的授权在场，但本回合明确拒绝 > 记住
                // 的授权 → 仍出两键卡，其上伪造「这次对话都允许」被两道闸拒收
                // （GRANT-02，卡不消费）；④新回合（拒绝清单随回合清空）记住的
                // 授权放行，无卡（audit model:grant:session）。
                request = undefined;
                disposition = 'wait';
                const repostRef = await ref('转发文章');
                const pending = run('click ' + repostRef, backend);
                const card = await waitRequest();
                assert(card.browserAction.card?.variant === 'external' && card.browserAction.card?.main.key === 'click' && card.browserAction.card?.scope === 'rememberable', 'the outbound button must pop the rememberable click card');
                const confirmed = auditEvents.filter(e => e.result === 'confirmation_requested').at(-1)!;
                assert(confirmed.reasonKey === 'blacklist:outbound' && confirmed.matchedWord === '转发', 'the audit must name the outbound hit word: ' + JSON.stringify(confirmed));
                assert(await respondOnHost!(card.requestId, false, card.actionDigest) === true, 'the denial must be accepted');
                steps.push(await pending);
                assert((await state()).writes === 0, 'the denied outbound click must not write');
                // 发布评论：rememberable 卡 + 真路由的「这次对话都允许」。
                request = undefined;
                const grantPending = run('click ' + await ref('发布评论'), backend);
                const grantCard = await waitRequest();
                assert(grantCard.requestId !== card.requestId, 'the un-denied outbound action must ask on its own');
                assert(await respondOnHost!(grantCard.requestId, true, grantCard.actionDigest, true) === true, 'the session response must pass both gates');
                const grantResult = await grantPending;
                steps.push(grantResult);
                assert(!grantResult.isError && (await state()).writes === 1, 'the session-allowed outbound click must dispatch once');
                assert(websiteSessionGrants.has(sid, scope().accountId, businessOrigin, 'outbound'), 'the session response must write the outbound session grant');
                // 拒绝恒压：记住的授权在场，被拒绝过的转发文章同回合仍出两键卡。
                request = undefined;
                const again = run('click ' + repostRef, backend);
                const againCard = await waitRequest();
                assert(againCard.requestId !== card.requestId, 'the denied command must re-ask despite the remembered grant');
                assert(againCard.browserAction.card?.scope === 'once', 'the remembered-but-denied card must be the two-key once card');
                assert(await respondOnHost!(againCard.requestId, true, againCard.actionDigest, true) === false, 'the forged session response on a two-key card must be rejected');
                assert(await respondOnHost!(againCard.requestId, true, againCard.actionDigest, true, sid, true) === false, 'the forged persistent response on a two-key card must be rejected');
                assert(host.pendingPermissionRequests.has(againCard.requestId), 'the refused responses must not consume the card');
                assert(await respondOnHost!(againCard.requestId, true, againCard.actionDigest) === true, 'the plain allow must still work');
                steps.push(await again);
                assert((await state()).writes === 2, 'the once-allowed denied command must dispatch exactly once');
                // 新回合（generation bump → 回合拒绝清单清空）：记住的授权放行。
                generation++;
                users = [{ id: 'human-outbound-newturn', text: '查看发布' }];
                request = undefined;
                const later = await run('click ' + repostRef, backend);
                steps.push(later);
                assert(!request && (await state()).writes === 3, 'the remembered outbound click must dispatch cardless in a new turn');
                assert(auditEvents.filter(e => e.result === 'dispatched').at(-1)?.reason === 'model:grant:session', 'the remembered outbound dispatch must audit model:grant:session');
                steps.push({ card: cardRow(card), grantCard: cardRow(grantCard), againCard: cardRow(againCard) });
            }
            if (n === 31) {
                // blacklist-③: 上传 — POO-404 rule 13 lets the attachment live
                // under the OS temp directory; upload 可记：首卡「这次对话都允许」
                // （真 RPC 路由）→ 同会话第二次无卡。
                // POO-477 review P2-3：temp 上传白名单收窄到 Polo 暂存前缀 —— 会话附件
                // 替身放到聊天转送暂存前缀下（夹具侧适配，见 case-25 注释）。
                const uploadDir = join(tmpdir(), 'polo-ai-transfer-poo472-blacklist-upload');
                mkdirSync(uploadDir, { recursive: true });
                const attachment = join(uploadDir, '会话附件.txt');
                writeFileSync(attachment, 'poo477-upload');
                try {
                    request = undefined;
                    disposition = 'wait';
                    const attachRef = await ref('附件');
                    const pending = run(['upload', attachRef, attachment].join(' '), backend);
                    const card = await waitRequest();
                    assert(card.browserAction.card?.variant === 'external' && card.browserAction.card?.main.key === 'upload' && card.browserAction.card?.scope === 'rememberable', 'the upload must ask through the rememberable card');
                    assert(await respondOnHost!(card.requestId, true, card.actionDigest, true) === true, 'the upload session response must pass both gates');
                    const result = await pending;
                    steps.push(result);
                    assert(!result.isError, 'the tmpdir upload must dispatch (POO-404 rule 13): ' + String(result.output).slice(0, 240));
                    const uploaded = await bpm.evaluate(id, 'Array.from(document.querySelector("#attach").files).map(f=>f.name)') as string[];
                    assert(uploaded.length === 1 && uploaded[0] === '会话附件.txt', 'the temp attachment must reach the page input: ' + JSON.stringify(uploaded));
                    assert(websiteSessionGrants.has(sid, scope().accountId, businessOrigin, 'upload'), 'the upload session response must write the session grant');
                    request = undefined;
                    const second = await run(['upload', attachRef, attachment].join(' '), backend);
                    steps.push(second);
                    assert(!request && !second.isError, 'the remembered upload must dispatch cardless: ' + String(second.output).slice(0, 200));
                    assert(auditEvents.filter(e => e.result === 'dispatched').at(-1)?.reason === 'model:grant:session', 'the remembered upload must audit model:grant:session');
                    steps.push({ card: cardRow(card) });
                } finally { rmSync(uploadDir, { recursive: true, force: true }); }
            }
            if (n === 32) {
                // blacklist-④: 支付词按钮（立即充值 — funds via the MODEL path;
                // the 支付订单 form button keeps the business path). 资金每次问、
                // 不可记：任何记住的授权都盖不过（前六项 grant 盖不过）。
                request = undefined;
                disposition = 'wait';
                const pending = run('click ' + await ref('立即充值'), backend);
                const card = await waitRequest();
                assert(card.browserAction.card?.variant === 'external' && card.browserAction.card?.scope === 'once', 'the funds card must be the two-key once card (前六项无记住档位)');
                const confirmed = auditEvents.filter(e => e.result === 'confirmation_requested').at(-1)!;
                assert(confirmed.reasonKey === 'blacklist:funds' && confirmed.blacklistItem === 'funds' && confirmed.matchedWord === '充值', 'the audit must name the funds hit: ' + JSON.stringify(confirmed));
                await respondOnHost!(card.requestId, false, card.actionDigest);
                steps.push(await pending);
                assert((await state()).writes === 0, 'the denied funds click must not write');
                // 布置：同站 outbound 会话级记住（与 30 的真路由同状态），资金卡
                // 必须照常出现 —— 前六项任何记住的授权都盖不过。
                websiteSessionGrants.add(sid, scope().accountId, businessOrigin, 'outbound');
                websiteStore.addWebsiteGrant(scope().accountId, businessOrigin, 'outbound');
                request = undefined;
                const again = run('click ' + await ref('立即充值'), backend);
                const againCard = await waitRequest();
                assert(againCard.requestId !== card.requestId, 'funds re-asks despite a remembered grant (前六项 grant 盖不过)');
                await respondOnHost!(againCard.requestId, false, againCard.actionDigest);
                steps.push(await again);
                assert((await state()).writes === 0, 'the second denied funds click must not write');
                steps.push({ card: cardRow(card), againCard: cardRow(againCard) });
            }
            if (n === 33) {
                // blacklist-⑤: 删除词按钮（清空购物车 — destructive via the MODEL
                // path; the 删除对象 form button keeps the business path). 每次问。
                request = undefined;
                disposition = 'wait';
                const pending = run('click ' + await ref('清空购物车'), backend);
                const card = await waitRequest();
                assert(card.browserAction.card?.variant === 'external', 'the destructive button must ask');
                const confirmed = auditEvents.filter(e => e.result === 'confirmation_requested').at(-1)!;
                assert(confirmed.reasonKey === 'blacklist:destructive' && confirmed.matchedWord === '清空', 'the audit must name the destructive hit: ' + JSON.stringify(confirmed));
                await respondOnHost!(card.requestId, false, card.actionDigest);
                steps.push(await pending);
                assert((await state()).writes === 0, 'the denied destructive click must not write');
                steps.push({ card: cardRow(card) });
            }
            if (n === 34) {
                // blacklist-⑥: 凭证栏 fill — the password field (display
                // credential clue) asks in EVERY mode; the clue never enters the
                // digest or the card.
                request = undefined;
                disposition = 'wait';
                const pending = run(['fill', await ref('登录密码'), 'owned-secret'].join(' '), backend);
                const card = await waitRequest();
                assert(card.browserAction.card?.variant === 'external', 'the credential fill must ask');
                const confirmed = auditEvents.filter(e => e.result === 'confirmation_requested').at(-1)!;
                assert(confirmed.reasonKey === 'blacklist:credential' && confirmed.blacklistItem === 'credential', 'the audit must name the credential item: ' + JSON.stringify(confirmed));
                await respondOnHost!(card.requestId, false, card.actionDigest);
                steps.push(await pending);
                assert(await bpm.evaluate(id, 'document.querySelector("#password").value') === '', 'the denied credential fill must leave the field empty');
                steps.push({ card: cardRow(card) });
            }
            if (n === 35) {
                // blacklist-⑦: navigate /pay — the funds-word DESTINATION asks
                // (dangerousUrl, 带钱字样的网址); allowing it lands.
                request = undefined;
                disposition = 'wait';
                const pending = run('navigate ' + businessOrigin + '/pay', backend);
                const card = await waitRequest();
                assert(card.browserAction.card?.variant === 'external' && card.browserAction.card?.main.key === 'navigate', 'the funds destination must pop the navigate card');
                const confirmed = auditEvents.filter(e => e.result === 'confirmation_requested').at(-1)!;
                assert(confirmed.reasonKey === 'blacklist:dangerousUrl' && confirmed.matchedList === 'funds', 'the audit must name the dangerousUrl hit: ' + JSON.stringify(confirmed));
                await respondOnHost!(card.requestId, true, card.actionDigest);
                const result = await pending;
                steps.push(result);
                for (let settle = 0; settle < 50; settle++) {
                    if (String(await bpm.evaluate(id, 'location.href')) === businessOrigin + '/pay') break;
                    await new Promise(r => setTimeout(r, 20));
                }
                assert(String(await bpm.evaluate(id, 'location.href')) === businessOrigin + '/pay', 'the allowed navigation must land on /pay');
                steps.push({ card: cardRow(card) });
            }
            if (n === 36) {
                // blacklist-⑧: navigate /compose — a writing destination is NOT
                // a blacklist item (第二轮裁决：网址项只覆盖资金/删除词); under
                // allow-all it NEVER asks and lands.
                request = undefined;
                disposition = 'allow';
                const result = await run('navigate ' + businessOrigin + '/compose', backend);
                steps.push(result);
                assert(!request, 'the /compose navigation must not ask (browsing)');
                assert(auditEvents.filter(e => e.result === 'dispatched').at(-1)?.reason === 'model:browse', 'the browsing navigation must audit model:browse');
                for (let settle = 0; settle < 50; settle++) {
                    if (String(await bpm.evaluate(id, 'location.href')) === businessOrigin + '/compose') break;
                    await new Promise(r => setTimeout(r, 20));
                }
                assert(String(await bpm.evaluate(id, 'location.href')) === businessOrigin + '/compose', 'the compose navigation must land');
            }
            if (n === 37) {
                // blacklist-⑨: 拖拽 — an unrecognizable action: allow-all
                // dispatches cardless (model:other:allow-all), the default mode
                // asks through the once card and a denial keeps it inert.
                request = undefined;
                disposition = 'allow';
                const allowed = await run('drag 120 120 260 260', backend);
                steps.push(allowed);
                assert(!request && !allowed.isError, 'allow-all drag must dispatch cardless: ' + String(allowed.output).slice(0, 200));
                // POO-472 夹具同步：审计理由 model:${reasonKey} —— OTHER 完全访问放行为
                // model:other:allow-all（与共享 wiring 用例一致）。
                assert(auditEvents.filter(e => e.result === 'dispatched').at(-1)?.reason === 'model:other:allow-all', 'the drag must audit model:other:allow-all');
                permissionMode = undefined;
                request = undefined;
                disposition = 'wait';
                const askPending = run('drag 120 120 260 260', backend);
                const askCard = await waitRequest();
                assert(askCard.browserAction.card?.variant === 'external', 'the default-mode drag must ask');
                await respondOnHost!(askCard.requestId, false, askCard.actionDigest);
                steps.push(await askPending);
                steps.push({ allowed: cardRow(undefined), askCard: cardRow(askCard), permissionMode: 'allow-all→undefined' });
            }
            if (n === 38) {
                // POO-478 (AUTHZ-READ-01/02/03): the read-only `read` command —
                // whole page and one element return the matching visible text,
                // the page fingerprint is untouched, NEITHER the default ask
                // mode NOR allow-all pops a card, and a super-long page
                // truncates at the shared 6000-char cap with a note. The
                // external page is on purpose: reading must stay cardless
                // exactly where scripts and clicks ask.
                permissionMode = undefined;
                request = undefined;
                const fingerprint = () => bpm.evaluate(id, 'JSON.stringify({opens:window.opens,searches:window.searches,writes:window.writes,pages:window.pages,hash:location.href})');
                const before = await fingerprint();
                // 询问档：整页 read 不出卡。
                const pageRead = await run('read', backend);
                steps.push({ command: 'read whole page', ...pageRead, output: String(pageRead.output).slice(0, 300) });
                assert(!pageRead.isError, 'the whole-page read must succeed: ' + String(pageRead.output).slice(0, 240));
                assert(!request, 'the whole-page read must not pop a card in the ask mode');
                assert(String(pageRead.output).includes('独立受控对象 case-39'), 'the page read must return the visible page text: ' + String(pageRead.output).slice(0, 240));
                // 询问档：read @eN 不出卡（字符串与数组两种写法同义）。
                const detailRef = await ref('打开读取详情');
                const elementRead = await run('read ' + detailRef, backend);
                steps.push({ command: 'read element', ...elementRead, output: String(elementRead.output).slice(0, 200) });
                assert(!elementRead.isError && !request, 'the element read must succeed cardless');
                assert(String(elementRead.output).includes('Read element ' + detailRef) && String(elementRead.output).includes('打开读取详情'), 'the element read must return the element text: ' + String(elementRead.output).slice(0, 240));
                const arrayRead = await run(['read', detailRef], backend);
                steps.push({ command: ['read', detailRef], ...arrayRead, output: String(arrayRead.output).slice(0, 200) });
                assert(!arrayRead.isError && !request, 'the array-mode read must behave like the string form');
                assert(String(arrayRead.output).includes('打开读取详情'), 'the array-mode read must return the element text');
                // 页面无变化：读取前后指纹一致。
                assert((await fingerprint()) === before, 'reading must not change the page');
                // 完全访问：同样不出卡，且完全绕过授权/审计流（无任何事件）。
                const auditsBefore = auditEvents.length;
                permissionMode = 'allow-all';
                const allowRead = await run('read', backend);
                steps.push({ command: 'read under allow-all', ...allowRead, output: String(allowRead.output).slice(0, 200) });
                assert(!allowRead.isError && !request, 'the allow-all read must be cardless');
                assert(auditEvents.length === auditsBefore, 'reading must not touch the authorization/audit stream: ' + JSON.stringify(auditEvents.slice(auditsBefore).map(e => [e.result, e.reason])));
                // 超长页：按上限截断并附提示（AUTHZ-READ-03），全程无卡。
                await bpm.navigate(id, businessOrigin + '/read-long');
                for (let ready = 0; ready < 150; ready++) {
                    const length = await bpm.evaluate(id, 'document.body.innerText.length').catch(() => 0);
                    if (Number(length) > 6000) break;
                    await new Promise(r => setTimeout(r, 20));
                }
                const longRead = await run('read', backend);
                steps.push({ command: 'read long page', ...longRead, output: String(longRead.output).slice(0, 200) });
                assert(!longRead.isError && !request, 'the long-page read must succeed cardless');
                assert(String(longRead.output).includes('truncated at 6000 of'), 'the super-long page must truncate at the cap with the note: ' + String(longRead.output).slice(-200));
                assert(String(longRead.output).includes('read @eN'), 'the truncation note must point at the element read');
                steps.push({ pageRead: cardRow(undefined), mode: 'undefined→allow-all', longPage: 'truncated' });
            }
            // ------------------------------------------------------------------
            // POO-473 review P1: two FOUR-KEY trajectories driven entirely
            // through the REAL renderer card (every allow is a real click on
            // the production component, routed through the production RPC
            // gates), covering both unified cards end to end.
            // ------------------------------------------------------------------
            if (n === 39) {
                // 可记卡（发消息词，blacklist outbound）：四键卡 → 真渲染器点
                // 「这次对话都允许」→ 会话级落位、本会话免问 → 真渲染器点
                // 「始终允许」（options.persistent 经 /permission/respond 转发）
                // → 长期档落库 → 全新 store 实例读同一文件仍记得 → 新实例免问。
                permissionMode = undefined;
                request = undefined;
                disposition = 'wait';
                const firstPending = run('click ' + await ref('发布评论'), backend);
                const firstCard = await waitRequest();
                assert(firstCard.browserAction.card?.variant === 'external' && firstCard.browserAction.card?.scope === 'rememberable', 'the outbound button must pop the four-key rememberable card: ' + JSON.stringify(cardRow(firstCard)));
                await captureRenderer('rememberable-four-keys-zh', 1440, 900);
                const zhLabels = await ui.webContents.executeJavaScript('[...document.querySelectorAll("button")].map(b=>b.textContent.trim())');
                assert(zhLabels.includes('允许一次') && zhLabels.includes('这次对话都允许') && zhLabels.includes('始终允许') && zhLabels.includes('不允许'), 'the rememberable card must render the unified four keys: ' + JSON.stringify(zhLabels));
                await captureRenderer('rememberable-four-keys-en', 1440, 900, { lang: 'en' });
                const enLabels = await ui.webContents.executeJavaScript('[...document.querySelectorAll("button")].map(b=>b.textContent.trim())');
                assert(enLabels.includes('Allow once') && enLabels.includes('Allow for this chat') && enLabels.includes('Always Allow') && enLabels.includes("Don't allow"), 'the en rememberable card must render the four en labels: ' + JSON.stringify(enLabels));
                // 真渲染器点「这次对话都允许」：真 RPC 闸写会话级授权。
                await respondViaRenderer(true, '', 1440, 900, { button: 'session' });
                const firstResult = await firstPending;
                steps.push(firstResult);
                assert(!firstResult.isError && (await state()).writes === 1 && inputAreaAwaiting === false, 'the renderer session answer must dispatch once and clear the card: ' + String(firstResult.output).slice(0, 200));
                assert(websiteSessionGrants.has(sid, scope().accountId, businessOrigin, 'outbound'), 'the renderer session answer must write the outbound session grant');
                assert(!websiteStore.hasWebsiteGrant(scope().accountId, businessOrigin, 'outbound'), 'the session answer must not touch the persistent store');
                // 本会话免问：记住的会话级授权放行，audit model:grant:session。
                request = undefined;
                const second = await run('click ' + await ref('发布评论'), backend);
                steps.push(second);
                assert(!request && (await state()).writes === 2, 'the remembered outbound click must dispatch cardless');
                assert(auditEvents.filter(e => e.result === 'dispatched').at(-1)?.reason === 'model:grant:session', 'the remembered dispatch must audit model:grant:session');
                // 清会话级让卡重现，真渲染器点「始终允许」：persistent 经真路由写长期档。
                websiteSessionGrants.clear(sid);
                request = undefined;
                const thirdPending = run('click ' + await ref('发布评论'), backend);
                const thirdCard = await waitRequest();
                assert(thirdCard.browserAction.card?.scope === 'rememberable', 'the re-asked outbound card must offer remember again');
                await respondViaRenderer(true, 'rememberable-four-keys-always-zh', 1440, 900, { button: 'always' });
                const thirdResult = await thirdPending;
                steps.push(thirdResult);
                assert(!thirdResult.isError && (await state()).writes === 3, 'the forever-allowed outbound click must dispatch once');
                assert(websiteStore.hasWebsiteGrant(scope().accountId, businessOrigin, 'outbound'), 'the renderer forever answer must write the store grant');
                // 重启模拟：全新 store 实例读同一文件 —— forever 真的落盘。
                const restartedStore = createRememberedGrantsStore({ filePath: grantFile });
                assert(restartedStore.hasWebsiteGrant(scope().accountId, businessOrigin, 'outbound'), 'the forever grant must survive an app restart');
                request = undefined;
                const fourth = await run('click ' + await ref('发布评论'), backend);
                steps.push(fourth);
                assert(!request && (await state()).writes === 4, 'the forever grant must keep the outbound click cardless after the restart');
                assert(auditEvents.filter(e => e.result === 'dispatched').at(-1)?.reason === 'model:grant:forever', 'the forever dispatch must audit model:grant:forever');
                steps.push({ firstCard: cardRow(firstCard), thirdCard: cardRow(thirdCard) });
            }
            if (n === 40) {
                // 本机卡（干净本机点击，turnAndSession 四键）：真渲染器点
                // 「始终允许」→ alwaysAllow+persistent 过真 RPC 两道闸 → 会话级
                // + 持久 localSite 档同时落位 → 全新 store 实例读同一文件仍记得
                // → 清会话级、新回合：仅长期档免问（audit forever_grant）。
                permissionMode = undefined;
                generation++;
                users = [{ id: 'human-40a', text: '查看本机四键' }];
                request = undefined;
                await bpm.navigate(id, origin + '/case/40');
                for (let ready = 0; ready < 150; ready++) {
                    const snap = await bpm.getAccessibilitySnapshot(id).catch(() => null);
                    if (snap?.nodes?.some(node => node.name === '打开本机四键详情'))
                        break;
                    await new Promise(r => setTimeout(r, 20));
                }
                disposition = 'wait';
                const pending = run('click ' + await ref('打开本机四键详情'), backend);
                const card = await waitRequest();
                assert(card.browserAction.card?.variant === 'local' && card.browserAction.card?.scope === 'turnAndSession', 'the clean local click must pop the four-key turnAndSession card: ' + JSON.stringify(cardRow(card)));
                await captureRenderer('local-four-keys-zh', 1440, 900);
                const zhLabels = await ui.webContents.executeJavaScript('[...document.querySelectorAll("button")].map(b=>b.textContent.trim())');
                assert(zhLabels.includes('允许一次') && zhLabels.includes('这次对话都允许') && zhLabels.includes('始终允许') && zhLabels.includes('不允许'), 'the local card must render the unified four keys: ' + JSON.stringify(zhLabels));
                await captureRenderer('local-four-keys-en', 1440, 900, { lang: 'en' });
                const enLabels = await ui.webContents.executeJavaScript('[...document.querySelectorAll("button")].map(b=>b.textContent.trim())');
                assert(enLabels.includes('Allow once') && enLabels.includes('Allow for this chat') && enLabels.includes('Always Allow') && enLabels.includes("Don't allow"), 'the en local card must render the four en labels: ' + JSON.stringify(enLabels));
                // 真渲染器点「始终允许」：persistent 随真 RPC 写长期 localSite 档。
                await respondViaRenderer(true, '', 1440, 900, { button: 'always' });
                const result = await pending;
                steps.push(result);
                assert(!result.isError && await bpm.evaluate(id, 'window.opens') === 1 && inputAreaAwaiting === false, 'the forever-approved local click must dispatch exactly once and clear the card');
                assert(sessionGrants.has(origin), 'the renderer forever answer must also write the session tier');
                assert(websiteStore.hasLocalSiteGrant(scope().accountId, origin), 'the renderer forever answer must write the persistent localSite grant');
                // 重启模拟：全新 store 实例读同一文件。
                const restartedStore = createRememberedGrantsStore({ filePath: grantFile });
                assert(restartedStore.hasLocalSiteGrant(scope().accountId, origin), 'the localSite grant must survive an app restart');
                // 新实例免问：清会话级、新回合 —— 仅长期档放行，audit forever_grant。
                sessionGrants.clear();
                generation++;
                users = [{ id: 'human-40b', text: '查看本机四键第二项' }];
                request = undefined;
                const later = await run('click ' + await ref('打开本机四键详情'), backend);
                steps.push(later);
                assert(!request && await bpm.evaluate(id, 'window.opens') === 2, 'the localSite forever grant must keep the local click cardless in a new turn');
                assert(auditEvents.filter(e => e.result === 'dispatched').at(-1)?.reason === 'forever_grant', 'the forever-covered local dispatch must audit forever_grant');
                steps.push({ card: cardRow(card) });
            }
        }
        catch (error) {
            status = 'failed';
            failures.push('case-' + (n + 1) + ': ' + String(error));
        }
        const observed = await state();
        rows.push({ id: 'trajectory-' + (n + 1), backend, object: titles[n], status, steps, observed });
        writeFileSync(join(out, 'trajectories.json'), JSON.stringify(rows, null, 2));
        console.log(JSON.stringify({ trajectory: n + 1, backend, status, observed }));
    }
    await decider.dispose();
    authorization.cancel();
    unregisterAllSessionScopedToolCallbacks(sid);
    bpm.destroyForSession(sid);
    ui.destroy();
    browserHost.destroy();
    host.sessions.clear();
    rmSync(grantDir, { recursive: true, force: true });
    await new Promise<void>(r => server.close(() => r()));
    const evidence = { sourceRef: process.env.POO113_SOURCE_REF, mode: live ? 'real-managed-models' : 'controlled-model-http', boundaries: ['Actual native BrowserPaneManager and production Claude tool factory / Pi executeSessionTool adapters; not a full cloud main-model SDK conversation.', 'Owned website fixtures only; no external customer payment or send.', 'Timeout/disagreement injections are controlled and labelled; live grounding uses the configured normal timeout.', 'Business trajectories run on a fake domain mapped to 127.0.0.1 via host-resolver-rules; local trajectories use 127.0.0.1 directly.'], trajectories: rows, models, settlements, failures, auditEvents, settleEvents, cleanup: { browserDestroyed: true, fixtureServerClosed: true, deciderDisposed: true } };
    writeFileSync(join(out, 'evidence.json'), JSON.stringify(evidence, null, 2));
    console.log(JSON.stringify({ passed: rows.length - failures.length, failed: failures.length, mode: evidence.mode, settlements: settlements.length }));
    app.exit(failures.length ? 1 : 0);
}
mkdirSync(out, { recursive: true });
main().catch(error => { console.error(String(error)); writeFileSync(join(out, 'fatal.json'), JSON.stringify({ error: String(error) })); app.exit(1); });

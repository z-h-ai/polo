# staging 与后台侧核验配方

> 边界：本文件全部配方默认作用于 **staging**（绿单，自主执行）。凡作用到**生产**（polo-admin.z-h-ai.com、生产库、生产兑换码/算力配置）的操作一律红单——配方相同，执行前必问。凭据一律不写进本仓库：只写存档文件路径与键名。

## 1. staging polo-admin 数据库只读查询

```bash
ssh gz-main "docker exec vrmtxfwgyi9ebkhtkiyerzzk-polo-admin-postgres-1 psql -U root -d polo_admin_db -c 'SELECT …'"
```

坑：

- 容器 env 写着 `POSTGRES_USER=root / POSTGRES_DB=polo_admin`，但**真实业务库是 `polo_admin_db`**；`polo_admin` 库没有业务表。
- Prisma 列名 camelCase：psql 里必须带双引号（`"runId"`/`"startedAt"`），否则 column does not exist。
- 生产对照容器=`vrmtxfwgyi9ebkhtkiyerzzk-polo-admin-prod-postgres-1`（查它=碰生产，只读也要在回执里说明理由）。
- 本地写 .sql 文件再 `ssh gz-main … < q.sql` 最稳，避免引号层层转义（12-24 生产核验时 ssh 转义弄坏过 SQL 引号，换单引号重验）。
- 本机 python urllib 默认走代理，访问 localhost 服务要 `build_opener(ProxyHandler({}))` 或 curl `--noproxy '*'`。

## 2. staging AI 服务配置点亮（绿单）

权威路径全走管理 API。staging 超管账密：`~/zeabur-migration/polo-admin-staging-credentials.txt`（`ADMIN_USERNAME`/`ADMIN_PASSWORD`，**冒号分隔**——解析按 `KEY: value`，不是等号）。

1. **登录**：`POST https://staging.admin.z-h-ai.com/api/auth/login`，头 `x-client: polo-operations`，体 `{username,password}` → 响应体里的 `accessToken`（不走 cookie），后续 `Authorization: Bearer`。普通 admin-console token 不够，必须 operations。
2. **算力控制平面草稿→check→激活**：`POST /api/admin/operations/compute/configuration` 两份草稿（management 与 calling）；`POST …/configuration/check {revisionId}` 要 `ok:true`；`POST …/configuration/activate {revisionId, requestId, reason, confirmTarget, reauthentication:{password}}`。calling 草稿是 strict schema：**原值的 requestTimeoutMs/browserPolicy/thinkingPolicy 必须原样带上**（漏带会塌回默认 30000）。
3. **重认证 verifiedAt 坑（三次复发）**：compute activate 的 verifiedAt 必须与 `new Date(v).toISOString()` **逐字符相等**（毫秒 3 位 + Z 且新鲜）。Python 用 `datetime.now(timezone.utc).isoformat(timespec='milliseconds')`；默认 `isoformat()` 的微秒格式必 403。兑换码的 reauthentication 只发 password（verifiedAt 服务端记），两处不同。
4. **management.adminToken 必须是作用域 PAT（`nap_` 前缀）**：legacy `users.access_token` 已被网关弃用（旧配方 UPDATE users 表作废勿用）。PAT 种法与作用域表见网关仓（z-h-ai/new-api）`middleware/access_token_routes.go`；newapi 库容器 `vrmtxfwgyi9ebkhtkiyerzzk-newapi-postgres-1`、库 `newapi`（**不是 polo_admin_db，那边同名表是空的**）。插完先 `curl /api/user/self` 验通过再存草稿。
5. **空间投递**：`POST /api/admin/operations/compute/spaces {action:"ensure",spaceId}` → `{action:"run",spaceId}`。换管理令牌后要删 `new_api_space_provisions` 旧行再 ensure（configVersion 不匹配会静默 resume false）。
6. **额度批条是企业空间调用资格硬前提**：无 active balance batch 直接拦。正规发放=定向礼品：`POST …/spaces/{spaceId}/gifts {amountMicros:"<十进制微值字符串>", expiresAt:null, reason, requestId, confirmTarget:<spaceId>, reauthentication:{password}}`。裸插 credit_batches 被 POL-103 触发器拦，别绕。
7. **验证**：以空间成员身份 `GET /api/llm-connections?productSpaceId=<uuid>`（业务登录 `x-client: polo-webui`）→ connections 非空即成功。

**staging 验收空间现状（2026-12-24）**：验收企业（POL-324，fd33daf3…）、POO-326 验收企业、个人验收号空间均已配好且礼品额度在（额度会被一天流式验收耗尽——客户端表现为红色横幅「余额不足」、输入区被横幅取代，先查礼品余额再排查别的）。staging calling 现行 r10（6 模型含两个 web_search 伪模型，configVersion 9）。增补模型走第 2 步草稿流程，开放模型名单接口只回数量，名单查库（`operations_compute_config_revisions`，kind='calling' 且 status='active' 的 `payload->>'openModels'`）。

## 3. 计费核验与对账（绿单）

- **链路**：admit → observe → finish；staging 构造入口 `POST /api/billing/runs`（start）→ `POST /api/billing/runs/[runId]/requests`（admit）→ `POST /api/billing/usage`（observe）→ finish 走 `POST /api/billing/runs/[runId]`。
- **对账口径**：收据数 ↔ billing 账本分录数逐条相等；固定价类目（如 web_search 一次 10000 micros）核对 exact 值与 `consumedTokens=0`。
- **在途锁死（409 `POLO_IN_FLIGHT_LIMIT`）**：同一用户+空间 `admitted/pending` 且所属 run `running` 的供应商请求 ≥16 就拒新请求。点了「停止回复」的运行不调 finish，会占名额到 12–24 小时超时结算。**别当拥塞等**——按第 1 节查在途数：

```sql
SELECT count(*) FROM billing_provider_requests q
JOIN billing_runs r ON r.id=q."runId"
WHERE r."userId"=<u> AND r.status='running' AND q.state IN ('admitted','pending');
```

  （`billing_provider_requests."runId"` 存的是 billing_runs 内部 id `r.id`；对外 runId 在 `billing_runs."runId"`。）
- **解法**：用验收账号（`~/.polo-acceptance/accounts.json` enterprise 档）登录拿 token（`POST /api/auth/login {identifier,password}`，`x-client: polo-webui`），对每个废弃运行 `PATCH /api/billing/runs/{对外runId}` 体 `{"status":"cancelled"}`（只有属主能调）；结算 worker 约 1 分钟把 pending 结掉。做流式验收尽量少点停止、停止后别立刻杀实例。

## 4. staging 测试兑换码（绿单）

- `POST /api/admin/operations/compute/redemption-codes`，必带 `confirmTarget:"credit_redemption_codes"`（字面量）、`requestId`（8–128 位字母数字_-）、`reason`、`reauthentication:{password}`。
- **1 积分=10_000 micros**（四位小数，不是 1e6）：1000 积分="10000000"。码中文可用（NFC+trim+大写归一）；`maxRedemptions` 限总人数，不传=不限量。
- **建后不可改**（只有 disable/enable）——上限或码名不确定先算好再建。停用：`POST /…/redemption-codes/{codeId}`，体 `{action:"disable", requestId, reason, confirmTarget:<codeId>, reauthentication:{password}}`；停用不回收已入账积分。
- 生产兑换码=红单（现役生产活动码状态查了再说，别在验收里碰）。

## 5. 真模型探针（绿单）

不起客户端直接实测「某模型在工具 schema 下怎么写参数」：企业验收账号 + 凭据代理。样板 `apps/electron/e2e/live-admin/journeys/glm-dispatcher-spike.ts`；最小脚本骨架：

1. 临时目录放 `.polo-ai/config-defaults.json`（从 `apps/electron/resources/config-defaults.json` 复制），设 `POLO_AI_CONFIG_DIR` 后再动态 import 仓库模块（import 期读该变量）。
2. `setAdminClientIdentity({version,os,arch})`（版本取 `apps/electron/package.json`）→ `loadAccountProfile('enterprise')`（launch.ts）→ `new AdminClient(staging).login(...)`（超 90 秒重登录）。
3. `admin.getLlmConnections(token)` → `conn.baseUrl/models`、`readApiKey(conn, token)`。
4. **必须经凭据代理**：`startInvocationCredentialProxy({upstreamBaseUrl, credential, credentialHeaders:[{name:'authorization',format:'bearer'}]}, {managedPolicy:{allowedModels}, billing:billingHooks})`；请求发到 `${credProxy.url}/v1/chat/completions`，头带 `authorization: Bearer ${credProxy.capability}`。
5. 脚本放仓库外（`~/reports/…`），绝对路径动态 import；输出文件 0600；错误信息里替换掉 key 与 capability。

坑：裸调网关 403 `Managed token requires a bounded admission`（托管令牌只认带计费准入的请求，不是网关坏了）；工具定义 JSON Schema 字段叫 `inputSchema`；拦截器会把 `_displayName`/`_intent` 放进 properties 最前并删 `additionalProperties:false`，复刻请求要自己补；GLM 不接受 `reasoning_effort`（带它 400）；staging 可用模型见第 2 节名单。时延分解探针先例：`~/reports/2026-12-18-polo-ux-perf-v2/probe/ttft-probe2.ts`。

## 6. 生产侧对照（红单，列在这里只为完整）

生产算力配置读改、生产兑换码、生产免短信种码：配方与 staging 同构（登录域名、凭据文件 `~/zeabur-migration/polo-admin-prod-credentials.txt`、库容器 `-prod-postgres-1`/`polo_admin_prod_db`）。**执行前必问用户**；生产登录种码还要碰生产库与 HMAC secret（`~/zeabur-migration/sms-credentials.txt`），双重红单，非必要不做。`INFRA-PLAYBOOK`（`~/zeabur-migration/INFRA-PLAYBOOK.md`）管服务器与部署面。

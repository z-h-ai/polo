# 本机备用发版链（POO-589）启用配方

GitHub 出问题（构建机器不够／连不上 GitHub）时，用本机把版本发出去。权威依据：卡 POO-589；链路实现：`scripts/local-release-lane.ts`（六个子命令）。主链不动——备用链只在断链时启用，启用权在用户（构建连续被平台撤＋重试耗尽→报告→用户点头才切）。

## 启用流程（一条链）

1. **快速自检**：`bun scripts/local-release-lane.ts self-check`——分钟级，逐项绿/红＋修复指引；红了先修再发（钥匙缺失必红且发布拒绝）。
2. **构建**：`bun scripts/local-release-lane.ts build --targets mac-arm64,mac-x64,win,linux`（可单选）。自动加载 `.pipeline/local-release-lane.env`（模板见下节）；交叉构建 win/linux 需平台门放行（lane 已自动传 `POLO_AI_ALLOW_CROSS_PLATFORM_PACKAGING=1`）。
3. **验证**：`bun scripts/local-release-lane.ts validate`——mac 双架构要求签名审计全 verified；win/linux 验包内容并标「未真机验证」。
4. **组装**：`bun scripts/local-release-lane.ts assemble --out <dir>`——十资产＋schema-3 契约＋三清单；外部产物用 `import-assets` 导入（来源与 sha 记 record）。
5. **发布**（默认 dry-run；`--execute` 需自检全绿＋显式旗标双保险）：
   - 模式甲（GitHub 可达、构建机器不够）：`--mode github-draft`——本机产物上传既有 Draft（上传前断言 draft/tag/commit 绑定），再走工作流恢复通道。
   - 模式乙（GitHub 完全不可达）：`--mode server-direct`——经 `scripts/updates-server-exec.sh` 同通道流式推送发布源到服务器（远端逐文件 sha256 对账），发布器 publish→verify→confirm；失败自动 rollback-failed＋清暂存；GitHub 记账欠账记入 record、恢复后补验。
6. **核验与记录**：上线核验三件套（频道版本翻转＋产物可达）与主链同构；`record` 写发布记录（含欠账清单）。

## 一次性环境准备（2026-12-29 实测配方）

**签名证书**（本机钥匙串）：

```bash
security import <p12> -k ~/Library/Keychains/login.keychain-db -P '<导出密码>' -T /usr/bin/codesign
# 若 find-identity -v 看不到身份＝缺 Developer ID G2 中间 CA（www.apple.com 全 403），
# 从证书自带官方地址直连下载（--noproxy）：
curl -fsS --noproxy '*' http://certs.apple.com/devidg2.der -o /tmp/devidg2.der
security import /tmp/devidg2.der -k ~/Library/Keychains/login.keychain-db
security find-identity -v -p codesigning   # 应出现 Developer ID Application: minglong ou (ZH2RDLUUAB)
```

**公证凭据**：`xcrun notarytool store-credentials polo-notarize --apple-id <APPLE_ID> --team-id ZH2RDLUUAB --password <应用专用密码>`；四项凭据另有钥匙串槽位（`polo.apple-id` / `polo.app-specific-pw` / `polo.apple-team-id` / `polo.p12-password`）。源文件与说明在 `~/Desktop/polo打包/`（含明文密码 README，用完应收好）。

**构建 env 档** `.pipeline/local-release-lane.env`（gitignore 已覆盖；shell 同名变量优先于文件）：

```bash
ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/
https_proxy=http://127.0.0.1:7897          # 本机代理（github 直连不可靠时必需）
http_proxy=http://127.0.0.1:7897
POLO_AI_RELEASE_MACOS_TEAM_ID=ZH2RDLUUAB
POLO_AI_RELEASE_MACOS_APP_REQUIREMENT=<从仓库 vars 取：gh api repos/z-h-ai/polo/actions/variables/<名> --jq .value>
POLO_AI_RELEASE_MACOS_UV_REQUIREMENT=<同上>
```

signing 模式构建必需这三项；缺项自检红、`--execute` 拒绝。

## 已知坑（2026-12-29 九轮演练实证，均已根治或有配方）

- **curl 缺省不重试错误 35（SSL 连接被掐）**——`--retry 3` 只管超时/5xx，弱网必挂。已根治：构建链下载改 `--retry 10 --retry-delay 5 --retry-all-errors --retry-max-time 600`（scripts/build/common.ts）。
- **代理路由分钟级抖动**：github.com 直连 SSL 断、走代理时好时坏。构建必须带 env 档里的代理与镜像；公证 API 两条路都稳（401=通）。
- **公证大包上传超时**：公证单次 20 分钟对 ~550MB 的 x64 包不够，三次重试全烧在「上传未完成」上。已根治：afterSign.cjs 超时 20→45 分钟。
- **公证停滞处置**：公证子进程（`notarytool submit --wait`）可长时间零进展；看 `lsof -p <pid> | grep TCP` 判断，停滞超阈值按**精确 PID** kill——链路自身有三次重试（afterSign.cjs），新连接常常一传就过。禁用 pkill 模式。
- **CSC_NAME 带前缀被 electron-builder 拒**（"Please remove prefix"）：`Developer ID Application: xxx` 要剥成 `xxx`。已根治：lane 自动剥前缀。
- **p12 是 RC2 老加密**：OpenSSL 4 解析须加 `-legacy`（`openssl pkcs12 -legacy -in …`）；p12 内只有叶子证书，无中间链。
- **x64 交叉构建／交叉签名**：x64 mac 产物为本机 arm 宿主交叉构建＋交叉签名；arm 宿主上 x64 升级链夹具不安全，本链只做签名身份审计（signing 层级，不启动桌面应用、不装上一版），发布记录标注『未做启动与升级演练』。主链自 POO-597 起在 Intel 机器做完整演练，与本链不同级。win/linux 交叉产物**未真机验证**（本机无该两类宿主），按定案带标注发布。win/linux 本机交叉出包有工具墙（windows 需 powershell、AppImage 工具链是 Linux ELF）——**win/linux 的主路径是 import-assets 导入**（来源可以是 CI 部分成功轮的 workflow artifacts：`gh api repos/<r>/actions/runs/<id>/artifacts` 下载解包；v0.119.0 实证 mac 失败轮的 win/linux 腿照样是绿的）。
- **公证上传的真端点与吞吐（12-29 十轮实证）**：公证 bulk 上传不在 apple.com——真端点是 `notary-submissions-prod.s3-accelerate.amazonaws.com`（AWS S3 加速桶），走系统代理时经由兜底节点（~280KB/s 实证）。**xcrun/URLSession 读 macOS 系统级代理**（scutil --proxy），env 剥变量与 NO_PROXY 例外名单都拦不住它——「真直连」桌面机做不到，正解＝给足预算（afterSign 已 45 分钟/次×3 次）＋外部驱动重试。看上传进度用 Clash 控制接口：`curl --unix-socket /tmp/verge/verge-mihomo.sock http://localhost/connections` 里找 amazonaws 连接的上行字节。公证停滞（长时间零字节）处置：按精确 PID kill `notarytool submit` 进程，链路自身重试立即接上（新连接常一传就过）。
- **x64 mac 签名要串行**：codesign 阶段（如 chrome_crashpad_handler）在多构建并行时出过签名失败（钥匙串/时间戳竞争嫌疑）——mac 构建碰签名钥匙时不要与其他构建并行。

## 边界

- 版本号仍由发号器分配（甲模式走 release-lane-check；乙模式读本机 `refs/release/lane`，远端核验记欠账）。
- 跳号作废纪律两链通用；`--execute` 双保险（显式旗标＋自检全绿），开发与演练期间禁止真实发布。
- 启用前演练清单（四项）与演练记录见卡 POO-589。

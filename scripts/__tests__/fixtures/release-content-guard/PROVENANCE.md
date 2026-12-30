# POO-593 U0 夹具来源（真实历史样本）

每个样本都从本仓 git 历史（工作树共享对象库）直接提取，保存为 `.txt` 后缀：
带重复键的 JSON 若叫 `.json`，会被守卫自己的检查二拦下，永远跑不进测试。
提取后未做任何改写。

## shared-package-v0116-dup-keys.txt

- 来源 tag：`v0.116.0`
- 原路径：`packages/shared/package.json`
- 提取命令：`git show v0.116.0:packages/shared/package.json > shared-package-v0116-dup-keys.txt`
- 当年烧掉的版本号：**v0.116.0**（exports 里有 37 个重复键，每个出现 2 次；
  `JSON.parse` 静默取最后一个，键序漂移会让出口表解析结果随行序变化）
- 测试锚点：`./docs` 首次第 53 行、重复第 105 行。

## root-package-v0121-dup-version.txt

- 来源 tag：`v0.121.0`
- 原路径：`package.json`
- 提取命令：`git show v0.121.0:package.json > root-package-v0121-dup-version.txt`
- 当年烧掉的版本号：**v0.121.0**（顶层 `version` 键重复两次：第 3 行 `0.120.0`、
  第 4 行 `0.121.0`——发号器发的号差点被上一版的键序盖掉）

## artifact-workflow-v0119-smoke.txt

- 来源 tag：`v0.119.0`
- 原路径：`.github/workflows/electron-artifact-full.yml`
- 提取命令：`git show v0.119.0:.github/workflows/electron-artifact-full.yml > artifact-workflow-v0119-smoke.txt`
- 验证档账目（更正，与卡面账本一致）：v0.116–v0.122 七班车都带 smoke 腿；
  作废的是 **v0.119 与 v0.122**（其余班车各有别的死因：v0.116/117 出口表重复键、
  v0.118 架构校验、v0.120 发布说明对账、v0.121 version 键重复）。跨编译切到
  Apple Silicon 后 macos-x64 腿的 `validation_mode: smoke` 不产签名审计记录，而被
  `matrix.platform == 'macos'` 覆盖的「Require macOS Developer ID signing audit」
  一步必然要它；现行工作树已把该腿改为 `signing`）

## 出口表合并时比对（不落夹具文件，测试现取现比）

- `git show v0.115.0:packages/shared/package.json` 对
  `git show 83230fbea:packages/shared/package.json`（v0.115.0 第一父提交）：
  v0.115.0 丢 `./sessions/permission-state-codec`（1 个键），目标文件仍在树里。
- `git show v0.117.0:packages/shared/package.json` 对
  `git show 94eb8c3e8:packages/shared/package.json`（v0.117.0 第一父提交）：
  v0.117.0 相对来处丢 53 个键，含 `./interceptor`。
- 对照组：`v0.123.0` 相对其第一父提交丢 0 个键（应绿）。

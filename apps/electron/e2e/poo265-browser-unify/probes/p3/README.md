# P3 — 协议隔离与入参探针（结论并入决策 F）

问题（决策 F + J）：scheme handler 装在一个 session 上是否对其他 session 不可见；handler 入参
是否带发起方；子资源 / 同源 fetch / 子框架在 `polo-file:` 文档里是否可用；CSP 头是否拦远程子
框架；页面内链接触发 `will-navigate`；同 session 的 http 页面能否读 `polo-file:`；URL 归一化与
realpath 越界。`site/` 是注册子树夹具，`site2/` 是第二协议夹具，`secret.txt` 是子树外的
越界读取目标。

脚本（原样保留，不改逻辑）：`main.cjs`（T1–T7 主轮）、`supplement.cjs`
（补充轮：过滤规则与 CSP 变体）。结果见 `RESULTS.md` 与 `RESULTS-supplement.md`。

## 运行方式

在 `apps/electron` 目录下：

```sh
cd apps/electron
node_modules/.bin/electron e2e/poo265-browser-unify/probes/p3/main.cjs
node_modules/.bin/electron e2e/poo265-browser-unify/probes/p3/supplement.cjs
```

2026-12-04 已出结果：隔离成立、handler 无发起方、CSP 头拦住远程子框架、页面内链接触发
`will-navigate`、同 session 的 http 页面可读 `polo-file:`、`webRequest` 层有发起方且可取消。

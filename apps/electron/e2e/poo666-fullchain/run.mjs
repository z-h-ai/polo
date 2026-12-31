#!/usr/bin/env bun
/**
 * POO-666 飞书全链旅程 — 可重复入口（薄壳）。
 * 跑法与退出码见 ./README.md；实现体在 ./lib/cli.ts（这里显式调它的 main——
 * import 路径下 import.meta.main 不成立，薄壳必须自己点火）。
 */
import { main } from './lib/cli.ts'

await main()

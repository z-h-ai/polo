/**
 * 能力直通（POO-669 C2）— CLI 能力命令表探针。
 *
 * 导出 `CLI_CAPABILITY_IDS`（= shared 清单里 cli:true 的能力 id 集合）。
 * scripts/check-capability-manifest.ts 以本文件是否存在为探针（补丁 29）：
 * 存在即启用「CLI 命令表覆盖恰等于 cli:true」规则；本文件只做再导出，
 * 集合的单一事实源在 @polo-ai/shared/capabilities 的 manifest。
 */

import { CLI_CAPABILITY_IDS } from '@polo-ai/shared/capabilities'

export { CLI_CAPABILITY_IDS }

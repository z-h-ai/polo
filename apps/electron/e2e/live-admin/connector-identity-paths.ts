// POO-546 审查修复（P3-4）：连接器身份夹具相关的路径解析唯一出处。
// 启动器（launch.ts，播种）与 scripts/e2e-preflight.ts（第 7 项保活）都从这里引，
// 不再各自维护一份同名规则（此前两处各写一份 resolveConnectorIdentitiesDir，
// 有漂移风险）。零依赖：只许 node:os 与 node:path。

import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

/** 夹具根目录的环境变量覆盖（启动播种与预检第 7 项共用同名同义规则）。 */
export const CONNECTOR_IDENTITIES_DIR_ENV = 'POLO_ACCEPTANCE_CONNECTOR_IDENTITIES_DIR'

/** 夹具根目录：环境变量优先，缺省 ~/.polo-acceptance/connector-identities。 */
export function resolveConnectorIdentitiesDir(
  env: Record<string, string | undefined> = process.env as Record<string, string | undefined>,
): string {
  const raw = env[CONNECTOR_IDENTITIES_DIR_ENV]?.trim()
  return raw ? resolve(raw) : join(homedir(), '.polo-acceptance', 'connector-identities')
}

/**
 * 随包连接器 CLI 的资源根环境变量（与产品驱动同一条规则，
 * 见 apps/electron/src/main/connectors/feishu-driver.ts 的 resolveCliPath）。
 */
export const CONNECTOR_CLI_RESOURCES_BASE_ENV = 'POLO_AI_RESOURCES_BASE'

/**
 * 随包 lark-cli 的候选路径，与产品驱动同一套规则（P2-1：预检不再回落 PATH——
 * PATH 上的 CLI 版本可能与建立夹具时不一致，读不懂凭据，把有效身份报成失效）：
 * `POLO_AI_RESOURCES_BASE`（缺省 `<候选工作树>/apps/electron`）+
 * `resources/bin/<platform>-<arch>/lark-cli`（Windows 为 lark-cli.exe）。
 * 只返回候选路径，存在与否由调用方判定。
 */
export function connectorCliPathFor(
  worktree: string,
  env: Record<string, string | undefined> = process.env as Record<string, string | undefined>,
): string {
  const resourcesBase = env[CONNECTOR_CLI_RESOURCES_BASE_ENV] ?? join(worktree, 'apps', 'electron')
  return join(
    resourcesBase,
    'resources',
    'bin',
    `${process.platform}-${process.arch}`,
    process.platform === 'win32' ? 'lark-cli.exe' : 'lark-cli',
  )
}

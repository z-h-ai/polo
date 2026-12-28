/**
 * Centralized path configuration for Polo AI.
 *
 * Supports multi-instance development via POLO_AI_CONFIG_DIR environment variable.
 * When running from a numbered folder (e.g., polo-ai-1), the detect-instance.sh
 * script sets POLO_AI_CONFIG_DIR to ~/.polo-ai-1, allowing multiple instances to run
 * simultaneously with separate configurations.
 *
 * Default (non-numbered folders): ~/.polo-ai/
 * Instance 1 (-1 suffix): ~/.polo-ai-1/
 * Instance 2 (-2 suffix): ~/.polo-ai-2/
 */

import { homedir } from 'os';
import { join } from 'path';
import { assertTestProcessConfigDir, realDefaultConfigDir } from './real-config-guard.ts';

// POO-579 U1：测试预载链路（bun test preload 会在测试进程 env 里设置
// POLO_AI_REAL_CONFIG_GUARD=1）上的机器闸——测试进程解析到真实默认配置目录
// （POLO_AI_CONFIG_DIR 未设，或被外部显式指过去）时立即抛错；放行开关
// POLO_AI_ALLOW_REAL_CONFIG_DIR=1 时改为留痕放行。只在标记存在时判定：
// 产品进程不会有该标记，正常启动零行为变化。
// 复审条目 1：缺省候选与守卫内部比对的「真实目录」用同一来源
// （realDefaultConfigDir，passwd 家目录锚定、不跟随 $HOME）——子进程被改写
// HOME 时，缺省候选若仍用 homedir() 会算出替身目录、漏过守卫。
if (process.env.POLO_AI_REAL_CONFIG_GUARD === '1') {
  assertTestProcessConfigDir(process.env.POLO_AI_CONFIG_DIR || realDefaultConfigDir());
}

// Allow override via environment variable for multi-instance dev
// Falls back to default ~/.polo-ai/ for production and non-numbered dev folders
export const CONFIG_DIR = process.env.POLO_AI_CONFIG_DIR || join(homedir(), '.polo-ai');

/**
 * BROWSER-02（占位）点 HTML 文件：出现文件标签页，地址栏为路径，同目录 css 生效，页面内链接可点；白名单外的远程图片不加载
 *
 * 前置状态与操作见卡 Spec「Acceptance criteria」；实现单元：U8（M3；夹具 index.html + style.css + 白名单外远程图片（/remote/leak.png，夹具服务计数）；白名单内可加载由单测的 https 假域名替身证明，真实 CDN 是一条联网冒烟（失败不阻塞））。
 * status:'defined' — 场景已定义、尚未实现；run 现阶段抛 not implemented，
 * 由实现单元把本文件改为 status:'implemented' 并补 run(ctx)。
 */
import type { Scenario } from './types'

export const browser02: Scenario = {
  id: 'BROWSER-02',
  title: "点 HTML 文件：出现文件标签页，地址栏为路径，同目录 css 生效，页面内链接可点；白名单外的远程图片不加载",
  unit: "U8",
  status: 'defined',
  async run() {
    throw new Error('not implemented: BROWSER-02 由 U8 实现')
  },
}

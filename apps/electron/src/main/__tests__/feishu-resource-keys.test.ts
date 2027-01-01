/**
 * POO-666 U8 立证修复（run1b H03 四次真机失败）：裸键扫描字符类缺连字符——
 * v3 图片键 img_v3_0218u_<带连字符 uuid> 在第一个连字符处被截断，产品拿半截键
 * 调 resources-download 恒 exit 4（234003 File not in msg）。事件内容为格式化
 * 串（lark-cli consumer 归一后的 "[Image: …]"，非 JSON）时走的就是这条扫描。
 */
import { describe, expect, it } from 'bun:test'
import { extractResourceKeys } from '../connectors/feishu-message-channel'

describe('extractResourceKeys 裸键扫描（POO-666 U8）', () => {
  it('格式化串里的 v3 键保留连字符（截断键修复）', () => {
    const keys = extractResourceKeys('[Image: img_v3_0218u_1821f16d-8003-4e61-932b-1410462662fg]')
    expect(keys).toEqual([{ type: 'photo', fileId: 'img_v3_0218u_1821f16d-8003-4e61-932b-1410462662fg' }])
  })

  it('JSON 形状（官方 receive_v1 事件）不受影响', () => {
    const keys = extractResourceKeys('{"image_key":"img_v3_0218u_e4de60d6-ab50-46a1-9dc6-ae23b20f51ag"}')
    expect(keys).toEqual([{ type: 'photo', fileId: 'img_v3_0218u_e4de60d6-ab50-46a1-9dc6-ae23b20f51ag' }])
  })

  it('file 键同样保留连字符；无键内容不误报', () => {
    expect(extractResourceKeys('[文件: file_v3_aa-bb-cc | 附件.xlsx]')).toEqual([
      { type: 'document', fileId: 'file_v3_aa-bb-cc', fileName: undefined },
    ])
    expect(extractResourceKeys('没有键的普通消息')).toEqual([])
  })

  it('行尾连字符不吞进键（格式化串若以连字符收尾不产生脏键）', () => {
    const keys = extractResourceKeys('[Image: img_v3_x-]')
    expect(keys).toEqual([{ type: 'photo', fileId: 'img_v3_x' }])
  })
})

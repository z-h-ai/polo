#!/usr/bin/env bun
/**
 * POO-666 样本图生成：fixtures/media/poo666-sample.png（320×160，白底黑字大号「7341」
 * + 蓝三角 + 小字「POO666」）。零依赖（手写 PNG 编码：zlib deflate + CRC32）。
 * 规格（naming.SAMPLE_IMAGE）与 AGENT-STEPS H03 的发图步骤共守；改规格要连带改 naming.test.ts。
 * 跑法：bun apps/electron/e2e/poo666-fullchain/fixtures/media/make-sample.mts
 */
import { writeFileSync, mkdirSync } from 'node:fs'
import { deflateSync } from 'node:zlib'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const W = 320
const H = 160

// --- 极简画布（RGBA） ---
const px = new Uint8Array(W * H * 4)
function setPx(x: number, y: number, r: number, g: number, b: number): void {
  if (x < 0 || y < 0 || x >= W || y >= H) return
  const i = (y * W + x) * 4
  px[i] = r; px[i + 1] = g; px[i + 2] = b; px[i + 3] = 255
}
function fillRect(x0: number, y0: number, w: number, h: number, rgb: [number, number, number]): void {
  for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) setPx(x, y, rgb[0], rgb[1], rgb[2])
}
/** 5x7 点阵数字/字母（'0'-'9' 与 'P','O','6'）——够画 7341 与 POO666。 */
const FONT: Record<string, string[]> = {
  '7': ['11111', '00001', '00010', '00100', '00100', '00100', '00100'],
  '3': ['11111', '00001', '00001', '01111', '00001', '00001', '11111'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '6': ['01110', '10000', '10000', '11110', '10001', '10001', '01110'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
}
function drawText(text: string, x0: number, y0: number, scale: number, rgb: [number, number, number]): void {
  let cx = x0
  for (const ch of text) {
    const glyph = FONT[ch]
    if (!glyph) { cx += 6 * scale; continue }
    for (let gy = 0; gy < 7; gy++) {
      for (let gx = 0; gx < 5; gx++) {
        if (glyph[gy]![gx] === '1') fillRect(cx + gx * scale, y0 + gy * scale, scale, scale, rgb)
      }
    }
    cx += 6 * scale
  }
}
/** 蓝三角（实心，右上区域）。 */
function drawTriangle(cx: number, cy: number, size: number, rgb: [number, number, number]): void {
  for (let dy = 0; dy < size; dy++) {
    const half = Math.round(((size - dy) * size) / size / 2) + Math.round((size - dy) / 2)
    for (let dx = -half; dx <= half; dx++) setPx(cx + dx, cy + dy, rgb[0], rgb[1], rgb[2])
  }
}

// 白底
fillRect(0, 0, W, H, [255, 255, 255])
// 大号 7341（scale 8：每字 40px 宽 ×4 ≈ 168px，居中偏左）
const digits = '7341'
drawText(digits, Math.round((W - digits.length * 6 * 8) / 2), 40, 8, [0, 0, 0])
// 蓝三角（右上）
drawTriangle(272, 28, 40, [30, 100, 230])
// 小字 POO666（左下，scale 2）
drawText('POO666', 16, 128, 2, [60, 60, 60])

// --- PNG 编码（truecolor RGBA，filter 0） ---
function crc32(buf: Uint8Array): number {
  let c = ~0
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
  }
  return ~c >>> 0
}
function chunk(type: string, data: Uint8Array): Buffer {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), Buffer.from(data)])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}
const ihdr = Buffer.alloc(13)
ihdr.writeUInt32BE(W, 0)
ihdr.writeUInt32BE(H, 4)
ihdr[8] = 8 // bit depth
ihdr[9] = 6 // color type RGBA
const raw = Buffer.alloc((W * 4 + 1) * H)
for (let y = 0; y < H; y++) {
  raw[y * (W * 4 + 1)] = 0 // filter none
  Buffer.from(px.buffer, y * W * 4, W * 4).copy(raw, y * (W * 4 + 1) + 1)
}
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', deflateSync(raw, { level: 9 })),
  chunk('IEND', new Uint8Array(0)),
])

const out = join(dirname(fileURLToPath(import.meta.url)), 'poo666-sample.png')
mkdirSync(dirname(out), { recursive: true })
writeFileSync(out, png)
console.log(`[poo666] 样本图已生成：${out}（${png.length} bytes, ${W}x${H}）`)

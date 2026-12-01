/**
 * POO-229: minimal in-memory ZIP writer for `polo.publish.deploy`.
 *
 * Produces a standards-conforming archive with entries at the archive root:
 * stored or deflated entries, UTF-8 names, DOS timestamps, no data
 * descriptors, no ZIP64 (publish contents are capped at 10 MiB, far below the
 * 4 GiB ZIP64 boundary). It is the same shape AirDrop's CLI sends to its
 * chunk-upload pipeline, which extracts entries with `yauzl`.
 *
 * Pure: deflation and the clock are injected, so the output is deterministic
 * in tests. No runtime dependency.
 */

export interface ZipEntryInput { name: string; data: Uint8Array }
export interface ZipWriterDependencies {
  /** Defaults to `node:zlib` raw deflate; a result that is not smaller is stored instead. */
  deflate?: (data: Uint8Array) => Promise<Uint8Array>
  /** Defaults to the current time; the archive stores local time like other ZIP tools. */
  now?: () => Date
}

const LOCAL_FILE_HEADER = 0x04034b50
const CENTRAL_DIRECTORY_HEADER = 0x02014b50
const END_OF_CENTRAL_DIRECTORY = 0x06054b50
const VERSION_MADE_BY_UNIX_30 = (3 << 8) | 30
const VERSION_NEEDED_20 = 20
const METHOD_STORED = 0
const METHOD_DEFLATED = 8
const FLAG_UTF8_NAMES = 0x0800
/** Regular file, mode 0644, in the UNIX external-attributes high half. */
const EXTERNAL_ATTRIBUTES_REGULAR_FILE_0644 = (0o100644 << 16) >>> 0

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    table[n] = c >>> 0
  }
  return table
})()

/** CRC-32 (IEEE 802.3, reflected), the checksum ZIP requires for every entry. */
export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff
  for (let i = 0; i < data.length; i++) crc = CRC_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function dosDateTime(now: Date): { time: number; date: number } {
  const year = Math.max(1980, now.getFullYear())
  return {
    time: (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate(),
  }
}

export async function buildZip(entries: readonly ZipEntryInput[], dependencies: ZipWriterDependencies = {}): Promise<Uint8Array> {
  const encoder = new TextEncoder()
  const { time, date } = dosDateTime((dependencies.now ?? (() => new Date()))())
  const parts: Uint8Array[] = []
  let offset = 0
  const central: Uint8Array[] = []

  for (const entry of entries) {
    const name = encoder.encode(entry.name)
    const data = entry.data
    const checksum = crc32(data)
    let method = METHOD_STORED
    let payload = data
    if (dependencies.deflate && data.byteLength > 0) {
      const deflated = await dependencies.deflate(data)
      if (deflated.byteLength < data.byteLength) { method = METHOD_DEFLATED; payload = deflated }
    }

    const local = new DataView(new ArrayBuffer(30))
    local.setUint32(0, LOCAL_FILE_HEADER, true)
    local.setUint16(4, VERSION_NEEDED_20, true)
    local.setUint16(6, FLAG_UTF8_NAMES, true)
    local.setUint16(8, method, true)
    local.setUint16(10, time, true)
    local.setUint16(12, date, true)
    local.setUint32(14, checksum, true)
    local.setUint32(18, payload.byteLength, true)
    local.setUint32(22, data.byteLength, true)
    local.setUint16(26, name.byteLength, true)
    local.setUint16(28, 0, true)

    const header = new DataView(new ArrayBuffer(46))
    header.setUint32(0, CENTRAL_DIRECTORY_HEADER, true)
    header.setUint16(4, VERSION_MADE_BY_UNIX_30, true)
    header.setUint16(6, VERSION_NEEDED_20, true)
    header.setUint16(8, FLAG_UTF8_NAMES, true)
    header.setUint16(10, method, true)
    header.setUint16(12, time, true)
    header.setUint16(14, date, true)
    header.setUint32(16, checksum, true)
    header.setUint32(20, payload.byteLength, true)
    header.setUint32(24, data.byteLength, true)
    header.setUint16(28, name.byteLength, true)
    header.setUint32(38, EXTERNAL_ATTRIBUTES_REGULAR_FILE_0644, true)
    header.setUint32(42, offset, true)

    parts.push(new Uint8Array(local.buffer), name, payload)
    central.push(new Uint8Array(header.buffer), name)
    offset += 30 + name.byteLength + payload.byteLength
  }

  const centralOffset = offset
  for (const part of central) { parts.push(part); offset += part.byteLength }

  const end = new DataView(new ArrayBuffer(22))
  end.setUint32(0, END_OF_CENTRAL_DIRECTORY, true)
  end.setUint16(8, entries.length, true)
  end.setUint16(10, entries.length, true)
  end.setUint32(12, offset - centralOffset, true)
  end.setUint32(16, centralOffset, true)
  end.setUint16(20, 0, true)
  parts.push(new Uint8Array(end.buffer))

  const archive = new Uint8Array(offset + 22)
  let position = 0
  for (const part of parts) { archive.set(part, position); position += part.byteLength }
  return archive
}

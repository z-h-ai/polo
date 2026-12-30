import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  ADMIN_DEVICE_ID_HEADER_NAME,
  ADMIN_DEVICE_NAME_HEADER_NAME,
  buildAdminDeviceIdentityHeaders,
  buildDeviceName,
  getDeviceIdentity,
  resetDeviceIdentityForTests,
} from './device-identity.ts'

const DEVICE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

describe('device identity', () => {
  let configDir: string
  let previousConfigDir: string | undefined

  beforeEach(() => {
    previousConfigDir = process.env.POLO_AI_CONFIG_DIR
    configDir = mkdtempSync(join(tmpdir(), 'polo-device-identity-'))
    process.env.POLO_AI_CONFIG_DIR = configDir
    resetDeviceIdentityForTests()
  })

  afterEach(() => {
    if (previousConfigDir === undefined) delete process.env.POLO_AI_CONFIG_DIR
    else process.env.POLO_AI_CONFIG_DIR = previousConfigDir
    resetDeviceIdentityForTests()
    rmSync(configDir, { recursive: true, force: true })
  })

  it('mints a random UUID, persists it atomically, and stays stable within the process', () => {
    const first = getDeviceIdentity()
    expect(DEVICE_ID_PATTERN.test(first.deviceId)).toBe(true)
    expect(first.deviceName).toContain(' · ')
    expect(first.deviceName.length).toBeGreaterThan(0)

    // The file exists after the first call and holds exactly the minted id.
    const filePath = join(configDir, 'device-identity.json')
    expect(existsSync(filePath)).toBe(true)
    expect(JSON.parse(readFileSync(filePath, 'utf8'))).toEqual({ deviceId: first.deviceId })
    // The atomic write leaves nothing behind: the directory holds ONLY the
    // identity file (reviewer F4-follow-up: the previous `.tmp-` assertion
    // could never match the real temp-file shape).
    expect(readdirSync(dirname(filePath))).toEqual(['device-identity.json'])

    // Stable within the process: cached, no re-mint, no hardware id.
    const second = getDeviceIdentity()
    expect(second).toBe(first)
    expect(second.deviceId).toBe(first.deviceId)
  })

  it('reuses the persisted id in a fresh process and regenerates on a corrupt file', () => {
    const first = getDeviceIdentity()
    const filePath = join(configDir, 'device-identity.json')

    // A fresh "process" (reset cache) reads the same persisted id back.
    resetDeviceIdentityForTests()
    expect(getDeviceIdentity().deviceId).toBe(first.deviceId)

    // A corrupt file is regenerated and overwritten, not fatal.
    writeFileSync(filePath, '{not json at all', 'utf8')
    resetDeviceIdentityForTests()
    const regenerated = getDeviceIdentity()
    expect(DEVICE_ID_PATTERN.test(regenerated.deviceId)).toBe(true)
    expect(regenerated.deviceId).not.toBe(first.deviceId)
    expect(JSON.parse(readFileSync(filePath, 'utf8'))).toEqual({ deviceId: regenerated.deviceId })
  })

  it('regenerates when the stored file holds a non-UUID value and never emits hardware identifiers', () => {
    const filePath = join(configDir, 'device-identity.json')
    writeFileSync(filePath, JSON.stringify({ deviceId: 'definitely-not-a-uuid' }), 'utf8')
    resetDeviceIdentityForTests()
    const identity = getDeviceIdentity()
    expect(DEVICE_ID_PATTERN.test(identity.deviceId)).toBe(true)
    expect(JSON.parse(readFileSync(filePath, 'utf8'))).toEqual({ deviceId: identity.deviceId })

    // The output carries only the random UUID and the hostname/platform label:
    // no MAC address, no serial, no machine-id style hardware identifier.
    const headers = buildAdminDeviceIdentityHeaders()
    expect(Object.keys(headers).sort()).toEqual([
      ADMIN_DEVICE_ID_HEADER_NAME,
      ADMIN_DEVICE_NAME_HEADER_NAME,
    ].sort())
    expect(headers[ADMIN_DEVICE_ID_HEADER_NAME]).toMatch(DEVICE_ID_PATTERN)
    expect(headers[ADMIN_DEVICE_NAME_HEADER_NAME]).toMatch(/^[\x20-\xFF]+$/)
    expect(headers[ADMIN_DEVICE_NAME_HEADER_NAME]).not.toMatch(/([0-9a-f]{2}:){5}[0-9a-f]{2}/i)
  })

  // CNB runner（linux 容器）以 root 跑（-u root）：chmod 权限位对 root 不生效，本用例的「权限位失效→可读/可写」语义在 root 下不可构造——显式跳过（darwin/GHA 常规用户环境照常断言；CNB run cnb-2bo-1kb41jlt4）。
  it.skipIf(process.getuid?.() === 0)('does not cache the identity when the persist fails, and retries on the next call', () => {
    // POO-314 review F3: a failed write must not wedge this process on an
    // identity that exists nowhere but memory — the next call retries.
    const filePath = join(configDir, 'device-identity.json')
    chmodSync(configDir, 0o500)
    const unpersisted = getDeviceIdentity()
    expect(existsSync(filePath)).toBe(false)

    // Writable again: the next call mints AND persists a fresh identity,
    // which is then cached (stable within the process from here on).
    chmodSync(configDir, 0o700)
    const persisted = getDeviceIdentity()
    expect(persisted.deviceId).not.toBe(unpersisted.deviceId)
    expect(JSON.parse(readFileSync(filePath, 'utf8'))).toEqual({ deviceId: persisted.deviceId })
    expect(getDeviceIdentity()).toBe(persisted)
  })

  it('falls back to a generic label when the hostname carries no Latin alphanumeric character', () => {
    // POO-314 review F6: a CJK hostname strips to nothing above U+00FF — the
    // device name must never dangle a leading `·`.
    expect(buildDeviceName('张三的服务器')).toMatch(/^Desktop · /)
    expect(buildDeviceName('···')).toMatch(/^Desktop · /)
    expect(buildDeviceName('   ')).toMatch(/^Desktop · /)
    expect(buildDeviceName('')).toMatch(/^Desktop · /)
    // ASCII leftover characters survive and keep their place.
    expect(buildDeviceName('张三的Mac')).toMatch(/^Mac · /)
    expect(buildDeviceName('zhangsan-desktop')).toMatch(/^zhangsan-desktop · /)
    for (const name of [
      buildDeviceName('张三的服务器'),
      buildDeviceName('张三的Mac'),
    ]) {
      expect(name).not.toMatch(/^·/)
      expect(name).toMatch(/^[\x20-\xFF]+$/)
    }
  })
})

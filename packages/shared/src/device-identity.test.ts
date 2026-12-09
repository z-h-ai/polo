import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ADMIN_DEVICE_ID_HEADER_NAME,
  ADMIN_DEVICE_NAME_HEADER_NAME,
  buildAdminDeviceIdentityHeaders,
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
    // No tmp leftovers from the atomic write.
    expect(existsSync(`${filePath}.tmp-`)).toBe(false)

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
})

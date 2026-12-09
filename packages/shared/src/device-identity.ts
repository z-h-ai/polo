/**
 * POO-314: the stable random device identity the desktop declares on its
 * login/refresh/validate requests (`x-polo-device-id` / `x-polo-device-name`).
 *
 * The id is a random UUID generated once per installation and persisted at
 * `${POLO_AI_CONFIG_DIR || ~/.polo-ai}/device-identity.json` (atomic tmp+rename
 * write; a corrupt or unreadable file is regenerated and overwritten). It is
 * NOT a hardware identifier: nothing about the machine's hardware enters the
 * value, and deleting the file simply mints a new identity.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { hostname, platform } from 'node:os'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { CONFIG_DIR } from './config/paths.ts'

export const ADMIN_DEVICE_ID_HEADER_NAME = 'x-polo-device-id' as const
export const ADMIN_DEVICE_NAME_HEADER_NAME = 'x-polo-device-name' as const

export interface DeviceIdentity {
  deviceId: string
  deviceName: string
}

const DEVICE_IDENTITY_FILE_NAME = 'device-identity.json'

/** Header values must stay within Latin-1 (undici refuses control bytes and
 * anything above U+00FF); a localized hostname must not crash the request.
 * The `·` separator (U+00B7) survives this on purpose — it is the format. */
const DEVICE_NAME_HEADER_SAFE_PATTERN = /[^\x20-\xFF]/g
const DEVICE_NAME_MAX_LENGTH = 128
const DEVICE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

function identityFilePath(): string {
  const configDir = process.env.POLO_AI_CONFIG_DIR || CONFIG_DIR
  return join(configDir, DEVICE_IDENTITY_FILE_NAME)
}

function platformLabel(): string {
  switch (platform()) {
    case 'darwin':
      return 'macOS'
    case 'win32':
      return 'Windows'
    case 'linux':
      return 'Linux'
    default:
      return platform()
  }
}

function buildDeviceName(): string {
  const raw = `${hostname()} · ${platformLabel()}`
  const headerSafe = raw.replace(DEVICE_NAME_HEADER_SAFE_PATTERN, '')
  return headerSafe.slice(0, DEVICE_NAME_MAX_LENGTH).trim()
}

function generateIdentity(): DeviceIdentity {
  return {
    deviceId: randomUUID(),
    deviceName: buildDeviceName(),
  }
}

/** A missing, corrupt, or invalid file all yield `null` — the caller mints a
 * fresh identity and overwrites, so a damaged file can never wedge login. */
function readStoredDeviceId(filePath: string): string | null {
  try {
    if (!existsSync(filePath)) return null
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'))
    if (!parsed || typeof parsed !== 'object') return null
    const deviceId = (parsed as Record<string, unknown>).deviceId
    return typeof deviceId === 'string' && DEVICE_ID_PATTERN.test(deviceId)
      ? deviceId
      : null
  } catch {
    return null
  }
}

function persistIdentity(filePath: string, identity: DeviceIdentity): void {
  const payload = `${JSON.stringify({ deviceId: identity.deviceId }, null, 2)}\n`
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`
  try {
    mkdirSync(dirname(filePath), { recursive: true })
    writeFileSync(tmpPath, payload, 'utf8')
    renameSync(tmpPath, filePath)
  } catch {
    // The identity still works for this process even if it cannot be
    // persisted (read-only disk, permission error): a transient identity
    // beats crashing login. The next successful call re-persists it.
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath)
    } catch {
      // Nothing further to clean up.
    }
  }
}

// One identity per process: the first login/refresh/validate pays the file
// read; every later request reuses the cached value without touching disk.
let cachedIdentity: DeviceIdentity | null = null

export function getDeviceIdentity(): DeviceIdentity {
  if (cachedIdentity) return cachedIdentity
  const filePath = identityFilePath()
  const storedDeviceId = readStoredDeviceId(filePath)
  const identity = storedDeviceId
    ? { deviceId: storedDeviceId, deviceName: buildDeviceName() }
    : generateIdentity()
  if (!storedDeviceId) {
    persistIdentity(filePath, identity)
  }
  cachedIdentity = identity
  return identity
}

/** Header pair for one admin request. Header NAMES are constants so the
 * client and the server contract stay in sync without string literals. */
export function buildAdminDeviceIdentityHeaders(): Record<string, string> {
  const identity = getDeviceIdentity()
  return {
    [ADMIN_DEVICE_ID_HEADER_NAME]: identity.deviceId,
    [ADMIN_DEVICE_NAME_HEADER_NAME]: identity.deviceName,
  }
}

/** POO-314 test seam: forget the in-process cache so the next call re-reads
 * (or re-mints) the identity from disk. */
export function resetDeviceIdentityForTests(): void {
  cachedIdentity = null
}

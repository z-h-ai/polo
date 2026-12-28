/**
 * POO-565 (PLAN-01/PLAN-05): permission-state codec round-trip and legacy
 * decoding. The encoding table in permission-state-codec.ts is pinned here —
 * a wrong row silently breaks existing sessions, so every cell is asserted.
 */
import { describe, expect, it } from 'bun:test';
import {
  decodePermissionState,
  encodePermissionState,
} from '../permission-state-codec.ts';

describe('permission-state codec', () => {
  it('the four-row encoding table round-trips', () => {
    const rows: Array<{ gate: { permissionMode: 'ask' | 'allow-all'; planMode: boolean }; disk: { permissionMode: 'safe' | 'ask' | 'allow-all'; planMode?: true } }> = [
      { gate: { permissionMode: 'ask', planMode: true }, disk: { permissionMode: 'safe' } },
      { gate: { permissionMode: 'allow-all', planMode: true }, disk: { permissionMode: 'allow-all', planMode: true } },
      { gate: { permissionMode: 'ask', planMode: false }, disk: { permissionMode: 'ask' } },
      { gate: { permissionMode: 'allow-all', planMode: false }, disk: { permissionMode: 'allow-all' } },
    ];
    for (const row of rows) {
      expect(encodePermissionState(row.gate)).toEqual(row.disk);
      expect(decodePermissionState(row.disk)).toEqual(row.gate);
    }
  });

  it('legacy read-only spellings decode to ask + plan ON', () => {
    expect(decodePermissionState({ permissionMode: 'safe' })).toEqual({ permissionMode: 'ask', planMode: true });
    expect(decodePermissionState({ permissionMode: 'explore' })).toEqual({ permissionMode: 'ask', planMode: true });
    // A stray planMode field on a legacy header does not flip the verdict…
    expect(decodePermissionState({ permissionMode: 'safe', planMode: false })).toEqual({ permissionMode: 'ask', planMode: true });
  });

  it('stored ask is plan OFF even with a stray planMode field (encode never writes ask+ON)', () => {
    expect(decodePermissionState({ permissionMode: 'ask' })).toEqual({ permissionMode: 'ask', planMode: false });
    expect(decodePermissionState({ permissionMode: 'ask', planMode: true })).toEqual({ permissionMode: 'ask', planMode: false });
  });

  it('allow-all honors the explicit planMode field; absent means OFF', () => {
    expect(decodePermissionState({ permissionMode: 'allow-all', planMode: true })).toEqual({ permissionMode: 'allow-all', planMode: true });
    expect(decodePermissionState({ permissionMode: 'allow-all' })).toEqual({ permissionMode: 'allow-all', planMode: false });
    expect(decodePermissionState({ permissionMode: 'allow-all', planMode: false })).toEqual({ permissionMode: 'allow-all', planMode: false });
  });

  it('legacy aliases decode to the base mode with plan OFF', () => {
    expect(decodePermissionState({ permissionMode: 'execute' })).toEqual({ permissionMode: 'allow-all', planMode: false });
    expect(decodePermissionState({ permissionMode: 'ask-to-edit' })).toEqual({ permissionMode: 'ask', planMode: false });
  });

  it('illegal or missing values decode to null; non-boolean planMode is ignored', () => {
    expect(decodePermissionState({})).toBeNull();
    expect(decodePermissionState({ permissionMode: 'nonsense' })).toBeNull();
    expect(decodePermissionState({ permissionMode: 42 })).toBeNull();
    expect(decodePermissionState({ permissionMode: 'allow-all', planMode: 'yes' })).toEqual({ permissionMode: 'allow-all', planMode: false });
    expect(decodePermissionState(null as never)).toBeNull();
  });

  it('adjudication A: Claude-backend stored safe loads as ask + plan OFF', () => {
    expect(decodePermissionState({ permissionMode: 'safe' }, { claudeLegacySafeMeansPlanOff: true }))
      .toEqual({ permissionMode: 'ask', planMode: false });
    // Other spellings are unaffected by the flag.
    expect(decodePermissionState({ permissionMode: 'allow-all', planMode: true }, { claudeLegacySafeMeansPlanOff: true }))
      .toEqual({ permissionMode: 'allow-all', planMode: true });
  });

  it('encode never writes planMode: false (old readers must see the legacy field set)', () => {
    expect(encodePermissionState({ permissionMode: 'ask', planMode: false })).not.toHaveProperty('planMode');
    expect(encodePermissionState({ permissionMode: 'allow-all', planMode: false })).not.toHaveProperty('planMode');
  });
});

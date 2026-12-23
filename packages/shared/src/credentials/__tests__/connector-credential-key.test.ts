import { describe, expect, it } from 'bun:test';
import { VALID_CREDENTIAL_TYPES, accountToCredentialId, credentialIdToAccount } from '../types.ts';

describe('connector credentials (POO-486 U0)', () => {
  it('is a valid credential type', () => {
    expect(VALID_CREDENTIAL_TYPES).toContain('connector');
  });

  it('is keyed by accountId + ProductSpaceId + connectorId (per-space instances)', () => {
    const id = { type: 'connector' as const, accountId: 'account-a', spaceId: 'space-1', connectorId: 'feishu' };
    expect(credentialIdToAccount(id)).toBe('connector::account-a::space-1::feishu');
    // A different space or bundle never shares the record.
    expect(credentialIdToAccount({ ...id, spaceId: 'space-2' })).toBe('connector::account-a::space-2::feishu');
    expect(credentialIdToAccount({ ...id, connectorId: 'dingtalk' })).not.toBe(credentialIdToAccount(id));
  });

  it('round-trips and rejects malformed or foreign records', () => {
    expect(accountToCredentialId(credentialIdToAccount({ type: 'connector', accountId: 'a', spaceId: 's', connectorId: 'wechat' })))
      .toEqual({ type: 'connector', accountId: 'a', spaceId: 's', connectorId: 'wechat' });
    // Missing any of the three scope parts falls through to the global slot
    // and the store must treat it as unaddressable.
    expect(credentialIdToAccount({ type: 'connector', accountId: 'a', spaceId: 's' })).toBe('connector::global');
    expect(accountToCredentialId('connector::global')).toEqual({ type: 'connector' });
    expect(accountToCredentialId('connector::a::s')).toBeNull();
    expect(accountToCredentialId('connector::a::s::wechat::extra')).toBeNull();
    // The existing scopes are untouched.
    expect(accountToCredentialId('publish_token::account-a::airdrop')).toEqual({ type: 'publish_token', accountId: 'account-a', name: 'airdrop' });
  });
});

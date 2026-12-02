import { describe, expect, it } from 'bun:test';
import { VALID_CREDENTIAL_TYPES, accountToCredentialId, credentialIdToAccount } from '../types.ts';

describe('publish_token credentials (POO-229)', () => {
  it('is a valid credential type', () => {
    expect(VALID_CREDENTIAL_TYPES).toContain('publish_token');
  });

  it('is keyed by Polo account and provider, and never falls back to a shared global slot', () => {
    const id = { type: 'publish_token' as const, accountId: 'account-a', name: 'airdrop' };
    expect(credentialIdToAccount(id)).toBe('publish_token::account-a::airdrop');
    expect(credentialIdToAccount({ type: 'publish_token', accountId: 'account-b', name: 'airdrop' })).not.toBe(credentialIdToAccount(id));
    expect(accountToCredentialId('publish_token::account-a::airdrop')).toEqual(id);
    // Without account and provider there is no addressable record.
    expect(credentialIdToAccount({ type: 'publish_token', accountId: 'account-a' })).toBe('publish_token::global');
    expect(accountToCredentialId('publish_token::global')).toEqual({ type: 'publish_token' });
  });

  it('round-trips and rejects malformed or foreign records', () => {
    expect(accountToCredentialId(credentialIdToAccount({ type: 'publish_token', accountId: 'a', name: 'airdrop' })))
      .toEqual({ type: 'publish_token', accountId: 'a', name: 'airdrop' });
    expect(accountToCredentialId('publish_token::account-a')).toBeNull();
    expect(accountToCredentialId('publish_token::a::airdrop::extra')).toBeNull();
    expect(accountToCredentialId('admin_token::account-a::airdrop')).toBeNull();
    // The existing scopes are untouched.
    expect(accountToCredentialId('messaging_bearer::ws::telegram')).toEqual({ type: 'messaging_bearer', workspaceId: 'ws', name: 'telegram' });
    expect(accountToCredentialId('source_bearer::ws::src')).toEqual({ type: 'source_bearer', workspaceId: 'ws', sourceId: 'src' });
  });
});

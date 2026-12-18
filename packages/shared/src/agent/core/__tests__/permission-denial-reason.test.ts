/**
 * POO-425 review L9: the model-facing reason for a DENIED permission
 * request. When the SessionManager's second line of defense resolves an
 * asking card as denied because the session is (or became) unattended, the
 * model must get the rule-12 unattended guidance — not the rule-07
 * 「User did not allow this」 for a card nobody ever saw.
 */
import { describe, it, expect } from 'bun:test';
import { permissionDenialReason, requestDeniedReason, unattendedRequestReason } from '../permission-decision.ts';

const SUBJECT = { kind: 'app_folder' as const, app: '微信' };
const GRANT = { session: true, project: true };

describe('permissionDenialReason (L9)', () => {
  it('uses the unattended guidance for computer_search when nobody can answer', () => {
    const reason = permissionDenialReason({ promptType: 'computer_search' }, false, 'User did not allow this.');
    expect(reason).toContain('Unattended session');
    expect(reason).toContain('whole computer');
  });

  it('uses the unattended guidance for catastrophic_command when nobody can answer', () => {
    const reason = permissionDenialReason({ promptType: 'catastrophic_command' }, undefined, 'User did not allow this.');
    expect(reason).toContain('Unattended session');
  });

  it('uses the unattended guidance for a subject-carrying local_folder_access', () => {
    const reason = permissionDenialReason(
      { promptType: 'local_folder_access', subject: SUBJECT, grant: GRANT },
      false,
      'User did not allow this.',
    );
    expect(reason).toContain('Unattended session');
    expect(reason).toContain('微信');
  });

  it('accepts a grant-only local_folder_access (legacy shape without subject)', () => {
    const reason = permissionDenialReason(
      { promptType: 'local_folder_access', folderKeys: ['~/Library/Containers/com.a'], grant: GRANT },
      false,
      'fallback',
    );
    expect(reason).toContain('Unattended session');
  });

  it('keeps the fallback for an ALLOWED-to-ask session (the user really denied)', () => {
    const reason = permissionDenialReason(
      { promptType: 'local_folder_access', subject: SUBJECT, grant: GRANT },
      true,
      'User did not allow this.',
    );
    expect(reason).toBe('User did not allow this.');
    expect(reason).not.toContain('Unattended');
  });

  it('keeps the fallback for ordinary card types even when unattended', () => {
    for (const promptType of ['bash', 'file_write', 'mcp_mutation', 'admin_approval']) {
      expect(permissionDenialReason({ promptType }, false, 'User denied permission'))
        .toBe('User denied permission');
    }
  });

  it('keeps the fallback for a subject-less, grant-less local_folder_access (per the L9 ruling)', () => {
    // The dispatch narrows the rule-12 rewrite to cards carrying
    // subject/grant; the bare legacy shape keeps the original text.
    expect(permissionDenialReason({ promptType: 'local_folder_access' }, false, 'fallback')).toBe('fallback');
    expect(
      permissionDenialReason({ promptType: 'local_folder_access', folderKeys: ['~/x'] }, false, 'fallback'),
    ).toBe('fallback');
  });
});

describe('catastrophic_command guidance (real-client e2e follow-up)', () => {
  // A denied `rm -rf ~/Downloads` used to get 「… ask the user where the file is」,
  // which reads as nonsense for a destructive command.
  it('a denied catastrophic command says it was not run and must not be worked around', () => {
    const reason = requestDeniedReason({ promptType: 'catastrophic_command' });
    expect(reason).toContain('it was not run');
    expect(reason).toContain('Do not run it again in this conversation');
    expect(reason).toContain('nothing was deleted or changed');
    expect(reason).not.toContain('where the file');
  });

  it('an unattended catastrophic command gets its own rule-12 text', () => {
    const reason = unattendedRequestReason({ promptType: 'catastrophic_command' });
    expect(reason).toContain('Unattended session');
    expect(reason).toContain('irreversible operation');
    expect(reason).toContain('it was not run');
  });

  it('other card types keep the target-aware texts', () => {
    expect(requestDeniedReason({ promptType: 'computer_search' })).toContain('the whole computer');
    expect(requestDeniedReason({ promptType: 'computer_search' })).toContain('Do not ask the user to attach or drag the file');
    expect(requestDeniedReason({ subject: SUBJECT })).toContain('微信');
    expect(unattendedRequestReason({ promptType: 'computer_search' })).toContain('whole computer');
  });
});

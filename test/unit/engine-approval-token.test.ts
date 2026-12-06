import { describe, expect, it } from 'vitest';

import { mintApprovalToken, verifyApprovalToken } from '../../src/engine/approval-token.js';

const SECRET = 'test-approval-secret';
const ACCOUNT = 'jinhong-sales';
const DRAFT = 'draft_abc123';
const HASH = '9f2c1a0b';

describe('engine approval tokens (stateless HMAC)', () => {
  it('mints and verifies a valid token', () => {
    const { token, expiresAt } = mintApprovalToken(SECRET, ACCOUNT, DRAFT, HASH, 900, 1_700_000_000_000);
    expect(token.startsWith('umat_')).toBe(true);
    expect(expiresAt).toBeGreaterThan(1_700_000_000_000);
    const result = verifyApprovalToken(SECRET, token, ACCOUNT, DRAFT, HASH, 1_700_000_000_000 + 1000);
    expect(result).toEqual({ ok: true, reason: 'ok' });
  });

  it('rejects an expired token', () => {
    const { token } = mintApprovalToken(SECRET, ACCOUNT, DRAFT, HASH, 10, 1_700_000_000_000);
    const result = verifyApprovalToken(SECRET, token, ACCOUNT, DRAFT, HASH, 1_700_000_011_000);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('expired');
  });

  it('rejects a tampered signature', () => {
    const { token } = mintApprovalToken(SECRET, ACCOUNT, DRAFT, HASH);
    const tampered = `${token.slice(0, -1)}${token.endsWith('0') ? '1' : '0'}`;
    expect(verifyApprovalToken(SECRET, tampered, ACCOUNT, DRAFT, HASH).reason).toBe('signature_mismatch');
  });

  it('rejects a token minted with a different secret', () => {
    const { token } = mintApprovalToken(SECRET, ACCOUNT, DRAFT, HASH);
    expect(verifyApprovalToken('other-secret', token, ACCOUNT, DRAFT, HASH).reason).toBe('signature_mismatch');
  });

  it('rejects a bogus token (approval-ledger bypass is impossible)', () => {
    const bogus = `umat_${Math.floor(Date.now() / 1000) + 900}_${'x'.repeat(48)}`;
    expect(verifyApprovalToken(SECRET, bogus, ACCOUNT, DRAFT, HASH).reason).toBe('signature_mismatch');
  });

  it('rejects tokens bound to a different draft or content hash', () => {
    const { token } = mintApprovalToken(SECRET, ACCOUNT, DRAFT, HASH);
    expect(verifyApprovalToken(SECRET, token, ACCOUNT, 'draft_other', HASH).reason).toBe('signature_mismatch');
    expect(verifyApprovalToken(SECRET, token, ACCOUNT, DRAFT, 'edited-hash').reason).toBe('signature_mismatch');
  });

  it('rejects malformed tokens', () => {
    expect(verifyApprovalToken(SECRET, 'garbage', ACCOUNT, DRAFT, HASH).reason).toBe('malformed');
    expect(verifyApprovalToken(SECRET, 'umat_no_signature', ACCOUNT, DRAFT, HASH).reason).toBe('malformed');
    expect(verifyApprovalToken(SECRET, 'umat_abc_0123456789'.padEnd(60, '0'), ACCOUNT, DRAFT, HASH).reason).toBe('malformed');
  });

  it('refuses to mint with an empty secret', () => {
    expect(() => mintApprovalToken('  ', ACCOUNT, DRAFT, HASH)).toThrow('APPROVAL_SECRET_EMPTY');
  });
});

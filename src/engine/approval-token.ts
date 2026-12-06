import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Engine-mode approval tokens.
 *
 * The stdio deployment mints single-use tokens from a local approval ledger
 * (src/cli/approve.ts + ApprovalService). The serverless engine has no shared
 * local filesystem, so tokens are stateless HMACs instead:
 *
 *   umat_<expiryUnix>_<hmacHex>
 *
 * where hmacHex = HMAC-SHA256(secret, "<account>|<draft>|<contentHash>|<expiry>")
 * truncated to 48 hex chars. The secret lives only in the server environment
 * (APPROVAL_TOKEN_SECRET, falling back to CONSOLE_SESSION_SECRET) and in the
 * human operator's approve CLI invocation — an AI agent can mint nothing.
 */

const TOKEN_PREFIX = 'umat_';
const HMAC_LENGTH = 48;
const DEFAULT_TTL_SECONDS = 15 * 60;
const MAX_TTL_SECONDS = 24 * 60 * 60;

export interface MintedToken {
  token: string;
  expiresAt: number;
}

export function mintApprovalToken(
  secret: string,
  accountId: string,
  draftId: string,
  contentHash: string,
  ttlSeconds: number = DEFAULT_TTL_SECONDS,
  now: number = Date.now(),
): MintedToken {
  if (secret.trim().length === 0) {
    throw new Error('APPROVAL_SECRET_EMPTY');
  }
  const ttl = Math.min(Math.max(Math.floor(ttlSeconds), 1), MAX_TTL_SECONDS);
  const expiry = Math.floor(now / 1000) + ttl;
  const signature = sign(secret, accountId, draftId, contentHash, expiry);
  return { token: `${TOKEN_PREFIX}${expiry}_${signature}`, expiresAt: expiry * 1000 };
}

export interface VerificationResult {
  ok: boolean;
  reason:
    | 'ok'
    | 'malformed'
    | 'expired'
    | 'signature_mismatch'
    | 'account_mismatch'
    | 'draft_mismatch'
    | 'content_mismatch';
}

export function verifyApprovalToken(
  secret: string,
  token: string,
  accountId: string,
  draftId: string,
  contentHash: string,
  now: number = Date.now(),
): VerificationResult {
  if (!token.startsWith(TOKEN_PREFIX)) {
    return { ok: false, reason: 'malformed' };
  }
  const rest = token.slice(TOKEN_PREFIX.length);
  const separator = rest.indexOf('_');
  if (separator <= 0) {
    return { ok: false, reason: 'malformed' };
  }
  const expiryPart = rest.slice(0, separator);
  const signature = rest.slice(separator + 1);
  if (!/^\d+$/.test(expiryPart) || signature.length !== HMAC_LENGTH) {
    return { ok: false, reason: 'malformed' };
  }
  const expiry = Number.parseInt(expiryPart, 10);
  if (expiry * 1000 <= now) {
    return { ok: false, reason: 'expired' };
  }
  const expected = sign(secret, accountId, draftId, contentHash, expiry);
  const a = Buffer.from(signature, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, reason: 'signature_mismatch' };
  }
  return { ok: true, reason: 'ok' };
}

function sign(secret: string, accountId: string, draftId: string, contentHash: string, expiry: number): string {
  return createHmac('sha256', secret).update(`${accountId}|${draftId}|${contentHash}|${expiry}`).digest('hex').slice(0, HMAC_LENGTH);
}

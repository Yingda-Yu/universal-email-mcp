import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Server-side session tokens for the admin console (P0-07).
 *
 * Replaces the ?token= URL login for production deployments: the browser
 * performs a password login once (CONSOLE_PASSWORD), the server issues an
 * HMAC-signed, expiring session cookie (HttpOnly, Secure, SameSite=Lax).
 * No session state is stored server-side (stateless signed tokens), which
 * fits serverless runtimes. Sessions are revocable by rotating
 * CONSOLE_SESSION_SECRET.
 */

export interface SessionClaims {
  /** subject — fixed value; reserved for per-user identities */
  sub: string;
  /** expiry, unix ms */
  exp: number;
}

const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours

function sign(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64url');
}

export function createSessionToken(secret: string, sub = 'owner', now = Date.now()): string {
  const claims: SessionClaims = { sub, exp: now + SESSION_TTL_MS };
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${payload}.${sign(payload, secret)}`;
}

export function verifySessionToken(secret: string, token: string, now = Date.now()): SessionClaims | null {
  const dot = token.lastIndexOf('.');
  if (dot <= 0) {
    return null;
  }
  const payload = token.slice(0, dot);
  const mac = token.slice(dot + 1);
  const expected = sign(payload, secret);
  try {
    if (!timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) {
      return null;
    }
  } catch {
    return null; // length mismatch
  }
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Partial<SessionClaims>;
    if (typeof claims.sub !== 'string' || typeof claims.exp !== 'number' || claims.exp <= now) {
      return null;
    }
    return { sub: claims.sub, exp: claims.exp };
  } catch {
    return null;
  }
}

/** Compare a presented password against the configured one (timing-safe). */
export function verifyConsolePassword(presented: string, configured: string): boolean {
  const a = Buffer.from(createHmac('sha256', 'ee-pw').update(presented).digest('hex'));
  const b = Buffer.from(createHmac('sha256', 'ee-pw').update(configured).digest('hex'));
  return timingSafeEqual(a, b);
}

export function extractSessionCookie(cookieHeader: string | null): string | null {
  if (cookieHeader === null) {
    return null;
  }
  for (const part of cookieHeader.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === 'ee_session') {
      return rest.join('=');
    }
  }
  return null;
}

export function sessionSetCookie(token: string): string {
  return `ee_session=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`;
}

export function sessionClearCookie(): string {
  return 'ee_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0';
}

export function renderLoginPage(error: string | null = null): string {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>登录 · Email Engine</title>
<style>
  body { font: 14px/1.5 system-ui, sans-serif; display: flex; min-height: 100vh; align-items: center; justify-content: center; background: #f4f6fa; }
  .box { background: #fff; border: 1px solid #d8dee8; border-radius: 10px; padding: 32px; width: 320px; }
  h1 { font-size: 18px; margin: 0 0 18px; }
  input { width: 100%; padding: 9px 10px; margin: 6px 0 14px; border: 1px solid #c8d2e0; border-radius: 6px; box-sizing: border-box; }
  button { width: 100%; padding: 9px; background: #10233f; color: #fff; border: 0; border-radius: 6px; font-size: 14px; cursor: pointer; }
  .err { color: #8f1d16; background: #fbe0de; padding: 8px 10px; border-radius: 6px; margin-bottom: 12px; font-size: 13px; }
</style></head><body>
<div class="box">
  <h1>Email Engine 管理后台</h1>
  ${error === null ? '' : `<div class="err">${error}</div>`}
  <form method="post" action="/console/login">
    <label for="password">控制台密码</label>
    <input id="password" name="password" type="password" autocomplete="current-password" required autofocus>
    <button type="submit">登录</button>
  </form>
</div></body></html>`;
}

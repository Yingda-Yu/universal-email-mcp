import { randomBytes } from 'node:crypto';

export function generateId(prefix: string, bytes = 12): string {
  return `${prefix}_${randomBytes(bytes).toString('hex')}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}

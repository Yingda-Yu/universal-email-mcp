/** Strict boolean / positive-integer env parsing shared by the engine. */

export function parseBooleanEnv(value: string | undefined, defaultValue: boolean): boolean {
  if (value === undefined || value.trim().length === 0) {
    return defaultValue;
  }
  const normalized = value.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) {
    return true;
  }
  if (['0', 'false', 'no', 'off'].includes(normalized)) {
    return false;
  }
  return defaultValue;
}

export function parsePositiveIntEnv(value: string | undefined, defaultValue: number, field: string): number {
  if (value === undefined || value.trim().length === 0) {
    return defaultValue;
  }
  if (!/^\d+$/.test(value.trim())) {
    throw new Error(`${field} must be a non-negative integer`);
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${field} must be greater than zero`);
  }
  return parsed;
}

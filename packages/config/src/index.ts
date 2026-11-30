/**
 * Parses a deployment flag passed as a text variable. Only `'true'` and `'false'` are accepted;
 * an unset flag takes the fallback. Anything else throws, so a typo in configuration fails loudly
 * instead of silently switching a feature off.
 */
export function flag(value: string | undefined, fallback = false): boolean {
  if (typeof fallback !== 'boolean') throw new TypeError('Flag fallback must be a boolean');
  if (value === undefined || value === '') return fallback;
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new Error(`Flag must be "true" or "false", received "${value}"`);
}

/** Reads a required text variable, failing with its name when it is missing. */
export function required(env: object, name: string): string {
  const value = (env as Record<string, unknown>)[name];
  if (typeof value !== 'string' || value.trim() === '')
    throw new Error(`${name} is not configured`);
  return value;
}

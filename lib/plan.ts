export function objectKeys(value: unknown, allowed: readonly string[], required: readonly string[] = []): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a plan object.');
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new Error(`Unknown plan property: ${key}`);
  for (const key of required) if (!(key in value)) throw new Error(`Missing plan property: ${key}`);
}

export function title(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || /[\u0000-\u001f\u007f]/u.test(value) || Buffer.byteLength(value) > 4096) {
    throw new Error('Use a nonempty title of at most 4096 UTF-8 bytes with no control characters.');
  }
  return value;
}

export function position(value: unknown): string {
  if (typeof value !== 'string' || !/^[\x21-\x7e]{1,256}$/.test(value)) throw new Error('Use a position with 1 to 256 visible ASCII characters.');
  return value;
}

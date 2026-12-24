export const KEY_PREFIX = "fsk_";
export const KEY_PATTERN = /^fsk_[A-Za-z0-9_-]{43}$/;
export const LABEL_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const SCHEME = "bearer ";

export interface KeyEntry {
  label: string;
  salt: string;
  sha256: string;
}

const hex = (bytes: Uint8Array): string => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

const unhex = (text: string): Uint8Array => Uint8Array.from(text.match(/../g) ?? [], (pair) => parseInt(pair, 16));

export async function digest(salt: string, key: string): Promise<string> {
  const saltBytes = unhex(salt);
  const keyBytes = new TextEncoder().encode(key);
  const input = new Uint8Array(saltBytes.length + keyBytes.length);
  input.set(saltBytes);
  input.set(keyBytes, saltBytes.length);
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", input)));
}

export function constantTimeEqual(a: string, b: string): boolean {
  let difference = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i % (b.length || 1));
  return difference === 0;
}

export async function matchKey(entries: KeyEntry[], key: string): Promise<string | null> {
  let found: string | null = null;
  for (const entry of entries) {
    if (constantTimeEqual(await digest(entry.salt, key), entry.sha256)) found = entry.label;
  }
  return found;
}

export function bearerKey(header: string | null): string | null {
  if (!header || !header.toLowerCase().startsWith(SCHEME)) return null;
  const key = header.slice(SCHEME.length).trim();
  return KEY_PATTERN.test(key) ? key : null;
}

export async function verify(db: D1Database, header: string | null): Promise<string | null> {
  const key = bearerKey(header);
  if (!key) return null;
  const rows = await db.prepare("SELECT label, salt, sha256 FROM api_keys WHERE revoked IS NULL").all<KeyEntry>();
  return matchKey(rows.results, key);
}

export async function labelActive(db: D1Database, label: string): Promise<boolean> {
  if (!LABEL_PATTERN.test(label)) return false;
  return (await db.prepare("SELECT 1 AS active FROM api_keys WHERE label = ? AND revoked IS NULL").bind(label).first()) !== null;
}

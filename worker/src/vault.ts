const VERSION = "v1";
const HKDF_INFO = "flatsearch-account-vault-v1";
const MIN_SECRET_LENGTH = 32;
const IV_BYTES = 12;

export class VaultError extends Error {}

const encoder = new TextEncoder();

function toBase64Url(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): Uint8Array {
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}

async function deriveKey(secret: string | undefined): Promise<CryptoKey> {
  if (!secret || secret.length < MIN_SECRET_LENGTH) {
    throw new VaultError(`ACCOUNT_ENC_KEY is not set or shorter than ${MIN_SECRET_LENGTH} characters.`);
  }
  const material = await crypto.subtle.importKey("raw", encoder.encode(secret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: encoder.encode(HKDF_INFO) },
    material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

const aad = (keyLabel: string, site: string): Uint8Array => encoder.encode(`${keyLabel}:${site}`);

export async function seal(secret: string | undefined, keyLabel: string, site: string, value: unknown): Promise<string> {
  const key = await deriveKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const cipher = new Uint8Array(await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: aad(keyLabel, site) }, key, encoder.encode(JSON.stringify(value))));
  const packed = new Uint8Array(iv.length + cipher.length);
  packed.set(iv);
  packed.set(cipher, iv.length);
  return `${VERSION}.${toBase64Url(packed)}`;
}

export async function unseal<T>(secret: string | undefined, keyLabel: string, site: string, blob: string): Promise<T> {
  const key = await deriveKey(secret);
  const [version, body] = blob.split(".");
  if (version !== VERSION || !body) throw new VaultError("The stored account blob has an unknown format.");
  try {
    const packed = fromBase64Url(body);
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: packed.slice(0, IV_BYTES), additionalData: aad(keyLabel, site) }, key, packed.slice(IV_BYTES));
    return JSON.parse(new TextDecoder().decode(plain)) as T;
  } catch {
    throw new VaultError("The stored account blob cannot be opened with this key, label and site.");
  }
}

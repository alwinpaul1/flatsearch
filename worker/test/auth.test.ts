import { createHash, randomBytes } from "node:crypto";
import { expect, test } from "vitest";

import { bearerKey, constantTimeEqual, digest, matchKey } from "../src/auth";

const newKey = () => `fsk_${randomBytes(32).toString("base64url")}`;

function entry(label: string, key: string) {
  const salt = randomBytes(16).toString("hex");
  return { label, salt, sha256: createHash("sha256").update(Buffer.from(salt, "hex")).update(key).digest("hex") };
}

test("digest matches the admin script's salted sha256", async () => {
  const key = newKey();
  const stored = entry("friend", key);
  expect(await digest(stored.salt, key)).toBe(stored.sha256);
  expect(JSON.stringify(stored)).not.toContain(key);
});

test("only the right key matches its label", async () => {
  const key = newKey();
  const entries = [entry("other", newKey()), entry("friend", key)];
  expect(await matchKey(entries, key)).toBe("friend");
  expect(await matchKey(entries, newKey())).toBeNull();
  expect(await matchKey([], key)).toBeNull();
});

test("bearer header parsing rejects malformed keys", () => {
  const key = newKey();
  expect(bearerKey(`Bearer ${key}`)).toBe(key);
  expect(bearerKey(`bearer ${key}`)).toBe(key);
  expect(bearerKey(key)).toBeNull();
  expect(bearerKey("Bearer fsk_wrong")).toBeNull();
  expect(bearerKey(`Bearer ${key}x`)).toBeNull();
  expect(bearerKey(null)).toBeNull();
});

test("constant time comparison", () => {
  expect(constantTimeEqual("abc", "abc")).toBe(true);
  expect(constantTimeEqual("abc", "abd")).toBe(false);
  expect(constantTimeEqual("abc", "abcd")).toBe(false);
  expect(constantTimeEqual("abc", "")).toBe(false);
});

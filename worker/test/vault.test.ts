import { expect, test } from "vitest";

import { seal, unseal, VaultError } from "../src/vault";

const SECRET = "x".repeat(40);

test("a sealed blob round-trips and does not contain the plaintext", async () => {
  const blob = await seal(SECRET, "me", "wggesucht", { access_token: "abc123" });
  expect(blob).not.toContain("abc123");
  expect(await unseal(SECRET, "me", "wggesucht", blob)).toEqual({ access_token: "abc123" });
});

test("two seals of the same value differ", async () => {
  expect(await seal(SECRET, "me", "wggesucht", { a: 1 })).not.toBe(await seal(SECRET, "me", "wggesucht", { a: 1 }));
});

test("a blob cannot move to another key label, another site, or open with another secret", async () => {
  const blob = await seal(SECRET, "me", "wggesucht", { a: 1 });
  await expect(unseal(SECRET, "friend", "wggesucht", blob)).rejects.toBeInstanceOf(VaultError);
  await expect(unseal(SECRET, "me", "kleinanzeigen", blob)).rejects.toBeInstanceOf(VaultError);
  await expect(unseal("y".repeat(40), "me", "wggesucht", blob)).rejects.toBeInstanceOf(VaultError);
});

test("a tampered blob and a missing secret are refused", async () => {
  const blob = await seal(SECRET, "me", "wggesucht", { a: 1 });
  const flipped = blob.slice(0, -2) + (blob.endsWith("AA") ? "BB" : "AA");
  await expect(unseal(SECRET, "me", "wggesucht", flipped)).rejects.toBeInstanceOf(VaultError);
  await expect(seal(undefined, "me", "wggesucht", {})).rejects.toBeInstanceOf(VaultError);
  await expect(seal("short", "me", "wggesucht", {})).rejects.toBeInstanceOf(VaultError);
});

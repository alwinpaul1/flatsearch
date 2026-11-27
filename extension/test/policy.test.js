import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { MAX_TEXT, PolicyError, plan } from "../policy.js";

const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));

test("operations build fixed URLs on the two sites only", () => {
  assert.equal(plan("wgg.list", { page: 1, limit: 25 }).url, "/api/conversations/user/{uid}?page=1&limit=25&language=de&filter_type=0");
  assert.equal(plan("wgg.read", { id: "50000001" }).url, "/api/conversations/50000001/user/{uid}?language=de");
  assert.equal(plan("wgg.unread", {}).url, "/api/conversations/users/{uid}/unread");
  assert.equal(plan("ka.list", { page: 0, size: 25 }).url,
    "https://gateway.kleinanzeigen.de/messagebox/api/users/{uid}/conversations?page=0&size=25");
  assert.equal(plan("ka.read", { id: "1abc:2def:xyz" }).url,
    "https://gateway.kleinanzeigen.de/messagebox/api/users/{uid}/conversations/1abc%3A2def%3Axyz?warnPhoneNumber=true&warnEmail=true&warnBankDetails=true");
  assert.equal(plan("wgg.session", {}).url, null);
});

test("send operations carry the text and nothing the caller chose freely", () => {
  const reply = plan("wgg.reply", { id: "50000001", ad_id: "1234567", ad_type: "0", text: "Hallo" });
  assert.equal(reply.method, "PUT");
  assert.equal(reply.url, "/ajax/conversations.php?action=conversations&conversation_id=50000001&ad_id=1234567&conversation_ad_type=0");
  assert.deepEqual(reply.body, { text: "Hallo", extra: {} });
  const contact = plan("wgg.contact", { ad_id: "1234567", text: "Hallo", url: "https://evil.example/", method: "DELETE" });
  assert.equal(contact.method, "POST");
  assert.equal(contact.url, "/ajax/conversations.php?action=conversations");
  assert.deepEqual(contact.body.extra, { ad_type: "0", ad_id: "1234567" });
  const answer = plan("ka.reply", { id: "a:b", text: "Hallo", credentials: "omit" });
  assert.equal(answer.method, "POST");
  assert.equal(answer.credentials, "omit");
});

test("unknown operations and raw requests are refused", () => {
  for (const op of ["fetch", "wgg.delete", "", "__proto__", "constructor", "toString", null, 7]) {
    assert.throws(() => plan(op, { url: "https://www.wg-gesucht.de/mein-wg-gesucht.html" }), PolicyError);
  }
  for (const args of [null, [], "x", 3]) assert.throws(() => plan("wgg.unread", args), PolicyError);
});

test("ids cannot smuggle paths, queries or other hosts", () => {
  for (const id of ["1/../../ajax/users.php", "1?action=x", "1#x", "", "abc", "1 2", "12345678901234567890123", "../1"]) {
    assert.throws(() => plan("wgg.read", { id }), PolicyError);
  }
  for (const id of ["a/b", "a?b", "a#b", "a b", "", "x".repeat(121), "a%2Fb", "..\\x", "a&b=c"]) {
    assert.throws(() => plan("ka.read", { id }), PolicyError);
  }
  for (const ad of ["12345", "1234567&x=1", "//evil.example", "1234567890123"]) {
    assert.throws(() => plan("wgg.contact", { ad_id: ad, text: "Hallo" }), PolicyError);
    assert.throws(() => plan("wgg.reply", { id: "1", ad_id: ad, ad_type: "0", text: "Hallo" }), PolicyError);
  }
  assert.throws(() => plan("wgg.reply", { id: "1", ad_id: "1234567", ad_type: "0&x=1", text: "Hallo" }), PolicyError);
});

test("paging and text limits", () => {
  for (const page of [0, 41, 1.5, "1", null, -1]) assert.throws(() => plan("wgg.list", { page, limit: 25 }), PolicyError);
  for (const limit of [0, 51, "25"]) assert.throws(() => plan("wgg.list", { page: 1, limit }), PolicyError);
  for (const text of ["", "   ", "x".repeat(MAX_TEXT + 1), null, 5, ["a"]]) {
    assert.throws(() => plan("wgg.contact", { ad_id: "1234567", text }), PolicyError);
    assert.throws(() => plan("ka.reply", { id: "a:b", text, credentials: "omit" }), PolicyError);
  }
});

test("a Kleinanzeigen reply needs a known credentials mode so it is never retried", () => {
  for (const credentials of [undefined, null, "", "same-origin", "auto"]) {
    assert.throws(() => plan("ka.reply", { id: "a:b", text: "Hallo", credentials }), PolicyError);
  }
});

test("the manifest asks for the three hosts and no message entry points", () => {
  assert.deepEqual(manifest.host_permissions.sort(), [
    "https://gateway.kleinanzeigen.de/*", "https://www.kleinanzeigen.de/*", "https://www.wg-gesucht.de/*",
  ]);
  assert.deepEqual(manifest.permissions.sort(), ["alarms", "nativeMessaging", "scripting", "storage"]);
  for (const key of ["externally_connectable", "content_scripts", "web_accessible_resources", "optional_host_permissions"]) {
    assert.equal(manifest[key], undefined);
  }
  const background = readFileSync(new URL("../background.js", import.meta.url), "utf8");
  for (const entry of ["onMessageExternal", "onConnectExternal", "runtime.onMessage", "runtime.onConnect.", "cookies."]) {
    assert.equal(background.includes(entry), false, entry);
  }
});

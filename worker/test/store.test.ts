import { expect, test } from "vitest";

import { MAX_STATUSES, SEEN_DAYS, Store, StoreFull } from "../src/store";
import { fakeD1 } from "./helpers/d1";

test("seen ads are remembered per key and reported new only once", async () => {
  const { db } = fakeD1();
  const mine = new Store(db, "me");
  const ids = Array.from({ length: 200 }, (_, n) => String(1_000_000 + n));
  expect((await mine.markSeen("kleinanzeigen", ids)).size).toBe(200);
  expect((await mine.markSeen("kleinanzeigen", ids)).size).toBe(0);
  expect((await new Store(db, "friend").markSeen("kleinanzeigen", ids.slice(0, 3))).size).toBe(3);
  expect((await mine.markSeen("wggesucht", ids.slice(0, 3))).size).toBe(3);
});

test("seen ads older than the retention window are pruned, for that key only", async () => {
  const { db, raw } = fakeD1();
  const old = Date.now() / 1000 - (SEEN_DAYS + 1) * 86_400;
  const insert = raw.prepare("INSERT INTO ad_seen (owner, site, id, first_seen) VALUES (?, ?, ?, ?)");
  insert.run("me", "kleinanzeigen", "111111", old);
  insert.run("me", "wggesucht", "222222", Date.now() / 1000 - 86_400);
  insert.run("friend", "kleinanzeigen", "111111", old);
  await new Store(db, "me").markSeen("kleinanzeigen", ["333333"]);
  const rows = raw.prepare("SELECT owner, id FROM ad_seen ORDER BY owner, id").all().map((r: any) => `${r.owner}:${r.id}`);
  expect(rows).toEqual(["friend:111111", "me:222222", "me:333333"]);
});

test("the age index exists so pruning does not scan a key's whole history", () => {
  const { raw } = fakeD1();
  const plan = raw.prepare("EXPLAIN QUERY PLAN DELETE FROM ad_seen WHERE owner = ? AND first_seen < ?").all()
    .map((row: any) => row.detail).join(" ");
  expect(plan).toContain("ad_seen_owner_first_seen");
});

test("statuses are replaced in place and capped per key", async () => {
  const { db, raw } = fakeD1();
  const mine = new Store(db, "me");
  await mine.setStatus("wggesucht", "1234567", "contacted", "first");
  await mine.setStatus("wggesucht", "1234567", "viewing", "second");
  expect(await mine.getStatus("wggesucht", "1234567")).toMatchObject({ status: "viewing", note: "second" });
  expect(await mine.allStatus()).toHaveLength(1);
  const insert = raw.prepare("INSERT INTO ad_status (owner, site, id, status, note, updated) VALUES ('me', 'kleinanzeigen', ?, 'x', '', 1)");
  for (let n = 1; n < MAX_STATUSES; n++) insert.run(String(2_000_000 + n));
  await expect(mine.setStatus("kleinanzeigen", "9999999", "x", "")).rejects.toBeInstanceOf(StoreFull);
  await mine.setStatus("wggesucht", "1234567", "declined", "still editable at the cap");
  expect((await mine.getStatus("wggesucht", "1234567"))?.status).toBe("declined");
  await new Store(db, "friend").setStatus("kleinanzeigen", "9999999", "x", "");
  expect(await mine.clearStatus("wggesucht", "1234567")).toBe(true);
  await mine.setStatus("kleinanzeigen", "9999999", "x", "");
  expect(await mine.allStatus()).toHaveLength(MAX_STATUSES);
});

test("hostile ids and notes are stored as data", async () => {
  const { db, raw } = fakeD1();
  const mine = new Store(db, "me");
  await mine.setStatus("wggesucht", "1'); DROP TABLE ad_status; --", "x' OR '1'='1", "\"; DELETE FROM api_keys; --");
  await mine.markSeen("wggesucht", ["1'); DROP TABLE ad_seen; --"]);
  expect((await mine.allStatus("x' OR '1'='1"))).toHaveLength(1);
  expect(raw.prepare("SELECT COUNT(*) AS n FROM ad_seen").get()).toEqual({ n: 1 });
});

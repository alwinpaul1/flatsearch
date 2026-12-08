import { expect, test } from "vitest";

import { d1LinkIndex } from "../src/linkIndex";
import { fakeD1 } from "./helpers/d1";

test("the D1 link index returns a label until it expires, then drops it on the next write", async () => {
  const store = fakeD1();
  const clock = { at: 1_000_000 };
  const index = d1LinkIndex(store.db, () => clock.at);
  await index.put("setup:a", "anna", { expirationTtl: 60 });
  expect(await index.get("setup:a")).toBe("anna");
  clock.at += 61_000;
  expect(await index.get("setup:a")).toBeNull();
  await index.put("ticket:b", "ben", { expirationTtl: 60 });
  expect(store.raw.prepare("SELECT key FROM link_index").all()).toEqual([{ key: "ticket:b" }]);
});

test("putting a key again replaces its label and expiry, and delete removes it", async () => {
  const store = fakeD1();
  const index = d1LinkIndex(store.db, () => 5_000);
  await index.put("ticket:c", "anna", { expirationTtl: 10 });
  await index.put("ticket:c", "ben", { expirationTtl: 20 });
  expect(await index.get("ticket:c")).toBe("ben");
  await index.delete("ticket:c");
  expect(await index.get("ticket:c")).toBeNull();
});

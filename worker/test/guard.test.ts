import { expect, test } from "vitest";

import { bodyProblem, MAX_BATCH, MAX_JSON_DEPTH } from "../src/guard";

const bytes = (text: string) => new TextEncoder().encode(text);

test("ordinary requests pass", () => {
  expect(bodyProblem(bytes(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "search_listings", arguments: { property_types: ["flat"], exclude_keywords: ["a", "b"] } } })))).toBeNull();
  expect(bodyProblem(bytes(""))).toBeNull();
  expect(bodyProblem(bytes(JSON.stringify({ text: "[[[[{{{{".repeat(100), quoted: "\\\"[[[[" })))).toBeNull();
});

test("deeply nested bodies are refused", () => {
  expect(bodyProblem(bytes("[".repeat(MAX_JSON_DEPTH) + "]".repeat(MAX_JSON_DEPTH)))).toBeNull();
  expect(bodyProblem(bytes("[".repeat(MAX_JSON_DEPTH + 1)))).toMatch(/nested/);
  expect(bodyProblem(bytes('{"a":'.repeat(200_000)))).toMatch(/nested/);
});

test("oversized batches are refused", () => {
  const message = { jsonrpc: "2.0", id: 1, method: "ping" };
  expect(bodyProblem(bytes(JSON.stringify(Array(MAX_BATCH).fill(message))))).toBeNull();
  expect(bodyProblem(bytes(JSON.stringify(Array(MAX_BATCH + 1).fill(message))))).toMatch(/too many/);
});

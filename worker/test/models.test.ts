import { expect, test } from "vitest";
import { z } from "zod";

import * as models from "../src/models";

const closedObjects = (node: unknown, path: string): string[] => {
  if (Array.isArray(node)) return node.flatMap((item, index) => closedObjects(item, `${path}[${index}]`));
  if (typeof node !== "object" || node === null) return [];
  const own = (node as Record<string, unknown>).additionalProperties === false ? [path] : [];
  return [...own, ...Object.entries(node).flatMap(([key, value]) => closedObjects(value, `${path}.${key}`))];
};

test("no output schema forbids extra fields, so a client holding an older schema accepts new ones", () => {
  const schemas = Object.entries(models).flatMap(([name, value]) => (value instanceof z.ZodObject ? [[name, value] as const] : []));
  expect(schemas.length).toBeGreaterThan(10);
  const closed = schemas.flatMap(([name, schema]) => closedObjects(z.toJSONSchema(schema, { io: "output" }), name));
  expect(closed).toEqual([]);
});

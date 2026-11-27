#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DATABASE = process.env.FLATSEARCH_DB || "flatsearch-db";
const LABEL = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const LOCAL_WRANGLER = join(ROOT, "node_modules", ".bin", "wrangler");
const WRANGLER = process.env.WRANGLER || (existsSync(LOCAL_WRANGLER) ? LOCAL_WRANGLER : "wrangler");

const args = process.argv.slice(2);
const target = args.includes("--local") ? "--local" : "--remote";
const [command, label] = args.filter((a) => a !== "--local");

function fail(message) {
  console.error(message);
  process.exit(1);
}

function sql(statement) {
  let output;
  try {
    output = execFileSync(WRANGLER, ["d1", "execute", DATABASE, target, "--json", "--command", statement],
      { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    fail(`wrangler d1 execute failed:\n${error.stderr || error.message}`);
  }
  return JSON.parse(output.slice(output.indexOf("[")))[0];
}

const now = () => new Date().toISOString().slice(0, 19) + "Z";

function checked(value) {
  if (!LABEL.test(value ?? "")) fail("label must be 1 to 32 characters: lowercase letters, digits, '-' or '_'");
  return value;
}

if (command === "add") {
  const name = checked(label);
  if (sql(`SELECT 1 FROM api_keys WHERE label = '${name}' AND revoked IS NULL`).results.length) {
    fail(`an active key labelled '${name}' exists; revoke it first`);
  }
  const key = `fsk_${randomBytes(32).toString("base64url")}`;
  const salt = randomBytes(16).toString("hex");
  const hash = createHash("sha256").update(Buffer.from(salt, "hex")).update(key).digest("hex");
  sql(`INSERT INTO api_keys (label, salt, sha256, created) VALUES ('${name}', '${salt}', '${hash}', '${now()}')`);
  console.log(key);
} else if (command === "revoke") {
  const name = checked(label);
  const changed = sql(`UPDATE api_keys SET revoked = '${now()}' WHERE label = '${name}' AND revoked IS NULL RETURNING id`).results;
  if (!changed.length) fail(`no active key labelled '${name}'`);
  console.log(`revoked ${name}`);
} else if (command === "list") {
  for (const row of sql("SELECT label, created, revoked FROM api_keys ORDER BY id").results) {
    console.log(`${row.label}\tcreated ${row.created}\t${row.revoked ? `revoked ${row.revoked}` : "active"}`);
  }
} else {
  fail("usage: npm run keys -- add <label> | revoke <label> | list   (append --local for the wrangler dev database)");
}

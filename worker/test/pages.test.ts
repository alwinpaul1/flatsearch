import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { decodeHTML } from "entities";
import { expect, test } from "vitest";

import type { SetupView } from "../pages/types";
import { renderJoinPage, renderOutcomePage, renderSetupPage, renderSignInPage, STYLE } from "../src/generated/pages.mjs";
import { page } from "../src/setup";

const WORKER = join(dirname(fileURLToPath(import.meta.url)), "..");
const HOSTILE = `"><img src=x onerror=alert(1)>'&</b></style></title><script>alert(2)</script>`;
const ACTIVE = /<script|<img|<link|<iframe|<object|<embed|<astro-|data-astro|<[a-z][^<>]*\s(?:src|style|on[a-z]+)=|javascript:/i;

const withoutAttributeValues = (html: string): string => html.replace(/="[^"]*"/g, '=""');
const withoutStyle = (html: string): string => html.replace(/<style>[\s\S]*?<\/style>/, "");
const attribute = (html: string, name: string): string => decodeHTML(new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1] ?? "");

const VIEWS: SetupView[] = [
  { kind: "is24", way: "password", browser: false, maxEmail: 254, maxPassword: 1024 },
  { kind: "is24", way: "cookies", browser: true, maxEmail: 254, maxPassword: 1024 },
  { kind: "is24Code", channel: "sms" },
  { kind: "is24Code", channel: "email" },
  { kind: "browserFirst", opened: true, chained: true },
  { kind: "browserFirst", opened: false, chained: false },
  { kind: "upload" },
];

const signIn = (invited: boolean): Promise<string> => renderSignInPage({
  title: HOSTILE, clientName: HOSTILE, returnPlace: HOSTILE, error: HOSTILE, name: HOSTILE, invited, action: "/authorize",
  hidden: [["state", HOSTILE], ["client_id", HOSTILE]], maxName: 64,
});

async function strictPages(): Promise<string[]> {
  const pages: string[] = [];
  for (const view of VIEWS) {
    for (const optional of [true, false]) {
      pages.push(await renderSetupPage({ title: HOSTILE, site: view.kind.startsWith("is24") ? "immoscout" : "wggesucht", error: HOSTILE, optional, step: HOSTILE, view }));
    }
  }
  pages.push(await renderOutcomePage({ title: HOSTILE, good: false, heading: HOSTILE, text: HOSTILE, onward: HOSTILE }));
  pages.push(await renderOutcomePage({ title: "Connected", good: true, heading: "Connected", text: "Done." }));
  pages.push(await signIn(true), await signIn(false));
  return pages;
}

test("every setup, outcome and sign-in page from Astro carries one style block, no script and no Astro runtime markup", async () => {
  const csp = (await page(200, "")).headers.get("Content-Security-Policy") as string;
  const hash = createHash("sha256").update(STYLE).digest("base64");
  expect(csp).toBe(`default-src 'none'; style-src 'sha256-${hash}'; font-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`);
  const pages = await strictPages();
  expect(pages).toHaveLength(VIEWS.length * 2 + 4);
  for (const html of pages) {
    expect(html.startsWith("<!DOCTYPE html><html lang=\"en\"><head>")).toBe(true);
    const styles = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)];
    expect(html.match(/<style/g)).toHaveLength(1);
    expect(styles).toHaveLength(1);
    expect(styles[0][1]).toBe(STYLE);
    expect(createHash("sha256").update(styles[0][1]).digest("base64")).toBe(hash);
    expect(withoutAttributeValues(withoutStyle(html))).not.toMatch(ACTIVE);
    expect(html).not.toMatch(/https?:\/\/(?!chromewebstore\.google\.com\/)/);
    expect(html).toContain("prefers-color-scheme:dark");
  }
});

test("a hostile value is escaped in the text and in the attributes of the setup, outcome and sign-in pages", async () => {
  for (const html of await strictPages()) {
    if (!html.includes("alert")) continue;
    const body = withoutStyle(html);
    expect(withoutAttributeValues(body)).not.toMatch(/<\/b><\/style>|<\/title><script|'&<\/b>/);
    expect(withoutAttributeValues(body)).not.toMatch(ACTIVE);
    expect(body).toContain("&lt;img src=x onerror=alert(1)&gt;&#39;&amp;&lt;/b&gt;&lt;/style&gt;&lt;/title&gt;&lt;script&gt;alert(2)&lt;/script&gt;");
    for (const value of body.match(/="[^"]*"/g) ?? []) expect(value.slice(2, -1)).not.toContain('"');
    expect(withoutAttributeValues(body).match(/<title>/g)).toHaveLength(1);
    expect(withoutAttributeValues(body).match(/<\/title>/g)).toHaveLength(1);
  }
  const setup = await renderSetupPage({ title: "t", site: "kleinanzeigen", error: HOSTILE, optional: true, step: HOSTILE, view: { kind: "upload" } });
  expect(setup).toContain(`<p class="notice" role="alert">&quot;&gt;&lt;img src=x onerror=alert(1)&gt;`);
  expect(setup).toContain(`<p class="lead">&quot;&gt;&lt;img src=x onerror=alert(1)&gt;`);
  const form = await signIn(false);
  expect(attribute(form, "state")).toBe(HOSTILE);
  expect(attribute(form, "client_id")).toBe(HOSTILE);
  expect(decodeHTML(/id="name"[^>]* value="([^"]*)"/.exec(form)?.[1] ?? "")).toBe(HOSTILE);
  expect(form).toContain(`<b>&quot;&gt;&lt;img src=x onerror=alert(1)&gt;`);
  const outcome = await renderOutcomePage({ title: "t", good: false, heading: "h", text: "x", onward: HOSTILE });
  expect(decodeHTML(/<a class="quiet" href="([^"]*)"/.exec(outcome)?.[1] ?? "")).toBe(HOSTILE);
});

test("the join page from Astro keeps its two scripts, its stylesheet link and escaped fallback commands", async () => {
  const commands = { claudeCode: HOSTILE, codex: HOSTILE, codexLogin: HOSTILE, mcpRemote: HOSTILE, agent: HOSTILE };
  const html = await renderJoinPage({ server: HOSTILE, code: HOSTILE, expires: HOSTILE, commands, json: "{\"a\":1}", assets: "/join/assets/" });
  expect(html).toContain(`<script id="join-data" type="application/json">{"a":1}</script><script type="module" src="/join/assets/join.js"></script></body></html>`);
  expect(html).toContain(`<link rel="stylesheet" href="/join/assets/join.css">`);
  expect(html.match(/<script/g)).toHaveLength(2);
  expect(html.match(/<link/g)).toHaveLength(1);
  expect(html.match(/<pre>/g)).toHaveLength(6);
  expect(html).not.toMatch(/<img|<style|<astro-|data-astro|<script>|<[a-z][^<>]*\s(?:style|on[a-z]+)=/i);
});

test("the Astro sources declare no style, script or client directive outside the two allowed places", () => {
  const files = (readdirSync(join(WORKER, "pages"), { recursive: true }) as string[]).filter((name) => name.endsWith(".astro"));
  expect(files.length).toBeGreaterThan(10);
  for (const name of files) {
    const source = readFileSync(join(WORKER, "pages", name), "utf8");
    expect(source, name).not.toMatch(/client:|define:vars|transition:|\sstyle=|<link(?! rel="stylesheet" href=\{`\$\{assets\}join\.css`\}>)/);
    expect(source.match(/<style/g) ?? [], name).toEqual(name === "Layout.astro" ? ["<style"] : []);
    expect(source.match(/<script/g) ?? [], name).toEqual(name === "JoinPage.astro" ? ["<script", "<script"] : []);
  }
  expect(readFileSync(join(WORKER, "pages", "Layout.astro"), "utf8")).toContain("<style is:inline set:html={STYLE}></style>");
  const join_ = readFileSync(join(WORKER, "pages", "JoinPage.astro"), "utf8");
  expect(join_).toContain(`<script is:inline id="join-data" type="application/json" set:html={json}></script>`);
  expect(join_).toContain("<script is:inline type=\"module\" src={`${assets}join.js`}></script>");
});

test("the compiled pages bundle is self-contained and names no local path", () => {
  const bundle = readFileSync(join(WORKER, "src", "generated", "pages.mjs"), "utf8");
  expect(bundle).not.toMatch(/^\s*import\s/m);
  expect(bundle).not.toMatch(/\brequire\(|from "node:|\/Users\/|\/home\//);
  expect(bundle).not.toContain(WORKER);
});

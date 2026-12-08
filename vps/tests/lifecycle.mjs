#!/usr/bin/env -S node --openssl-legacy-provider
import { execFileSync } from "node:child_process";
import { createCipheriv } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const WebSocket = createRequire(join(ROOT, "worker", "package.json"))("ws");
const WORKER = process.env.FLATSEARCH_URL ?? "https://flatsearch.alwinpaul.me";
const VIEWER = process.env.FLATSEARCH_LOGIN_URL ?? "https://flatsearch-login.alwinpaul.me";
const VPS = process.env.FLATSEARCH_VPS ?? "openclaw-vps";
const KEY = process.env.FLATSEARCH_MCP_KEY ?? "";
const SITES = ["kleinanzeigen", "wggesucht", "immoscout"];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function vps(command) {
  return execFileSync("ssh", [VPS, command], { encoding: "utf8" }).trim();
}

function measure() {
  const text = vps(
    "echo containers=$(docker ps -a --filter label=fsb -q | wc -l) chrome=$(for p in $(cat /sys/fs/cgroup/fsb.slice/*/cgroup.procs 2>/dev/null); do cat /proc/$p/comm 2>/dev/null; done | grep -c chrome) "
    + "slice_mb=$(( $(systemctl show fsb.slice -p MemoryCurrent --value) / 1048576 )) "
    + "slice_rss_mb=$(awk '/^(anon|shmem) / {s+=$2} END {print int(s/1048576)}' /sys/fs/cgroup/fsb.slice/memory.stat) "
    + "units=$(systemctl list-units 'fsb-slot@*' --no-legend --all | wc -l) envfiles=$(ls /run/fsb | wc -l) "
    + "available_mb=$(awk '/MemAvailable/ {print int($2/1024)}' /proc/meminfo)",
  );
  return Object.fromEntries(text.split(" ").map((pair) => pair.split("=")).map(([name, value]) => [name, Number(value)]));
}

function peaks() {
  return vps("for f in /sys/fs/cgroup/fsb.slice/docker-*.scope; do n=$(docker ps --no-trunc --filter label=fsb --format '{{.ID}} {{.Names}}' | grep \"$(basename $f .scope | cut -c8-)\" | cut -d' ' -f2); "
    + "[ -n \"$n\" ] && echo \"$n now=$(( $(cat $f/memory.current) / 1048576 ))MB peak=$(( $(cat $f/memory.peak) / 1048576 ))MB procs=$(cat $f/pids.current)\"; done; true");
}

async function tool(name, args) {
  const response = await fetch(`${WORKER}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const text = await response.text();
  const line = text.split("\n").find((row) => row.startsWith("data: ")) ?? text;
  return JSON.parse(JSON.parse(line.replace(/^data: /, "")).result.content[0].text);
}

class Viewer {
  constructor(cookie) {
    this.cookie = cookie;
    this.socket = null;
  }

  static async fromSetupLink(url) {
    const pressed = await fetch(url, { method: "POST", redirect: "manual", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "method=browser" });
    const ticketUrl = pressed.headers.get("location") ?? "";
    if (pressed.status !== 303 || !ticketUrl.startsWith(`${VIEWER}/t/`)) throw new Error(`setup page answered ${pressed.status}`);
    const redeemed = await fetch(ticketUrl, { redirect: "manual" });
    const cookie = (redeemed.headers.get("set-cookie") ?? "").split(";")[0];
    if (redeemed.status !== 303 || !cookie.startsWith("__Host-fsb=")) throw new Error(`viewer answered ${redeemed.status}`);
    return new Viewer(cookie);
  }

  static async open(site) {
    const { url } = await tool("account_login", { site });
    return Viewer.fromSetupLink(url);
  }

  async state() {
    const response = await fetch(`${VIEWER}/api/state`, { headers: { Cookie: this.cookie } });
    return response.ok ? response.json() : { phase: `http ${response.status}`, steps: [] };
  }

  async command(action, site) {
    const response = await fetch(`${VIEWER}/api/command`, {
      method: "POST", headers: { Cookie: this.cookie, Origin: VIEWER, "Content-Type": "application/json" }, body: JSON.stringify(site ? { action, site } : { action }),
    });
    return response.status;
  }

  async until(test, seconds, label) {
    const started = Date.now();
    for (;;) {
      const view = await this.state();
      if (test(view)) return { view, seconds: Math.round((Date.now() - started) / 100) / 10 };
      if (Date.now() - started > seconds * 1000) throw new Error(`${label}: not reached in ${seconds}s, last ${JSON.stringify(view)}`);
      await sleep(500);
    }
  }

  ready(seconds = 60) {
    return this.until((view) => view.phase === "ready" && view.steps.some((step) => step.state === "signing_in"), seconds, "ready");
  }

  ended(seconds = 60) {
    return this.until((view) => view.phase === "ended", seconds, "ended");
  }

  async connect() {
    const { password } = await this.state();
    const socket = new WebSocket(`${VIEWER.replace("https:", "wss:")}/api/vnc`, { headers: { Cookie: this.cookie, Origin: VIEWER } });
    this.socket = socket;
    let buffered = Buffer.alloc(0);
    let wake = () => {};
    let failure = null;
    this.received = 0;
    socket.on("message", (data) => {
      buffered = Buffer.concat([buffered, data]);
      this.received += data.length;
      wake();
    });
    socket.on("error", (error) => { failure = error; wake(); });
    socket.on("close", () => { failure ??= new Error("vnc socket closed"); wake(); });
    socket.on("unexpected-response", (_request, response) => { failure = new Error(`vnc upgrade answered ${response.statusCode}`); wake(); });
    const take = async (length) => {
      while (buffered.length < length) {
        if (failure) throw failure;
        await new Promise((resolve) => { wake = resolve; });
      }
      const head = buffered.subarray(0, length);
      buffered = buffered.subarray(length);
      return head;
    };
    const greeting = (await take(12)).toString("latin1");
    socket.send(Buffer.from(greeting, "latin1"));
    const types = [...await take((await take(1))[0])];
    if (!types.includes(2)) throw new Error(`vnc offers security types ${types}, not password authentication`);
    socket.send(Buffer.from([2]));
    const challenge = await take(16);
    const key = Buffer.alloc(8);
    Buffer.from(String(password ?? ""), "latin1").copy(key, 0, 0, 8);
    for (let at = 0; at < 8; at++) key[at] = Number.parseInt(key[at].toString(2).padStart(8, "0").split("").reverse().join(""), 2);
    const cipher = createCipheriv("des-ecb", key, null);
    cipher.setAutoPadding(false);
    socket.send(Buffer.concat([cipher.update(challenge), cipher.final()]));
    const verdict = (await take(4)).readUInt32BE(0);
    if (verdict !== 0) throw new Error("vnc refused the session password");
    socket.send(Buffer.from([1]));
    const init = await take(24);
    await take(init.readUInt32BE(20));
    const request = Buffer.alloc(10);
    request[0] = 3;
    request.writeUInt16BE(init.readUInt16BE(0), 6);
    request.writeUInt16BE(init.readUInt16BE(2), 8);
    socket.send(request);
    return `${greeting.trim()}, password accepted, screen ${init.readUInt16BE(0)}x${init.readUInt16BE(2)}`;
  }

  async wrongPassword() {
    const socket = new WebSocket(`${VIEWER.replace("https:", "wss:")}/api/vnc`, { headers: { Cookie: this.cookie, Origin: VIEWER } });
    return new Promise((resolve) => {
      let stage = 0;
      socket.on("message", (data) => {
        stage += 1;
        if (stage === 1) socket.send(data);
        else if (stage === 2) socket.send(Buffer.from([2]));
        else if (stage === 3) socket.send(Buffer.alloc(16, 7));
        else { resolve(data.readUInt32BE(0) === 0 ? "ACCEPTED" : "refused"); socket.terminate(); }
      });
      socket.on("close", () => resolve("refused"));
      socket.on("error", () => resolve("refused"));
    });
  }

  disconnect() {
    this.socket?.terminate();
    this.socket = null;
  }
}

async function settled(label, seconds = 20) {
  const started = Date.now();
  let now = measure();
  while ((now.containers || now.chrome || now.units || now.envfiles) && Date.now() - started < seconds * 1000) {
    await sleep(1000);
    now = measure();
  }
  const clean = !now.containers && !now.chrome && !now.units && !now.envfiles;
  console.log(`  after ${label}: ${JSON.stringify(now)} ${clean ? "CLEAN" : "LEFTOVER"}`);
  if (!clean) process.exitCode = 1;
  return now;
}

const scenarios = {
  async cancel() {
    const viewer = await Viewer.open("wggesucht");
    const { seconds } = await viewer.ready();
    console.log(`  login page ready after ${seconds}s; ${await viewer.connect()}`);
    await sleep(2000);
    console.log(`  first screen update ${viewer.received} bytes; a second client with a wrong VNC password is ${await viewer.wrongPassword()}`);
    const stranger = await fetch(`${VIEWER}/api/state`, { headers: { Cookie: viewer.cookie.replace(/.$/, (last) => (last === "A" ? "B" : "A")) } });
    console.log(`  /api/state with a altered session cookie answers ${stranger.status}`);
    console.log(`  ${peaks()}`);
    await viewer.command("cancel");
    const { view } = await viewer.ended();
    viewer.disconnect();
    console.log(`  outcome ${view.outcome}`);
  },

  async hold() {
    const viewer = await Viewer.open(process.env.FLATSEARCH_HOLD_SITE ?? "wggesucht");
    await viewer.ready();
    await viewer.connect();
    await sleep(Number(process.env.FLATSEARCH_HOLD_SECONDS ?? 60) * 1000);
    await viewer.command("cancel");
    await viewer.ended();
    viewer.disconnect();
  },

  async closetab() {
    const viewer = await Viewer.open("kleinanzeigen");
    await viewer.ready();
    await viewer.connect();
    await sleep(3000);
    viewer.disconnect();
    const started = Date.now();
    const { view } = await viewer.ended(75);
    console.log(`  outcome ${view.outcome} ${Math.round((Date.now() - started) / 1000)}s after the tab closed (limit 45s)`);
  },

  async idle() {
    const viewer = await Viewer.open("immoscout");
    await viewer.ready();
    await viewer.connect();
    const started = Date.now();
    const { view } = await viewer.ended(230);
    viewer.disconnect();
    console.log(`  outcome ${view.outcome} after ${Math.round((Date.now() - started) / 1000)}s with the tab open and no input (limit 180s)`);
  },

  async killbroker() {
    const viewer = await Viewer.open("wggesucht");
    await viewer.ready();
    console.log(`  before: ${JSON.stringify(measure())}`);
    vps("docker kill fs-broker >/dev/null");
    const started = Date.now();
    let now = measure();
    while (now.containers && Date.now() - started < 30000) {
      await sleep(500);
      now = measure();
    }
    console.log(`  browser container gone ${Math.round((Date.now() - started) / 100) / 10}s after the broker was killed`);
    await sleep(8000);
    console.log(`  broker ${vps("systemctl is-active fs-broker")} again; the old page sees ${(await viewer.state()).phase}`);
  },

  async rapid() {
    const times = [];
    for (let at = 1; at <= 20; at++) {
      const started = Date.now();
      const viewer = await Viewer.open(SITES[at % 3]);
      if (at % 2) await viewer.ready();
      await viewer.command("cancel");
      await viewer.ended();
      times.push(Date.now() - started);
      const now = measure();
      const wait = Date.now();
      let after = now;
      while ((after.containers || after.units) && Date.now() - wait < 15000) {
        await sleep(500);
        after = measure();
      }
      console.log(`  cycle ${String(at).padStart(2)} ${at % 2 ? "opened, login page up, cancelled" : "cancelled while starting       "} ${String(times.at(-1)).padStart(5)}ms -> containers=${after.containers} chrome=${after.chrome} slice_mb=${after.slice_mb}`);
      if (after.containers) process.exitCode = 1;
    }
  },

  async four() {
    const links = [];
    for (const site of SITES) links.push((await tool("account_login", { site })).url);
    const extra = process.env.FLATSEARCH_EXTRA_LINK;
    if (extra) links.push(extra);
    const started = Date.now();
    const viewers = await Promise.all(links.map((url) => Viewer.fromSetupLink(url)));
    const ready = await Promise.all(viewers.map((viewer) => viewer.ready(90)));
    console.log(`  ${viewers.length} sessions started at the same moment; login pages ready after ${ready.map((item) => `${item.seconds}s`).join(", ")} (all within ${Math.round((Date.now() - started) / 100) / 10}s)`);
    await Promise.all(viewers.map((viewer) => viewer.connect()));
    await sleep(20000);
    console.log(`  all running: ${JSON.stringify(measure())}`);
    console.log(peaks().split("\n").map((line) => `  ${line}`).join("\n"));
    console.log(vps("for c in $(docker ps --filter label=fsb --format '{{.Names}}'); do echo \"  $c: $(docker exec -e DISPLAY=:1 $c wmctrl -l | cut -d' ' -f5- | tr '\\n' ';')\"; done"));
    await Promise.all(viewers.map((viewer) => viewer.command("cancel")));
    await Promise.all(viewers.map((viewer) => viewer.ended()));
    viewers.forEach((viewer) => viewer.disconnect());
  },

  async chain() {
    const link = process.env.FLATSEARCH_CHAIN_LINK;
    if (!link) throw new Error("set FLATSEARCH_CHAIN_LINK to the first /account/ link of an onboarding chain");
    const viewer = await Viewer.fromSetupLink(link);
    const first = await viewer.ready();
    const names = () => vps("c=$(docker ps --filter label=fsb --format '{{.Names}}'); echo \"containers=$(echo $c | wc -w) windows: $(docker exec -e DISPLAY=:1 $c wmctrl -l | cut -d' ' -f5- | tr '\\n' ';')\"");
    const steps = (view) => view.steps.map((step) => `${step.site}=${step.state}`).join(" ");
    console.log(`  one ticket, sites ${first.view.steps.map((step) => step.site).join(", ")}; ready after ${first.seconds}s`);
    await viewer.connect();
    console.log(`  ${steps(first.view)} | ${names()}`);
    for (const site of ["wggesucht", "immoscout", "kleinanzeigen"]) {
      await viewer.command("select", site);
      const { view } = await viewer.until((now) => now.active === site, 40, `select ${site}`);
      await sleep(6000);
      console.log(`  tab ${site}: ${steps(view)} | ${names()}`);
    }
    console.log(`  ${peaks()}`);
    await viewer.command("skip", "immoscout");
    const skipped = await viewer.until((now) => now.steps.find((step) => step.site === "immoscout").state === "skipped", 30, "skip");
    console.log(`  skipped immoscout: ${steps(skipped.view)} active=${skipped.view.active} | ${names()}`);
    await viewer.command("select", "wggesucht");
    await viewer.until((now) => now.active === "wggesucht", 30, "select wggesucht");
    await viewer.command("signed", "wggesucht");
    const saved = await viewer.until((now) => now.steps.find((step) => step.site === "wggesucht").message, 90, "harvest wggesucht");
    const wg = saved.view.steps.find((step) => step.site === "wggesucht");
    console.log(`  "I'm signed in" on WG-Gesucht without signing in: state=${wg.state}, message="${wg.message}" (${saved.seconds}s)`);
    await sleep(5000);
    console.log(`  after the harvest restart: ${steps(await viewer.state())} | ${names()}`);
    console.log(`  ${peaks()}`);
    await viewer.command("done");
    const { view } = await viewer.ended();
    viewer.disconnect();
    console.log(`  Done pressed: outcome ${view.outcome}, next ${view.next ? new URL(view.next).pathname.replace(/[A-Za-z0-9_-]{43}$/, "<token>") : "none"}`);
  },
};

const wanted = process.argv.slice(2);
if (!KEY || !wanted.length) {
  console.error(`usage: FLATSEARCH_MCP_KEY=... node lifecycle.mjs <${Object.keys(scenarios).join("|")}>...`);
  process.exit(2);
}
console.log(`idle before: ${JSON.stringify(measure())}`);
for (const name of wanted) {
  console.log(`${name}:`);
  try {
    await scenarios[name]();
  } catch (error) {
    console.log(`  ERROR ${error.message}`);
    process.exitCode = 1;
  }
  await settled(name);
}

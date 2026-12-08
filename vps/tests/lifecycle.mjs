#!/usr/bin/env -S node --openssl-legacy-provider
import { execFile, execFileSync } from "node:child_process";
import { createCipheriv } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";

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

function vpsLater(command) {
  return new Promise((resolve) => execFile("ssh", [VPS, command], { encoding: "utf8" }, (_error, out) => resolve(String(out).trim())));
}

function measure() {
  const text = vps(
    "echo vms=$(pgrep -c -x firecracker) jails=$(ls /srv/jailer/firecracker | wc -l) netns=$(ls /run/netns 2>/dev/null | grep -c '^fsb-') links=$(ls /sys/class/net | grep -c '^fsbv') "
    + "units=$(systemctl list-units 'fsb-vm@*' --no-legend --all | wc -l) cgroups=$(ls -d /sys/fs/cgroup/fsb.slice/fsb-vm@* 2>/dev/null | wc -l) records=$(ls /run/fsb | grep -c '^vm-') "
    + "slice_mb=$(( $(systemctl show fsb.slice -p MemoryCurrent --value) / 1048576 )) "
    + "slice_rss_mb=$(awk '/^(anon|shmem) / {s+=$2} END {print int(s/1048576)}' /sys/fs/cgroup/fsb.slice/memory.stat) "
    + "available_mb=$(awk '/MemAvailable/ {print int($2/1024)}' /proc/meminfo)",
  );
  return Object.fromEntries(text.split(" ").map((pair) => pair.split("=")).map(([name, value]) => [name, Number(value)]));
}

const LEFTOVERS = ["vms", "jails", "netns", "links", "units", "cgroups", "records"];
const leftover = (now) => LEFTOVERS.some((name) => now[name]);

function peaks() {
  return vps("for f in /sys/fs/cgroup/fsb.slice/fsb-vm@*.service; do [ -d \"$f\" ] && echo \"$(basename $f .service | cut -c8-15) now=$(( $(cat $f/memory.current) / 1048576 ))MB "
    + "rss=$(awk '/^(anon|shmem) / {s+=$2} END {print int(s/1048576)}' $f/memory.stat)MB peak=$(( $(cat $f/memory.peak) / 1048576 ))MB tasks=$(cat $f/pids.current)\"; done; true");
}

function firewall() {
  return vps("{ iptables -S FSB-FWD; iptables -S FSB-IN; iptables -S DOCKER-USER; iptables -S INPUT | grep -E 'FSB|fsb'; nft list table bridge fsb; } | sha256sum | cut -c1-16");
}

function png(width, height, rgb) {
  const chunk = (kind, data) => {
    const body = Buffer.concat([Buffer.from(kind, "latin1"), data]);
    const frame = Buffer.alloc(body.length + 8);
    frame.writeUInt32BE(data.length, 0);
    body.copy(frame, 4);
    frame.writeUInt32BE(crc32(body), body.length + 4);
    return frame;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) rgb.copy(rows, y * (width * 3 + 1) + 1, y * width * 3, (y + 1) * width * 3);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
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
    this.take = take;
    this.screen = { width: init.readUInt16BE(0), height: init.readUInt16BE(2), bytes: init[4] / 8, big: init[6] === 1, shifts: [init[14], init[15], init[16]], updates: 1 };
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

  async screenshot(file) {
    const { width, height, bytes, big, shifts } = this.screen;
    const request = Buffer.alloc(10);
    request[0] = 3;
    request.writeUInt16BE(width, 6);
    request.writeUInt16BE(height, 8);
    this.socket.send(request);
    this.screen.updates += 1;
    const rgb = Buffer.alloc(width * height * 3);
    while (this.screen.updates > 0) {
      const kind = (await this.take(1))[0];
      if (kind === 2) continue;
      if (kind === 3) {
        await this.take((await this.take(7)).readUInt32BE(3));
        continue;
      }
      if (kind !== 0) throw new Error(`vnc sent message type ${kind}`);
      const rects = (await this.take(3)).readUInt16BE(1);
      for (let at = 0; at < rects; at++) {
        const head = await this.take(12);
        const [x, y, w, h] = [head.readUInt16BE(0), head.readUInt16BE(2), head.readUInt16BE(4), head.readUInt16BE(6)];
        if (head.readInt32BE(8) !== 0) throw new Error(`vnc sent encoding ${head.readInt32BE(8)}`);
        const raw = await this.take(w * h * bytes);
        for (let row = 0; row < h && y + row < height; row++) {
          for (let col = 0; col < w && x + col < width; col++) {
            const pixel = big ? raw.readUInt32BE((row * w + col) * bytes) : raw.readUInt32LE((row * w + col) * bytes);
            const to = ((y + row) * width + x + col) * 3;
            rgb[to] = (pixel >>> shifts[0]) & 255;
            rgb[to + 1] = (pixel >>> shifts[1]) & 255;
            rgb[to + 2] = (pixel >>> shifts[2]) & 255;
          }
        }
      }
      this.screen.updates -= 1;
    }
    writeFileSync(file, png(width, height, rgb));
    const shades = new Set();
    for (let at = 0; at < rgb.length; at += 3 * 97) shades.add((rgb[at] << 16) | (rgb[at + 1] << 8) | rgb[at + 2]);
    return shades.size;
  }

  pointer(x, y) {
    const event = Buffer.alloc(6);
    event[0] = 5;
    event.writeUInt16BE(x, 2);
    event.writeUInt16BE(y, 4);
    this.socket.send(event);
  }

  key(symbol, down) {
    const event = Buffer.alloc(8);
    event[0] = 4;
    event[1] = down ? 1 : 0;
    event.writeUInt32BE(symbol, 4);
    this.socket.send(event);
  }

  disconnect() {
    this.socket?.terminate();
    this.socket = null;
  }
}

async function settled(label, seconds = 20) {
  const started = Date.now();
  let now = measure();
  while (leftover(now) && Date.now() - started < seconds * 1000) {
    await sleep(1000);
    now = measure();
  }
  const clean = !leftover(now);
  console.log(`  after ${label}: ${JSON.stringify(now)} firewall=${firewall()} ${clean ? "CLEAN" : "LEFTOVER"}`);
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
    while (now.vms && Date.now() - started < 30000) {
      await sleep(500);
      now = measure();
    }
    console.log(`  microVM gone ${Math.round((Date.now() - started) / 100) / 10}s after the broker was killed`);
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
      while (leftover(after) && Date.now() - wait < 15000) {
        await sleep(500);
        after = measure();
      }
      console.log(`  cycle ${String(at).padStart(2)} ${at % 2 ? "opened, login page up, cancelled" : "cancelled while starting       "} ${String(times.at(-1)).padStart(5)}ms -> vms=${after.vms} jails=${after.jails} links=${after.links} slice_mb=${after.slice_mb}`);
      if (leftover(after)) process.exitCode = 1;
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
    console.log(`  ${(await Promise.all(viewers.map((viewer) => viewer.state()))).map((view) => `${view.active}:${view.phase}`).join(" ")}`);
    await Promise.all(viewers.map((viewer) => viewer.command("cancel")));
    await Promise.all(viewers.map((viewer) => viewer.ended()));
    viewers.forEach((viewer) => viewer.disconnect());
  },

  async chain() {
    const link = process.env.FLATSEARCH_CHAIN_LINK;
    if (!link) throw new Error("set FLATSEARCH_CHAIN_LINK to the first /account/ link of an onboarding chain");
    const viewer = await Viewer.fromSetupLink(link);
    const first = await viewer.ready();
    const names = () => `vms=${measure().vms}`;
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
  async pages() {
    for (const site of SITES) {
      const viewer = await Viewer.open(site);
      const { seconds } = await viewer.ready();
      await viewer.connect();
      await sleep(Number(process.env.FLATSEARCH_PAGE_SECONDS ?? 12) * 1000);
      const file = join(process.env.FLATSEARCH_SHOTS ?? ".", `${site}.png`);
      const shades = await viewer.screenshot(file);
      console.log(`  ${site}: ready after ${seconds}s, screenshot ${file} with ${shades} sampled colours ${shades > 8 ? "RENDERED" : "BLANK"}; ${peaks()}`);
      if (shades <= 8) process.exitCode = 1;
      await viewer.command("cancel");
      await viewer.ended();
      viewer.disconnect();
      await settled(site);
    }
  },

  async harvests() {
    const viewer = await Viewer.open("wggesucht");
    await viewer.ready();
    await viewer.connect();
    for (let at = 1; at <= Number(process.env.FLATSEARCH_HARVESTS ?? 5); at++) {
      await sleep(at % 2 ? 9000 : 3000);
      await viewer.command("signed", "wggesucht");
      await viewer.until((now) => now.steps[0].state === "saving", 10, "saving").catch(() => null);
      const { view, seconds } = await viewer.until((now) => now.phase === "ended" || (now.steps[0].state !== "saving" && now.steps[0].message), 90, "harvest");
      const message = view.steps[0].message ?? "";
      const read = message.includes("X-Access-Token");
      console.log(`  harvest ${at} after ${seconds}s: ${read ? "cookies were read (the site says not signed in)" : `UNEXPECTED ${view.phase} ${message}`}`);
      if (!read) process.exitCode = 1;
      if (view.phase === "ended") return;
    }
    await viewer.command("cancel");
    await viewer.ended();
    viewer.disconnect();
  },

  async cap() {
    const viewer = await Viewer.open("wggesucht");
    await viewer.ready();
    await viewer.connect();
    const started = Date.now();
    let view = await viewer.state();
    console.log(`  session open with ${view.seconds_left}s left; moving the pointer every 45s so it never counts as idle`);
    while (view.phase !== "ended" && Date.now() - started < 23 * 60 * 1000) {
      viewer.pointer(200 + Math.round((Date.now() - started) / 1000) % 400, 300);
      await sleep(45000);
      view = await viewer.state();
    }
    viewer.disconnect();
    console.log(`  outcome ${view.outcome} after ${Math.round((Date.now() - started) / 1000)}s (cap 20 min)`);
    if (view.outcome !== "expired") process.exitCode = 1;
  },

  async killvm() {
    const viewer = await Viewer.open("wggesucht");
    await viewer.ready();
    await viewer.connect();
    console.log(`  before: ${JSON.stringify(measure())}`);
    vps("pkill -9 -x firecracker");
    const started = Date.now();
    const { view } = await viewer.ended(40);
    viewer.disconnect();
    console.log(`  outcome ${view.outcome} ${Math.round((Date.now() - started) / 100) / 10}s after kill -9 of the Firecracker process`);
    if (view.outcome !== "failed") process.exitCode = 1;
  },

  async killctl() {
    for (let at = 1; at <= 4; at++) {
      const killing = vpsLater("end=$(( $(date +%s) + 7 )); n=0; while [ $(date +%s) -lt $end ]; do pkill -9 -x fsb-ctl && n=$((n + 1)); done; echo $n");
      await sleep(1200);
      const viewer = await Viewer.open(SITES[at % 3]);
      const killed = await killing;
      const { view } = await viewer.until((now) => now.phase === "ended" || now.phase === "ready", 60, "ended or ready");
      console.log(`  round ${at}: fsb-ctl killed ${killed} times while the session started; the session is ${view.phase}${view.outcome ? ` (${view.outcome})` : ""}; ${JSON.stringify(measure())}`);
      await viewer.command("cancel");
      await viewer.ended();
      await settled(`round ${at}`, 90);
    }
  },

  async chromegone() {
    const viewer = await Viewer.open("wggesucht");
    await viewer.ready();
    await viewer.connect();
    await sleep(4000);
    viewer.pointer(400, 300);
    for (const [symbol, down] of [[0xffe3, true], [0x77, true], [0x77, false], [0xffe3, false]]) viewer.key(symbol, down);
    const started = Date.now();
    const { view } = await viewer.ended(40);
    viewer.disconnect();
    console.log(`  outcome ${view.outcome} ${Math.round((Date.now() - started) / 100) / 10}s after Chrome's last window was closed inside the microVM (Ctrl+W)`);
    if (view.outcome !== "failed") process.exitCode = 1;
  },

  async sameticket() {
    const { url } = await tool("account_login", { site: "wggesucht" });
    const pressed = await fetch(url, { method: "POST", redirect: "manual", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "method=browser" });
    const ticketUrl = pressed.headers.get("location") ?? "";
    const answers = await Promise.all([0, 1].map(() => fetch(ticketUrl, { redirect: "manual" })));
    const cookies = answers.map((answer) => (answer.headers.get("set-cookie") ?? "").split(";")[0]).filter((cookie) => cookie.startsWith("__Host-fsb="));
    console.log(`  two tabs redeemed one ticket at the same moment: statuses ${answers.map((answer) => answer.status).join(" and ")}, ${cookies.length} session cookie`);
    const later = await fetch(ticketUrl, { redirect: "manual" });
    console.log(`  a third try answers ${later.status} ${later.headers.get("set-cookie") ? "WITH a cookie" : "without a cookie"}`);
    if (cookies.length !== 1 || later.headers.get("set-cookie")) process.exitCode = 1;
    const viewer = new Viewer(cookies[0]);
    await viewer.ready();
    console.log(`  the one session is ready: ${JSON.stringify(measure())}`);
    if (measure().vms !== 1) process.exitCode = 1;
    await viewer.command("cancel");
    await viewer.ended();
  },

  async seven() {
    const viewers = [];
    const started = Date.now();
    for (let at = 0; at < 7; at++) viewers.push(await Viewer.open(SITES[at % 3]));
    const phases = async () => (await Promise.all(viewers.map((viewer) => viewer.state()))).map((view) => view.phase);
    let now = await phases();
    const linked = new Set();
    const link = async () => {
      now = await phases();
      for (const [at, viewer] of viewers.entries()) {
        if (now[at] === "ready" && !linked.has(at)) {
          linked.add(at);
          await viewer.connect();
        }
      }
    };
    while (now.filter((phase) => phase === "ready").length < 5 && Date.now() - started < 120000) {
      await sleep(1000);
      await link();
    }
    await sleep(20000);
    await link();
    const failed = (await Promise.all(viewers.map((viewer) => viewer.state()))).flatMap((view) => view.steps.filter((step) => step.message).map((step) => `${step.site}: ${step.message}`));
    if (failed.length) console.log(`  step messages: ${failed.join(" | ")}`);
    const load = measure();
    console.log(`  7 sessions opened: ${now.join(" ")} after ${Math.round((Date.now() - started) / 1000)}s; ${JSON.stringify(load)}`);
    console.log(peaks().split("\n").map((line) => `  ${line}`).join("\n"));
    console.log(`  host: ${vps("uptime | sed 's/.*load/load/'; awk '/MemAvailable/ {print int($2/1024) \" MB available\"}' /proc/meminfo; grep -E '^(nr_throttled|throttled_usec)' /sys/fs/cgroup/fsb.slice/cpu.stat | tr '\\n' ' '").replace(/\n/g, "; ")}`);
    if (now.filter((phase) => phase === "ready").length !== 5 || now.filter((phase) => phase === "waiting").length !== 2 || load.vms !== 5) process.exitCode = 1;
    const ready = viewers.filter((_, at) => now[at] === "ready");
    const queued = viewers.filter((_, at) => now[at] === "waiting");
    for (const [at, viewer] of queued.entries()) {
      await ready[at].command("cancel");
      await ready[at].ended();
      const { seconds } = await viewer.ready(60);
      await viewer.connect();
      console.log(`  one session cancelled; queued session ${at + 1} became ready ${seconds}s later; vms=${measure().vms}`);
    }
    await Promise.all(viewers.map((viewer) => viewer.command("cancel")));
    await Promise.all(viewers.map((viewer) => viewer.ended()));
    viewers.forEach((viewer) => viewer.disconnect());
  },

  async pressure() {
    const megabytes = Number(process.env.FLATSEARCH_STRESS_MB ?? 2700);
    console.log(`  before: ${JSON.stringify(measure())}`);
    vps(`systemd-run --quiet --unit fsb-stress --slice fsb.slice -p MemoryMax=${megabytes + 60}M -p MemorySwapMax=0 -p RuntimeMaxSec=75 python3 -c "import time; block = b'x' * (${megabytes} << 20); time.sleep(70)"`);
    await sleep(6000);
    console.log(`  ${megabytes} MB held inside fsb.slice: ${JSON.stringify(measure())}`);
    const viewer = await Viewer.open("wggesucht");
    await sleep(15000);
    const held = await viewer.state();
    console.log(`  a session opened under pressure is ${held.phase}; vms=${measure().vms}`);
    if (held.phase !== "waiting" || measure().vms !== 0) process.exitCode = 1;
    const { seconds } = await viewer.ready(120);
    console.log(`  it became ready ${seconds}s later, after the pressure ended: ${JSON.stringify(measure())}`);
    await viewer.command("cancel");
    await viewer.ended();
    vps("systemctl stop fsb-stress 2>/dev/null; systemctl reset-failed fsb-stress 2>/dev/null; true");
    console.log(`  kernel oom-kill lines in the last 5 minutes: ${vps("journalctl -k --since -5min | grep -ci 'oom-kill\\|out of memory' || true")}`);
  },

  async soak() {
    const rounds = Number(process.env.FLATSEARCH_SOAK ?? 40);
    const probe = () => vps("b=$(docker inspect -f '{{.State.Pid}}' fs-broker); echo broker_fds=$(ls /proc/$b/fd | wc -l) broker_rss_kb=$(awk '/VmRSS/ {print $2}' /proc/$b/status) "
      + "pid1_fds=$(ls /proc/1/fd | wc -l) links=$(ls /sys/class/net | wc -l) netns=$(ls /run/netns 2>/dev/null | wc -l) cgroups=$(find /sys/fs/cgroup/fsb.slice -maxdepth 1 -type d | wc -l) "
      + "run_files=$(ls /run/fsb | wc -l) jail_kb=$(du -sk /srv/jailer | cut -f1) loaded_units=$(systemctl list-units 'fsb-*' --all --no-legend | wc -l) slab_mb=$(awk '/^Slab/ {print int($2/1024)}' /proc/meminfo)");
    console.log(`  start: ${probe()} ${JSON.stringify(measure())}`);
    for (let at = 1; at <= rounds; at++) {
      if (at % 10 === 0) {
        const viewers = await Promise.all(SITES.map((site) => Viewer.open(site)));
        await Promise.all(viewers.map((viewer) => viewer.ready(90)));
        await sleep(3000);
        await Promise.all(viewers.map((viewer) => viewer.command("cancel")));
        await Promise.all(viewers.map((viewer) => viewer.ended()));
      } else {
        const viewer = await Viewer.open(SITES[at % 3]);
        await viewer.ready();
        if (at % 3 === 0) await viewer.connect();
        await sleep(1500);
        await viewer.command("cancel");
        await viewer.ended();
        viewer.disconnect();
      }
      let now = measure();
      const wait = Date.now();
      while (leftover(now) && Date.now() - wait < 15000) {
        await sleep(500);
        now = measure();
      }
      if (leftover(now)) process.exitCode = 1;
      if (at % 5 === 0) console.log(`  round ${String(at).padStart(2)}${at % 10 === 0 ? " (burst of 3)" : "            "}: ${probe()} slice_mb=${now.slice_mb} slice_rss_mb=${now.slice_rss_mb} available_mb=${now.available_mb} ${leftover(now) ? "LEFTOVER" : "clean"}`);
    }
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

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
const VPS = process.env.FLATSEARCH_VPS ?? "";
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
    + "units=$(systemctl list-units 'fsb-vm@*' 'fsb-spare@*' --no-legend --all | wc -l) cgroups=$(ls -d /sys/fs/cgroup/fsb.slice/fsb-vm@* /sys/fs/cgroup/fsb.slice/fsb-spare@* 2>/dev/null | wc -l) records=$(ls /run/fsb | grep -c '^vm-') "
    + "spares=$(cat /run/fsb/vm-*.env 2>/dev/null | grep -c 'FSB_MODE=spare') caps=$(systemctl list-units 'fsb-cap-*.timer' --no-legend --all | wc -l) cap_jobs=$(systemctl list-units 'fsb-cap-*.service' --no-legend --all --state=active,activating,failed | wc -l) "
    + "slice_mb=$(( $(systemctl show fsb.slice -p MemoryCurrent --value) / 1048576 )) "
    + "slice_rss_mb=$(awk '/^(anon|shmem) / {s+=$2} END {print int(s/1048576)}' /sys/fs/cgroup/fsb.slice/memory.stat) "
    + "available_mb=$(awk '/MemAvailable/ {print int($2/1024)}' /proc/meminfo)",
  );
  return Object.fromEntries(text.split(" ").map((pair) => pair.split("=")).map(([name, value]) => [name, Number(value)]));
}

const LEFTOVERS = ["vms", "jails", "netns", "links", "units", "cgroups", "records", "spares"];
const SPARES = Number(process.env.FLATSEARCH_SPARES ?? vps("sed -n 's/^FSB_WARM_SPARES=//p' /etc/flatsearch-login/broker.conf") ?? 0) > 0 ? 1 : 0;
const leftover = (now) => LEFTOVERS.some((name) => now[name] !== SPARES) || now.caps !== 0 || now.cap_jobs !== 0;

function spare() {
  const [id = "", ready = "0"] = vps("id=$(grep -l 'FSB_MODE=spare' /run/fsb/vm-*.env 2>/dev/null | head -1 | sed 's/.*vm-//; s/.env//'); "
    + "echo \"$id $([ -n \"$id\" ] && journalctl -u fs-broker --since -7h --no-pager | grep -c \"spare=$(echo $id | cut -c1-8) ready\")\"").split(" ");
  return { id, ready: Number(ready) > 0 };
}

async function spareReady(seconds = 60) {
  if (!SPARES) return { id: "", ready: false };
  const started = Date.now();
  let now = spare();
  while (!now.ready && Date.now() - started < seconds * 1000) {
    await sleep(700);
    now = spare();
  }
  if (!now.ready) throw new Error(`no ready spare after ${seconds}s`);
  return now;
}

function firecrackerOf(id) {
  return vps(`for kind in fsb-vm fsb-spare; do p=$(systemctl show $kind@${id}.service -p MainPID --value 2>/dev/null); [ -n "$p" ] && [ "$p" != 0 ] && echo $p; done | head -1`);
}

function sessionVms() {
  return vps("grep -l -E 'FSB_MODE=(session|claimed)' /run/fsb/vm-*.env 2>/dev/null | sed 's/.*vm-//; s/.env//' | tr '\n' ' '").split(" ").filter(Boolean);
}

function brokerLog(seconds) {
  return vps(`journalctl -u fs-broker --since -${seconds}s --no-pager -o cat | grep -E '^(session|spare|slot)=' | tail -40; true`);
}

function peaks() {
  return vps("for f in /sys/fs/cgroup/fsb.slice/fsb-vm@*.service /sys/fs/cgroup/fsb.slice/fsb-spare@*.service; do [ -d \"$f\" ] && echo \"$(basename $f .service | sed 's/.*@//' | cut -c1-8) now=$(( $(cat $f/memory.current) / 1048576 ))MB "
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

  static async ticket(url) {
    const pressed = await fetch(url, { method: "POST", redirect: "manual", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "method=browser" });
    const ticketUrl = pressed.headers.get("location") ?? "";
    if (pressed.status !== 303 || !ticketUrl.startsWith(`${VIEWER}/t/`)) throw new Error(`setup page answered ${pressed.status}`);
    return ticketUrl;
  }

  static async redeem(ticketUrl) {
    const pressed = Date.now();
    const redeemed = await fetch(ticketUrl, { redirect: "manual" });
    const cookie = (redeemed.headers.get("set-cookie") ?? "").split(";")[0];
    if (redeemed.status !== 303 || !cookie.startsWith("__Host-fsb=")) throw new Error(`viewer answered ${redeemed.status}`);
    const viewer = new Viewer(cookie);
    viewer.pressed = pressed;
    viewer.redeemed = Date.now();
    return viewer;
  }

  static async fromSetupLink(url) {
    return Viewer.redeem(await Viewer.ticket(url));
  }

  async timed() {
    const since = () => Date.now() - this.pressed;
    const marks = { redeem: this.redeemed - this.pressed };
    for (;;) {
      const view = await this.state();
      if (view.phase === "ready" && view.steps.some((step) => step.state === "signing_in")) break;
      if (view.phase === "ended" || since() > 90000) throw new Error(`not ready: ${JSON.stringify(view)}`);
      await sleep(40);
    }
    marks.ready = since();
    await this.connect();
    marks.vnc = since();
    for (;;) {
      if (await this.shades(340, 150, 600, 400) > 8) break;
      if (since() > 90000) throw new Error("the page stayed blank");
      await sleep(60);
    }
    marks.page = since();
    return marks;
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

  async shades(left, top, wide, high) {
    const { bytes, big, shifts } = this.screen;
    const request = Buffer.alloc(10);
    request[0] = 3;
    request.writeUInt16BE(left, 2);
    request.writeUInt16BE(top, 4);
    request.writeUInt16BE(wide, 6);
    request.writeUInt16BE(high, 8);
    this.socket.send(request);
    this.screen.updates += 1;
    const seen = new Set();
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
        for (let row = 0; row < h; row += 3) {
          for (let col = 0; col < w; col += 3) {
            if (x + col < left || x + col >= left + wide || y + row < top || y + row >= top + high) continue;
            const pixel = big ? raw.readUInt32BE((row * w + col) * bytes) : raw.readUInt32LE((row * w + col) * bytes);
            seen.add((((pixel >>> shifts[0]) & 255) << 16) | (((pixel >>> shifts[1]) & 255) << 8) | ((pixel >>> shifts[2]) & 255));
          }
        }
      }
      this.screen.updates -= 1;
    }
    return seen.size;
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

  pointer(x, y, buttons = 0) {
    const event = Buffer.alloc(6);
    event[0] = 5;
    event[1] = buttons;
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

async function settled(label, seconds = 60) {
  const started = Date.now();
  let now = measure();
  while (leftover(now) && Date.now() - started < seconds * 1000) {
    await sleep(1000);
    now = measure();
  }
  const clean = !leftover(now);
  let ready = "";
  if (clean && SPARES) {
    try {
      ready = ` spare=${(await spareReady()).id.slice(0, 8)} ready`;
    } catch (error) {
      ready = ` ${error.message}`;
      process.exitCode = 1;
    }
  }
  console.log(`  after ${label}: ${JSON.stringify(now)} firewall=${firewall()} ${clean ? "CLEAN" : "LEFTOVER"}${ready}`);
  if (!clean) process.exitCode = 1;
  return now;
}

async function warm(site, viewerFrom = () => Viewer.open(site)) {
  const before = await spareReady();
  const viewer = await viewerFrom();
  viewer.spare = before.id;
  viewer.warm = async () => {
    const took = SPARES ? sessionVms().includes(before.id) : false;
    if (SPARES && !took) process.exitCode = 1;
    return SPARES ? (took ? `took the warm spare ${before.id.slice(0, 8)}` : `DID NOT TAKE the warm spare ${before.id.slice(0, 8)}`) : "cold start (spares are off)";
  };
  return viewer;
}

const ZERO_GUEST_MEMORY = `
import sys
pid = sys.argv[1]
best = None
for line in open(f"/proc/{pid}/maps"):
    span, perms = line.split()[:2]
    low, high = (int(part, 16) for part in span.split("-"))
    if perms.startswith("rw") and high - low >= 256 << 20 and (best is None or high - low > best[1] - best[0]):
        best = (low, high)
if best is None:
    sys.exit("no guest memory mapping found")
with open(f"/proc/{pid}/mem", "r+b", buffering=0) as memory:
    memory.seek(best[0] + (1 << 20))
    for _ in range(127):
        memory.write(bytes(1 << 20))
print(f"zeroed 127 MB of guest memory at {best[0] + (1 << 20):#x}")
`;

const scenarios = {
  async spare() {
    const rounds = Number(process.env.FLATSEARCH_CLAIMS ?? 6);
    const pages = [];
    for (let at = 0; at < rounds; at++) {
      const site = SITES[at % 3];
      const before = await spareReady();
      const ticketUrl = await Viewer.ticket((await tool("account_login", { site })).url);
      const viewer = await Viewer.redeem(ticketUrl);
      const marks = await viewer.timed();
      const took = sessionVms().includes(before.id);
      const caps = measure().caps;
      pages.push(marks.page);
      console.log(`  claim ${at + 1} ${site.padEnd(13)}: redeem answered ${marks.redeem}ms, window ready ${marks.ready}ms, VNC connected ${marks.vnc}ms, page pixels seen ${marks.page}ms after the button; `
        + `${took ? "warm spare" : "COLD START"}; cap timers ${caps}; ${marks.page <= 2000 ? "within 2s" : "OVER 2s"}`);
      if (!took || caps !== 1 || marks.page > 2000) process.exitCode = 1;
      await viewer.command("cancel");
      await viewer.ended();
      viewer.disconnect();
      await settled(`claim ${at + 1}`);
    }
    pages.sort((a, b) => a - b);
    console.log(`  page visible: min ${pages[0]}ms, median ${pages[Math.floor(pages.length / 2)]}ms, max ${pages.at(-1)}ms over ${pages.length} claims`);
    console.log(brokerLog(600).split("\n").filter((line) => line.includes("ready_ms")).slice(-rounds).map((line) => `  broker: ${line}`).join("\n"));
  },

  async three() {
    await spareReady();
    const tickets = [];
    for (const site of SITES) tickets.push(await Viewer.ticket((await tool("account_login", { site })).url));
    const viewers = await Promise.all(tickets.map((url) => Viewer.redeem(url)));
    const marks = await Promise.all(viewers.map((viewer) => viewer.timed()));
    const lines = brokerLog(120).split("\n").filter((line) => line.includes("ready_ms")).slice(-3);
    const warmStarts = lines.filter((line) => line.includes("start=spare")).length;
    console.log(`  three sessions pressed at the same moment: page visible after ${marks.map((mark) => `${mark.page}ms`).join(", ")}; window ready after ${marks.map((mark) => `${mark.ready}ms`).join(", ")}`);
    console.log(lines.map((line) => `  broker: ${line}`).join("\n"));
    console.log(`  running: ${JSON.stringify(measure())}`);
    const first = Math.min(...marks.map((mark) => mark.page));
    console.log(`  the session that took the spare saw its page after ${first}ms (${first <= 2000 ? "within 2s" : "over the 2s target of a single claim"})`);
    if (warmStarts !== 1 || first > 3000) process.exitCode = 1;
    await Promise.all(viewers.map((viewer) => viewer.command("cancel")));
    await Promise.all(viewers.map((viewer) => viewer.ended()));
    viewers.forEach((viewer) => viewer.disconnect());
  },

  async skipdone() {
    for (const action of ["skip", "done"]) {
      const viewer = await warm("wggesucht");
      await viewer.ready();
      await viewer.connect();
      await sleep(2500);
      const took = await viewer.warm();
      await viewer.command(action, action === "skip" ? "wggesucht" : undefined);
      const { view, seconds } = await viewer.ended();
      viewer.disconnect();
      console.log(`  ${action}: ${took}; outcome ${view.outcome} after ${seconds}s, steps ${view.steps.map((step) => `${step.site}=${step.state}`).join(" ")}`);
      if (view.outcome !== "cancelled") process.exitCode = 1;
      await settled(action);
    }
  },

  async captimer() {
    const viewer = await warm("wggesucht");
    await viewer.ready();
    await viewer.connect();
    console.log(`  ${await viewer.warm()}; ${vps(`systemctl list-timers 'fsb-cap-*' --all --no-legend | awk '{print $NF, "fires", $1, $2, $3}'`)}`);
    const started = Date.now();
    vps(`systemctl start --no-block fsb-cap-${viewer.spare}.service`);
    const { view } = await viewer.ended(40);
    viewer.disconnect();
    console.log(`  the cap timer's job was run by hand: outcome ${view.outcome} ${Math.round((Date.now() - started) / 100) / 10}s later`);
    if (view.outcome !== "failed") process.exitCode = 1;
  },

  async killspare() {
    const first = await spareReady();
    vps(`kill -9 ${firecrackerOf(first.id)}`);
    const started = Date.now();
    let next = spare();
    while ((!next.ready || next.id === first.id) && Date.now() - started < 90000) {
      await sleep(1000);
      next = spare();
    }
    console.log(`  kill -9 of the spare ${first.id.slice(0, 8)}: a new spare ${next.id.slice(0, 8)} was ready ${Math.round((Date.now() - started) / 1000)}s later`);
    if (!next.ready || next.id === first.id) process.exitCode = 1;
    await settled("the spare was killed while idle");
    const second = await spareReady();
    vps(`kill -9 ${firecrackerOf(second.id)}`);
    const viewer = await Viewer.open("wggesucht");
    const { seconds } = await viewer.ready(60);
    await viewer.connect();
    console.log(`  kill -9 of the spare ${second.id.slice(0, 8)}, then a session at once: its login page was ready after ${seconds}s`);
    await viewer.command("cancel");
    await viewer.ended();
    viewer.disconnect();
    console.log(brokerLog(150).split("\n").map((line) => `  broker: ${line}`).join("\n"));
  },

  async panicspare() {
    const before = await spareReady();
    const pid = firecrackerOf(before.id);
    const started = Date.now();
    console.log(`  ${vps(`echo ${Buffer.from(ZERO_GUEST_MEMORY).toString("base64")} | base64 -d | python3 - ${pid} 2>&1 | tail -1`)}`);
    let state = "active";
    while (state === "active" && Date.now() - started < 40000) {
      await sleep(500);
      state = vps(`systemctl is-active fsb-spare@${before.id}.service || true`);
    }
    console.log(`  the spare's unit is ${state} ${Math.round((Date.now() - started) / 100) / 10}s after its guest memory was wiped`);
    let next = spare();
    while ((!next.ready || next.id === before.id) && Date.now() - started < 120000) {
      await sleep(1000);
      next = spare();
    }
    console.log(`  a new spare ${next.id.slice(0, 8)} was ready ${Math.round((Date.now() - started) / 1000)}s after the crash`);
    if (!next.ready || next.id === before.id) process.exitCode = 1;
    console.log(brokerLog(150).split("\n").map((line) => `  broker: ${line}`).join("\n"));
  },

  async ageout() {
    const seconds = Number(process.env.FLATSEARCH_AGE_WATCH ?? 420);
    const started = Date.now();
    const seen = [];
    let most = 0;
    while (Date.now() - started < seconds * 1000) {
      const now = measure();
      const held = spare();
      most = Math.max(most, now.vms);
      if (held.id && seen.at(-1)?.id !== held.id) seen.push({ id: held.id, at: Math.round((Date.now() - started) / 1000) });
      if (now.vms > 1 || now.spares > 1) process.exitCode = 1;
      await sleep(4000);
    }
    console.log(`  watched ${seconds}s with ${vps("grep FSB_SPARE_MAX_AGE /etc/flatsearch-login/broker.conf")}: spares ${seen.map((item) => `${item.id.slice(0, 8)}@${item.at}s`).join(" -> ")}; most microVMs at once ${most}`);
    console.log(brokerLog(seconds + 30).split("\n").filter((line) => line.includes("spare=")).map((line) => `  broker: ${line}`).join("\n"));
    if (seen.length < 3) process.exitCode = 1;
    const viewer = await warm("wggesucht");
    await viewer.ready();
    console.log(`  after the replacements a session ${await viewer.warm()}`);
    await viewer.command("cancel");
    await viewer.ended();
  },

  async cancel() {
    const viewer = await warm("wggesucht");
    const { seconds } = await viewer.ready();
    console.log(`  login page ready after ${seconds}s; ${await viewer.warm()}; ${await viewer.connect()}`);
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
    const viewer = await warm("kleinanzeigen");
    await viewer.ready();
    await viewer.connect();
    console.log(`  ${await viewer.warm()}`);
    await sleep(3000);
    viewer.disconnect();
    const started = Date.now();
    const { view } = await viewer.ended(75);
    console.log(`  outcome ${view.outcome} ${Math.round((Date.now() - started) / 1000)}s after the tab closed (limit 45s)`);
  },

  async idle() {
    const viewer = await warm("immoscout");
    await viewer.ready();
    await viewer.connect();
    console.log(`  ${await viewer.warm()}`);
    const started = Date.now();
    const { view } = await viewer.ended(230);
    viewer.disconnect();
    console.log(`  outcome ${view.outcome} after ${Math.round((Date.now() - started) / 1000)}s with the tab open and no input (limit 180s)`);
  },

  async killbroker() {
    const viewer = await warm("wggesucht");
    await viewer.ready();
    console.log(`  ${await viewer.warm()}`);
    await sleep(9000);
    const old = vps("ls /srv/jailer/firecracker | tr '\n' ' '").split(" ").filter(Boolean);
    console.log(`  before: ${old.length} microVMs (${old.map((id) => id.slice(0, 8)).join(", ")}) ${JSON.stringify(measure())}`);
    vps("docker kill fs-broker >/dev/null");
    const started = Date.now();
    let left = old;
    while (left.length && Date.now() - started < 30000) {
      await sleep(300);
      const now = vps("ls /srv/jailer/firecracker /run/netns 2>/dev/null | tr '\n' ' '");
      left = old.filter((id) => now.includes(id));
    }
    console.log(`  the session's microVM and the old spare were gone ${Math.round((Date.now() - started) / 100) / 10}s after the broker was killed${left.length ? ` EXCEPT ${left.join(" ")}` : ""}`);
    if (left.length) process.exitCode = 1;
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
      while (leftover(after) && Date.now() - wait < 60000) {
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
    const viewer = await warm("", () => Viewer.fromSetupLink(link));
    const first = await viewer.ready();
    console.log(`  ${await viewer.warm()}`);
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
      const viewer = await warm(site);
      const { seconds } = await viewer.ready();
      await viewer.connect();
      console.log(`  ${site}: ${await viewer.warm()}`);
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

  async probe() {
    const [site, ...actions] = (process.env.FLATSEARCH_PROBE ?? "").split(";").map((part) => part.trim()).filter(Boolean);
    if (!SITES.includes(site)) throw new Error("set FLATSEARCH_PROBE to '<site>; wait 8; shot name; click x y; select <site>; signed; ...'");
    const viewer = await warm(site);
    await viewer.ready();
    await viewer.connect();
    try {
      for (const action of actions) {
        const [verb, first = "", second = ""] = action.split(/\s+/);
        if (verb === "wait") await sleep(Number(first) * 1000);
        else if (verb === "click") {
          viewer.pointer(Number(first), Number(second));
          await sleep(120);
          viewer.pointer(Number(first), Number(second), 1);
          await sleep(80);
          viewer.pointer(Number(first), Number(second));
        } else if (verb === "shot") {
          const file = join(process.env.FLATSEARCH_SHOTS ?? ".", `${first}.png`);
          const view = await viewer.state();
          console.log(`  shot ${file}: ${await viewer.screenshot(file)} sampled colours; ${view.steps.map((step) => `${step.site}=${step.state}`).join(" ")}; notice="${view.steps.find((step) => step.message)?.message ?? ""}"`);
        } else if (verb === "select") console.log(`  select ${first}: ${await viewer.command("select", first)}`);
        else if (verb === "signed" || verb === "skip") console.log(`  ${verb}: ${await viewer.command(verb, first || undefined)}`);
        else throw new Error(`unknown probe action ${verb}`);
      }
    } finally {
      await viewer.command("cancel");
      await viewer.ended().catch(() => null);
      viewer.disconnect();
    }
  },

  async app() {
    const pause = Number(process.env.FLATSEARCH_PAGE_SECONDS ?? 8) * 1000;
    const step = (view) => view.steps.find((item) => item.site === "immoscout") ?? {};
    const viewer = await warm("immoscout");
    await viewer.ready();
    await viewer.connect();
    console.log(`  ${await viewer.warm()}`);
    await sleep(pause);
    await viewer.command("signed", "immoscout");
    const asked = await viewer.until((view) => view.app_choice === true && /continue with the sign-in you use/.test(step(view).message ?? ""), 60, "provider choice");
    console.log(`  "I'm signed in" without signing in: the silent request was answered and the choice of Google, Apple or a password showed after ${asked.seconds}s; message="${step(asked.view).message}"`);
    for (const [action, word, name] of [["app_google", /Google account/, "google"], ["app_apple", /Apple account/, "apple"], ["app_password", /email and password/, "password"]]) {
      await viewer.command(action, "immoscout");
      const opened = await viewer.until((view) => word.test(step(view).message ?? ""), 60, `${name} sign-in page`);
      await sleep(pause);
      const file = join(process.env.FLATSEARCH_SHOTS ?? ".", `immoscout-app-${name}.png`);
      const shades = await viewer.screenshot(file);
      console.log(`  ${action}: page opened after ${opened.seconds}s; screenshot ${file} with ${shades} sampled colours ${shades > 8 ? "RENDERED" : "BLANK"}; ${peaks()}`);
      if (shades <= 8) process.exitCode = 1;
    }
    await viewer.command("skip", "immoscout");
    const saved = await viewer.until((view) => step(view).state === "signing_in" && step(view).message && !/Your inbox is connected/.test(step(view).message), 120, "harvest immoscout");
    console.log(`  Skip on the app sign-in page: state=${step(saved.view).state}, message="${step(saved.view).message}" (${saved.seconds}s)`);
    const lines = brokerLog(240).split("\n").filter((line) => line.includes("app_sign_in=") || line.includes("app_provider="));
    console.log(`  broker: ${lines.join(" | ")}`);
    if (!lines.some((line) => line.endsWith("app_sign_in=sign_in_needed"))) process.exitCode = 1;
    for (const name of ["google", "apple", "password"]) if (!lines.some((line) => line.endsWith(`app_provider=${name} auto=no`))) process.exitCode = 1;
    const leaked = vps("journalctl -u fs-broker --since -5min --no-pager -o cat | grep -c -E 'loginCallback|code=|code_challenge|idp=' || true");
    console.log(`  broker log lines with a callback address, a code or a challenge in the last 5 minutes: ${leaked}`);
    if (leaked !== "0") process.exitCode = 1;
    await viewer.command("cancel");
    const { view } = await viewer.ended();
    viewer.disconnect();
    console.log(`  Cancel pressed: outcome ${view.outcome}`);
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
    const viewer = await warm("wggesucht");
    await viewer.ready();
    await viewer.connect();
    console.log(`  ${await viewer.warm()}`);
    const waiting = await spareReady();
    const born = Date.now();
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
    await sleep(Number(process.env.FLATSEARCH_OLD_SPARE_SECONDS ?? 330) * 1000);
    const old = spare();
    const minutes = Math.round((Date.now() - born) / 6000) / 10;
    console.log(`  the spare ${waiting.id.slice(0, 8)} that booted when the session began is ${old.id === waiting.id ? "still the spare" : `GONE (now ${old.id.slice(0, 8)})`} after ${minutes} min idle; ${JSON.stringify(measure())}`);
    if (old.id !== waiting.id) process.exitCode = 1;
    const late = await Viewer.redeem(await Viewer.ticket((await tool("account_login", { site: "kleinanzeigen" })).url));
    const marks = await late.timed();
    const took = sessionVms().includes(waiting.id);
    console.log(`  a session then ${took ? "took" : "DID NOT TAKE"} that ${minutes}-minute-old spare: window ready ${marks.ready}ms, page pixels seen ${marks.page}ms after the button`);
    if (!took || marks.page > 3000) process.exitCode = 1;
    await late.command("cancel");
    await late.ended();
    late.disconnect();
  },

  async killvm() {
    const viewer = await warm("wggesucht");
    await viewer.ready();
    await viewer.connect();
    console.log(`  ${await viewer.warm()}; before: ${JSON.stringify(measure())}`);
    vps(`kill -9 ${firecrackerOf(sessionVms()[0])}`);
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
    console.log(`  the one session is ready: ${sessionVms().length} session microVM, ${JSON.stringify(measure())}`);
    if (sessionVms().length !== 1) process.exitCode = 1;
    await viewer.command("cancel");
    await viewer.ended();
  },

  async seven() {
    const viewers = [];
    await spareReady();
    const started = Date.now();
    try {
      for (let at = 0; at < 7; at++) viewers.push(await Viewer.open(SITES[at % 3]));
    } catch (error) {
      await Promise.all(viewers.map((viewer) => viewer.command("cancel")));
      throw error;
    }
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
    if (now.filter((phase) => phase === "ready").length !== 5 || now.filter((phase) => phase === "waiting").length !== 2 || load.vms !== 5 || load.spares !== 0) process.exitCode = 1;
    console.log(`  spares while two sessions wait: ${load.spares}; ${brokerLog(150).split("\n").filter((line) => line.includes("ready_ms")).slice(-5).map((line) => line.replace(/session=\w+ /, "")).join(" | ")}`);
    const ready = viewers.filter((_, at) => now[at] === "ready");
    const queued = viewers.filter((_, at) => now[at] === "waiting");
    for (const [at, viewer] of queued.entries()) {
      await ready[at].command("cancel");
      await ready[at].ended();
      const { seconds } = await viewer.ready(60);
      await viewer.connect();
      const then = measure();
      console.log(`  one session cancelled; queued session ${at + 1} became ready ${seconds}s later; vms=${then.vms} spares=${then.spares}`);
      if (then.vms > 5) process.exitCode = 1;
    }
    await Promise.all(viewers.map((viewer) => viewer.command("cancel")));
    await Promise.all(viewers.map((viewer) => viewer.ended()));
    viewers.forEach((viewer) => viewer.disconnect());
  },

  async pressure() {
    await spareReady();
    const before = measure();
    const gate = Number(vps("sed -n 's/^FSB_MIN_FREE_MB=//p' /etc/flatsearch-login/broker.conf"));
    const megabytes = Number(process.env.FLATSEARCH_STRESS_MB ?? Math.min(before.available_mb - (gate - 500), 3400));
    console.log(`  before: ${JSON.stringify(before)}`);
    if (megabytes < 300) throw new Error("the host has too little free memory for this test");
    vps(`systemd-run --quiet --unit fsb-stress -p MemoryMax=${megabytes + 60}M -p MemorySwapMax=0 -p RuntimeMaxSec=100 python3 -c "import time; block = b'x' * (${megabytes} << 20); time.sleep(95)"`);
    await sleep(6000);
    const held = measure();
    console.log(`  ${megabytes} MB held in a capped unit outside fsb.slice: ${JSON.stringify(held)}`);
    const first = await Viewer.open("wggesucht");
    const { seconds: quick } = await first.ready(30);
    const second = await Viewer.open("kleinanzeigen");
    await sleep(20000);
    const waiting = await second.state();
    const during = measure();
    console.log(`  under pressure (${during.available_mb} MB available, gate ${gate} MB): the first session took the spare after ${quick}s; no new spare for 20s (spares=${during.spares}, vms=${during.vms}); a second session is ${waiting.phase}`);
    if (held.available_mb >= gate || during.spares !== 0 || during.vms !== 1 || waiting.phase !== "waiting") process.exitCode = 1;
    const { seconds } = await second.ready(150);
    console.log(`  the second session became ready ${seconds}s later, after the pressure ended: ${JSON.stringify(measure())}`);
    await Promise.all([first, second].map((viewer) => viewer.command("cancel")));
    await Promise.all([first, second].map((viewer) => viewer.ended()));
    vps("systemctl stop fsb-stress 2>/dev/null; systemctl reset-failed fsb-stress 2>/dev/null; true");
    console.log(`  kernel oom-kill lines in the last 5 minutes: ${vps("journalctl -k --since -5min | grep -ci 'oom-kill\\|out of memory' || true")}`);
  },

  async soak() {
    const rounds = Number(process.env.FLATSEARCH_SOAK ?? 40);
    const probe = () => vps("b=$(docker inspect -f '{{.State.Pid}}' fs-broker); echo broker_fds=$(ls /proc/$b/fd | wc -l) broker_rss_kb=$(awk '/VmRSS/ {print $2}' /proc/$b/status) "
      + "pid1_fds=$(ls /proc/1/fd | wc -l) links=$(ls /sys/class/net | wc -l) netns=$(ls /run/netns 2>/dev/null | wc -l) cgroups=$(find /sys/fs/cgroup/fsb.slice -maxdepth 1 -type d | wc -l) "
      + "run_files=$(ls /run/fsb | wc -l) jail_kb=$(du -sk /srv/jailer | cut -f1) loaded_units=$(systemctl list-units 'fsb-*' --all --no-legend | wc -l) slab_mb=$(awk '/^Slab/ {print int($2/1024)}' /proc/meminfo) "
      + "starts_spare_cold=$(journalctl -u fs-broker --since -3h --no-pager -o cat | grep -c 'start=spare')/$(journalctl -u fs-broker --since -3h --no-pager -o cat | grep -c 'start=cold')");
    console.log(`  start: ${probe()} ${JSON.stringify(measure())}`);
    for (let at = 1; at <= rounds; at++) {
      if (at % 10 === 0) {
        await sleep(45000);
        const viewers = await Promise.all(SITES.map((site) => Viewer.open(site)));
        await Promise.all(viewers.map((viewer) => viewer.ready(90)));
        await sleep(3000);
        await Promise.all(viewers.map((viewer) => viewer.command("cancel")));
        await Promise.all(viewers.map((viewer) => viewer.ended()));
      } else {
        if (at % 2 === 0) await spareReady();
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
      while (leftover(now) && Date.now() - wait < 60000) {
        await sleep(500);
        now = measure();
      }
      if (leftover(now)) process.exitCode = 1;
      if (at % 5 === 0) console.log(`  round ${String(at).padStart(2)}${at % 10 === 0 ? " (burst of 3)" : "            "}: ${probe()} slice_mb=${now.slice_mb} slice_rss_mb=${now.slice_rss_mb} available_mb=${now.available_mb} ${leftover(now) ? "LEFTOVER" : "clean"}`);
    }
  },
};

const wanted = process.argv.slice(2);
if (!KEY || !VPS || !wanted.length) {
  console.error(`usage: FLATSEARCH_MCP_KEY=... FLATSEARCH_VPS=<ssh host> node lifecycle.mjs <${Object.keys(scenarios).join("|")}>...`);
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

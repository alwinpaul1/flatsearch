import { HOST_NAME, MAX_ANSWER_CHARS, PolicyError, SITES, plan } from "./policy.js";

const MIN_GAP_MS = 1500;
const JITTER_MS = 1000;
const TAB_LOAD_MS = 30000;
const TAB_IDLE_MINUTES = 5;
const KEEPALIVE = "flatsearch-keepalive";
const VERSION = chrome.runtime.getManifest().version;

let port = null;
let queue = Promise.resolve();
const lastRequest = {};

async function runInPage(request, maxChars) {
  const cookie = (name) => {
    const hit = document.cookie.split("; ").find((part) => part.startsWith(`${name}=`));
    return hit ? decodeURIComponent(hit.slice(name.length + 1)) : "";
  };
  const send = async (url, init) => {
    const response = await fetch(url, { cache: "no-store", redirect: "manual", ...init });
    return { status: response.status, kind: response.type, text: await response.text(), auth: response.headers.get("authorization") || "" };
  };
  const answer = (response, extra) => ({
    status: response.status, kind: response.kind, text: response.text.length > maxChars ? "" : response.text,
    too_large: response.text.length > maxChars, logged_in: response.status !== 401, ...extra,
  });
  const loggedOut = (kind) => ({ status: 401, kind: kind || "basic", text: "", too_large: false, logged_in: false });
  try {
    if (request.site === "wggesucht") {
      let uid = request.identity.uid || "";
      let csrf = document.querySelector("[data-csrf_token]")?.dataset.csrf_token
        || document.querySelector("input[name=csrf_token]")?.value || request.identity.csrf || "";
      if (!cookie("X-Access-Token")) return loggedOut();
      const headers = () => ({
        Accept: "application/json", "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest",
        "X-Client-Id": "wg_desktop_website", "X-Smp-Client": "WG-Gesucht", "X-User-Id": uid,
        "X-Authorization": `Bearer ${cookie("X-Access-Token")}`, "X-Dev-Ref-No": cookie("X-Dev-Ref-No"),
      });
      const refresh = async () => {
        const response = await send("/ajax/sessions.php?action=refresh_tokens", { method: "PUT", headers: headers(), credentials: "include" });
        if (response.status !== 200) return false;
        try {
          const detail = JSON.parse(response.text).detail || {};
          uid = String(detail.user_id || uid);
          csrf = String(detail.csrf_token || csrf);
        } catch {
          return false;
        }
        return /^\d+$/.test(uid);
      };
      if ((!/^\d+$/.test(uid) || (request.body && !csrf)) && !(await refresh())) return loggedOut();
      const identity = () => ({ uid, csrf });
      if (request.url === null) {
        return { status: 200, kind: "basic", text: "", too_large: false, logged_in: true, user_id: uid, identity: identity() };
      }
      const once = () => send(request.url.replace("{uid}", uid), {
        method: request.method, headers: headers(), credentials: "include",
        body: request.body ? JSON.stringify({
          user_id: uid, csrf_token: csrf, messages: [{ content: request.body.text, message_type: "text" }], ...request.body.extra,
        }) : undefined,
      });
      let response = await once();
      if (response.status === 401 && (await refresh())) response = await once();
      return answer(response, { user_id: uid, identity: identity() });
    }
    const profile = await send("/m-mein-profil.json", { credentials: "include", headers: { Accept: "application/json" } });
    if (profile.status !== 200) return loggedOut(profile.kind);
    let uid = "";
    try {
      uid = String(JSON.parse(profile.text).userId ?? "");
    } catch {
      uid = "";
    }
    if (!/^\d{1,20}$/.test(uid)) return loggedOut(profile.kind);
    let bearer = cookie("access_token");
    if (!bearer) {
      const token = await send("/m-access-token.json", { credentials: "include" });
      if (token.status === 401) return loggedOut(token.kind);
      bearer = token.auth.replace(/^Bearer /i, "");
    }
    if (!bearer) return { status: 0, kind: "error", text: "", too_large: false, logged_in: true, error: "no_access_token" };
    bearer = `Bearer ${bearer}`;
    if (request.url === null) return { status: 200, kind: "basic", text: "", too_large: false, logged_in: true, user_id: uid };
    const call = (credentials) => send(request.url.replace("{uid}", uid), {
      method: request.method, credentials,
      headers: {
        Accept: "application/json", Authorization: bearer,
        ...(request.body ? { "Content-Type": "application/json" } : {}),
      },
      body: request.body ? JSON.stringify({ message: request.body.text }) : undefined,
    });
    if (request.credentials) return answer(await call(request.credentials), { user_id: uid, credentials: request.credentials });
    try {
      return answer(await call("include"), { user_id: uid, credentials: "include" });
    } catch {
      return answer(await call("omit"), { user_id: uid, credentials: "omit" });
    }
  } catch (error) {
    return { status: 0, kind: "error", text: "", too_large: false, logged_in: null, error: "network", detail: String(error).slice(0, 200) };
  }
}

function loaded(tabId) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new Error("tab_timeout"));
    }, TAB_LOAD_MS);
    function listener(id, change) {
      if (id !== tabId || change.status !== "complete") return;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    }
    chrome.tabs.onUpdated.addListener(listener);
  });
}

async function siteTab(siteName) {
  const site = SITES[siteName];
  const open = await chrome.tabs.query({ url: site.tabs, status: "complete" });
  if (open.length) return open[0].id;
  const created = await chrome.tabs.create({ url: site.home, active: false });
  const stored = (await chrome.storage.session.get("ownTabs")).ownTabs || [];
  await chrome.storage.session.set({ ownTabs: [...stored, created.id] });
  await loaded(created.id);
  const now = await chrome.tabs.get(created.id);
  if (new URL(now.url).origin !== site.origin) return null;
  return created.id;
}

async function closeOwnTabs() {
  const stored = (await chrome.storage.session.get("ownTabs")).ownTabs || [];
  await Promise.all(stored.map((id) => chrome.tabs.remove(id).catch(() => undefined)));
  await chrome.storage.session.set({ ownTabs: [] });
}

async function pace(site) {
  const wait = MIN_GAP_MS + Math.random() * JITTER_MS - (Date.now() - (lastRequest[site] || 0));
  if (lastRequest[site] && wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  lastRequest[site] = Date.now();
}

async function handle(message) {
  if (message.op === "ping") return { ok: true, result: { version: VERSION } };
  let request;
  try {
    request = plan(message.op, message.args);
  } catch (error) {
    if (error instanceof PolicyError) return { ok: false, error: { kind: "refused", message: error.message } };
    throw error;
  }
  await pace(request.site);
  const tabId = await siteTab(request.site);
  await chrome.alarms.create("flatsearch-tabs", { delayInMinutes: TAB_IDLE_MINUTES });
  if (tabId === null) return { ok: true, result: { status: 401, kind: "redirect", text: "", too_large: false, logged_in: false } };
  const known = (await chrome.storage.session.get("wggIdentity")).wggIdentity || {};
  const [injected] = await chrome.scripting.executeScript({
    target: { tabId }, func: runInPage, args: [{ ...request, identity: known }, MAX_ANSWER_CHARS],
  });
  if (!injected || !injected.result) return { ok: false, error: { kind: "error", message: "the page did not answer" } };
  const { identity, ...result } = injected.result;
  if (identity) await chrome.storage.session.set({ wggIdentity: identity });
  if (result.logged_in === false && request.site === "wggesucht") await chrome.storage.session.remove("wggIdentity");
  return { ok: true, result };
}

function receive(message) {
  if (!message || typeof message.id !== "string") return;
  const reply = (body) => port && port.postMessage({ id: message.id, ...body });
  queue = queue.then(() => handle(message)).then(reply, (error) => reply({
    ok: false, error: { kind: "error", message: String(error && error.message ? error.message : error).slice(0, 200) },
  }));
}

function connect() {
  if (port) return;
  try {
    port = chrome.runtime.connectNative(HOST_NAME);
  } catch {
    port = null;
    return;
  }
  port.onMessage.addListener(receive);
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    port = null;
  });
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE) connect();
  else closeOwnTabs();
});
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
chrome.alarms.create(KEEPALIVE, { periodInMinutes: 0.5 });
connect();

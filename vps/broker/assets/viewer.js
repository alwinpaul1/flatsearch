import RFB from "./novnc/core/rfb.js";

const POLL_MS = 1500;
const SOON_MS = 250;
const LEAVE_MS = 1200;
const KEY_CONTROL = 0xffe3;
const KEY_BACKSPACE = 0xff08;
const KEY_RETURN = 0xff0d;
const GLIDE_MS = 250;
const GLIDE_EASE = "cubic-bezier(0.23, 1, 0.32, 1)";
const SVG_SPACE = "http://www.w3.org/2000/svg";
const MARKS = { connected: "M3 8.5l3.2 3.2L13 4.8", failed: "M4.5 4.5l7 7M11.5 4.5l-7 7", skipped: "M4 8h8" };
const SETTLED = ["connected", "skipped", "failed", "saving"];
const STATE_WORDS = { not_started: "", signing_in: "signing in", saving: "saving", connected: "connected", skipped: "skipped", failed: "failed" };
const ENDINGS = {
  finished: ["Connected", "Your sessions are stored. You can close this tab."],
  cancelled: ["Sign-in closed", "Nothing else was stored."],
  idle: ["Closed after 3 minutes without input", "The sign-in window was closed to keep it from staying open. Nothing else was stored."],
  abandoned: ["This sign-in window was closed", "The page was left for too long. Nothing else was stored."],
  expired: ["Time ran out", "A sign-in window stays open for 20 minutes at most. Nothing else was stored."],
  failed: ["The sign-in window stopped", "It could not start or it closed unexpectedly. Try again, or use the cookie upload on the setup page."],
  stopped: ["The sign-in service restarted", "Your window was closed. Go back and press the button again."],
};

const el = (id) => document.getElementById(id);
const screen = el("screen");
const touch = matchMedia("(pointer: coarse)").matches;
let rfb = null;
let seen = "";
let over = false;
let leaving = false;
let soon = 0;
let glided = false;
const made = new Map();
const glide = document.createElement("span");
glide.className = "glide";
glide.setAttribute("aria-hidden", "true");

function post(action, site) {
  return fetch("/api/command", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(site ? { action, site } : { action }),
  }).then(poll, () => undefined);
}

function connect(password) {
  if (rfb) return;
  const made = new RFB(screen, `wss://${location.host}/api/vnc`, { credentials: { password } });
  made.resizeSession = true;
  made.scaleViewport = true;
  made.focusOnClick = true;
  made.addEventListener("connect", () => made.focus());
  made.addEventListener("disconnect", () => {
    if (rfb === made) rfb = null;
  });
  rfb = made;
}

function disconnect() {
  if (!rfb) return;
  const old = rfb;
  rfb = null;
  old.disconnect();
}

function show(kind, heading, text) {
  el("panel").hidden = false;
  el("dot").className = `dot ${kind}`;
  el("heading").textContent = heading;
  el("text").textContent = text;
}

function mark(state) {
  const holder = document.createElement("span");
  holder.className = `mark ${state}`;
  holder.setAttribute("aria-hidden", "true");
  if (MARKS[state]) {
    const icon = document.createElementNS(SVG_SPACE, "svg");
    icon.setAttribute("viewBox", "0 0 16 16");
    icon.setAttribute("fill", "none");
    icon.setAttribute("stroke", "currentColor");
    icon.setAttribute("stroke-width", "2");
    icon.setAttribute("stroke-linecap", "round");
    icon.setAttribute("stroke-linejoin", "round");
    const path = document.createElementNS(SVG_SPACE, "path");
    path.setAttribute("d", MARKS[state]);
    icon.append(path);
    holder.append(icon);
  }
  return holder;
}

function place() {
  const tab = el("tabs").querySelector('[aria-current="true"]');
  glide.hidden = !tab;
  if (!tab) {
    glided = false;
    return;
  }
  const motion = glided && !matchMedia("(prefers-reduced-motion: reduce)").matches;
  glide.animate(
    [{ width: `${tab.offsetWidth}px`, height: `${tab.offsetHeight}px`, transform: `translate(${tab.offsetLeft}px, ${tab.offsetTop}px)` }],
    { duration: motion ? GLIDE_MS : 0, easing: GLIDE_EASE, fill: "forwards" },
  );
  glided = true;
}

function tabs(view) {
  const nav = el("tabs");
  const sites = view.steps.map((step) => step.site).join(" ");
  nav.hidden = view.steps.length === 0;
  if (nav.dataset.sites !== sites) {
    nav.dataset.sites = sites;
    made.clear();
    nav.replaceChildren(glide, ...view.steps.map((step) => {
      const tab = document.createElement("button");
      tab.type = "button";
      tab.className = "tab";
      tab.addEventListener("click", () => post("select", step.site));
      made.set(step.site, tab);
      return tab;
    }));
  }
  for (const step of view.steps) {
    const tab = made.get(step.site);
    const word = STATE_WORDS[step.state] ?? "";
    tab.setAttribute("aria-current", String(view.active === step.site));
    tab.setAttribute("aria-label", word ? `${step.name}, ${word}` : step.name);
    tab.title = word ? `${step.name}: ${word}` : step.name;
    tab.disabled = view.phase !== "ready" || SETTLED.includes(step.state);
    tab.replaceChildren(...(step.state === "not_started" ? [] : [mark(step.state)]), step.name);
  }
  place();
}

function summary(view) {
  const list = el("list");
  list.hidden = view.steps.length === 0;
  list.replaceChildren(...view.steps.map((step) => {
    const row = document.createElement("li");
    const word = step.state === "not_started" || step.state === "signing_in" ? "not connected" : STATE_WORDS[step.state];
    row.append(mark(step.state === "signing_in" ? "not_started" : step.state), `${step.name}: ${word}${step.state === "connected" && step.message ? ` (${step.message})` : ""}`);
    return row;
  }));
}

function ended(view) {
  over = true;
  disconnect();
  const [heading, text] = ENDINGS[view.outcome] ?? ENDINGS.failed;
  const good = view.outcome === "finished";
  show(good ? "" : "bad", heading, good && view.next ? "Taking you to the next step." : text);
  summary(view);
  for (const id of ["signed", "skip", "paste", "keys", "leave", "notice", "hint"]) el(id).hidden = true;
  const onward = el("onward");
  if (view.next) {
    onward.href = view.next;
    onward.textContent = good ? "Continue" : "Continue without connecting more";
    onward.hidden = false;
    if (good && !leaving) {
      leaving = true;
      setTimeout(() => location.replace(view.next), LEAVE_MS);
    }
  }
  el("back").hidden = good || history.length < 2;
}

function render(view) {
  const text = JSON.stringify({ ...view, seconds_left: 0 });
  if (text === seen) return;
  seen = text;
  tabs(view);
  if (view.phase === "ended") return ended(view);
  const active = view.steps.find((step) => step.site === view.active);
  const saving = view.steps.find((step) => step.state === "saving");
  const stored = view.steps.some((step) => step.state === "connected");
  const ready = view.phase === "ready" && Boolean(active) && !saving;
  el("signed").hidden = !ready;
  el("skip").hidden = !ready;
  el("paste").hidden = !ready || !navigator.clipboard?.readText;
  el("keys").hidden = !ready || !touch;
  el("leave").textContent = stored ? "Done" : "Cancel";
  el("hint").hidden = !ready || Boolean(active.message);
  el("hint").textContent = ready ? `Sign in to ${active.name} below. It is saved by itself once you are in.` : "";
  const choosing = ready && view.app_choice === true && active.site === "immoscout";
  const notice = el("notice");
  notice.hidden = !(ready && active.message);
  notice.classList.toggle("info", ready && (choosing || /^Your inbox is connected/.test(active.message ?? "")));
  el("notice-text").textContent = ready && active.message ? `${active.name}: ${active.message}` : "";
  el("choices").hidden = !choosing;
  if (view.phase === "waiting") return show("wait", "Your sign-in window starts in a few seconds", "Other people are signing in right now. This page continues by itself.");
  if (view.phase === "starting") return show("wait", "Opening your sign-in window", "This takes a few seconds.");
  if (saving) return show("wait", `Saving your ${saving.name} session`, "The window comes back in a moment.");
  if (!active) return show("wait", "One moment", "The next sign-in page is opening.");
  el("panel").hidden = true;
  connect(view.password);
}

async function poll() {
  if (over) return;
  let response;
  try {
    response = await fetch("/api/state", { cache: "no-store" });
  } catch {
    return;
  }
  if (response.status === 404) {
    over = true;
    disconnect();
    show("bad", "This sign-in has ended", "Go back to the setup page to start again.");
    el("back").hidden = history.length < 2;
    for (const id of ["signed", "skip", "paste", "keys", "leave", "notice", "hint"]) el(id).hidden = true;
    return;
  }
  if (!response.ok) return;
  const view = await response.json();
  render(view);
  clearTimeout(soon);
  if (view.phase === "starting" || (view.phase === "ready" && !view.active)) soon = setTimeout(poll, SOON_MS);
}

function keysym(char) {
  const code = char.codePointAt(0);
  if (char === "\n") return KEY_RETURN;
  return code < 0x100 ? code : 0x01000000 + code;
}

el("signed").addEventListener("click", () => post("signed"));
el("skip").addEventListener("click", () => post("skip"));
el("app-google").addEventListener("click", () => post("app_google", "immoscout"));
el("app-apple").addEventListener("click", () => post("app_apple", "immoscout"));
el("app-password").addEventListener("click", () => post("app_password", "immoscout"));
el("leave").addEventListener("click", () => post(el("leave").textContent === "Done" ? "done" : "cancel"));
el("back").addEventListener("click", () => history.back());
el("paste").addEventListener("click", async () => {
  if (!rfb) return;
  let text = "";
  try {
    text = await navigator.clipboard.readText();
  } catch {
    return;
  }
  if (!text) return;
  rfb.clipboardPasteFrom(text);
  setTimeout(() => {
    if (!rfb) return;
    rfb.sendKey(KEY_CONTROL, "ControlLeft", true);
    rfb.sendKey(0x76, "KeyV");
    rfb.sendKey(KEY_CONTROL, "ControlLeft", false);
    rfb.focus();
  }, 200);
});

const typing = el("typing");
el("keys").addEventListener("click", () => typing.focus());
typing.addEventListener("input", () => {
  if (rfb) for (const char of typing.value) rfb.sendKey(keysym(char));
  typing.value = "";
});
typing.addEventListener("keydown", (event) => {
  if (!rfb) return;
  if (event.key === "Backspace") rfb.sendKey(KEY_BACKSPACE, "Backspace");
  if (event.key === "Enter") {
    rfb.sendKey(KEY_RETURN, "Enter");
    event.preventDefault();
  }
});

addEventListener("resize", place);
document.fonts?.ready.then(place);
poll();
setInterval(poll, POLL_MS);

export const HOST_NAME = "de.flatsearch.bridge";
export const MAX_TEXT = 5000;
export const MAX_ANSWER_CHARS = 900000;
const KA_GATEWAY = "https://gateway.kleinanzeigen.de/messagebox/api";
const KA_WARNINGS = "warnPhoneNumber=true&warnEmail=true&warnBankDetails=true";

export const SITES = {
  wggesucht: { origin: "https://www.wg-gesucht.de", home: "https://www.wg-gesucht.de/", tabs: "https://www.wg-gesucht.de/*" },
  kleinanzeigen: {
    origin: "https://www.kleinanzeigen.de", home: "https://www.kleinanzeigen.de/m-nachrichten.html",
    tabs: "https://www.kleinanzeigen.de/*",
  },
};

export class PolicyError extends Error {}

function digits(value, name, min = 1, max = 20) {
  const text = String(value ?? "");
  if (!new RegExp(`^\\d{${min},${max}}$`).test(text)) throw new PolicyError(`${name} must be a number`);
  return text;
}

function whole(value, name, low, high) {
  if (!Number.isInteger(value) || value < low || value > high) throw new PolicyError(`${name} is out of range`);
  return value;
}

function thread(value) {
  const text = String(value ?? "");
  if (!/^[A-Za-z0-9:_.-]{1,120}$/.test(text)) throw new PolicyError("conversation id has an unexpected form");
  return encodeURIComponent(text);
}

function message(value) {
  if (typeof value !== "string" || !value.trim() || value.length > MAX_TEXT) {
    throw new PolicyError(`text must be 1 to ${MAX_TEXT} characters`);
  }
  return value;
}

function mode(value) {
  if (value !== "include" && value !== "omit") throw new PolicyError("credentials mode must be known before sending");
  return value;
}

const OPERATIONS = {
  "wgg.session": () => ({ site: "wggesucht", method: "GET", url: null }),
  "wgg.list": (a) => ({
    site: "wggesucht", method: "GET",
    url: `/api/conversations/user/{uid}?page=${whole(a.page, "page", 1, 40)}&limit=${whole(a.limit, "limit", 1, 50)}&language=de&filter_type=0`,
  }),
  "wgg.unread": () => ({ site: "wggesucht", method: "GET", url: "/api/conversations/users/{uid}/unread" }),
  "wgg.read": (a) => ({
    site: "wggesucht", method: "GET", url: `/api/conversations/${digits(a.id, "id")}/user/{uid}?language=de`,
  }),
  "wgg.reply": (a) => ({
    site: "wggesucht", method: "PUT",
    url: `/ajax/conversations.php?action=conversations&conversation_id=${digits(a.id, "id")}`
      + `&ad_id=${digits(a.ad_id, "ad_id", 6, 12)}&conversation_ad_type=${digits(a.ad_type, "ad_type", 1, 1)}`,
    body: { text: message(a.text), extra: {} },
  }),
  "wgg.contact": (a) => ({
    site: "wggesucht", method: "POST", url: "/ajax/conversations.php?action=conversations",
    body: { text: message(a.text), extra: { ad_type: "0", ad_id: digits(a.ad_id, "ad_id", 6, 12) } },
  }),
  "ka.session": () => ({ site: "kleinanzeigen", method: "GET", url: null }),
  "ka.list": (a) => ({
    site: "kleinanzeigen", method: "GET",
    url: `${KA_GATEWAY}/users/{uid}/conversations?page=${whole(a.page, "page", 0, 40)}&size=${whole(a.size, "size", 1, 50)}`,
  }),
  "ka.read": (a) => ({
    site: "kleinanzeigen", method: "GET", url: `${KA_GATEWAY}/users/{uid}/conversations/${thread(a.id)}?${KA_WARNINGS}`,
  }),
  "ka.reply": (a) => ({
    site: "kleinanzeigen", method: "POST", credentials: mode(a.credentials),
    url: `${KA_GATEWAY}/users/{uid}/conversations/${thread(a.id)}?${KA_WARNINGS}`,
    body: { text: message(a.text) },
  }),
};

export function plan(op, args) {
  if (typeof op !== "string" || !Object.hasOwn(OPERATIONS, op)) throw new PolicyError("unknown operation");
  if (args === null || typeof args !== "object" || Array.isArray(args)) throw new PolicyError("arguments must be an object");
  const built = OPERATIONS[op](args);
  const site = SITES[built.site];
  if (built.url !== null) {
    const target = new URL(built.url.replace("{uid}", "0"), site.origin);
    const allowed = built.site === "wggesucht" ? [site.origin] : ["https://gateway.kleinanzeigen.de"];
    if (!allowed.includes(target.origin) || target.username || target.password) throw new PolicyError("target is not allowed");
  }
  return { op, body: null, credentials: null, ...built };
}

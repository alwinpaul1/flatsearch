export const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
const ACCEPT = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
const ACCEPT_LANGUAGE = "de-DE,de;q=0.9,en;q=0.8";
const TIMEOUT_MS = 30_000;
const MIN_GAP_MS = 1000;
const JITTER_MS = 1000;
const REDIRECT_STATUSES = [301, 302, 303, 307, 308];
export const MAX_PAGE_BYTES = 3 * 1024 * 1024;
export const MAX_WAITING = 40;
const MAX_COOKIES = 50;
const MAX_COOKIE_LENGTH = 4096;

export type ErrorKind = "captcha" | "blocked" | "error";

export class SiteError extends Error {
  readonly kind: ErrorKind = "error";
}

export class SiteBlocked extends SiteError {
  override readonly kind: ErrorKind = "blocked";
}

export class CaptchaRequired extends SiteBlocked {
  override readonly kind: ErrorKind = "captcha";
}

export interface Page {
  status: number;
  url: string;
  text: string;
}

export interface Call {
  headers?: Record<string, string>;
  body?: string;
}

export interface SessionOptions {
  botCheck?: RegExp;
  userAgent?: string;
  headers?: Record<string, string>;
  fetcher?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

export class Session {
  private readonly cookies = new Map<string, string>();
  private readonly botCheck: RegExp;
  private readonly userAgent: string;
  private readonly extraHeaders: Record<string, string>;
  private readonly fetcher: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly origin: string;
  private last = 0;
  private waiting = 0;
  private queue: Promise<unknown> = Promise.resolve();
  requests = 0;

  constructor(readonly site: string, readonly host: string, options: SessionOptions = {}) {
    this.origin = `https://${host}`;
    this.botCheck = options.botCheck ?? /captcha/i;
    this.userAgent = options.userAgent || DEFAULT_USER_AGENT;
    this.extraHeaders = options.headers ?? {};
    this.fetcher = options.fetcher ?? ((input, init) => fetch(input, init));
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  private async pace(): Promise<void> {
    if (this.last) {
      const wait = MIN_GAP_MS + Math.random() * JITTER_MS - (Date.now() - this.last);
      if (wait > 0) await this.sleep(wait);
    }
    this.last = Date.now();
  }

  private allowed(url: string): boolean {
    try {
      const target = new URL(url);
      return target.origin === this.origin && !target.username && !target.password;
    } catch {
      return false;
    }
  }

  private remember(cookie: string): void {
    const pair = cookie.split(";", 1)[0];
    const at = pair.indexOf("=");
    if (at <= 0 || pair.length > MAX_COOKIE_LENGTH) return;
    const name = pair.slice(0, at).trim();
    if (!this.cookies.has(name) && this.cookies.size >= MAX_COOKIES) return;
    this.cookies.set(name, pair.slice(at + 1).trim());
  }

  private async text(response: Response): Promise<string> {
    if (!response.body) return "";
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let size = 0;
    let text = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_PAGE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new SiteError(`${this.site}: the page is larger than this server reads`);
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  }

  private async request(url: string, call: Call = {}): Promise<Response> {
    if (!this.allowed(url)) throw new SiteError(`${this.site}: refused to fetch a URL outside ${this.origin}`);
    const headers: Record<string, string> = {
      "User-Agent": this.userAgent, Accept: ACCEPT, "Accept-Language": ACCEPT_LANGUAGE, ...this.extraHeaders, ...call.headers,
    };
    if (this.cookies.size) headers.Cookie = [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
    if (call.body !== undefined) headers["Content-Type"] = "application/json";
    this.requests += 1;
    let response: Response;
    try {
      response = await this.fetcher(url, {
        method: call.body === undefined ? "GET" : "POST", headers, body: call.body, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new SiteError(`${this.site}: network error while fetching ${url}`);
    }
    for (const cookie of response.headers.getSetCookie?.() ?? []) this.remember(cookie);
    return response;
  }

  get(url: string, maxRedirects: number, call: Call = {}): Promise<Page> {
    if (this.waiting >= MAX_WAITING) {
      return Promise.reject(new SiteError(`${this.site}: too many requests are waiting for this access key. Wait for them to finish.`));
    }
    this.waiting += 1;
    const turn = this.queue.then(() => this.load(url, maxRedirects, call)).finally(() => {
      this.waiting -= 1;
    });
    this.queue = turn.catch(() => undefined);
    return turn;
  }

  post(url: string, body: unknown, call: Call = {}): Promise<Page> {
    return this.get(url, 0, { ...call, body: JSON.stringify(body) });
  }

  private async load(url: string, maxRedirects: number, call: Call): Promise<Page> {
    await this.pace();
    let current = url;
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const response = await this.request(current, hop === 0 ? call : { headers: call.headers });
      if (!REDIRECT_STATUSES.includes(response.status)) {
        return { status: response.status, url: current, text: await this.text(response) };
      }
      await response.body?.cancel();
      let target: URL | null = null;
      try {
        target = new URL(response.headers.get("Location") ?? "", current);
      } catch {
        target = null;
      }
      if (!target || !this.allowed(target.href) || this.botCheck.test(target.pathname + target.search)) {
        throw new CaptchaRequired(
          `${this.site} redirected to a captcha or bot check. Do not retry; this server never solves captchas. `
          + "Wait before searching this site again.");
      }
      current = target.href;
    }
    throw new SiteBlocked(`${this.site} kept redirecting; the URL may be invalid`);
  }
}

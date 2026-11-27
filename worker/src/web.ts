export const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
const ACCEPT = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
const ACCEPT_LANGUAGE = "de-DE,de;q=0.9,en;q=0.8";
const TIMEOUT_MS = 30_000;
const MIN_GAP_MS = 1000;
const JITTER_MS = 1000;
const REDIRECT_STATUSES = [301, 302, 303, 307, 308];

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

export interface SessionOptions {
  botCheck?: RegExp;
  userAgent?: string;
  fetcher?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

export class Session {
  private readonly cookies = new Map<string, string>();
  private readonly botCheck: RegExp;
  private readonly userAgent: string;
  private readonly fetcher: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private last = 0;
  private queue: Promise<unknown> = Promise.resolve();
  requests = 0;

  constructor(readonly site: string, readonly host: string, options: SessionOptions = {}) {
    this.botCheck = options.botCheck ?? /captcha/i;
    this.userAgent = options.userAgent || DEFAULT_USER_AGENT;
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

  private async request(url: string): Promise<Response> {
    const headers: Record<string, string> = {
      "User-Agent": this.userAgent, Accept: ACCEPT, "Accept-Language": ACCEPT_LANGUAGE,
    };
    if (this.cookies.size) headers.Cookie = [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
    this.requests += 1;
    let response: Response;
    try {
      response = await this.fetcher(url, { headers, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch {
      throw new SiteError(`${this.site}: network error while fetching ${url}`);
    }
    for (const cookie of response.headers.getSetCookie?.() ?? []) {
      const pair = cookie.split(";", 1)[0];
      const at = pair.indexOf("=");
      if (at > 0) this.cookies.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
    }
    return response;
  }

  get(url: string, maxRedirects: number): Promise<Page> {
    const turn = this.queue.then(() => this.load(url, maxRedirects));
    this.queue = turn.catch(() => undefined);
    return turn;
  }

  private async load(url: string, maxRedirects: number): Promise<Page> {
    await this.pace();
    let current = url;
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const response = await this.request(current);
      if (!REDIRECT_STATUSES.includes(response.status)) {
        return { status: response.status, url: current, text: await response.text() };
      }
      await response.body?.cancel();
      const target = new URL(response.headers.get("Location") ?? "", current);
      if (target.hostname !== this.host || this.botCheck.test(target.pathname + target.search)) {
        throw new CaptchaRequired(
          `${this.site} redirected to a captcha or bot check. Do not retry; this server never solves captchas. `
          + "Wait before searching this site again.");
      }
      current = target.href;
    }
    throw new SiteBlocked(`${this.site} kept redirecting; the URL may be invalid`);
  }
}

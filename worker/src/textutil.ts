import { decodeHTML } from "entities";

const MONTHS: Record<string, number> = {
  januar: 1, februar: 2, "märz": 3, maerz: 3, april: 4, mai: 5, juni: 6, juli: 7,
  august: 8, september: 9, oktober: 10, november: 11, dezember: 12,
  january: 1, february: 2, march: 3, may: 5, june: 6, july: 7, october: 10, december: 12,
};

const HIDDEN_CHARACTERS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]|[\u{E0000}-\u{E007F}]/gu;

export const visible = (text: string): string => text.replace(HIDDEN_CHARACTERS, "");

export const unescape = (text: string): string => visible(decodeHTML(text));

export function dropElements(html: string, tags: string[]): string {
  let current = html;
  for (const tag of tags) {
    const open = `<${tag}`;
    const close = `</${tag}>`;
    let kept = "";
    let at = 0;
    for (;;) {
      const start = current.indexOf(open, at);
      if (start < 0) break;
      const end = current.indexOf(close, start + open.length);
      if (end < 0) break;
      kept += current.slice(at, start);
      at = end + close.length;
    }
    current = kept + current.slice(at);
  }
  return current;
}

export function absoluteUrl(href: string, base: string): string | null {
  try {
    const url = new URL(href, base);
    return url.origin === base && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

export const pad2 = (value: number): string => String(value).padStart(2, "0");

export function replaceTags(html: string, replacement: string | ((tag: string) => string)): string {
  let kept = "";
  let copied = 0;
  let from = 0;
  for (;;) {
    const start = html.indexOf("<", from);
    if (start < 0) break;
    if (html[start + 1] === ">") {
      from = start + 1;
      continue;
    }
    const end = html.indexOf(">", start + 1);
    if (end < 0) break;
    kept += html.slice(copied, start) + (typeof replacement === "string" ? replacement : replacement(html.slice(start, end + 1)));
    copied = end + 1;
    from = copied;
  }
  return kept + html.slice(copied);
}

export function stripTags(fragment: string): string {
  return unescape(replaceTags(fragment, " ")).replace(/\s+/g, " ").trim();
}

export function euro(value: string | null | undefined): number | null {
  const m = /\d[\d.]*/.exec(value ?? "");
  return m ? parseInt(m[0].replaceAll(".", ""), 10) : null;
}

export function number(value: string | null | undefined): number | null {
  const m = /\d+(?:[.,]\d+)?/.exec(value ?? "");
  return m ? parseFloat(m[0].replace(",", ".")) : null;
}

export function isoDate(value: string | null | undefined): string | null {
  const m = /(\d{1,2})\.(\d{1,2})\.(\d{4})/.exec(value ?? "");
  return m ? `${m[3]}-${pad2(parseInt(m[2], 10))}-${pad2(parseInt(m[1], 10))}` : null;
}

export function isoMonth(value: string | null | undefined): string | null {
  const m = /([A-Za-zäÄ]+)\s+(\d{4})/.exec(value ?? "");
  const month = m ? MONTHS[m[1].toLowerCase()] : undefined;
  return m && month ? `${m[2]}-${pad2(month)}` : null;
}

export function isoDateOrMonth(value: string | null | undefined): string | null {
  return isoDate(value) ?? isoMonth(value) ?? (value && value.trim() ? value.trim() : null);
}

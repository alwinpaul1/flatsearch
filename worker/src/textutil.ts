import { decodeHTML } from "entities";

const MONTHS: Record<string, number> = {
  januar: 1, februar: 2, "märz": 3, maerz: 3, april: 4, mai: 5, juni: 6, juli: 7,
  august: 8, september: 9, oktober: 10, november: 11, dezember: 12,
  january: 1, february: 2, march: 3, may: 5, june: 6, july: 7, october: 10, december: 12,
};

export const unescape = (text: string): string => decodeHTML(text);

export const pad2 = (value: number): string => String(value).padStart(2, "0");

export function stripTags(fragment: string): string {
  return unescape(fragment.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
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

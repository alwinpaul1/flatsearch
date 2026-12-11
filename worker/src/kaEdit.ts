import { visible } from "./textutil";
import { SiteError } from "./web";

export const AD_KEY = "{http://www.ebayclassifiedsgroup.com/schema/ad/v1}ad";
export const PRICE_TYPES = ["FIXED", "NEGOTIABLE", "SPECIFIED_AMOUNT"] as const;
export type PriceType = (typeof PRICE_TYPES)[number];
export const MAX_PRICE_EUR = 1_000_000;

type Json = Record<string, unknown>;

export interface PriceEdit {
  old_price: number | null;
  old_price_type: string | null;
  new_price: number | null;
  price_type: string | null;
  changed: boolean;
}

export interface OwnAd {
  body: Json;
  price: number | null;
  priceType: string | null;
  content: string;
}

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

const wrapped = (node: unknown): unknown => (isObject(node) ? node.value : undefined);

const scalar = (node: unknown): string => {
  const found = wrapped(node);
  return typeof found === "string" || typeof found === "number" ? String(found).trim() : "";
};

export const isPriceType = (value: unknown): value is PriceType => PRICE_TYPES.some((type) => type === value);

const pictureUrls = (pictures: unknown): string[][] => {
  const list = isObject(pictures) && Array.isArray(pictures.picture) ? pictures.picture : [];
  return list.map((picture) => (isObject(picture) && Array.isArray(picture.link) ? picture.link : [])
    .map((link) => (isObject(link) && typeof link.href === "string" ? link.href : ""))
    .filter(Boolean));
};

export function readOwnAd(body: unknown, adId: string, userId: string, requireWhole = true): OwnAd {
  const holder = isObject(body) ? body[AD_KEY] : null;
  const ad = wrapped(holder);
  if (!isObject(body) || !isObject(ad)) throw new SiteError("Kleinanzeigen did not return the ad in the expected shape.");
  if (String(ad.id ?? "") !== adId) throw new SiteError(`Kleinanzeigen answered with a different ad than ${adId}.`);
  if (!userId || scalar(ad["user-id"]) !== userId) {
    throw new SiteError(`Ad ${adId} is not confirmed as an ad of the connected Kleinanzeigen account.`);
  }
  const title = scalar(ad.title);
  const description = scalar(ad.description);
  if (requireWhole && (!title || !description || !isObject(ad.category) || !isObject(ad["ad-address"]))) {
    throw new SiteError("Kleinanzeigen returned the ad without its title, description, category or address, so it cannot be sent back whole.");
  }
  const price = isObject(ad.price) ? ad.price : {};
  const amount = scalar(price.amount);
  const parsed = amount === "" ? NaN : Number(amount);
  const priceType = visible(scalar(price["price-type"])).trim().slice(0, 40) || null;
  const content = JSON.stringify({ title, description, pictures: pictureUrls(ad.pictures) });
  return { body, price: Number.isFinite(parsed) ? parsed : null, priceType, content };
}

export function targetPriceType(current: OwnAd, wanted: PriceType | undefined): PriceType {
  if (wanted) return wanted;
  if (isPriceType(current.priceType)) return current.priceType;
  throw new SiteError(`Nothing was changed. The ad's price type is ${current.priceType ?? "not readable"}; pass price_type FIXED, NEGOTIABLE or SPECIFIED_AMOUNT to set a price on it.`);
}

export function withPrice(body: Json, price: number, priceType: PriceType): Json {
  const next = structuredClone(body);
  const ad = (next[AD_KEY] as Json).value as Json;
  const current = isObject(ad.price) ? ad.price : {};
  const amount = isObject(current.amount) ? current.amount : {};
  const kind = isObject(current["price-type"]) ? current["price-type"] : {};
  const currency = isObject(current["currency-iso-code"]) ? current["currency-iso-code"] : {};
  const hasCurrency = scalar(currency) !== "" || scalar(wrapped(currency)) !== "";
  ad.price = {
    ...current, amount: { ...amount, value: price }, "price-type": { ...kind, value: priceType },
    ...(hasCurrency ? {} : { "currency-iso-code": { ...currency, value: { value: "EUR" } } }),
  };
  return next;
}

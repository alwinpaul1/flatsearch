import { visible } from "./textutil";
import { SiteError } from "./web";

export const AD_KEY = "{http://www.ebayclassifiedsgroup.com/schema/ad/v1}ad";
export const PRICE_TYPES = ["SPECIFIED_AMOUNT", "NEGOTIABLE", "FIXED"] as const;
export type PriceTypeInput = (typeof PRICE_TYPES)[number];
export type PriceType = "SPECIFIED_AMOUNT" | "NEGOTIABLE";
export const MAX_PRICE_EUR = 1_000_000;
export const KA_AD_CONTENT_TYPE = "application/json; charset=utf-8";

const NO_AMOUNT_TYPES = new Set(["PLEASE_CONTACT", "GIVE_AWAY"]);

type Json = Record<string, unknown>;

export interface PriceEdit {
  old_price: number | null;
  old_price_type: string | null;
  new_price: number | null;
  price_type: string | null;
  changed: boolean;
}

export interface PictureLink {
  rel: string;
  href: string;
}

export interface AdParts {
  id: string;
  title: string;
  description: string;
  contactName: string;
  imprint: string;
  posterType: string;
  adType: string;
  categoryId: string;
  locationIds: string[];
  address: [string, string][];
  pictures: PictureLink[][];
  attributes: { name: string; values: string[] }[];
  shippingIds: string[];
  buyNow: boolean;
}

export interface OwnAd {
  parts: AdParts | null;
  price: number | null;
  priceType: string | null;
  content: string;
}

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

const many = (value: unknown): unknown[] => (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]);

function raw(node: unknown): string {
  let current = node;
  for (let depth = 0; depth < 4 && isObject(current) && "value" in current; depth++) current = current.value;
  return typeof current === "string" || typeof current === "number" || typeof current === "boolean" ? String(current) : "";
}

const scalar = (node: unknown): string => raw(node).trim();

const plainText = (node: unknown): string => raw(node).replace(/<br\s*\/?>/gi, "\n");

const DIGITS = /^\d{1,12}$/;
const ELEMENT_NAME = /^[A-Za-z][A-Za-z0-9-]{0,40}$/;

export const isPriceTypeInput = (value: unknown): value is PriceTypeInput => PRICE_TYPES.some((type) => type === value);

export const normalizePriceType = (value: PriceTypeInput): PriceType => (value === "NEGOTIABLE" ? "NEGOTIABLE" : "SPECIFIED_AMOUNT");

function pictureLinks(pictures: unknown): PictureLink[][] {
  return many(isObject(pictures) ? pictures.picture : undefined).map((picture) =>
    many(isObject(picture) ? picture.link : undefined)
      .filter(isObject)
      .map((link) => ({ rel: scalar(link.rel), href: scalar(link.href) }))
      .filter((link) => link.href !== ""));
}

function locationIds(ad: Json): string[] {
  const holder = ad.locations;
  const listed = isObject(holder) && "location" in holder ? many(holder.location) : many(holder);
  return listed.map((location) => (isObject(location) ? scalar(location.id) : "")).filter((id) => DIGITS.test(id));
}

function attributeList(attributes: unknown): { name: string; values: string[] }[] {
  return many(isObject(attributes) ? attributes.attribute : undefined)
    .filter(isObject)
    .map((item) => ({
      name: typeof item.name === "string" ? item.name : "",
      values: many(item.value).map(raw).filter((value) => value.trim() !== ""),
    }))
    .filter((item) => item.name !== "" && item.values.length > 0);
}

function addressFields(address: unknown): [string, string][] {
  if (!isObject(address)) return [];
  return Object.entries(address)
    .filter(([key]) => ELEMENT_NAME.test(key))
    .map(([key, value]): [string, string] => [key, raw(value)])
    .filter(([, value]) => value.trim() !== "");
}

function shippingIds(options: unknown): string[] {
  return many(isObject(options) ? options["shipping-option"] : undefined)
    .map((option) => (isObject(option) ? scalar(option.id) : scalar(option)))
    .filter(Boolean);
}

function buyNowSelected(node: unknown): boolean {
  return isObject(node) && scalar(node.selected ?? node.value).toLowerCase() === "true";
}

function contentOf(ad: Json): string {
  const pictures = pictureLinks(ad.pictures).map((links) => links.map((link) => link.href));
  return JSON.stringify({ title: scalar(ad.title), description: plainText(ad.description).trim(), pictures });
}

function wholeAd(ad: Json, adId: string): AdParts {
  const title = raw(ad.title);
  const description = plainText(ad.description);
  const categoryId = isObject(ad.category) ? scalar(ad.category.id) : "";
  const locations = locationIds(ad);
  const pictures = pictureLinks(ad.pictures);
  const missing = [
    title.trim() ? "" : "title",
    description.trim() ? "" : "description",
    DIGITS.test(categoryId) ? "" : "category id",
    locations.length ? "" : "location id",
    pictures.length && pictures.every((links) => links.length > 0) ? "" : "picture links",
  ].filter(Boolean);
  if (missing.length) {
    throw new SiteError(`Nothing was changed. Kleinanzeigen returned the ad without its ${missing.join(", ")}, so it cannot be sent back whole.`);
  }
  return {
    id: adId, title, description,
    contactName: raw(ad["contact-name"]), imprint: raw(ad.imprint),
    posterType: scalar(ad["poster-type"]) || "PRIVATE", adType: scalar(ad["ad-type"]) || "OFFERED",
    categoryId, locationIds: locations, address: addressFields(ad["ad-address"]), pictures,
    attributes: attributeList(ad.attributes), shippingIds: shippingIds(ad["shipping-options"]), buyNow: buyNowSelected(ad["buy-now"]),
  };
}

function priceOf(ad: Json): { price: number | null; priceType: string | null } {
  const block = isObject(ad.price) ? ad.price : {};
  const amount = scalar(block.amount);
  const parsed = amount === "" ? NaN : Number(amount);
  const priceType = visible(scalar(block["price-type"])).trim().slice(0, 40) || null;
  return { price: Number.isFinite(parsed) ? parsed : null, priceType };
}

function adValue(body: unknown): Json | null {
  const holder = isObject(body) ? body[AD_KEY] : null;
  return isObject(holder) && isObject(holder.value) ? holder.value : null;
}

export function readOwnAd(body: unknown, adId: string, userId: string, requireWhole = true): OwnAd {
  const ad = adValue(body);
  if (!ad) throw new SiteError("Kleinanzeigen did not return the ad in the expected shape.");
  if (String(ad.id ?? "") !== adId) throw new SiteError(`Kleinanzeigen answered with a different ad than ${adId}.`);
  if (!userId || scalar(ad["user-id"]) !== userId) {
    throw new SiteError(`Ad ${adId} is not confirmed as an ad of the connected Kleinanzeigen account.`);
  }
  return { parts: requireWhole ? wholeAd(ad, adId) : null, ...priceOf(ad), content: contentOf(ad) };
}

export function targetPriceType(current: OwnAd, wanted: PriceTypeInput | undefined): PriceType {
  if (wanted) return normalizePriceType(wanted);
  if (current.priceType === "SPECIFIED_AMOUNT" || current.priceType === "NEGOTIABLE") return current.priceType;
  if (current.priceType && NO_AMOUNT_TYPES.has(current.priceType)) return "SPECIFIED_AMOUNT";
  throw new SiteError(`Nothing was changed. The ad's price type is ${current.priceType ?? "not readable"}; pass price_type SPECIFIED_AMOUNT (fixed price) or NEGOTIABLE (VB) to set a price on it.`);
}

const INVALID_XML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g;

function xml(text: string, attribute = false): string {
  const escaped = text.replace(INVALID_XML, "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&apos;").replace(/\r/g, "&#13;");
  return attribute ? escaped.replace(/\n/g, "&#10;").replace(/\t/g, "&#9;") : escaped;
}

const NAMESPACES = [
  ["types", "types"], ["cat", "category"], ["ad", "ad"], ["loc", "location"], ["attr", "attribute"],
  ["pic", "picture"], ["medias", "media"], ["shipping", "shipping"], ["payment", "payment"],
].map(([prefix, schema]) => `xmlns:${prefix}="http://www.ebayclassifiedsgroup.com/schema/${schema}/v1"`).join(" ");

export function buildAdXml(parts: AdParts, email: string, price: number, priceType: PriceType): string {
  const optional = (tag: string, value: string) => (value.trim() ? `<ad:${tag}>${xml(value)}</ad:${tag}>` : "");
  const address = parts.address.length
    ? `<ad:ad-address>${parts.address.map(([key, value]) => `<types:${key}>${xml(value)}</types:${key}>`).join("")}</ad:ad-address>`
    : "<ad:ad-address />";
  const pictures = parts.pictures
    .map((links) => `<pic:picture>${links.map((link) => `<pic:link rel="${xml(link.rel, true)}" href="${xml(link.href, true)}" />`).join("")}</pic:picture>`)
    .join("");
  const attributes = parts.attributes
    .map((item) => `<attr:attribute name="${xml(item.name, true)}">${item.values.map((value) => `<attr:value>${xml(value)}</attr:value>`).join("")}</attr:attribute>`)
    .join("");
  const shipping = parts.shippingIds.length
    ? `<shipping:shipping-options>${parts.shippingIds.map((id) => `<shipping:shipping-option id="${xml(id, true)}" />`).join("")}</shipping:shipping-options>`
    : "<shipping:shipping-options />";
  return "<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>"
    + `<ad:ad ${NAMESPACES} locale="en_US" id="${xml(parts.id, true)}">`
    + `<ad:title>${xml(parts.title)}</ad:title>`
    + `<ad:description>${xml(parts.description)}</ad:description>`
    + optional("contact-name", parts.contactName)
    + optional("imprint", parts.imprint)
    + `<ad:email>${xml(email)}</ad:email>`
    + `<ad:poster-type><ad:value>${xml(parts.posterType)}</ad:value></ad:poster-type>`
    + `<ad:ad-type><ad:value>${xml(parts.adType)}</ad:value></ad:ad-type>`
    + `<cat:category id="${xml(parts.categoryId, true)}" />`
    + `<loc:locations>${parts.locationIds.map((id) => `<loc:location id="${xml(id, true)}" />`).join("")}</loc:locations>`
    + address
    + `<ad:price><types:price-type><types:value>${priceType}</types:value></types:price-type><types:amount>${price}</types:amount></ad:price>`
    + "<medias:medias />"
    + `<pic:pictures>${pictures}</pic:pictures>`
    + `<attr:attributes>${attributes}</attr:attributes>`
    + shipping
    + `<payment:buy-now selected="${parts.buyNow}" />`
    + "</ad:ad>";
}

const PRICE_BLOCK_CHARS = 2000;

export function ownAdReport(body: unknown, adId: string, userId: string): Record<string, unknown> {
  const ad = adValue(body);
  if (!ad) return { readable: false, body_keys: isObject(body) ? Object.keys(body).map((key) => key.slice(0, 80)).slice(0, 40) : [] };
  const pictures = pictureLinks(ad.pictures);
  const priceText = JSON.stringify(ad.price ?? null);
  let missing: string[] = [];
  try {
    wholeAd(ad, adId);
  } catch (error) {
    missing = [(error as Error).message];
  }
  return {
    readable: true,
    same_ad: String(ad.id ?? "") === adId,
    owner_matches: Boolean(userId) && scalar(ad["user-id"]) === userId,
    ad_keys: Object.keys(ad).map((key) => key.slice(0, 60)).sort().slice(0, 80),
    price_block: priceText.length <= PRICE_BLOCK_CHARS ? ad.price ?? null : `${priceText.slice(0, PRICE_BLOCK_CHARS)}…`,
    ...(({ price, priceType }) => ({ price_parsed: price, price_type_parsed: priceType }))(priceOf(ad)),
    picture_count: many(isObject(ad.pictures) ? ad.pictures.picture : undefined).length,
    first_picture_rels: (pictures[0] ?? []).map((link) => link.rel.slice(0, 40)),
    category_id: isObject(ad.category) ? scalar(ad.category.id).slice(0, 20) || null : null,
    location_ids: locationIds(ad),
    attribute_names: many(isObject(ad.attributes) ? ad.attributes.attribute : undefined)
      .map((item) => (isObject(item) && typeof item.name === "string" ? item.name.slice(0, 80) : "")).filter(Boolean),
    refusal: missing[0] ?? null,
  };
}

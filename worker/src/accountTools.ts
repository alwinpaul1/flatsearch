import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import { failureText, UNTRUSTED_NOTICE, type AccountService } from "./accounts";
import { runProbes } from "./diagnostic";
import type { ConversationImage, Fetcher } from "./accountSites";
import { CREATE_PRICE_TYPES, isPhotoLink, MAX_AD_PHOTOS, MAX_PHOTO_BYTES } from "./kaCreate";
import { MAX_PRICE_EUR, PRICE_TYPES } from "./kaEdit";

const Site = z.enum(["kleinanzeigen", "wggesucht", "immoscout"]);
const LoginSite = Site;
const Text = z.string().min(1).max(5000).describe("The exact message text. Show it to the user and wait for approval before confirm=true.");

const Photos = z.array(z.array(z.object({
  rel: z.string().min(1).max(40), href: z.string().max(2048).refine(isPhotoLink, "must be a link returned by upload_ad_photo"),
})).min(1).max(12)).min(1).max(MAX_AD_PHOTOS).describe("The photo value of each upload_ad_photo answer, in display order.");

export const accountInputs = {
  status: z.object({}),
  login: z.object({
    site: LoginSite,
    method: z.enum(["setup_link"]).default("setup_link").describe("Only the single-use setup link exists. The user signs in on the real site himself."),
  }),
  logout: z.object({ site: LoginSite }),
  list: z.object({
    site: Site,
    page: z.number().int().min(1).max(20).default(1),
    limit: z.number().int().min(1).max(50).default(25),
  }),
  get: z.object({ site: Site, id: z.string().min(1).max(120).describe("Conversation id from list_conversations.") }),
  reply: z.object({
    site: Site, id: z.string().min(1).max(120), text: Text,
    confirm: z.boolean().default(false).describe("Must be true to send. Only set it after the user approved this exact text."),
  }),
  contact: z.object({
    site: Site, ad: z.string().min(1).max(2048).describe("Ad URL or numeric ad id on the chosen site."), text: Text,
    confirm: z.boolean().default(false).describe("Must be true to send. Only set it after the user approved this exact text."),
    contact_fields: z.record(z.string().max(60), z.string().max(500)).nullish()
      .describe("Extra fields the ad asks for, only values the user gave. Kleinanzeigen lists the required ones when they are missing. "
        + "ImmoScout24 needs firstname and lastname on every first message unless the user's own ImmoScout24 profile has them, and sends nothing without them; "
        + "it also takes salutation (MALE, FEMALE or NO_SALUTATION), phone, street, houseNumber, postcode and city. Use these exact keys."),
  }),
  edit: z.object({
    ad_id: z.string().min(1).max(2048).describe("Numeric id, or the URL, of one of the user's own Kleinanzeigen ads."),
    price: z.number().int().min(1).max(MAX_PRICE_EUR).describe("The new price in whole euros."),
    price_type: z.enum(PRICE_TYPES).nullish()
      .describe("SPECIFIED_AMOUNT (Festpreis, fixed price) or NEGOTIABLE (VB; not yet confirmed by a live edit). FIXED is accepted and sent as SPECIFIED_AMOUNT. "
        + "Omit to keep the ad's current type; an ad marked PLEASE_CONTACT or GIVE_AWAY then becomes SPECIFIED_AMOUNT."),
    confirm: z.boolean().default(false).describe("Must be true to change the ad. Only set it after the user approved this exact price."),
  }),
  photo: z.object({
    image_base64: z.string().min(4).max(Math.ceil(MAX_PHOTO_BYTES / 3) * 4 + 4).describe("One JPEG as base64, at most 1 MB decoded."),
  }),
  addPhotos: z.object({
    ad_id: z.string().min(1).max(2048).describe("Numeric id, or the URL, of one of the user's own Kleinanzeigen ads."),
    photos: Photos,
    confirm: z.boolean().default(false).describe("Must be true to change the ad. Only set it after the user approved these photos."),
  }),
  create: z.object({
    title: z.string().trim().min(10).max(65),
    description: z.string().trim().min(10).max(4000),
    price: z.number().int().min(1).max(MAX_PRICE_EUR).describe("Price in whole euros."),
    price_type: z.enum(CREATE_PRICE_TYPES).describe("SPECIFIED_AMOUNT (Festpreis) or NEGOTIABLE (VB)."),
    category_id: z.string().regex(/^\d{1,6}$/).describe("Kleinanzeigen category id, e.g. 217 for bicycles."),
    location_id: z.string().regex(/^\d{1,8}$/).describe("Kleinanzeigen location id, e.g. from find_kleinanzeigen_location."),
    contact_name: z.string().trim().min(1).max(60).describe("The name shown on the ad."),
    attributes: z.record(z.string().regex(/^[a-z0-9_.]{1,80}$/), z.string().min(1).max(100))
      .describe("Category attributes by full name, e.g. fahrraeder.art=herren, fahrraeder.versand=nein."),
    photos: Photos,
    confirm: z.boolean().default(false).describe("Must be true to post. Only set it after the user approved this exact ad."),
  }),
  probe: z.object({}),
  threadProbe: z.object({ site: Site, id: z.string().min(1).max(120).describe("Conversation id from list_conversations.") }),
  adProbe: z.object({ ad: z.string().min(1).max(2048).describe("Kleinanzeigen ad URL or numeric ad id.") }),
  is24ContactProbe: z.object({
    ad: z.string().min(1).max(2048).describe("ImmoScout24 ad URL or numeric ad id."),
    text: Text,
    contact_fields: z.record(z.string().max(60), z.string().max(500)).nullish()
      .describe("Optional firstname, lastname and salutation to put on the contact form."),
  }),
};

const SEND_HINT = " Sends a real message: requires confirm=true after the user approved the exact text and recipient. "
  + "An identical text to the same recipient is refused for 24 hours. A network failure reports 'outcome unknown'.";

type Block = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

const respond = (work: () => Promise<Record<string, unknown>>) => respondWith(async () => ({ data: await work(), images: [] }));

async function respondWith(work: () => Promise<{ data: Record<string, unknown>; images: ConversationImage[] }>) {
  try {
    const { data, images } = await work();
    const content: Block[] = [{ type: "text", text: JSON.stringify(data) }];
    for (const image of images) content.push({ type: "image", data: image.data, mimeType: image.mime_type });
    return { content };
  } catch (error) {
    const known = failureText(error);
    if (known === null) console.error("account tool failed:", error instanceof Error ? error.name : "unknown");
    return { content: [{ type: "text" as const, text: known ?? "The server hit an internal error." }], isError: true };
  }
}

export const markUntrusted = (data: Record<string, unknown>): Record<string, unknown> => {
  const out: Record<string, unknown> = { untrusted_content: true, untrusted_notice: UNTRUSTED_NOTICE, ...data };
  for (const key of ["messages", "conversations"]) {
    const items = data[key];
    if (Array.isArray(items)) out[key] = items.map((item) => ({ ...(item as object), untrusted: true }));
  }
  return out;
};

export function registerAccountTools(server: McpServer, service: AccountService, options: { probeAllowed: boolean; fetcher?: Fetcher; kaVersion?: string }): void {
  server.registerTool("account_status", {
    title: "Account connection status",
    description: "Whether the user's own Kleinanzeigen, WG-Gesucht and ImmoScout24 accounts are connected to this server, and what each can do: ends_on is the date the stored sign-in cookie runs out, when the site states one. ImmoScout24 reports \"read and send\" once it holds an app sign-in (from the secure browser window or the email sign-in), or \"read and reply; first contact needs the app sign-in\" with only the website session; first_contact and sign_in (app_sign_in, website_session) say the same. Never returns tokens.",
    inputSchema: accountInputs.status,
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, () => respond(() => service.status()));

  server.registerTool("account_login", {
    title: "Connect an account",
    description: "Create a single-use setup link, valid for 10 minutes, for the user to open in their own browser. The page opens the site's own "
      + "sign-in page in a secure browser window on this server, where the user signs in himself, so only the session reaches this server. "
      + "A cookie upload with the EditThisCookie (V3) Chrome extension stays available as a fallback. "
      + "On ImmoScout24 the browser window also asks ImmoScout24 for its app sign-in, which is what allows first messages; an account that signs in "
      + "with Google or Apple gets it there too, at most by pressing Continue with Google or Continue with Apple in the same window, with no ImmoScout24 password. "
      + "The ImmoScout24 page also offers a sign-in with the account's email and password, typed on that page only and never stored, which "
      + "enables first messages too. Give the link and the returned instructions to the user. Never ask for or accept a password, token or code in chat.",
    inputSchema: accountInputs.login,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, ({ site }) => respond(async () => ({ ...(await service.login(site)) })));

  server.registerTool("account_logout", {
    title: "Disconnect an account",
    description: "Delete the stored session of one site from this server.",
    inputSchema: accountInputs.logout,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  }, ({ site }) => respond(async () => ({ ...(await service.logout(site)) })));

  server.registerTool("list_conversations", {
    title: "List conversations",
    description: "The user's inbox on one site, newest first. " + UNTRUSTED_NOTICE,
    inputSchema: accountInputs.list,
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, ({ site, page, limit }) => respond(async () => markUntrusted({ ...(await service.listConversations(site, page, limit)) })));

  server.registerTool("get_conversation", {
    title: "Read a conversation",
    description: "All messages of one conversation. Opening it may mark it as read on the site. A message can carry attachments "
      + "(url, content_type, name); the newest 6 images also come back as image blocks after the text, in the order of images_attached. "
      + "Look at them before judging a flat. " + UNTRUSTED_NOTICE,
    inputSchema: accountInputs.get,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, ({ site, id }) => respondWith(async () => {
    const detail = await service.getConversation(site, id);
    const images = await service.conversationImages(site, detail).catch(() => []);
    const listed = images.map(({ message_id, url }) => ({ message_id, url }));
    return { data: markUntrusted({ ...detail, ...(images.length ? { images_attached: listed } : {}) }), images };
  }));

  server.registerTool("reply_to_conversation", {
    title: "Reply in a conversation",
    description: "Send a reply in an existing conversation." + SEND_HINT,
    inputSchema: accountInputs.reply,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, ({ site, id, text, confirm }) => respond(() => service.reply(site, id, text, confirm)));

  server.registerTool("contact_listing", {
    title: "Contact an advertiser",
    description: "Send the first message about an ad." + SEND_HINT,
    inputSchema: accountInputs.contact,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, ({ site, ad, text, confirm, contact_fields }) => respond(() => service.contact(site, ad, text, confirm, contact_fields ?? {})));

  server.registerTool("edit_ad", {
    title: "Change the price of your own ad",
    description: "Change the price, and optionally the price type, of one of the user's OWN Kleinanzeigen ads with the stored Kleinanzeigen session. "
      + "It reads the ad first, refuses an ad that is not confirmed as the connected account's own, and sends the whole ad back with every other field, "
      + "every picture and every attribute unchanged, as the Kleinanzeigen app does. It refuses an ad with any field it cannot read with certainty, "
      + "or with media or a phone number, instead of dropping them. "
      + "It changes a live public ad: requires confirm=true after the user approved the exact new price and the ad. Call get_listing first to show the current price. "
      + "Returns ok, ad_id, old_price, new_price and price_type; an ad that already has that price is left alone (changed=false). "
      + "A network failure or a server error reports 'outcome unknown': read the ad with get_listing before changing it again.",
    inputSchema: accountInputs.edit,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  }, ({ ad_id, price, price_type, confirm }) => respond(() => service.editAd(ad_id, price, price_type ?? undefined, confirm)));

  server.registerTool("upload_ad_photo", {
    title: "Upload a photo for a new ad",
    description: "Upload one JPEG to Kleinanzeigen for use in create_ad. Returns photo, the list of links to pass on unchanged. It does not post anything.",
    inputSchema: accountInputs.photo,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, ({ image_base64 }) => respond(async () => ({ ...(await service.uploadAdPhoto(image_base64)) })));

  server.registerTool("add_ad_photos", {
    title: "Add photos to your own ad",
    description: "Add photos after the existing ones on one of the user's OWN Kleinanzeigen ads. Upload them with upload_ad_photo first. "
      + "Every other part of the ad, its price and its existing photos stay unchanged. It changes a live public ad: requires confirm=true after the user approved the photos. "
      + "Returns ok, photos_before and photos. A network failure reports 'outcome unknown': read the ad with get_listing before trying again.",
    inputSchema: accountInputs.addPhotos,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, ({ ad_id, photos, confirm }) => respond(() => service.addAdPhotos(ad_id, photos, confirm)));

  server.registerTool("create_ad", {
    title: "Post a new ad",
    description: "Post a new private OFFERED ad on Kleinanzeigen with the user's own account, without paid extras or shipping. Upload its photos with upload_ad_photo first. "
      + "It publishes a public ad: requires confirm=true after the user approved the exact title, text, price and photos. "
      + "Returns posted, ad_id, url, status and verified, which is true when the stored ad shows the same price, price type and photo count. "
      + "The same title is refused for 24 hours. A network failure reports 'outcome unknown': check the user's own ads before posting again.",
    inputSchema: accountInputs.create,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, (ad) => respond(() => service.createAd({
    title: ad.title, description: ad.description, price: ad.price, priceType: ad.price_type, categoryId: ad.category_id, locationId: ad.location_id,
    contactName: ad.contact_name, attributes: Object.entries(ad.attributes).map(([name, value]) => ({ name, values: [value] })), photos: ad.photos,
  }, ad.confirm)));

  if (options.probeAllowed) {
    server.registerTool("diagnostic_probe", {
      title: "Owner diagnostic: egress probe",
      description: "Owner only. Calls the site APIs with bogus tokens and reports status, content type and whether the answer is JSON or an HTML block page.",
      inputSchema: accountInputs.probe,
      annotations: { readOnlyHint: true, openWorldHint: true },
    }, () => respond(async () => ({ results: await runProbes(options.fetcher ?? ((i, n) => fetch(i, n)), options.kaVersion) })));

    server.registerTool("diagnostic_wg_session", {
      title: "Owner diagnostic: WG session routes",
      description: "Owner only. Using the stored WG-Gesucht session, reports status, content type, kind and a masked 120-char body sniff for five candidate messaging routes. Returns no tokens or ids.",
      inputSchema: accountInputs.probe,
      annotations: { readOnlyHint: true, openWorldHint: true },
    }, () => respond(async () => ({ rows: await service.wgSessionProbe() })));

    server.registerTool("diagnostic_ka_renew", {
      title: "Owner diagnostic: renew Kleinanzeigen now",
      description: "Owner only. Renews the stored Kleinanzeigen session immediately, the same way the 30-minute background job does, and "
        + "reports whether it worked, which way it renewed and the new expiry in minutes. Returns no token.",
      inputSchema: accountInputs.probe,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    }, () => respond(async () => ({ ...(await service.renewKleinanzeigenNow()) })));

    server.registerTool("diagnostic_ka_session", {
      title: "Owner diagnostic: Kleinanzeigen website session",
      description: "Owner only. Replays the stored Kleinanzeigen cookies against the token endpoint and two site pages, following redirects on "
        + "kleinanzeigen.de, and reports status, redirect target, the names of cookies the site sets and whether a token came back. Returns no values.",
      inputSchema: accountInputs.probe,
      annotations: { readOnlyHint: true, openWorldHint: true },
    }, () => respond(async () => ({ ...(await service.kaSessionProbe() as Record<string, unknown>) })));

    server.registerTool("diagnostic_ka_contact_fields", {
      title: "Owner diagnostic: Kleinanzeigen contact fields",
      description: "Owner only. Reads the contact form fields of one Kleinanzeigen ad with the stored session, the read-only request that "
        + "precedes a first contact, and reports each field's name, whether it is required and whether a value is prefilled. Sends nothing and returns no values.",
      inputSchema: accountInputs.adProbe,
      annotations: { readOnlyHint: true, openWorldHint: true },
    }, ({ ad }) => respond(() => service.kaContactFieldsProbe(ad)));

    server.registerTool("diagnostic_ka_own_ad", {
      title: "Owner diagnostic: own Kleinanzeigen ad as edit_ad reads it",
      description: "Owner only. Reads one of the connected account's own Kleinanzeigen ads through the user-scoped app API, the read that edit_ad "
        + "makes first, and reports the HTTP status, the top-level keys of the ad, the raw price block, the price and price type as parsed, the picture "
        + "count with the link rel names of the first picture, the category id, the location ids, the attribute names, the parsed poster type, ad type, shipping ids "
        + "and buy-now flag, the key and type shapes (no values) of the locations, address, shipping, buy-now, media, phone, poster type and ad type, "
        + "and the refusal edit_ad would give, from the same checks. "
        + "Changes nothing and returns no token or email.",
      inputSchema: accountInputs.adProbe,
      annotations: { readOnlyHint: true, openWorldHint: true },
    }, ({ ad }) => respond(() => service.kaOwnAdProbe(ad)));

    server.registerTool("diagnostic_thread_shape", {
      title: "Owner diagnostic: thread shape",
      description: "Owner only. Reads one conversation with the stored session and reports the key names and value shapes of its messages "
        + "(on WG-Gesucht the class names and the image and link tags of the thread markup), plus the scheme, host, path shape and query names "
        + "of each link in them. On Kleinanzeigen it also reports how one attachment answers a fetch. Returns no text and no values.",
      inputSchema: accountInputs.threadProbe,
      annotations: { readOnlyHint: true, openWorldHint: true },
    }, ({ site, id }) => respond(() => service.threadProbe(site, id)));

    server.registerTool("diagnostic_wg_structure", {
      title: "Owner diagnostic: WG message page structure",
      description: "Owner only. Fetches the stored WG-Gesucht session's message list and one thread and reports only their structure: status, "
        + "length, JSON key shape, marker counts, class and data-attribute names and a tag skeleton with all text and attribute values removed.",
      inputSchema: accountInputs.probe,
      annotations: { readOnlyHint: true, openWorldHint: true },
    }, () => respond(async () => ({ rows: await service.wgStructureProbe() })));

    server.registerTool("diagnostic_is24_session", {
      title: "Owner diagnostic: ImmoScout24 website session",
      description: "Owner only. Replays the stored ImmoScout24 cookies, read-only, against the message endpoints, two account pages and a silent "
        + "app sign-in request, and reports status, redirect target without values, response kind, JSON key names and set-cookie names. Sends nothing and returns no values.",
      inputSchema: accountInputs.probe,
      annotations: { readOnlyHint: true, openWorldHint: true },
    }, () => respond(async () => ({ ...(await service.is24SessionProbe() as Record<string, unknown>) })));

    server.registerTool("diagnostic_is24_messaging", {
      title: "Owner diagnostic: ImmoScout24 app messenger API",
      description: "Owner only. Calls the ImmoScout24 mobile messenger inbox with the stored app token, read-only, and reports the HTTP status and the "
        + "JSON key names of the response and its first item. Sends nothing and returns no values.",
      inputSchema: accountInputs.probe,
      annotations: { readOnlyHint: true, openWorldHint: true },
    }, () => respond(async () => ({ ...(await service.is24MessagingProbe() as Record<string, unknown>) })));

    server.registerTool("diagnostic_is24_signin", {
      title: "Owner diagnostic: ImmoScout24 email sign-in route",
      description: "Owner only. Runs the email sign-in against the ImmoScout24 login server with the fixed address nobody@example.invalid and a wrong "
        + "password, and reports each step's HTTP status, the names of the offered steps and the error codes. A healthy route ends with "
        + "authentication_failed; blocked means a bot check. Uses no real account and returns no values.",
      inputSchema: accountInputs.probe,
      annotations: { readOnlyHint: true, openWorldHint: true },
    }, () => respond(() => service.is24SignInProbe()));

    server.registerTool("diagnostic_is24_contact", {
      title: "Owner diagnostic: ImmoScout24 first-contact dry run",
      description: "Owner only. Posts a first-contact request for one ImmoScout24 ad with the stored app token and the doNotSend flag set, so nothing is "
        + "delivered, and reports the HTTP status, a trimmed response body and which identity "
        + "fields were resolved, with missing_contact_fields listing the name fields a real send would refuse without. Delivers no message. "
        + "ImmoScout24 answers every dry run with 500 \"Cannot read properties of undefined (reading 'toLowerCase')\", with or without a name, so that answer does not show whether a real send would pass. "
        + "For this probe only, contact_fields also takes realEstateType, user_agent, query, and JSON object strings body_patch, form_patch and headers "
        + "that change the dry-run request; doNotSend always stays set.",
      inputSchema: accountInputs.is24ContactProbe,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    }, ({ ad, text, contact_fields }) => respond(async () => ({ ...(await service.is24ContactProbe(ad, text, contact_fields ?? {}) as Record<string, unknown>) })));
  }
}

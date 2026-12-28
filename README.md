# flatsearch

flatsearch is an MCP server for finding a rental flat in Germany. It runs as a Cloudflare Worker and works with Kleinanzeigen, WG-Gesucht and ImmoScout24. It searches all three sites, reads single ads, computes door-to-door travel times, and reads and sends messages with each person's own accounts.

The server stores no search criteria. The person searching tells their MCP client, for example Claude, their budget, size, commute and lease rules, and the client applies them to what the tools return.

All code is in `worker/` and is written in TypeScript. Clients reach the server over Streamable HTTP at `https://flatsearch.alwinpaul.me/mcp`.

## Connect a client

You need an invite link from the person who runs the server. You do not copy a key or set a header.

### 1. Before you start

- Open your invite link, `https://flatsearch.alwinpaul.me/join/...`, in any browser. The page shows your own server address, which ends in your invite code, for example `https://flatsearch.alwinpaul.me/mcp/i/fsi_...`. Copy the commands from that page. The examples below write `<your address>` in its place.
- Your address carries the invite, so the sign-in page asks only for a name, whichever browser your client opens.
- You need no extension and no file. When you connect a site, flatsearch opens that site's own sign-in page in a secure browser window, and you sign in there as usual. Searching works without any account.

### 2. Add the server

**Any AI agent.** Paste this message into your agent, and it adds the server for you.

```text
Add the remote MCP server "flatsearch" at <your address> (Streamable HTTP, no API key or header; it signs in with OAuth in my browser). For Claude Code run: claude mcp add --transport http flatsearch <your address> . For Codex run: codex mcp add flatsearch --url <your address> . Then start the sign-in so the browser page opens, and tell me when it is connected.
```

**Claude Code.** Run this in a terminal, then type `/mcp` in Claude Code and choose flatsearch.

```sh
claude mcp add --transport http flatsearch <your address>
```

**Codex.** Run this in a terminal. If no sign-in page opens, run `codex mcp login flatsearch`.

```sh
codex mcp add flatsearch --url <your address>
```

**Claude Desktop and claude.ai.** Open Settings, then Connectors, choose Add custom connector and paste your address.

**Other clients.** A client that only starts local servers can run this command.

```sh
npx -y mcp-remote <your address>
```

The plain address `https://flatsearch.alwinpaul.me/mcp` also works. The sign-in page then asks for the invite code, unless the same browser opened the invite link in the last hour.

### 3. Sign in

1. Your client opens a sign-in page in the browser. Enter a name. If the page asks for a code, type the one on your invite page.
2. The next pages connect your accounts. Press Sign in in a secure browser window, and Kleinanzeigen, WG-Gesucht and ImmoScout24 open as tabs, each on its own sign-in page. Sign in on each one, with Google if you use it, and press Done. On the ImmoScout24 tab the window then asks ImmoScout24 for its app sign-in, which is what allows first messages; if the window asks, press Continue with Google or Continue with Apple, whichever you use for ImmoScout24, or use your email and password, or press Skip. Press Skip for now to connect a site later with `account_login`.
3. The browser returns you to your client.

Each person has their own label. Saved statuses, seen ads and site sessions belong to that label, and nobody else can read them. Every agent or device that uses the same key or label shares them, so an agent should keep its own memory of the ads it has seen (see `exclude_ids` below).

The owner can connect with a personal `fsk_` key instead. Friends do not need a key.

## Tools

| Tool | What it does |
| --- | --- |
| `search_listings` | Returns result cards from one, two or all three sites |
| `get_listing` | Returns one ad with its costs, facts and full description |
| `commute` | Returns the door-to-door time and route distance between two places by public transport, on foot or by bike |
| `commute_many` | Does the same for up to 10 starting points and one destination |
| `find_kleinanzeigen_location` | Returns Kleinanzeigen location ids for a place name or postcode |
| `find_wggesucht_location` | Returns WG-Gesucht city ids for a city name, with state and country |
| `find_immoscout_location` | Returns ImmoScout24 geocodes for a city, district or postcode |
| `set_listing_status` | Deprecated. Saves a label and a note for an ad |
| `clear_listing_status` | Deprecated. Deletes that label |
| `list_listing_statuses` | Deprecated. Lists every ad that has a label, with `total_tracked` for an export check |
| `account_status` | Shows which sites have a stored session and what each one can do |
| `account_login` | Returns a single-use link to the page that connects one site |
| `account_logout` | Deletes the stored session of one site |
| `list_conversations` | Returns the inbox of your account on one site, with unread flags |
| `get_conversation` | Returns the messages of one conversation, received and sent |
| `reply_to_conversation` | Sends a reply, and only with `confirm: true` |
| `contact_listing` | Sends a first message to an ad, and only with `confirm: true` |
| `edit_ad` | Changes the price, and optionally the price type, of one of your own Kleinanzeigen ads, and only with `confirm: true` |

### `search_listings`

The tool searches each site whose location you give. Every filter is optional.

| Parameter | Default | Kleinanzeigen | WG-Gesucht | ImmoScout24 |
| --- | --- | --- | --- | --- |
| `kleinanzeigen_location_id` | none | required for this site | | |
| `wggesucht_city_id` | none | | required for this site | |
| `immoscout_geocode` | none | | | required for this site, e.g. `/de/berlin/berlin` |
| `radius_km` | none | yes | ignored | ignored |
| `price_min`, `price_max` | none | yes | yes | yes, on the total rent |
| `size_min_m2` | none | yes | yes | yes |
| `rooms_min`, `rooms_max` | none | yes | yes | yes |
| `furnished` | none | yes | yes | ignored |
| `lease` (`any`, `permanent`, `temporary`) | `any` | ignored | yes | ignored |
| `property_types` (`flat`, `one_room_flat`, `shared_room`, `house`) | `flat`, `one_room_flat` | flats only | yes | flats only |
| `keyword` | none | yes | ignored | ignored |
| `seller_type` (`any`, `private`, `commercial`) | `any` | yes | ignored | ignored |
| `sort` (`newest`, `price_asc`) | `newest` | yes | yes | yes |
| `pages` (1 to 5) | 1 | yes | yes | yes |
| `only_new` (deprecated) | `false` | yes | yes | yes |
| `exclude_ids` (up to 1,000 `{site, id}`) | none | yes | yes | yes |
| `exclude_keywords` | none | title | title and advertiser | title and advertiser |

The result holds `listings`, `excluded_count` and one report per site in `sites`. A report's `notes` name the filters that site could not apply. When a site fails, its report carries `error_kind` (`captcha`, `blocked` or `error`), and the cards from the other sites still come back. The call fails only when every site fails.

`exclude_ids` leaves out the ads an agent already knows from its own memory. Each entry is a site and the ad number of a card, 6 to 12 digits. The list is used for that one call and is never stored or logged.

Each card has `is_new`, which is true when no earlier search with the same key returned the ad. `is_new`, `only_new` and the status tools are deprecated: they keep working, but the record is shared by everyone who uses the key, and it holds at most 1,000 statuses per key. To move to an agent's own memory, call `list_listing_statuses` without a filter and keep the entries; the export is complete when `entries` has `total_tracked` items. Nothing stored is deleted by this.

An ImmoScout24 card with `contact: "plus_only"` belongs to an advertiser who accepts messages only from paying MieterPlus members. `contact_listing` still tries it, and ImmoScout24 refuses the send when the account is not a member.

### `get_listing`

The tool takes the ad URL and returns `source`, `address`, `coordinates`, `photos`, `costs` (`headline_price_eur`, `cold_rent_eur`, `warm_rent_eur`, `extra_costs_eur`, `heating_costs_eur`, `other_costs_eur`, `deposit_eur`, `buyout_eur`), `size_m2`, `rooms`, `furnished`, `available_from`, `available_until`, `fixed_term`, `online_viewing`, `posted`, `features`, `details`, `sections`, `description`, `seller` (`name`, `kind`, `member_since`, `ads_online`, `badges`), `contact`, `unavailable` and the saved `status`.

A field the ad does not state is null. The sites publish different fields, so read `description` too. On ImmoScout24 a deposit written as words, such as "drei Nettokaltmieten", stays null and appears only in `sections`.

### Data sources

| Site | Search | Single ad | `source` |
| --- | --- | --- | --- |
| Kleinanzeigen | the Android app's JSON API on `api.kleinanzeigen.de` | the same API | `app_api` |
| WG-Gesucht | HTML result pages | public JSON at `/api/public/offers/<id>` | `json_api` |
| ImmoScout24 | the Android app's JSON API on `api.mobile.immobilienscout24.de` | the same API | `app_api` |

When a JSON source fails, the Worker reads the HTML page instead. The ad then has `source: "website"` and fewer fields, and a search says so in the site's `notes`. The Worker reports a block (HTTP 403 or 429) and does not retry.

Neither app API has a public key. Requests carry the client credentials built into each Android app, identify as that app and use no user account. Either site can change or close its API at any time. When Kleinanzeigen answers HTTP 426, set `KA_APP_VERSION` in `wrangler.jsonc` to the current app version.

On Kleinanzeigen the app API filters furnished flats, size and rooms. If the Worker falls back to the website, `furnished: true` becomes the search word `moebliert`. ImmoScout24 has no furnished filter, so `get_listing` sets `furnished` only when the ad says "möbliert".

`coordinates` comes from the site. When the advertiser hides the street, it is the centre of the postcode area.

### `commute`

| Parameter | Default | Meaning |
| --- | --- | --- |
| `origin`, `destination` | required | An address with postcode and city, a named place, or `latitude,longitude`, such as the `coordinates` from `get_listing` |
| `mode` | `transit` | `transit`, `walk` or `bike` |
| `time` | `08:00` | Local time in Germany |
| `time_is` | `departure` | `departure` or `arrival` |
| `dates` | next weekday | Up to three dates, `YYYY-MM-DD` |

The tool returns the fastest connection for each date. Each connection lists its legs, transfers, walking metres, minutes door to door and `distance_km`, the length of the route actually travelled. The Worker measures a transit leg along the path the provider returns for it. When a leg has no path, `distance_km` is null. `fastest_minutes` and the top-level `distance_km` describe the fastest connection across all dates.

A transit search returns the walk, marked `kind: "walk"`, when walking the whole way is faster. `walk` and `bike` return a street route of up to two hours and ignore `time` and `dates`. `replacement_bus` is true when a bus runs under a rail line's name or is marked as a replacement service, and null when the provider gives no line names. `source` names the provider that answered, and `failed_providers` lists those tried before it. The Worker keeps each answer in Workers KV for 24 hours.

The routing comes from [Transitous](https://transitous.org), a community service for open-source, non-commercial projects. It covers all of Germany from the DELFI timetable feed. Set `FLATSEARCH_CONTACT` to your project page, and the Worker adds it to the `User-Agent`. More than about 720 routing requests a day need the operators' agreement first. The tool returns Transitous' attribution in `attribution`.

### `commute_many`

| Parameter | Default | Meaning |
| --- | --- | --- |
| `origins` | required | 1 to 10 starting points, each `latitude,longitude` or an address |
| `destination` | required | As for `commute` |
| `mode` | `transit` | `transit`, `walk` or `bike` |
| `time`, `time_is` | `08:00`, `departure` | Used by `transit` only |
| `date` | next weekday | One date, used by `transit` only |

The tool returns one entry per origin, in the order given, each with `minutes`, `distance_km`, `walking_m`, `transfers`, `legs` and `kind`. An origin the provider cannot find or route gets an `error`, and the other origins still get answers. `walk` and `bike` send one street-routing request for all origins. `transit` sends one request per origin that is not cached, 300 ms apart, and shares its cache with `commute`.

Take every distance and travel time from these two tools. A straight line between two map pins can be far shorter than the real way.

## Your own accounts

`account_login` returns a link of the form `https://flatsearch.alwinpaul.me/account/<token>`. The link works once and expires after 10 minutes. The sign-in pages show the same setup pages, so you need `account_login` only to connect a site later or to reconnect it.

**Secure browser window.** The first button on the page is "Sign in in a secure browser window". It opens the site's own sign-in page in a browser that runs on the flatsearch server only for this sign-in and shows it in your tab. Sign in as usual, with Google if you use it. The window notices when you are signed in, and "I'm signed in" does the same by hand. During an invite sign-up one window covers all three sites as tabs. The window ends when you finish, press Cancel, close the tab, leave it untouched for 3 minutes or reach 20 minutes. Only the session reaches the Worker. If a site shows a robot check in that window and does not let you pass, use the fallback below.

**Fallback for Kleinanzeigen and WG-Gesucht.** Sign in in your own browser, export the site's cookies with EditThisCookie (V3), open the link and upload the JSON file. The Worker reads the session from the file and finds your user id itself.

**ImmoScout24.** The secure browser window connects it in two stages, in the same window.

1. You sign in on the website, with Google or Apple if you use them. This gives the inbox and replies.
2. The window then opens ImmoScout24's own sign-in address for its Android app. If ImmoScout24 already knows you from stage 1, it answers at once and you see nothing. Otherwise the window continues with Google or Apple by itself when it saw you use one of them in stage 1, and else it shows three buttons: Continue with Google, Continue with Apple, and Use email and password. Google and Apple go through the same ImmoScout24 sign-in server with its `idp` parameter, so you need no ImmoScout24 password. This gives the app's access and refresh tokens, which `contact_listing` needs. Press Skip, or wait 90 seconds, to keep the inbox and replies only.

The app sign-in ends on an address that only the Android app can open, so the browser stops there and shows that address as the window title. The sign-in service reads the one-time code from that title, the same way it reads every other title, and the Worker exchanges it with a PKCE verifier that never leaves the Worker. Stage 2 was tested with ImmoScout24's real "not signed in" answer, with the real Google and Apple sign-in pages it leads to, and with mocked codes. No real account has gone through it yet, so a finished Google or Apple app sign-in is not confirmed.

Below the browser button the page offers two more ways to connect, and you can use all of them.

1. Type your ImmoScout24 email and password. The Worker signs in once on ImmoScout24's own sign-in server, the way the Android app does, and keeps only the app's access and refresh tokens. It uses the password for that one request and never stores or logs it. If ImmoScout24 sends you an email or SMS code, the page asks for it next. This way gives every account tool.
2. Upload the site's cookies, as for the other two sites. Use this if you sign in to ImmoScout24 with Google or Apple and have no password. It gives the inbox and replies but not `contact_listing`, because ImmoScout24 lets only the app token start a conversation. The browser window gives first messages with Google or Apple too.

`account_status` reports what each ImmoScout24 session can do in `messaging`, `first_contact` and `sign_in` (`app_sign_in`, `website_session`). For Kleinanzeigen and WG-Gesucht it also reports `ends_on`, the day the stored session cookies run out.

No password, token or code ever passes through the model. You type the ImmoScout24 password on the setup page only.

The Worker seals each session with AES-GCM under a key derived from the Worker secret `ACCOUNT_ENC_KEY` and stores it in that label's Durable Object. Changing the secret makes every stored session unreadable. The server holds a copy of your site sessions, so anyone who broke into it could act as your accounts.

### How the Worker talks to each site

WG-Gesucht answers its own JSON messaging API with 401 for a website session, so the Worker uses the website. It reads the inbox from `nachrichten.html`, a thread from `nachricht.html?nachrichten-id=<id>`, and sends through `/ajax/conversations.php` with the form token those pages embed. Times are the site's relative text, such as "vor 4 Stunden".

Kleinanzeigen messaging uses the app's gateway, `gateway.kleinanzeigen.de`. A first message goes to `api.kleinanzeigen.de`, as in the app, and so does `edit_ad`: `GET` and then `PUT` of `/api/users/<user id>/ads/<ad id>.json` with the same headers as a first message. The `PUT` carries the whole ad as JAXB XML under the header `Content-Type: application/json; charset=utf-8`, as the app sends it; the JSON envelope that the `GET` returns got HTTP 500. The route is not documented anywhere and no live ad has been edited with the XML body yet, so check it once with a test ad after deploying, and run `diagnostic_ka_own_ad` first to see how the route reports the ad. The access token lasts about an hour. The Worker renews it from `www.kleinanzeigen.de/m-access-token.json` with the uploaded cookies, the same call the website makes.

ImmoScout24 reads the inbox and sends replies through the website's message API with the uploaded cookies, and falls back to the app token when no cookies work. A first contact always uses the app token.

Every 30 minutes, each label with a stored session runs a keepalive. It renews the Kleinanzeigen token before it expires, loads the WG-Gesucht inbox and loads one ImmoScout24 inbox row, refreshing the app token first when it has expired. You upload again only when a site ends the session itself.

### Rules the tools enforce

- `reply_to_conversation`, `contact_listing` and `edit_ad` act only with `confirm: true`. Their descriptions tell the model to show you the exact text or price and the recipient or ad and to wait for your approval.
- `edit_ad` works on Kleinanzeigen only and edits only an ad that the connected account owns. It reads the ad first and refuses when the ad's `user-id` is not the stored account's. `price` is a whole number of euros from 1 to 1,000,000, and `price_type` is `SPECIFIED_AMOUNT` (Festpreis) or `NEGOTIABLE` (VB, not yet confirmed by a live edit); `FIXED` is accepted and sent as `SPECIFIED_AMOUNT`, because Kleinanzeigen has no `FIXED`. Without it the ad keeps its type, an ad marked `PLEASE_CONTACT` or `GIVE_AWAY` gets `SPECIFIED_AMOUNT`, and an unknown type needs one. The update replaces the whole ad, so the tool refuses an ad when it cannot read any part of it with certainty: the title, description, category id, location ids, picture links, poster type, ad type, contact name, imprint, attributes, shipping options or buy-now flag. It also refuses an ad with media or a phone number, which it cannot send back yet. It sends the whole ad back with only the price changed, every picture with all its links and every attribute included, reads it again and reports `ok` only when the new price shows and nothing else reads differently; otherwise it names the parts that differ. It returns `ok`, `ad_id`, `old_price`, `new_price`, `price_type`, `old_price_type` and `changed`. An ad that already has that price is not written (`changed: false`). A refusal names the HTTP status. A network failure or a 5xx on the write reports that the outcome is unknown.
- The tools refuse to send the same text to the same conversation or ad twice within 24 hours.
- A message is 1 to 5,000 characters of plain text.
- Names, ad titles and messages come from other people. The tools remove invisible characters from them and mark them as untrusted.
- The Worker does not follow redirects. A redirect, a captcha, a bot check or a rate limit ends the call with an error, and nothing here solves or bypasses one.
- When the network fails during a send, the tool reports that the outcome is unknown and does not retry.
- Some Kleinanzeigen flat ads ask for more than a message, such as salutation, name, employment or income. `contact_listing` then sends nothing and lists the fields, and you give the values in `contact_fields`. It never invents them. On ImmoScout24 a first contact needs `firstname` and `lastname`, from `contact_fields` or the user's own ImmoScout24 profile; without them `contact_listing` sends nothing and names the missing keys. `contact_fields` can also add `salutation`, `phone`, `street`, `houseNumber`, `postcode` and `city`.

## Prompts and resources

- The prompt `screen_listings(criteria, listing_urls)` judges ads against the criteria you type.
- The prompt `find_flats(criteria, kleinanzeigen_location_id, wggesucht_city_id, immoscout_geocode)` searches, reads and reports.
- The resource `flatsearch://guide/locations` explains how to find location ids.

## Finding location ids

**Kleinanzeigen.** Call `find_kleinanzeigen_location`. By hand, search on kleinanzeigen.de with a place selected and read the URL. In `c203l3331r10` the number after `l` is the location id. Berlin is 3331 and Hamburg is 9409.

**WG-Gesucht.** Call `find_wggesucht_location` with a city name. It asks the site's own city lookup, `/api/location/cities/names/<name>`, and caches each answer for 30 days. By hand, search for the city on wg-gesucht.de and read the URL. In `wohnungen-in-Berlin.8.2.1.0.html` the first number is the city id. Berlin is 8, Hamburg is 55 and Cottbus is 22.

**ImmoScout24.** Call `find_immoscout_location` with a city, district or postcode. Its `geopath` is the geocode. Berlin is `/de/berlin/berlin`.

## Deploy

You need Node.js 22 or newer and a Cloudflare account.

```sh
cd worker
npm ci
npm test
npx wrangler login
npx wrangler kv namespace create flatsearch-cache      # prints the namespace id
npx wrangler d1 create flatsearch-db                   # prints the database id
cp wrangler.example.jsonc wrangler.jsonc
```

Put both ids into `wrangler.jsonc`. In `routes` and `ALLOWED_HOSTS`, replace `<worker-host>` with a host name in a zone on the same Cloudflare account, for example `flatsearch.example.org`. Git ignores `wrangler.jsonc`, so your account's values stay out of the repository.

The example serves the Worker on a custom domain only and turns off the `workers.dev` address with `"workers_dev": false`. Zone rules such as the WAF rule below apply to a custom domain but not to `workers.dev`. Without a zone, delete `routes`, set `"workers_dev": true` and put `flatsearch.<your-subdomain>.workers.dev` into `ALLOWED_HOSTS`. The Worker's own throttle still applies.

```sh
npm run migrate      # creates the tables in D1
npm run deploy       # builds the pages and the join page, then prints the Worker URL
```

`npm run deploy` first runs `npm run build:pages`, which compiles the Astro page components in `pages/` to `src/generated/pages.mjs`. The Worker imports that file, and `npm test`, `npm run typecheck` and `npm run dev` build it too. It then runs `npm run build:join`, which writes the join page's script and stylesheet from `web/join/src/` to `web/join/dist/` and copies its fonts and `_headers`. The `assets` entry in `wrangler.jsonc` uploads that folder, and the Worker serves it at `/join/assets/*`. If you call `npx wrangler deploy` yourself, run `npm run build:pages` and `npm run build:join` before it.

| Variable in `wrangler.jsonc` | Default | Purpose |
| --- | --- | --- |
| `ALLOWED_HOSTS` | any | Hosts the Worker answers on, separated by commas. Other hosts get 421. |
| `ALLOWED_ORIGINS` | none | Browser origins allowed to call the server. Any other `Origin` header gets 403. |
| `FLATSEARCH_CONTACT` | none | Project page or contact address for the `User-Agent` of Transitous requests |
| `BROWSER_USER_AGENT` | a desktop Chrome | `User-Agent` sent to the rental sites |
| `KA_APP_VERSION` | built in | Kleinanzeigen app version the Worker claims to be |
| `DIAGNOSTIC_KEYS` | none | Labels allowed to call the `diagnostic_*` tools |

The account tools need one secret, `ACCOUNT_ENC_KEY`. Set it with `npx wrangler secret put ACCOUNT_ENC_KEY`. Store every secret this way and never in `wrangler.jsonc`.

The server sends no CORS headers. It accepts request bodies up to 256 KB, JSON nested at most 32 levels deep and at most 20 messages in a batch, and it answers errors without stack traces. `get_listing` fetches only `https://www.kleinanzeigen.de`, `https://www.wg-gesucht.de` and ImmoScout24's app API, and it does not follow a redirect to any other host, scheme or port. Invocation logs are off, so Cloudflare stores no request headers or addresses. The Worker's own log lines show only the label.

Strangers write the ad text, and it reaches your model through the tool results. The server marks it as untrusted and removes invisible characters, but the model on your side decides what to do with it.

## Sign-in browser on the VPS

The secure browser window needs a small service next to the Worker. Its code is in `vps/`, and it is optional: without the var `LOGIN_BROWSER_URL` and the secret `LOGIN_BROKER_HMAC` the setup page shows only the upload and the email sign-in.

| Part | What it does |
|---|---|
| `fs-tunnel` | cloudflared tunnel for the viewer host, so the server opens no port |
| `fs-broker` | Rust service: viewer page, ticket check, VNC proxy, allowlist proxy, hand-over to the Worker |
| `fsb-ctl` | Root launcher behind a unix socket. It starts and removes one Firecracker microVM per sign-in, so no container holds the Docker socket or `/dev/kvm` |
| `fsb-vm@<id>` | One jailed Firecracker microVM per user session, with its own guest kernel. Inside it runs one Chrome under Xvnc, with Chrome's own sandbox on |
| `fsb-firewall`, `fsb.slice` | Firewall rules and the memory and CPU cap for all of it |

Set it up as root on the server:

```sh
rsync -a --exclude target vps/ <server>:/opt/flatsearch-login/src/
ssh <server> 'cd /opt/flatsearch-login/src && sh host/install.sh'
```

The server needs `/dev/kvm`. The installer downloads the pinned Firecracker release and guest kernel and checks their SHA-256, runs `cargo clippy` and `cargo test` in Docker, builds the images and the guest's read-only root disk, and installs the systemd units. It starts the two services once these root-only files exist in `/etc/flatsearch-login/`, both with mode 0400:

- `broker.env` with `FSB_BROKER_KEY` (from `node scripts/keys.mjs add login-broker`) and `FSB_HMAC` (the same value as the Worker secret `LOGIN_BROKER_HMAC`).
- `tunnel.env` with `TUNNEL_TOKEN` of a Cloudflare tunnel whose public hostname points at `http://fs-broker:8080`.

No browser runs while nobody signs in. Every sign-in gets its own microVM, and the microVM, its jail and its network namespace are removed when the sign-in ends for any reason, including a crash of the broker. `pgrep -a firecracker` and `ls /srv/jailer/firecracker` show the running sign-ins and are empty otherwise. `/usr/local/lib/flatsearch-login/fsb-verify` boots a microVM and checks from inside the guest that the host, other Docker networks and private ranges cannot be reached. `node --openssl-legacy-provider vps/tests/lifecycle.mjs <scenario>` runs the lifecycle tests against the live service.

The service never solves or avoids a robot check and uses no stealth settings. The person at the window does every step of the sign-in.

## Edge rule

A request without a well-formed key still counts against the free plan's daily Worker requests. On a custom domain, a WAF custom rule (Security, WAF, Custom rules, free plan) blocks such requests before they reach the Worker. It lets through the sign-in, join and setup pages, the OAuth endpoints and keyless MCP requests that start a sign-in.

```
(http.host eq "<worker-host>"
 and not starts_with(http.request.uri.path, "/account/")
 and not starts_with(http.request.uri.path, "/join/")
 and not starts_with(http.request.uri.path, "/authorize/finish/")
 and not starts_with(http.request.uri.path, "/.well-known/oauth-protected-resource/mcp/i/")
 and not http.request.uri.path in {"/authorize" "/token" "/register" "/.well-known/oauth-protected-resource" "/.well-known/oauth-protected-resource/mcp" "/.well-known/oauth-authorization-server"}
 and not ((http.request.uri.path eq "/mcp" or starts_with(http.request.uri.path, "/mcp/i/")) and ssl and not any(http.request.headers.names[*] == "authorization"))
 and (not ssl or not ((starts_with(lower(http.request.headers["authorization"][0]), "bearer fsk_") or starts_with(lower(http.request.headers["authorization"][0]), "bearer fso_")) and len(http.request.headers["authorization"][0]) eq 54)))
```

Set the action to Block. A request with a malformed key then gets Cloudflare's 403. A keyless MCP request gets the Worker's 401, which tells the client where to sign in.

## Keys

Run these in `worker/`, logged in to the same Cloudflare account.

```sh
npm run keys -- add <label>         # prints the key once; refuses a label that was ever used
npm run keys -- add <label> --rotate  # a new key for a revoked label, for the same person only
npm run keys -- list
npm run keys -- revoke <label>
```

A label owns its statuses, seen ads and site sessions, and revoking its key deletes none of them. So `add` refuses a label that was used before, and `--rotate` gives the same person a new key for their old label. A revoked label's setup links and sign-in tickets stop working, and its keepalive stops refreshing its site sessions.

A key is 32 random bytes with the prefix `fsk_`. D1 stores only a salted SHA-256 hash, and the Worker compares hashes in constant time. A change applies from the next request. Logs show the label and never the key.

## Invites

Friends sign in through the browser with an invite instead of a key, and the Worker creates their label.

```sh
npm run keys -- invite create                     # one use, 7 days; prints an fsi_ code once
npm run keys -- invite create --uses 5 --expires 30
npm run keys -- invite create --label <label>     # signs in again to an existing label
npm run keys -- invite list
npm run keys -- invite revoke <id>
```

Send the person the join link `https://<worker-host>/join/<code>`. The page shows the add steps for each client and gives them an address that carries the invite, so the sign-in page asks only for a name. The Worker uses up a code when it accepts the name. If the person closes the browser after that, create a new code with `--label <their label>`. `revoke <label>` also ends every token that label signed in with.

The owner of this server creates join links from Telegram with the Hermes command `/invite_flatsearch [uses] [days]`.

## Free plan limits

| Limit | Free plan | A two-page search on Kleinanzeigen and WG-Gesucht |
| --- | --- | --- |
| Subrequests per invocation | 50 | about 10: 4 or 5 pages, the rest D1 and KV |
| CPU time, Worker | 10 ms | about 1 ms to check the key and hand over |
| CPU time, Durable Object | 30 s | about 40 ms, mostly parsing |
| KV writes per day | 1,000 | one per new commute answer |

Parsing two result pages takes more than the 10 ms a free Worker gets, so the Durable Object does the parsing.

## Fair use

Kleinanzeigen, WG-Gesucht and ImmoScout24 offer no public API, and their terms restrict automated access. This server is for one person's own flat search, at the volume that person would produce by hand. You are responsible for how you use it.

- The Worker spaces requests to a site 1 to 2 seconds apart and runs them one at a time.
- Fetch one or two result pages per search, and open only the ads you would read.
- WG-Gesucht shows a captcha after about 25 result pages from one IP address. The server reports `error_kind: "captcha"` and stops. It never solves or bypasses a captcha. Open the site in a normal browser and wait before you search again.
- Do not search on a schedule tighter than a person would, and do not republish scraped ads.
- The commute tools use a free community service. The Worker caches its answers, but use it sparingly and follow its usage policy.

## Development

```sh
cd worker && npm test && npm run typecheck
```

The join page is the Astro component `worker/pages/JoinPage.astro`. Its tabs and Copy buttons come from `worker/web/join/src/join.ts` and its styles from `worker/web/join/src/join.css`, with no framework. Run `npm run build:join` in `worker/` after you change one of the two, and `npm run dev` to see the page.

The parser tests run offline against trimmed pages in `worker/test/fixtures`. Placeholders replace the personal names, phone numbers and email addresses in those pages.

Files in `worker/`:

- `src/server.ts` registers the MCP tools, prompts and the resource.
- `src/kleinanzeigen.ts`, `src/kaApi.ts`, `src/wggesucht.ts` and `src/immoscout.ts` build URLs, fetch and parse. `src/sites.ts` registers them.
- `src/commute.ts` does the travel-time lookups.
- `src/accounts.ts`, `src/accountSites.ts` and `src/accountTools.ts` handle inboxes, conversations and sending, and `src/kaEdit.ts` holds the ownership check, the XML body and the price change of `edit_ad`. `src/setup.ts` is the setup page logic, and the markup of every page is in the Astro components in `pages/`. Run `npm run build:pages` after you change one. `src/setup.ts` also holds the page headers and CSP, `src/is24SignIn.ts` is the ImmoScout24 email sign-in and the PKCE helpers of the browser's app sign-in, and `src/vault.ts` seals sessions.
- `src/oauth.ts` handles invites, the sign-in page, the join page and OAuth tokens.
- `web/join/` holds the join page's static files. `src/join.ts` is its script, `src/join.css` its stylesheet, and `public/` holds the fonts and `_headers`, which sets the headers of those files. `scripts/build-join.mjs` builds them.
- `src/auth.ts`, `src/guard.ts`, `src/throttle.ts` and `src/web.ts` check keys and requests, throttle failed sign-ins and pace the site sessions.
- `src/diagnostic.ts` holds the checks behind the `diagnostic_*` tools, which `src/accountTools.ts` registers.
- `src/loginTicket.ts` holds the login tickets and the signed messages of the sign-in browser.
- `migrations/` holds the D1 schema, and `scripts/keys.mjs` manages keys and invites.

Files in `vps/`: `broker/` (the service and the viewer page in `broker/assets/`), `agent/` (runs inside the browser microVM), `ctl/` (the root launcher), `common/` (shared types), `docker/browser/` (guest files: init, Chrome policy, checks) and `host/` (systemd units, firewall, installer).

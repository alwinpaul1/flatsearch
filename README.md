# flatsearch

An MCP server for finding rental flats in Germany. It searches Kleinanzeigen and WG-Gesucht, reads single ads into a normalised structure, and computes door-to-door public-transport commutes.

The server holds no search criteria. Budget, size, commute and lease rules belong to the person searching: the MCP client (for example Claude) takes them from the user and applies them to the data the tools return.

Searching and reading ads uses public pages only. Run on your own machine, it can also use your own WG-Gesucht account: read the inbox, read a conversation, reply and send a first message to an ad. See [Your own account](#your-own-account).

## Install

Requires [uv](https://docs.astral.sh/uv/) and Python 3.12 or newer.

```sh
git clone <repository-url> flatsearch
cd flatsearch
uv sync
uv run pytest
```

## Connect a client

**Claude Code**, from any directory:

```sh
claude mcp add flatsearch -- uv --directory /absolute/path/to/flatsearch run flatsearch
```

Inside this repository the bundled `.mcp.json` registers the server at project scope.

**Claude Desktop**, in `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "flatsearch": {
      "command": "uv",
      "args": ["--directory", "/absolute/path/to/flatsearch", "run", "flatsearch"]
    }
  }
}
```

Any other MCP client can start the same command over stdio.

## Tools

All tools return structured output with a published output schema.

| Tool | What it does | Hints |
| --- | --- | --- |
| `search_listings` | Result cards from one or both sites | writes local state (seen ads), open world |
| `get_listing` | One ad: cost breakdown, facts, full description | read-only, open world |
| `commute` | Public-transport travel time between two places | read-only, open world |
| `find_kleinanzeigen_location` | Location ids for a place name or postcode | read-only, open world |
| `set_listing_status` | Remember a label and note for an ad | local write, idempotent |
| `clear_listing_status` | Delete that label | local, destructive, idempotent |
| `list_listing_statuses` | All ads with a label | read-only, local |
| `account_status` | Whether a session is stored for each site | read-only, local |
| `list_conversations` | Inbox of your WG-Gesucht account with unread flags | read-only, open world |
| `get_conversation` | All messages of one conversation, received and sent | may mark it read, open world |
| `reply_to_conversation` | Send a reply; needs `confirm: true` | sends, not idempotent |
| `contact_listing` | Send a first message to a WG-Gesucht ad; needs `confirm: true` | sends, not idempotent |
| `account_logout` | End the session and delete it from the keychain | destructive, idempotent |

### `search_listings`

A site is searched when its location id is given. Every filter is optional and unset by default.

| Parameter | Default | Kleinanzeigen | WG-Gesucht |
| --- | --- | --- | --- |
| `kleinanzeigen_location_id` | none | required for this site | |
| `wggesucht_city_id` | none | | required for this site |
| `radius_km` | none | yes | ignored |
| `price_min`, `price_max` | none | yes | yes |
| `size_min_m2` | none | yes | yes |
| `rooms_min`, `rooms_max` | none | yes | yes |
| `furnished` | none | `true` becomes the keyword `moebliert` | yes |
| `lease` (`any`, `permanent`, `temporary`) | `any` | ignored | yes |
| `property_types` (`flat`, `one_room_flat`, `shared_room`, `house`) | `flat`, `one_room_flat` | flats only | yes |
| `keyword` | none | yes | ignored |
| `seller_type` (`any`, `private`, `commercial`) | `any` | yes | ignored |
| `sort` (`newest`, `price_asc`) | `newest` | yes | yes |
| `pages` (1 to 5) | 1 | yes | yes |
| `only_new` | `false` | yes | yes |
| `exclude_keywords` | none | title | title and advertiser |

The result holds `listings`, `excluded_count` and one report per site in `sites`. A report lists the filters that site could not apply in `notes`. When one site fails, its report carries `error_kind` (`captcha`, `blocked` or `error`) and the other site's cards are still returned. The call fails only when every site fails.

Each card has `is_new`: true when no earlier search on this machine returned the ad.

### `get_listing`

Takes the ad URL. Returns `costs` (`headline_price_eur`, `cold_rent_eur`, `warm_rent_eur`, `extra_costs_eur`, `heating_costs_eur`, `other_costs_eur`, `deposit_eur`, `buyout_eur`), `size_m2`, `rooms`, `furnished`, `available_from`, `available_until`, `fixed_term`, `online_viewing`, `posted`, `features`, `details`, `sections`, `description`, `seller` (`name`, `kind`, `member_since`, `ads_online`, `badges`), `unavailable` and the stored `status`.

A field the ad does not state is null. The two sites publish different fields, so read `description` as well.

### `commute`

| Parameter | Default | Meaning |
| --- | --- | --- |
| `origin`, `destination` | required | Address with postcode and city, or `latitude,longitude` |
| `time` | `08:00` | Local time in Germany |
| `time_is` | `departure` | `departure` or `arrival` |
| `dates` | next weekday | Up to three dates, `YYYY-MM-DD` |

Returns the fastest connection per date with its legs, transfers and walking distance. `replacement_bus` is true when a bus runs under a rail line's name or is marked as replacement service, and null when the provider gives no line names. `source` names the provider that answered and `failed_providers` lists the ones tried before it. Answers are cached for 24 hours.

#### Transit providers

`FLATSEARCH_TRANSIT_PROVIDERS` is an ordered, comma-separated chain of `name=kind:URL` entries. The next provider is tried when one fails, times out or finds no connection.

| Kind | Speaks | Example |
| --- | --- | --- |
| `motis` | MOTIS API, as served by [Transitous](https://transitous.org) | `transitous=motis:https://api.transitous.org` |
| `rest` | transport.rest v6 API (`db-rest`, `bvg-rest`) | `db=rest:http://transit:3000?profile=dbnav` |

The default chain is Transitous alone. It covers all of Germany from the DELFI timetable feed.

- **Transitous** is a community service for open-source, non-commercial projects. Its usage policy asks for a `User-Agent` with a contact, so set `FLATSEARCH_CONTACT` to your project page. It also asks for attribution; the tool returns it in `attribution`. More than about 720 routing requests a day need prior agreement with its operators.
- **Deutsche Bahn data** needs a self-hosted [`db-rest`](https://github.com/derhuerst/db-rest). `deploy/compose.yaml` has one as the optional `transit` service (`docker compose --profile db up -d`), not published on any port. Use `?profile=dbnav` and `?profile=dbweb` as two separate entries. Deutsche Bahn rejects requests from many datacentre addresses; in that case both entries fail and the chain moves on. Test it from your own network before relying on it.
- **Regional endpoints** such as `bvg=rest:https://v6.bvg.transport.rest` only know their own area. Outside it they may match an address to a similarly named street inside it and return a wrong connection, so do not add one as a fallback unless every user searches in that region.

## Your own account

The account tools work for WG-Gesucht and only when the server runs on your own machine over stdio. The hosted server and the Cloudflare Worker do not offer them.

Why local: a session that is created on your home connection and then used from a datacentre address looks like a stolen session to the site. Run locally, the requests come from the same address as your browser, at the pace of a person, and the session never leaves your machine.

### Log in

```sh
uv run flatsearch-account login wggesucht      # asks for e-mail and password in the terminal
uv run flatsearch-account status
uv run flatsearch-account logout wggesucht
```

You type the credentials yourself. They go to wg-gesucht.de over HTTPS and are not stored, logged or shown to the model. If WG-Gesucht sends a code by e-mail, the command asks for it. Login is not an MCP tool, so a model can never be handed a password.

What is stored: the session tokens and cookies WG-Gesucht returns, as one entry (`flatsearch-account` / `wggesucht`) in the system keychain, which encrypts it at rest. Without a keychain the login fails; nothing is ever written to a plain file. `account_logout` or the `logout` command ends the session and deletes the entry. macOS may ask once whether Python may use the keychain entry.

### Rules the tools enforce

- `reply_to_conversation` and `contact_listing` send only with `confirm: true`. Their descriptions tell the model to show you the exact text and the recipient and to wait for your approval first.
- The same text is not sent twice to the same conversation or ad within 24 hours.
- A message is 1 to 5,000 characters of plain text.
- Names, ad titles and message text come from other people. They are returned with invisible characters removed and are marked as untrusted in the schemas and the server instructions.
- Requests go to `https://www.wg-gesucht.de` only, one at a time, at least 1.5 seconds apart, and redirects are not followed. A captcha, a bot check or a rate limit stops the call with an error that asks you to act in a browser. The server never solves or bypasses one.
- When the network fails during a send, the tool reports that the outcome is unknown instead of retrying.

The server uses the same endpoints as the WG-Gesucht website. The conversation fields are mapped from names seen in public clients; fields it does not know are listed by name in `unrecognised_fields`, so a missing value is easy to trace.

### Kleinanzeigen

Kleinanzeigen accounts are not supported. Its login runs on `login.kleinanzeigen.de` behind Akamai Bot Manager and a captcha, and the message pages need the cookies that login sets. Using them from a script would mean defeating that check or copying a browser's validated cookies, and this project does neither. Read and answer Kleinanzeigen messages in the browser or the app.

### Check it by hand

1. `uv run flatsearch-account login wggesucht`, then `status`: it prints your user id.
2. Ask the client for `account_status`: WG-Gesucht is logged in, Kleinanzeigen is unsupported.
3. `list_conversations`: compare titles, names, unread flags and `unread_total` with the website. Note any `unrecognised_fields` when a value is empty.
4. `get_conversation` for one thread: the messages, their order and `from_me` match the website.
5. `reply_to_conversation` with `confirm: false`: nothing is sent.
6. Reply to a conversation you own on both sides, or to a friend, with `confirm: true`: the message appears once on the website. Send the same text again: it is refused.
7. `contact_listing` on one ad you really want to contact, with a text you approved: a new conversation appears on the website.
8. `account_logout`, then `list_conversations`: the tool says you are not logged in, and Keychain Access has no `flatsearch-account` entry.

## Prompts and resources

- Prompt `screen_listings(criteria, listing_urls)`: judge ads against criteria you type in.
- Prompt `find_flats(criteria, kleinanzeigen_location_id, wggesucht_city_id)`: search, read and report.
- Resource `flatsearch://guide/locations`: how to find location ids.

## Finding location ids

**Kleinanzeigen.** Call `find_kleinanzeigen_location`, or search on kleinanzeigen.de with a place selected and read the URL: in `c203l3331r10` the number after `l` is the location id (3331 is Berlin, 9409 is Hamburg).

**WG-Gesucht.** Search for the city on wg-gesucht.de and read the URL: in `wohnungen-in-Berlin.8.2.1.0.html` the first number is the city id (8 is Berlin, 55 is Hamburg).

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `FLATSEARCH_HOME` | platform data directory | Where cookies, seen ads, statuses and the commute cache are stored |
| `FLATSEARCH_MIN_GAP_SECONDS` | `1.5` | Minimum pause between requests to one site; cannot go below 1 |
| `FLATSEARCH_TRANSIT_PROVIDERS` | Transitous | Ordered transit provider chain, see the `commute` section |
| `FLATSEARCH_CONTACT` | none | Project page or contact address added to the `User-Agent` of transit requests |
| `FLATSEARCH_TRANSIT_TIMEOUT_SECONDS` | `25` | Timeout per transit request |
| `FLATSEARCH_TRANSPORT` | `stdio` | `stdio` or `streamable-http` |
| `FLATSEARCH_HOST`, `FLATSEARCH_PORT` | `127.0.0.1`, `8000` | Bind address for `streamable-http` |
| `FLATSEARCH_ALLOWED_HOSTS` | loopback | Accepted `Host` header values for `streamable-http`; required when binding outside loopback |

The default state directory is `~/Library/Application Support/flatsearch` on macOS, `%APPDATA%\flatsearch` on Windows and `~/.local/share/flatsearch` elsewhere.

`--transport streamable-http` always requires an access key; see Hosted setup.

## Hosted setup

One server can serve a few people over HTTPS. Each person gets a personal key. Site requests then come from the server's IP address, so everyone shares one captcha budget per site.

The hosted server exposes `search_listings`, `get_listing`, `commute` and `find_kleinanzeigen_location`, plus the prompts and the resource. The status tools stay off unless `FLATSEARCH_STATUS_TOOLS=1` is set. The account tools are never offered over HTTP. Seen ads and statuses are stored per key.

### Deploy

Needs Docker with Compose and a reverse proxy that terminates TLS.

```sh
cp deploy/env.example deploy/.env      # set FLATSEARCH_PUBLIC_HOST to your domain
docker compose -f deploy/compose.yaml up -d --build
```

The container runs as UID 10001 with a read-only root filesystem, no capabilities, `no-new-privileges`, its own bridge network, memory, CPU and process limits, and one named volume for state. The port is published on `127.0.0.1` only.

Point the reverse proxy at that port. `deploy/Caddyfile.example` is a Caddy site block with TLS, security headers and a 256 KB body limit; it forwards `/mcp` and answers 404 for everything else.

The server rejects requests whose `Host` header is not `FLATSEARCH_PUBLIC_HOST`, and requests with an `Origin` header unless that origin is listed in `FLATSEARCH_ALLOWED_ORIGINS`.

### Keys

```sh
docker exec flatsearch flatsearch-keys add <label>      # prints the key once
docker exec flatsearch flatsearch-keys list
docker exec flatsearch flatsearch-keys revoke <label>
```

A key is 32 random bytes. The server stores only a salted SHA-256 hash and compares in constant time. Changes apply at once, without a restart. Logs show the label, never the key.

### Connect

Send the key to the person over a private channel. They run:

```sh
claude mcp add --transport http flatsearch https://<host>/mcp --header "Authorization: Bearer <key>"
```

### Limits

| Variable | Compose default | Meaning |
| --- | --- | --- |
| `FLATSEARCH_REQUESTS_PER_MINUTE` | 30 | HTTP requests per key; over the limit the server answers 429 with `Retry-After` |
| `FLATSEARCH_KEY_FETCHES_PER_HOUR` | 30 | Pages one key may fetch from the rental sites |
| `FLATSEARCH_SITE_FETCHES_PER_HOUR` | 60 | Pages all keys together may fetch from one site |
| `FLATSEARCH_FAILED_AUTH_PER_MINUTE` | 20 | Failed attempts per client address before 429 |

When a page budget is used up, the affected site is reported with `error_kind: "rate_limited"`. Outside Docker these limits are off unless the variables are set.

## Deploy to Cloudflare Workers

`worker/` holds a TypeScript version of the server that runs on Cloudflare Workers, with no machine of your own to keep up. It serves the same tools, prompts and resource over Streamable HTTP at `/mcp`, and the free plan is enough.

How it differs from the Python server:

- Every request needs a personal key, as in the hosted setup above. There are no request quotas or page budgets.
- Seen ads and statuses live in a D1 database, separate per key. Commute answers are cached in Workers KV for 24 hours.
- The status tools are always on.
- `commute` uses Transitous only.
- Each key gets its own Durable Object. It keeps one browser-like session per site, fetches pages one at a time and waits 1 to 2 seconds between two pages of the same site. A redirect to a captcha or to another host stops the search and is reported as `error_kind: "captcha"`.

### Deploy

Needs Node.js 22 or newer and a Cloudflare account.

```sh
cd worker
npm install
npm test
npx wrangler login
npx wrangler kv namespace create flatsearch-cache      # prints the namespace id
npx wrangler d1 create flatsearch-db                   # prints the database id
cp wrangler.example.jsonc wrangler.jsonc
```

Put both ids into `wrangler.jsonc` and set `ALLOWED_HOSTS` to the host the Worker will answer on, for example `flatsearch.<your-subdomain>.workers.dev`. `wrangler.jsonc` is git-ignored, so account-specific values stay out of the repository.

```sh
npm run migrate      # creates the tables in D1
npm run deploy       # prints the Worker URL
```

| Variable in `wrangler.jsonc` | Default | Purpose |
| --- | --- | --- |
| `ALLOWED_HOSTS` | any | Comma-separated hosts the Worker answers on; other hosts get 421 |
| `ALLOWED_ORIGINS` | none | Browser origins allowed to call the server; any other `Origin` header gets 403 |
| `FLATSEARCH_CONTACT` | none | Project page or contact address added to the `User-Agent` of Transitous requests |
| `BROWSER_USER_AGENT` | a desktop Chrome | `User-Agent` sent to the rental sites |

The Worker needs no secrets. If you add one, store it with `npx wrangler secret put <NAME>` and never in `wrangler.jsonc`.

The server sends no CORS headers, accepts request bodies up to 256 KB and answers errors without stack traces.

### Keys

Run these in `worker/`, logged in to the same Cloudflare account:

```sh
npm run keys -- add <label>         # prints the key once
npm run keys -- list
npm run keys -- revoke <label>
```

A key is 32 random bytes with the prefix `fsk_`. D1 stores only a salted SHA-256 hash, and the Worker compares in constant time. A change applies to the next request. Logs show the label, never the key.

### Connect

Send the key to the person over a private channel. They run:

```sh
claude mcp add --transport http flatsearch https://<worker-host>/mcp --header "Authorization: Bearer <key>"
```

### Free plan limits

| Limit | Free plan | A two-page search on both sites |
| --- | --- | --- |
| Subrequests per invocation | 50 | about 10: 4 or 5 pages, the rest D1 and KV |
| CPU time, Worker | 10 ms | about 1 ms: it checks the key and hands over |
| CPU time, Durable Object | 30 s | about 40 ms: parsing happens here |
| KV writes per day | 1,000 | one per new commute answer |

Parsing two result pages takes more than the 10 ms a free Worker gets, which is why the Durable Object does that work.

## Fair use

Kleinanzeigen and WG-Gesucht do not offer a public API, and their terms of use restrict automated access. This server is meant for one person's own flat search at the volume a person would produce by hand. You are responsible for how you use it.

- Requests to a site are spaced 1.5 to 2.5 seconds apart (1 to 2 seconds on Cloudflare Workers) and run one at a time.
- Fetch one or two result pages per search and open only the ads you would read.
- WG-Gesucht shows a captcha after roughly 25 result pages from one IP address. The server reports this as `error_kind: "captcha"` and stops. It never solves or bypasses a captcha. Open the site in a normal browser and wait before searching again.
- Do not run it on a schedule tighter than a person would check by hand, and do not redistribute scraped ads.
- The commute tool uses a free community service. Answers are cached; use it sparingly and follow the provider's usage policy.

## Development

```sh
uv run pytest
```

The Worker has its own tests, which read the same fixtures:

```sh
cd worker && npm test && npm run typecheck
```

Parser tests run offline against trimmed pages in `tests/fixtures`. Personal names, phone numbers and e-mail addresses in those pages are replaced with placeholders.

Layout:

- `server.py`: MCP tools, prompts and the resource
- `models.py`: output schemas
- `kleinanzeigen.py`, `wggesucht.py`: URL building, fetching and parsing, registered in `sites.py`
- `commute.py`: transit lookups
- `web.py`: paced HTTP session with one cookie jar per site and profile
- `store.py`: SQLite state, kept per key
- `wgg_account.py`: logged-in WG-Gesucht session, inbox and sending
- `vault.py`: session storage in the system keychain
- `account_cli.py`: the `flatsearch-account` login command
- `keys.py`, `httpauth.py`, `limits.py`: access keys, bearer check and rate limits for the hosted mode
- `Dockerfile`, `deploy/`: container image, Compose file and proxy example
- `worker/`: the Cloudflare Workers version; `src/` mirrors the modules above, `migrations/` holds the D1 schema, `scripts/keys.mjs` manages keys

Account tests use hand-written conversation fixtures with placeholder names, shaped after public clients of the site; they are not captures of a real inbox.

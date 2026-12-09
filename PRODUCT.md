# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

The owner, Alwin, runs flatsearch for his own flat search in Berlin. Friends he invites use it for their own searches. Each friend gets a join link, often opened from Telegram, adds the server to their own AI agent (Claude Code, Claude Desktop, claude.ai, Codex or another MCP client) and connects their own Kleinanzeigen, WG-Gesucht and ImmoScout24 accounts. Each person's statuses and site sessions belong to their own label.

People reach the web pages from somewhere else. An MCP client opens the sign-in page, or a Telegram message opens the join link. They want to finish and get back to their agent.

## Product Purpose

flatsearch is an MCP server that lets an AI agent search rental flats in Germany on Kleinanzeigen, WG-Gesucht and ImmoScout24, read full ads, compute real door-to-door commutes, and read and send messages with the person's own accounts. The server holds no search criteria. Each person gives their own rules to their agent.

Success on the web pages means a person connects in under a minute and trusts the page enough to hand over a session cookie file or an ImmoScout24 password.

## Positioning

One server covers all three major German rental sites, including messaging with the person's own accounts, and its commutes come from real routing instead of straight lines. Friends join with an invite link and need no key.

## Operating Context

- The join page at `/join/<code>` shows how to add the server in each client and carries the invite.
- The sign-in page at `/authorize` asks for a name, and asks for an invite code only when the address does not carry one.
- The setup pages at `/account/<token>` connect one site each. The main way is "Sign in in a secure browser window", the site's real login page in a browser on the server. A cookie upload with the EditThisCookie (V3) Chrome extension is the fallback, and ImmoScout24 also takes an email and password or a one-time code. Each link works once for 10 minutes.
- Pages open in Telegram's in-app browser and in whatever browser an MCP client launches, often a different one from where the join link was opened.

## Capabilities and Constraints

- The pages are server-rendered HTML from the Cloudflare Worker in `worker/`. Their markup is in Astro components in `worker/pages/`, and `src/setup.ts` and `src/oauth.ts` render them per request.
- The setup and sign-in pages handle session tokens and passwords, so they run no JavaScript, load no external assets and send a strict hash-based CSP. This is a standing project rule in CLAUDE.md.
- The join page handles no token or password. The Worker renders it per request and serves its one script and one stylesheet from its own origin, with no external asset.
- The pages must work in in-app browsers, including Telegram's and the one an MCP client opens.
- The pages are in English only, although the rental sites are German.
- The pages follow the system light or dark setting through `prefers-color-scheme`. Both modes are required states.
- No password, token or code ever passes through the model. The ImmoScout24 password is typed on the setup page only and is never stored.

## Evidence on Hand

- The working product at https://flatsearch.alwinpaul.me, with the tools described in README.md.
- No testimonials, usage numbers or user count exist. Do not invent them.

## Product Principles

1. Get the person back to their agent fast. Every page has one job and one main action.
2. Earn trust by saying exactly what happens to a cookie, token or password, and by doing nothing more.
3. Stay generic. The server holds no one's search criteria, and the pages never assume a city, budget or site.
4. Never work around a site's bot check, and say plainly when a site blocks or a step fails.

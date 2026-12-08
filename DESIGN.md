---
name: flatsearch
description: The quiet front desk where a person connects their flat-search accounts and goes back to their agent.
colors:
  desk-grey: "#f4f4f3"
  card-white: "#ffffff"
  field-chalk: "#fafaf9"
  ink: "#1a1a19"
  ink-soft: "#4f4f4c"
  ink-muted: "#70706c"
  hairline: "rgba(26,26,25,.12)"
  hairline-strong: "rgba(26,26,25,.24)"
  focus-blue: "#1d4ed8"
  alarm-brick: "#a3261c"
  alarm-brick-wash: "rgba(163,38,28,.07)"
  go-green: "#22744a"
  go-green-wash: "rgba(34,116,74,.1)"
  night-desk: "#141413"
  night-card: "#1d1d1b"
  night-field: "#161616"
  night-ink: "#ededeb"
  night-ink-soft: "#b5b5b0"
  night-ink-muted: "#8d8d88"
  night-hairline: "rgba(237,237,235,.1)"
  night-hairline-strong: "rgba(237,237,235,.22)"
  night-focus-blue: "#8eb0ff"
  night-alarm: "#f1948a"
  night-alarm-wash: "rgba(241,148,138,.09)"
  night-go: "#6fc497"
  night-go-wash: "rgba(111,196,151,.12)"
typography:
  wordmark:
    fontFamily: "ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif"
    fontSize: "24px"
    fontWeight: 600
    lineHeight: 1
    letterSpacing: "-0.02em"
  headline:
    fontFamily: "ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif"
    fontSize: "16px"
    fontWeight: 600
    lineHeight: 1.4
  title:
    fontFamily: "ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif"
    fontSize: "14px"
    fontWeight: 600
    lineHeight: 1.4
  body:
    fontFamily: "ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.5
  body-small:
    fontFamily: "ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.5
  label:
    fontFamily: "ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif"
    fontSize: "12px"
    fontWeight: 600
    lineHeight: 1.6
  mono:
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"
    fontSize: "13px"
    fontWeight: 400
rounded:
  pill: "999px"
  card: "16px"
  card-mobile: "14px"
  control: "10px"
  inner: "8px"
  summary: "6px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "16px"
  lg: "20px"
  xl: "28px"
  card: "32px"
  page: "48px"
components:
  card:
    backgroundColor: "{colors.card-white}"
    rounded: "{rounded.card}"
    padding: "32px"
    width: "26rem"
  button-primary:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.card-white}"
    typography: "{typography.body}"
    rounded: "{rounded.control}"
    padding: "10px 20px"
    height: "44px"
  button-quiet:
    backgroundColor: "transparent"
    textColor: "{colors.ink}"
    rounded: "{rounded.control}"
    padding: "10px 20px"
    height: "44px"
  input:
    backgroundColor: "{colors.field-chalk}"
    textColor: "{colors.ink}"
    rounded: "{rounded.control}"
    padding: "10px 12px"
  command-block:
    backgroundColor: "{colors.field-chalk}"
    textColor: "{colors.ink}"
    typography: "{typography.mono}"
    rounded: "{rounded.control}"
    padding: "10px 12px"
  notice-error:
    backgroundColor: "{colors.alarm-brick-wash}"
    textColor: "{colors.alarm-brick}"
    rounded: "{rounded.control}"
    padding: "12px 16px"
  tag-recommended:
    backgroundColor: "{colors.go-green-wash}"
    textColor: "{colors.go-green}"
    typography: "{typography.label}"
    rounded: "{rounded.pill}"
    padding: "2px 10px"
---

# Design System: flatsearch

## Overview

**Creative North Star: "The Front Desk"**

Every page is a calm front desk where a person hands over a key and goes back to what they were doing. One card sits on a warm grey surface. The page names one task, says exactly what happens to what the person hands over, and offers one solid button. Nothing on the desk competes with that button.

The system is small on purpose. The join page is the wide exception and has its own section below. The other pages run no JavaScript, load no fonts or images, and carry all of their CSS in one inline stylesheet (`STYLE` in `worker/src/setup.ts`) that the CSP pins by hash. The system font stack, a single inline SVG logo and CSS custom properties are the whole toolkit. Light and dark follow `prefers-color-scheme`, and both are complete states.

The tone is refined and restrained. Colour appears only to signal state: green for done or recommended, brick red for a problem, blue only for keyboard focus.

**Key Characteristics:**
- A single centred card, at most 26rem wide, on a warm grey page.
- System fonts at small, even sizes, with hierarchy from weight and colour more than size.
- Near-black solid buttons in light mode and near-white in dark mode, full width and at least 44px tall.
- Hairline borders, one soft shadow in light mode and none in dark mode.
- Colour used only for state.

## Colors

The palette is a warm neutral grey scale with three state colours, defined twice, once for light and once for dark.

### Primary
- **Ink** (light `ink`, dark `night-ink`): the text colour and the fill of the primary button. The button inverts with the theme, so it is always the strongest mark on the page.

### Neutral
- **Desk Grey** (`desk-grey`, dark `night-desk`): the page background behind the card.
- **Card White** (`card-white`, dark `night-card`): the card surface, and the background of the file-picker button.
- **Field Chalk** (`field-chalk`, dark `night-field`): inputs and command blocks, one step off the card so they read as places to type or copy.
- **Soft Ink** (`ink-soft`, dark `night-ink-soft`): headings under the wordmark, lead text, hints and list text.
- **Muted Ink** (`ink-muted`, dark `night-ink-muted`): secondary detail, such as the cookie name under a label, and the input border on hover.
- **Hairline** (`hairline`, dark `night-hairline`): the card border, the divider before an alternative, and command-block borders.
- **Strong Hairline** (`hairline-strong`, dark `night-hairline-strong`): input, quiet-button and file-picker borders.

### State
- **Focus Blue** (`focus-blue`, dark `night-focus-blue`): the 2px focus outline, offset 2px. It appears nowhere else.
- **Go Green** (`go-green` on `go-green-wash`, dark `night-go` on `night-go-wash`): the success dot and the Recommended tag.
- **Alarm Brick** (`alarm-brick` on `alarm-brick-wash`, dark `night-alarm` on `night-alarm-wash`): error notices and the failure dot.

**The State-Only Rule.** Colour other than the grey scale means state: green is done or recommended, brick is a problem, blue is focus. Never use a state colour for decoration or emphasis.

**The Two-Theme Rule.** Every colour exists as a light and a dark token, set through the custom properties in `STYLE`. Never write a literal colour into a page body.

## Typography

**Body Font:** the system UI stack (`ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif`)
**Mono Font:** the system monospace stack (`ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`)

**Character:** native and plain. The pages look at home in any browser, including in-app ones, and load nothing.

### Hierarchy
- **Wordmark** (600, 24px, line-height 1, -0.02em): the word "flatsearch" beside the logo, once per page.
- **Headline** (600, 16px, 1.4, full ink): the page's task, for example "Connect ImmoScout24". It is the strongest text below the wordmark.
- **Title** (600, 14px, 1.4): section headings such as "Sign in with your ImmoScout24 email and password".
- **Body** (400, 14px, 1.5): labels at weight 500, and button text at 500.
- **Body Small** (400, 13px): lead text, notices and lists in soft ink, and the hint under a label in muted ink.
- **Label** (600, 12px, 1.6): the Recommended tag.
- **Mono** (400, 13px): commands to copy, cookie names and codes.

**The Small-Steps Rule.** Sizes stay between 12px and 16px below the wordmark. The page heading is the largest and strongest. Hierarchy comes from weight and ink colour, not from bigger type.

## Layout

The page is a flex column that centres one card at the top, with 48px of page padding (16px at the sides). The card is at most 26rem wide with 32px of padding. Below 480px the page padding drops to 16px by 12px and the card padding to 24px by 20px.

Content runs in a single column. The wordmark sits 28px above the headline. Fields are 16px apart. A primary button sits 16px below the last field, and a quiet button or link 12px below the primary. Every gap is a step of 4px. An alternative path, such as the cookie upload under the ImmoScout24 sign-in, sits behind a `<details>` disclosure, 28px down and above a hairline divider.

**The One-Card Rule.** Each page is one card with one task. A second way to do the task goes in a disclosure below the main path, never beside it.

## Elevation & Depth

Depth is nearly flat. In light mode the card has one soft two-layer shadow (`0 1px 2px rgba(26,26,25,.05), 0 8px 24px rgba(26,26,25,.05)`) and a hairline border. In dark mode the shadow is off, and the card separates from the page by surface tone and the hairline alone.

**The Lift-Once Rule.** Only the card casts a shadow. Fields, buttons and notices stay flat.

## Shapes

Corners are softly rounded and nest by size: the card 16px (14px on small screens), controls, notices and command blocks 10px, the file-picker button 8px, the disclosure summary 6px, and the tag a full pill. The state dot is an 8px circle. Borders are 1px hairlines.

The logo is a 32px outline house with a magnifier inside it, drawn with a 2.25px round-capped stroke in `currentColor`.

## Components

### Buttons
- **Shape:** gently rounded (10px), full width, at least 44px tall.
- **Primary:** solid ink fill with card-coloured text, weight 500, padding 10px by 20px. One per page.
- **Quiet:** transparent with a strong-hairline border and ink text, for secondary actions such as "Skip for now". A link styled the same way does the same job.
- **Hover / Focus:** hover lowers opacity to 0.88 over 0.15s. Focus shows the 2px blue outline. Reduced motion removes the transition.

### Inputs / Fields
- **Style:** field-chalk fill, strong-hairline border, 10px corners, padding 10px by 12px, 13px text.
- **Label:** a block label above the field at weight 500, with an optional hint sentence beneath it in 13px muted ink. Monospace is only for commands and codes.
- **Hover / Focus:** the border darkens to muted ink on hover, and focus shows the blue outline.
- **File picker:** the native file input, with its button styled as a small card-coloured button with 8px corners.

### Cards / Containers
- **Corner Style:** 16px.
- **Background:** card white, or night card in dark mode.
- **Shadow Strategy:** the single light-mode shadow from Elevation & Depth.
- **Border:** 1px hairline.
- **Internal Padding:** 32px, or 24px by 20px on small screens.

### Notice
A brick-red message box for errors, with a 1px brick border, a pale brick wash, 13px text at weight 500 and 10px corners. It sits above the form it refers to.

### Result state
A result page puts an 8px dot (green for success, brick for failure) beside a full-ink headline, followed by one soft-ink sentence.

### Command block
A `pre` block in field chalk with a hairline border, mono text, wrapping lines and `user-select: all`, so one tap selects the whole command. On the join page each block also has a Copy button.

### Recommended tag
A small pill in go-green on its wash, 12px at weight 600, placed above the recommended path's title.

## The sign-in viewer

The viewer at `flatsearch-login.alwinpaul.me` is the one page that runs JavaScript, because it draws a remote browser with noVNC. The exception covers that host only. Its files are in `vps/broker/assets/`, its CSP allows scripts and styles from the same host only, and it loads no font, image or third-party asset.

It uses the same custom properties as `STYLE`, copied into `viewer.css` with a light and a dark value each. The remote page fills the tab below one 44px strip. The strip holds the wordmark, one tab per site with a state dot (hollow for not started, blue for signing in or saving, green for connected, brick for failed, dashed for skipped), and the actions "I'm signed in", Skip, Paste, Done and Cancel. Green, brick and blue keep their meanings. Waiting, ended and invalid-link states are plain cards in the system's card style, each with one sentence that says what happened and one next step.

## The join page

The join page at `/join/<code>` is a React app in `worker/web/join/`, built with Tailwind and three beUI components: Card, Tabs and Copy Button. It keeps this system's palette, system fonts, hairlines and state colours, and sets them as theme tokens in `worker/web/join/src/index.css` with a light and a dark value each. It follows `prefers-color-scheme`.

**Layout.** The page is mobile-first and at most 1200px wide. A header row holds the wordmark and the invite state, a green dot with "Invite valid until" and the date. Below 1024px everything is one column: the headline and one lead sentence, the client card, then the steps. From 1024px a CSS Grid puts the headline and the steps in a 5fr column and the client card in a 7fr column beside them, and the whole page fits one laptop screen. Page padding, section gaps and the column gutter are `clamp()` values, so they grow with the viewport without extra breakpoints.

**Copy.** The page says only what a person needs to act. The headline has no label above it, the lead is one sentence, each step is a title and one short line, and a tab hint is one line without a closing period. Do not add a sentence that explains what a command block already shows.

**Type.** The headline is the one large size in the system, `clamp(2rem, 1.55rem + 1.6vw, 2.75rem)` at weight 600. The lead is `clamp(0.9375rem, 0.9rem + 0.2vw, 1.0625rem)` in soft ink. Everything else stays between 13px and 18px.

**Client card.** One white card with the light-mode shadow holds pill tabs for Claude Code, Claude Desktop and claude.ai, Codex, Any agent and mcp-remote. The selected pill is solid ink. Each panel has one or two command blocks and at most one hint line each. On a narrow screen the tab row scrolls sideways. Below a hairline, the same card shows the invite code as a fallback. One muted line under the card says the commands carry the invite.

**Command block with Copy.** Field chalk, hairline border, 10px corners, mono 13px, wrapping lines and `user-select: all`. Shell commands start with a muted `$` that is not selected or copied. The Copy button sits to the right. The block is a container, and under 24rem of its own width the button moves below the text. After a copy the button tints, draws a check and reads "Copied" for 1.6 seconds. On touch screens the button and the tabs are 44px tall.

**Steps.** A numbered list of three steps: add the server, sign in, connect your accounts. Each number sits in a 28px hairline ring, and a hairline joins the rings into one path. This path is the page's one signature detail.

**Motion.** The three blocks fade and rise 8px once on load, 60ms apart. Tabs and Copy use beUI's own springs. Only transform and opacity animate, and reduced motion removes the movement.

**Rules.** The script and the stylesheet come from `/join/assets/` on the same origin. No inline script, inline style attribute in the markup, CDN, web font or image. Without JavaScript a `<noscript>` block lists every command as plain text.

## Do's and Don'ts

### Do:
- **Do** put every colour through the custom properties in `STYLE`, and set both the light and the dark value.
- **Do** keep one primary button per page, full width and at least 44px tall.
- **Do** say in plain words what happens to a cookie, token or password, next to the field that takes it.
- **Do** put a second way to finish the task in a `<details>` disclosure below the main path.
- **Do** check every change in light and dark mode, and in a narrow in-app browser.

### Don't:
- **Don't** add JavaScript, web fonts, images or any external asset to the setup, sign-in and finish pages. The CSP pins the inline stylesheet by hash, and the pages handle session tokens. The join page with its own bundled script and the sign-in viewer on its own host are the only exceptions.
- **Don't** use green, brick or blue for anything other than success, error and focus.
- **Don't** add shadows to anything but the card, or a shadow in dark mode.
- **Don't** use type larger than 16px outside the wordmark, except on the join page.
- **Don't** put two cards or two primary buttons on one setup or sign-in page.

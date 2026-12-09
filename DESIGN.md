---
name: flatsearch
description: Flat surfaces on a plain canvas in the cool gray palette of the owner's portfolio site. One bordered card per page carries the task.
colors:
  canvas: "oklch(100% 0 0)"
  surface: "oklch(98.5% 0.002 247.839)"
  raised: "oklch(100% 0 0)"
  chip: "oklch(96.7% 0.003 264.542)"
  chip-hover: "oklch(92.8% 0.006 264.531)"
  ink: "oklch(21% 0.034 264.665)"
  ink-soft: "oklch(37.3% 0.034 259.733)"
  body: "oklch(44.6% 0.03 256.802)"
  faint: "oklch(55.1% 0.027 264.364)"
  dot: "oklch(70.7% 0.022 261.325)"
  line: "oklch(92.8% 0.006 264.531)"
  line-strong: "oklch(87.2% 0.01 258.338)"
  solid: "oklch(21% 0.034 264.665)"
  solid-hover: "oklch(37.3% 0.034 259.733)"
  solid-fg: "oklch(100% 0 0)"
  accent: "#2563eb"
  bad: "#b91c1c"
  bad-bg: "#fef2f2"
  good: "#15803d"
  good-bg: "#f0fdf4"
  night-canvas: "oklch(13% 0.028 261.692)"
  night-surface: "oklch(21% 0.034 264.665)"
  night-raised: "oklch(21% 0.034 264.665)"
  night-chip: "oklch(27.8% 0.033 256.848)"
  night-chip-hover: "oklch(37.3% 0.034 259.733)"
  night-ink: "oklch(96.7% 0.003 264.542)"
  night-ink-soft: "oklch(87.2% 0.01 258.338)"
  night-body: "oklch(70.7% 0.022 261.325)"
  night-faint: "oklch(70.7% 0.022 261.325)"
  night-dot: "oklch(55.1% 0.027 264.364)"
  night-line: "oklch(27.8% 0.033 256.848)"
  night-line-strong: "oklch(37.3% 0.034 259.733)"
  night-solid: "oklch(92.8% 0.006 264.531)"
  night-solid-hover: "oklch(100% 0 0)"
  night-solid-fg: "oklch(21% 0.034 264.665)"
  night-accent: "#60a5fa"
  night-bad: "#fca5a5"
  night-bad-bg: "#2a1316"
  night-good: "#86efac"
  night-good-bg: "#0f2a1b"
typography:
  wordmark:
    fontFamily: "Instrument Sans, ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif"
    fontSize: "24px"
    fontWeight: 600
    lineHeight: 1
    letterSpacing: "-0.02em"
  headline:
    fontSize: "17px"
    fontWeight: 600
    lineHeight: 1.35
    letterSpacing: "-0.01em"
  title:
    fontSize: "14px"
    fontWeight: 600
    lineHeight: 1.4
  body:
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.5
  body-small:
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.5
  label:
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
  block: "12px"
  control: "10px"
  chip: "6px"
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
    backgroundColor: "{colors.surface}"
    rounded: "{rounded.card}"
    padding: "32px"
    width: "26rem"
  button-primary:
    backgroundColor: "{colors.solid}"
    textColor: "{colors.solid-fg}"
    rounded: "{rounded.pill}"
    padding: "10px 20px"
    height: "46px"
  button-quiet:
    backgroundColor: "{colors.raised}"
    textColor: "{colors.ink}"
    rounded: "{rounded.pill}"
    padding: "10px 20px"
    height: "46px"
  input:
    backgroundColor: "{colors.canvas}"
    textColor: "{colors.ink}"
    rounded: "{rounded.control}"
    padding: "10px 14px"
  command-block:
    backgroundColor: "{colors.canvas}"
    textColor: "{colors.ink}"
    typography: "{typography.mono}"
    rounded: "{rounded.block}"
    padding: "8px 8px 8px 16px"
---

# Design System: flatsearch

## Overview

Every page is a plain canvas with one bordered card that carries the task. The colours are the tokens of the owner's portfolio site (`alwinpaul`, `src/styles/global.css`): Tailwind's cool gray ramp, a white canvas in light and gray-950 in dark. This replaced the earlier liquid-glass direction on 2026-12-09. There is no blur, no gradient, no glow and no decorative shadow.

Three surfaces share the system:

- The join page: Astro markup in `worker/pages/JoinPage.astro`, styled by `worker/web/join/src/join.css`, with one small script for the tabs and Copy.
- The setup, sign-in and finish pages, which run no JavaScript and carry all CSS in `STYLE` in `worker/pages/style.ts`. Their markup is in the Astro components in `worker/pages/`.
- The sign-in viewer in `vps/broker/assets/`.

All three carry the same token lines, `TOKENS` in `worker/pages/tokens.ts`, with a light and a dark value each, and follow `prefers-color-scheme`. A test fails when one of the three stylesheets differs.

**Key characteristics:**
- One card per page: `surface` fill, a 1px `line` border, 16px corners.
- Anything inside a card sits in a `canvas` well with a `line` border: inputs, command blocks, the tab track.
- Capsule buttons. The primary button is `solid` with `solid-fg` text and turns `solid-hover` on hover.
- Small labels are bordered chips with 6px corners, like the skill chips on the portfolio.
- Colour for state only: green done, red problem, blue focus.

## Colors

- **Canvas**: the page background, and the fill of wells inside a card.
- **Surface**: the card. **Raised**: quiet buttons and the Copy button. **Chip** and **Chip Hover**: hover fills, the step numbers, the file picker button, the remote screen's backdrop.
- **Ink**: headings and values. **Ink Soft**: chip text. **Body**: running text, hints and leads. **Faint**: the least important text.
- **Dot**: list markers and input hover borders. **Line**, **Line Strong**: borders and dividers.
- **Solid**, **Solid Hover**, **Solid Fg**: the primary button and the selected tab on the join page.
- **Accent**: the 2px focus outline, offset 2px, and the "signing in" dot in the viewer.
- **Good**, **Bad**, each with a wash and a border colour: done and recommended, errors and failures.

**The Two-Theme Rule.** Every colour exists as a light and a dark token. Never write a literal colour into a page body or a component.

**The Contrast Rule.** Text keeps at least 4.5:1. `faint` reaches that on `canvas` and `surface` but not on `chip` in light mode (4.4:1), so text on `chip` uses `body`, `ink-soft` or `ink`. Check a new pair before you use it.

## Typography

Instrument Sans for all text, self-hosted from flatsearch's own origin under the OFL (the owner chose it on 2026-12-09, and the portfolio's Plex Mono is not used here), with the system stack as fallback. Code uses the system monospace stack.

- **Wordmark** (600, 24px, -0.02em): "flatsearch" beside the logo.
- **Headline** (600, 17px, 1.35, -0.01em): the page's task.
- **Title** (600, 14px): section headings.
- **Body** (400, 14px, 1.5); labels 500; button text 600 at 15px.
- **Body Small** (400, 13px): lead text, notices, lists, hints.
- **Label** (600, 12px): the Recommended tag.
- **Mono** (400, 13px): commands and codes.

Inputs use 16px text so iOS does not zoom the page on focus.

## Layout

The setup, sign-in and finish pages centre one card at the top of the page, at most 26rem wide, with 32px padding and 48px page padding. Below 480px the page padding is 16px by 12px and the card padding 24px by 20px. Content runs in one column on a 4px step. A second way to finish the task sits in a `<details>` disclosure below the main path, above a hairline.

Each of these pages is one card with one task and one primary button.

## Motion

- Press feedback: a control scales to 0.97 on `:active`. Hover changes the background and border colour over 150ms.
- A card arrives once: it rises 8px while it fades in, over 300ms.
- Nothing loops. `prefers-reduced-motion` removes the movement and keeps a short fade.

## Components

### Buttons
Capsules, full width on the setup pages, at least 46px tall (44px touch targets on a touch screen everywhere else). **Primary:** `solid`, one per page. **Quiet:** `raised` with a `line` border, `chip` on hover.

### Inputs
A `canvas` field with a `line-strong` border, 10px corners and 16px text. The label sits above at weight 500 with an optional 13px hint.

### Notice
A red message box on its wash with its border, 10px corners, above the form it refers to. In the viewer a notice that only informs is neutral: `surface` with a `line` border.

### Result state
An 8px dot (green or red) beside the headline, then one sentence.

### Command block
A `canvas` well with a `line` border, 12px corners, mono text, wrapping lines and `user-select: all` on the command. Each block on the join page has a Copy button, which turns green and reads "Copied" for about two seconds.

### Recommended tag
A green chip on its wash with its border, 12px at weight 600.

## The sign-in viewer

The viewer at `flatsearch-login.alwinpaul.me` draws a remote browser with noVNC. Its files are in `vps/broker/assets/`, and its CSP allows scripts and styles from the same host only.

The page is a grid with three rows: the bar, an optional notice, and the remote screen. The bar is a `surface` strip with a `line` border and 14px corners. It holds the wordmark, a `canvas` track with one tab per site and a state dot (hollow not started, blue signing in or saving, green connected, red failed, dashed skipped), and the actions "I'm signed in", Skip, Paste, Keyboard and Cancel or Done. The selected tab is a `chip` with a `line-strong` border. During the ImmoScout24 app sign-in the notice row also holds three buttons: Continue with Google, Continue with Apple, and Use email and password.

The bar sits in its own row and never overlaps the remote screen. Nothing is drawn over the canvas while a person signs in.

Below 640px the bar wraps into two rows: the logo and the site track, which scrolls sideways, then the actions at equal widths. Waiting, saving and ended states cover the screen row with the plain canvas and one card. The busy and invalid-link pages are that card on the canvas.

## The join page

The join page at `/join/<code>` is Astro markup that the Worker renders per request. Its styles are in `worker/web/join/src/join.css` and its script in `worker/web/join/src/join.ts`.

**Layout.** Mobile-first, at most 1200px wide. A header row holds the wordmark and the invite expiry as a bordered chip. Below 1024px everything is one column: headline and lead, the client card, then the steps. From 1024px a grid puts the headline and the steps in a 5fr column and the card in a 7fr column. Padding and gaps are `clamp()` values.

**Copy.** The page says only what a person needs to act. One headline, one lead sentence, a title and one line per step, one hint line per tab. Do not add a sentence that explains what a command block already shows.

**Type.** The headline is the one large size, `clamp(2rem, 1.55rem + 1.6vw, 2.75rem)` at weight 700 with -0.02em tracking.

**Client card.** A `canvas` track of tabs (the selected tab is `solid`), one or two command blocks per tab, and the invite code below a hairline. On a narrow screen the tabs wrap onto a second row.

**Steps.** A numbered list of three steps on the canvas itself. Each number sits in a small `chip` circle, and a hairline joins them into one path.

**Rules.** The script and stylesheet come from `/join/assets/` on the same origin. No inline script, inline style, `style=` attribute, CDN, web font from another host or external image. Without JavaScript the page shows every client's command one below the other, and the tabs and Copy buttons stay hidden.

## Do's and Don'ts

### Do:
- **Do** put every colour through the tokens and set both the light and the dark value, in all three stylesheets.
- **Do** keep one card and one primary button per setup or sign-in page.
- **Do** check every change in light and dark, at laptop and phone width, and in an in-app browser.
- **Do** say in plain words what happens to a cookie, token or password, next to the field that takes it.

### Don't:
- **Don't** add JavaScript, images or any external asset to the setup, sign-in and finish pages. The CSP pins the inline stylesheet by hash.
- **Don't** add a gradient, a glow, a blur or a decorative shadow.
- **Don't** put `faint` text on `chip`.
- **Don't** draw anything over the viewer's remote screen.
- **Don't** raise a `z-index` to fix layering. Order the DOM, as the viewer's grid does.
- **Don't** use green, red or blue for anything other than success, error and focus.
- **Don't** add a looping or decorative animation.

---
name: flatsearch
description: Liquid glass over a soft field of colour. One glass surface per page carries the task.
colors:
  field: "#eef1f7"
  orb-sky: "#c9dbff"
  orb-peach: "#ffdcc9"
  orb-mint: "#cdeee0"
  orb-lilac: "#e0d4ff"
  glass: "rgba(255,255,255,.56)"
  glass-solid: "#ffffff"
  well: "rgba(22,24,38,.05)"
  chip: "rgba(255,255,255,.5)"
  glass-edge: "rgba(255,255,255,.7)"
  ink: "#15161a"
  ink-soft: "#3d3f47"
  ink-muted: "#585a63"
  hairline: "rgba(22,24,38,.1)"
  hairline-strong: "rgba(22,24,38,.2)"
  focus-blue: "#0a5fd8"
  alarm-brick: "#a3261c"
  go-green: "#22744a"
  night-field: "#090a0f"
  night-orb-blue: "#1b2f66"
  night-orb-plum: "#4a2440"
  night-orb-teal: "#0f3d3d"
  night-orb-violet: "#3a1f5c"
  night-glass: "rgba(24,26,36,.44)"
  night-glass-solid: "#16171d"
  night-well: "rgba(255,255,255,.06)"
  night-chip: "rgba(255,255,255,.07)"
  night-glass-edge: "rgba(255,255,255,.14)"
  night-ink: "#f3f3f6"
  night-ink-soft: "#c6c7d0"
  night-ink-muted: "#a9aab5"
  night-hairline: "rgba(255,255,255,.1)"
  night-hairline-strong: "rgba(255,255,255,.2)"
  night-focus-blue: "#8eb4ff"
  night-alarm: "#f1948a"
  night-go: "#6fc497"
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
  glass: "28px"
  glass-mobile: "24px"
  bar: "24px"
  control: "14px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "16px"
  lg: "20px"
  xl: "28px"
  card: "32px"
  page: "48px"
components:
  glass-card:
    backgroundColor: "{colors.glass}"
    rounded: "{rounded.glass}"
    padding: "32px"
    width: "26rem"
  button-primary:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.glass-solid}"
    rounded: "{rounded.pill}"
    padding: "10px 20px"
    height: "46px"
  button-quiet:
    backgroundColor: "{colors.chip}"
    textColor: "{colors.ink}"
    rounded: "{rounded.pill}"
    padding: "10px 20px"
    height: "46px"
  input:
    backgroundColor: "{colors.chip}"
    textColor: "{colors.ink}"
    rounded: "{rounded.control}"
    padding: "10px 14px"
  command-block:
    backgroundColor: "{colors.well}"
    textColor: "{colors.ink}"
    typography: "{typography.mono}"
    rounded: "{rounded.control}"
    padding: "10px 14px"
---

# Design System: flatsearch

## Overview

**Creative North Star: "Liquid Glass"**

Every page is one sheet of glass floating over a soft field of colour. The glass carries the task. The field behind it gives the glass something to blur, tint and bend. This is the Apple liquid-glass look, and it replaces the earlier flat "front desk" direction.

Three surfaces share the system:

- The join page, a React app in `worker/web/join/`.
- The setup, sign-in and finish pages, which run no JavaScript and carry all CSS in `STYLE` in `worker/pages/style.ts`. Their markup is in the Astro components in `worker/pages/`.
- The sign-in viewer in `vps/broker/assets/`.

All three use the same tokens, with a light and a dark value each, and follow `prefers-color-scheme`.

**Key Characteristics:**
- One glass surface per page: translucent fill, bright top edge, deep soft shadow, 28px corners.
- A field of four soft colour orbs behind it, drawn with CSS radial gradients.
- Capsule buttons. The primary button is solid ink, so its label never depends on what is behind the glass.
- Recessed wells for anything inside the glass: inputs, command blocks, the tab track.
- Colour for state only: green done, brick problem, blue focus. The orbs are the one decoration.

## The material

**Glass.** A translucent fill (`glass`), `backdrop-filter: blur(22px) saturate(1.8)`, a 1px bright edge (`glass-edge`) and a shadow with three parts: an inset top highlight where light catches the rim, a soft inset glow along the bottom, and a wide drop shadow. Dark glass is a dark tint with a faint bright edge, never a light tint, so text contrast holds.

**Refraction.** On the join page the card and the expiry chip also bend the field at their rim with a faint prism fringe. This is the `liquid-glass` module, ported to `worker/web/join/src/lib/liquid-glass.ts` and applied by `useLiquidGlass`. It works in Chromium only. Every other browser gets the frosted blur. Refraction never carries meaning, it is skipped on an element over 800px on a side, and the pages without JavaScript and the viewer bar do not use it.

**The No-Stacking Rule.** Never put a light translucent surface on another one. Inside glass, use a well (a faint dark tint in light mode, a faint light tint in dark mode) or a solid fill.

**The Solid-Ink Rule.** Text that must be read sits on the glass tint or on a solid fill, in `ink`, `ink-soft` or `ink-muted`. Each ink keeps at least 4.5:1 on the glass and on the brightest orb in light mode and the lightest orb in dark mode. Do not lighten an ink or brighten an orb without checking that again.

**Fallbacks.** Under `prefers-reduced-transparency: reduce`, under `prefers-contrast: more`, and where `backdrop-filter` is not supported, glass becomes its solid colour (`glass-solid`) with a strong hairline, and the blur is off.

## Colors

The palette is a cool neutral ink scale, four orb colours and three state colours, each defined for light and dark.

- **Field** and the four **orbs**: the page background. The orbs keep a flat core and fade out, so a glass rim has an edge to bend.
- **Glass**, **Glass Solid**, **Well**, **Chip**, **Glass Edge**: the surfaces described above. A chip is a small raised glass control, such as Copy or a quiet button.
- **Ink**, **Soft Ink**, **Muted Ink**: text, and the fill of the primary button and the selected tab.
- **Hairline**, **Strong Hairline**: dividers inside glass, and input borders.
- **Focus Blue**: the 2px focus outline, offset 2px, and the "signing in" dot in the viewer.
- **Go Green**: done, connected, recommended.
- **Alarm Brick**: errors and failures.

**The Two-Theme Rule.** Every colour exists as a light and a dark token. Never write a literal colour into a page body or a component.

## Typography

Instrument Sans for all text, self-hosted from flatsearch's own origin under the OFL (the owner chose it on 2026-12-09), with the system stack as fallback. Code uses the system monospace stack.

- **Wordmark** (600, 24px, -0.02em): "flatsearch" beside the logo.
- **Headline** (600, 17px, 1.35, -0.01em): the page's task.
- **Title** (600, 14px): section headings.
- **Body** (400, 14px, 1.5); labels 500; button text 500 at 15px.
- **Body Small** (400, 13px): lead text, notices, lists, hints.
- **Label** (600, 12px): the Recommended tag.
- **Mono** (400, 13px): commands and codes.

Tracking follows size: negative on the wordmark, the headline and the join page's display line, zero on body text. Inputs use 16px text so iOS does not zoom the page on focus.

## Layout

The setup, sign-in and finish pages centre one glass card at the top of the page, at most 26rem wide, with 32px padding and 48px page padding. Below 480px the page padding is 16px by 12px, the card padding 24px by 20px and the corner 24px. Content runs in one column on a 4px step. A second way to finish the task sits in a `<details>` disclosure below the main path, above a hairline.

**The One-Glass Rule.** Each of these pages is one glass card with one task and one primary button.

## Motion

- Press feedback is instant: a control scales to 0.97 on `:active` over 100ms.
- A glass card arrives once: it rises 10px and scales from 0.98 while it fades in, over 360ms. On the join page the card uses a critically damped spring (no bounce) and moves without fading, because fading an ancestor would switch the blur off until the fade ends.
- Tabs and Copy on the join page use beUI's springs. Nothing loops.
- Only transform and opacity animate. `prefers-reduced-motion` removes the movement and keeps a short fade.

## Components

### Buttons
Capsules, full width on the setup pages, at least 46px tall (44px touch targets everywhere else). **Primary:** solid ink with the inverse text colour and a short shadow, one per page. **Quiet:** a chip with a bright edge. Hover lowers opacity to 0.88, press scales to 0.97, focus shows the blue outline.

### Inputs
A chip-coloured field with a strong hairline, 14px corners, a faint inset shadow and 16px text. The label sits above at weight 500 with an optional 13px hint. The file picker's button is a small solid capsule.

### Notice
A brick message box with a brick border and wash, 14px corners, above the form it refers to.

### Result state
An 8px dot (green or brick) beside the headline, then one sentence.

### Command block
A well with a hairline, 14px corners (16px on the join page), mono text, wrapping lines and `user-select: all`. On the join page each block has a Copy chip.

### Recommended tag
A green pill on its wash, 12px at weight 600.

## The sign-in viewer

The viewer at `flatsearch-login.alwinpaul.me` draws a remote browser with noVNC. Its files are in `vps/broker/assets/`, and its CSP allows scripts and styles from the same host only.

The page is a grid with three rows: the bar, an optional notice, and the remote screen. The bar is a floating glass capsule, 48px tall with an 8px margin, over a strip of the colour field. It holds the wordmark, a recessed track with one pill per site and a state dot (hollow not started, blue signing in or saving, green connected, brick failed, dashed skipped), and the actions "I'm signed in", Skip, Paste, Keyboard and Done or Cancel as chips. The selected site is a raised chip.

**The Clear-Canvas Rule.** Glass goes on the bar only. The bar sits in its own row and never overlaps the remote screen, and its shadow stays inside its margin. The screen has a flat solid background. Nothing is drawn over the canvas while a person signs in.

Below 640px the bar wraps into two rows: the logo and the site track, which scrolls sideways, then the actions at equal widths. Waiting, saving and ended states cover the screen row with a blurred veil and one glass card. The busy and invalid-link pages are that card on the colour field.

## The join page

The join page at `/join/<code>` is a React app built with Tailwind and three beUI components: Card, Tabs and Copy Button. Its tokens are in `worker/web/join/src/index.css`.

**Layout.** Mobile-first, at most 1200px wide. A header row holds the wordmark and the invite expiry as a glass chip. Below 1024px everything is one column: headline and lead, the client card, then the steps. From 1024px a grid puts the headline and the steps in a 5fr column and the card in a 7fr column. Padding and gaps are `clamp()` values.

**Copy.** The page says only what a person needs to act. One headline, one lead sentence, a title and one line per step, one hint line per tab. Do not add a sentence that explains what a command block already shows.

**Type.** The headline is the one large size, `clamp(2rem, 1.55rem + 1.6vw, 2.75rem)` at weight 600 with -0.02em tracking.

**Client card.** The one glass surface, with refraction where supported. It holds a recessed pill track of tabs (the selected pill is solid ink), one or two command blocks per tab, and the invite code below a hairline. On a narrow screen the tab row scrolls sideways.

**Steps.** A numbered list of three steps on the field itself. Each number sits in a small chip, and a hairline joins them into one path.

**Rules.** The script and stylesheet come from `/join/assets/` on the same origin. No inline script, inline style attribute in the markup, CDN, web font or external image. Without JavaScript a `<noscript>` block lists every command as plain text.

## Do's and Don'ts

### Do:
- **Do** put every colour through the tokens and set both the light and the dark value.
- **Do** keep one glass surface and one primary button per setup or sign-in page.
- **Do** keep the solid fallback working: check a change with reduced transparency on.
- **Do** check every change in light and dark, at laptop and phone width, and in an in-app browser.
- **Do** say in plain words what happens to a cookie, token or password, next to the field that takes it.

### Don't:
- **Don't** add JavaScript, web fonts, images or any external asset to the setup, sign-in and finish pages. Their glass is CSS only, and the CSP pins the inline stylesheet by hash.
- **Don't** stack one light translucent surface on another, or put body text on a surface whose backdrop you have not checked.
- **Don't** make refraction carry meaning, and don't apply it to an element over 800px on a side.
- **Don't** draw glass, blur or shadow over the viewer's remote screen.
- **Don't** raise a `z-index` to fix layering. Order the DOM, as the viewer's grid does.
- **Don't** use green, brick or blue for anything other than success, error and focus.
- **Don't** add a looping or decorative animation.

export const STYLE = `
@font-face{font-family:"Instrument Sans";font-style:normal;font-display:swap;font-weight:400 700;src:url(/join/fonts/instrument-sans-latin-wght-normal.woff2) format("woff2");unicode-range:U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD}
@font-face{font-family:"Instrument Sans";font-style:normal;font-display:swap;font-weight:400 700;src:url(/join/fonts/instrument-sans-latin-ext-wght-normal.woff2) format("woff2");unicode-range:U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF}
:root{color-scheme:light dark;--bg:#f5f5f4;--card:rgba(255,255,255,.6);--solid-card:#fff;--field:rgba(255,255,255,.62);--well:rgba(22,24,38,.05);--fg:#15161a;--soft:#3d3f47;--muted:#585a63;--line:rgba(22,24,38,.1);--line-strong:rgba(22,24,38,.2);--edge:rgba(255,255,255,.75);--accent:#0a5fd8;--solid:#15161a;--solid-fg:#fff;--bad:#a3261c;--bad-bg:rgba(163,38,28,.08);--good:#1f6b44;--good-bg:rgba(34,116,74,.12);--shadow:inset 0 1px 0 rgba(255,255,255,.95),inset 0 -14px 26px -18px rgba(255,255,255,.7),0 1px 2px rgba(22,24,38,.05),0 22px 54px -20px rgba(22,24,38,.24);--lift:inset 0 1px 0 rgba(255,255,255,.9),0 1px 2px rgba(22,24,38,.06),0 6px 16px -8px rgba(22,24,38,.18);--press:0 1px 2px rgba(0,0,0,.18),0 8px 18px -10px rgba(0,0,0,.45)}
@media (prefers-color-scheme:dark){:root{--bg:#121212;--card:rgba(24,26,36,.5);--solid-card:#16171d;--field:rgba(255,255,255,.07);--well:rgba(255,255,255,.06);--fg:#f3f3f6;--soft:#c6c7d0;--muted:#a9aab5;--line:rgba(255,255,255,.1);--line-strong:rgba(255,255,255,.2);--edge:rgba(255,255,255,.14);--accent:#8eb4ff;--solid:#f3f3f6;--solid-fg:#111218;--bad:#f4a39a;--bad-bg:rgba(241,148,138,.12);--good:#7fd0a5;--good-bg:rgba(111,196,151,.14);--shadow:inset 0 1px 0 rgba(255,255,255,.22),inset 0 -14px 26px -18px rgba(255,255,255,.1),0 26px 60px -22px rgba(0,0,0,.7);--lift:inset 0 1px 0 rgba(255,255,255,.18),0 6px 16px -8px rgba(0,0,0,.6);--press:0 8px 18px -10px rgba(0,0,0,.7)}}
@media (prefers-reduced-transparency:reduce),(prefers-contrast:more){:root{--card:var(--solid-card);--field:var(--solid-card);--edge:var(--line-strong)}}
@supports not ((backdrop-filter:blur(1px)) or (-webkit-backdrop-filter:blur(1px))){:root{--card:var(--solid-card);--field:var(--solid-card);--edge:var(--line-strong)}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;min-height:100vh;min-height:100dvh;display:flex;align-items:flex-start;justify-content:center;padding:48px 16px;background-color:var(--bg);color:var(--fg);font:400 14px/1.5 "Instrument Sans",ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{width:100%;max-width:26rem;background:var(--card);border:1px solid var(--edge);border-radius:28px;box-shadow:var(--shadow);-webkit-backdrop-filter:blur(22px) saturate(1.8);backdrop-filter:blur(22px) saturate(1.8);padding:32px;animation:arrive .36s cubic-bezier(.2,.8,.2,1) both}
@keyframes arrive{from{opacity:0;transform:translateY(10px) scale(.98)}to{opacity:1;transform:none}}
@keyframes appear{from{opacity:0}to{opacity:1}}
.top{display:flex;align-items:center;gap:12px;margin-bottom:28px;color:var(--fg)}
.top svg{flex:none;width:30px;height:30px}
.top b{font-size:24px;line-height:1;font-weight:600;letter-spacing:-.02em}
h1{margin:0 0 16px;font-size:17px;line-height:1.35;font-weight:600;letter-spacing:-.01em;color:var(--fg)}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13px}
a{color:var(--fg);text-underline-offset:2px}
label{display:block;margin:0 0 8px;font-weight:500;color:var(--fg);font-size:14px}
label .hint{display:block;margin-top:4px;font-weight:400;font-size:13px;color:var(--muted)}
input{display:block;width:100%;min-height:44px;padding:10px 14px;border:1px solid var(--line-strong);border-radius:14px;background:var(--field);box-shadow:inset 0 1px 2px rgba(22,24,38,.06);color:var(--fg);font:400 16px/1.4 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;cursor:pointer;transition:border-color .15s ease}
input:hover{border-color:var(--muted)}
input[type=text],input[type=email],input[type=password]{cursor:text}
input[type=file]{font-size:13px}
.field{margin:0 0 16px}
.lead{margin:0 0 20px;color:var(--soft);font-size:13px;overflow-wrap:anywhere}
input::file-selector-button{margin-right:12px;padding:6px 14px;border:1px solid var(--line);border-radius:999px;background:var(--solid-card);color:var(--fg);font:500 13px/1.4 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;cursor:pointer}
button{display:flex;align-items:center;justify-content:center;width:100%;min-height:46px;margin-top:16px;padding:10px 20px;border-radius:999px;border:1px solid transparent;background:var(--solid);box-shadow:var(--press);color:var(--solid-fg);font:500 15px/1.4 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;cursor:pointer;transition:transform .1s ease-out,opacity .15s ease}
button:hover{opacity:.88}
button:active,a.quiet:active{transform:scale(.97)}
button.quiet,a.quiet{margin-top:12px;border-color:var(--edge);background:var(--field);box-shadow:var(--lift);color:var(--fg)}
a.quiet{display:flex;align-items:center;justify-content:center;min-height:46px;margin-top:12px;padding:10px 20px;border:1px solid var(--edge);border-radius:999px;font-weight:500;font-size:15px;text-decoration:none;transition:transform .1s ease-out,opacity .15s ease}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.notice{margin:0 0 20px;padding:12px 16px;border-radius:14px;border:1px solid var(--bad);background:var(--bad-bg);color:var(--bad);font-size:13px;font-weight:500;overflow-wrap:anywhere}
.state{display:flex;align-items:center;gap:12px;margin:0 0 8px}
.state h1{margin:0;color:var(--fg)}
.dot{flex:none;width:8px;height:8px;border-radius:50%;background:var(--good)}
.dot.bad{background:var(--bad)}
.state+p{margin:0;color:var(--soft);font-size:13px}
.invited{display:flex;align-items:center;gap:12px;color:var(--soft);font-size:13px}
h2{margin:24px 0 8px;font-size:14px;line-height:1.4;font-weight:600;color:var(--fg)}
.how{margin:0 0 8px;color:var(--soft);font-size:13px}
pre{margin:0;padding:10px 14px;border:1px solid var(--line);border-radius:14px;background:var(--well);color:var(--fg);white-space:pre-wrap;overflow-wrap:anywhere;-webkit-user-select:all;user-select:all}
.tag{display:inline-block;margin:0 0 12px;padding:2px 12px;border-radius:999px;background:var(--good-bg);color:var(--good);font-size:12px;line-height:1.6;font-weight:600}
.tag+h2{margin-top:0}
.gives{margin:0 0 16px;padding:0 0 0 20px;color:var(--soft);font-size:13px}
.gives li{margin:0 0 4px}
.alt{margin-top:28px;padding-top:20px;border-top:1px solid var(--line)}
.or{margin:28px 0 0;padding-top:20px;border-top:1px solid var(--line);font-size:13px;color:var(--muted)}
.or+h2{margin-top:8px}
.alt summary{font-size:14px;font-weight:600;color:var(--fg);cursor:pointer;border-radius:8px}
.alt summary span{display:block;margin:2px 0 0 18px;font-weight:400;font-size:13px;color:var(--muted)}
.alt[open] summary{margin-bottom:16px}
.skip{margin-top:20px}
@media (max-width:480px){body{padding:16px 12px}main{padding:24px 20px;border-radius:24px}}
@media (prefers-reduced-transparency:reduce),(prefers-contrast:more){main{-webkit-backdrop-filter:none;backdrop-filter:none}}
@media (prefers-reduced-motion:reduce){*{transition:none}main{animation:appear .2s ease both}button:active,a.quiet:active{transform:none}}
`;

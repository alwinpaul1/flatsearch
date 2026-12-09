import { TOKENS } from "./tokens";

export const STYLE = `
@font-face{font-family:"Instrument Sans";font-style:normal;font-display:swap;font-weight:400 700;src:url(/join/fonts/instrument-sans-latin-wght-normal.woff2) format("woff2");unicode-range:U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD}
@font-face{font-family:"Instrument Sans";font-style:normal;font-display:swap;font-weight:400 700;src:url(/join/fonts/instrument-sans-latin-ext-wght-normal.woff2) format("woff2");unicode-range:U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF}
${TOKENS}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;min-height:100vh;min-height:100dvh;display:flex;align-items:flex-start;justify-content:center;padding:48px 16px;background-color:var(--canvas);color:var(--ink);font:400 14px/1.5 "Instrument Sans",ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{width:100%;max-width:26rem;background:var(--surface);border:1px solid var(--line);border-radius:16px;padding:32px;animation:arrive .3s cubic-bezier(.23,1,.32,1) both}
@keyframes arrive{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
@keyframes appear{from{opacity:0}to{opacity:1}}
.top{display:flex;align-items:center;gap:12px;margin-bottom:28px;color:var(--ink)}
.top svg{flex:none;width:30px;height:30px}
.top b{font-size:24px;line-height:1;font-weight:600;letter-spacing:-.02em}
h1{margin:0 0 16px;font-size:17px;line-height:1.35;font-weight:600;letter-spacing:-.01em;color:var(--ink)}
a{color:var(--ink);text-underline-offset:2px}
label{display:block;margin:0 0 8px;font-weight:500;color:var(--ink);font-size:14px}
label .hint{display:block;margin-top:4px;font-weight:400;font-size:13px;color:var(--body)}
input{display:block;width:100%;min-height:44px;padding:10px 14px;border:1px solid var(--line-strong);border-radius:10px;background:var(--canvas);color:var(--ink);font:400 16px/1.4 "Instrument Sans",ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;cursor:pointer;transition:border-color .15s ease}
input:hover{border-color:var(--dot)}
input[type=text],input[type=email],input[type=password]{cursor:text}
input[type=file]{font-size:13px}
.field{margin:0 0 16px}
.lead{margin:0 0 20px;color:var(--body);font-size:13px;overflow-wrap:anywhere}
input::file-selector-button{margin-right:12px;padding:6px 14px;border:1px solid var(--line);border-radius:999px;background:var(--chip);color:var(--ink);font:500 13px/1.4 "Instrument Sans",ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;cursor:pointer}
button{display:flex;align-items:center;justify-content:center;width:100%;min-height:46px;margin-top:16px;padding:10px 20px;border-radius:999px;border:1px solid transparent;background:var(--solid);color:var(--solid-fg);font:600 15px/1.4 "Instrument Sans",ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;cursor:pointer;transition:transform .15s cubic-bezier(.23,1,.32,1),background-color .15s ease,border-color .15s ease}
button:hover{background:var(--solid-hover)}
button:active,a.quiet:active,a.solid:active{transform:scale(.97)}
button.quiet,a.quiet{margin-top:12px;border-color:var(--line);background:var(--raised);color:var(--ink)}
button.quiet:hover,a.quiet:hover{border-color:var(--line-strong);background:var(--chip)}
a.quiet{display:flex;align-items:center;justify-content:center;min-height:46px;padding:10px 20px;border:1px solid var(--line);border-radius:999px;font-weight:600;font-size:15px;text-decoration:none;transition:transform .15s cubic-bezier(.23,1,.32,1),background-color .15s ease,border-color .15s ease}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.notice{margin:0 0 20px;padding:12px 16px;border-radius:10px;border:1px solid var(--bad-line);background:var(--bad-bg);color:var(--bad);font-size:13px;font-weight:500;overflow-wrap:anywhere}
.state{display:flex;align-items:center;gap:12px;margin:0 0 8px}
.state h1{margin:0;color:var(--ink)}
.dot{flex:none;width:8px;height:8px;border-radius:50%;background:var(--good)}
.dot.bad{background:var(--bad)}
.state+p{margin:0;color:var(--body);font-size:13px}
a.solid{display:flex;align-items:center;justify-content:center;min-height:46px;margin-top:16px;padding:10px 20px;border:1px solid transparent;border-radius:999px;background:var(--solid);color:var(--solid-fg);font-weight:600;font-size:15px;text-align:center;text-decoration:none;transition:transform .15s cubic-bezier(.23,1,.32,1),background-color .15s ease}
a.solid:hover{background:var(--solid-hover)}
.head{margin:0 0 20px}
.head h1{margin:0 0 2px}
.head p{margin:0;color:var(--body);font-size:13px;overflow-wrap:anywhere}
.head b{font-weight:600;color:var(--ink-soft)}
.steps{display:flex;flex-wrap:wrap;gap:4px 0;margin:0 0 20px;padding:0;list-style:none;font-size:12px;line-height:1.5;font-weight:500;color:var(--faint)}
.steps li{display:flex;align-items:center}
.steps li+li::before{content:"";width:12px;height:1px;margin:0 8px;background:var(--line-strong)}
.steps [aria-current]{font-weight:600;color:var(--ink)}
.steps .past{color:var(--good)}
form>.tag{margin-bottom:14px}
.after{margin:24px 0 0;padding-top:16px;border-top:1px solid var(--line);color:var(--body);font-size:13px}
h2{margin:24px 0 8px;font-size:14px;line-height:1.4;font-weight:600;color:var(--ink)}
.tag{display:inline-block;margin:0 0 12px;padding:2px 10px;border:1px solid var(--good-line);border-radius:6px;background:var(--good-bg);color:var(--good);font-size:12px;line-height:1.6;font-weight:600}
.tag+h2{margin-top:0}
.gives{margin:0 0 16px;padding:0 0 0 20px;color:var(--body);font-size:13px}
.gives li{margin:0 0 4px}
.gives li::marker{color:var(--dot)}
.alt{margin-top:28px;padding-top:20px;border-top:1px solid var(--line)}
.or{margin:28px 0 0;padding-top:20px;border-top:1px solid var(--line);font-size:13px;color:var(--body)}
.or+h2{margin-top:8px}
.alt summary{font-size:14px;font-weight:600;color:var(--ink);cursor:pointer;border-radius:8px}
.alt summary span{display:block;margin:2px 0 0 18px;font-weight:400;font-size:13px;color:var(--body)}
.alt[open] summary{margin-bottom:16px}
.skip{margin-top:20px}
@media (max-width:480px){body{padding:16px 12px}main{padding:24px 20px}}
@media (prefers-reduced-motion:reduce){*{transition:none}main{animation:appear .2s ease both}button:active,a.quiet:active,a.solid:active{transform:none}}
`;

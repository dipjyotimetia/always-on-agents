/**
 * The control UI: one self-contained page (no build step, no CDN), served with a
 * per-response CSP nonce. All data is rendered with textContent, never innerHTML.
 */
export function renderDashboardPage(opts: { nonce: string; agentName?: string } = { nonce: "" }): string {
  const nonce = opts.nonce.replace(/[^A-Za-z0-9+/=]/g, "");
  const title = (opts.agentName ?? "always-on").replace(/[<>&"]/g, "");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="dark light">
<meta name="theme-color" content="#121415" media="(prefers-color-scheme: dark)">
<meta name="theme-color" content="#f6f6f3" media="(prefers-color-scheme: light)">
<title>${title} · Control</title>
<style nonce="${nonce}">${STYLES}</style>
</head>
<body>
<div class="shell" id="app" hidden>
  <aside class="rail" aria-label="Main">
    <div class="brand"><span class="mark" aria-hidden="true"></span><span><b id="agentName">${title}</b><small>control</small></span></div>
    <nav class="nav" id="nav"></nav>
    <div class="rail-foot">
      <div class="who" id="who"></div>
      <button class="ghost small" id="signOut" type="button">Sign out</button>
    </div>
  </aside>
  <main class="workspace">
    <header class="topbar">
      <div class="crumbs"><h1 id="viewTitle">Overview</h1><p id="viewSub" class="muted"></p></div>
      <div class="top-actions">
        <span class="status" id="streamStatus" title="Live feed">connecting</span>
        <span class="status" id="runtimeStatus">…</span>
        <button class="btn" id="stopToggle" type="button">Pause agent</button>
        <button class="ghost small mobile-only" id="signOutTop" type="button">Sign out</button>
      </div>
    </header>
    <section id="view" class="view"></section>
  </main>
</div>

<div class="gate" id="gate" hidden>
  <form class="gate-card" id="gateForm">
    <span class="mark big" aria-hidden="true"></span>
    <h1>${title}</h1>
    <p class="muted" id="gateHint">Enter the operator secret (APPROVAL_SECRET) to open the control panel.</p>
    <label class="field"><span>Operator secret</span>
      <input id="secret" type="password" autocomplete="current-password" required spellcheck="false"></label>
    <button class="btn primary" type="submit">Unlock</button>
    <p class="muted small" id="gateTailscale" hidden>Tailscale sign-in is enabled. Open this page through your tailnet address as a listed user to skip the secret.</p>
  </form>
</div>
<div class="toast" id="toast" role="status" aria-live="polite" hidden></div>
<script nonce="${nonce}">${SCRIPT}</script>
</body>
</html>`;
}

const STYLES = `
:root{color-scheme:dark;--bg:#121415;--rail:#17191a;--panel:#1b1e1f;--panel2:#202425;--inset:#141617;--line:#2c3132;--line2:#3a4041;
--ink:#f1f1ed;--muted:#9aa4a2;--soft:#c9cecc;--accent:#ddf69b;--accent-ink:#1b2410;--ok:#9cddb7;--warn:#ffce85;--danger:#ffa4a0;--info:#a9c8ff;
--mono:ui-monospace,"SFMono-Regular",Menlo,Consolas,"Liberation Mono",monospace;--sans:"Inter",-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;--r:12px}
@media (prefers-color-scheme:light){:root{color-scheme:light;--bg:#f6f6f3;--rail:#efefea;--panel:#fff;--panel2:#f7f7f4;--inset:#f3f3ef;--line:#e1e2dc;--line2:#cfd1ca;
--ink:#1b1d1c;--muted:#626b69;--soft:#3d4442;--accent:#4f6b12;--accent-ink:#fff;--ok:#1f7a4a;--warn:#9a5b00;--danger:#b3261e;--info:#2a5bb8}}
*{box-sizing:border-box}html,body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 var(--sans);-webkit-font-smoothing:antialiased}
[hidden]{display:none!important}button,input,textarea,select{font:inherit;color:inherit}:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
a{color:var(--accent)}code,pre,.mono{font-family:var(--mono)}.muted{color:var(--muted)}.small{font-size:12px}
.shell{display:grid;grid-template-columns:232px minmax(0,1fr);min-height:100vh}
.rail{background:var(--rail);border-right:1px solid var(--line);padding:22px 14px;display:flex;flex-direction:column;gap:18px;position:sticky;top:0;height:100vh}
.brand{display:flex;gap:11px;align-items:center;padding:0 8px}.brand b{display:block;font-size:15px;letter-spacing:-.02em;max-width:150px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.brand small{color:var(--muted);font-size:12px}
.mark{position:relative;display:inline-block;width:30px;height:30px;border-radius:9px;background:linear-gradient(135deg,#2b3a22,#1c241a);border:1px solid #4f6340;flex:none}
.mark::before,.mark::after{content:"";position:absolute;inset:9px;border:1.5px solid var(--accent);border-radius:3px;transform:rotate(45deg)}.mark::before{translate:-3px 0}.mark::after{translate:3px 0}
.mark.big{width:44px;height:44px}.mark.big::before,.mark.big::after{inset:14px}
.nav{display:grid;gap:2px;overflow:auto}.nav a{display:flex;align-items:center;gap:10px;padding:8px 10px;border-radius:8px;color:var(--muted);text-decoration:none;font-weight:550;border:1px solid transparent}
.nav a:hover{color:var(--ink);background:var(--panel)}.nav a[aria-current=page]{color:var(--ink);background:var(--panel2);border-color:var(--line)}
.nav .ico{width:18px;text-align:center;font:15px/1 var(--mono);color:var(--muted)}.nav a[aria-current=page] .ico{color:var(--accent)}
.nav .badge{margin-left:auto}.rail-foot{margin-top:auto;display:grid;gap:8px;padding:0 8px}.who{font-size:12px;color:var(--muted);overflow-wrap:anywhere}
.workspace{min-width:0;padding:0 32px 60px;max-width:1500px;width:100%}
.topbar{display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between;padding:22px 0 18px;border-bottom:1px solid var(--line);margin-bottom:20px}
.topbar h1{margin:0;font-size:26px;letter-spacing:-.035em;line-height:1.15}.topbar p{margin:4px 0 0}
.top-actions{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.status{display:inline-flex;gap:7px;align-items:center;padding:4px 10px;border-radius:99px;border:1px solid var(--line);font-size:12px;font-weight:600;color:var(--soft);white-space:nowrap}
.status::before{content:"";width:7px;height:7px;border-radius:50%;background:currentColor}.status.ok{color:var(--ok)}.status.warn{color:var(--warn)}.status.bad{color:var(--danger)}
.status.pulse::before{animation:pulse 1.6s infinite}@keyframes pulse{50%{opacity:.25}}
.btn{display:inline-flex;gap:6px;align-items:center;justify-content:center;padding:7px 13px;border-radius:8px;border:1px solid var(--line2);background:var(--panel2);font-weight:600;cursor:pointer;white-space:nowrap}
.btn:hover{border-color:var(--muted)}.btn:disabled{opacity:.5;cursor:not-allowed}.btn.primary{background:var(--accent);color:var(--accent-ink);border-color:transparent}
.btn.ok{color:var(--ok)}.btn.bad{color:var(--danger)}.btn.warn{color:var(--warn)}.ghost{background:none;border:1px solid var(--line);border-radius:8px;padding:5px 10px;cursor:pointer;color:var(--muted)}
.small.ghost{padding:4px 9px}
.grid{display:grid;gap:16px}.cols-2{grid-template-columns:minmax(0,1.6fr) minmax(300px,1fr)}.cols-even{grid-template-columns:repeat(2,minmax(0,1fr))}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;margin-bottom:16px}
.stat{background:var(--panel);border:1px solid var(--line);border-radius:var(--r);padding:14px 16px}.stat span{display:block;color:var(--muted);font-size:12px;font-weight:550}
.stat b{display:block;font:600 26px/1.3 var(--mono);letter-spacing:-.05em;margin-top:4px}.stat small{color:var(--muted);font-size:12px}.stat.attn{border-color:#6a5a3b}.stat.attn b{color:var(--warn)}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:var(--r);min-width:0}
.panel>header{display:flex;gap:10px;align-items:center;justify-content:space-between;padding:14px 16px;border-bottom:1px solid var(--line)}
.panel>header h2{margin:0;font-size:14px;letter-spacing:-.01em}.panel .body{padding:14px 16px}.panel .body.flush{padding:0}
.badge{display:inline-block;padding:1px 8px;border-radius:99px;font:12px/1.6 var(--mono);border:1px solid var(--line2);color:var(--soft)}
.badge.ok{color:var(--ok);border-color:color-mix(in srgb,var(--ok) 40%,transparent)}.badge.warn{color:var(--warn);border-color:color-mix(in srgb,var(--warn) 40%,transparent)}
.badge.bad{color:var(--danger);border-color:color-mix(in srgb,var(--danger) 40%,transparent)}.badge.info{color:var(--info);border-color:color-mix(in srgb,var(--info) 40%,transparent)}
table{width:100%;border-collapse:collapse;font-size:13px}th,td{text-align:left;padding:9px 12px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--muted);font-weight:600;font-size:12px;position:sticky;top:0;background:var(--panel)}tr:last-child td{border-bottom:none}.table-wrap{overflow:auto;max-height:70vh}
td.num,th.num{text-align:right;font-family:var(--mono)}.nowrap{white-space:nowrap}.wrap{overflow-wrap:anywhere}
pre{margin:0;max-height:360px;overflow:auto;padding:10px 12px;background:var(--inset);border:1px solid var(--line);border-radius:8px;white-space:pre-wrap;overflow-wrap:anywhere;font-size:12.5px;line-height:1.5}
.empty{padding:28px 16px;text-align:center;color:var(--muted)}
.feed{display:grid;max-height:68vh;overflow:auto}.feed-item{display:grid;grid-template-columns:64px 14px minmax(0,1fr);gap:8px;padding:7px 14px;border-bottom:1px solid var(--line);font-size:13px}
.feed-item time{color:var(--muted);font:12px/1.6 var(--mono)}.feed-item .dot{width:8px;height:8px;border-radius:50%;margin-top:6px;background:var(--line2)}
.feed-item.tool .dot{background:var(--info)}.feed-item.text .dot{background:var(--accent)}.feed-item.end .dot{background:var(--ok)}.feed-item.err .dot{background:var(--danger)}.feed-item.start .dot{background:var(--warn)}
.feed-item .line{min-width:0}.feed-item .meta{color:var(--muted);font-size:12px}.feed-item .txt{white-space:pre-wrap;overflow-wrap:anywhere}.feed-item.sub{padding-left:34px}
.feed-item details summary{cursor:pointer}.feed-item pre{margin-top:6px;max-height:200px}
.runs{display:grid;gap:10px}.run{border:1px solid var(--line);background:var(--inset);border-radius:10px;padding:12px 14px;display:grid;gap:6px}
.run .row1{display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap}.run .key{font-weight:650;overflow-wrap:anywhere}
.run .now{font:12.5px var(--mono);color:var(--info)}.run .facts{display:flex;gap:14px;flex-wrap:wrap;color:var(--muted);font-size:12px}
.approval{border:1px solid var(--line);background:var(--inset);border-radius:10px;padding:12px 14px;display:grid;gap:8px}.approval+.approval{margin-top:10px}
.approval .row1{display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap}.approval .tool{font:600 13.5px var(--mono)}
.actions{display:flex;gap:8px;flex-wrap:wrap}
.split{display:grid;grid-template-columns:320px minmax(0,1fr);gap:16px;min-height:70vh}.list{display:grid;align-content:start;max-height:78vh;overflow:auto}
.list button{all:unset;display:grid;gap:3px;padding:10px 14px;border-bottom:1px solid var(--line);cursor:pointer}.list button:hover{background:var(--panel2)}
.list button[aria-current=true]{background:var(--panel2);box-shadow:inset 3px 0 0 var(--accent)}.list .k{font-weight:600;overflow-wrap:anywhere;font-size:13px}.list .s{color:var(--muted);font-size:12px;display:flex;gap:8px;flex-wrap:wrap}
.chat{display:flex;flex-direction:column;min-height:70vh}.msgs{flex:1;overflow:auto;padding:16px;display:grid;gap:12px;align-content:start;max-height:62vh}
.msg{max-width:min(760px,92%);padding:10px 13px;border-radius:12px;border:1px solid var(--line);background:var(--inset);white-space:pre-wrap;overflow-wrap:anywhere}
.msg.user{justify-self:end;background:color-mix(in srgb,var(--accent) 10%,var(--panel));border-color:color-mix(in srgb,var(--accent) 30%,var(--line))}
.msg.assistant{justify-self:start}.msg.tool{justify-self:start;background:none;font-size:12.5px;padding:0;border:none;max-width:100%}
.msg .who{display:block;font-size:11px;color:var(--muted);font-weight:650;text-transform:uppercase;letter-spacing:.05em;margin-bottom:4px}
.msg details{margin-top:6px}.msg summary{cursor:pointer;font:12.5px var(--mono);color:var(--info)}
.composer{display:flex;gap:8px;padding:12px;border-top:1px solid var(--line)}.composer textarea{flex:1;resize:vertical;min-height:44px;max-height:240px;padding:10px 12px;border-radius:10px;border:1px solid var(--line2);background:var(--inset)}
.field{display:grid;gap:6px;font-size:13px;font-weight:600}select{padding:5px 9px;border-radius:8px;border:1px solid var(--line2);background:var(--inset)}
.field input,.field select{padding:9px 11px;border-radius:8px;border:1px solid var(--line2);background:var(--inset)}
.bars{display:flex;align-items:flex-end;gap:6px;height:150px;padding:10px 0 0}.bar{flex:1;display:flex;flex-direction:column;align-items:center;gap:4px;min-width:0;height:100%;justify-content:flex-end}
.bar i{display:block;width:100%;max-width:38px;border-radius:5px 5px 2px 2px;background:var(--accent);min-height:2px;opacity:.85}.bar:hover i{opacity:1}.bar small{font:10.5px var(--mono);color:var(--muted)}
.kv{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:6px 14px;font-size:13px}.kv dt{color:var(--muted)}.kv dd{margin:0;overflow-wrap:anywhere}
.tabs{display:flex;gap:6px;flex-wrap:wrap}.tabs button{padding:5px 11px;border-radius:99px;border:1px solid var(--line);background:none;cursor:pointer;color:var(--muted);font-weight:600;font-size:12.5px}
.tabs button[aria-pressed=true]{color:var(--ink);background:var(--panel2);border-color:var(--line2)}
.gate{min-height:100vh;display:grid;place-items:center;padding:20px}.gate-card{width:min(420px,100%);display:grid;gap:14px;background:var(--panel);border:1px solid var(--line);border-radius:16px;padding:28px}
.gate-card h1{margin:0;font-size:22px;letter-spacing:-.03em}.gate-card p{margin:0}
.toast{position:fixed;right:18px;bottom:18px;z-index:9;max-width:min(420px,90vw);padding:11px 14px;border-radius:10px;background:var(--panel2);border:1px solid var(--line2);box-shadow:0 10px 30px #0006}
.mobile-only{display:none}
.toast.bad{border-color:var(--danger);color:var(--danger)}
.chips{display:flex;gap:6px;flex-wrap:wrap}.card{border:1px solid var(--line);border-radius:10px;padding:12px 14px;background:var(--inset);display:grid;gap:6px}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:12px}
@media (max-width:1100px){.cols-2,.cols-even{grid-template-columns:minmax(0,1fr)}.split{grid-template-columns:minmax(0,1fr)}.list{max-height:36vh}}
@media (max-width:760px){.shell{grid-template-columns:minmax(0,1fr)}.rail{position:sticky;top:0;z-index:5;height:auto;flex-direction:row;align-items:center;padding:10px 12px;gap:10px;overflow:auto}
.brand small,.rail-foot{display:none}.mobile-only{display:inline-flex}.nav{display:flex;gap:4px;mask-image:linear-gradient(90deg,#000 85%,transparent)}
.topbar{padding:12px 0 10px}.topbar .crumbs p{display:none}.chat .msgs{max-height:55vh}.nav a{padding:6px 9px;white-space:nowrap}.nav .lbl{display:none}.workspace{padding:0 14px 80px}.topbar h1{font-size:21px}
.feed-item{grid-template-columns:54px 14px minmax(0,1fr)}}
`;

const SCRIPT = String.raw`
'use strict';
const $ = (sel, root = document) => root.querySelector(sel);
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  if (attrs) for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'text') el.textContent = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid === undefined || kid === null || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}
const VIEWS = [
  ['overview', 'Overview', '◎', 'What the agent is doing right now'],
  ['live', 'Live runs', '▶', 'Every model turn and tool call as it happens'],
  ['sessions', 'Conversations', '☰', 'Talk to the agent and read past sessions'],
  ['approvals', 'Approvals', '✓', 'Actions waiting for your decision'],
  ['schedules', 'Schedules', '◷', 'Routines and timers'],
  ['agents', 'Agents & skills', '⚙', 'Custom agents and the skills they can load'],
  ['memory', 'Memory', '❖', 'What the agent remembers'],
  ['usage', 'Usage', '$', 'Tokens and estimated spend'],
  ['policy', 'Policy', '⛨', 'What tools may do without asking'],
  ['secrets', 'Secrets', '⚿', 'Secrets the agent may use, and every use'],
  ['logs', 'Logs', '≡', 'Inbox events and outbound messages'],
];
const state = {
  secret: sessionStorage.getItem('aoa_secret') || '', operator: null, view: 'overview',
  dash: null, feed: [], active: new Map(), lastSeq: 0, epoch: "", session: null, memoryPath: null,
  eventFilter: '', usageDays: 14, fundKey: '', streamAbort: null, refreshTimer: null, pending: 0,
};
function headers(extra) {
  const out = Object.assign({ 'x-aoa-csrf': '1' }, extra || {});
  if (state.secret) out['x-approval-secret'] = state.secret;
  return out;
}
async function api(path, opts) {
  const init = Object.assign({ cache: 'no-store' }, opts || {});
  init.headers = headers(init.body ? { 'content-type': 'application/json' } : {});
  const res = await fetch(path, init);
  let body = null;
  try { body = await res.json(); } catch { body = null; }
  if (res.status === 401) { showGate(); throw new Error('Sign in required'); }
  if (!res.ok) throw new Error((body && body.error) || ('HTTP ' + res.status));
  return body;
}
const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body || {}) });
let toastTimer;
function toast(msg, bad) {
  const t = $('#toast'); t.textContent = msg; t.className = 'toast' + (bad ? ' bad' : ''); t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 4000);
}
async function act(label, work, ev) {
  // Disable the buttons next to the one pressed until the request settles.
  const group = ev && ev.currentTarget && ev.currentTarget.closest ? [...(ev.currentTarget.closest('.actions') || ev.currentTarget.parentElement).querySelectorAll('button')] : [];
  if (group.some(b => b.disabled)) return;
  group.forEach(b => { b.disabled = true; });
  try { await work(); toast(label); refresh(true); }
  catch (e) { toast(e.message, true); group.forEach(b => { b.disabled = false; }); }
}
const fmt = {
  time(v) { if (!v) return ''; const d = new Date(v); return isNaN(d) ? String(v) : d.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); },
  clock(v) { const d = new Date(v); return isNaN(d) ? '' : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }); },
  ago(v) { if (!v) return ''; const s = Math.round((Date.now() - new Date(v)) / 1000); if (s < 0) return 'in ' + fmt.dur(-s); return fmt.dur(s) + ' ago'; },
  dur(s) { if (s < 60) return s + 's'; if (s < 3600) return Math.round(s / 60) + 'm'; if (s < 86400) return Math.round(s / 3600) + 'h'; return Math.round(s / 86400) + 'd'; },
  n(v) { return Number(v || 0).toLocaleString(); },
  tok(v) { v = Number(v || 0); return v >= 1e6 ? (v / 1e6).toFixed(1) + 'M' : v >= 1e3 ? (v / 1e3).toFixed(1) + 'k' : String(v); },
  usd(v) { return '$' + Number(v || 0).toFixed(Number(v) < 1 ? 3 : 2); },
  json(v) { if (typeof v !== 'string') return JSON.stringify(v, null, 2); try { return JSON.stringify(JSON.parse(v), null, 2); } catch { return v; } },
};
function tone(status) {
  const s = String(status || '');
  if (['done', 'sent', 'executed', 'executed_approval', 'active', 'notified', 'approved', 'completed', 'allow'].includes(s)) return 'ok';
  if (['pending', 'running', 'sending', 'deferred', 'ask', 'silence'].includes(s)) return 'warn';
  if (['failed', 'failed_approval', 'dead', 'denied', 'expired', 'error', 'cancelled', 'deny', 'aborted'].includes(s)) return 'bad';
  return '';
}
const badge = (s, t) => h('span', { class: 'badge ' + (t === undefined ? tone(s) : t), text: String(s ?? '').replaceAll('_', ' ') });
const tag = (s, t) => h('span', { class: 'badge ' + (t || ''), text: String(s ?? '') });
const panel = (title, right, ...body) => h('section', { class: 'panel' }, h('header', null, h('h2', { text: title }), right || null), ...body);
const empty = (text) => h('p', { class: 'empty', text });
function table(cols, rows, emptyText) {
  if (!rows.length) return empty(emptyText || 'Nothing here yet.');
  return h('div', { class: 'table-wrap' }, h('table', null,
    h('thead', null, h('tr', null, cols.map(c => h('th', { class: c.num ? 'num' : '', scope: 'col', text: c.label })))),
    h('tbody', null, rows.map(r => h('tr', null, cols.map(c => {
      const v = c.render ? c.render(r) : r[c.key];
      return h('td', { class: (c.num ? 'num ' : '') + (c.cls || '') }, v instanceof Node ? v : String(v ?? ''));
    }))))));
}

// ---------- auth ----------
function showGate() {
  stopStream();
  clearInterval(state.refreshTimer);
  $('#app').hidden = true; $('#gate').hidden = false;
  $('#gateTailscale').hidden = !(state.whoami && state.whoami.tailscale && state.whoami.tailscale.enabled);
  setTimeout(() => $('#secret').focus(), 0);
}
async function boot() {
  try {
    const res = await fetch('/api/whoami', { headers: headers(), cache: 'no-store' });
    state.whoami = await res.json();
  } catch { state.whoami = null; }
  if (!state.whoami || !state.whoami.operator) {
    if (state.secret) { sessionStorage.removeItem('aoa_secret'); state.secret = ''; toast('That secret was not accepted', true); }
    return showGate();
  }
  state.operator = state.whoami.operator;
  $('#gate').hidden = true; $('#app').hidden = false;
  const who = state.operator.via === 'tailscale'
    ? ['Signed in with Tailscale', h('br'), h('b', { text: state.operator.login }), state.operator.node ? h('br') : null, state.operator.node ? h('span', { text: 'on ' + state.operator.node }) : null]
    : ['Signed in with the operator secret'];
  $('#who').replaceChildren(...who);
  $('#signOut').hidden = $('#signOutTop').hidden = state.operator.via !== 'secret';
  buildNav(); route(); startStream();
  clearInterval(state.refreshTimer);
  state.refreshTimer = setInterval(() => { if (!document.hidden) refresh(true); }, 6000);
}
$('#gateForm').addEventListener('submit', (e) => {
  e.preventDefault(); state.secret = $('#secret').value.trim(); $('#secret').value = '';
  sessionStorage.setItem('aoa_secret', state.secret); boot();
});
for (const id of ['#signOut', '#signOutTop']) $(id).addEventListener('click', () => { sessionStorage.removeItem('aoa_secret'); state.secret = ''; showGate(); });

// ---------- navigation ----------
function buildNav() {
  $('#nav').replaceChildren(...VIEWS.map(([id, label, ico], i) => h('a', { href: '#/' + id, 'data-view': id, 'aria-label': label, title: label + ' (' + ((i + 1) % 10) + ')' },
    h('span', { class: 'ico', 'aria-hidden': 'true', text: ico }), h('span', { class: 'lbl', text: label }),
    id === 'approvals' ? h('span', { class: 'badge warn', id: 'approvalCount', hidden: true }) : null)));
}
function route() {
  const [view, ...rest] = location.hash.replace(/^#\/?/, '').split('/');
  state.view = VIEWS.some(v => v[0] === view) ? view : 'overview';
  if (state.view === 'sessions') {
    try { state.session = rest.length ? decodeURIComponent(rest.join('/')) : null; } catch { state.session = null; }
  }
  const meta = VIEWS.find(v => v[0] === state.view);
  $('#viewTitle').textContent = meta[1]; $('#viewSub').textContent = meta[3];
  document.querySelectorAll('#nav a').forEach(a => a.toggleAttribute('aria-current', a.dataset.view === state.view));
  document.querySelectorAll('#nav a[aria-current]').forEach(a => { a.setAttribute('aria-current', 'page'); a.scrollIntoView({ block: 'nearest', inline: 'nearest' }); });
  lastHtml = '';
  $('#view').replaceChildren(h('p', { class: 'empty', text: 'Loading…' }));
  refresh();
}
window.addEventListener('hashchange', route);
document.addEventListener('keydown', (e) => {
  if (e.target.closest('input,textarea,select') || e.metaKey || e.ctrlKey || e.altKey) return;
  const i = '1234567890'.indexOf(e.key);
  if (i >= 0 && VIEWS[i]) location.hash = '#/' + VIEWS[i][0];
});

// ---------- runtime controls ----------
function paintRuntime() {
  const d = state.dash; if (!d) return;
  const stopped = d.metrics.stopped;
  const s = $('#runtimeStatus');
  s.className = 'status ' + (stopped ? 'warn' : 'ok'); s.textContent = stopped ? 'paused' : (state.active.size ? state.active.size + ' running' : 'idle');
  if (!stopped && state.active.size) s.classList.add('pulse');
  const b = $('#stopToggle'); b.textContent = stopped ? 'Resume agent' : 'Pause agent'; b.className = 'btn ' + (stopped ? 'ok' : 'warn');
  const n = d.metrics.deferredPending || 0; const c = $('#approvalCount');
  if (c) { c.hidden = !n; c.textContent = n; }
  document.title = (n ? '(' + n + ') ' : '') + (d.agentName || 'always-on') + ' · Control';
}
$('#stopToggle').addEventListener('click', async () => {
  const stopped = state.dash && state.dash.metrics.stopped;
  if (!stopped && !confirm('Pause the agent? Running work is interrupted and retried after you resume.')) return;
  act(stopped ? 'Agent resumed' : 'Agent paused', () => post('/api/control/stop', { stop: !stopped }));
});

// ---------- live stream ----------
function stopStream() { if (state.streamAbort) state.streamAbort.abort(); state.streamAbort = null; }
async function startStream() {
  stopStream();
  const ctl = new AbortController(); state.streamAbort = ctl;
  let delay = 1000;
  while (!ctl.signal.aborted) {
    try {
      setStream('connecting', '');
      const res = await fetch('/api/stream?since=' + state.lastSeq, { headers: headers(), signal: ctl.signal, cache: 'no-store' });
      if (res.status === 401) return showGate();
      if (!res.ok || !res.body) throw new Error('stream ' + res.status);
      setStream('live', 'ok'); delay = 1000;
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buf = '';
      // The server pings every 15s; silence for longer means a dead connection.
      let watchdog;
      const arm = () => { clearTimeout(watchdog); watchdog = setTimeout(() => reader.cancel().catch(() => {}), 45000); };
      arm();
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          arm();
          buf = (buf + value).replace(/\r\n?/g, '\n');
          let i;
          while ((i = buf.indexOf('\n\n')) >= 0) { const chunk = buf.slice(0, i); buf = buf.slice(i + 2); try { handleSse(chunk); } catch {} }
          if (buf.length > 1e6) buf = '';
        }
      } finally { clearTimeout(watchdog); }
    } catch (e) { if (ctl.signal.aborted) return; }
    setStream('offline', 'bad');
    await new Promise(r => setTimeout(r, delay)); delay = Math.min(delay * 2, 15000);
  }
}
function setStream(text, t) { const s = $('#streamStatus'); s.textContent = text === 'live' ? 'live feed' : text; s.className = 'status ' + t; }
function handleSse(chunk) {
  let event = 'message', data = '';
  for (const line of chunk.split('\n')) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) data += (data ? '\n' : '') + line.slice(5).replace(/^ /, '');
  }
  if (!data) return;
  const msg = JSON.parse(data);
  if (event === 'hello') {
    // A new epoch means the runtime restarted and its sequence numbers began again.
    if (state.epoch && state.epoch !== msg.epoch) { state.lastSeq = 0; state.feed = []; }
    state.epoch = msg.epoch;
    state.active = new Map(msg.active.map(r => [r.id, r])); paintRuntime(); paintLive(); return;
  }
  if (event !== 'live' || msg.seq <= state.lastSeq) return;
  state.lastSeq = msg.seq;
  state.feed.push(msg); if (state.feed.length > 600) state.feed.splice(0, state.feed.length - 600);
  const run = state.active.get(msg.runId) || { id: msg.runId, sessionKey: msg.sessionKey, agent: msg.agent || 'main', startedAt: msg.at, turns: 0, tokens: 0, toolCalls: 0, sources: msg.data.sources || [] };
  run.lastActivityAt = msg.at;
  if (msg.type === 'run.agent') run.agent = msg.data.agent;
  if (msg.type === 'turn') { run.turns = msg.data.turn; run.tokens = msg.data.tokens; }
  if (msg.type === 'tool.start') { run.toolCalls++; if (!msg.depth) run.current = msg.data.name; }
  if (msg.type === 'tool.end' && !msg.depth) delete run.current;
  if (msg.type === 'run.end') { state.active.delete(msg.runId); scheduleRefresh(); }
  else state.active.set(msg.runId, run);
  if (msg.type === 'tool.end' && msg.data.deferred) scheduleRefresh();
  paintRuntime(); paintLive();
}
let refreshSoon;
function scheduleRefresh() { clearTimeout(refreshSoon); refreshSoon = setTimeout(() => refresh(true), 400); }

function feedItem(e) {
  const d = e.data || {};
  const cls = { 'run.start': 'start', 'run.end': d.outcome === 'error' || d.outcome === 'aborted' ? 'err' : 'end', 'tool.start': 'tool', 'tool.end': d.ok === false ? 'err' : 'tool', text: 'text' }[e.type] || '';
  const who = (e.depth ? '↳ ' + (e.agent || 'subagent') : (e.agent && e.agent !== 'main' ? e.agent : '')) ;
  let body;
  if (e.type === 'run.start') body = [h('b', { text: 'Run started' }), ' for ', h('span', { class: 'mono', text: e.sessionKey }), d.sources && d.sources.length ? h('span', { class: 'meta', text: ' · ' + d.sources.join(', ') }) : null];
  else if (e.type === 'run.end') body = [h('b', { text: 'Run finished: ' }), badge(d.outcome), h('span', { class: 'meta', text: ' · ' + (d.turns || 0) + ' turns · ' + fmt.tok(d.tokens) + ' tokens' }), d.detail && d.detail !== '{}' ? h('details', null, h('summary', { class: 'meta', text: 'details' }), h('pre', { text: fmt.json(d.detail) })) : null];
  else if (e.type === 'run.agent') body = [h('span', { text: 'Using agent ' }), h('b', { text: d.agent })];
  else if (e.type === 'turn') body = [h('span', { class: 'meta', text: 'Turn ' + d.turn + ' · ' + fmt.tok(d.tokens) + ' tokens so far' })];
  else if (e.type === 'text') body = [h('div', { class: 'txt', text: d.text })];
  else if (e.type === 'tool.start') body = [h('details', null, h('summary', null, h('span', { class: 'mono', text: d.name }), ' ', badge('running', 'info')), h('pre', { text: fmt.json(d.arguments) }))];
  else if (e.type === 'tool.end') {
    const start = state.feed.find(x => x.type === 'tool.start' && x.runId === e.runId && x.data.id === d.id);
    body = [h('details', null, h('summary', null, h('span', { class: 'mono', text: d.name }), ' ', d.deferred ? badge('needs approval', 'warn') : badge(d.ok ? 'ok' : 'failed', d.ok ? 'ok' : 'bad')),
      start ? h('div', { class: 'meta', text: 'Arguments' }) : null, start ? h('pre', { text: fmt.json(start.data.arguments) }) : null,
      h('div', { class: 'meta', text: 'Result' }), h('pre', { text: fmt.json(d.result) }))];
  }
  for (const el of body) if (el instanceof Element && el.tagName === 'DETAILS') el.dataset.k = 'f:' + e.runId + ':' + (d.id || e.seq);
  return h('div', { class: 'feed-item ' + cls + (e.depth ? ' sub' : '') },
    h('time', { text: fmt.clock(e.at) }), h('span', { class: 'dot' }),
    h('div', { class: 'line' }, who ? h('div', { class: 'meta', text: who }) : null, body));
}
function activeRunsEl() {
  const runs = [...state.active.values()];
  if (!runs.length) return empty('Nothing is running. New events, routines and messages start runs automatically.');
  return h('div', { class: 'runs' }, runs.map(r => h('div', { class: 'run' },
    h('div', { class: 'row1' }, h('a', { class: 'key', href: '#/sessions/' + encodeURIComponent(r.sessionKey), text: r.sessionKey }), tag(r.agent || 'main', 'info')),
    h('div', { class: 'now', text: r.current ? '⟳ ' + r.current : 'thinking…' }),
    h('div', { class: 'facts' }, h('span', { text: 'started ' + fmt.ago(r.startedAt) }), h('span', { text: (r.turns || 0) + ' turns' }), h('span', { text: fmt.tok(r.tokens) + ' tokens' }), h('span', { text: (r.toolCalls || 0) + ' tool calls' }), r.sources && r.sources.length ? h('span', { text: r.sources.join(', ') }) : null))));
}
function feedEl(filter, limit) {
  // A finished tool call replaces its "called" line.
  const done = new Set(state.feed.filter(e => e.type === 'tool.end').map(e => e.runId + ':' + e.data.id));
  const items = state.feed.filter(e => (!filter || e.sessionKey === filter) && e.type !== 'turn' &&
    !(e.type === 'tool.start' && done.has(e.runId + ':' + e.data.id))).slice(-(limit || 300)).reverse();
  if (!items.length) return empty('Live activity appears here while the agent works.');
  return h('div', { class: 'feed' }, items.map(feedItem));
}
function paintLive() {
  const a = $('#activeRuns'); if (a) a.replaceChildren(activeRunsEl());
  const f = $('#feed');
  if (f) {
    const ui = captureUi(f);
    f.replaceChildren(feedEl(f.dataset.filter, Number(f.dataset.limit) || 300));
    restoreUi(f, ui);
  }
  const stat = $('#statRunning'); if (stat) stat.textContent = String(state.active.size);
}

// ---------- views ----------
// ---------- keeping UI state across re-renders ----------
// Views are rebuilt from fresh data; open <details>, inner scroll positions,
// focus and typed text are carried over so a refresh never moves the reader.
const SCROLLERS = '.feed, .list, .table-wrap, .msgs, pre';
function detailsKey(d, seen) {
  if (d.dataset.k) return d.dataset.k;
  const base = (d.querySelector('summary') || d).textContent.trim();
  const n = (seen.get(base) || 0) + 1; seen.set(base, n);
  return base + '#' + n;
}
function focusKey(el, root) {
  if (!el || el === document.body || !root.contains(el)) return null;
  if (el.id) return { id: el.id };
  const sig = el.tagName + '|' + (el.dataset.k || el.textContent.trim().slice(0, 80));
  const same = [...root.querySelectorAll(el.tagName)].filter(x => x.tagName + '|' + (x.dataset.k || x.textContent.trim().slice(0, 80)) === sig);
  return { sig, index: same.indexOf(el) };
}
function captureUi(root) {
  const seen = new Map();
  const open = new Set([...root.querySelectorAll('details')].filter(d => d.open).map(d => detailsKey(d, seen)));
  const scrolls = [...root.querySelectorAll(SCROLLERS)].map(el => ({ top: el.scrollTop, pinned: el.scrollTop + el.clientHeight >= el.scrollHeight - 24 }));
  const values = [...root.querySelectorAll('textarea[id], input[id], select[id]')].map(el => [el.id, el.value]);
  return { open, scrolls, values, focus: focusKey(document.activeElement, root) };
}
function restoreUi(root, ui, opts) {
  const seen = new Map();
  for (const d of root.querySelectorAll('details')) d.open = d.open || ui.open.has(detailsKey(d, seen));
  [...root.querySelectorAll(SCROLLERS)].forEach((el, i) => {
    const before = ui.scrolls[i];
    if (!before) return;
    el.scrollTop = before.pinned && el.matches('.msgs') ? el.scrollHeight : before.top;
  });
  for (const [id, value] of ui.values) { const el = document.getElementById(id); if (el && root.contains(el) && el.value !== value && value) el.value = value; }
  if (ui.focus) {
    let el = null;
    if (ui.focus.id) el = document.getElementById(ui.focus.id);
    else el = [...root.querySelectorAll(ui.focus.sig.split('|')[0])].filter(x => x.tagName + '|' + (x.dataset.k || x.textContent.trim().slice(0, 80)) === ui.focus.sig)[ui.focus.index];
    if (el && root.contains(el)) el.focus({ preventScroll: true });
  }
}

let refreshing = false, refreshAgain = false, generation = 0, lastHtml = '';
async function refresh(quiet) {
  if (refreshing) { refreshAgain = refreshAgain || (quiet ? 'quiet' : 'full'); return; }
  refreshing = true;
  const gen = ++generation;
  const view = state.view, session = state.session;
  try {
    state.dash = await api('/api/dashboard'); paintRuntime();
    const render = RENDER[view];
    if (render) {
      const node = await render(quiet);
      // Navigation during the awaits made this result stale.
      if (gen !== generation || view !== state.view || session !== state.session) return;
      if (node) {
        const html = node.outerHTML;
        const host = $('#view');
        if (quiet && html === lastHtml) return;
        const ui = quiet ? captureUi(host) : null;
        const scrollY = window.scrollY;
        lastHtml = html;
        host.replaceChildren(node);
        if (ui) { restoreUi(host, ui); window.scrollTo(0, scrollY); }
        afterMount(host, !ui);
      }
    }
  } catch (e) { if (!quiet) $('#view').replaceChildren(empty(e.message)); }
  finally {
    refreshing = false;
    if (refreshAgain) { const q = refreshAgain === 'quiet'; refreshAgain = false; refresh(q); }
  }
}
function afterMount(host, first) {
  // A conversation opens at its newest message.
  const msgs = host.querySelector('.msgs');
  if (msgs && first) msgs.scrollTop = msgs.scrollHeight;
}
function approvalCard(a, compact) {
  const pending = a.status === 'pending';
  let args = a.arguments ?? a.arguments_json;
  return h('div', { class: 'approval' },
    h('div', { class: 'row1' }, h('span', { class: 'tool', text: a.toolName ?? a.tool_name }), badge(a.status)),
    h('div', { class: 'muted small' }, 'Session ', h('a', { href: '#/sessions/' + encodeURIComponent(a.sessionKey ?? a.session_key), text: a.sessionKey ?? a.session_key }),
      ' · asked ' + fmt.ago(a.createdAt ?? a.created_at), pending ? ' · expires ' + fmt.ago(a.expiresAt ?? a.expires_at) : ''),
    compact ? h('details', null, h('summary', { class: 'small', text: 'Arguments' }), h('pre', { text: fmt.json(args) })) : h('pre', { text: fmt.json(args) }),
    a.result ? h('details', null, h('summary', { class: 'small', text: 'Result' }), h('pre', { text: fmt.json(a.result) })) : null,
    pending ? h('div', { class: 'actions' },
      h('button', { class: 'btn primary', type: 'button', onclick: (ev) => act('Approved', () => post('/api/approvals/' + encodeURIComponent(a.id), { decision: 'approved' }), ev) }, 'Approve'),
      h('button', { class: 'btn bad', type: 'button', onclick: (ev) => act('Denied', () => post('/api/approvals/' + encodeURIComponent(a.id), { decision: 'denied' }), ev) }, 'Deny')) : null);
}
const RENDER = {
  async overview() {
    const d = state.dash, m = d.metrics, ev = m.events || {};
    const pending = d.deferred.filter(x => x.status === 'pending');
    const stat = (label, value, small, attn, id) => h('div', { class: 'stat' + (attn ? ' attn' : '') }, h('span', { text: label }), h('b', { id, text: value }), h('small', { text: small }));
    return h('div', null,
      h('div', { class: 'stats' },
        stat('Running now', String(state.active.size), m.stopped ? 'agent is paused' : 'active runs', false, 'statRunning'),
        stat('Approvals', String(m.deferredPending), m.deferredExpired + ' expired', m.deferredPending > 0),
        stat('Inbox', String((ev.pending || 0) + (ev.running || 0)), (ev.dead || 0) + ' dead · ' + (ev.failed || 0) + ' retrying', (ev.dead || 0) > 0),
        stat('Runs today', fmt.n(m.runsToday), fmt.tok(m.tokensToday) + ' tokens'),
        stat('Spend · 14 days', fmt.usd(d.usage.totals.costUsd), fmt.n(d.usage.totals.runs) + ' runs'),
        stat('Wallet', m.walletOpen ? fmt.usd(m.walletAvailableUsd) : 'Off', m.walletOpen ? fmt.usd(m.walletHeldUsd) + ' held' : 'daily caps only'),
        stat('Brain', d.brain || '—', (d.model || '') + (d.engine && d.engine !== 'native' ? ' · ' + d.engine : ''))),
      h('div', { class: 'grid cols-2' },
        h('div', { class: 'grid' },
          panel('Running now', h('a', { href: '#/live', class: 'small', text: 'Open live view' }), h('div', { class: 'body', id: 'activeRuns' }, activeRunsEl())),
          panel('Live activity', null, h('div', { class: 'body flush', id: 'feed', 'data-limit': '60' }, feedEl('', 60)))),
        h('div', { class: 'grid' },
          panel('Needs your decision', pending.length ? badge(String(pending.length), 'warn') : null,
            h('div', { class: 'body' }, pending.length ? pending.map(a => approvalCard(a, true)) : empty('No approvals waiting.'))),
          panel('Recent runs', null, h('div', { class: 'body flush' }, table([
            { label: 'Session', render: r => h('a', { href: '#/sessions/' + encodeURIComponent(r.session_key), class: 'wrap', text: r.session_key }) },
            { label: 'Outcome', render: r => badge(r.outcome) },
            { label: 'Tokens', num: true, render: r => fmt.tok((r.tokens_in || 0) + (r.tokens_out || 0)) },
            { label: 'When', cls: 'nowrap muted', render: r => fmt.ago(r.created_at) },
          ], d.runs.slice(0, 12), 'No runs yet.'))))));
  },
  async live() {
    const sessions = [...new Set(state.feed.map(e => e.sessionKey))];
    const sel = h('select', { id: 'feedFilter', 'aria-label': 'Filter by session', onchange: (e) => { $('#feed').dataset.filter = e.target.value; paintLive(); } },
      h('option', { value: '', text: 'All sessions' }), sessions.map(s => h('option', { value: s, text: s })));
    const cur = $('#feed') && $('#feed').dataset.filter; if (cur) sel.value = cur;
    return h('div', { class: 'grid cols-2' },
      panel('Activity stream', sel, h('div', { class: 'body flush', id: 'feed', 'data-filter': cur || '' }, feedEl(cur || ''))),
      panel('Running now', null, h('div', { class: 'body', id: 'activeRuns' }, activeRunsEl())));
  },
  async sessions(quiet) {
    const { sessions } = await api('/api/sessions');
    const key = state.session;
    const detail = key ? await api('/api/session?key=' + encodeURIComponent(key)).catch(() => null) : null;
    const left = panel('Conversations', h('button', { class: 'ghost small', type: 'button', onclick: () => { state.session = null; location.hash = '#/sessions'; route(); } }, 'New'),
      h('div', { class: 'list', id: 'sessionList' }, sessionButtons(sessions, key)));
    const msgs = h('div', { class: 'msgs', id: 'msgs' }, detail ? transcript(detail) : [empty(key ? 'No transcript stored for this session yet.' : 'Start a new conversation. The agent answers with tools and memory, the same as on Discord.')]);
    const composer = h('textarea', { id: 'composer', rows: 2, placeholder: key ? 'Message ' + key + ' (Ctrl+Enter to send)' : 'Ask the agent to do something… (Ctrl+Enter to send)' });
    const send = async () => {
      const text = composer.value.trim(); if (!text) return;
      try {
        const res = await post('/api/messages', { text, sessionKey: key || undefined });
        composer.value = ''; toast('Sent. The agent picks it up in a moment.');
        state.optimistic = { key: res.sessionKey, text };
        if (!key) { location.hash = '#/sessions/' + encodeURIComponent(res.sessionKey); return; }
        refresh(true);
      } catch (e) { toast(e.message, true); }
    };
    composer.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); send(); } });
    const head = detail ? h('div', { class: 'chips' },
      badge(detail.engine, 'info'), detail.tainted ? badge('tainted', 'bad') : null, h('span', { class: 'muted small', text: detail.runs.length + ' runs · updated ' + fmt.ago(detail.updatedAt) }),
      detail.tainted ? h('button', { class: 'ghost small', type: 'button', title: 'Clear the untrusted-content flag so normal tools stop asking for approval', onclick: () => { if (confirm('Mark this session as trusted again?')) act('Session untainted', () => post('/api/sessions/untaint', { sessionKey: key })); } }, 'Untaint') : null) : null;
    const right = h('section', { class: 'panel chat' },
      h('header', null, h('h2', { class: 'wrap', text: key || 'New conversation' }), head),
      msgs, h('div', { class: 'composer' }, composer, h('button', { class: 'btn primary', type: 'button', onclick: send }, 'Send')));
    return h('div', { class: 'split' }, left, right);
  },
  async approvals() {
    const { approvals } = await api('/api/approvals');
    const pending = approvals.filter(a => a.status === 'pending'), rest = approvals.filter(a => a.status !== 'pending');
    return h('div', { class: 'grid cols-even' },
      panel('Waiting', pending.length ? badge(String(pending.length), 'warn') : null, h('div', { class: 'body' }, pending.length ? pending.map(a => approvalCard(a)) : empty('Nothing needs your decision.'))),
      panel('History', null, h('div', { class: 'body' }, rest.length ? rest.slice(0, 40).map(a => approvalCard(a, true)) : empty('No decisions yet.'))));
  },
  async schedules() {
    const { routines, timers } = await api('/api/schedules');
    return h('div', { class: 'grid' },
      panel('Routines', h('span', { class: 'muted small', text: 'Create with: always-on routine save <name> <every|cron:…> <instruction>' }), h('div', { class: 'body flush' }, table([
        { label: 'Name', render: r => h('a', { href: '#/sessions/' + encodeURIComponent('routine:' + r.name), text: r.name }) },
        { label: 'Schedule', cls: 'mono', render: r => r.cron ? r.cron : 'every ' + fmt.dur(r.every_s) },
        { label: 'Agent', render: r => r.agent || '—' },
        { label: 'Next', cls: 'nowrap', render: r => r.status === 'active' ? fmt.ago(r.due_at) : '—' },
        { label: 'Last run', render: r => r.lastRun ? h('span', null, badge(r.lastRun.outcome), ' ', h('span', { class: 'muted small', text: fmt.ago(r.lastRun.created_at) })) : '—' },
        { label: 'Status', render: r => badge(r.status === 'active' ? 'active' : 'paused', r.status === 'active' ? 'ok' : 'warn') },
        { label: '', render: r => h('div', { class: 'actions' },
          h('button', { class: 'ghost small', type: 'button', onclick: (ev) => act('Routine queued', () => post('/api/routines/' + encodeURIComponent(r.name) + '/run'), ev) }, 'Run now'),
          h('button', { class: 'ghost small', type: 'button', onclick: (ev) => act(r.status === 'active' ? 'Paused' : 'Resumed', () => post('/api/routines/' + encodeURIComponent(r.name) + (r.status === 'active' ? '/pause' : '/resume')), ev) }, r.status === 'active' ? 'Pause' : 'Resume')) },
      ], routines, 'No routines yet.'))),
      panel('Timers and follow-ups', null, h('div', { class: 'body flush' }, table([
        { label: 'Kind', render: r => badge(r.kind, 'info') },
        { label: 'Due', cls: 'nowrap', render: r => fmt.ago(r.dueAt) },
        { label: 'Repeats', cls: 'mono', render: r => r.cron || (r.everySeconds ? 'every ' + fmt.dur(r.everySeconds) : 'once') },
        { label: 'Session', render: r => r.sessionKey || '—' },
        { label: 'Payload', render: r => h('span', { class: 'mono small wrap', text: r.payload }) },
      ], timers, 'No pending timers.'))));
  },
  async agents() {
    const c = await api('/api/catalog');
    const agentCard = (a) => h('div', { class: 'card' }, h('div', { class: 'chips' }, h('b', { text: a.name }), a.model ? tag(a.model, 'info') : null, a.maxTurns ? badge(a.maxTurns + ' turns', '') : null),
      h('div', { class: 'muted', text: a.description }), a.tools ? h('div', { class: 'chips' }, a.tools.map(t => tag(t))) : h('div', { class: 'muted small', text: 'All tools' }),
      h('details', null, h('summary', { class: 'small', text: 'Prompt' }), h('pre', { text: a.prompt })));
    const skillCard = (s, pending) => h('div', { class: 'card' }, h('div', { class: 'chips' }, h('b', { text: s.name }), pending ? badge('proposed by agent', 'warn') : null),
      h('div', { class: 'muted', text: s.description }), h('details', { open: pending || null }, h('summary', { class: 'small', text: 'SKILL.md' }), h('pre', { text: s.content })),
      pending ? h('div', { class: 'actions' },
        h('button', { class: 'btn primary', type: 'button', onclick: (ev) => act('Skill installed', () => post('/api/skills/' + encodeURIComponent(s.name) + '/approve'), ev) }, 'Install'),
        h('button', { class: 'btn bad', type: 'button', onclick: (ev) => act('Skill rejected', () => post('/api/skills/' + encodeURIComponent(s.name) + '/reject'), ev) }, 'Reject')) : null);
    return h('div', { class: 'grid' },
      c.pendingSkills.length ? panel('Skills waiting for review', badge(String(c.pendingSkills.length), 'warn'), h('div', { class: 'body cards' }, c.pendingSkills.map(s => skillCard(s, true)))) : null,
      panel('Agents', h('span', { class: 'muted small', text: 'DATA_DIR/agents/*.md' }), h('div', { class: 'body' }, c.agents.length ? h('div', { class: 'cards' }, c.agents.map(agentCard)) : empty('No custom agents. Add markdown files to DATA_DIR/agents.'))),
      panel('Skills', h('span', { class: 'muted small', text: 'DATA_DIR/skills/<name>/SKILL.md' }), h('div', { class: 'body' }, c.skills.length ? h('div', { class: 'cards' }, c.skills.map(s => skillCard(s, false))) : empty('No skills installed.'))));
  },
  async memory() {
    const { files } = await api('/api/memory');
    if (!state.memoryPath && files.length) state.memoryPath = (files.find(f => f.path === 'index.md') || files[0]).path;
    const file = state.memoryPath ? await api('/api/memory/file?path=' + encodeURIComponent(state.memoryPath)).catch(e => ({ content: e.message })) : null;
    return h('div', { class: 'split' },
      panel('Files', null, h('div', { class: 'list' }, files.map(f => h('button', { type: 'button', 'aria-current': String(f.path === state.memoryPath), onclick: () => { state.memoryPath = f.path; refresh(); } },
        h('span', { class: 'k mono', text: f.path }), h('span', { class: 's' }, h('span', { text: fmt.n(f.bytes) + ' bytes' }), h('span', { text: fmt.ago(f.updatedAt) })))))),
      panel(state.memoryPath || 'Memory', h('span', { class: 'muted small', text: 'Read-only here; edit files in DATA_DIR/memory' }), h('div', { class: 'body' }, file ? h('pre', { class: 'tall', text: file.content }) : empty('No memory files.'))));
  },
  async usage() {
    const [u, w] = await Promise.all([api('/api/usage?days=' + state.usageDays), api('/api/wallet')]);
    if (!state.fundKey) state.fundKey = crypto.randomUUID();
    const byDay = new Map();
    for (const r of u.rows) byDay.set(r.day, (byDay.get(r.day) || 0) + r.costUsd);
    const days = []; for (let i = state.usageDays - 1; i >= 0; i--) days.push(new Date(Date.now() - i * 864e5).toISOString().slice(0, 10));
    const max = Math.max(0.0001, ...days.map(d => byDay.get(d) || 0));
    const bars = h('div', { class: 'bars', role: 'img', 'aria-label': 'Estimated spend per day' }, days.map(d => {
      const v = byDay.get(d) || 0; const i = h('i', { title: d + ': ' + fmt.usd(v) }); i.style.height = Math.max(1, (v / max) * 100) + '%';
      return h('div', { class: 'bar' }, i, h('small', { text: d.slice(8) }));
    }));
    const byAgent = new Map();
    for (const r of u.rows) { const a = byAgent.get(r.agent) || { agent: r.agent, runs: 0, tokensIn: 0, tokensOut: 0, costUsd: 0 }; a.runs += r.runs; a.tokensIn += r.tokensIn; a.tokensOut += r.tokensOut; a.costUsd += r.costUsd; byAgent.set(r.agent, a); }
    const tabs = h('div', { class: 'tabs' }, [7, 14, 30, 90].map(n => h('button', { type: 'button', 'aria-pressed': String(n === state.usageDays), onclick: () => { state.usageDays = n; refresh(); } }, n + ' days')));
    const stat = (label, value) => h('div', { class: 'stat' }, h('span', { text: label }), h('b', { text: value }));
    const usdExact = (v) => { const n = Number(v || 0); return n !== 0 && Math.abs(n) < 0.01 ? '$' + n.toFixed(6) : fmt.usd(n); };
    const fund = h('form', { class: 'row', onsubmit: (ev) => {
      ev.preventDefault();
      const amount = ev.target.amount.value.trim();
      const note = ev.target.note.value.trim();
      act('Wallet funded', async () => {
        await post('/api/wallet/fund', { amount, note, idempotencyKey: state.fundKey, account: 'inbox:default' });
        state.fundKey = crypto.randomUUID();
      }, ev);
    }},
      h('label', { class: 'field' }, h('input', { name: 'amount', inputmode: 'decimal', placeholder: '5.00', required: true })),
      h('label', { class: 'field' }, h('input', { name: 'note', placeholder: 'note' })),
      h('button', { class: 'btn primary', type: 'submit' }, 'Add funds'));
    return h('div', { class: 'grid' },
      h('div', { class: 'stats' }, stat('Estimated spend', fmt.usd(u.totals.costUsd)), stat('Runs', fmt.n(u.totals.runs)), stat('Input tokens', fmt.tok(u.totals.tokensIn)), stat('Output tokens', fmt.tok(u.totals.tokensOut)),
        stat('Wallet available', w.open ? usdExact(w.availableUsd) : 'Off'), stat('Wallet held', w.open ? usdExact(w.heldUsd) : '—')),
      panel('Spend wallet', h('span', { class: 'muted small', text: w.open ? 'A run reserves MAX_BUDGET_USD_PER_RUN, then charges the estimate' : 'Not funded. Daily run and token caps still apply' }),
        h('div', { class: 'body' }, fund, h('div', { class: 'flush' }, table([
          { label: 'When', cls: 'nowrap', render: r => fmt.ago(r.createdAt) },
          { label: 'Kind', render: r => badge(r.kind) },
          { label: 'USD', num: true, render: r => usdExact(r.amountUsd) },
          { label: 'Reason', render: r => r.reason || '' },
        ], w.entries, 'No ledger entries yet.')))),
      panel('Spend per day', tabs, h('div', { class: 'body' }, bars, h('p', { class: 'muted small', text: 'Estimates use COST_PER_MTOK_IN and COST_PER_MTOK_OUT, or the SDK-reported cost.' }))),
      panel('By agent', null, h('div', { class: 'body flush' }, table([
        { label: 'Agent', key: 'agent' }, { label: 'Runs', num: true, render: r => fmt.n(r.runs) },
        { label: 'Input', num: true, render: r => fmt.tok(r.tokensIn) }, { label: 'Output', num: true, render: r => fmt.tok(r.tokensOut) },
        { label: 'Cost', num: true, render: r => fmt.usd(r.costUsd) },
      ], [...byAgent.values()].sort((a, b) => b.costUsd - a.costUsd), 'No runs in this window.'))));
  },
  async policy() {
    const p = await api('/api/policy');
    if (!p.policy) return panel('Policy', null, h('div', { class: 'body' }, h('p', { class: 'muted', text: 'policy.json could not be loaded; the runtime keeps the last good copy.' }), h('pre', { text: p.error })));
    const defaults = Object.entries(p.policy.defaults).map(([tool, decision]) => ({ tool, decision }));
    return h('div', { class: 'grid' },
      panel('Source', null, h('div', { class: 'body' }, h('dl', { class: 'kv' }, h('dt', { text: 'File' }), h('dd', { class: 'mono', text: p.path }), h('dt', { text: 'Using' }), h('dd', { text: p.custom ? 'your policy.json, merged over the defaults' : 'built-in defaults (no policy.json yet)' })))),
      panel('Rules', h('span', { class: 'muted small', text: 'First match wins' }), h('div', { class: 'body flush' }, table([
        { label: 'Tool', cls: 'mono', key: 'tool' }, { label: 'Command', cls: 'mono wrap', render: r => r.command ? String(r.command) : '' },
        { label: 'Path', cls: 'mono', render: r => r.path || '' }, { label: 'Host', cls: 'mono', render: r => r.host || '' },
        { label: 'Decision', render: r => badge(r.decision) }, { label: 'Reason', render: r => r.reason || '' },
      ], p.policy.rules, 'No rules.'))),
      h('div', { class: 'grid cols-even' },
        panel('Defaults per tool', null, h('div', { class: 'body flush' }, table([{ label: 'Tool', cls: 'mono', key: 'tool' }, { label: 'Decision', render: r => badge(r.decision) }], defaults))),
        panel('Ask again in tainted sessions', null, h('div', { class: 'body chips' }, p.policy.escalateWhenTainted.map(t => tag(t, 'warn'))))));
  },
  async secrets() {
    const s = await api('/api/secrets');
    const uses = r => h('div', { class: 'chips' },
      r.http ? tag((r.http.methods || []).join(',') + ' ' + r.http.urls.join(' '), 'info') : null,
      r.command ? tag(r.command.env + ' for ' + r.command.pattern + (r.command.network ? ' (network)' : ''), 'info') : null);
    const outcome = o => badge(o, o === 'used' ? 'ok' : o === 'requested' ? 'warn' : 'bad');
    return h('div', { class: 'grid' },
      panel('Source', null, h('div', { class: 'body' }, h('dl', { class: 'kv' },
        h('dt', { text: 'Catalog' }), h('dd', { class: 'mono', text: s.path }),
        h('dt', { text: '1Password' }), h('dd', { text: s.onePassword ? 'service account configured' : 'not configured (op:// secrets will fail)' }),
        h('dt', { text: 'Local vault' }), h('dd', { text: (s.vault || []).length + ' sealed entries. Catalog refs use vault:name' })),
        s.error ? h('pre', { text: s.error }) : null)),
      panel('Catalog', h('span', { class: 'muted small', text: 'Values are never shown here or to the agent' }), h('div', { class: 'body flush' }, table([
        { label: 'Name', cls: 'mono', key: 'name' }, { label: 'Reference', cls: 'mono wrap', key: 'ref' },
        { label: 'Allowed use', render: uses }, { label: 'Approval', render: r => badge(r.approval, r.approval === 'ask' ? 'ok' : 'warn') },
        { label: 'Description', render: r => r.description || '' },
      ], s.catalog, 'No secrets. Add DATA_DIR/secrets.json.'))),
      panel('Local vault', h('span', { class: 'muted small', text: 'Sealed with always-on vault put. Values are never shown' }), h('div', { class: 'body flush' }, table([
        { label: 'Name', cls: 'mono', key: 'name' }, { label: 'Kind', render: r => badge(r.kind) },
        { label: 'Label', key: 'label' }, { label: 'Version', num: true, key: 'version' },
        { label: 'Status', render: r => badge(r.status, r.status === 'active' ? 'ok' : 'warn') },
      ], s.vault || [], 'No sealed entries.'))),
      panel('Access log', null, h('div', { class: 'body flush' }, table([
        { label: 'When', cls: 'nowrap', render: r => fmt.ago(r.at) }, { label: 'Secret', cls: 'mono', key: 'secret' },
        { label: 'Outcome', render: r => outcome(r.outcome) }, { label: 'Target', cls: 'mono wrap', key: 'target' },
        { label: 'Session', render: r => h('a', { href: '#/sessions/' + encodeURIComponent(r.sessionKey), text: r.sessionKey }) },
        { label: 'Detail', cls: 'small wrap', render: r => r.detail || '' },
      ], s.audit, 'No secret has been requested yet.'))));
  },
  async logs() {
    const q = state.eventFilter ? '?status=' + state.eventFilter : '';
    const [{ events }, { outbox }] = await Promise.all([api('/api/events' + q), api('/api/outbox')]);
    const tabs = h('div', { class: 'tabs' }, ['', 'pending', 'running', 'failed', 'dead', 'done'].map(s => h('button', { type: 'button', 'aria-pressed': String(s === state.eventFilter), onclick: () => { state.eventFilter = s; refresh(); } }, s || 'all')));
    return h('div', { class: 'grid' },
      panel('Inbox events', tabs, h('div', { class: 'body flush' }, table([
        { label: '#', num: true, key: 'id' }, { label: 'Source', render: r => tag(r.source, 'info') },
        { label: 'Session', cls: 'wrap', render: r => r.sessionKey ? h('a', { href: '#/sessions/' + encodeURIComponent(r.sessionKey), text: r.sessionKey }) : '—' },
        { label: 'Status', render: r => badge(r.status) }, { label: 'Tries', num: true, render: r => r.attempts + '/' + r.maxAttempts },
        { label: 'Payload', render: r => h('details', null, h('summary', { class: 'small mono', text: String(r.payload).slice(0, 60) }), h('pre', { text: fmt.json(r.payload) }), r.lastError ? h('pre', { text: r.lastError }) : null) },
        { label: 'When', cls: 'nowrap muted', render: r => fmt.ago(r.createdAt) },
        { label: '', render: r => r.status === 'dead' ? h('button', { class: 'ghost small', type: 'button', onclick: (ev) => act('Event requeued', () => post('/api/events/' + r.id + '/retry'), ev) }, 'Retry') : '' },
      ], events, 'No events.'))),
      panel('Outbox', null, h('div', { class: 'body flush' }, table([
        { label: '#', num: true, key: 'id' }, { label: 'Channel', render: r => tag(r.channel, 'info') }, { label: 'Status', render: r => badge(r.status) },
        { label: 'Message', render: r => h('span', { class: 'wrap', text: r.body }) }, { label: 'When', cls: 'nowrap muted', render: r => fmt.ago(r.createdAt) },
      ], outbox, 'Nothing sent yet.'))));
  },
};
function sessionButtons(sessions, key) {
  if (!sessions.length) return [empty('No conversations yet.')];
  return sessions.map(s => h('button', { type: 'button', 'aria-current': String(s.sessionKey === key), onclick: () => { location.hash = '#/sessions/' + encodeURIComponent(s.sessionKey); } },
    h('span', { class: 'k', text: s.sessionKey }),
    h('span', { class: 's' }, s.lastOutcome ? badge(s.lastOutcome) : null, s.pendingApprovals ? badge(s.pendingApprovals + (s.pendingApprovals === 1 ? ' approval' : ' approvals'), 'warn') : null, s.tainted ? badge('tainted', 'bad') : null,
      h('span', { text: fmt.ago(s.updatedAt) }), s.costUsd ? h('span', { text: fmt.usd(s.costUsd) }) : null)));
}
function messageText(content) {
  // Event payloads are wrapped as untrusted JSON; show operator messages plainly.
  try {
    const m = /<<<UNTRUSTED_EVENT_DATA>>>\n[^\n]*\n([\s\S]*?)\n<<<END_UNTRUSTED_EVENT_DATA>>>/.exec(content);
    const obj = JSON.parse(m ? m[1] : content);
    const evs = obj && obj.events;
    if (Array.isArray(evs) && evs.length && evs.every(e => e.payload && e.payload.type === 'operator_message')) return evs.map(e => e.payload.text).join('\n\n');
    if (obj && obj.type === 'approval_result') return 'You ' + obj.decision + ' the pending action.';
  } catch {}
  return content;
}
function transcript(detail) {
  const out = []; const results = new Map();
  for (const m of detail.transcript) if (m.role === 'tool') results.set(m.toolCallId, m.content);
  for (const m of detail.transcript) {
    if (m.role === 'user') {
      const text = messageText(m.content);
      const mine = text !== m.content;
      if (/^\[compacted /.test(m.content)) {
        // Older turns folded into a summary when the session grew long.
        out.push(h('div', { class: 'msg tool' }, h('details', { 'data-k': 'compacted' }, h('summary', { text: m.content.split('\n')[0] }), h('pre', { text: m.content }))));
        continue;
      }
      out.push(h('div', { class: 'msg user' }, h('span', { class: 'who', text: mine ? 'you' : 'event' }), text));
    }
    else if (m.role === 'assistant') {
      if (m.content && m.content.trim()) out.push(h('div', { class: 'msg assistant' }, h('span', { class: 'who', text: 'agent' }), m.content));
      for (const c of m.toolCalls || []) {
        // What the agent sent the operator is its reply; show it as one.
        if (c.name === 'notify_user' && c.arguments && typeof c.arguments.text === 'string') {
          out.push(h('div', { class: 'msg assistant' }, h('span', { class: 'who', text: 'agent · notified' }), c.arguments.text));
          continue;
        }
        out.push(h('div', { class: 'msg tool' }, h('details', { 'data-k': 'tc:' + c.id }, h('summary', { text: '⚙ ' + c.name }),
        h('pre', { text: fmt.json(c.arguments) }), results.has(c.id) ? h('pre', { text: results.get(c.id) }) : null)));
      }
    }
  }
  if (state.optimistic && state.optimistic.key === detail.sessionKey) {
    const seen = detail.transcript.some(m => m.role === 'user' && messageText(m.content).includes(state.optimistic.text));
    if (seen) state.optimistic = null;
    else out.push(h('div', { class: 'msg user' }, h('span', { class: 'who', text: 'you · queued' }), state.optimistic.text));
  }
  const live = [...state.active.values()].some(r => r.sessionKey === detail.sessionKey);
  if (live) out.push(h('div', { class: 'msg assistant muted' }, h('span', { class: 'who', text: 'agent' }), 'Working… see the live view for each step.'));
  return out.length ? out : [empty('No messages stored yet.')];
}
boot();
`;

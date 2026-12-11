import "./app.css";
import {
  ada, chain, connect, contractFor, deployment, forgetWallet, installedWallets,
  lastWallet, network, shortAddr, when, type Connected,
} from "./chain";
import { countdown, phase, viewMarkets, type MarketView, type Phase, type SidePrice } from "./odds";

type Tab = "all" | "open" | "closing" | "result" | "settled" | "refunding";
type Sort = "closing" | "matched" | "newest";
const S = {
  me: null as Connected | null,
  picking: false,
  markets: null as MarketView[] | null,
  error: null as string | null,
  example: false,
  tab: "all" as Tab,
  sort: "closing" as Sort,
  q: "",
  searching: false, // phone: the search field opens from the bottom bar
  toast: null as string | null,
};
const root = document.getElementById("app")!;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const TABS: [Tab, string, (p: Phase) => boolean][] = [
  ["all", "All", () => true],
  ["open", "Live", (p) => p === "open" || p === "closing"],
  ["closing", "Last call", (p) => p === "closing"],
  ["result", "Being settled", (p) => p === "awaiting" || p === "proposed" || p === "disputed"],
  ["settled", "Settled", (p) => p === "settled"],
  ["refunding", "Refunds", (p) => p === "refunding"],
];

const PHASE_TEXT: Record<Phase, (m: MarketView) => string> = {
  open: (m) => `${countdown(m.datum.deadline - Date.now())} left`,
  closing: (m) => `${countdown(m.datum.deadline - Date.now())} left`,
  awaiting: () => "Reporter's turn",
  proposed: (m) => m.datum.status.kind === "Resolving" ? `${countdown(m.datum.status.challengeUntil - Date.now())} to challenge` : "",
  disputed: () => "Judges deciding",
  settled: (m) => m.datum.status.kind === "Finalised" ? `${m.datum.status.outcome} won · collect now` : "",
  refunding: () => "Every stake goes back",
};
const PHASE_TAG: Record<Phase, string> = {
  open: "Live", closing: "Last call", awaiting: "Result due", proposed: "Result in",
  disputed: "Disputed", settled: "Settled", refunding: "Refunds",
};

// A stable colour per market, so the same market keeps its tile everywhere.
function tileStyle(id: string): string {
  const h = parseInt(id.slice(0, 6), 16) % 360;
  return `background:linear-gradient(150deg,hsl(${h} 85% 82%),hsl(${(h + 40) % 360} 70% 66%))`;
}

function sideRow(m: MarketView, side: "Yes" | "No", p: SidePrice, ph: Phase) {
  const s = side.toLowerCase();
  const tradeable = ph === "open" || ph === "closing";
  if (tradeable) {
    const chance = p ? Math.round(p.chance * 100) : null;
    return `<div class="row">
      <span class="side ${s}">${side.toUpperCase()}</span>
      <span class="label"><b>${side}</b><u><s class="${s}-bar" style="width:${chance ?? 0}%"></s></u></span>
      <span class="x">${p ? `${p.payout.toFixed(2)}x` : ""}</span>
      ${chance !== null
        ? `<button class="pct" data-a="back" data-id="${m.marketId}" data-side="${side}" title="Put in ${chance} ₳, collect 100 ₳ if ${side} wins (before the 1% fee)">${chance}%</button>`
        : `<button class="pct none" data-a="offer" data-id="${m.marketId}" data-side="${side}">Set price</button>`}
    </div>`;
  }
  // Trading is over: show where the money sits and what happens to this side.
  const on = side === "Yes" ? m.onYes : m.onNo;
  const share = m.matched > 0n ? Number((on * 1000n) / m.matched) / 10 : 0;
  const st = m.datum.status;
  const [cls, text] =
    st.kind === "Finalised" ? (st.outcome === side ? ["won", "Won"] : ["lost", "Lost"])
    : st.kind === "Resolving" ? (st.proposed === side ? ["prop", "Reported"] : ["lost", ""])
    : st.kind === "Void" ? ["refund", "Refund"]
    : ["lost", ""];
  return `<div class="row">
    <span class="side ${s}">${side.toUpperCase()}</span>
    <span class="label"><b>${side}</b><u><s class="${s}-bar" style="width:${share}%"></s></u></span>
    <span class="x">${ada(on)}</span>
    ${text ? `<span class="pct ${cls}">${text}</span>` : `<span class="pct ghost"></span>`}
  </div>`;
}

function cardHtml(m: MarketView) {
  const ph = phase(m.datum);
  return `<article class="card" data-a="open" data-id="${m.marketId}">
    <div class="top">
      <span class="tile" style="${tileStyle(m.marketId)}">${esc(m.datum.question.replace(/^Will (the )?/i, "").charAt(0).toUpperCase())}</span>
      <div style="min-width:0">
        <h3>${esc(m.datum.question)}</h3>
        <div class="sub"><span class="st ${ph}"><i></i>${PHASE_TAG[ph]}</span><span>${esc(PHASE_TEXT[ph](m))}</span></div>
      </div>
    </div>
    <div class="rows">${sideRow(m, "Yes", m.yes, ph)}${sideRow(m, "No", m.no, ph)}</div>
    <div class="foot"><span>${m.deals ? `${ada(m.matched)} locked in ${m.deals} deal${m.deals > 1 ? "s" : ""}` : "No deals yet"}</span>
      <span>${m.offered > 0n ? `${ada(m.offered)} waiting` : ""}</span></div>
  </article>`;
}

function visible(): MarketView[] {
  if (!S.markets) return [];
  const test = TABS.find((t) => t[0] === S.tab)![2];
  const q = S.q.trim().toLowerCase();
  const list = S.markets.filter((m) => test(phase(m.datum)) && (!q || m.datum.question.toLowerCase().includes(q) || m.datum.rule.toLowerCase().includes(q)));
  const now = Date.now();
  const key: Record<Sort, (m: MarketView) => number> = {
    closing: (m) => (m.datum.deadline > now ? m.datum.deadline : 9e15 - m.datum.deadline),
    matched: (m) => -Number(m.matched),
    newest: (m) => -m.datum.deadline,
  };
  return list.sort((a, b) => key[S.sort](a) - key[S.sort](b));
}

function render() {
  const w = S.me;
  const counts = Object.fromEntries(TABS.map(([t, , f]) => [t, (S.markets ?? []).filter((m) => f(phase(m.datum))).length]));
  const list = visible();
  const focused = document.activeElement?.id === "q";
  root.innerHTML = `
  <div class="wrap">
    <header class="bar">
      <a class="logo" href="/"><img src="/logo.svg" alt=""><b>Foretell</b></a>
      <nav class="nav"><a class="on" href="/app.html">Markets</a><a href="#deals">My deals</a><a href="#new">New market</a></nav>
      <label class="search${S.searching ? " open" : ""}"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
        <input id="q" placeholder="Find a market" value="${esc(S.q)}" autocomplete="off"></label>
      <div class="right">
        <span class="net"><i></i>${esc(network)}</span>
        ${w ? `<button class="btn ghost" data-a="disconnect" title="Disconnect">${w.icon ? `<img src="${esc(w.icon)}" alt="">` : ""}${esc(shortAddr(w.address))} · ${ada(w.lovelace)}</button>`
            : `<button class="btn lime" data-a="pick">Connect wallet</button>`}
      </div>
    </header>
    <div class="tabs">${TABS.map(([t, label]) => `<button class="${S.tab === t ? "on" : ""}" data-a="tab" data-tab="${t}">${label}${S.markets ? `<span class="n">${counts[t]}</span>` : ""}</button>`).join("")}</div>
    ${S.example ? `<div class="banner"><b>EXAMPLE DATA</b> These markets are made up for designing the screen. Nothing here is on chain.</div>` : ""}
    <div class="head"><h1>Pick a side</h1>
      <div class="filters"><label class="drop"><span class="dots" aria-hidden="true"><i></i><i></i><i></i></span><select data-a="sort" aria-label="Sort">
        <option value="closing" ${S.sort === "closing" ? "selected" : ""}>Ending soonest</option>
        <option value="matched" ${S.sort === "matched" ? "selected" : ""}>Most money locked</option>
        <option value="newest" ${S.sort === "newest" ? "selected" : ""}>Furthest out</option>
      </select></label></div>
    </div>
    ${S.error ? `<div class="notice err">${esc(S.error)}</div>` : ""}
    ${!deployment.deployed && !S.example
      ? `<div class="notice"><b>Not deployed to ${esc(network)} yet.</b> The contracts are built and tested; markets show here once the preprod deployment lands.</div>`
      : S.markets === null ? `<p class="empty">Reading markets from ${esc(network)} through ${esc(chain.name)}…</p>`
      : list.length === 0 ? `<p class="empty">${S.markets.length ? "No markets match." : `No markets on ${esc(network)} yet. Open the first one.`}</p>`
      : `<div class="grid">${list.map(cardHtml).join("")}</div>`}
  </div>
  <nav class="tabbar" aria-label="App">
    <button class="on" data-a="top"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="m15.5 8.5-2 5-5 2 2-5z"/></svg>Markets</button>
    <button data-a="soon" data-what="My deals"><svg viewBox="0 0 24 24"><path d="M4 7a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v2a2 2 0 0 0 0 4v2a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-2a2 2 0 0 0 0-4z"/><path d="M14 5v12" stroke-dasharray="2 2"/></svg>My deals</button>
    <button class="${S.searching ? "lit" : ""}" data-a="search"><svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>Search</button>
    <button data-a="soon" data-what="New market"><svg viewBox="0 0 24 24"><rect x="4" y="4" width="16" height="16" rx="5"/><path d="M12 8.5v7M8.5 12h7"/></svg>New</button>
  </nav>
  ${S.toast ? `<div class="toast">${esc(S.toast)}</div>` : ""}
  ${S.picking ? pickerHtml() : ""}`;
  if (focused) { const i = document.getElementById("q") as HTMLInputElement; i.focus(); i.setSelectionRange(i.value.length, i.value.length); }
}

function pickerHtml() {
  const list = installedWallets();
  return `<div class="modal" data-a="close"><div class="sheet"><h2>Connect a wallet</h2>
    ${list.length ? list.map((x) => `<button class="wl" data-a="connect" data-id="${esc(x.id)}"><img src="${esc(x.icon)}" alt="">${esc(x.name)}</button>`).join("")
      : `<p class="empty" style="padding:8px 0;text-align:left">No Cardano wallet found in this browser. Install Lace or Eternl, switch it to ${esc(network)}, then reload.</p>`}
  </div></div>`;
}

root.addEventListener("input", (e) => {
  const t = e.target as HTMLInputElement;
  if (t.id === "q") { S.q = t.value; render(); }
});
root.addEventListener("change", (e) => {
  const t = e.target as HTMLSelectElement;
  if (t.dataset.a === "sort") { S.sort = t.value as Sort; render(); }
});
root.addEventListener("click", async (e) => {
  const el = (e.target as HTMLElement).closest<HTMLElement>("[data-a]");
  if (!el) return;
  const a = el.dataset.a;
  if (a === "close" && e.target !== el) return;
  if (a === "pick") { S.picking = true; render(); }
  if (a === "close") { S.picking = false; render(); }
  if (a === "tab") { S.tab = el.dataset.tab as Tab; render(); }
  if (a === "top") { S.searching = false; render(); scrollTo({ top: 0, behavior: "smooth" }); }
  if (a === "search") {
    S.searching = !S.searching; render();
    if (S.searching) { scrollTo({ top: 0 }); (document.getElementById("q") as HTMLInputElement).focus(); }
  }
  if (a === "soon") {
    S.toast = `${el.dataset.what} opens soon. We're building it next.`; render();
    setTimeout(() => { S.toast = null; render(); }, 2200);
  }
  if (a === "disconnect") { S.me = null; forgetWallet(); render(); }
  if (a === "connect") {
    S.picking = false; S.error = null;
    try { S.me = await connect(el.dataset.id!); } catch (err) { S.error = (err as Error).message; }
    render();
  }
  // market page and the back-a-side sheet are the next screens
});

async function load() {
  if (import.meta.env.DEV && new URLSearchParams(location.search).has("example")) {
    const ex = await import("./example");
    S.example = true;
    S.markets = viewMarkets(ex.exampleMarkets, ex.exampleOffers, ex.examplePositions);
    return render();
  }
  const c = contractFor();
  if (!c) return;
  try {
    const [markets, offers, positions] = await Promise.all([c.fetchMarkets(), c.fetchOffers(), c.fetchPositions()]);
    S.markets = viewMarkets(markets, offers.map((o) => o.datum), positions.map((p) => p.datum));
  } catch (err) {
    S.error = `Could not read markets: ${(err as Error).message}`;
    S.markets = [];
  }
  render();
}

render();
load();
setInterval(() => { if (S.markets && document.activeElement?.id !== "q") render(); }, 30_000); // countdowns
const prev = lastWallet();
if (prev && installedWallets().some((w) => w.id === prev)) {
  connect(prev).then((m) => { S.me = m; render(); }).catch(() => forgetWallet());
}

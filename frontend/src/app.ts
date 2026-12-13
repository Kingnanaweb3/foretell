import "./app.css";
import type { UTxO } from "@meshsdk/core";
import type { MarketDatum, OfferDatum, PositionDatum, Side } from "@foretell/foretell";
import {
  ada, chain, connect, contractFor, deployment, explorerTx, forgetWallet, installedWallets,
  keeperKeyHash, lastWallet, loadPrice, money, network, price, shortAddr, toLovelace, usd, waitTx, when,
  type Connected,
} from "./chain";
import { countdown, phase, viewMarkets, type MarketView, type Phase, type SidePrice } from "./odds";
import { avatar, iconTile } from "./icons";

// An event is several yes/no markets, one per outcome, whose questions read
// "<event> · <outcome>" (how Kalshi shows multi-outcome markets).
const SEP = " · ";
const split = (q: string): [string, string | null] => { const i = q.lastIndexOf(SEP); return i > 0 ? [q.slice(0, i), q.slice(i + SEP.length)] : [q, null]; };
const evHref = (title: string) => `#/e/${encodeURIComponent(title)}`;

// ── state ─────────────────────────────────────────────────────────────────
type Tab = "all" | "open" | "closing" | "result" | "settled" | "refunding";
type Sort = "closing" | "matched" | "newest";
type Raw = {
  markets: { marketId: string; utxo: UTxO; datum: MarketDatum }[];
  offers: { utxo: UTxO; datum: OfferDatum }[];
  positions: { utxo: UTxO; datum: PositionDatum }[];
};
const S = {
  me: null as Connected | null,
  picking: false,
  raw: null as Raw | null,
  markets: null as MarketView[] | null,
  error: null as string | null,
  example: false,
  tab: "all" as Tab,
  sort: "closing" as Sort,
  q: "",
  searching: false,
  toast: null as string | null,
  busy: null as string | null,       // a transaction in flight
  lastTx: null as { label: string; hash: string } | null,
};
const root = document.getElementById("app")!;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const route = () => location.hash.replace(/^#\/?/, "");
const hidden = new Set(deployment.hiddenMarkets ?? []);
const short = (k: string) => (S.me && k === S.me.keyHash ? "You" : k === keeperKeyHash ? "Keeper" : `${k.slice(0, 6)}…${k.slice(-4)}`);

// ── labels ────────────────────────────────────────────────────────────────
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
  proposed: (m) => m.datum.status.kind === "Resolving"
    ? (Date.now() < m.datum.status.challengeUntil ? `${countdown(m.datum.status.challengeUntil - Date.now())} to challenge` : "Ready to confirm") : "",
  disputed: () => "Judges deciding",
  settled: (m) => m.datum.status.kind === "Finalised" ? `${m.datum.status.outcome} won · collect now` : "",
  refunding: () => "Every stake goes back",
};
const PHASE_TAG: Record<Phase, string> = {
  open: "Live", closing: "Last call", awaiting: "Result due", proposed: "Result in",
  disputed: "Disputed", settled: "Settled", refunding: "Refunds",
};
function tileStyle(id: string): string {
  const h = parseInt(id.slice(0, 6), 16) % 360;
  return `background:linear-gradient(150deg,hsl(${h} 85% 82%),hsl(${(h + 40) % 360} 70% 66%))`;
}
const tile = (m: MarketView, big = false) => iconTile(`${m.datum.question} ${m.datum.rule}`, big ? "big" : "");
void tileStyle;

// ── list ──────────────────────────────────────────────────────────────────
function sideRow(m: MarketView, side: Side, p: SidePrice, ph: Phase) {
  const s = side.toLowerCase();
  if (ph === "open" || ph === "closing") {
    const chance = p ? Math.round(p.chance * 100) : null;
    return `<div class="row">
      <span class="side ${s}">${side.toUpperCase()}</span>
      <span class="label"><b>${side}</b><u><s class="${s}-bar" style="width:${chance ?? 0}%"></s></u></span>
      <span class="x">${p ? `${p.payout.toFixed(2)}x` : ""}</span>
      ${chance !== null
        ? `<span class="pct${p!.last ? " last" : ""}" title="${p!.last ? "Last deal's price; no open offer right now" : `Put in ${chance}, collect 100 if ${side} wins (before the 1% fee)`}">${chance}%</span>`
        : `<span class="pct none">Set price</span>`}
    </div>`;
  }
  const on = side === "Yes" ? m.onYes : m.onNo;
  const share = m.matched > 0n ? Number((on * 1000n) / m.matched) / 10 : 0;
  const st = m.datum.status;
  const [cls, text] =
    st.kind === "Finalised" ? (st.outcome === side ? ["won", "Won"] : ["lost", "Lost"])
    : st.kind === "Resolving" ? (st.proposed === side ? ["prop", "Reported"] : ["lost", ""])
    : st.kind === "Void" ? ["refund", "Refund"] : ["lost", ""];
  return `<div class="row">
    <span class="side ${s}">${side.toUpperCase()}</span>
    <span class="label"><b>${side}</b><u><s class="${s}-bar" style="width:${share}%"></s></u></span>
    <span class="x">${usd(on)}</span>
    ${text ? `<span class="pct ${cls}">${text}</span>` : `<span class="pct ghost"></span>`}
  </div>`;
}
function cardHtml(m: MarketView) {
  const ph = phase(m.datum);
  return `<a class="card" href="#/m/${m.marketId}">
    <div class="top">${tile(m)}
      <div style="min-width:0"><h3>${esc(m.datum.question)}</h3>
        <div class="sub"><span class="st ${ph}"><i></i>${PHASE_TAG[ph]}</span><span>${esc(PHASE_TEXT[ph](m))}</span></div></div>
    </div>
    <div class="rows">${sideRow(m, "Yes", m.yes, ph)}${sideRow(m, "No", m.no, ph)}</div>
    <div class="foot"><span>${m.deals ? `${usd(m.matched)} locked in ${m.deals} deal${m.deals > 1 ? "s" : ""}` : "No deals yet"}</span>
      <span>${m.offered > 0n ? `${usd(m.offered)} waiting` : ""}</span></div>
  </a>`;
}
function eventRow(m: MarketView) {
  const label = split(m.datum.question)[1] ?? m.datum.question, ph = phase(m.datum);
  const tradeable = ph === "open" || ph === "closing", p = m.yes;
  const chance = p ? Math.round(p.chance * 100) : null;
  const st = m.datum.status;
  const right = !tradeable
    ? (st.kind === "Finalised" ? `<span class="pct ${st.outcome === "Yes" ? "won" : "lost"}">${st.outcome === "Yes" ? "Won" : "Lost"}</span>`
      : st.kind === "Void" ? `<span class="pct refund">Refund</span>` : `<span class="pct ghost"></span>`)
    : chance !== null ? `<span class="pct${p!.last ? " last" : ""}" title="${p!.last ? "Last deal's price" : "Best open offer"}">${chance}%</span>` : `<span class="pct none">Set price</span>`;
  return `<a class="row ev" href="#/m/${m.marketId}">${avatar(label)}
    <span class="label"><b>${esc(label)}</b><u><s class="yes-bar" style="width:${chance ?? 0}%"></s></u></span>
    <span class="x">${p ? `${p.payout.toFixed(2)}x` : ""}</span>${right}</a>`;
}
function eventCard(title: string, ms: MarketView[], all = false) {
  const sorted = [...ms].sort((a, b) => (b.yes?.chance ?? -1) - (a.yes?.chance ?? -1));
  const first = sorted[0], ph = phase(first.datum);
  const locked = ms.reduce((t, m) => t + m.matched, 0n), deals = ms.reduce((t, m) => t + m.deals, 0);
  const shown = all ? sorted : sorted.slice(0, 4);
  return `<div class="card event">
    <a class="top" href="${evHref(title)}">${iconTile(`${title} ${first.datum.rule}`)}
      <div style="min-width:0"><h3>${esc(title)}</h3>
        <div class="sub"><span class="st ${ph}"><i></i>${PHASE_TAG[ph]}</span><span>${esc(PHASE_TEXT[ph](first))}</span></div></div></a>
    <div class="rows">${shown.map(eventRow).join("")}</div>
    <div class="foot"><span>${deals ? `${usd(locked)} locked in ${deals} deal${deals > 1 ? "s" : ""}` : "No deals yet"}</span>
      <span>${sorted.length > shown.length ? `<a class="lnk" href="${evHref(title)}">+${sorted.length - shown.length} more</a>` : `${ms.length} outcome${ms.length > 1 ? "s" : ""}`}</span></div>
  </div>`;
}
/** The list as cards: lone markets, and events with their outcomes grouped. */
function cards(list: MarketView[]): string {
  const out: string[] = [], seen = new Set<string>();
  for (const m of list) {
    const [title, outcome] = split(m.datum.question);
    if (outcome === null) { out.push(cardHtml(m)); continue; }
    if (seen.has(title)) continue;
    seen.add(title);
    out.push(eventCard(title, list.filter((x) => split(x.datum.question)[0] === title)));
  }
  return out.join("");
}
function outcomeLine(m: MarketView) {
  const label = split(m.datum.question)[1] ?? m.datum.question, ph = phase(m.datum), st = m.datum.status;
  const tradeable = ph === "open" || ph === "closing";
  const chance = m.yes ? Math.round(m.yes.chance * 100) : null;
  const btn = (side: Side, p: SidePrice) => `<a class="ob ${side.toLowerCase()}" href="#/m/${m.marketId}" title="${p ? (p.last ? "Last deal's price" : "Best open offer") : "No offer yet: set your own price"}">${side}${p ? ` ${Math.round(p.chance * 100)}¢` : ""}</a>`;
  const end = tradeable ? `${btn("Yes", m.yes)}${btn("No", m.no)}`
    : st.kind === "Finalised" ? `<span class="pct ${st.outcome === "Yes" ? "won" : "lost"}">${st.outcome === "Yes" ? "Won" : "Lost"}</span>`
    : st.kind === "Void" ? `<span class="pct refund">Refund</span>` : `<span class="muted">Being settled</span>`;
  return `<div class="oline">${avatar(label)}<a class="on" href="#/m/${m.marketId}"><b>${esc(label)}</b>
      <span class="muted">${m.deals ? `${usd(m.matched)} locked` : "No deals yet"}${m.offered > 0n ? ` · ${usd(m.offered)} waiting` : ""}</span></a>
    <span class="oc">${chance !== null ? `${chance}%` : "–"}</span><span class="obs">${end}</span></div>`;
}
function eventView(title: string) {
  const ms = (S.markets ?? []).filter((m) => split(m.datum.question)[0] === title);
  if (!ms.length) return S.markets === null ? `<p class="empty">Reading the event…</p>` : `<p class="empty">Event not found. <a class="lnk" href="#/">Back to markets</a></p>`;
  const d = ms[0].datum, ph = phase(d);
  const sorted = [...ms].sort((a, b) => (b.yes?.chance ?? -1) - (a.yes?.chance ?? -1));
  const locked = ms.reduce((t, m) => t + m.matched, 0n);
  return `<a class="back" href="#/">← Markets</a>
    <div class="m-head">${iconTile(`${title} ${d.rule}`, "big")}<div><h1 class="m-q">${esc(title)}</h1>
      <div class="sub"><span class="st ${ph}"><i></i>${PHASE_TAG[ph]}</span><span class="muted">${ms.length} outcome${ms.length > 1 ? "s" : ""} · ${usd(locked)} locked · trading closes ${esc(when(d.deadline))}</span></div></div></div>
    <div class="m-grid"><div class="m-main">
      <section class="panel otable"><div class="ohead"><span>Outcome</span><span>Chance</span><span></span></div>${sorted.map(outcomeLine).join("")}</section>
      <section class="panel"><h2>How it settles</h2><p>Each outcome is its own market. Back an outcome to win if it is the answer; the reporter settles every outcome from the same source.</p>
        <p class="rule">${esc(d.rule.replace(/^Yes if the answer is "[^"]*", that is, /, "Yes for the outcome where "))}</p></section></div>
      <aside class="m-side"><section class="panel"><h2>Pick an outcome</h2><p>Yes backs that outcome. No backs every other answer. The price in cents is what you put in to collect $1 if you win, before the 1% fee.</p></section></aside></div>`;
}
function visible(): MarketView[] {
  if (!S.markets) return [];
  const test = TABS.find((t) => t[0] === S.tab)![2];
  const q = S.q.trim().toLowerCase();
  const now = Date.now();
  const key: Record<Sort, (m: MarketView) => number> = {
    closing: (m) => (m.datum.deadline > now ? m.datum.deadline : 9e15 - m.datum.deadline),
    matched: (m) => -Number(m.matched),
    newest: (m) => -m.datum.deadline,
  };
  return S.markets.filter((m) => test(phase(m.datum)) && (!q || m.datum.question.toLowerCase().includes(q) || m.datum.rule.toLowerCase().includes(q)))
    .sort((a, b) => key[S.sort](a) - key[S.sort](b));
}
function listView() {
  const counts = Object.fromEntries(TABS.map(([t, , f]) => [t, (S.markets ?? []).filter((m) => f(phase(m.datum))).length]));
  const list = visible();
  return `
    <div class="tabs">${TABS.map(([t, label]) => `<button class="${S.tab === t ? "on" : ""}" data-a="tab" data-tab="${t}">${label}${S.markets ? `<span class="n">${counts[t]}</span>` : ""}</button>`).join("")}</div>
    ${S.example ? `<div class="banner"><b>EXAMPLE DATA</b> These markets are made up for designing the screen. Nothing here is on chain.</div>` : ""}
    <div class="head"><h1>Pick a side</h1>
      <div class="filters"><label class="drop"><span class="dots" aria-hidden="true"><i></i><i></i><i></i></span><select data-a="sort" aria-label="Sort">
        <option value="closing" ${S.sort === "closing" ? "selected" : ""}>Ending soonest</option>
        <option value="matched" ${S.sort === "matched" ? "selected" : ""}>Most money locked</option>
        <option value="newest" ${S.sort === "newest" ? "selected" : ""}>Furthest out</option>
      </select></label></div>
    </div>
    ${!deployment.deployed && !S.example ? `<div class="notice"><b>Not deployed to ${esc(network)} yet.</b></div>`
      : S.markets === null ? `<p class="empty">Reading markets from ${esc(network)} through ${esc(chain.name)}…</p>`
      : list.length === 0 ? `<p class="empty">${S.markets.length ? "No markets match." : `No markets on ${esc(network)} yet. <a class="lnk" href="#/new">Open the first one.</a>`}</p>`
      : `<div class="grid">${cards(list)}</div>`}`;
}

// ── market page ───────────────────────────────────────────────────────────
const opposite = (s: Side): Side => (s === "Yes" ? "No" : "Yes");
function marketView(id: string) {
  const m = S.markets?.find((x) => x.marketId === id);
  if (!m) return S.markets === null ? `<p class="empty">Reading the market…</p>` : `<p class="empty">Market not found. <a class="lnk" href="#/">Back to markets</a></p>`;
  const d = m.datum, ph = phase(d), now = Date.now();
  const offers = (S.raw?.offers ?? []).filter((o) => o.datum.market === id && o.datum.expiry > now);
  const deals = (S.raw?.positions ?? []).filter((p) => p.datum.market === id);
  const tradeable = ph === "open" || ph === "closing";
  const me = S.me?.keyHash;
  const iAmReporter = me === d.resolver;

  const offerRow = (o: { utxo: UTxO; datum: OfferDatum }) => {
    const back = opposite(o.datum.makerSide);
    const pot = o.datum.makerStake + o.datum.takerStake;
    const chance = Math.round((Number(o.datum.takerStake) / Number(pot)) * 100);
    const mine = me === o.datum.maker;
    const ref = `${o.utxo.input.txHash}#${o.utxo.input.outputIndex}`;
    return `<div class="offer">
      <span class="side ${back.toLowerCase()}">${back.toUpperCase()}</span>
      <div class="o-text"><b>Back ${back}: put in ${usd(o.datum.takerStake)}, collect ${usd(pot)}</b>
        <span>${chance}% · ${(Number(pot) / Number(o.datum.takerStake)).toFixed(2)}x · offered by ${short(o.datum.maker)} on ${o.datum.makerSide}</span></div>
      ${mine ? `<button class="btn sm ghost" data-a="cancel" data-ref="${ref}">Cancel</button>`
        : `<button class="btn sm lime" data-a="take" data-ref="${ref}" ${tradeable ? "" : "disabled"}>Take</button>`}
    </div>`;
  };
  const dealRow = (p: { utxo: UTxO; datum: PositionDatum }) => {
    const pd = p.datum, pot = pd.yesStake + pd.noStake;
    const ref = `${p.utxo.input.txHash}#${p.utxo.input.outputIndex}`;
    const st = d.status;
    const winner = st.kind === "Finalised" ? (st.outcome === "Yes" ? pd.yesParty : pd.noParty) : null;
    const action = st.kind === "Finalised"
      ? (winner === me ? `<button class="btn sm lime" data-a="claim" data-ref="${ref}">Collect ${usd(pot - (pot * BigInt(deployment.feeBps)) / 10000n)}</button>`
        : `<span class="muted">${short(winner!)} collects</span>`)
      : st.kind === "Void" ? `<button class="btn sm ghost" data-a="refund" data-ref="${ref}">Refund both</button>` : `<span class="muted">Locked</span>`;
    return `<div class="deal"><div><b>${short(pd.yesParty)}</b> on Yes ${usd(pd.yesStake)} <span class="vs">vs</span> <b>${short(pd.noParty)}</b> on No ${usd(pd.noStake)}</div>
      <div class="deal-r"><span class="muted">pot ${usd(pot)}</span>${action}</div></div>`;
  };

  // what can be done about the result right now
  let settle = "";
  const st = d.status;
  if (st.kind === "Open" && now >= d.deadline && now < d.resolveBy) {
    settle = iAmReporter
      ? `<p>Trading is closed. You are the reporter: say what happened. You post a ${usd(d.bond)} bond, and anyone can challenge during the window.</p>
         <div class="seg"><label>Challenge window <select id="cw"><option value="300000">5 minutes (testing)</option><option value="3600000">1 hour</option><option value="86400000" selected>24 hours</option></select></label></div>
         <div class="two"><button class="btn lime" data-a="propose" data-side="Yes">Report Yes</button><button class="btn blue" data-a="propose" data-side="No">Report No</button></div>`
      : `<p>Trading is closed. Waiting for the reporter (${short(d.resolver)}) to report the result.</p>`;
  } else if (st.kind === "Resolving") {
    settle = now < st.challengeUntil
      ? `<p><b>Reported: ${st.proposed}.</b> Anyone who disagrees can challenge in the next ${countdown(st.challengeUntil - now)} by matching the ${usd(d.bond)} bond. The judges then decide.</p>
         <button class="btn ghost" data-a="challenge">Challenge this result</button>`
      : `<p><b>Reported: ${st.proposed}.</b> Nobody challenged. The keeper confirms it within a minute or two, or anyone can do it now.</p>
         <button class="btn lime" data-a="confirm">Confirm ${st.proposed}</button>`;
  } else if (st.kind === "Disputed") {
    const judge = me && d.committee.includes(me);
    settle = `<p><b>Disputed.</b> ${d.quorum} of ${d.committee.length} judges must sign the outcome.</p>` +
      (judge && d.quorum === 1 ? `<div class="two"><button class="btn lime" data-a="decide" data-side="Yes">Decide Yes</button><button class="btn blue" data-a="decide" data-side="No">Decide No</button></div>`
        : judge ? `<p class="muted">This market needs ${d.quorum} judge signatures together.</p>` : "");
  } else if (st.kind === "Finalised") {
    settle = `<p><b>${st.outcome} won.</b> Each winner collects their pot, minus the ${deployment.feeBps / 100}% fee.</p>`;
  } else if (st.kind === "Void") {
    settle = `<p><b>Voided.</b> Every deal is refunded in full, with no fee. Anyone can send a refund.</p>`;
  }
  if ((st.kind === "Open" || st.kind === "Disputed") && now >= d.resolveBy) {
    settle = `<p>The settle-by date has passed. The keeper voids this market automatically, or anyone can do it now and every stake goes back.</p>
      <button class="btn ghost" data-a="expire">Void and refund</button>`;
  }

  const p = price.usd !== null;
  const [evTitle, outcome] = split(d.question);
  return `
    <a class="back" href="${outcome ? evHref(evTitle) : "#/"}">← ${outcome ? esc(evTitle) : "Markets"}</a>
    <div class="m-head">${tile(m, true)}<div>
      ${outcome ? `<div class="eyebrow">${esc(evTitle)}</div>` : ""}
      <h1 class="m-q">${esc(outcome ?? d.question)}</h1>
      <div class="sub"><span class="st ${ph}"><i></i>${PHASE_TAG[ph]}</span><span>${esc(PHASE_TEXT[ph](m))}</span></div></div></div>
    <div class="m-grid">
      <div class="m-main">
        <section class="panel"><h2>How it settles</h2><p class="rule">${esc(d.rule)}</p>
          <dl class="facts">
            <div><dt>Trading closes</dt><dd>${esc(when(d.deadline))}</dd></div>
            <div><dt>Settle by</dt><dd>${esc(when(d.resolveBy))}</dd></div>
            <div><dt>Reporter</dt><dd>${short(d.resolver)}</dd></div>
            <div><dt>Judges</dt><dd>${d.committee.map(short).join(", ")} · ${d.quorum} needed</dd></div>
            <div><dt>Bond</dt><dd>${money(d.bond)}</dd></div>
            <div><dt>Market id</dt><dd class="mono">${id.slice(0, 10)}…</dd></div>
          </dl></section>
        <section class="panel"><h2>Open offers <span class="count">${offers.length}</span></h2>
          ${offers.length ? offers.map(offerRow).join("") : `<p class="muted">No open offers. Set the first price.</p>`}</section>
        <section class="panel"><h2>Deals <span class="count">${deals.length}</span></h2>
          ${deals.length ? deals.map(dealRow).join("") : `<p class="muted">No deals yet.</p>`}</section>
      </div>
      <aside class="m-side">
        ${settle ? `<section class="panel settle"><h2>Result</h2>${settle}</section>` : ""}
        ${tradeable ? `<section class="panel"><h2>Set your own price</h2>
          <form id="offer-form" class="form">
            <div class="seg2"><input type="radio" name="side" id="sy" value="Yes" checked><label for="sy">Yes</label><input type="radio" name="side" id="sn" value="No"><label for="sn">No</label></div>
            <label>You put in (${p ? "$" : "₳"})<input name="mine" type="number" min="1" step="any" value="${p ? 10 : 20}" required></label>
            <label>They put in (${p ? "$" : "₳"})<input name="theirs" type="number" min="1" step="any" value="${p ? 10 : 20}" required></label>
            <p class="calc" id="calc"></p>
            <button class="btn lime wide" type="submit">Post offer</button>
          </form></section>` : ""}
      </aside>
    </div>`;
}
function updateCalc() {
  const f = document.getElementById("offer-form") as HTMLFormElement | null;
  const out = document.getElementById("calc");
  if (!f || !out) return;
  const fd = new FormData(f);
  const mine = toLovelace(Number(fd.get("mine"))), theirs = toLovelace(Number(fd.get("theirs")));
  if (mine <= 0n || theirs <= 0n) { out.textContent = ""; return; }
  const pot = mine + theirs, side = String(fd.get("side"));
  out.innerHTML = `You back <b>${side}</b> at ${Math.round((Number(mine) / Number(pot)) * 100)}%. If ${side} wins you collect ${usd(pot)} (${(Number(pot) / Number(mine)).toFixed(2)}x). Locks ${ada(mine)} until someone takes it or you cancel.`;
}

// ── new market ────────────────────────────────────────────────────────────
const localInput = (ms: number) => { const d = new Date(ms - new Date().getTimezoneOffset() * 60000); return d.toISOString().slice(0, 16); };
function newView() {
  const now = Date.now();
  return `
    <a class="back" href="#/">← Markets</a>
    <h1 class="page-h">Open a market</h1>
    <p class="lead">Say exactly what makes it Yes and where the answer comes from. You are the reporter; the judges settle any dispute.</p>
    <form id="new-form" class="form panel wide-form">
      <label>Question or event<input name="q" maxlength="120" required placeholder="Will it snow in New York's Central Park on Christmas Day 2026?"></label>
      <label>Outcomes <span class="muted">(optional: 2 to 6, one per line, for an event like "Who wins…". Leave empty for Yes / No.)</span>
        <textarea name="outs" rows="3" placeholder="Nvidia&#10;Microsoft&#10;Apple"></textarea></label>
      <label>Yes if… <span class="muted">(for an event: how the winning outcome is decided)</span><input name="cond" required placeholder="NOAA records at least 0.1 inch of snow in Central Park on 25 Dec 2026"></label>
      <label>Named source<input name="src" required placeholder="NOAA daily climate report for Central Park (weather.gov/okx)"></label>
      <div class="two">
        <label>Trading closes<input name="dl" type="datetime-local" value="${localInput(now + 15 * 60000)}" required></label>
        <label>Settle by<input name="rb" type="datetime-local" value="${localInput(now + 3 * 3600000)}" required></label>
      </div>
      <div class="two">
        <label>Bond the reporter posts (${price.usd !== null ? "$" : "₳"})<input name="bond" type="number" min="1" step="any" value="${price.usd !== null ? 5 : 10}" required></label>
        <label>Judges<select name="judges"><option value="me-keeper" selected>You and the Foretell keeper (1 needed)</option><option value="me">Only you (1 needed)</option></select></label>
      </div>
      <p class="muted small">For a quick test, close trading a few minutes from now and pick a 5 minute challenge window when you report. Opening a market locks 5 ₳, returned when it closes.</p>
      <button class="btn lime wide" type="submit">Open market</button>
    </form>`;
}

// ── my deals ──────────────────────────────────────────────────────────────
function dealsView() {
  if (!S.me) return `<h1 class="page-h">My deals</h1><div class="notice">Connect a wallet to see your deals and offers. <button class="btn sm lime" data-a="pick">Connect wallet</button></div>`;
  const me = S.me.keyHash;
  const mk = (id: string) => S.markets?.find((m) => m.marketId === id);
  const pos = (S.raw?.positions ?? []).filter((p) => p.datum.yesParty === me || p.datum.noParty === me);
  const offs = (S.raw?.offers ?? []).filter((o) => o.datum.maker === me);
  const reporting = (S.markets ?? []).filter((m) => m.datum.resolver === me && m.datum.status.kind === "Open" && Date.now() >= m.datum.deadline);
  const row = (id: string, body: string, action: string) => {
    const m = mk(id);
    return `<div class="deal"><div><a class="lnk" href="#/m/${id}">${esc(m?.datum.question ?? id.slice(0, 12))}</a><div class="muted">${body}</div></div><div class="deal-r">${action}</div></div>`;
  };
  return `
    <h1 class="page-h">My deals</h1>
    ${reporting.length ? `<section class="panel settle"><h2>Waiting for your report</h2>${reporting.map((m) => row(m.marketId, "Trading closed. You are the reporter.", `<a class="btn sm lime" href="#/m/${m.marketId}">Report</a>`)).join("")}</section>` : ""}
    <section class="panel"><h2>Deals <span class="count">${pos.length}</span></h2>
      ${pos.length ? pos.map((p) => {
        const m = mk(p.datum.market), side: Side = p.datum.yesParty === me ? "Yes" : "No";
        const mine = side === "Yes" ? p.datum.yesStake : p.datum.noStake, pot = p.datum.yesStake + p.datum.noStake;
        const ref = `${p.utxo.input.txHash}#${p.utxo.input.outputIndex}`, st = m?.datum.status;
        const act = st?.kind === "Finalised" ? (st.outcome === side ? `<button class="btn sm lime" data-a="claim" data-ref="${ref}">Collect ${usd(pot - (pot * BigInt(deployment.feeBps)) / 10000n)}</button>` : `<span class="muted">Lost</span>`)
          : st?.kind === "Void" ? `<button class="btn sm ghost" data-a="refund" data-ref="${ref}">Refund</button>` : `<span class="muted">${m ? PHASE_TAG[phase(m.datum)] : ""}</span>`;
        return row(p.datum.market, `You backed ${side} with ${usd(mine)} · pot ${usd(pot)}`, act);
      }).join("") : `<p class="muted">No deals yet. Take an offer on any market.</p>`}</section>
    <section class="panel"><h2>My open offers <span class="count">${offs.length}</span></h2>
      ${offs.length ? offs.map((o) => row(o.datum.market, `You back ${o.datum.makerSide} with ${usd(o.datum.makerStake)} against ${usd(o.datum.takerStake)}`,
        `<button class="btn sm ghost" data-a="cancel" data-ref="${o.utxo.input.txHash}#${o.utxo.input.outputIndex}">Cancel</button>`)).join("") : `<p class="muted">No open offers.</p>`}</section>`;
}

// ── shell ─────────────────────────────────────────────────────────────────
function render() {
  const w = S.me, r = route();
  const page = r.startsWith("m/") ? marketView(r.slice(2)) : r.startsWith("e/") ? eventView(decodeURIComponent(r.slice(2)))
    : r === "new" ? newView() : r === "deals" ? dealsView() : listView();
  const focused = document.activeElement?.id === "q";
  const keep = captureForms();
  root.innerHTML = `
  <div class="wrap">
    <header class="bar">
      <a class="logo" href="/"><img src="/logo.svg" alt=""><b>Foretell</b></a>
      <nav class="nav"><a class="${r === "" || r.startsWith("m/") ? "on" : ""}" href="#/">Markets</a><a class="${r === "deals" ? "on" : ""}" href="#/deals">My deals</a><a class="${r === "new" ? "on" : ""}" href="#/new">New market</a></nav>
      <label class="search${S.searching ? " open" : ""}"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
        <input id="q" placeholder="Find a market" value="${esc(S.q)}" autocomplete="off"></label>
      <div class="right">
        <span class="net"><i></i>${esc(network)}</span>
        ${w ? `<button class="btn ghost" data-a="disconnect" title="Disconnect">${w.icon ? `<img src="${esc(w.icon)}" alt="">` : ""}${esc(shortAddr(w.address))} · ${usd(w.lovelace)}</button>`
            : `<button class="btn lime" data-a="pick">Connect wallet</button>`}
      </div>
    </header>
    ${S.error ? `<div class="notice err">${esc(S.error)} <button class="x-btn" data-a="dismiss">×</button></div>` : ""}
    ${page}
    <p class="fineprint">Stakes settle in ADA on Cardano ${esc(network)}. Dollar amounts use the live ADA price${price.usd ? ` ($${price.usd.toFixed(4)})` : ""}. Test ADA has no real value.</p>
  </div>
  <nav class="tabbar" aria-label="App">
    <a class="${r === "" || r.startsWith("m/") ? "on" : ""}" href="#/"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="m15.5 8.5-2 5-5 2 2-5z"/></svg>Markets</a>
    <a class="${r === "deals" ? "on" : ""}" href="#/deals"><svg viewBox="0 0 24 24"><path d="M4 7a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v2a2 2 0 0 0 0 4v2a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-2a2 2 0 0 0 0-4z"/></svg>My deals</a>
    <button class="${S.searching ? "lit" : ""}" data-a="search"><svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>Search</button>
    <a class="${r === "new" ? "on" : ""}" href="#/new"><svg viewBox="0 0 24 24"><rect x="4" y="4" width="16" height="16" rx="5"/><path d="M12 8.5v7M8.5 12h7"/></svg>New</a>
  </nav>
  ${S.busy ? `<div class="busy"><div class="spin"></div><div><b>${esc(S.busy)}</b><span>Check your wallet to sign. Then it takes about 20 to 60 seconds to land on chain.</span></div></div>` : ""}
  ${S.toast ? `<div class="toast">${S.toast}</div>` : ""}
  ${S.picking ? pickerHtml() : ""}`;
  restoreForms(keep);
  updateCalc();
  if (focused) { const i = document.getElementById("q") as HTMLInputElement; i.focus(); i.setSelectionRange(i.value.length, i.value.length); }
}
// keep what the user typed across re-renders (countdowns re-render every 30 s)
function captureForms() {
  const out: Record<string, Record<string, string>> = {};
  document.querySelectorAll<HTMLFormElement>("form[id]").forEach((f) => {
    out[f.id] = {};
    f.querySelectorAll<HTMLInputElement>("input,select,textarea").forEach((el) => {
      if (el.type === "radio") { if (el.checked) out[f.id][el.name] = el.value; } else out[f.id][el.name] = el.value;
    });
  });
  return out;
}
function restoreForms(k: Record<string, Record<string, string>>) {
  for (const [id, vals] of Object.entries(k)) {
    const f = document.getElementById(id) as HTMLFormElement | null;
    if (!f) continue;
    f.querySelectorAll<HTMLInputElement>("input,select,textarea").forEach((el) => {
      if (!(el.name in vals)) return;
      if (el.type === "radio") el.checked = el.value === vals[el.name]; else el.value = vals[el.name];
    });
  }
}
function pickerHtml() {
  const list = installedWallets();
  return `<div class="modal" data-a="close"><div class="sheet"><h2>Connect a wallet</h2>
    ${list.length ? list.map((x) => `<button class="wl" data-a="connect" data-id="${esc(x.id)}"><img src="${esc(x.icon)}" alt="">${esc(x.name)}</button>`).join("")
      : `<p class="empty" style="padding:8px 0;text-align:left">No Cardano wallet found in this browser. Install Lace or Eternl, switch it to ${esc(network)}, then reload.</p>`}
  </div></div>`;
}
function toast(html: string, ms = 5000) { S.toast = html; render(); setTimeout(() => { if (S.toast === html) { S.toast = null; render(); } }, ms); }

// ── transactions ──────────────────────────────────────────────────────────
type Built = { sign(): Promise<unknown>; submit(): Promise<unknown>; txHash: string };
function friendly(e: unknown): string {
  const m = e instanceof Error ? e.message : typeof e === "string" ? e : JSON.stringify(e);
  if (/declin|reject|cancel|user/i.test(m) && /sign|refus|declin|reject|cancel/i.test(m)) return "You declined to sign in your wallet. Nothing was sent.";
  if (/collateral/i.test(m)) return "Your wallet needs collateral for contract transactions. In Lace or Eternl, turn on Collateral in settings (it sets aside 5 tADA), then try again.";
  if (/insufficient|not enough|UTxO Balance|BalanceInsufficient/i.test(m)) return "Not enough test ADA in this wallet. Get some from the Cardano faucet (preprod), then try again.";
  return `The transaction did not go through: ${m.slice(0, 220)}`;
}
async function act(label: string, build: (c: NonNullable<ReturnType<typeof contractFor>>) => Promise<Built>, then?: () => void) {
  if (!S.me) { S.picking = true; return render(); }
  const c = contractFor(S.me.wallet);
  if (!c) return;
  S.error = null; S.busy = `${label}…`; render();
  try {
    const built = await build(c);
    await built.sign();
    await built.submit();
    S.busy = `${label}: sent, waiting for the chain`; render();
    await waitTx(built.txHash);
    S.lastTx = { label, hash: built.txHash };
    await load();
    S.me = await connect(S.me.id).catch(() => S.me);
    then?.();
    toast(`${esc(label)} confirmed. <a class="lnk" href="${explorerTx(built.txHash)}" target="_blank" rel="noopener">View on Cardanoscan</a>`, 9000);
  } catch (e) {
    S.error = friendly(e);
  } finally {
    S.busy = null; render();
  }
}
const findUtxo = <T extends { utxo: UTxO }>(list: T[] | undefined, ref: string) =>
  list?.find((x) => `${x.utxo.input.txHash}#${x.utxo.input.outputIndex}` === ref);

// ── events ────────────────────────────────────────────────────────────────
root.addEventListener("input", (e) => {
  const t = e.target as HTMLInputElement;
  if (t.id === "q") { S.q = t.value; if (route() !== "") location.hash = "#/"; render(); }
  if (t.closest("#offer-form")) updateCalc();
});
root.addEventListener("change", (e) => {
  const t = e.target as HTMLSelectElement;
  if (t.dataset.a === "sort") { S.sort = t.value as Sort; render(); }
  if (t.closest("#offer-form")) updateCalc();
});
root.addEventListener("submit", (e) => {
  const f = e.target as HTMLFormElement;
  e.preventDefault();
  const fd = new FormData(f);
  if (f.id === "offer-form") {
    const id = route().slice(2), m = S.markets?.find((x) => x.marketId === id);
    if (!m) return;
    const mine = toLovelace(Number(fd.get("mine"))), theirs = toLovelace(Number(fd.get("theirs")));
    if (mine < 2_000_000n || theirs < 2_000_000n) { S.error = "Each side must put in at least 2 ₳."; return render(); }
    const side = String(fd.get("side")) as Side;
    act(`Post offer on ${side}`, (c) => c.postOffer({ market: id, makerSide: side, makerStake: mine, takerStake: theirs, expiry: m.datum.deadline }));
  }
  if (f.id === "new-form") {
    const q = String(fd.get("q")).trim(), cond = String(fd.get("cond")).trim().replace(/\.$/, ""), src = String(fd.get("src")).trim().replace(/\.$/, "");
    const dl = new Date(String(fd.get("dl"))).getTime(), rb = new Date(String(fd.get("rb"))).getTime();
    const bond = toLovelace(Number(fd.get("bond")));
    if (!q || !cond || !src) { S.error = "Fill in the question, the Yes condition and the named source."; return render(); }
    if (!(dl > Date.now() + 3 * 60000)) { S.error = "Trading must close at least 3 minutes from now."; return render(); }
    if (!(rb > dl + 10 * 60000)) { S.error = "Settle by must be at least 10 minutes after trading closes."; return render(); }
    if (bond < 1_000_000n) { S.error = "The bond must be at least 1 ₳."; return render(); }
    if (!S.me) { S.picking = true; return render(); }
    const me = S.me.keyHash;
    const committee = String(fd.get("judges")) === "me" || !keeperKeyHash ? [me] : [me, keeperKeyHash];
    const outs = String(fd.get("outs") ?? "").split("\n").map((x) => x.trim()).filter(Boolean);
    if (outs.length === 1 || outs.length > 6) { S.error = "List 2 to 6 outcomes, one per line, or leave it empty for Yes / No."; return render(); }
    if (outs.length >= 2) {
      // an event: one market per outcome, each its own transaction and signature
      (async () => {
        for (const [i, label] of outs.entries()) {
          await act(`Open outcome ${i + 1} of ${outs.length}: ${label}`, async (c) => (await c.createMarket(deployment.settings!, {
            question: `${q} · ${label}`, rule: `Yes if the answer is "${label}", that is, ${cond}, otherwise No. Source: ${src}.`,
            deadline: dl, resolveBy: rb, resolver: me, committee, quorum: 1, bond,
          })).built);
          if (S.error) return;
        }
        location.hash = evHref(q);
      })();
      return;
    }
    let created = "";
    act("Open market", async (c) => {
      const r = await c.createMarket(deployment.settings!, {
        question: q, rule: `Yes if ${cond}, otherwise No. Source: ${src}.`,
        deadline: dl, resolveBy: rb, resolver: me, committee, quorum: 1, bond,
      });
      created = r.marketId;
      return r.built;
    }, () => { if (created) location.hash = `#/m/${created}`; });
  }
});
root.addEventListener("click", async (e) => {
  const el = (e.target as HTMLElement).closest<HTMLElement>("[data-a]");
  if (!el) return;
  const a = el.dataset.a, ref = el.dataset.ref ?? "", id = route().startsWith("m/") ? route().slice(2) : "";
  if (a === "close" && e.target !== el) return;
  if (a === "pick") { S.picking = true; render(); }
  if (a === "close") { S.picking = false; render(); }
  if (a === "dismiss") { S.error = null; render(); }
  if (a === "tab") { S.tab = el.dataset.tab as Tab; render(); }
  if (a === "disconnect") { S.me = null; forgetWallet(); render(); }
  if (a === "search") {
    S.searching = !S.searching; if (route() !== "") location.hash = "#/"; render();
    if (S.searching) { scrollTo({ top: 0 }); (document.getElementById("q") as HTMLInputElement).focus(); }
  }
  if (a === "connect") {
    S.picking = false; S.error = null;
    try { S.me = await connect(el.dataset.id!); } catch (err) { S.error = (err as Error).message; }
    render();
  }
  if (a === "take") { const o = findUtxo(S.raw?.offers, ref); if (o) act("Take offer", (c) => c.takeOffer(deployment.settings!, o.utxo)); }
  if (a === "cancel") { const o = findUtxo(S.raw?.offers, ref); if (o) act("Cancel offer", (c) => c.cancelOffer(o.utxo)); }
  if (a === "claim") { const p = findUtxo(S.raw?.positions, ref); if (p) act("Collect winnings", (c) => c.claim(p.utxo)); }
  if (a === "refund") { const p = findUtxo(S.raw?.positions, ref); if (p) act("Refund", (c) => c.refund(p.utxo)); }
  if (a === "propose") {
    const win = Number((document.getElementById("cw") as HTMLSelectElement)?.value ?? 86400000), side = el.dataset.side as Side;
    const m = S.markets?.find((x) => x.marketId === id);
    if (!m) return;
    const until = Math.min(Date.now() + win, m.datum.resolveBy);
    act(`Report ${side}`, (c) => c.propose(id, side, until));
  }
  if (a === "challenge") act("Challenge", (c) => c.challenge(id));
  if (a === "confirm") act("Confirm result", (c) => c.confirm(id));
  if (a === "decide") { const side = el.dataset.side as Side; act(`Decide ${side}`, (c) => c.decide(id, side, [S.me!.keyHash])); }
  if (a === "expire") act("Void market", (c) => c.expire(id));
});
addEventListener("hashchange", () => { S.error = null; render(); scrollTo({ top: 0 }); });

// ── data ──────────────────────────────────────────────────────────────────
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
    const shown = markets.filter((m) => !hidden.has(m.marketId));
    S.raw = { markets: shown, offers, positions };
    S.markets = viewMarkets(shown, offers.map((o) => o.datum), positions.map((p) => p.datum));
  } catch (err) {
    S.error = `Could not read markets: ${(err as Error).message}`;
    S.markets ??= [];
  }
  render();
}

render();
Promise.all([loadPrice(), load()]).then(render);
setInterval(() => { if (!S.busy && document.activeElement?.tagName !== "INPUT" && document.activeElement?.tagName !== "SELECT") render(); }, 30_000);
setInterval(() => { if (!S.busy) load(); }, 60_000);
const prev = lastWallet();
if (prev && installedWallets().some((w) => w.id === prev)) {
  connect(prev).then((m) => { S.me = m; render(); }).catch(() => forgetWallet());
}

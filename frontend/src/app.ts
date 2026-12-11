import "./app.css";
import type { BuiltTx, UTxO } from "@meshsdk/core";
import type { ForetellContract, MarketTerms, OfferDatum, PositionDatum, Side } from "@foretell/foretell";
import {
  ada, balanceOf, chain, connect, contractFor, defaultJudges, deployment, explorerTx, forgetWallet,
  installedWallets, keyHashOf, lastWallet, lovelaceFrom, network, shortAddr, shortKey, when, type Connected,
} from "./chain";
import { bestOffer, countdown, phase, viewMarkets, type MarketView, type Phase, type SidePrice } from "./odds";

type Tab = "all" | "open" | "closing" | "result" | "settled" | "refunding";
type Sort = "closing" | "matched" | "newest";
type View = "markets" | "deals";
type Sheet =
  | { kind: "market"; id: string }
  | { kind: "back"; id: string; side: Side }
  | { kind: "offer"; id: string; side: Side }
  | { kind: "new" };
type Live<D> = { utxo: UTxO; datum: D };

const S = {
  me: null as Connected | null,
  picking: false,
  markets: null as MarketView[] | null,
  offers: [] as Live<OfferDatum>[],
  positions: [] as Live<PositionDatum>[],
  error: null as string | null,
  example: false,
  view: "markets" as View,
  tab: "all" as Tab,
  sort: "closing" as Sort,
  q: "",
  searching: false, // phone: the search field opens from the bottom bar
  toast: null as string | null,
  sheet: null as Sheet | null,
  busy: null as string | null, // a transaction is on its way; what it is doing now
  sheetErr: null as string | null,
  sent: null as { what: string; hash: string; landed: boolean } | null,
};
const root = document.getElementById("app")!;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const reader = contractFor(); // reads chain state and works out fees; signing uses one built with the wallet
const MIN_STAKE = 3_000_000n; // each side; keeps every output above the ledger minimum
const H = 3600_000, D = 24 * H;
const refOf = (u: UTxO) => `${u.input.txHash}#${u.input.outputIndex}`;
const other = (s: Side): Side => (s === "Yes" ? "No" : "Yes");
const feeOn = (pot: bigint) => reader?.feePaidOn(pot) ?? 0n;
const feePct = `${(deployment.feeBps ?? 0) / 100}%`;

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
const tile = (id: string, question: string) =>
  `<span class="tile" style="${tileStyle(id)}">${esc(question.replace(/^Will (the )?/i, "").charAt(0).toUpperCase())}</span>`;
const marketById = (id: string) => S.markets?.find((m) => m.marketId === id) ?? null;
const offersOn = (id: string) => S.offers.filter((o) => o.datum.market === id);

function sideRow(m: MarketView, side: Side, p: SidePrice, ph: Phase) {
  const s = side.toLowerCase();
  const tradeable = ph === "open" || ph === "closing";
  if (tradeable) {
    const chance = p ? Math.round(p.chance * 100) : null;
    return `<div class="row">
      <span class="side ${s}">${side.toUpperCase()}</span>
      <span class="label"><b>${side}</b><u><s class="${s}-bar" style="width:${chance ?? 0}%"></s></u></span>
      <span class="x">${p ? `${p.payout.toFixed(2)}x` : ""}</span>
      ${chance !== null
        ? `<button class="pct" data-a="back" data-id="${m.marketId}" data-side="${side}" title="Put in ${chance} ₳, collect 100 ₳ if ${side} wins (before the ${feePct} fee)">${chance}%</button>`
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
      ${tile(m.marketId, m.datum.question)}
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

// ── screens ────────────────────────────────────────────────────────────────

function marketsHtml() {
  const counts = Object.fromEntries(TABS.map(([t, , f]) => [t, (S.markets ?? []).filter((m) => f(phase(m.datum))).length]));
  const list = visible();
  return `
    <div class="tabs">${TABS.map(([t, label]) => `<button class="${S.tab === t ? "on" : ""}" data-a="tab" data-tab="${t}">${label}${S.markets ? `<span class="n">${counts[t]}</span>` : ""}</button>`).join("")}</div>
    ${S.example ? `<div class="banner"><b>EXAMPLE DATA</b> These markets are made up for designing the screen. Nothing here is on chain.</div>` : ""}
    <div class="head"><h1>Pick a side</h1>
      <div class="filters">
        <button class="btn ghost newbtn" data-a="go" data-hash="#new">+ New market</button>
        <label class="drop"><span class="dots" aria-hidden="true"><i></i><i></i><i></i></span><select data-a="sort" aria-label="Sort">
        <option value="closing" ${S.sort === "closing" ? "selected" : ""}>Ending soonest</option>
        <option value="matched" ${S.sort === "matched" ? "selected" : ""}>Most money locked</option>
        <option value="newest" ${S.sort === "newest" ? "selected" : ""}>Furthest out</option>
      </select></label></div>
    </div>
    ${S.error ? `<div class="notice err">${esc(S.error)}</div>` : ""}
    ${!deployment.deployed && !S.example
      ? `<div class="notice"><b>Not deployed to ${esc(network)} yet.</b> The contracts are built and tested; markets show here once the preprod deployment lands.</div>`
      : S.markets === null ? `<p class="empty">Reading markets from ${esc(network)} through ${esc(chain.name)}…</p>`
      : list.length === 0 ? `<p class="empty">${S.markets.length ? "No markets match." : `No markets on ${esc(network)} yet. <button class="link" data-a="go" data-hash="#new">Open the first one.</button>`}</p>`
      : `<div class="grid">${list.map(cardHtml).join("")}</div>`}`;
}

/** A deal the connected wallet is in, as one row of My deals. */
function dealRow(p: Live<PositionDatum>, me: string) {
  const d = p.datum, m = marketById(d.market);
  const mySide: Side = d.yesParty === me ? "Yes" : "No";
  const myStake = mySide === "Yes" ? d.yesStake : d.noStake;
  const pot = d.yesStake + d.noStake, fee = feeOn(pot);
  const st = m?.datum.status;
  let status = "Waiting for the result", action = "";
  if (!m || !st) status = "Market not found";
  else if (st.kind === "Open") status = Date.now() < m.datum.deadline ? `Trading closes ${when(m.datum.deadline)}` : "Waiting for the reporter";
  else if (st.kind === "Resolving") status = `Reported ${st.proposed}. Final after ${when(st.challengeUntil)} unless challenged`;
  else if (st.kind === "Disputed") status = "Challenged. The judges are deciding";
  else if (st.kind === "Finalised") {
    if (st.outcome === mySide) {
      status = `${mySide} won`;
      action = `<button class="btn lime sm" data-a="claim" data-ref="${refOf(p.utxo)}" ${S.busy ? "disabled" : ""}>Collect ${ada(pot - fee)}</button>`;
    } else status = `${st.outcome} won. This stake is lost`;
  } else if (st.kind === "Void") {
    status = "Nobody settled it in time. Both stakes go back";
    action = `<button class="btn lime sm" data-a="refund" data-ref="${refOf(p.utxo)}" ${S.busy ? "disabled" : ""}>Get stakes back</button>`;
  }
  return `<div class="deal">
    <div class="top">${tile(d.market, m?.datum.question ?? "?")}<div style="min-width:0"><h3>${esc(m?.datum.question ?? d.market)}</h3>
      <div class="sub"><span class="side-tag ${mySide.toLowerCase()}">${mySide}</span><span>You put in ${ada(myStake)} · pot ${ada(pot)}</span></div></div></div>
    <div class="dealfoot"><span>${esc(status)}</span>${action}</div>
  </div>`;
}

function offerRow(o: Live<OfferDatum>) {
  const d = o.datum, m = marketById(d.market);
  const open = d.expiry > Date.now() && m?.datum.status.kind === "Open";
  return `<div class="deal">
    <div class="top">${tile(d.market, m?.datum.question ?? "?")}<div style="min-width:0"><h3>${esc(m?.datum.question ?? d.market)}</h3>
      <div class="sub"><span class="side-tag ${d.makerSide.toLowerCase()}">${d.makerSide}</span><span>You put in ${ada(d.makerStake)}, the taker puts in ${ada(d.takerStake)}</span></div></div></div>
    <div class="dealfoot"><span>${open ? `Waiting for a taker until ${when(d.expiry)}` : "No longer open to take. Take it back"}</span>
      <button class="btn ghost sm" data-a="cancel" data-ref="${refOf(o.utxo)}" ${S.busy ? "disabled" : ""}>Take back</button></div>
  </div>`;
}

function dealsHtml() {
  const me = S.me?.keyHash;
  if (!me) return `<div class="head"><h1>My deals</h1></div>
    <div class="notice">Connect a wallet to see your deals and prices. <button class="link" data-a="pick">Connect wallet</button></div>`;
  const deals = S.positions.filter((p) => p.datum.yesParty === me || p.datum.noParty === me);
  const offers = S.offers.filter((o) => o.datum.maker === me);
  const isReady = (p: Live<PositionDatum>) => {
    const st = marketById(p.datum.market)?.datum.status;
    return st?.kind === "Void" || (st?.kind === "Finalised" && (st.outcome === "Yes" ? p.datum.yesParty : p.datum.noParty) === me);
  };
  const ready = deals.filter(isReady), rest = deals.filter((p) => !isReady(p));
  return `<div class="head"><h1>My deals</h1></div>
    ${S.error ? `<div class="notice err">${esc(S.error)}</div>` : ""}
    ${S.markets === null ? `<p class="empty">Reading your deals from ${esc(network)}…</p>` : `
    ${ready.length ? `<h2 class="sec">Ready to collect</h2><div class="deals">${ready.map((p) => dealRow(p, me)).join("")}</div>` : ""}
    <h2 class="sec">Matched deals</h2>
    ${rest.length ? `<div class="deals">${rest.map((p) => dealRow(p, me)).join("")}</div>` : `<p class="empty small">${ready.length ? "Nothing else matched." : "No matched deals yet. Back a side on any market."}</p>`}
    <h2 class="sec">My prices waiting for a taker</h2>
    ${offers.length ? `<div class="deals">${offers.map(offerRow).join("")}</div>` : `<p class="empty small">No open prices. Tap Set price on a market to post one.</p>`}`}`;
}

// ── sheets ─────────────────────────────────────────────────────────────────

const line = (k: string, v: string, cls = "") => `<div class="ln ${cls}"><span>${k}</span><b>${v}</b></div>`;
const sheetFoot = () => `${S.sheetErr ? `<p class="serr">${esc(S.sheetErr)}</p>` : ""}${S.busy ? `<p class="sbusy"><i></i>${esc(S.busy)}</p>` : ""}`;
const signBtn = (label: string, attrs: string) => S.me
  ? `<button class="btn lime wide" ${attrs} ${S.busy ? "disabled" : ""}>${label}</button>`
  : `<button class="btn lime wide" data-a="pick">Connect wallet to continue</button>`;

function marketSheet(id: string) {
  const m = marketById(id);
  if (!m) return `<h2>Market not found</h2>`;
  const d = m.datum, ph = phase(d), me = S.me?.keyHash;
  const tradeable = ph === "open" || ph === "closing";
  const priceBtn = (side: Side, p: SidePrice) => p
    ? `<button class="btn ghost wide" data-a="back" data-id="${id}" data-side="${side}">Back ${side} · ${Math.round(p.chance * 100)}% · ${p.payout.toFixed(2)}x</button>`
    : `<button class="btn ghost wide" data-a="offer" data-id="${id}" data-side="${side}">Set a price for ${side}</button>`;
  const iReport = !!me && me === d.resolver && ph === "awaiting" && Date.now() < d.resolveBy;
  const statusText = PHASE_TEXT[ph](m);
  return `<div class="mhead">${tile(id, d.question)}<h2>${esc(d.question)}</h2></div>
    <p class="rule">${esc(d.rule)}</p>
    <div class="lines">
      ${line("Status", `${PHASE_TAG[ph]}${statusText ? ` · ${esc(statusText)}` : ""}`)}
      ${line("Trading closes", when(d.deadline))}
      ${line("Result due by", `${when(d.resolveBy)}, or every stake goes back`)}
      ${line("Reporter", d.resolver === me ? "You" : shortKey(d.resolver))}
      ${line("Judges", `${d.quorum} of ${d.committee.length} must agree`)}
      ${line("Deposit to report or challenge", ada(d.bond))}
      ${line("Money locked", m.deals ? `${ada(m.matched)} in ${m.deals} deal${m.deals > 1 ? "s" : ""}` : "None yet")}
    </div>
    ${tradeable ? `<div class="stack">${priceBtn("Yes", m.yes)}${priceBtn("No", m.no)}
      ${m.yes || m.no ? `<button class="link center" data-a="offer" data-id="${id}" data-side="Yes">Or set your own price</button>` : ""}</div>` : ""}
    ${iReport ? `<div class="callout"><b>You are the reporter.</b> Trading has closed. Report what happened under the rule above. You post a ${ada(d.bond)} deposit, and anyone can challenge for the next ${countdown(Math.min(2 * H, d.resolveBy - Date.now()))}.
      <div class="two"><button class="btn lime" data-a="propose" data-id="${id}" data-side="Yes" ${S.busy ? "disabled" : ""}>Report Yes</button><button class="btn ghost" data-a="propose" data-id="${id}" data-side="No" ${S.busy ? "disabled" : ""}>Report No</button></div></div>` : ""}
    ${sheetFoot()}`;
}

function backSheet(id: string, side: Side) {
  const m = marketById(id);
  if (!m) return `<h2>Market not found</h2>`;
  const o = bestOffer(side, offersOn(id), Date.now(), S.me?.keyHash);
  const head = `<p class="kicker">Back ${side}</p><h2>${esc(m.datum.question)}</h2>`;
  if (!o) {
    const onlyMine = bestOffer(side, offersOn(id), Date.now());
    return `${head}<p class="muted">${onlyMine ? "The only price on this side is your own." : `Nobody is offering a price for ${side} right now.`} Set your own and wait for someone to take it.</p>
      <button class="btn lime wide" data-a="offer" data-id="${id}" data-side="${side}">Set my own price</button>`;
  }
  const d = o.datum, stake = d.takerStake, pot = d.makerStake + d.takerStake, fee = feeOn(pot), win = pot - fee;
  const floor = fee > (pot * BigInt(deployment.feeBps ?? 0)) / 10_000n;
  const short = S.me && S.me.lovelace < stake + 3_000_000n;
  return `${head}
    <div class="lines">
      ${line("You put in", ada(stake), "big")}
      ${line(`If ${side} wins you collect`, `${ada(win)} · ${(Number(win) / Number(stake)).toFixed(2)}x`, "win")}
      ${line(`If ${other(side)} wins`, `you lose ${ada(stake)}`)}
      ${line("If nobody settles it", "your stake comes back, no fee")}
      ${line("The other side has locked", ada(d.makerStake))}
      ${line("Fee, paid only by the winner", `${ada(fee)} (${floor ? "1 ₳ at least" : feePct})`)}
      ${line("Trading closes", when(Math.min(d.expiry, m.datum.deadline)))}
    </div>
    <p class="rule small">${esc(m.datum.rule)}</p>
    ${short ? `<p class="serr">Your wallet has ${ada(S.me!.lovelace)}. You need about ${ada(stake + 3_000_000n)} with the network fee.</p>` : ""}
    ${signBtn(`Back ${side} for ${ada(stake)}`, `data-a="take" data-ref="${refOf(o.utxo)}"`)}
    <button class="link center" data-a="offer" data-id="${id}" data-side="${side}">Set my own price instead</button>
    ${sheetFoot()}`;
}

/** The numbers an offer form shows, worked out from its two amounts. */
function offerMath(side: Side, mineIn: string, theirsIn: string) {
  const mine = lovelaceFrom(mineIn), theirs = lovelaceFrom(theirsIn);
  if (!mine || !theirs) return { ok: false as const, html: `<p class="muted">Enter both amounts in ₳.</p>` };
  if (mine < MIN_STAKE || theirs < MIN_STAKE) return { ok: false as const, html: `<p class="serr">Each side needs at least ${ada(MIN_STAKE)}.</p>` };
  const pot = mine + theirs, fee = feeOn(pot);
  const chanceForThem = Math.round((Number(theirs) / Number(pot)) * 100);
  return { ok: true as const, mine, theirs, html: `<div class="lines">
      ${line(`If ${side} wins you collect`, `${ada(pot - fee)} · ${(Number(pot - fee) / Number(mine)).toFixed(2)}x`, "win")}
      ${line(`If ${other(side)} wins`, `you lose ${ada(mine)}`)}
      ${line("Others see", `${other(side)} at ${chanceForThem}%`)}
      ${line("Fee, paid only by the winner", ada(fee))}
    </div>` };
}

function offerSheet(id: string, side: Side) {
  const m = marketById(id);
  if (!m) return `<h2>Market not found</h2>`;
  const math = offerMath(side, "10", "10");
  return `<p class="kicker">Set your price</p><h2>${esc(m.datum.question)}</h2>
    <div class="seg">${(["Yes", "No"] as Side[]).map((s) => `<button class="${s === side ? `on ${s.toLowerCase()}` : ""}" data-a="offer" data-id="${id}" data-side="${s}">I back ${s}</button>`).join("")}</div>
    <div class="pair">
      <label class="field"><span>You put in (₳)</span><input id="o-mine" inputmode="decimal" value="10" autocomplete="off"></label>
      <label class="field"><span>The taker puts in (₳)</span><input id="o-theirs" inputmode="decimal" value="10" autocomplete="off"></label>
    </div>
    <div id="o-sum">${math.html}</div>
    <p class="muted small">Your stake waits on chain until someone takes it or trading closes ${when(m.datum.deadline)}. You can take it back from My deals any time before it is taken.</p>
    ${signBtn("Post my price", `data-a="post" data-id="${id}" data-side="${side}"`)}
    ${sheetFoot()}`;
}

function toLocalInput(ms: number) {
  const d = new Date(ms - new Date().getTimezoneOffset() * 60_000);
  return d.toISOString().slice(0, 16);
}

function newSheet() {
  const judges = defaultJudges();
  return `<p class="kicker">New market</p><h2>Ask a yes or no question</h2>
    <form id="newm" class="form" autocomplete="off">
      <label class="field"><span>Question</span><input name="question" maxlength="140" required placeholder="Will ADA close above $1.00 on 31 December 2026?"></label>
      <label class="field"><span>It counts as Yes if</span><textarea name="yesIf" rows="2" maxlength="220" required placeholder="the CoinGecko daily close for ADA/USD on 31 Dec 2026 (UTC) is above $1.00"></textarea></label>
      <label class="field"><span>Where anyone can check the answer</span><input name="source" maxlength="80" required placeholder="coingecko.com"></label>
      <div class="pair">
        <label class="field"><span>Trading closes</span><input name="deadline" type="datetime-local" required value="${toLocalInput(Date.now() + 7 * D)}"></label>
        <label class="field"><span>Result due within</span><select name="due">
          <option value="1">1 day after</option><option value="3">3 days after</option><option value="7" selected>7 days after</option><option value="14">14 days after</option></select></label>
      </div>
      <details class="adv"><summary>Reporter, judges and deposit</summary>
        <p class="muted small">You are the reporter: after trading closes you report the result and post the deposit. Anyone can challenge with the same deposit, and then the judges decide.</p>
        <label class="field"><span>Judges (one address or key hash per line)</span><textarea name="judges" rows="3">${judges.join("\n")}</textarea></label>
        <div class="pair">
          <label class="field"><span>Judges who must agree</span><input name="quorum" inputmode="numeric" value="${Math.min(2, judges.length)}"></label>
          <label class="field"><span>Deposit (₳)</span><input name="bond" inputmode="decimal" value="10"></label>
        </div>
      </details>
      <p class="muted small">The question and rule can never change after this. If nobody settles it by the due date, every stake goes back. Opening it locks 5 ₳ with the market.</p>
      ${signBtn("Open market", `data-a="create"`)}
    </form>
    ${sheetFoot()}`;
}

function sheetHtml() {
  const sh = S.sheet!;
  const body = sh.kind === "market" ? marketSheet(sh.id)
    : sh.kind === "back" ? backSheet(sh.id, sh.side)
    : sh.kind === "offer" ? offerSheet(sh.id, sh.side)
    : newSheet();
  return `<div class="modal" data-a="close"><div class="sheet wide" role="dialog"><button class="x-close" data-a="close" aria-label="Close">×</button>${body}</div></div>`;
}

function pickerHtml() {
  const list = installedWallets();
  return `<div class="modal" data-a="closepick"><div class="sheet"><h2>Connect a wallet</h2>
    ${list.length ? list.map((x) => `<button class="wl" data-a="connect" data-id="${esc(x.id)}"><img src="${esc(x.icon)}" alt="">${esc(x.name)}</button>`).join("")
      : `<p class="empty" style="padding:8px 0;text-align:left">No Cardano wallet found in this browser. Install Lace or Eternl, switch it to ${esc(network)}, then reload.</p>`}
  </div></div>`;
}

function sentHtml() {
  const s = S.sent!;
  return `<div class="sent ${s.landed ? "landed" : ""}"><span>${s.landed ? "On chain" : "Sent, waiting for the next block"}: ${esc(s.what)}</span>
    <a href="${explorerTx(s.hash)}" target="_blank" rel="noopener">View transaction</a><button data-a="unsent" aria-label="Dismiss">×</button></div>`;
}

function render() {
  const w = S.me;
  const focused = document.activeElement?.id === "q";
  root.innerHTML = `
  <div class="wrap">
    <header class="bar">
      <a class="logo" href="/"><img src="/logo.svg" alt=""><b>Foretell</b></a>
      <nav class="nav"><a class="${S.view === "markets" ? "on" : ""}" href="#">Markets</a><a class="${S.view === "deals" ? "on" : ""}" href="#deals">My deals</a><a href="#new">New market</a></nav>
      <label class="search${S.searching ? " open" : ""}"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
        <input id="q" placeholder="Find a market" value="${esc(S.q)}" autocomplete="off"></label>
      <div class="right">
        <span class="net"><i></i>${esc(network)}</span>
        ${w ? `<button class="btn ghost" data-a="disconnect" title="Disconnect">${w.icon ? `<img src="${esc(w.icon)}" alt="">` : ""}${esc(shortAddr(w.address))} · ${ada(w.lovelace)}</button>`
            : `<button class="btn lime" data-a="pick">Connect wallet</button>`}
      </div>
    </header>
    ${S.sent ? sentHtml() : ""}
    ${S.view === "deals" ? dealsHtml() : marketsHtml()}
  </div>
  <nav class="tabbar" aria-label="App">
    <button class="${S.view === "markets" ? "on" : ""}" data-a="go" data-hash=""><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="m15.5 8.5-2 5-5 2 2-5z"/></svg>Markets</button>
    <button class="${S.view === "deals" ? "on" : ""}" data-a="go" data-hash="#deals"><svg viewBox="0 0 24 24"><path d="M4 7a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v2a2 2 0 0 0 0 4v2a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-2a2 2 0 0 0 0-4z"/><path d="M14 5v12" stroke-dasharray="2 2"/></svg>My deals</button>
    <button class="${S.searching ? "lit" : ""}" data-a="search"><svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>Search</button>
    <button data-a="go" data-hash="#new"><svg viewBox="0 0 24 24"><rect x="4" y="4" width="16" height="16" rx="5"/><path d="M12 8.5v7M8.5 12h7"/></svg>New</button>
  </nav>
  ${S.toast ? `<div class="toast">${esc(S.toast)}</div>` : ""}
  ${S.sheet ? sheetHtml() : ""}
  ${S.picking ? pickerHtml() : ""}`;
  if (focused) { const i = document.getElementById("q") as HTMLInputElement; i.focus(); i.setSelectionRange(i.value.length, i.value.length); }
}

// ── transactions ───────────────────────────────────────────────────────────

function friendly(err: unknown): string {
  const e = err as { message?: string; info?: string; code?: string | number };
  const msg = String(e?.info ?? e?.message ?? err);
  if (/declin|reject|cancel|denied|refused by user|user.*(abort|close)/i.test(msg) || e?.code === 2 || e?.code === -3) return "You cancelled in your wallet. Nothing was sent.";
  if (/INSUFFICIENT|not enough|insufficient/i.test(msg)) return "Your wallet doesn't hold enough test ADA for this. Get more from the preprod faucet and try again.";
  if (/collateral/i.test(msg)) return "Your wallet needs collateral set up to use smart contracts. Turn on collateral (5 ₳) in the wallet's settings, then try again.";
  return msg.length > 260 ? `${msg.slice(0, 260)}…` : msg;
}

const toast = (t: string, ms = 2600) => {
  S.toast = t; render();
  setTimeout(() => { if (S.toast === t) { S.toast = null; render(); } }, ms);
};

/** Build with the connected wallet, have the wallet sign, submit, then refresh once it lands. */
async function send(what: string, build: (c: ForetellContract) => Promise<BuiltTx>) {
  const me = S.me;
  if (!me) { S.picking = true; return render(); }
  if (S.busy) return;
  const c = contractFor(me.wallet);
  if (!c) return;
  S.sheetErr = null; S.busy = "Building the transaction…"; render();
  try {
    const built = await build(c);
    S.busy = "Check your wallet and sign…"; render();
    await built.sign();
    S.busy = "Sending…"; render();
    await built.submit();
    S.sent = { what, hash: built.txHash, landed: false };
    closeSheet();
    built.awaitInclusion({ timeoutMs: 300_000, pollMs: 8_000 })
      .then(() => { if (S.sent?.hash === built.txHash) S.sent.landed = true; })
      .catch(() => { /* the refresh below still runs */ })
      .finally(async () => {
        try { me.lovelace = await balanceOf(me); } catch { /* wallet locked */ }
        await load();
      });
  } catch (err) {
    S.sheetErr = friendly(err);
  }
  S.busy = null; render();
}

function closeSheet() {
  S.sheet = null; S.sheetErr = null;
  if (location.hash === "#new") history.replaceState(null, "", (S.view === "deals" ? "#deals" : "") || location.pathname + location.search);
}

function createFromForm() {
  const f = document.getElementById("newm") as HTMLFormElement | null;
  const me = S.me;
  if (!f || !me) return;
  const v = Object.fromEntries(new FormData(f)) as Record<string, string>;
  const fail = (m: string) => { S.sheetErr = m; render(); };
  const question = v.question.trim(), yesIf = v.yesIf.trim().replace(/[.\s]+$/, ""), source = v.source.trim();
  if (question.length < 10) return fail("Write the question in full.");
  if (!yesIf || !source) return fail("Say what counts as Yes and where anyone can check it.");
  const deadline = new Date(v.deadline).getTime();
  if (!Number.isFinite(deadline) || deadline < Date.now() + 15 * 60_000) return fail("Trading has to close at least 15 minutes from now.");
  const resolveBy = deadline + Number(v.due) * D;
  const committee = (v.judges ?? "").split(/\s+/).filter(Boolean).map(keyHashOf);
  if (!committee.length || committee.some((k) => !k)) return fail("Each judge must be a preprod address or a 56-character key hash.");
  const quorum = Number(v.quorum);
  if (!Number.isInteger(quorum) || quorum < 1 || quorum > committee.length) return fail(`Judges who must agree has to be between 1 and ${committee.length}.`);
  const bond = lovelaceFrom(v.bond);
  if (!bond || bond < 2_000_000n) return fail("The deposit has to be at least 2 ₳.");
  const terms: MarketTerms = {
    question, rule: `Yes if ${yesIf}, as shown by ${source}. Otherwise No.`,
    deadline, resolveBy, resolver: me.keyHash, committee: committee as string[], quorum, bond,
  };
  return send(`market opened: ${question}`, async (c) => (await c.createMarket(deployment.settings!, terms)).built);
}

// ── events ─────────────────────────────────────────────────────────────────

function route() {
  const h = location.hash;
  if (h === "#new") { S.sheet = { kind: "new" }; S.sheetErr = null; }
  else S.view = h === "#deals" ? "deals" : "markets";
  render();
}
addEventListener("hashchange", route);

root.addEventListener("input", (e) => {
  const t = e.target as HTMLInputElement;
  if (t.id === "q") { S.q = t.value; render(); }
  if ((t.id === "o-mine" || t.id === "o-theirs") && S.sheet?.kind === "offer") {
    const mine = (document.getElementById("o-mine") as HTMLInputElement).value;
    const theirs = (document.getElementById("o-theirs") as HTMLInputElement).value;
    document.getElementById("o-sum")!.innerHTML = offerMath(S.sheet.side, mine, theirs).html;
  }
});
root.addEventListener("change", (e) => {
  const t = e.target as HTMLSelectElement;
  if (t.dataset.a === "sort") { S.sort = t.value as Sort; render(); }
});
root.addEventListener("submit", (e) => e.preventDefault());
root.addEventListener("click", async (e) => {
  const el = (e.target as HTMLElement).closest<HTMLElement>("[data-a]");
  if (!el) return;
  const a = el.dataset.a, id = el.dataset.id ?? "", side = el.dataset.side as Side, ref = el.dataset.ref ?? "";
  // A tap inside a sheet bubbles to the backdrop; only a tap on the backdrop itself closes it.
  if ((a === "close" || a === "closepick") && e.target !== el && !el.classList.contains("x-close")) return;
  if (el.tagName === "BUTTON") e.preventDefault();
  switch (a) {
    case "pick": S.picking = true; return render();
    case "closepick": S.picking = false; return render();
    case "close": if (!S.busy) closeSheet(); return render();
    case "tab": S.tab = el.dataset.tab as Tab; return render();
    case "go": {
      const h = el.dataset.hash ?? "";
      S.searching = false;
      if (h === "") {
        if (location.hash) history.replaceState(null, "", location.pathname + location.search);
        S.view = "markets"; render(); return scrollTo({ top: 0, behavior: "smooth" });
      }
      if (location.hash === h) return route();
      location.hash = h; // hashchange routes
      return;
    }
    case "search":
      S.searching = !S.searching; render();
      if (S.searching) { scrollTo({ top: 0 }); (document.getElementById("q") as HTMLInputElement).focus(); }
      return;
    case "disconnect": S.me = null; forgetWallet(); return render();
    case "connect":
      S.picking = false; S.error = null;
      try { S.me = await connect(el.dataset.id!); } catch (err) { S.error = (err as Error).message; }
      return render();
    case "open": S.sheet = { kind: "market", id }; S.sheetErr = null; return render();
    case "back": S.sheet = { kind: "back", id, side }; S.sheetErr = null; return render();
    case "offer": S.sheet = { kind: "offer", id, side }; S.sheetErr = null; return render();
    case "unsent": S.sent = null; return render();
    case "take": {
      const o = S.offers.find((x) => refOf(x.utxo) === ref);
      if (!o) { S.sheetErr = "Someone took or withdrew that price a moment ago. Close this and pick again."; return render(); }
      return send(`backed ${other(o.datum.makerSide)} with ${ada(o.datum.takerStake)}`, (c) => c.takeOffer(deployment.settings!, o.utxo));
    }
    case "post": {
      const m = marketById(id);
      const mine = (document.getElementById("o-mine") as HTMLInputElement).value;
      const theirs = (document.getElementById("o-theirs") as HTMLInputElement).value;
      const math = offerMath(side, mine, theirs);
      if (!m || !math.ok) { S.sheetErr = "Check both amounts."; return render(); }
      return send(`price posted: ${ada(math.mine)} on ${side}`, (c) => c.postOffer({
        market: id, makerSide: side, makerStake: math.mine, takerStake: math.theirs, expiry: m.datum.deadline,
      }));
    }
    case "cancel": {
      const o = S.offers.find((x) => refOf(x.utxo) === ref);
      if (!o) return toast("That price is already gone.");
      return send(`took back ${ada(o.datum.makerStake)}`, (c) => c.cancelOffer(o.utxo));
    }
    case "claim": {
      const p = S.positions.find((x) => refOf(x.utxo) === ref);
      if (!p) return toast("That deal is already paid out.");
      return send("winnings collected", (c) => c.claim(p.utxo));
    }
    case "refund": {
      const p = S.positions.find((x) => refOf(x.utxo) === ref);
      if (!p) return toast("That deal is already refunded.");
      return send("both stakes refunded", (c) => c.refund(p.utxo));
    }
    case "propose": {
      const m = marketById(id);
      if (!m) return;
      const until = Math.min(Date.now() + 2 * H, m.datum.resolveBy);
      return send(`reported ${side}`, (c) => c.propose(id, side, until));
    }
    case "create": return createFromForm();
  }
});

async function load() {
  if (import.meta.env.DEV && new URLSearchParams(location.search).has("example")) {
    const ex = await import("./example");
    S.example = true;
    S.markets = viewMarkets(ex.exampleMarkets, ex.exampleOffers, ex.examplePositions);
    return render();
  }
  const c = reader;
  if (!c) return render();
  try {
    const [markets, offers, positions] = await Promise.all([c.fetchMarkets(), c.fetchOffers(), c.fetchPositions()]);
    S.offers = offers; S.positions = positions; S.error = null;
    S.markets = viewMarkets(markets, offers.map((o) => o.datum), positions.map((p) => p.datum));
  } catch (err) {
    S.error = `Could not read markets: ${(err as Error).message}`;
    S.markets ??= [];
  }
  // Leave a form that is being filled in alone; everything else redraws.
  if (!(S.sheet && (S.sheet.kind === "new" || S.sheet.kind === "offer"))) render();
}

route();
load();
setInterval(() => { if (S.markets && !S.sheet && !S.picking && document.activeElement?.id !== "q") render(); }, 30_000); // countdowns
setInterval(() => { if (!S.busy && document.visibilityState === "visible") load(); }, 60_000); // new prices and deals
const prev = lastWallet();
if (prev && installedWallets().some((w) => w.id === prev)) {
  connect(prev).then((m) => { S.me = m; render(); }).catch(() => forgetWallet());
}

// What a market card shows, worked out from real offers and positions.
//
// An offer names two stakes. The taker backs the side opposite the maker, puts
// in takerStake, and the winner collects the whole pot (maker + taker). So for
// someone who wants to back side S, every open offer whose maker backs the
// OTHER side is a price: chance = takerStake / pot, payout = pot / takerStake.
import type { MarketDatum, OfferDatum, PositionDatum, Side } from "@foretell/foretell";

export type SidePrice = { chance: number; payout: number; offers: number } | null;
export type MarketView = {
  marketId: string;
  datum: MarketDatum;
  yes: SidePrice;
  no: SidePrice;
  matched: bigint;   // lovelace locked in taken deals
  onYes: bigint;     // of which staked on Yes
  onNo: bigint;      // of which staked on No
  offered: bigint;   // lovelace waiting in open offers (maker side)
  deals: number;
};

/**
 * The best open offer for someone who wants to back `side`: the one whose maker
 * backs the other side and asks the backer for the least per unit of pot.
 * `skipMaker` leaves out offers a given key posted (you can't take your own).
 */
export function bestOffer<T extends { datum: OfferDatum }>(
  side: Side, offers: T[], now = Date.now(), skipMaker?: string,
): T | null {
  let best: T | null = null;
  for (const o of offers) {
    const d = o.datum;
    if (d.makerSide === side || d.expiry <= now || d.maker === skipMaker) continue;
    const b = best?.datum;
    if (!b || d.takerStake * (b.makerStake + b.takerStake) < b.takerStake * (d.makerStake + d.takerStake)) best = o;
  }
  return best;
}

function bestFor(side: Side, offers: OfferDatum[], now: number): SidePrice {
  const usable = offers.filter((o) => o.makerSide !== side && o.expiry > now);
  const best = bestOffer(side, usable.map((datum) => ({ datum })), now)?.datum;
  if (!best) return null;
  const pot = Number(best.makerStake + best.takerStake);
  return { chance: Number(best.takerStake) / pot, payout: pot / Number(best.takerStake), offers: usable.length };
}

export function viewMarkets(
  markets: { marketId: string; datum: MarketDatum }[],
  offers: OfferDatum[],
  positions: PositionDatum[],
  now = Date.now(),
): MarketView[] {
  return markets.map(({ marketId, datum }) => {
    const mine = offers.filter((o) => o.market === marketId);
    const deals = positions.filter((p) => p.market === marketId);
    const takeable = datum.status.kind === "Open" && now < datum.deadline;
    return {
      marketId, datum,
      yes: takeable ? bestFor("Yes", mine, now) : null,
      no: takeable ? bestFor("No", mine, now) : null,
      matched: deals.reduce((s, p) => s + p.yesStake + p.noStake, 0n),
      onYes: deals.reduce((s, p) => s + p.yesStake, 0n),
      onNo: deals.reduce((s, p) => s + p.noStake, 0n),
      offered: mine.reduce((s, o) => s + o.makerStake, 0n),
      deals: deals.length,
    };
  });
}

export type Phase = "open" | "closing" | "awaiting" | "proposed" | "disputed" | "settled" | "refunding";
export function phase(d: MarketDatum, now = Date.now()): Phase {
  switch (d.status.kind) {
    case "Open":
      if (now >= d.deadline) return "awaiting";
      return d.deadline - now < 48 * 3600_000 ? "closing" : "open";
    case "Resolving": return "proposed";
    case "Disputed": return "disputed";
    case "Finalised": return "settled";
    case "Void": return "refunding";
  }
}

export function countdown(ms: number): string {
  if (ms <= 0) return "closed";
  const m = Math.floor(ms / 60000), h = Math.floor(m / 60), d = Math.floor(h / 24);
  if (d >= 1) return `${d}d ${h % 24}h`;
  if (h >= 1) return `${h}h ${m % 60}m`;
  return `${m}m`;
}

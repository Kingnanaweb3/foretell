// Example markets for designing screens before anything is on chain. Loaded
// only by the dev server with ?example in the address, always under a banner
// that says so; a production build never includes it.
import type { MarketDatum, OfferDatum, PositionDatum } from "@foretell/foretell";

const H = 3600_000, D = 24 * H, now = Date.now();
const k = (c: string) => c.repeat(56);
const ADA = (n: number) => BigInt(Math.round(n * 1e6));
const base = { resolver: k("a"), committee: [k("b"), k("c"), k("d")], quorum: 2, bond: ADA(50) };

const M: [string, Omit<MarketDatum, "resolver" | "committee" | "quorum" | "bond">][] = [
  ["e1".repeat(32), { question: "Will Cardano's next hard fork be enacted on mainnet by 31 March 2027?", rule: "Yes if the hard fork governance action is enacted on mainnet by 31 Mar 2027, as shown on cardanoscan.io.", deadline: now + 9 * D, resolveBy: now + 120 * D, status: { kind: "Open" } }],
  ["e2".repeat(32), { question: "Will ADA close above $1.00 on 31 December 2026?", rule: "Yes if the CoinGecko daily close for ADA/USD on 31 Dec 2026 is above $1.00.", deadline: now + 30 * H, resolveBy: now + 25 * D, status: { kind: "Open" } }],
  ["e3".repeat(32), { question: "Will Lagos record more than 30 mm of rain on 20 December?", rule: "Yes if NiMet's daily report for Ikeja shows more than 30 mm for 20 Dec 2026.", deadline: now + 4 * D, resolveBy: now + 20 * D, status: { kind: "Open" } }],
  ["e4".repeat(32), { question: "Will Bitcoin trade above $150,000 on 1 January 2027?", rule: "Yes if the CoinGecko daily close for BTC/USD on 1 Jan 2027 is above $150,000.", deadline: now - 2 * H, resolveBy: now + 18 * D, status: { kind: "Open" } }],
  ["e5".repeat(32), { question: "Will the Super Eagles win their next friendly?", rule: "Yes if Nigeria win their next senior men's international friendly in normal time, per the NFF.", deadline: now - 3 * D, resolveBy: now + 10 * D, status: { kind: "Resolving", proposed: "Yes", proposer: k("a"), challengeUntil: now + 20 * H } }],
  ["e6".repeat(32), { question: "Will Catalyst Fund 15 results be published before 15 December?", rule: "Yes if the official Catalyst results page lists Fund 15 results before 15 Dec 2026.", deadline: now - 9 * D, resolveBy: now - 1 * D, status: { kind: "Void" } }],
  ["e7".repeat(32), { question: "Will the DevX Hackathon winners be announced before 20 December?", rule: "Yes if Always True or IOG publicly name the winners before 20 Dec 2026.", deadline: now - 6 * D, resolveBy: now + 4 * D, status: { kind: "Finalised", outcome: "No" } }],
];
export const exampleMarkets = M.map(([marketId, d]) => ({ marketId, datum: { ...base, ...d } as MarketDatum }));

const off = (m: number, side: "Yes" | "No", mk: number, tk: number): OfferDatum =>
  ({ market: M[m][0], maker: k("f"), makerSide: side, makerStake: ADA(mk), takerStake: ADA(tk), expiry: now + 5 * D });
export const exampleOffers: OfferDatum[] = [
  off(0, "No", 140, 60), off(0, "Yes", 70, 130), off(0, "No", 300, 160),
  off(1, "No", 450, 150), off(1, "Yes", 100, 290),
  off(2, "Yes", 60, 140), off(2, "No", 90, 90),
];
const pos = (m: number, y: number, n: number): PositionDatum => ({ market: M[m][0], yesParty: k("1"), noParty: k("2"), yesStake: ADA(y), noStake: ADA(n) });
export const examplePositions: PositionDatum[] = [
  pos(0, 300, 700), pos(0, 120, 180), pos(1, 250, 750), pos(1, 1000, 3100), pos(2, 40, 60),
  pos(3, 500, 500), pos(4, 220, 330), pos(5, 80, 120), pos(6, 600, 400),
];

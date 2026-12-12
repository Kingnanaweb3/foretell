// Seeds preprod with real markets, offers and deals, and runs the two
// settlement paths end to end, recording every transaction hash.
//
//   npx tsx src/seed.ts
//
// Wallet A is the deploy wallet (.env.local): it opens the markets and is
// their named reporter. Wallet B is a second throwaway wallet (.env.demo,
// gitignored, made here if missing), so deals have two different people.
// Safe to rerun: progress is kept in seed.preprod.json and done steps skip.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { MeshWallet, TxBuilder, deserializeAddress, output } from "@meshsdk/core";
import { ForetellContract, type MarketTerms, type Side } from "./foretell.js";
import { createWalletFromEnv, loadEnv, resolveNetwork, waitForTx } from "./node.js";

const STATE = "seed.preprod.json";
const ADA = (n: number) => BigInt(Math.round(n * 1e6));
const MIN = 60_000, H = 3600_000, D = 24 * H;
const at = (iso: string) => Date.parse(iso);

type State = { txs: Record<string, string>; markets: Record<string, string> };
const st: State = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf-8")) : { txs: {}, markets: {} };
const save = () => writeFileSync(STATE, `${JSON.stringify(st, null, 2)}\n`);
const log = (s: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${s}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// Chain time from Koios' tip. (settings.ts' chainTime asks the Blockfrost-style
// "blocks/latest" path, which Koios does not serve.)
const KOIOS = "https://preprod.koios.rest/api/v1";
async function koiosTip(): Promise<{ block_no: number; block_time: number }> {
  return ((await (await fetch(`${KOIOS}/tip`)).json()) as { block_no: number; block_time: number }[])[0];
}
const chainTime = async (_?: unknown) => (await koiosTip()).block_time * 1000;
// SEED_BUDGET_MS lets a host that kills long commands run this in rounds: no
// new step starts once the budget is spent, and every transaction is recorded
// the moment it is submitted, so a rerun never sends it twice.
const started = Date.now();
const BUDGET = Number(process.env.SEED_BUDGET_MS ?? Infinity);
function more(): void {
  if (Date.now() - started > BUDGET) { log("round done; run again to continue"); process.exit(0); }
}

function phraseFrom(file: string): string[] | null {
  if (!existsSync(file)) return null;
  const m = readFileSync(file, "utf-8").match(/^MNEMONIC="?([^"\n]+)"?/m);
  return m ? m[1].trim().split(/\s+/) : null;
}

async function main() {
  if (process.env.CARDANO_NETWORK !== "preprod") throw new Error("Run with CARDANO_NETWORK=preprod");
  if (!phraseFrom(".env.demo")) {
    writeFileSync(".env.demo", `# Second throwaway preprod wallet for demo deals. Never reuse.\nMNEMONIC="${(MeshWallet.brew() as string[]).join(" ")}"\n`, { mode: 0o600 });
    log("made demo wallet B in off-chain/.env.demo");
  }
  const env = loadEnv();
  if (!env.ok) throw new Error(`Missing: ${env.missing.join(", ")}`);
  const dep = JSON.parse(readFileSync("../deployments/preprod.json", "utf-8"));
  const A = await createWalletFromEnv(env.env);
  const B = await createWalletFromEnv({ ...env.env, mnemonic: phraseFrom(".env.demo")! });
  const provider = A.provider;
  const network = await resolveNetwork(env.env, provider);
  const addrA = await A.wallet.getChangeAddress(), addrB = await B.wallet.getChangeAddress();
  const kA = deserializeAddress(addrA).pubKeyHash, kB = deserializeAddress(addrB).pubKeyHash;
  const keeperAddr = "addr_test1qzggrcarfsdfrse6dqu589qujnvj84el5vne9vqf42emj7vzes2dcwsesa358sdzgru0zk2fttax6cwktqgm3gzxfytqqjg6qu";
  const kK = deserializeAddress(keeperAddr).pubKeyHash;
  const mk = (w: typeof A) => new ForetellContract({ provider, network, wallet: w.wallet, settings: dep.settings, treasury: dep.treasury, feeBps: dep.feeBps });
  const cA = mk(A), cB = mk(B);
  log(`A ${addrA.slice(0, 24)}…  B ${addrB.slice(0, 24)}…`);

  // One step = build, sign, submit, wait, record. Skips if already recorded.
  async function step(name: string, who: string, build: () => Promise<{ sign(): Promise<unknown>; submit(): Promise<unknown>; txHash: string }>) {
    if (st.txs[name]) return st.txs[name];
    more();
    const built = await build();
    await built.sign();
    await built.submit();
    st.txs[name] = built.txHash; save();
    log(`${name}: ${built.txHash}`);
    await waitForTx(provider, built.txHash, who, 300_000);
    return built.txHash;
  }
  const pay = (name: string, to: string, ada: number) => step(name, addrA, async () =>
    new TxBuilder({ network, provider }).build([output({ address: to, value: { lovelace: ADA(ada) } })], { payer: A.wallet }));

  // 1. Fund wallet B (deals) and the keeper (fees).
  await pay("fund-demo-wallet", addrB, 1000);
  await pay("fund-keeper", keeperAddr, 50);

  const base = { resolver: kA, committee: [kA, kB, kK], quorum: 2, bond: ADA(10) };
  async function open(key: string, t: Omit<MarketTerms, keyof typeof base>) {
    if (st.markets[key]) return st.markets[key];
    more();
    const { built, marketId } = await cA.createMarket(dep.settings, { ...base, ...t });
    await built.sign();
    await built.submit();
    st.txs[`create:${key}`] = built.txHash; st.markets[key] = marketId; save();
    log(`create:${key}: ${built.txHash}`);
    await waitForTx(provider, built.txHash, addrA, 300_000);
    return marketId;
  }
  const offer = (name: string, c: ForetellContract, who: string, market: string, side: Side, mine: number, theirs: number, expiry: number) =>
    step(`offer:${name}`, who, () => c.postOffer({ market, makerSide: side, makerStake: ADA(mine), takerStake: ADA(theirs), expiry }));
  async function take(name: string, c: ForetellContract, who: string, market: string, offerTx: string) {
    if (st.txs[`take:${name}`]) return;
    let o;
    for (let i = 0; i < 20 && !o; i++) {
      o = (await c.fetchOffers(market)).find((x) => x.utxo.input.txHash === offerTx);
      if (!o) await sleep(6000);
    }
    if (!o) throw new Error(`offer ${offerTx} not found`);
    await step(`take:${name}`, who, () => c.takeOffer(dep.settings, o.utxo));
  }

  // 2. The two live demo markets. Their questions are about preprod itself, so
  //    the answer is checkable by anyone on cardanoscan in minutes.
  const tip = (await koiosTip()).block_no;
  const now = await chainTime(provider);
  const fastDeadline = now + 18 * MIN;
  const settleId = await open("demo-settle", {
    question: `Will Cardano preprod reach block ${tip + 20} before ${new Date(fastDeadline).toISOString().slice(11, 16)} UTC today?`,
    rule: `Yes if block ${tip + 20} on preprod has a timestamp before ${new Date(fastDeadline).toISOString()} on preprod.cardanoscan.io, otherwise No.`,
    deadline: fastDeadline, resolveBy: fastDeadline + 3 * H,
  });
  const voidDeadline = now + 16 * MIN;
  const voidId = await open("demo-void", {
    question: `Will Cardano preprod reach block ${tip + 30} before ${new Date(voidDeadline).toISOString().slice(11, 16)} UTC today? (the reporter stays silent)`,
    rule: `Yes if block ${tip + 30} on preprod has a timestamp before ${new Date(voidDeadline).toISOString()} on preprod.cardanoscan.io. The reporter will not report, to show a void and refund.`,
    deadline: voidDeadline, resolveBy: voidDeadline + 8 * MIN,
  });
  const mSettle = await cA.fetchMarket(settleId), mVoid = await cA.fetchMarket(voidId);
  const o1 = await offer("demo-settle-A", cA, addrA, settleId, "Yes", 30, 70, mSettle.datum.deadline);
  await take("demo-settle", cB, addrB, settleId, o1);
  const o2 = await offer("demo-void-A", cA, addrA, voidId, "No", 40, 60, mVoid.datum.deadline);
  await take("demo-void", cB, addrB, voidId, o2);

  // 3. Real markets with named sources. Outcomes unknown today.
  const real: [string, Omit<MarketTerms, keyof typeof base>][] = [
    ["ada-1usd", { question: "Will ADA close above $1.00 on 31 December 2026?", rule: "Yes if the CoinGecko daily close for ADA/USD on 31 Dec 2026 (UTC) is above $1.00, otherwise No.", deadline: at("2026-12-30T00:00:00Z"), resolveBy: at("2027-01-07T00:00:00Z") }],
    ["btc-150k", { question: "Will Bitcoin close above $150,000 on 31 December 2026?", rule: "Yes if the CoinGecko daily close for BTC/USD on 31 Dec 2026 (UTC) is above $150,000, otherwise No.", deadline: at("2026-12-30T00:00:00Z"), resolveBy: at("2027-01-07T00:00:00Z") }],
    ["eth-5k", { question: "Will Ether close above $5,000 on 31 December 2026?", rule: "Yes if the CoinGecko daily close for ETH/USD on 31 Dec 2026 (UTC) is above $5,000, otherwise No.", deadline: at("2026-12-30T00:00:00Z"), resolveBy: at("2027-01-07T00:00:00Z") }],
    ["devx-winners", { question: "Will the Cardano DevX Hackathon winners be announced before 1 January 2027?", rule: "Yes if Always True or IOG publicly name the winners on their official site or X account before 1 Jan 2027 00:00 UTC, otherwise No.", deadline: at("2026-12-20T00:00:00Z"), resolveBy: at("2027-01-10T00:00:00Z") }],
    ["lagos-rain-xmas", { question: "Will it rain in Lagos (Ikeja) on 25 December 2026?", rule: "Yes if NiMet's daily weather report for Ikeja records any measurable rainfall on 25 Dec 2026, otherwise No.", deadline: at("2026-12-24T00:00:00Z"), resolveBy: at("2027-01-05T00:00:00Z") }],
    ["arsenal-top", { question: "Will Arsenal be top of the Premier League on 1 January 2027?", rule: "Yes if premierleague.com shows Arsenal first in the table at 00:00 UTC on 1 Jan 2027, otherwise No.", deadline: at("2026-12-26T00:00:00Z"), resolveBy: at("2027-01-07T00:00:00Z") }],
    ["ng-inflation", { question: "Will Nigeria's December 2026 inflation rate be below 15%?", rule: "Yes if the NBS CPI report for December 2026 shows year-on-year headline inflation below 15.0%, otherwise No.", deadline: at("2026-12-31T00:00:00Z"), resolveBy: at("2027-02-15T00:00:00Z") }],
    ["cardano-treasury", { question: "Will a Cardano treasury withdrawal be enacted on mainnet in January 2027?", rule: "Yes if cardanoscan.io lists at least one enacted Treasury Withdrawals governance action with an enactment epoch starting in January 2027, otherwise No.", deadline: at("2026-12-31T00:00:00Z"), resolveBy: at("2027-02-10T00:00:00Z") }],
    ["afcon-eagles", { question: "Will the Super Eagles win their next official match?", rule: "Yes if Nigeria's senior men's team wins its next official FIFA or CAF match in normal or extra time, as reported by the NFF, otherwise No.", deadline: at("2027-01-15T00:00:00Z"), resolveBy: at("2027-04-30T00:00:00Z") }],
  ];
  // [maker, side, maker stake, taker stake] per market; A's first offer is taken by B on some.
  const books: Record<string, [string, Side, number, number][]> = {
    "ada-1usd": [["A", "Yes", 25, 75], ["B", "No", 120, 80]],
    "btc-150k": [["A", "No", 140, 60], ["B", "Yes", 40, 110]],
    "eth-5k": [["A", "Yes", 30, 90], ["B", "No", 100, 50]],
    "devx-winners": [["A", "Yes", 150, 50], ["B", "No", 20, 60]],
    "lagos-rain-xmas": [["A", "No", 90, 30], ["B", "Yes", 15, 60]],
    "arsenal-top": [["A", "Yes", 60, 60], ["B", "No", 80, 70]],
    "ng-inflation": [["A", "No", 100, 40], ["B", "Yes", 25, 75]],
    "cardano-treasury": [["A", "Yes", 70, 50], ["B", "No", 40, 40]],
    "afcon-eagles": [["A", "Yes", 55, 45], ["B", "No", 50, 60]],
  };
  const takeA = new Set(["ada-1usd", "btc-150k", "devx-winners", "arsenal-top"]);
  for (const [key, t] of real) {
    const id = await open(key, t);
    for (const [i, [maker, side, mine, theirs]] of books[key].entries()) {
      const [c, who] = maker === "A" ? [cA, addrA] : [cB, addrB];
      const tx = await offer(`${key}-${i}`, c, who, id, side, mine, theirs, t.deadline);
      if (i === 0 && takeA.has(key)) await take(key, cB, addrB, id, tx);
    }
  }

  // 3b. US markets (the app lists these instead of the three Nigeria ones,
  //     which stay on chain but are hidden in deployments/preprod.json).
  const us: [string, Omit<MarketTerms, keyof typeof base>, [string, Side, number, number][], boolean][] = [
    ["nvda-largest", { question: "Will Nvidia be the world's most valuable company at the end of 2026?", rule: "Yes if companiesmarketcap.com ranks Nvidia first by market capitalisation at the close on 31 Dec 2026, otherwise No.", deadline: at("2026-12-30T00:00:00Z"), resolveBy: at("2027-01-10T00:00:00Z") },
      [["A", "Yes", 90, 30], ["B", "No", 20, 50]], true],
    ["jensen-ces", { question: "Will Jensen Huang give a keynote at CES 2027?", rule: "Yes if the official CES 2027 programme on ces.tech lists a keynote delivered by Jensen Huang, otherwise No.", deadline: at("2027-01-04T00:00:00Z"), resolveBy: at("2027-01-20T00:00:00Z") },
      [["A", "Yes", 60, 40], ["B", "No", 30, 45]], false],
    ["nyc-white-xmas", { question: "Will it snow in New York's Central Park on Christmas Day 2026?", rule: "Yes if the NOAA daily climate report for Central Park records at least 0.1 inch of snowfall on 25 Dec 2026, otherwise No.", deadline: at("2026-12-24T00:00:00Z"), resolveBy: at("2027-01-05T00:00:00Z") },
      [["B", "Yes", 20, 80], ["A", "No", 75, 25]], true],
    ["sp500-2026-up", { question: "Will the S&P 500 finish 2026 higher than it started?", rule: "Yes if the S&P 500 official close on 31 Dec 2026 is above its close on 31 Dec 2025, as published by S&P Dow Jones Indices, otherwise No.", deadline: at("2026-12-30T00:00:00Z"), resolveBy: at("2027-01-10T00:00:00Z") },
      [["A", "Yes", 80, 40], ["B", "No", 30, 30]], false],
  ];
  await pay("fund-demo-wallet-2", addrB, 600); // B spent its first 1000 on offers and deals
  for (const [key, t, book, takeFirst] of us) {
    const id = await open(key, t);
    for (const [i, [maker, side, mine, theirs]] of book.entries()) {
      const [c, who] = maker === "A" ? [cA, addrA] : [cB, addrB];
      const tx = await offer(`${key}-${i}`, c, who, id, side, mine, theirs, t.deadline);
      if (i === 0 && takeFirst) await (maker === "A" ? take(key, cB, addrB, id, tx) : take(key, cA, addrA, id, tx));
    }
  }

  // 3c. Events: one market per outcome, shown together like Kalshi's
  //     multi-outcome markets. The question reads "<event> · <outcome>"; the
  //     app groups markets on the part before " · ". Each outcome gets a real
  //     price (B offers No, so anyone can back Yes at that chance) and the
  //     favourite gets a deal.
  await pay("fund-demo-wallet-3", addrB, 900);
  const events: { key: string; title: string; how: string; src: string; deadline: number; resolveBy: number; outcomes: [string, number][] }[] = [
    { key: "mvc", title: "Most valuable company at the end of 2026", how: "it is ranked first by market capitalisation at the close on 31 Dec 2026", src: "companiesmarketcap.com",
      deadline: at("2026-12-30T00:00:00Z"), resolveBy: at("2027-01-10T00:00:00Z"), outcomes: [["Nvidia", 0.55], ["Microsoft", 0.2], ["Apple", 0.15], ["Alphabet", 0.1]] },
    { key: "hot100", title: "No. 1 on the Billboard Hot 100 dated 27 December 2026", how: "it is No. 1 on the Hot 100 chart dated 27 Dec 2026", src: "billboard.com",
      deadline: at("2026-12-21T00:00:00Z"), resolveBy: at("2027-01-05T00:00:00Z"),
      outcomes: [["All I Want for Christmas Is You", 0.65], ["Rockin' Around the Christmas Tree", 0.2], ["Jingle Bell Rock", 0.08], ["Any other song", 0.07]] },
    { key: "btc-close", title: "Bitcoin's closing price on 31 December 2026", how: "the CoinGecko daily close for BTC/USD on 31 Dec 2026 (UTC) falls in this range", src: "coingecko.com",
      deadline: at("2026-12-30T00:00:00Z"), resolveBy: at("2027-01-07T00:00:00Z"), outcomes: [["Above $150,000", 0.15], ["$100,000 to $150,000", 0.45], ["Below $100,000", 0.4]] },
    { key: "boxoffice", title: "Top film at the US box office, Christmas weekend 2026", how: "the studio distributes the No. 1 film at the US domestic box office for 25 to 27 Dec 2026", src: "boxofficemojo.com",
      deadline: at("2026-12-24T00:00:00Z"), resolveBy: at("2027-01-08T00:00:00Z"), outcomes: [["Disney", 0.45], ["Universal", 0.2], ["Warner Bros.", 0.15], ["Any other studio", 0.2]] },
  ];
  for (const e of events) {
    for (const [i, [label, chance]] of e.outcomes.entries()) {
      const key = `${e.key}:${i}`;
      const id = await open(key, {
        question: `${e.title} · ${label}`,
        rule: `Yes if the answer is "${label}", that is, ${e.how}, otherwise No. Source: ${e.src}.`,
        deadline: e.deadline, resolveBy: e.resolveBy,
      });
      const pot = 50, yes = Math.max(2, Math.round(pot * chance)), no = Math.max(2, pot - yes);
      const tx = await offer(`${key}`, cB, addrB, id, "No", no, yes, e.deadline);
      if (i === 0) await take(key, cA, addrA, id, tx);
    }
  }

  // 4. Refunds. A voided market returns every stake in full, with no fee.
  //    Anyone may submit the refund; it must pay both sides exactly.
  for (const key of ["demo-void", "demo-settle"]) {
    const id = st.markets[key];
    if (!id || st.txs[`refund:${key}`]) continue;
    for (;;) {
      if ((await cA.fetchMarket(id)).datum.status.kind === "Void") break;
      if (key !== "demo-void") break; // demo-settle is only refunded if the keeper voided it
      log("waiting for the keeper to void demo-void"); more(); await sleep(15_000);
    }
    if ((await cA.fetchMarket(id)).datum.status.kind !== "Void") continue;
    const pos = (await cA.fetchPositions(id))[0];
    if (pos) await step(`refund:${key}`, addrA, () => cA.refund(pos.utxo));
  }

  // 5. Settle path, on a fresh 10 minute market if the first one ran out of
  //    time: trading closes, the reporter (A) says Yes, the keeper on Railway
  //    confirms once the 5 minute challenge window ends, the winner collects.
  let sk = "demo-settle";
  if ((await cA.fetchMarket(st.markets[sk])).datum.status.kind === "Void") sk = "demo-settle-2";
  if (sk === "demo-settle-2" && !st.markets[sk]) {
    const t2 = (await koiosTip()).block_no, now2 = await chainTime(), dl = now2 + 10 * MIN;
    await open(sk, {
      question: `Will Cardano preprod reach block ${t2 + 12} before ${new Date(dl).toISOString().slice(11, 16)} UTC on ${new Date(dl).toISOString().slice(0, 10)}?`,
      rule: `Yes if block ${t2 + 12} on preprod has a timestamp before ${new Date(dl).toISOString()} on preprod.cardanoscan.io, otherwise No.`,
      deadline: dl, resolveBy: dl + 3 * H,
    });
  }
  const sid = st.markets[sk];
  const sm = (await cA.fetchMarket(sid)).datum;
  if (sk === "demo-settle-2") {
    const ot = await offer(`${sk}-A`, cA, addrA, sid, "Yes", 30, 70, sm.deadline);
    await take(sk, cB, addrB, sid, ot);
  }
  if (!st.txs[`propose:${sk}`]) {
    log(`waiting for ${sk} trading to close at ${new Date(sm.deadline).toISOString()}`);
    while ((await chainTime()) < sm.deadline + 30_000) { more(); await sleep(10_000); }
    await step(`propose:${sk}`, addrA, async () => cA.propose(sid, "Yes", (await chainTime()) + 5 * MIN));
  }
  if (!st.txs[`claim:${sk}`]) {
    log(`waiting for the keeper to confirm ${sk}`);
    for (;;) { const s2 = (await cA.fetchMarket(sid)).datum.status; if (s2.kind === "Finalised") break; more(); await sleep(15_000); }
    const pos = (await cA.fetchPositions(sid))[0];
    await step(`claim:${sk}`, addrA, () => cA.claim(pos.utxo)); // A backed Yes, Yes won
  }
  log("seed complete");
}

main().catch((e) => { console.error(e instanceof Error ? e.stack ?? e.message : e); process.exit(1); });

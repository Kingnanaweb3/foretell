// Foretell keeper: a small always-on service that does the two permissionless
// steps people forget, so no market is lost to a race.
//
//   1. Confirm. An unchallenged result can be confirmed by anyone once its
//      challenge window closes. If nobody does before resolve_by, anyone can
//      void the market instead and an honest result is thrown away. The
//      keeper confirms as soon as the window closes. Confirm has no upper
//      time limit on chain, so it is always preferred over Expire.
//   2. Expire. A market still Open or Disputed after resolve_by is voided, so
//      every deal can be refunded.
//
// It holds no one's money and can't change an outcome: both steps are checked
// by the market validator. Its wallet only pays transaction fees.
//
// Config (environment): MNEMONIC (keeper wallet), CARDANO_NETWORK=preprod, and
// a provider (KOIOS_URL, KOIOS_TOKEN or BLOCKFROST_PROJECT_ID). Addresses come
// from ../deployments/<network>.json. PORT serves GET /health and GET /status.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { ForetellContract } from "./foretell.js";
import { createWalletFromEnv, loadEnv, resolveNetwork } from "./node.js";

const EVERY_MS = Number(process.env.KEEPER_INTERVAL_MS ?? 60_000);
const MARGIN_MS = 90_000; // the ledger needs the lower bound to be in the past
const DRY_RUN = process.env.KEEPER_DRY_RUN === "1";

type Action = { at: string; market: string; question: string; step: "confirm" | "expire"; tx?: string; error?: string };
const state = {
  startedAt: new Date().toISOString(),
  network: process.env.CARDANO_NETWORK ?? "preview",
  dryRun: DRY_RUN,
  wallet: "",
  lastRun: null as string | null,
  lastError: null as string | null,
  marketsSeen: 0,
  actions: [] as Action[], // newest first, last 50
};

async function main() {
  const env = loadEnv();
  if (!env.ok) throw new Error(`Missing configuration: ${env.missing.join(", ")}`);
  const dep = JSON.parse(readFileSync(`../deployments/${env.env.network}.json`, "utf-8"));
  if (!dep.deployed) throw new Error(`deployments/${env.env.network}.json says not deployed`);
  const { wallet, provider } = await createWalletFromEnv(env.env);
  const network = await resolveNetwork(env.env, provider);
  state.wallet = await wallet.getChangeAddress();
  const c = new ForetellContract({ provider, network, wallet, settings: dep.settings, treasury: dep.treasury, feeBps: dep.feeBps });
  console.log(`keeper up on ${state.network}, wallet ${state.wallet}${DRY_RUN ? " (dry run)" : ""}`);

  const done = new Set<string>(); // marketId:step already submitted this run

  async function step(marketId: string, question: string, kind: "confirm" | "expire") {
    const key = `${marketId}:${kind}`;
    if (done.has(key)) return;
    const a: Action = { at: new Date().toISOString(), market: marketId, question, step: kind };
    try {
      if (!DRY_RUN) {
        const built = kind === "confirm" ? await c.confirm(marketId) : await c.expire(marketId);
        await built.sign();
        await built.submit();
        a.tx = built.txHash;
      }
      done.add(key);
      console.log(`${kind} ${marketId.slice(0, 12)}… ${a.tx ?? "(dry run)"}`);
    } catch (e) {
      // Someone else may have done it first; the next read will show that.
      a.error = e instanceof Error ? e.message : String(e);
      console.log(`${kind} ${marketId.slice(0, 12)}… failed: ${a.error}`);
    }
    state.actions = [a, ...state.actions].slice(0, 50);
  }

  async function tick() {
    try {
      const now = Date.now();
      const markets = await c.fetchMarkets();
      state.marketsSeen = markets.length;
      for (const { marketId, datum } of markets) {
        const s = datum.status;
        if (s.kind === "Resolving" && now >= s.challengeUntil + MARGIN_MS) {
          await step(marketId, datum.question, "confirm");
        } else if ((s.kind === "Open" || s.kind === "Disputed") && now >= datum.resolveBy + MARGIN_MS) {
          await step(marketId, datum.question, "expire");
        }
      }
      state.lastRun = new Date().toISOString();
      state.lastError = null;
    } catch (e) {
      state.lastError = e instanceof Error ? e.message : String(e);
      console.log(`tick failed: ${state.lastError}`);
    }
  }

  await tick();
  setInterval(tick, EVERY_MS);
}

createServer((req, res) => {
  const ok = state.lastError === null;
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("content-type", "application/json");
  if (req.url === "/health") { res.statusCode = 200; res.end(JSON.stringify({ ok })); return; }
  if (req.url === "/status" || req.url === "/") { res.end(JSON.stringify(state, null, 2)); return; }
  res.statusCode = 404; res.end('{"error":"not found"}');
}).listen(Number(process.env.PORT ?? 8787), () => console.log(`status on :${process.env.PORT ?? 8787}`));

main().catch((e) => { state.lastError = e instanceof Error ? e.message : String(e); console.error(state.lastError); process.exit(1); });

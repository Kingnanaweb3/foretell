import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { type BuiltTx, deserializeAddress, MeshWallet, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { hasBundledBlueprint } from "./contract.js";
import { ForetellContract, type MarketTerms } from "./foretell.js";
import { resolveNetwork, waitForTx, waitUntil } from "./node.js";
import { launchSettings, ProtocolSettings } from "./settings.js";

// End-to-end integration test against a real local devnet (Yaci DevKit). It
// walks the whole protocol with two separate wallets, because the offer
// validator refuses a maker who matches their own offer:
//
//   create a market -> post an offer -> take it -> propose -> confirm -> claim
//
// and checks the two refusals that matter most: a claim before the market is
// finalised, and a maker taking their own offer.
//
// Gated exactly like contract.integration.test.ts: it runs only when a devnet
// is live (INDEXER_URL) and the on-chain blueprint has been bundled, so
// `just test` stays green without one.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function signAndSubmit(built: BuiltTx): Promise<string> {
  await built.sign();
  await built.submit();
  return built.txHash;
}

async function poll<T>(
  fn: () => Promise<T>,
  ok: (v: T) => boolean,
  tries = 60,
  ms = 1000,
): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(ms);
  }
  throw new Error("timed out waiting for the devnet to reach the expected state");
}

/** A funded throwaway wallet on the devnet, with its payment key hash. */
async function fundedWallet(provider: YaciProvider, ada: string[]) {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  // The devnet faucet rejects top-ups that arrive faster than it can get the
  // previous one into a block, with HTTP 500. devnet-test.sh works around the
  // same behaviour when it probes for readiness. Retry rather than fail.
  for (const amount of ada) {
    for (let attempt = 1; ; attempt++) {
      try {
        await provider.addressTopup(address, amount);
        break;
      } catch (err) {
        if (attempt >= 6) throw err;
        await wait(2000 * attempt);
      }
    }
  }
  await poll(
    () => provider.fetchAddressUTxOs(address),
    (utxos) => utxos.length >= ada.length,
  );
  const { pubKeyHash } = deserializeAddress(address);
  return { wallet, words, address, keyHash: pubKeyHash! };
}

(canRun ? describe : describe.skip)("Foretell on a Yaci devnet", () => {
  it("matches two parties and pays the winner", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);

    // A small UTxO for collateral, then two large ones to spend.
    const maker = await fundedWallet(provider, ["10", "10000", "10000"]);
    const taker = await fundedWallet(provider, ["10", "10000", "10000"]);
    // The treasury only receives, so it needs no funding.
    const treasury = await fundedWallet(provider, []);

    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: maker.words,
      },
      provider,
    );

    // Settings, owned by the maker's key and unpaused.
    const launch = await launchSettings({
      provider,
      wallet: maker.wallet,
      network,
      applyDelay: 0,
    });
    await waitForTx(provider, await signAndSubmit(launch.built));
    const settings = new ProtocolSettings({
      provider,
      wallet: maker.wallet,
      network,
      deployment: launch.deployment,
    });
    expect(await settings.read()).toEqual({ paused: false, pending: null });

    const config = {
      provider,
      network,
      settings: settings.ref,
      treasury: treasury.keyHash,
      feeBps: 100, // 1% of the pot, on claim only
    };
    const makerSide = new ForetellContract({ ...config, wallet: maker.wallet });
    const takerSide = new ForetellContract({ ...config, wallet: taker.wallet });

    // Both wallets must derive identical scripts, or nothing lines up.
    expect(takerSide.scripts.marketPolicyId).toBe(makerSide.scripts.marketPolicyId);
    expect(takerSide.scripts.offerAddress).toBe(makerSide.scripts.offerAddress);

    // Short windows: a devnet runs 1 s slots, so this takes about a minute.
    const now = Date.now();
    const terms: MarketTerms = {
      question: "Will this integration test reach a claim?",
      rule: "Resolved Yes when the claim transaction is accepted by this devnet.",
      deadline: now + 30_000,
      resolveBy: now + 300_000,
      resolver: maker.keyHash,
      committee: [maker.keyHash, taker.keyHash],
      quorum: 1,
      bond: 5_000_000n,
    };

    // ---- create -----------------------------------------------------------
    const created = await makerSide.createMarket(settings.ref, terms);
    await waitForTx(provider, await signAndSubmit(created.built), maker.address);
    const marketId = created.marketId;

    const market = await makerSide.fetchMarket(marketId);
    expect(market.datum.status).toEqual({ kind: "Open" });
    expect(market.datum.question).toBe(terms.question);
    expect(market.datum.committee).toEqual(terms.committee);

    // ---- post an offer ----------------------------------------------------
    // The maker backs Yes with 100 ADA and asks 150 ADA from whoever takes No.
    const makerStake = 100_000_000n;
    const takerStake = 150_000_000n;
    const posted = await makerSide.postOffer({
      market: marketId,
      makerSide: "Yes",
      makerStake,
      takerStake,
      expiry: terms.deadline,
    });
    await waitForTx(provider, await signAndSubmit(posted), maker.address);

    const offers = await makerSide.fetchOffers(marketId);
    expect(offers).toHaveLength(1);
    expect(offers[0]!.datum.maker).toBe(maker.keyHash);

    // A maker cannot take their own offer: it would fabricate volume risk-free.
    await expect(makerSide.takeOffer(settings.ref, offers[0]!.utxo)).rejects.toThrow();

    // ---- take it ----------------------------------------------------------
    const took = await takerSide.takeOffer(settings.ref, offers[0]!.utxo);
    await waitForTx(provider, await signAndSubmit(took), taker.address);

    const positions = await takerSide.fetchPositions(marketId);
    expect(positions).toHaveLength(1);
    const position = positions[0]!;
    expect(position.datum.yesParty).toBe(maker.keyHash);
    expect(position.datum.noParty).toBe(taker.keyHash);
    expect(position.datum.yesStake).toBe(makerStake);
    expect(position.datum.noStake).toBe(takerStake);
    // The position really holds both stakes, not just a datum claiming so.
    const held = BigInt(
      position.utxo.output.amount.find((a) => a.unit === "lovelace")!.quantity,
    );
    expect(held).toBeGreaterThanOrEqual(makerStake + takerStake);

    // Nothing pays out before the market is finalised.
    await expect(takerSide.claim(position.utxo)).rejects.toThrow();

    // ---- propose ----------------------------------------------------------
    // Only after trading closes, and only by the resolver, under bond.
    await waitUntil(provider, terms.deadline);
    const challengeUntil = terms.deadline + 30_000;
    const proposed = await makerSide.propose(marketId, "Yes", challengeUntil);
    await waitForTx(provider, await signAndSubmit(proposed), maker.address);

    const resolving = await makerSide.fetchMarket(marketId);
    expect(resolving.datum.status).toEqual({
      kind: "Resolving",
      proposed: "Yes",
      proposer: maker.keyHash,
      challengeUntil,
    });
    // Terms are frozen across the transition.
    expect(resolving.datum.question).toBe(terms.question);
    expect(resolving.datum.resolveBy).toBe(terms.resolveBy);

    // ---- confirm ----------------------------------------------------------
    // Permissionless once the window closes: the taker, who is losing, can
    // still submit it, and that is deliberate.
    await waitUntil(provider, challengeUntil);
    const confirmed = await takerSide.confirm(marketId);
    await waitForTx(provider, await signAndSubmit(confirmed), taker.address);

    const finalised = await makerSide.fetchMarket(marketId);
    expect(finalised.datum.status).toEqual({ kind: "Finalised", outcome: "Yes" });

    // ---- claim ------------------------------------------------------------
    // The maker backed Yes and Yes won, so the maker takes the pot less the fee.
    const fee = makerSide.feeOn(makerStake + takerStake);
    expect(fee).toBe(2_500_000n); // 1% of 250 ADA

    const claimed = await makerSide.claim(position.utxo);
    await waitForTx(provider, await signAndSubmit(claimed), maker.address);

    // The fee reached the treasury, and the position is gone.
    const paid = await provider.fetchAddressUTxOs(
      makerSide.keyAddress(treasury.keyHash),
    );
    const received = paid.reduce(
      (sum, u) =>
        sum + BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0"),
      0n,
    );
    expect(received).toBeGreaterThanOrEqual(fee);
    expect(await makerSide.fetchPositions(marketId)).toHaveLength(0);
  }, 900_000);
});

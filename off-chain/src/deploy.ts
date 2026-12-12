// Preprod deployment for Foretell. Two steps, each safe to rerun:
//
//   npx tsx src/deploy.ts wallet     # make (once) and show the deploy wallet
//   npx tsx src/deploy.ts preprod    # launch Settings, record every address
//
// The deploy wallet's recovery phrase is written to .env.local (gitignored) and
// is never printed. Everything this writes to ../deployments/preprod.json is
// public chain data: script addresses, policy ids, key hashes, tx hashes.
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { MeshWallet, TxBuilder, deserializeAddress, output } from "@meshsdk/core";
import { ForetellContract } from "./foretell.js";
import { createWalletFromEnv, loadDeployment, loadEnv, resolveNetwork, saveDeployment, waitForTx } from "./node.js";
import { launchSettings, settingsRefFor } from "./settings.js";

const OUT = "../deployments/preprod.json";
const FEE_BPS = 100; // 1% of the pot, taken on a winning claim only
const MIN_LOVELACE = 20_000_000n;

function requirePreprod() {
  if (process.env.CARDANO_NETWORK !== "preprod") {
    throw new Error("Run with CARDANO_NETWORK=preprod (the just recipe sets it).");
  }
}

async function wallet(): Promise<void> {
  requirePreprod();
  const hasPhrase = (process.env.MNEMONIC ?? "").trim() !== "" ||
    (existsSync(".env.local") && /^MNEMONIC=/m.test(readFileSync(".env.local", "utf-8")));
  if (!hasPhrase) {
    const words = MeshWallet.brew() as string[];
    appendFileSync(".env.local", `\n# Throwaway preprod deploy wallet. Never reuse on mainnet.\nMNEMONIC="${words.join(" ")}"\n`);
    console.log("Made a new deploy wallet; its recovery phrase is in off-chain/.env.local (not printed).");
  }
  const env = loadEnv();
  if (!env.ok) throw new Error(`Missing: ${env.missing.join(", ")}`);
  const { wallet: w, provider } = await createWalletFromEnv(env.env);
  const address = await w.getChangeAddress();
  const utxos = await provider.fetchAddressUTxOs(address);
  const lovelace = utxos.reduce((s, u) => s + BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0"), 0n);
  console.log(`Deploy wallet: ${address}`);
  console.log(`Key hash:      ${deserializeAddress(address).pubKeyHash}`);
  console.log(`Balance:       ${Number(lovelace) / 1e6} tADA${lovelace < MIN_LOVELACE ? `  (send at least ${Number(MIN_LOVELACE) / 1e6})` : "  (enough to deploy)"}`);
}

async function preprod(): Promise<void> {
  requirePreprod();
  const env = loadEnv();
  if (!env.ok) throw new Error(`Missing: ${env.missing.join(", ")}. Run the wallet step first.`);
  const { wallet: w, provider } = await createWalletFromEnv(env.env);
  const address = await w.getChangeAddress();
  const network = await resolveNetwork(env.env, provider);
  const keyHash = deserializeAddress(address).pubKeyHash;

  let deployment = loadDeployment("settings.preprod.json");
  let settingsTx: string | null = null;
  if (deployment === null) {
    const { built, deployment: d } = await launchSettings({ provider, wallet: w, network, applyDelay: 60_000 });
    await built.sign();
    await built.submit();
    settingsTx = built.txHash;
    console.log(`Settings launch submitted: ${settingsTx}`);
    await waitForTx(provider, settingsTx, address);
    saveDeployment(d, "settings.preprod.json");
    deployment = d;
  } else {
    console.log("Settings already launched on preprod; recording addresses only.");
  }

  const settings = settingsRefFor(deployment, 0);
  const c = new ForetellContract({ provider, network, settings, treasury: keyHash, feeBps: FEE_BPS });
  const s = c.scripts;
  const previous = existsSync(OUT) ? JSON.parse(readFileSync(OUT, "utf-8")) : {};
  const record = {
    ...previous, // keeps hand-kept fields such as keeper and hiddenMarkets
    network: "preprod",
    deployed: true,
    deployedAt: previous.deployedAt ?? new Date().toISOString(),
    settings,
    settingsDeployment: deployment,
    treasury: keyHash,
    feeBps: FEE_BPS,
    scripts: {
      marketPolicyId: s.marketPolicyId,
      marketAddress: s.marketAddress,
      offerAddress: s.offerAddress,
      positionAddress: s.positionAddress,
      positionScriptHash: s.positionScriptHash,
    },
    txs: { ...(previous.txs ?? {}), ...(settingsTx ? { settingsLaunch: settingsTx } : {}) },
  };
  mkdirSync("../deployments", { recursive: true });
  writeFileSync(OUT, `${JSON.stringify(record, null, 2)}\n`);
  console.log(`Recorded ${OUT}`);
  console.log(JSON.stringify(record.scripts, null, 2));
}

// Pays test ADA from the deploy wallet, e.g. to fund the keeper's fee wallet.
async function send(to: string | undefined, ada: string | undefined): Promise<void> {
  requirePreprod();
  if (!to?.startsWith("addr_test1") || !ada || !(Number(ada) > 0)) throw new Error("Usage: deploy.ts send <addr_test1...> <ada>");
  const env = loadEnv();
  if (!env.ok) throw new Error(`Missing: ${env.missing.join(", ")}`);
  const { wallet: w, provider } = await createWalletFromEnv(env.env);
  const network = await resolveNetwork(env.env, provider);
  const builder = new TxBuilder({ network, provider });
  const built = await builder.build([output({ address: to, value: { lovelace: BigInt(Math.round(Number(ada) * 1e6)) } })], { payer: w });
  await built.sign();
  await built.submit();
  console.log(`Sent ${ada} tADA to ${to}: ${built.txHash}`);
  await waitForTx(provider, built.txHash, await w.getChangeAddress());
  console.log("Confirmed.");
}

const cmd = process.argv[2];
(cmd === "wallet" ? wallet() : cmd === "preprod" ? preprod() : cmd === "send" ? send(process.argv[3], process.argv[4])
  : Promise.reject(new Error("Usage: deploy.ts wallet | preprod | send <address> <ada>")))
  .catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });

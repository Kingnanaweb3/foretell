// Everything the app knows about the chain: which network, which provider,
// which deployment, and the connected wallet. Screens import from here only.
import { BlockfrostProvider, BrowserWallet, KoiosProvider, deserializeAddress } from "@meshsdk/core";
import { ForetellContract } from "@foretell/foretell";
import type { SettingsRef } from "@foretell/contract";
import deploymentFile from "../../deployments/preprod.json";

export type Network = "preprod" | "preview" | "mainnet";

export type Deployment = {
  network: Network;
  deployed: boolean;
  settings: SettingsRef | null;
  treasury: string | null;
  feeBps: number;
};

const env = import.meta.env;
export const deployment = deploymentFile as Deployment;
export const network: Network = (env.VITE_NETWORK || deployment.network) as Network;

/** Blockfrost when a project id is set, otherwise Koios (no key needed). */
export function makeProvider(): { provider: BlockfrostProvider | KoiosProvider; name: string } {
  if (env.VITE_BLOCKFROST_PROJECT_ID) {
    return { provider: new BlockfrostProvider(env.VITE_BLOCKFROST_PROJECT_ID), name: "Blockfrost" };
  }
  const host = network === "mainnet" ? "api" : network;
  return env.VITE_KOIOS_TOKEN
    ? { provider: new KoiosProvider(host, env.VITE_KOIOS_TOKEN), name: "Koios" }
    // Mesh wants the network name; a full koios.rest URL returns empty results.
    : { provider: new KoiosProvider(host), name: "Koios" };
}

export const chain = makeProvider();

/** The contract for reading. Rebuilt with a wallet once one connects. */
export function contractFor(wallet?: BrowserWallet): ForetellContract | null {
  if (!deployment.deployed || !deployment.settings || !deployment.treasury) return null;
  return new ForetellContract({
    provider: chain.provider,
    network,
    // the raw CIP-30 connection: the builder reads, balances and signs with it
    wallet: wallet?.walletInstance as never,
    settings: deployment.settings,
    treasury: deployment.treasury,
    feeBps: deployment.feeBps,
  });
}

// ── wallet ────────────────────────────────────────────────────────────────
export type Connected = { wallet: BrowserWallet; id: string; name: string; icon: string; address: string; keyHash: string; lovelace: bigint };

export const installedWallets = () => BrowserWallet.getInstalledWallets();

const NETWORK_ID: Record<Network, number> = { preprod: 0, preview: 0, mainnet: 1 };

export async function connect(id: string): Promise<Connected> {
  const info = installedWallets().find((w) => w.id === id);
  const wallet = await BrowserWallet.enable(id);
  const netId = await wallet.getNetworkId();
  if (netId !== NETWORK_ID[network]) {
    throw new Error(`Your wallet is on ${netId === 1 ? "mainnet" : "a test network"} but Foretell runs on ${network}. Switch the wallet to ${network} and connect again.`);
  }
  const address = await wallet.getChangeAddress();
  const lovelace = BigInt(await wallet.getLovelace());
  const keyHash = deserializeAddress(address).pubKeyHash;
  if (!keyHash) throw new Error("This wallet's address has no payment key, so it can't sign for Foretell. Use a normal wallet account.");
  try { localStorage.setItem("foretell.wallet", id); } catch { /* private mode */ }
  return { wallet, id, name: info?.name ?? id, icon: info?.icon ?? "", address, keyHash, lovelace };
}

/** The wallet's balance read again, after a transaction lands. */
export async function balanceOf(me: Connected): Promise<bigint> {
  return BigInt(await me.wallet.getLovelace());
}

/** A payment key hash from a bech32 address, or the hash itself if given one. */
export function keyHashOf(input: string): string | null {
  const s = input.trim();
  if (/^[0-9a-f]{56}$/i.test(s)) return s.toLowerCase();
  try { return deserializeAddress(s).pubKeyHash || null; } catch { return null; }
}

// The judges a new market gets unless its creator names others: the Foretell
// deploy key (also the treasury) and the keeper's key. Two of them must agree.
const KEEPER_KEY = "9081e3a34c1a91c33a683943941c94d923d73fa32792b009aab3b979";
export const defaultJudges = (): string[] => [deployment.treasury, KEEPER_KEY].filter((k): k is string => !!k);

export const explorerTx = (hash: string) =>
  `https://${network === "mainnet" ? "" : `${network}.`}cardanoscan.io/transaction/${hash}`;

export function lastWallet(): string | null {
  try { return localStorage.getItem("foretell.wallet"); } catch { return null; }
}
export function forgetWallet() {
  try { localStorage.removeItem("foretell.wallet"); } catch { /* ignore */ }
}

// ── formatting ────────────────────────────────────────────────────────────
export const ada = (lovelace: bigint) => {
  const whole = lovelace / 1_000_000n, frac = lovelace % 1_000_000n;
  const f = frac === 0n ? "" : "." + frac.toString().padStart(6, "0").replace(/0+$/, "").slice(0, 2);
  return `${whole.toLocaleString("en-US")}${f} ₳`;
};
export const shortAddr = (a: string) => `${a.slice(0, 12)}…${a.slice(-6)}`;
export const shortKey = (k: string) => `${k.slice(0, 6)}…${k.slice(-4)}`;
/** "12.5" -> 12_500_000n lovelace; null when it isn't a positive amount. */
export function lovelaceFrom(input: string): bigint | null {
  const m = input.trim().replace(/,/g, "").match(/^(\d+)(?:\.(\d{0,6}))?$/);
  if (!m) return null;
  const v = BigInt(m[1]) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0") || "0");
  return v > 0n ? v : null;
}
export const when = (ms: number) =>
  new Date(ms).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

// Everything the app knows about the chain: which network, which provider,
// which deployment, and the connected wallet. Screens import from here only.
import { BlockfrostProvider, BrowserWallet, KoiosProvider } from "@meshsdk/core";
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
  // Mesh wants the network name (given a URL it sends "Bearer undefined").
  const koios = env.VITE_KOIOS_TOKEN ? new KoiosProvider(host, env.VITE_KOIOS_TOKEN) : new KoiosProvider(host);
  // Koios answers the browser's CORS preflight but leaves
  // Access-Control-Allow-Origin off its data responses, so a page can't read
  // them cross-site. Requests go to /koios on this site instead, which Vite
  // (dev, preview) and Vercel (production) proxy to Koios for this network.
  (koios as unknown as { _axiosInstance: { defaults: { baseURL: string } } })._axiosInstance.defaults.baseURL =
    `${location.origin}/koios`;
  return { provider: koios, name: "Koios" };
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
export type Connected = { wallet: BrowserWallet; id: string; name: string; icon: string; address: string; lovelace: bigint };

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
  try { localStorage.setItem("foretell.wallet", id); } catch { /* private mode */ }
  return { wallet, id, name: info?.name ?? id, icon: info?.icon ?? "", address, lovelace };
}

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
export const when = (ms: number) =>
  new Date(ms).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

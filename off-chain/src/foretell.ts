import {
  applyParamsToScript,
  type BuiltTx,
  type Data,
  deserializeAddress,
  deserializeDatum,
  guard,
  type IFetcher,
  type ISubmitter,
  mConStr,
  mConStr0,
  mConStr1,
  mint,
  type NetworkInput,
  networkConfig,
  output,
  outputReference,
  pubKeyAddress,
  referenceInput,
  resolveDataHash,
  resolveScriptHash,
  serializeAddressObj,
  spend,
  stringToHex,
  TxBuilder,
  type TxWallet,
  type UTxO,
  validity,
} from "@meshsdk/core";

import {
  type Blueprint,
  findValidator,
  LANGUAGE_VERSION,
  type SettingsRef,
} from "./contract.js";
import { bundledBlueprint } from "./blueprint.generated.js";

// Core, framework-agnostic bindings for the Foretell protocol: a peer-to-peer
// fixed-odds binary market. Three validators, in the order they depend on each
// other:
//
//   market   (mint + spend) — one identity token per market, and the state
//                             machine Open -> Resolving -> Finalised | Void.
//                             Parameterised by the Settings instance.
//   position (spend)        — holds both stakes of a matched pair. Reads the
//                             market as a REFERENCE input, so any number of
//                             positions settle in parallel. Parameterised by
//                             the market policy, the treasury key and the fee.
//   offer    (spend)        — an unmatched stake. Parameterised by Settings,
//                             the market policy and the position script hash,
//                             so it knows where a match must go.
//
// Like ./contract.ts this module has no Node-only dependencies, so a frontend
// can import it and build the same transactions with a browser wallet.

// ---------------------------------------------------------------------------
// Types mirroring lib/foretell/types.ak
// ---------------------------------------------------------------------------

/** Which side of a binary market a party holds. */
export type Side = "Yes" | "No";

/** The opposite side. Mirrors `opposite` in types.ak. */
export const opposite = (side: Side): Side => (side === "Yes" ? "No" : "Yes");

/** A market's lifecycle. POSIX milliseconds throughout, as on chain. */
export type MarketStatus =
  | { kind: "Open" }
  | { kind: "Resolving"; proposed: Side; proposer: string; challengeUntil: number }
  | { kind: "Disputed"; proposed: Side; proposer: string; challenger: string }
  | { kind: "Finalised"; outcome: Side }
  | { kind: "Void" };

/**
 * The terms of a market, fixed when it is created and frozen from then on:
 * every transition checks they are unchanged.
 *
 * `rule` must carry an objectively verifiable resolution condition AND a named
 * evidence source, for the reason given in types.ak.
 */
export type MarketTerms = {
  /** The question, as plain text. */
  question: string;
  /** How it resolves, and from which source. Plain text. */
  rule: string;
  /** Trading closes at this time (POSIX ms). */
  deadline: number;
  /** After this time (POSIX ms) anyone may void the market. */
  resolveBy: number;
  /** Payment key hash of the party who may propose an outcome. */
  resolver: string;
  /** Payment key hashes of the dispute committee. */
  committee: string[];
  /** How many committee signatures settle a dispute. */
  quorum: number;
  /** Lovelace a proposer, and any challenger, must post. */
  bond: bigint;
};

export type MarketDatum = MarketTerms & { status: MarketStatus };

/** A maker's unmatched stake. Two explicit amounts, never odds notation. */
export type OfferDatum = {
  /** The market's identity token name (hex). */
  market: string;
  maker: string;
  makerSide: Side;
  makerStake: bigint;
  takerStake: bigint;
  expiry: number;
};

/** A matched position holding both stakes. */
export type PositionDatum = {
  market: string;
  yesParty: string;
  noParty: string;
  yesStake: bigint;
  noStake: bigint;
};

// ---------------------------------------------------------------------------
// Encoding to Plutus data (Mesh `Data`: string = byte string, number = integer)
// ---------------------------------------------------------------------------

const sideData = (side: Side): Data => (side === "Yes" ? mConStr0([]) : mConStr1([]));

const statusData = (s: MarketStatus): Data => {
  switch (s.kind) {
    case "Open":
      return mConStr0([]);
    case "Resolving":
      return mConStr1([sideData(s.proposed), s.proposer, s.challengeUntil]);
    case "Disputed":
      return mConStr(2, [sideData(s.proposed), s.proposer, s.challenger]);
    case "Finalised":
      return mConStr(3, [sideData(s.outcome)]);
    case "Void":
      return mConStr(4, []);
  }
};

export const marketDatumData = (m: MarketDatum): Data =>
  mConStr0([
    stringToHex(m.question),
    stringToHex(m.rule),
    m.deadline,
    m.resolveBy,
    m.resolver,
    m.committee,
    m.quorum,
    m.bond,
    statusData(m.status),
  ]);

export const offerDatumData = (o: OfferDatum): Data =>
  mConStr0([
    o.market,
    o.maker,
    sideData(o.makerSide),
    o.makerStake,
    o.takerStake,
    o.expiry,
  ]);

export const positionDatumData = (p: PositionDatum): Data =>
  mConStr0([p.market, p.yesParty, p.noParty, p.yesStake, p.noStake]);

// Redeemers, in the constructor order of types.ak.
const mintCreateMarket = mConStr0([]);
const actionPropose = (outcome: Side): Data => mConStr0([sideData(outcome)]);
const actionChallenge = (challenger: string): Data => mConStr1([challenger]);
const actionConfirm = mConStr(2, []);
const actionDecide = (outcome: Side): Data => mConStr(3, [sideData(outcome)]);
const actionExpire = mConStr(4, []);
const offerCancel = mConStr0([]);
const offerTake = mConStr1([]);
const positionClaim = mConStr0([]);
const positionRefund = mConStr1([]);

// ---------------------------------------------------------------------------
// Decoding inline datums back out of the chain
// ---------------------------------------------------------------------------

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  int?: number | bigint;
  bytes?: string;
  list?: PlutusJson[];
};

/** A Plutus constructor index, or null. Every JS object inherits `constructor`. */
function constrIndex(v: PlutusJson | undefined): number | null {
  const i = v?.constructor;
  return typeof i === "number" || typeof i === "bigint" ? Number(i) : null;
}

const big = (v: PlutusJson | undefined): bigint => BigInt(v?.int ?? 0);
const num = (v: PlutusJson | undefined): number => Number(v?.int ?? 0);
const hex = (v: PlutusJson | undefined): string => v?.bytes ?? "";
const text = (v: PlutusJson | undefined): string =>
  Buffer.from(v?.bytes ?? "", "hex").toString("utf-8");

function decodeSide(v: PlutusJson | undefined): Side {
  const i = constrIndex(v);
  if (i !== 0 && i !== 1) throw new Error("Not a Side");
  return i === 0 ? "Yes" : "No";
}

function decodeStatus(v: PlutusJson | undefined): MarketStatus {
  const f = v?.fields ?? [];
  switch (constrIndex(v)) {
    case 0:
      return { kind: "Open" };
    case 1:
      return {
        kind: "Resolving",
        proposed: decodeSide(f[0]),
        proposer: hex(f[1]),
        challengeUntil: num(f[2]),
      };
    case 2:
      return {
        kind: "Disputed",
        proposed: decodeSide(f[0]),
        proposer: hex(f[1]),
        challenger: hex(f[2]),
      };
    case 3:
      return { kind: "Finalised", outcome: decodeSide(f[0]) };
    case 4:
      return { kind: "Void" };
    default:
      throw new Error("Not a MarketStatus");
  }
}

export function decodeMarketDatum(datumCbor: string): MarketDatum {
  const f = deserializeDatum<PlutusJson>(datumCbor).fields ?? [];
  return {
    question: text(f[0]),
    rule: text(f[1]),
    deadline: num(f[2]),
    resolveBy: num(f[3]),
    resolver: hex(f[4]),
    committee: (f[5]?.list ?? []).map(hex),
    quorum: num(f[6]),
    bond: big(f[7]),
    status: decodeStatus(f[8]),
  };
}

export function decodeOfferDatum(datumCbor: string): OfferDatum {
  const f = deserializeDatum<PlutusJson>(datumCbor).fields ?? [];
  return {
    market: hex(f[0]),
    maker: hex(f[1]),
    makerSide: decodeSide(f[2]),
    makerStake: big(f[3]),
    takerStake: big(f[4]),
    expiry: num(f[5]),
  };
}

export function decodePositionDatum(datumCbor: string): PositionDatum {
  const f = deserializeDatum<PlutusJson>(datumCbor).fields ?? [];
  return {
    market: hex(f[0]),
    yesParty: hex(f[1]),
    noParty: hex(f[2]),
    yesStake: big(f[3]),
    noStake: big(f[4]),
  };
}

// ---------------------------------------------------------------------------
// Validators and derived scripts
// ---------------------------------------------------------------------------

/** The three compiled validators the Foretell flow needs. */
export type ForetellValidators = {
  /** `market` — both the identity minting policy and the state machine. */
  market: string;
  /** `offer` — an unmatched stake. */
  offer: string;
  /** `position` — a matched pair's stakes. */
  position: string;
};

/** Pull the market, offer and position validators out of a blueprint. */
export function getForetellValidators(blueprint: Blueprint): ForetellValidators {
  return {
    // The mint and spend handlers of `market` compile to one script, so either
    // title resolves to the same compiled code.
    market: findValidator(blueprint, "market.mint"),
    offer: findValidator(blueprint, "offer.spend"),
    position: findValidator(blueprint, "position.spend"),
  };
}

/**
 * The Foretell validators bundled at build time. Throws if none was bundled —
 * build the on-chain component, then run the off-chain `just build`.
 */
export function getBundledForetellValidators(): ForetellValidators {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component " +
        "(its `just build` writes ../blueprint/plutus.json), then run the " +
        "off-chain `just build`.",
    );
  }
  return getForetellValidators(bundledBlueprint);
}

/** The parameterised scripts and addresses of one Foretell deployment. */
export type ForetellScripts = {
  marketScript: string;
  /** Policy id of the market identity tokens, and the market script address. */
  marketPolicyId: string;
  marketAddress: string;
  positionScript: string;
  positionScriptHash: string;
  positionAddress: string;
  offerScript: string;
  offerAddress: string;
};

/** Where the contracts read the chain and send transactions. */
export type ForetellProvider = IFetcher & ISubmitter;

export type ForetellContractInput = {
  /** Reads chain state and submits. Give the wallet the same object. */
  provider: ForetellProvider;
  /** "preview", "preprod", "mainnet", or a devnet's `customNetwork(...)`. */
  network: NetworkInput;
  /**
   * The wallet that pays, gets the change, and signs. Optional: without one the
   * contract can still read markets, offers and positions, but not build.
   */
  wallet?: TxWallet;
  /** The Settings instance that can pause the protocol. */
  settings: SettingsRef;
  /** Payment key hash the protocol fee is paid to. */
  treasury: string;
  /** Protocol fee in basis points of the pot, taken on claim only. */
  feeBps: number;
};

/** The smallest fee output a claim makes: above the ledger minimum for a key address. */
export const MIN_FEE_OUTPUT = 1_000_000n;

/** The lovelace held by a UTxO. */
const lovelaceOf = (utxo: UTxO): bigint =>
  BigInt(utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");

/** A UTxO's whole value, as the builder's value shape. */
function valueOf(utxo: UTxO): Record<string, bigint> {
  const value: Record<string, bigint> = {};
  for (const { unit, quantity } of utxo.output.amount) {
    value[unit] = (value[unit] ?? 0n) + BigInt(quantity);
  }
  return value;
}

export class ForetellContract {
  readonly scripts: ForetellScripts;
  private readonly provider: ForetellProvider;
  private readonly wallet: TxWallet | undefined;
  private readonly builder: TxBuilder;
  private readonly networkId: number;
  private readonly treasury: string;
  private readonly feeBps: number;

  constructor(input: ForetellContractInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.treasury = input.treasury;
    this.feeBps = input.feeBps;
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    this.networkId = networkConfig(input.network).networkId === 1 ? 1 : 0;

    const v = getBundledForetellValidators();

    // The parameters chain in one direction, so there is nothing circular to
    // resolve: market depends only on Settings, position on the market policy,
    // and offer on both the market policy and the position script hash.
    const marketScript = applyParamsToScript(v.market, [
      input.settings.policyId,
      input.settings.tokenName,
    ]);
    const marketPolicyId = resolveScriptHash(marketScript, LANGUAGE_VERSION);

    const positionScript = applyParamsToScript(v.position, [
      marketPolicyId,
      input.treasury,
      input.feeBps,
    ]);
    const positionScriptHash = resolveScriptHash(positionScript, LANGUAGE_VERSION);

    const offerScript = applyParamsToScript(v.offer, [
      input.settings.policyId,
      input.settings.tokenName,
      marketPolicyId,
      positionScriptHash,
    ]);

    this.scripts = {
      marketScript,
      marketPolicyId,
      // The market's mint and spend handlers are one script, so market UTxOs
      // live at the address of the policy itself.
      marketAddress: this.builder.scriptAddress({
        code: marketScript,
        version: LANGUAGE_VERSION,
      }),
      positionScript,
      positionScriptHash,
      positionAddress: this.builder.scriptAddress({
        code: positionScript,
        version: LANGUAGE_VERSION,
      }),
      offerScript,
      offerAddress: this.builder.scriptAddress({
        code: offerScript,
        version: LANGUAGE_VERSION,
      }),
    };
  }

  /**
   * A market's identity token name: the hash of the output reference the
   * creating transaction consumes, exactly as `market_id` derives it on chain
   * (`blake2b_256(cbor.serialise(utxo_ref))`). That reference can never be
   * spent twice, so the name is unique without the policy being per-market.
   */
  marketId(seed: { txHash: string; outputIndex: number }): string {
    return resolveDataHash(outputReference(seed.txHash, seed.outputIndex), "JSON");
  }

  /** The full asset unit of a market's identity token. */
  marketUnit(marketId: string): string {
    return this.scripts.marketPolicyId + marketId;
  }

  /** The enterprise address of a payment key, as `from_verification_key` builds it. */
  keyAddress(keyHash: string): string {
    return serializeAddressObj(pubKeyAddress(keyHash), this.networkId);
  }

  /** The wallet that builds, or a clear error when none was given. */
  private get payer(): TxWallet {
    if (this.wallet === undefined) {
      throw new Error("Connect a wallet first: reading needs none, building does.");
    }
    return this.wallet;
  }

  /** The payment key hash behind the wallet's change address. */
  private async ownKeyHash(): Promise<string> {
    const { changeAddress } = await this.builder.readPayer(this.payer);
    const { pubKeyHash } = deserializeAddress(changeAddress);
    if (!pubKeyHash) throw new Error("The wallet's change address has no payment key");
    return pubKeyHash;
  }

  // -------------------------------------------------------------------------
  // Reading the chain
  // -------------------------------------------------------------------------

  /** The Settings UTxO every gated transaction must reference. */
  private async settingsUtxo(settings: SettingsRef): Promise<UTxO> {
    const utxos = await this.provider.fetchAddressUTxOs(
      settings.address,
      settings.policyId + settings.tokenName,
    );
    const utxo = utxos.find((u) => u.output.plutusData !== undefined);
    if (utxo === undefined) {
      throw new Error(
        `Settings UTxO not found at ${settings.address}. ` +
          "Launch the Settings instance first (`just settings-init`).",
      );
    }
    return utxo;
  }

  /** The live UTxO of a market, found by its identity token, with its datum. */
  async fetchMarket(marketId: string): Promise<{ utxo: UTxO; datum: MarketDatum }> {
    const utxos = await this.provider.fetchAddressUTxOs(
      this.scripts.marketAddress,
      this.marketUnit(marketId),
    );
    const utxo = utxos.find((u) => u.output.plutusData !== undefined);
    if (utxo === undefined) {
      throw new Error(`No market ${marketId} at ${this.scripts.marketAddress}`);
    }
    return { utxo, datum: decodeMarketDatum(utxo.output.plutusData!) };
  }

  /** Every live market of this deployment, newest first by creating transaction. */
  async fetchMarkets(): Promise<{ marketId: string; utxo: UTxO; datum: MarketDatum }[]> {
    const utxos = await this.provider.fetchAddressUTxOs(this.scripts.marketAddress);
    const out: { marketId: string; utxo: UTxO; datum: MarketDatum }[] = [];
    for (const utxo of utxos) {
      const token = utxo.output.amount.find((a) => a.unit.startsWith(this.scripts.marketPolicyId));
      if (token === undefined || utxo.output.plutusData === undefined) continue;
      try {
        out.push({
          marketId: token.unit.slice(this.scripts.marketPolicyId.length),
          utxo,
          datum: decodeMarketDatum(utxo.output.plutusData),
        });
      } catch {
        // Anyone can send a UTxO to a script address. Only those carrying the
        // policy's token AND a datum that decodes are markets; skip the rest.
      }
    }
    return out;
  }

  /** Every unmatched offer, or only those on one market. */
  async fetchOffers(
    marketId?: string,
  ): Promise<{ utxo: UTxO; datum: OfferDatum }[]> {
    const utxos = await this.provider.fetchAddressUTxOs(this.scripts.offerAddress);
    return utxos
      .flatMap((utxo) => {
        // Anyone can send a UTxO to a script address; skip what isn't ours.
        if (utxo.output.plutusData === undefined) return [];
        try { return [{ utxo, datum: decodeOfferDatum(utxo.output.plutusData) }]; } catch { return []; }
      })
      .filter((o) => marketId === undefined || o.datum.market === marketId);
  }

  /** Every matched position, or only those on one market. */
  async fetchPositions(
    marketId?: string,
  ): Promise<{ utxo: UTxO; datum: PositionDatum }[]> {
    const utxos = await this.provider.fetchAddressUTxOs(this.scripts.positionAddress);
    return utxos
      .flatMap((utxo) => {
        // Anyone can send a UTxO to a script address; skip what isn't ours.
        if (utxo.output.plutusData === undefined) return [];
        try { return [{ utxo, datum: decodePositionDatum(utxo.output.plutusData) }]; } catch { return []; }
      })
      .filter((p) => marketId === undefined || p.datum.market === marketId);
  }

  /** The position UTxO produced by a `takeOffer` transaction. */
  async getPositionUtxo(txHash: string): Promise<UTxO | undefined> {
    const utxos = await this.provider.fetchUTxOs(txHash);
    return utxos.find((u) => u.output.address === this.scripts.positionAddress);
  }

  // -------------------------------------------------------------------------
  // Market: creation and the state machine
  // -------------------------------------------------------------------------

  /**
   * Build a transaction that mints a market's identity token and locks it at
   * the market script address with `terms` and status Open. Returns the built,
   * UNSIGNED transaction and the market's id, which every offer and position
   * on it refers to.
   *
   * `lovelace` is what the market UTxO itself holds; bonds are added to it
   * later by `propose` and `challenge`.
   */
  createMarket = async (
    settings: SettingsRef,
    terms: MarketTerms,
    lovelace = 5_000_000n,
  ): Promise<{ built: BuiltTx; marketId: string }> => {
    if (terms.quorum < 1) throw new Error("quorum must be at least 1");
    if (terms.quorum > terms.committee.length) {
      throw new Error("quorum cannot exceed the committee size");
    }
    if (terms.deadline >= terms.resolveBy) {
      throw new Error("deadline must come before resolveBy");
    }
    if (terms.bond <= 0n) throw new Error("bond must be positive");

    const settingsUtxo = await this.settingsUtxo(settings);
    const { utxos } = await this.builder.readPayer(this.payer);
    const seed = utxos[0];
    if (seed === undefined) throw new Error("No UTxOs found in wallet");

    const marketId = this.marketId(seed);
    const datum: MarketDatum = { ...terms, status: { kind: "Open" } };

    const built = await this.builder.build(
      [
        // The one-shot name is the hash of this reference, so consuming it
        // here is what makes the market unique.
        spend.pubKey({ utxo: seed, label: "seed" }),
        mint.plutus({
          script: { code: this.scripts.marketScript, version: LANGUAGE_VERSION },
          redeemer: { data: mintCreateMarket },
          assets: { [marketId]: 1n },
        }),
        output({
          address: this.scripts.marketAddress,
          value: { lovelace, [this.marketUnit(marketId)]: 1n },
          datum: { type: "inline", data: marketDatumData(datum) },
          label: "market",
        }),
        referenceInput({ utxo: settingsUtxo, label: "settings" }),
      ],
      { payer: this.payer },
    );
    return { built, marketId };
  };

  /**
   * Move a market to a new status, carrying its terms and value forward. Every
   * transition is the same shape: spend the market, write it back with one
   * field changed, optionally adding a bond or paying bonds out to the keys
   * the validator names.
   */
  private async transition(
    marketId: string,
    redeemer: Data,
    next: (current: MarketDatum) => MarketStatus,
    options: {
      addBond?: boolean;
      /** Bonds leaving the market: lovelace to each payment key. */
      payouts?: { keyHash: string; lovelace: bigint }[];
      signers?: string[];
      from?: number;
      until?: number;
    } = {},
  ): Promise<BuiltTx> {
    const { utxo, datum } = await this.fetchMarket(marketId);
    const bond = options.addBond ? datum.bond : 0n;
    const payouts = options.payouts ?? [];
    const paidOut = payouts.reduce((sum, p) => sum + p.lovelace, 0n);

    const parts: unknown[] = [
      spend.plutus({
        utxo,
        script: { code: this.scripts.marketScript, version: LANGUAGE_VERSION },
        redeemer: { data: redeemer },
        label: "market",
      }),
      output({
        address: this.scripts.marketAddress,
        // Terms are frozen: only `status` differs, and the identity token and
        // any bonds already posted ride along.
        value: { ...valueOf(utxo), lovelace: lovelaceOf(utxo) + bond - paidOut },
        datum: {
          type: "inline",
          data: marketDatumData({ ...datum, status: next(datum) }),
        },
        label: "market",
      }),
    ];
    payouts.forEach((p, i) => {
      parts.push(
        output({
          address: this.keyAddress(p.keyHash),
          value: { lovelace: p.lovelace },
          label: `bond-${i}`,
        }),
      );
    });
    for (const keyHash of options.signers ?? []) {
      parts.push(guard.pubKey({ keyHash }));
    }
    if (options.from !== undefined || options.until !== undefined) {
      parts.push(
        validity({
          ...(options.from !== undefined ? { from: options.from } : {}),
          ...(options.until !== undefined ? { until: options.until } : {}),
        }),
      );
    }
    return this.builder.build(parts as never, { payer: this.payer });
  }

  /**
   * Open -> Resolving. The resolver proposes an outcome and posts the bond.
   * Only valid once trading has closed, so `from` is the market's deadline.
   * `challengeUntil` must be after the deadline and no later than resolveBy.
   */
  propose = async (marketId: string, outcome: Side, challengeUntil: number): Promise<BuiltTx> => {
    const { datum } = await this.fetchMarket(marketId);
    if (challengeUntil <= datum.deadline || challengeUntil > datum.resolveBy) {
      throw new Error("challengeUntil must fall between the deadline and resolveBy");
    }
    return this.transition(
      marketId,
      actionPropose(outcome),
      (m) => ({
        kind: "Resolving",
        proposed: outcome,
        proposer: m.resolver,
        challengeUntil,
      }),
      { addBond: true, signers: [datum.resolver], from: datum.deadline },
    );
  };

  /**
   * Resolving -> Disputed. Anyone may challenge inside the window by matching
   * the bond.
   *
   * The challenger is named in the redeemer, so the transaction may carry any
   * number of other signers — a multi-signature wallet, or a separate fee
   * payer — without the validator mistaking one of them for the challenger.
   */
  challenge = async (marketId: string): Promise<BuiltTx> => {
    const { datum } = await this.fetchMarket(marketId);
    if (datum.status.kind !== "Resolving") {
      throw new Error(`Market ${marketId} is ${datum.status.kind}, not Resolving`);
    }
    const { proposed, proposer, challengeUntil } = datum.status;
    const challenger = await this.ownKeyHash();
    return this.transition(
      marketId,
      actionChallenge(challenger),
      () => ({ kind: "Disputed", proposed, proposer, challenger }),
      { addBond: true, signers: [challenger], until: challengeUntil },
    );
  };

  /**
   * Resolving -> Finalised, the proposal standing unchallenged. Permissionless
   * on purpose: leaving it to the proposer alone would let a resolver sit on
   * an outcome they no longer like.
   */
  confirm = async (marketId: string): Promise<BuiltTx> => {
    const { datum } = await this.fetchMarket(marketId);
    if (datum.status.kind !== "Resolving") {
      throw new Error(`Market ${marketId} is ${datum.status.kind}, not Resolving`);
    }
    const { proposed, proposer, challengeUntil } = datum.status;
    return this.transition(
      marketId,
      actionConfirm,
      () => ({ kind: "Finalised", outcome: proposed }),
      // The proposal stood: its bond goes back to the proposer.
      { from: challengeUntil, payouts: [{ keyHash: proposer, lovelace: datum.bond }] },
    );
  };

  /** Disputed -> Finalised, settled by a quorum of the committee. */
  decide = async (marketId: string, outcome: Side, signers: string[]): Promise<BuiltTx> => {
    const { datum } = await this.fetchMarket(marketId);
    if (datum.status.kind !== "Disputed") {
      throw new Error(`Market ${marketId} is ${datum.status.kind}, not Disputed`);
    }
    const members = signers.filter((s) => datum.committee.includes(s));
    if (members.length < datum.quorum) {
      throw new Error(
        `Need ${datum.quorum} committee signatures, got ${members.length}`,
      );
    }
    // Whoever the committee proves right takes both bonds.
    const { proposed, proposer, challenger } = datum.status;
    const winner = outcome === proposed ? proposer : challenger;
    return this.transition(
      marketId,
      actionDecide(outcome),
      () => ({ kind: "Finalised", outcome }),
      { signers: members, payouts: [{ keyHash: winner, lovelace: 2n * datum.bond }] },
    );
  };

  /**
   * Anything -> Void, once the market is out of time. Permissionless, so an
   * absent resolver cannot freeze every position in the market.
   */
  expire = async (marketId: string): Promise<BuiltTx> => {
    const { datum } = await this.fetchMarket(marketId);
    if (datum.status.kind === "Finalised" || datum.status.kind === "Void") {
      throw new Error(`Market ${marketId} is already ${datum.status.kind}`);
    }
    // Nobody was proven wrong: every bond posted goes back to whoever posted it.
    const st = datum.status;
    const payouts =
      st.kind === "Resolving"
        ? [{ keyHash: st.proposer, lovelace: datum.bond }]
        : st.kind === "Disputed"
          ? st.proposer === st.challenger
            ? [{ keyHash: st.proposer, lovelace: 2n * datum.bond }]
            : [
                { keyHash: st.proposer, lovelace: datum.bond },
                { keyHash: st.challenger, lovelace: datum.bond },
              ]
          : [];
    return this.transition(marketId, actionExpire, () => ({ kind: "Void" }), {
      from: datum.resolveBy,
      payouts,
    });
  };

  // -------------------------------------------------------------------------
  // Offers: posting, matching, withdrawing
  // -------------------------------------------------------------------------

  /**
   * Lock an unmatched stake at the offer script. Two explicit amounts, never
   * odds: `makerStake` is what you lock, `takerStake` is what whoever takes
   * the other side must lock. You win the pot minus the fee if your side is
   * the outcome.
   *
   * Posting is not gated: no script runs, so a paused protocol cannot stop you
   * putting money in, only matching it.
   */
  postOffer = async (offer: Omit<OfferDatum, "maker">): Promise<BuiltTx> => {
    const maker = await this.ownKeyHash();
    const datum: OfferDatum = { ...offer, maker };
    return this.builder.build(
      [
        output({
          address: this.scripts.offerAddress,
          value: { lovelace: offer.makerStake },
          datum: { type: "inline", data: offerDatumData(datum) },
          label: "offer",
        }),
      ],
      { payer: this.payer },
    );
  };

  /**
   * Match an offer in full: both stakes move into one position UTxO and
   * neither side can withdraw after it. The market is attached as a reference
   * input so the validator can check it is still Open, and Settings so a
   * paused protocol stops matching.
   *
   * Exactly one offer in and one position out, which is what the double
   * satisfaction guard requires.
   */
  takeOffer = async (settings: SettingsRef, offerUtxo: UTxO): Promise<BuiltTx> => {
    const offer = decodeOfferDatum(offerUtxo.output.plutusData!);
    const taker = await this.ownKeyHash();
    if (taker === offer.maker) {
      throw new Error("A maker cannot take their own offer");
    }

    const { utxo: marketUtxo, datum: market } = await this.fetchMarket(offer.market);
    if (market.status.kind !== "Open") {
      throw new Error(`Market is ${market.status.kind}, so it is no longer matching`);
    }
    const settingsUtxo = await this.settingsUtxo(settings);

    // The maker chose their side when they posted; the taker is the other one.
    const onYes = offer.makerSide === "Yes";
    const position: PositionDatum = {
      market: offer.market,
      yesParty: onYes ? offer.maker : taker,
      noParty: onYes ? taker : offer.maker,
      yesStake: onYes ? offer.makerStake : offer.takerStake,
      noStake: onYes ? offer.takerStake : offer.makerStake,
    };

    // Both the offer's own expiry and the market's deadline bound the match.
    const until = Math.min(offer.expiry, market.deadline);

    return this.builder.build(
      [
        spend.plutus({
          utxo: offerUtxo,
          script: { code: this.scripts.offerScript, version: LANGUAGE_VERSION },
          redeemer: { data: offerTake },
          label: "offer",
        }),
        output({
          address: this.scripts.positionAddress,
          value: { lovelace: offer.makerStake + offer.takerStake },
          datum: { type: "inline", data: positionDatumData(position) },
          label: "position",
        }),
        referenceInput({ utxo: marketUtxo, label: "market" }),
        referenceInput({ utxo: settingsUtxo, label: "settings" }),
        guard.pubKey({ keyHash: taker }),
        validity({ until }),
      ],
      { payer: this.payer },
    );
  };

  /**
   * Withdraw an unmatched offer. Deliberately ungated by Settings and by the
   * market's state: a pause, or a market that moved on, must never trap a
   * stake that was never matched.
   */
  cancelOffer = async (offerUtxo: UTxO): Promise<BuiltTx> => {
    const offer = decodeOfferDatum(offerUtxo.output.plutusData!);
    return this.builder.build(
      [
        spend.plutus({
          utxo: offerUtxo,
          script: { code: this.scripts.offerScript, version: LANGUAGE_VERSION },
          redeemer: { data: offerCancel },
          label: "offer",
        }),
        guard.pubKey({ keyHash: offer.maker }),
      ],
      { payer: this.payer },
    );
  };

  // -------------------------------------------------------------------------
  // Positions: claiming and refunding
  // -------------------------------------------------------------------------

  /** The protocol fee on a pot, rounded as the validator rounds it. */
  feeOn(pot: bigint): bigint {
    return (pot * BigInt(this.feeBps)) / 10_000n;
  }

  /**
   * What a claim actually pays the treasury. The validator asks for at least
   * the fee; an output can't hold less than the ledger's minimum (under 1 ADA
   * for a plain key address), so on a small pot the fee output is raised to
   * 1 ADA rather than the claim failing to build.
   */
  feePaidOn(pot: bigint): bigint {
    const fee = this.feeOn(pot);
    return fee > 0n && fee < MIN_FEE_OUTPUT ? MIN_FEE_OUTPUT : fee;
  }

  /**
   * Take the pot on a finalised market. The market is READ as a reference
   * input, never spent, so any number of positions settle in the same block.
   *
   * The winner signs, so they decide where their own funds go; the protocol
   * only insists the fee reaches the treasury. Everything above it comes back
   * as change.
   */
  claim = async (positionUtxo: UTxO): Promise<BuiltTx> => {
    const p = decodePositionDatum(positionUtxo.output.plutusData!);
    const { utxo: marketUtxo, datum: market } = await this.fetchMarket(p.market);
    if (market.status.kind !== "Finalised") {
      throw new Error(
        `Market is ${market.status.kind}; only a finalised market pays out`,
      );
    }
    const winner =
      market.status.outcome === "Yes" ? p.yesParty : p.noParty;
    const fee = this.feePaidOn(p.yesStake + p.noStake);

    const parts: unknown[] = [
      spend.plutus({
        utxo: positionUtxo,
        script: { code: this.scripts.positionScript, version: LANGUAGE_VERSION },
        redeemer: { data: positionClaim },
        label: "position",
      }),
      referenceInput({ utxo: marketUtxo, label: "market" }),
      guard.pubKey({ keyHash: winner }),
    ];
    if (fee > 0n) {
      parts.push(
        output({
          address: this.keyAddress(this.treasury),
          value: { lovelace: fee },
          label: "fee",
        }),
      );
    }
    return this.builder.build(parts as never, { payer: this.payer });
  };

  /**
   * Return each party their own stake on a voided market, with no fee: the
   * protocol failed to resolve, so it has earned nothing.
   *
   * Permissionless, and that is the point. Requiring a signature would let one
   * party strand the other's money by never showing up. Anyone may submit it,
   * but it must pay both sides correctly.
   */
  refund = async (positionUtxo: UTxO): Promise<BuiltTx> => {
    const p = decodePositionDatum(positionUtxo.output.plutusData!);
    const { utxo: marketUtxo, datum: market } = await this.fetchMarket(p.market);
    if (market.status.kind !== "Void") {
      throw new Error(`Market is ${market.status.kind}; only a void market refunds`);
    }
    return this.builder.build(
      [
        spend.plutus({
          utxo: positionUtxo,
          script: { code: this.scripts.positionScript, version: LANGUAGE_VERSION },
          redeemer: { data: positionRefund },
          label: "position",
        }),
        referenceInput({ utxo: marketUtxo, label: "market" }),
        output({
          address: this.keyAddress(p.yesParty),
          value: { lovelace: p.yesStake },
          label: "refundYes",
        }),
        output({
          address: this.keyAddress(p.noParty),
          value: { lovelace: p.noStake },
          label: "refundNo",
        }),
      ],
      { payer: this.payer },
    );
  };
}

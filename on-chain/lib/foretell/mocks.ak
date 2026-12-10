use cardano/address
use cardano/assets.{AssetName, PolicyId, add, from_lovelace}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use foretell/types.{MarketDatum, Open, PositionDatum}
use helpers

pub const maker_key =
  #"a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1"

pub const taker_key =
  #"b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2"

pub const stranger_key =
  #"c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3"

pub const position_script =
  #"dddddddddddddddddddddddddddddddddddddddddddddddddddddddd"

pub const test_market = "market-id"

pub fn oref(index: Int) -> OutputReference {
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
    output_index: index,
  }
}

/// An offer UTxO actually holding `lovelace`.
pub fn funded_input(reference: OutputReference, lovelace: Int) -> Input {
  Input {
    output_reference: reference,
    output: Output {
      address: address.from_script(#"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"),
      value: from_lovelace(lovelace),
      datum: NoDatum,
      reference_script: None,
    },
  }
}

/// A Position output at the position script, carrying an inline datum.
pub fn position_output(lovelace: Int, datum: PositionDatum) -> Output {
  Output {
    address: address.from_script(position_script),
    value: from_lovelace(lovelace),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

/// An output that is NOT at the position script — e.g. a thief paying
/// themselves instead of creating a position.
pub fn elsewhere_output(lovelace: Int) -> Output {
  Output {
    address: address.from_verification_key(taker_key),
    value: from_lovelace(lovelace),
    datum: NoDatum,
    reference_script: None,
  }
}

pub fn base_tx() -> Transaction {
  placeholder
}

/// A well-formed market datum: open, with a committee that can reach quorum.
pub fn a_market() -> MarketDatum {
  MarketDatum {
    question: "Will Catalyst Fund 15 pass?",
    rule: "YES if the official Catalyst results page records it as funded.",
    deadline: 5_000,
    resolve_by: 9_000,
    resolver: maker_key,
    committee: [maker_key, taker_key, stranger_key],
    quorum: 2,
    bond: 10_000_000,
    status: Open,
  }
}

/// A market output carrying its identity token, at the market script address.
pub fn market_output(
  policy: PolicyId,
  name: AssetName,
  datum: MarketDatum,
) -> Output {
  Output {
    address: address.from_script(policy),
    value: from_lovelace(5_000_000) |> add(policy, name, 1),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

/// The market as a reference input, for validators that read it.
pub fn market_ref_input(
  policy: PolicyId,
  name: AssetName,
  datum: MarketDatum,
) -> Input {
  Input {
    output_reference: oref(42),
    output: market_output(policy, name, datum),
  }
}

/// A transaction carrying BOTH reference inputs a Take needs: the protocol
/// Settings UTxO and the market being traded.
pub fn with_market(
  tx: Transaction,
  paused: Bool,
  policy: PolicyId,
  name: AssetName,
  m: MarketDatum,
) -> Transaction {
  Transaction {
    ..tx,
    reference_inputs: [
      helpers.mock_settings_input(paused),
      market_ref_input(policy, name, m),
    ],
  }
}

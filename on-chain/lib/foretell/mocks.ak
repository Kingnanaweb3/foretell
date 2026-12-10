use cardano/address
use cardano/assets.{from_lovelace}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use foretell/types.{PositionDatum}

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

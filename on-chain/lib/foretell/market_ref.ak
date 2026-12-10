use aiken/collection/list
use cardano/assets.{AssetName, PolicyId, quantity_of}
use cardano/transaction.{InlineDatum, Transaction}
use foretell/types.{MarketDatum}

/// Read a market's current state from a REFERENCE input.
///
/// Reading rather than consuming is the design decision the whole protocol
/// rests on. If settling a position had to spend the market UTxO, every
/// settlement would queue behind every other and the protocol would collapse
/// under its own success. As a reference input, any number of positions settle
/// in the same block.
///
/// The market is located by its identity token, not by address: the token is
/// unforgeable (one-shot mint from a consumed UTxO), whereas an address can
/// hold any UTxO anyone cares to put there.
pub fn read(
  tx: Transaction,
  market_policy: PolicyId,
  market: AssetName,
) -> MarketDatum {
  expect [found] =
    list.filter(
      tx.reference_inputs,
      fn(i) { quantity_of(i.output.value, market_policy, market) == 1 },
    )
  expect InlineDatum(raw) = found.output.datum
  expect m: MarketDatum = raw
  m
}

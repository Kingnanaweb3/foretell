use aiken/cbor
use aiken/crypto.{blake2b_256}
use cardano/assets.{AssetName}
use cardano/transaction.{OutputReference}

/// A market's identity token name, derived from the UTxO consumed when it was
/// created.
///
/// The gift-card example in this scaffold parameterises its minting policy by
/// a specific UTxO, which gives a different script hash per token. A protocol
/// wants the opposite: ONE policy for every market, so offers and positions can
/// name their market without the off-chain code juggling a script per market.
///
/// Deriving the name from a consumed output reference keeps the one-shot
/// guarantee — that UTxO can only ever be spent once, so the name can only ever
/// be minted once — while leaving a single policy id for the whole protocol.
pub fn market_id(utxo_ref: OutputReference) -> AssetName {
  blake2b_256(cbor.serialise(utxo_ref))
}

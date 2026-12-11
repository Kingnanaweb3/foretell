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

// ------------------------------------------------------------------------
// Cross-check against the off-chain derivation.
//
// off-chain/src/foretell.ts computes the same name with Mesh's
// `resolveDataHash(outputReference(hash, index))`. If the two ever disagree,
// every offer and position would name a market that does not exist, and the
// failure would only show up on a live network. These vectors pin the
// encoding so a mismatch fails `aiken check` instead.
// ------------------------------------------------------------------------

test market_id_matches_offchain_index_0() {
  let r =
    OutputReference {
      transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
      output_index: 0,
    }
  market_id(r) == #"a2e5e227858e84f1a8f9b0c1246e6cbc9336d707d43ba43d0e1cb7c51c45f4c9"
}

test market_id_matches_offchain_index_1() {
  let r =
    OutputReference {
      transaction_id: #"1111111111111111111111111111111111111111111111111111111111111111",
      output_index: 1,
    }
  market_id(r) == #"e6b82f9f17464ed2994ea77bb177f40868f65b48bf290ff060e001cd3000a616"
}

test market_id_matches_offchain_index_3() {
  let r =
    OutputReference {
      transaction_id: #"a1b2c3d4e5f60718293a4b5c6d7e8f901a2b3c4d5e6f708192a3b4c5d6e7f801",
      output_index: 3,
    }
  market_id(r) == #"1b8547a387910a46c4045af68415f322081eec1d3d1a3298cc233d590a86b25a"
}

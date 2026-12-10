use aiken/collection/dict
use aiken/collection/list
use cardano/assets.{AssetName, PolicyId, from_asset}
use cardano/transaction.{OutputReference, Transaction, placeholder}
use foretell/ids.{market_id}
use foretell/types.{Close, CreateMarket, MintAction}
use helpers.{
  mock_input, mock_output_reference, test_policy_id, test_settings_policy,
  test_settings_token_name, with_settings,
}
use protocol_settings

/// The market identity policy.
///
/// Every market is identified by exactly one token, minted in the transaction
/// that creates it. Offers and positions carry that asset name, which is how
/// they name their market unforgeably: if a second token could be minted for an
/// existing market, a forged market UTxO could claim a position's stake.
///
/// One policy serves every market. The asset name is derived from a UTxO
/// consumed in the same transaction, so uniqueness comes from the ledger rather
/// than from a per-market script parameter.
///
/// Minting is gated on the contracts-library Settings protocol: while
/// `pause_protocol` is true no new market can be created. Settings is read as a
/// reference input, and its policy and token name come from validator
/// parameters — never from a datum or redeemer, which a caller controls.
validator market(
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) {
  mint(rdmr: MintAction, policy_id: PolicyId, tx: Transaction) {
    let Transaction { inputs, mint, .. } = tx

    // Exactly one asset of this policy moves in this transaction.
    expect [Pair(asset_name, amount)] =
      mint
        |> assets.tokens(policy_id)
        |> dict.to_pairs()

    when rdmr is {
      CreateMarket -> {
        let settings =
          protocol_settings.read(tx, settings_policy, settings_token_name)
        // The name must be the hash of an output reference this transaction
        // actually consumes. That reference can never be spent again, so this
        // name can never be minted again.
        let name_is_derived =
          list.any(
            inputs,
            fn(input) { asset_name == market_id(input.output_reference) },
          )
        and {
          !settings.pause_protocol,
          amount == 1,
          name_is_derived,
        }
      }

      // Retiring a settled market burns its token. No settings gate: a pause
      // must never trap funds.
      Close -> amount == -1
    }
  }

  else(_) {
    fail
  }
}

// --------------------------------- TESTS --------------------------------------
// ------------------------------------------------------------------------------

fn create_tx(name: AssetName, amount: Int, seed: OutputReference) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [mock_input(seed)],
    mint: from_asset(test_policy_id, name, amount),
  }
}

fn run_mint(rdmr: MintAction, tx: Transaction) -> Bool {
  market.mint(
    test_settings_policy,
    test_settings_token_name,
    rdmr,
    test_policy_id,
    tx,
  )
}

test success_create_market() {
  let seed = mock_output_reference(0)
  let tx = create_tx(market_id(seed), 1, seed) |> with_settings(False)
  run_mint(CreateMarket, tx)
}

/// A name not derived from a consumed UTxO would let the same market identity
/// be minted twice, which breaks every reference to it.
test fail_create_with_underived_name() fail {
  let seed = mock_output_reference(0)
  let tx = create_tx("not-a-real-market-id", 1, seed) |> with_settings(False)
  run_mint(CreateMarket, tx)
}

/// The name must come from a UTxO *this* transaction spends, not any UTxO.
test fail_create_with_unspent_seed() fail {
  let seed = mock_output_reference(0)
  let other = mock_output_reference(7)
  let tx = create_tx(market_id(other), 1, seed) |> with_settings(False)
  run_mint(CreateMarket, tx)
}

test fail_create_with_wrong_amount() fail {
  let seed = mock_output_reference(0)
  let tx = create_tx(market_id(seed), 2, seed) |> with_settings(False)
  run_mint(CreateMarket, tx)
}

test fail_create_when_paused() fail {
  let seed = mock_output_reference(0)
  let tx = create_tx(market_id(seed), 1, seed) |> with_settings(True)
  run_mint(CreateMarket, tx)
}

/// Settings must be present. A missing reference input must not read as
/// "not paused".
test fail_create_without_settings_reference() fail {
  let seed = mock_output_reference(0)
  run_mint(CreateMarket, create_tx(market_id(seed), 1, seed))
}

test success_close_burns() {
  let seed = mock_output_reference(0)
  run_mint(Close, create_tx(market_id(seed), -1, seed))
}

/// A pause must never trap a settled market's funds, so Close ignores settings.
test success_close_while_paused() {
  let seed = mock_output_reference(0)
  run_mint(Close, create_tx(market_id(seed), -1, seed) |> with_settings(True))
}

use aiken/collection/dict
use aiken/collection/list
use cardano/address
use cardano/assets.{AssetName, PolicyId, from_asset, quantity_of}
use cardano/transaction.{InlineDatum, Output, OutputReference, Transaction, placeholder}
use foretell/ids.{market_id}
use foretell/types.{Close, CreateMarket, MarketDatum, MintAction, Open}
use foretell/mocks.{a_market, market_output}
use foretell/types.{Finalised, Yes}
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

        // Minting alone is not enough. Without pinning down WHERE the token
        // goes and WHAT datum travels with it, a minter could create the
        // market already Finalised on an outcome of their choosing, then take
        // offers against a decided result. Locate the output by the token
        // itself — exactly one output may carry it.
        expect [out] =
          list.filter(
            tx.outputs,
            fn(o) { quantity_of(o.value, policy_id, asset_name) == 1 },
          )
        expect InlineDatum(raw) = out.datum
        expect m: MarketDatum = raw

        // This script is both the minting policy and the market's spending
        // validator, so the market lives at its own script address.
        let at_market_script = out.address == address.from_script(policy_id)

        and {
          !settings.pause_protocol,
          amount == 1,
          name_is_derived,
          at_market_script,
          // A market is born Open. Never already decided.
          m.status == Open,
          // A committee that cannot reach quorum would leave disputes
          // unresolvable and funds stuck until the void deadline.
          m.quorum >= 1,
          m.quorum <= list.length(m.committee),
          // Offers must close before resolution starts, and resolution must
          // have a window before the market can be voided.
          m.deadline < m.resolve_by,
          m.bond > 0,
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
  create_tx_with(name, amount, seed, [market_output(test_policy_id, name, a_market())])
}

fn create_tx_with(
  name: AssetName,
  amount: Int,
  seed: OutputReference,
  outs: List<Output>,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [mock_input(seed)],
    outputs: outs,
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

/// A market must be born Open. Allowing any other status would let its creator
/// decide the outcome before a single offer was posted.
test fail_create_already_finalised() fail {
  let seed = mock_output_reference(0)
  let name = market_id(seed)
  let m = MarketDatum { ..a_market(), status: Finalised { outcome: Yes } }
  let tx =
    create_tx_with(name, 1, seed, [market_output(test_policy_id, name, m)])
      |> with_settings(False)
  run_mint(CreateMarket, tx)
}

/// A quorum larger than the committee can never be met, so disputes would be
/// unresolvable and funds stuck until the void deadline.
test fail_create_with_unreachable_quorum() fail {
  let seed = mock_output_reference(0)
  let name = market_id(seed)
  let m = MarketDatum { ..a_market(), quorum: 9 }
  let tx =
    create_tx_with(name, 1, seed, [market_output(test_policy_id, name, m)])
      |> with_settings(False)
  run_mint(CreateMarket, tx)
}

/// Offers must close before resolution begins.
test fail_create_with_deadline_after_resolve_by() fail {
  let seed = mock_output_reference(0)
  let name = market_id(seed)
  let m = MarketDatum { ..a_market(), deadline: 9_999 }
  let tx =
    create_tx_with(name, 1, seed, [market_output(test_policy_id, name, m)])
      |> with_settings(False)
  run_mint(CreateMarket, tx)
}

/// The token must land at the market script. Minted to a wallet it could be
/// paired with any datum the holder liked.
test fail_create_token_not_at_market_script() fail {
  let seed = mock_output_reference(0)
  let name = market_id(seed)
  let stray =
    Output {
      ..market_output(test_policy_id, name, a_market()),
      address: address.from_verification_key(
        #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      ),
    }
  let tx = create_tx_with(name, 1, seed, [stray]) |> with_settings(False)
  run_mint(CreateMarket, tx)
}

/// No market output at all: mint the identity and attach it to nothing.
test fail_create_without_market_output() fail {
  let seed = mock_output_reference(0)
  let tx = create_tx_with(market_id(seed), 1, seed, []) |> with_settings(False)
  run_mint(CreateMarket, tx)
}

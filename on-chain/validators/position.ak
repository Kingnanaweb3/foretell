use aiken/collection/list
use cardano/address.{Address, from_verification_key}
use cardano/assets.{PolicyId, lovelace_of}
use cardano/transaction.{NoDatum, Output, OutputReference, Transaction}
use cardano/assets.{from_lovelace}
use foretell/market_ref
use foretell/mocks.{
  a_market, base_tx, funded_input, maker_key, oref, stranger_key, taker_key,
  test_market, with_market,
}
use foretell/types.{
  Claim, Finalised, MarketDatum, No, PositionAction, PositionDatum, Refund,
  Resolving, Side, Void, Yes,
}
use helpers.{test_settings_policy}

/// A matched position holding both stakes.
///
/// Exactly two exits: the winner claims against a finalised market, or both
/// sides are refunded if the market voided. There is no admin key, no
/// withdrawal, and no path that pays anyone but the two counterparties and the
/// protocol fee.
///
/// `fee_bps` and `treasury` are parameters, so the fee is fixed in the script
/// hash. A fee read from a datum would be a fee the position's creator chose.
validator position(
  market_policy: PolicyId,
  treasury: ByteArray,
  fee_bps: Int,
) {
  spend(
    datum: Option<PositionDatum>,
    rdmr: PositionAction,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(p) = datum

    // THE DESIGN DECISION THIS PROTOCOL RESTS ON.
    // The market is READ, not consumed. If settling had to spend the market
    // UTxO, every position would queue behind every other and the protocol
    // would collapse under its own success. As a reference input, any number
    // of positions settle in the same block.
    let m = market_ref.read(tx, market_policy, p.market)

    expect Some(own_input) =
      list.find(tx.inputs, fn(i) { i.output_reference == own_ref })

    // Double satisfaction guard, same reasoning as the offer validator: two
    // positions settled in one transaction could share a single payout.
    let own_addr = own_input.output.address
    expect [_only_position] =
      list.filter(tx.inputs, fn(i) { i.output.address == own_addr })

    let pot = p.yes_stake + p.no_stake
    let fee = pot * fee_bps / 10_000

    when rdmr is {
      Claim -> {
        // Only a finalised market pays out. Open, Resolving and Void all fail
        // here, which is what stops a claim before the outcome is settled.
        expect Finalised { outcome } = m.status

        let winner =
          when outcome is {
            Yes -> p.yes_party
            No -> p.no_party
          }

        and {
          // The winner authorises the transaction, so they decide where their
          // own funds go. The protocol only insists the fee is paid.
          list.has(tx.extra_signatories, winner),
          paid(tx, from_verification_key(treasury)) >= fee,
          lovelace_of(own_input.output.value) >= pot,
        }
      }

      Refund -> {
        // A voided market returns each party their own stake, and no fee is
        // taken — the protocol failed to resolve, so it has earned nothing.
        expect Void = m.status

        // Deliberately permissionless: requiring a signature would let one
        // party strand the other's money by simply never showing up. Anyone
        // may submit the refund, but it must pay both parties correctly.
        and {
          paid(tx, from_verification_key(p.yes_party)) >= p.yes_stake,
          paid(tx, from_verification_key(p.no_party)) >= p.no_stake,
        }
      }
    }
  }

  else(_) {
    fail
  }
}

/// Total lovelace paid to an address across every output.
///
/// Summed rather than matched on a single output: a wallet may legitimately
/// split a payment, and insisting on one exact output would reject valid
/// transactions for no security gain.
fn paid(tx: Transaction, who: Address) -> Int {
  list.foldr(
    tx.outputs,
    0,
    fn(o: Output, acc: Int) {
      if o.address == who {
        acc + lovelace_of(o.value)
      } else {
        acc
      }
    },
  )
}


// --------------------------------- TESTS --------------------------------------
// ------------------------------------------------------------------------------

const yes_stake = 100_000_000

const no_stake = 150_000_000

const pot = 250_000_000

const treasury_key =
  #"7777777777777777777777777777777777777777777777777777777777"

/// 100 bps of 250 ADA.
const expected_fee = 2_500_000

fn a_position() -> PositionDatum {
  PositionDatum {
    market: test_market,
    yes_party: maker_key,
    no_party: taker_key,
    yes_stake,
    no_stake,
  }
}

fn pay(who: ByteArray, amount: Int) -> Output {
  Output {
    address: from_verification_key(who),
    value: from_lovelace(amount),
    datum: NoDatum,
    reference_script: None,
  }
}

fn settle_tx(
  outs: List<Output>,
  signers: List<ByteArray>,
  status: MarketDatum,
) -> Transaction {
  Transaction {
    ..base_tx(),
    inputs: [funded_input(oref(0), pot)],
    outputs: outs,
    extra_signatories: signers,
  }
    |> with_market(False, test_settings_policy, test_market, status)
}

fn finalised(outcome: Side) -> MarketDatum {
  MarketDatum { ..a_market(), status: Finalised { outcome } }
}

fn voided() -> MarketDatum {
  MarketDatum { ..a_market(), status: Void }
}

fn run(rdmr: PositionAction, tx: Transaction) -> Bool {
  position.spend(
    test_settings_policy,
    treasury_key,
    100,
    Some(a_position()),
    rdmr,
    oref(0),
    tx,
  )
}

test success_yes_wins() {
  let tx =
    settle_tx(
      [pay(treasury_key, expected_fee), pay(maker_key, pot - expected_fee)],
      [maker_key],
      finalised(Yes),
    )
  run(Claim, tx)
}

test success_no_wins() {
  let tx =
    settle_tx(
      [pay(treasury_key, expected_fee), pay(taker_key, pot - expected_fee)],
      [taker_key],
      finalised(No),
    )
  run(Claim, tx)
}

/// The losing side must not be able to claim.
test fail_loser_claims() fail {
  let tx =
    settle_tx(
      [pay(treasury_key, expected_fee), pay(taker_key, pot - expected_fee)],
      [taker_key],
      finalised(Yes),
    )
  run(Claim, tx)
}

/// A stranger cannot claim someone else's winnings.
test fail_stranger_claims() fail {
  let tx =
    settle_tx([pay(treasury_key, expected_fee)], [stranger_key], finalised(Yes))
  run(Claim, tx)
}

/// Claiming before the outcome is settled is the attack the whole lifecycle
/// exists to prevent.
test fail_claim_while_market_open() fail {
  let tx = settle_tx([pay(treasury_key, expected_fee)], [maker_key], a_market())
  run(Claim, tx)
}

test fail_claim_while_resolving() fail {
  let resolving =
    MarketDatum {
      ..a_market(),
      status: Resolving {
        proposed: Yes,
        proposer: stranger_key,
        challenge_until: 9_000,
      },
    }
  let tx = settle_tx([pay(treasury_key, expected_fee)], [maker_key], resolving)
  run(Claim, tx)
}

/// A voided market pays nobody a winning.
test fail_claim_on_voided_market() fail {
  let tx = settle_tx([pay(treasury_key, expected_fee)], [maker_key], voided())
  run(Claim, tx)
}

test fail_claim_without_fee() fail {
  let tx = settle_tx([pay(maker_key, pot)], [maker_key], finalised(Yes))
  run(Claim, tx)
}

test fail_claim_with_short_fee() fail {
  let tx =
    settle_tx([pay(treasury_key, 1), pay(maker_key, pot - 1)], [maker_key], finalised(Yes))
  run(Claim, tx)
}

/// Refund is permissionless by design: requiring a signature would let one
/// party strand the other's money by never showing up.
test success_refund_by_a_stranger() {
  let tx =
    settle_tx(
      [pay(maker_key, yes_stake), pay(taker_key, no_stake)],
      [stranger_key],
      voided(),
    )
  run(Refund, tx)
}

/// Permissionless does not mean unconstrained: both parties must be paid.
test fail_refund_paying_only_one_side() fail {
  let tx = settle_tx([pay(maker_key, yes_stake)], [stranger_key], voided())
  run(Refund, tx)
}

/// Each side gets their OWN stake back, not an equal split.
test fail_refund_with_swapped_amounts() fail {
  let tx =
    settle_tx(
      [pay(maker_key, no_stake), pay(taker_key, yes_stake)],
      [stranger_key],
      voided(),
    )
  run(Refund, tx)
}

/// No refunds from a market that resolved normally.
test fail_refund_on_finalised_market() fail {
  let tx =
    settle_tx(
      [pay(maker_key, yes_stake), pay(taker_key, no_stake)],
      [stranger_key],
      finalised(Yes),
    )
  run(Refund, tx)
}

/// No fee is taken on a void: the protocol failed to resolve, so it has
/// earned nothing.
test success_refund_takes_no_fee() {
  let tx =
    settle_tx(
      [pay(maker_key, yes_stake), pay(taker_key, no_stake)],
      [stranger_key],
      voided(),
    )
  run(Refund, tx)
}

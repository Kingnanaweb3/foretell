use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use aiken/interval.{Finite}
use cardano/address
use cardano/assets.{AssetName, PolicyId, lovelace_of}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, ValidityRange,
}
use foretell/types.{
  Cancel, No, OfferAction, OfferDatum, PositionDatum, Side, Take, Yes,
}
use protocol_settings
use foretell/mocks.{
  base_tx, elsewhere_output, funded_input, maker_key, oref, position_output,
  stranger_key, taker_key, test_market,
}
use helpers.{test_settings_policy, test_settings_token_name, with_settings}

/// An unmatched stake, waiting for a counterparty.
///
/// `position_script` is the hash of the Position validator this offer settles
/// into. It is a PARAMETER, not a datum field: a datum is written by whoever
/// creates the UTxO, so a malicious maker could otherwise point an offer at a
/// script they control and drain any taker who matched it.
validator offer(
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  position_script: ByteArray,
) {
  spend(
    datum: Option<OfferDatum>,
    rdmr: OfferAction,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(o) = datum

    when rdmr is {
      // The maker withdraws. No settings gate: a pause must never trap an
      // unmatched stake.
      Cancel -> list.has(tx.extra_signatories, o.maker)

      Take -> {
        let settings =
          protocol_settings.read(tx, settings_policy, settings_token_name)

        // The offer UTxO really holds what its datum claims. A datum is
        // written by its creator, so it is a claim until the ledger agrees.
        expect Some(own_input) =
          list.find(tx.inputs, fn(i) { i.output_reference == own_ref })
        let offer_funded = lovelace_of(own_input.output.value) >= o.maker_stake

        // Exactly one taker, bound by their signature, and never the maker
        // matching their own offer.
        expect [taker] = tx.extra_signatories
        let taker_is_other = taker != o.maker

        // THE CHECK THIS WHOLE VALIDATOR EXISTS FOR.
        // Taking must produce a Position holding BOTH stakes, with the parties
        // and amounts assigned by the offer. Without it, `Take` is just a spend
        // and the maker's stake walks out of the transaction.
        let pot = o.maker_stake + o.taker_stake
        let position_addr = address.from_script(position_script)

        expect Some(out) =
          list.find(tx.outputs, fn(out) { out.address == position_addr })

        expect InlineDatum(raw) = out.datum
        expect p: PositionDatum = raw

        let (yes_party, no_party) = parties(o.maker_side, o.maker, taker)
        let (yes_stake, no_stake) =
          stakes(o.maker_side, o.maker_stake, o.taker_stake)

        and {
          !settings.pause_protocol,
          offer_funded,
          taker_is_other,
          before(tx.validity_range, o.expiry),
          lovelace_of(out.value) >= pot,
          p.market == o.market,
          p.yes_party == yes_party,
          p.no_party == no_party,
          p.yes_stake == yes_stake,
          p.no_stake == no_stake,
        }
      }
    }
  }

  else(_) {
    fail
  }
}

/// Assign the two sides. The maker chose theirs; the taker gets the other.
fn parties(
  maker_side: Side,
  maker: VerificationKeyHash,
  taker: VerificationKeyHash,
) -> (VerificationKeyHash, VerificationKeyHash) {
  when maker_side is {
    Yes -> (maker, taker)
    No -> (taker, maker)
  }
}

fn stakes(maker_side: Side, maker_stake: Int, taker_stake: Int) -> (Int, Int) {
  when maker_side is {
    Yes -> (maker_stake, taker_stake)
    No -> (taker_stake, maker_stake)
  }
}

/// The transaction must be bounded and end no later than `t`. An unbounded
/// range would let an expired offer be taken at any point in the future.
fn before(range: ValidityRange, t: Int) -> Bool {
  when range.upper_bound.bound_type is {
    Finite(hi) -> hi <= t
    _ -> False
  }
}

// --------------------------------- TESTS --------------------------------------
// ------------------------------------------------------------------------------


const maker_stake = 100_000_000

const taker_stake = 150_000_000

const pot = 250_000_000

const expiry = 5_000

fn an_offer(side: Side) -> OfferDatum {
  OfferDatum {
    market: test_market,
    maker: maker_key,
    maker_side: side,
    maker_stake,
    taker_stake,
    expiry,
  }
}

fn a_position(yes: VerificationKeyHash, no: VerificationKeyHash) -> PositionDatum {
  PositionDatum {
    market: test_market,
    yes_party: yes,
    no_party: no,
    yes_stake: maker_stake,
    no_stake: taker_stake,
  }
}

fn take_tx(outs: List<Output>, signers: List<VerificationKeyHash>, upto: Int) -> Transaction {
  Transaction {
    ..base_tx(),
    inputs: [funded_input(oref(0), maker_stake)],
    outputs: outs,
    extra_signatories: signers,
    validity_range: interval.before(upto),
  }
}

fn run(o: OfferDatum, rdmr: OfferAction, tx: Transaction) -> Bool {
  offer.spend(
    test_settings_policy,
    test_settings_token_name,
    mocks.position_script,
    Some(o),
    rdmr,
    oref(0),
    tx,
  )
}

test success_take() {
  let out = position_output(pot, a_position(maker_key, taker_key))
  let tx = take_tx([out], [taker_key], 4_000) |> with_settings(False)
  run(an_offer(Yes), Take, tx)
}

/// THE ATTACK THIS VALIDATOR EXISTS TO STOP: spend the offer, pay yourself,
/// create no position. Without the output check this succeeds and the maker
/// loses their stake.
test fail_take_without_creating_a_position() fail {
  let tx = take_tx([elsewhere_output(pot)], [taker_key], 4_000) |> with_settings(False)
  run(an_offer(Yes), Take, tx)
}

/// A position that does not hold both stakes short-changes the winner.
test fail_take_with_underfunded_position() fail {
  let out = position_output(maker_stake, a_position(maker_key, taker_key))
  let tx = take_tx([out], [taker_key], 4_000) |> with_settings(False)
  run(an_offer(Yes), Take, tx)
}

/// Swapping the parties would hand the maker's side to the taker.
test fail_take_with_swapped_parties() fail {
  let out = position_output(pot, a_position(taker_key, maker_key))
  let tx = take_tx([out], [taker_key], 4_000) |> with_settings(False)
  run(an_offer(Yes), Take, tx)
}

/// When the maker took No, the taker must end up on Yes.
test success_take_against_a_no_offer() {
  let out =
    position_output(
      pot,
      PositionDatum {
        market: test_market,
        yes_party: taker_key,
        no_party: maker_key,
        yes_stake: taker_stake,
        no_stake: maker_stake,
      },
    )
  let tx = take_tx([out], [taker_key], 4_000) |> with_settings(False)
  run(an_offer(No), Take, tx)
}

/// Matching your own offer would let a maker fabricate volume at no risk.
test fail_maker_takes_own_offer() fail {
  let out = position_output(pot, a_position(maker_key, maker_key))
  let tx = take_tx([out], [maker_key], 4_000) |> with_settings(False)
  run(an_offer(Yes), Take, tx)
}

test fail_take_after_expiry() fail {
  let out = position_output(pot, a_position(maker_key, taker_key))
  let tx = take_tx([out], [taker_key], 9_000) |> with_settings(False)
  run(an_offer(Yes), Take, tx)
}

test fail_take_when_paused() fail {
  let out = position_output(pot, a_position(maker_key, taker_key))
  let tx = take_tx([out], [taker_key], 4_000) |> with_settings(True)
  run(an_offer(Yes), Take, tx)
}

/// Wrong market id would let a position settle against someone else's outcome.
test fail_take_with_wrong_market() fail {
  let out =
    position_output(
      pot,
      PositionDatum {
        market: "a-different-market",
        yes_party: maker_key,
        no_party: taker_key,
        yes_stake: maker_stake,
        no_stake: taker_stake,
      },
    )
  let tx = take_tx([out], [taker_key], 4_000) |> with_settings(False)
  run(an_offer(Yes), Take, tx)
}

test success_cancel_by_maker() {
  let tx = Transaction { ..base_tx(), extra_signatories: [maker_key] }
  run(an_offer(Yes), Cancel, tx)
}

test fail_cancel_by_stranger() fail {
  let tx = Transaction { ..base_tx(), extra_signatories: [stranger_key] }
  run(an_offer(Yes), Cancel, tx)
}

/// A pause must never trap an unmatched stake.
test success_cancel_while_paused() {
  let tx =
    Transaction { ..base_tx(), extra_signatories: [maker_key] }
      |> with_settings(True)
  run(an_offer(Yes), Cancel, tx)
}

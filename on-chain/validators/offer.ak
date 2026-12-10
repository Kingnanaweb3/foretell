use aiken/collection/list
use aiken/interval.{Finite}
use cardano/address
use cardano/assets.{AssetName, PolicyId, lovelace_of}
use cardano/transaction.{
  InlineDatum, Output, OutputReference, Transaction, ValidityRange,
}
use foretell/market_ref
use foretell/mocks
use foretell/mocks.{
  a_market, base_tx, elsewhere_output, funded_input, maker_key, oref,
  position_output, stranger_key, taker_key, test_market, with_market,
}
use foretell/types.{
  Cancel, MarketDatum, No, OfferAction, OfferDatum, Open, PositionDatum,
  Resolving, Side, Take, Yes,
}
use helpers.{test_settings_policy, test_settings_token_name}
use protocol_settings

/// An unmatched stake, waiting for a counterparty.
///
/// `position_script` and `market_policy` are PARAMETERS, not datum fields. A
/// datum is written by whoever creates the UTxO, so a malicious maker could
/// otherwise point an offer at a script they control and drain any taker who
/// matched it. Parameters are fixed at compile time and baked into the script
/// hash; datums are claims until the ledger agrees with them.
validator offer(
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  market_policy: PolicyId,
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
      // The maker withdraws. No settings gate and no market gate: a pause, or
      // a market that moved on, must never trap an unmatched stake.
      Cancel -> list.has(tx.extra_signatories, o.maker)

      Take -> {
        let settings =
          protocol_settings.read(tx, settings_policy, settings_token_name)

        // The market must still be accepting offers. The offer's own expiry is
        // not enough: a market can move to Resolving before an offer lapses,
        // and matching into a market that is already being resolved would mean
        // betting on a known answer.
        let m = market_ref.read(tx, market_policy, o.market)

        // The offer UTxO really holds what its datum claims. A datum is a
        // claim by whoever wrote it until the ledger agrees.
        expect Some(own_input) =
          list.find(tx.inputs, fn(i) { i.output_reference == own_ref })

        // DOUBLE SATISFACTION GUARD.
        // Spending two offers in one transaction would run this validator
        // twice against the SAME position output: both pass, and the second
        // maker's stake walks out of the transaction. Exactly one offer in,
        // exactly one position out.
        let own_addr = own_input.output.address
        expect [_only_offer] =
          list.filter(tx.inputs, fn(i) { i.output.address == own_addr })

        let position_addr = address.from_script(position_script)
        expect [out] =
          list.filter(tx.outputs, fn(out) { out.address == position_addr })

        expect InlineDatum(raw) = out.datum
        expect p: PositionDatum = raw

        // Who ended up on which side. The maker chose theirs when they posted;
        // the taker is simply the other party, whoever signed for it. Deriving
        // the taker from the position rather than from the signatory list
        // leaves the transaction shape free — multi-sig wallets and extra
        // signers do not break a match.
        let (maker_party, taker_party) = sides(o.maker_side, p)
        let (maker_amount, taker_amount) = amounts(o.maker_side, p)

        and {
          !settings.pause_protocol,
          m.status == Open,
          before(tx.validity_range, o.expiry),
          before(tx.validity_range, m.deadline),
          lovelace_of(own_input.output.value) >= o.maker_stake,
          lovelace_of(out.value) >= o.maker_stake + o.taker_stake,
          p.market == o.market,
          maker_party == o.maker,
          // A maker matching their own offer could fabricate volume risk-free.
          taker_party != o.maker,
          list.has(tx.extra_signatories, taker_party),
          maker_amount == o.maker_stake,
          taker_amount == o.taker_stake,
        }
      }
    }
  }

  else(_) {
    fail
  }
}

fn sides(maker_side: Side, p: PositionDatum) -> (ByteArray, ByteArray) {
  when maker_side is {
    Yes -> (p.yes_party, p.no_party)
    No -> (p.no_party, p.yes_party)
  }
}

fn amounts(maker_side: Side, p: PositionDatum) -> (Int, Int) {
  when maker_side is {
    Yes -> (p.yes_stake, p.no_stake)
    No -> (p.no_stake, p.yes_stake)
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

const expiry = 4_500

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

fn a_position(yes: ByteArray, no: ByteArray) -> PositionDatum {
  PositionDatum {
    market: test_market,
    yes_party: yes,
    no_party: no,
    yes_stake: maker_stake,
    no_stake: taker_stake,
  }
}

fn take_tx(
  ins: List<OutputReference>,
  outs: List<Output>,
  signers: List<ByteArray>,
  upto: Int,
) -> Transaction {
  Transaction {
    ..base_tx(),
    inputs: list.map(ins, fn(r) { funded_input(r, maker_stake) }),
    outputs: outs,
    extra_signatories: signers,
    validity_range: interval.before(upto),
  }
}

fn standard_take(outs: List<Output>, signers: List<ByteArray>, upto: Int) -> Transaction {
  take_tx([oref(0)], outs, signers, upto)
    |> with_market(False, test_settings_policy, test_market, a_market())
}

fn run(o: OfferDatum, rdmr: OfferAction, tx: Transaction) -> Bool {
  offer.spend(
    test_settings_policy,
    test_settings_token_name,
    test_settings_policy,
    mocks.position_script,
    Some(o),
    rdmr,
    oref(0),
    tx,
  )
}

test success_take() {
  let out = position_output(pot, a_position(maker_key, taker_key))
  run(an_offer(Yes), Take, standard_take([out], [taker_key], 4_000))
}

/// Extra signers must not break a match. A multi-sig wallet, or a wallet that
/// signs with its change key, is an ordinary taker.
test success_take_with_extra_signers() {
  let out = position_output(pot, a_position(maker_key, taker_key))
  run(an_offer(Yes), Take, standard_take([out], [taker_key, stranger_key], 4_000))
}

/// THE ATTACK THIS VALIDATOR EXISTS TO STOP: spend the offer, pay yourself,
/// create no position. Without the output check the maker simply loses.
test fail_take_without_creating_a_position() fail {
  run(an_offer(Yes), Take, standard_take([elsewhere_output(pot)], [taker_key], 4_000))
}

/// DOUBLE SATISFACTION: two offers consumed, one position produced. Each
/// validator run would otherwise find the same output and pass, and one
/// maker's stake would walk out of the transaction.
test fail_two_offers_one_position() fail {
  let out = position_output(pot, a_position(maker_key, taker_key))
  let tx =
    take_tx([oref(0), oref(1)], [out], [taker_key], 4_000)
      |> with_market(False, test_settings_policy, test_market, a_market())
  run(an_offer(Yes), Take, tx)
}

test fail_take_with_underfunded_position() fail {
  let out = position_output(maker_stake, a_position(maker_key, taker_key))
  run(an_offer(Yes), Take, standard_take([out], [taker_key], 4_000))
}

test fail_take_with_swapped_parties() fail {
  let out = position_output(pot, a_position(taker_key, maker_key))
  run(an_offer(Yes), Take, standard_take([out], [taker_key], 4_000))
}

/// The taker must actually sign. Otherwise anyone could bind a stranger's key
/// as counterparty to a losing position.
test fail_take_without_taker_signature() fail {
  let out = position_output(pot, a_position(maker_key, taker_key))
  run(an_offer(Yes), Take, standard_take([out], [stranger_key], 4_000))
}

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
  run(an_offer(No), Take, standard_take([out], [taker_key], 4_000))
}

test fail_maker_takes_own_offer() fail {
  let out = position_output(pot, a_position(maker_key, maker_key))
  run(an_offer(Yes), Take, standard_take([out], [maker_key], 4_000))
}

test fail_take_after_expiry() fail {
  let out = position_output(pot, a_position(maker_key, taker_key))
  run(an_offer(Yes), Take, standard_take([out], [taker_key], 4_900))
}

/// Past the market's own deadline, even an unexpired offer must not match.
test fail_take_after_market_deadline() fail {
  let out = position_output(pot, a_position(maker_key, taker_key))
  let long = OfferDatum { ..an_offer(Yes), expiry: 20_000 }
  run(long, Take, standard_take([out], [taker_key], 8_000))
}

/// Matching into a market that is already being resolved means betting on a
/// known answer.
test fail_take_when_market_resolving() fail {
  let out = position_output(pot, a_position(maker_key, taker_key))
  let resolving =
    MarketDatum {
      ..a_market(),
      status: Resolving { proposed: Yes, proposer: stranger_key, challenge_until: 9_000 },
    }
  let tx =
    take_tx([oref(0)], [out], [taker_key], 4_000)
      |> with_market(False, test_settings_policy, test_market, resolving)
  run(an_offer(Yes), Take, tx)
}

test fail_take_when_paused() fail {
  let out = position_output(pot, a_position(maker_key, taker_key))
  let tx =
    take_tx([oref(0)], [out], [taker_key], 4_000)
      |> with_market(True, test_settings_policy, test_market, a_market())
  run(an_offer(Yes), Take, tx)
}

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
  run(an_offer(Yes), Take, standard_take([out], [taker_key], 4_000))
}

test success_cancel_by_maker() {
  run(an_offer(Yes), Cancel, Transaction { ..base_tx(), extra_signatories: [maker_key] })
}

test fail_cancel_by_stranger() fail {
  run(an_offer(Yes), Cancel, Transaction { ..base_tx(), extra_signatories: [stranger_key] })
}

/// A pause must never trap an unmatched stake.
test success_cancel_while_paused() {
  run(an_offer(Yes), Cancel, Transaction { ..base_tx(), extra_signatories: [maker_key] })
}

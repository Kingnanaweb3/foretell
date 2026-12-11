use aiken/collection/dict
use aiken/collection/list
use aiken/interval.{Finite}
use cardano/address.{Address, VerificationKey, from_verification_key}
use cardano/assets.{
  AssetName, PolicyId, add, from_asset, from_lovelace, lovelace_of, quantity_of,
}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction,
  ValidityRange, placeholder,
}
use foretell/ids.{market_id}
use foretell/mocks.{a_market, market_output}
use foretell/types.{
  Challenge, Close, Confirm, CreateMarket, Decide, Disputed, Expire, Finalised,
  MarketAction, MarketDatum, MarketStatus, MintAction, No, Open, Propose,
  Resolving, Void, Yes,
}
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
validator market(settings_policy: PolicyId, settings_token_name: AssetName) {
  mint(rdmr: MintAction, policy_id: PolicyId, tx: Transaction) {
    let Transaction { inputs, mint, .. } = tx

    // Exactly one asset of this policy moves in this transaction.
    expect [Pair(asset_name, amount)] = mint
      |> assets.tokens(policy_id)
      |> dict.to_pairs()

    when rdmr is {
      CreateMarket -> {
        let settings = protocol_settings.read(
          tx,
          settings_policy,
          settings_token_name,
        )

        // The name must be the hash of an output reference this transaction
        // actually consumes. That reference can never be spent again, so this
        // name can never be minted again.
        let name_is_derived = list.any(
          inputs,
          fn(input) { asset_name == market_id(input.output_reference) },
        )

        // Minting alone is not enough. Without pinning down WHERE the token
        // goes and WHAT datum travels with it, a minter could create the
        // market already Finalised on an outcome of their choosing, then take
        // offers against a decided result. Locate the output by the token
        // itself — exactly one output may carry it.
        expect [out] = list.filter(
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

      // Retiring a market burns its token. No settings gate: a pause must
      // never trap funds. The spend handler below is what decides whether a
      // market may be retired at all.
      Close -> amount == -1
    }
  }

  /// The market's own lifecycle. This is the only script that may move a
  /// market between states, and every transition re-creates the market UTxO at
  /// this same address carrying its identity token.
  spend(
    datum: Option<MarketDatum>,
    rdmr: MarketAction,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(m) = datum

    expect Some(own_input) = list.find(
      tx.inputs,
      fn(i) { i.output_reference == own_ref },
    )
    let own_value = own_input.output.value
    let own_addr = own_input.output.address

    // Only one market may move per transaction. Two markets sharing one
    // continuing output would let a transition be forged for the second.
    expect [_only_market] = list.filter(
      tx.inputs,
      fn(i) { i.output.address == own_addr },
    )

    when rdmr is {
      // ---- Open -> Resolving -------------------------------------------
      Propose { outcome } -> {
        expect Open = m.status
        expect Some((next, next_lovelace)) = continuing(tx, own_addr)
        expect Resolving { proposed, proposer, challenge_until } = next.status

        and {
          // Nothing may be proposed until trading has closed.
          after(tx.validity_range, m.deadline),
          list.has(tx.extra_signatories, m.resolver),
          proposer == m.resolver,
          proposed == outcome,
          // The window must be real and must end before the market can be
          // voided, or a proposal could outlive the market itself.
          challenge_until > m.deadline,
          challenge_until <= m.resolve_by,
          // The resolver's bond is added to the market UTxO.
          next_lovelace >= lovelace_of(own_value) + m.bond,
          unchanged_terms(m, next),
        }
      }

      // ---- Resolving -> Disputed ---------------------------------------
      Challenge { challenger: named } -> {
        expect Resolving { proposed, proposer, challenge_until } = m.status
        expect Some((next, next_lovelace)) = continuing(tx, own_addr)
        expect  
            Disputed { proposed: d_proposed, proposer: d_proposer, challenger }
          = next.status

        and {
          // Disputes close when the window does.
          before(tx.validity_range, challenge_until),
          d_proposed == proposed,
          d_proposer == proposer,
          // The datum's challenger must be the one the redeemer names, and
          // that key must have signed. Membership, not position: the ledger
          // sorts extra_signatories, so the first entry is whichever key hash
          // happens to sort lowest, not whoever is disputing.
          challenger == named,
          list.has(tx.extra_signatories, challenger),
          // Matching bond, so disputing is not free.
          next_lovelace >= lovelace_of(own_value) + m.bond,
          unchanged_terms(m, next),
        }
      }

      // ---- Resolving -> Finalised (unchallenged) -----------------------
      Confirm -> {
        expect Resolving { proposed, proposer, .. } = m.status
        expect Some((next, next_lovelace)) = continuing(tx, own_addr)
        expect Finalised { outcome } = next.status

        and {
          // Only once the window has closed.
          after(tx.validity_range, challenge_end(m.status)),
          outcome == proposed,
          unchanged_terms(m, next),
          // Nobody disputed the proposal, so its bond goes back to the
          // proposer, and only the bond leaves the market.
          paid_to(tx, proposer) >= m.bond,
          next_lovelace >= lovelace_of(own_value) - m.bond,
        }
      }

      // ---- Disputed -> Finalised ---------------------------------------
      Decide { outcome } -> {
        expect Disputed { proposed, proposer, challenger } = m.status
        expect Some((next, next_lovelace)) = continuing(tx, own_addr)
        expect Finalised { outcome: settled } = next.status

        let signed_by_committee = list.count(
          m.committee,
          fn(member) { list.has(tx.extra_signatories, member) },
        )

        // Whoever the committee proves right takes both bonds: the proposer
        // if the proposal stands, the challenger if it is overturned.
        let winner = if outcome == proposed {
          proposer
        } else {
          challenger
        }

        and {
          settled == outcome,
          signed_by_committee >= m.quorum,
          unchanged_terms(m, next),
          paid_to(tx, winner) >= 2 * m.bond,
          next_lovelace >= lovelace_of(own_value) - 2 * m.bond,
        }
      }

      // ---- anything -> Void --------------------------------------------
      Expire -> {
        expect Some((next, next_lovelace)) = continuing(tx, own_addr)
        expect Void = next.status

        and {
          // Only once the market is genuinely out of time. Permissionless:
          // an absent resolver must not be able to freeze every position.
          after(tx.validity_range, m.resolve_by),
          not_terminal(m.status),
          unchanged_terms(m, next),
          // Nobody was proven wrong, so every bond posted goes back to whoever
          // posted it, and nothing else leaves the market.
          bonds_returned(tx, m.status, m.bond),
          next_lovelace >= lovelace_of(own_value) - bonds_held(m.status, m.bond),
        }
      }
    }
  }

  else(_) {
    fail
  }
}

/// The market UTxO re-created at the same address, with its new datum.
fn continuing(tx: Transaction, own_addr: Address) -> Option<(MarketDatum, Int)> {
  expect [out] = list.filter(tx.outputs, fn(o) { o.address == own_addr })
  expect InlineDatum(raw) = out.datum
  expect next: MarketDatum = raw
  Some((next, lovelace_of(out.value)))
}

/// Everything except `status` is fixed for the life of the market. Without
/// this, a transition could quietly rewrite the question, the committee or the
/// deadline while changing state.
fn unchanged_terms(m: MarketDatum, next: MarketDatum) -> Bool {
  and {
    next.question == m.question,
    next.rule == m.rule,
    next.deadline == m.deadline,
    next.resolve_by == m.resolve_by,
    next.resolver == m.resolver,
    next.committee == m.committee,
    next.quorum == m.quorum,
    next.bond == m.bond,
  }
}

/// Total lovelace paid to outputs whose payment key is `key`, whatever their
/// stake part. Summed, so a wallet may split the payment.
fn paid_to(tx: Transaction, key: ByteArray) -> Int {
  list.foldr(
    tx.outputs,
    0,
    fn(o: Output, acc: Int) {
      if o.address.payment_credential == VerificationKey(key) {
        acc + lovelace_of(o.value)
      } else {
        acc
      }
    },
  )
}

/// The bonds a market holds in each status.
fn bonds_held(status: MarketStatus, bond: Int) -> Int {
  when status is {
    Resolving { .. } -> bond
    Disputed { .. } -> 2 * bond
    _ -> 0
  }
}

/// Every bond goes back to the key that posted it.
fn bonds_returned(tx: Transaction, status: MarketStatus, bond: Int) -> Bool {
  when status is {
    Resolving { proposer, .. } -> paid_to(tx, proposer) >= bond
    Disputed { proposer, challenger, .. } ->
      if proposer == challenger {
        paid_to(tx, proposer) >= 2 * bond
      } else {
        and {
          paid_to(tx, proposer) >= bond,
          paid_to(tx, challenger) >= bond,
        }
      }
    _ -> True
  }
}

fn challenge_end(status: MarketStatus) -> Int {
  when status is {
    Resolving { challenge_until, .. } -> challenge_until
    _ -> 0
  }
}

fn not_terminal(status: MarketStatus) -> Bool {
  when status is {
    Finalised { .. } -> False
    Void -> False
    _ -> True
  }
}

/// The transaction must be bounded and start no earlier than `t`.
fn after(range: ValidityRange, t: Int) -> Bool {
  when range.lower_bound.bound_type is {
    Finite(lo) -> lo >= t
    _ -> False
  }
}

/// The transaction must be bounded and end no later than `t`.
fn before(range: ValidityRange, t: Int) -> Bool {
  when range.upper_bound.bound_type is {
    Finite(hi) -> hi <= t
    _ -> False
  }
}

// --------------------------------- TESTS --------------------------------------
// ------------------------------------------------------------------------------

fn create_tx(name: AssetName, amount: Int, seed: OutputReference) -> Transaction {
  create_tx_with(
    name,
    amount,
    seed,
    [market_output(test_policy_id, name, a_market())],
  )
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
  let tx = create_tx_with(
    name,
    1,
    seed,
    [market_output(test_policy_id, name, m)],
  )
    |> with_settings(False)
  run_mint(CreateMarket, tx)
}

/// A quorum larger than the committee can never be met, so disputes would be
/// unresolvable and funds stuck until the void deadline.
test fail_create_with_unreachable_quorum() fail {
  let seed = mock_output_reference(0)
  let name = market_id(seed)
  let m = MarketDatum { ..a_market(), quorum: 9 }
  let tx = create_tx_with(
    name,
    1,
    seed,
    [market_output(test_policy_id, name, m)],
  )
    |> with_settings(False)
  run_mint(CreateMarket, tx)
}

/// Offers must close before resolution begins.
test fail_create_with_deadline_after_resolve_by() fail {
  let seed = mock_output_reference(0)
  let name = market_id(seed)
  let m = MarketDatum { ..a_market(), deadline: 9_999 }
  let tx = create_tx_with(
    name,
    1,
    seed,
    [market_output(test_policy_id, name, m)],
  )
    |> with_settings(False)
  run_mint(CreateMarket, tx)
}

/// The token must land at the market script. Minted to a wallet it could be
/// paired with any datum the holder liked.
test fail_create_token_not_at_market_script() fail {
  let seed = mock_output_reference(0)
  let name = market_id(seed)
  let stray = Output {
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

// ------------------------ LIFECYCLE TESTS -------------------------------------
// ------------------------------------------------------------------------------

const bond = 10_000_000

const held = 5_000_000

fn market_in(status: MarketStatus) -> Input {
  Input {
    output_reference: mock_output_reference(3),
    output: Output {
      ..market_output(test_policy_id, "m", MarketDatum { ..a_market(), status }),
      value: from_lovelace(held) |> add(test_policy_id, "m", 1),
    },
  }
}

fn market_out(status: MarketStatus, lovelace: Int) -> Output {
  Output {
    ..market_output(test_policy_id, "m", MarketDatum { ..a_market(), status }),
    value: from_lovelace(lovelace) |> add(test_policy_id, "m", 1),
  }
}

fn life_tx(
  from: MarketStatus,
  to: MarketStatus,
  out_lovelace: Int,
  signers: List<ByteArray>,
  range: ValidityRange,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [market_in(from)],
    outputs: [market_out(to, out_lovelace)],
    extra_signatories: signers,
    validity_range: range,
  }
}

fn run_spend(from: MarketStatus, rdmr: MarketAction, tx: Transaction) -> Bool {
  market.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(MarketDatum { ..a_market(), status: from }),
    rdmr,
    mock_output_reference(3),
    tx,
  )
}

/// The market input holding `lovelace`, as it would after its bonds were posted.
fn market_holding(status: MarketStatus, lovelace: Int) -> Input {
  Input {
    output_reference: mock_output_reference(3),
    output: Output {
      ..market_output(test_policy_id, "m", MarketDatum { ..a_market(), status }),
      value: from_lovelace(lovelace) |> add(test_policy_id, "m", 1),
    },
  }
}

fn pay(key: ByteArray, lovelace: Int) -> Output {
  Output {
    address: from_verification_key(key),
    value: from_lovelace(lovelace),
    datum: NoDatum,
    reference_script: None,
  }
}

/// A settling transaction: the market goes from `from` holding `in_lovelace`
/// to `to` holding `out_lovelace`, with `payouts` alongside.
fn settle_tx(
  from: MarketStatus,
  in_lovelace: Int,
  to: MarketStatus,
  out_lovelace: Int,
  payouts: List<Output>,
  signers: List<ByteArray>,
  range: ValidityRange,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [market_holding(from, in_lovelace)],
    outputs: [market_out(to, out_lovelace), ..payouts],
    extra_signatories: signers,
    validity_range: range,
  }
}

fn resolving() -> MarketStatus {
  Resolving { proposed: Yes, proposer: mocks.maker_key, challenge_until: 7_000 }
}

fn disputed() -> MarketStatus {
  Disputed {
    proposed: Yes,
    proposer: mocks.maker_key,
    challenger: mocks.taker_key,
  }
}

test success_propose_after_deadline() {
  let tx = life_tx(
    Open,
    resolving(),
    held + bond,
    [mocks.maker_key],
    interval.after(6_000),
  )
  run_spend(Open, Propose { outcome: Yes }, tx)
}

/// Nothing may be proposed while offers can still be matched.
test fail_propose_before_deadline() fail {
  let tx = life_tx(
    Open,
    resolving(),
    held + bond,
    [mocks.maker_key],
    interval.after(1_000),
  )
  run_spend(Open, Propose { outcome: Yes }, tx)
}

/// Only the designated resolver may propose.
test fail_propose_by_stranger() fail {
  let tx = life_tx(
    Open,
    resolving(),
    held + bond,
    [mocks.stranger_key],
    interval.after(6_000),
  )
  run_spend(Open, Propose { outcome: Yes }, tx)
}

/// Proposing without posting the bond makes a wrong answer free.
test fail_propose_without_bond() fail {
  let tx = life_tx(
    Open,
    resolving(),
    held,
    [mocks.maker_key],
    interval.after(6_000),
  )
  run_spend(Open, Propose { outcome: Yes }, tx)
}

/// The datum a proposal writes must match the outcome it claims.
test fail_propose_recording_other_outcome() fail {
  let lying = Resolving {
    proposed: No,
    proposer: mocks.maker_key,
    challenge_until: 7_000,
  }
  let tx = life_tx(
    Open,
    lying,
    held + bond,
    [mocks.maker_key],
    interval.after(6_000),
  )
  run_spend(Open, Propose { outcome: Yes }, tx)
}

/// A transition must not quietly rewrite the market's terms.
test fail_propose_rewriting_the_question() fail {
  let tampered = Output {
    ..market_out(resolving(), held + bond),
    datum: InlineDatum(
      MarketDatum {
        ..a_market(),
        question: "a different question entirely",
        status: resolving(),
      },
    ),
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [market_in(Open)],
    outputs: [tampered],
    extra_signatories: [mocks.maker_key],
    validity_range: interval.after(6_000),
  }
  run_spend(Open, Propose { outcome: Yes }, tx)
}

fn challenge_by(who: ByteArray) -> MarketAction {
  Challenge { challenger: who }
}

test success_challenge_within_window() {
  let tx = life_tx(
    resolving(),
    disputed(),
    held + bond,
    [mocks.taker_key],
    interval.before(6_500),
  )
  run_spend(resolving(), challenge_by(mocks.taker_key), tx)
}

test fail_challenge_after_window() fail {
  let tx = life_tx(
    resolving(),
    disputed(),
    held + bond,
    [mocks.taker_key],
    interval.before(8_000),
  )
  run_spend(resolving(), challenge_by(mocks.taker_key), tx)
}

test fail_challenge_without_bond() fail {
  let tx = life_tx(
    resolving(),
    disputed(),
    held,
    [mocks.taker_key],
    interval.before(6_500),
  )
  run_spend(resolving(), challenge_by(mocks.taker_key), tx)
}

/// The reason the challenger is named in the redeemer rather than read off
/// the signatory list. The ledger sorts `extra_signatories` by key hash, so
/// a multi-signature wallet, or simply a separate fee payer, puts some other
/// key first. Reading position would reject this valid challenge.
test success_challenge_with_several_signers() {
  let tx = life_tx(
    resolving(),
    disputed(),
    held + bond,
    [mocks.maker_key, mocks.taker_key, mocks.stranger_key],
    interval.before(6_500),
  )
  run_spend(resolving(), challenge_by(mocks.taker_key), tx)
}

/// The other half of that: naming a key is not the same as being it. The
/// datum's challenger must match the redeemer, so a bystander who signs
/// cannot be written into the market as the disputing party.
test fail_challenge_names_wrong_signer() fail {
  let tx = life_tx(
    resolving(),
    disputed(),
    held + bond,
    [mocks.maker_key, mocks.taker_key],
    interval.before(6_500),
  )
  // The continuing datum says taker_key disputed; the redeemer claims it was
  // maker_key. Both signed, so only the cross-check catches it.
  run_spend(resolving(), challenge_by(mocks.maker_key), tx)
}

/// A challenger who did not sign cannot be named either.
test fail_challenge_named_key_did_not_sign() fail {
  let tx = life_tx(
    resolving(),
    disputed(),
    held + bond,
    [mocks.maker_key],
    interval.before(6_500),
  )
  run_spend(resolving(), challenge_by(mocks.taker_key), tx)
}

/// Anyone may confirm an unchallenged proposal. Leaving it to the proposer
/// alone would let a resolver sit on an outcome they no longer like.
test success_confirm_by_anyone_after_window() {
  let tx = settle_tx(
    resolving(),
    held + bond,
    Finalised { outcome: Yes },
    held,
    [pay(mocks.maker_key, bond)],
    [mocks.stranger_key],
    interval.after(7_000),
  )
  run_spend(resolving(), Confirm, tx)
}

test fail_confirm_before_window_closes() fail {
  let tx = life_tx(
    resolving(),
    Finalised { outcome: Yes },
    held,
    [mocks.stranger_key],
    interval.after(6_000),
  )
  run_spend(resolving(), Confirm, tx)
}

/// Confirming must finalise the outcome that was actually proposed.
test fail_confirm_flipping_the_outcome() fail {
  let tx = life_tx(
    resolving(),
    Finalised { outcome: No },
    held,
    [mocks.stranger_key],
    interval.after(7_000),
  )
  run_spend(resolving(), Confirm, tx)
}

test success_decide_with_quorum() {
  let tx = settle_tx(
    disputed(),
    held + 2 * bond,
    Finalised { outcome: No },
    held,
    [pay(mocks.taker_key, 2 * bond)],
    [mocks.maker_key, mocks.taker_key],
    interval.after(7_500),
  )
  run_spend(disputed(), Decide { outcome: No }, tx)
}

/// One committee member is not a quorum of two.
test fail_decide_below_quorum() fail {
  let tx = life_tx(
    disputed(),
    Finalised { outcome: No },
    held,
    [mocks.maker_key],
    interval.after(7_500),
  )
  run_spend(disputed(), Decide { outcome: No }, tx)
}

/// Signatures from outside the committee do not count toward quorum.
test fail_decide_with_outsiders() fail {
  let outsider = #"9999999999999999999999999999999999999999999999999999999999"
  let tx = life_tx(
    disputed(),
    Finalised { outcome: No },
    held,
    [outsider, mocks.stranger_key],
    interval.after(7_500),
  )
  run_spend(disputed(), Decide { outcome: No }, tx)
}

/// Permissionless by design: an absent resolver must not be able to freeze
/// every position in the market.
test success_expire_by_anyone() {
  let tx = life_tx(
    Open,
    Void,
    held,
    [mocks.stranger_key],
    interval.after(9_500),
  )
  run_spend(Open, Expire, tx)
}

test fail_expire_before_resolve_by() fail {
  let tx = life_tx(
    Open,
    Void,
    held,
    [mocks.stranger_key],
    interval.after(6_000),
  )
  run_spend(Open, Expire, tx)
}

/// A settled market must not be voided out from under its winners.
test fail_expire_a_finalised_market() fail {
  let tx = life_tx(
    Finalised { outcome: Yes },
    Void,
    held,
    [mocks.stranger_key],
    interval.after(9_500),
  )
  run_spend(Finalised { outcome: Yes }, Expire, tx)
}

// ------------------------ BOND PAYOUT TESTS -----------------------------------
// ------------------------------------------------------------------------------

/// An unchallenged proposal stood, so its bond must go back to the proposer.
test fail_confirm_keeping_the_bond() fail {
  let tx = settle_tx(
    resolving(),
    held + bond,
    Finalised { outcome: Yes },
    held,
    [],
    [mocks.stranger_key],
    interval.after(7_000),
  )
  run_spend(resolving(), Confirm, tx)
}

/// Confirm is permissionless, so whoever submits it must not walk off with
/// the bond by paying it to themselves.
test fail_confirm_paying_the_bond_to_the_submitter() fail {
  let tx = settle_tx(
    resolving(),
    held + bond,
    Finalised { outcome: Yes },
    held,
    [pay(mocks.stranger_key, bond)],
    [mocks.stranger_key],
    interval.after(7_000),
  )
  run_spend(resolving(), Confirm, tx)
}

/// Only the bond may leave: the rest of the market's value stays put.
test fail_confirm_draining_the_market() fail {
  let tx = settle_tx(
    resolving(),
    held + bond,
    Finalised { outcome: Yes },
    held - 1_000_000,
    [pay(mocks.maker_key, bond), pay(mocks.stranger_key, 1_000_000)],
    [mocks.stranger_key],
    interval.after(7_000),
  )
  run_spend(resolving(), Confirm, tx)
}

/// The committee upheld the proposal: the proposer takes both bonds.
test success_decide_upheld_pays_the_proposer() {
  let tx = settle_tx(
    disputed(),
    held + 2 * bond,
    Finalised { outcome: Yes },
    held,
    [pay(mocks.maker_key, 2 * bond)],
    [mocks.maker_key, mocks.taker_key],
    interval.after(7_500),
  )
  run_spend(disputed(), Decide { outcome: Yes }, tx)
}

/// The committee overturned the proposal, so the proposer must not be paid.
test fail_decide_overturned_paying_the_proposer() fail {
  let tx = settle_tx(
    disputed(),
    held + 2 * bond,
    Finalised { outcome: No },
    held,
    [pay(mocks.maker_key, 2 * bond)],
    [mocks.maker_key, mocks.taker_key],
    interval.after(7_500),
  )
  run_spend(disputed(), Decide { outcome: No }, tx)
}

/// The winner gets both bonds, not just their own back.
test fail_decide_paying_one_bond() fail {
  let tx = settle_tx(
    disputed(),
    held + 2 * bond,
    Finalised { outcome: No },
    held + bond,
    [pay(mocks.taker_key, bond)],
    [mocks.maker_key, mocks.taker_key],
    interval.after(7_500),
  )
  run_spend(disputed(), Decide { outcome: No }, tx)
}

/// The committee never ruled: each side gets its own bond back.
test success_expire_disputed_returns_both_bonds() {
  let tx = settle_tx(
    disputed(),
    held + 2 * bond,
    Void,
    held,
    [pay(mocks.maker_key, bond), pay(mocks.taker_key, bond)],
    [mocks.stranger_key],
    interval.after(9_500),
  )
  run_spend(disputed(), Expire, tx)
}

test fail_expire_disputed_keeping_the_challenger_bond() fail {
  let tx = settle_tx(
    disputed(),
    held + 2 * bond,
    Void,
    held,
    [pay(mocks.maker_key, 2 * bond)],
    [mocks.stranger_key],
    interval.after(9_500),
  )
  run_spend(disputed(), Expire, tx)
}

/// A proposal nobody confirmed in time: the proposer still gets the bond back.
test success_expire_resolving_returns_the_bond() {
  let tx = settle_tx(
    resolving(),
    held + bond,
    Void,
    held,
    [pay(mocks.maker_key, bond)],
    [mocks.stranger_key],
    interval.after(9_500),
  )
  run_spend(resolving(), Expire, tx)
}

/// Expire is permissionless, so it must not let anyone take the market's value.
test fail_expire_open_draining_the_market() fail {
  let tx = settle_tx(
    Open,
    held,
    Void,
    2_000_000,
    [pay(mocks.stranger_key, held - 2_000_000)],
    [mocks.stranger_key],
    interval.after(9_500),
  )
  run_spend(Open, Expire, tx)
}

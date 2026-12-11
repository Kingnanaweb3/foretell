use aiken/crypto.{VerificationKeyHash}
use cardano/assets.{AssetName}

/// Which side of a binary market a party holds.
pub type Side {
  Yes
  No
}

/// A market's lifecycle.
///
/// `Open`      — offers can be posted and taken, until `deadline`.
/// `Resolving` — an outcome has been proposed under bond; it can be challenged
///               until `challenge_until`.
/// `Finalised` — the outcome is settled. Positions read this state as a
///               REFERENCE INPUT, so any number of them settle in parallel.
/// `Void`      — the question could not be resolved. Every position refunds
///               each party their own stake. This is not an edge case: badly
///               worded questions are the most common real failure in
///               prediction markets, and a protocol with only Yes and No has
///               no answer for them.
pub type MarketStatus {
  Open
  Resolving { proposed: Side, proposer: VerificationKeyHash, challenge_until: Int }
  Disputed {
    proposed: Side,
    proposer: VerificationKeyHash,
    challenger: VerificationKeyHash,
  }
  Finalised { outcome: Side }
  Void
}

/// The market itself. Consumed only on a state transition; read by reference
/// everywhere else.
///
/// `rule` must carry an objectively verifiable resolution condition AND a
/// named evidence source. "Will Leios ship in 2027" is unresolvable — mainnet
/// activation, first testnet, or announcement? The rule says which, and where
/// the answer is read from.
pub type MarketDatum {
  question: ByteArray,
  rule: ByteArray,
  deadline: Int,
  resolve_by: Int,
  resolver: VerificationKeyHash,
  committee: List<VerificationKeyHash>,
  quorum: Int,
  bond: Int,
  status: MarketStatus,
}

/// A maker's unmatched stake, waiting for someone to take the other side.
///
/// Two explicit amounts, never odds notation: `maker_stake` is what the maker
/// locked, `taker_stake` is what a taker must lock. Nothing for a validator or
/// a user to misinterpret.
pub type OfferDatum {
  market: AssetName,
  maker: VerificationKeyHash,
  maker_side: Side,
  maker_stake: Int,
  taker_stake: Int,
  expiry: Int,
}

/// A matched position holding both stakes. Exactly two exits: the winner
/// claims against a finalised market, or both sides refund if it voided.
pub type PositionDatum {
  market: AssetName,
  yes_party: VerificationKeyHash,
  no_party: VerificationKeyHash,
  yes_stake: Int,
  no_stake: Int,
}

/// Market state transitions.
pub type MarketAction {
  /// The designated resolver proposes an outcome, under bond. Open -> Resolving.
  Propose { outcome: Side }
  /// Anyone disputes the proposal within the window, under matching bond.
  /// Resolving -> Disputed.
  ///
  /// The challenger is NAMED here rather than read off the signatory list.
  /// `extra_signatories` is sorted by key hash by the ledger, so taking its
  /// first entry only worked while the challenger happened to be the only
  /// signer — it broke for multi-signature wallets and for any transaction
  /// with a separate fee payer. Same class of bug as the offer validator's.
  Challenge { challenger: VerificationKeyHash }
  /// The challenge window passed unchallenged, so the proposal stands. Anyone
  /// may submit it — leaving this to the proposer alone would let a resolver
  /// sit on an outcome they no longer like. Resolving -> Finalised.
  Confirm
  /// The committee settles a dispute with quorum signatures.
  /// Disputed -> Finalised.
  Decide { outcome: Side }
  /// Past `resolve_by` with no outcome, anyone may void it so stakes can be
  /// refunded. Without this, an absent resolver freezes every position in the
  /// market permanently.
  Expire
}

pub type OfferAction {
  /// Maker withdraws an unmatched offer.
  Cancel
  /// A taker matches in full, producing a Position holding both stakes.
  Take
}

pub type PositionAction {
  /// Winner claims the pot, reading the finalised market by reference.
  Claim
  /// Market voided: each party takes back their own stake.
  Refund
}

/// Market identity token minting.
pub type MintAction {
  /// One-shot: mints exactly one identity token, tied to a spent UTxO.
  CreateMarket
  Close
}

/// The side opposite to the given one.
pub fn opposite(side: Side) -> Side {
  when side is {
    Yes -> No
    No -> Yes
  }
}

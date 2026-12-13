# Foretell

**Peer-to-peer, fixed-odds prediction markets on Cardano. You know your payout, the rule and the judges before you stake, and a question that can't be settled refunds every stake.**

Built for the Cardano DevX Hackathon (Always True x IOG), December 2026. Aiken on-chain, MeshJS off-chain, Yaci DevKit devnet, scaffolded with `cardano-init`, gated by IOG's contracts-library Settings.

- Landing page and app: https://foretell-liart.vercel.app (app at [/app](https://foretell-liart.vercel.app/app)), or run it locally with one command, below
- Pitch deck (6 pages, PDF): https://foretell-liart.vercel.app/foretell-pitch-deck.pdf, also in this repo at [`frontend/public/foretell-pitch-deck.pdf`](frontend/public/foretell-pitch-deck.pdf)

**Team:** Kinnah Joshua Nana ([Kingnanaweb3](https://github.com/Kingnanaweb3)), solo entry.

## Run the app

One command, against preprod, with no keys needed:

```bash
just app          # installs, then serves the landing page and the app on http://localhost:4321
```

Open http://localhost:4321/app and connect a Cardano browser wallet (Lace, Eternl or similar) switched to **Preprod**. Test ADA comes from the [Cardano faucet](https://docs.cardano.org/cardano-testnets/tools/faucet).

The app reads the chain through public Koios by default. To use your own key, copy `frontend/.env.example` to `frontend/.env.local` and set one of:

| Variable | Provider |
| --- | --- |
| `VITE_KOIOS_TOKEN` | Koios, with a free key from koios.rest for higher rate limits |
| `VITE_BLOCKFROST_PROJECT_ID` | Blockfrost, a preprod project id from blockfrost.io (used instead of Koios when set) |

What you can do in the app, all signed with your own wallet:

- Browse markets. A question can be a plain Yes or No, or an event with 2 to 6 outcomes (each outcome is its own market, grouped by the question text before ` · `).
- Take an open offer, or post your own price on either side, and cancel it while nobody has taken it.
- Open a market: question, what makes it Yes, the named source, closing time, settle-by time, bond and judges.
- Report, challenge, confirm, decide (judges), void after the settle-by time, then collect or refund.

Amounts show in US dollars at the live ADA price (CoinGecko, through the site's `/price` route), with the ADA amount beside them. Stakes always settle in ADA; test ADA has no value.

Either key is built into the page, so use a free testnet key. The app builds every transaction with the same code the devnet tests run (`off-chain/src/foretell.ts`) and the addresses in `deployments/preprod.json`.

## The problem

Prediction market traders lose money even when they read the event right:

1. **Vague rules.** Polymarket's $237M "Will Zelenskyy wear a suit?" market said only "consensus of credible reporting". Reuters and the BBC called his NATO outfit a suit, and a UMA token-holder vote still settled it No (July 2025).
2. **Judges nobody chose.** Disputes go to whoever holds the most governance tokens that day. A $7M Ukraine minerals market resolved Yes after a large UMA holder pushed the vote, with no refunds (March 2025).
3. **No refund for a bad question.** An unanswerable market pays 50-50, so a 30-cent buyer still "wins" and an 80-cent buyer still "loses".

## What Foretell does

| Promise | How the contracts enforce it |
| --- | --- |
| No house | Users stake directly against each other. A maker posts an offer naming two amounts (their stake and the taker's stake). A taker matches it in full and a Position UTxO holds both stakes. No pool, no protocol liquidity, no slippage. |
| The rule is frozen | The market datum stores the question, the rule (condition plus evidence source), deadlines, resolver, committee, quorum and bond. Every state change must leave all of them unchanged (`unchanged_terms` in `market.ak`). |
| The judges are named | Each market lists its committee keys and quorum at creation. Only quorum signatures from that list can settle a dispute. |
| Your stake comes back | Past `resolve_by`, anyone can void a market that is still Open, Resolving or Disputed. Each position then refunds both parties their own stake, with no fee and no signature needed. |
| Settlement scales | Positions read the finalised market as a **reference input**, so any number of positions settle in parallel instead of queuing on one shared UTxO. |

## How a market settles

1. **Create.** One-shot mint of a market identity token whose name is `blake2b_256(cbor(spent UTxO ref))`, so it can never be minted twice. The market must be born `Open`, with `quorum` between 1 and the committee size, `deadline  resolve_by` and a bond above zero.
2. **Trade.** Makers post offers, takers take them. Each take creates one Position. Makers can cancel unmatched offers at any time, even while the protocol is paused.
3. **Propose.** After `deadline`, only the named resolver can propose Yes or No, adding the bond to the market UTxO and setting a challenge window that ends on or before `resolve_by`.
4. **Challenge.** Inside the window, anyone can dispute by posting a matching bond. The challenger is named in the redeemer and must sign (membership check, not signer order).
5. **Confirm or Decide.** If unchallenged, anyone can confirm the proposal once the window closes, so a resolver can't sit on an outcome. If disputed, the committee settles it with quorum signatures.
6. **Expire.** If the market is not finalised by `resolve_by`, anyone can void it.
7. **Claim or Refund.** On a finalised market the winner claims the pot, minus the protocol fee. On a void market anyone can submit the refund, which must pay both parties their own stake.

## How payouts work

Every bet is a deal between two people, sealed in its own box on the chain (a Position UTxO).

1. **Offer.** Ada posts: "I put 100 ADA on Yes. Whoever takes this puts 270.83 ADA on No." The two amounts are the odds. There is no odds notation to misread.
2. **Take.** Tolu takes the whole offer. Both stakes move into one Position, 370.83 ADA in total.
3. **Sealed.** Other bets go into their own Positions. Nobody can add to this one, take from it or change its odds.
4. **Settle.** The winner gets both stakes minus the protocol fee: `payout = (maker_stake + taker_stake) - fee`, where `fee = pot * fee_bps / 10,000`.

The fee is taken from the whole pot, only on a winning claim, never on a refund. Its rate is a script parameter (`fee_bps`), so nobody can change it after deploy. The preprod deployment and the devnet test both use 1% (`fee_bps = 100`), and the examples below use it.

**Even money.** 100 ADA against 100 ADA. The winner gets 200 - 2 = **198 ADA**.

**One question, many deals.** Say Yes backers bring 240 ADA in total and No backers bring 650 ADA, all at the same odds (650 / 240, about 2.71 to 1). That is four separate deals:

| Deal | Yes stake | No stake | Winner gets (1% fee) |
| --- | --- | --- | --- |
| 1 | 100 | 270.83 | 367.13 |
| 2 | 20 | 54.17 | 73.43 |
| 3 | 40 | 108.33 | 146.85 |
| 4 | 80 | 216.67 | 293.70 |

If Yes wins, the four Yes backers get about 881.10 ADA between them, each from their own Position. If No wins, the No backers get the same total. The treasury keeps 8.90 ADA either way. (Amounts rounded to two places. On chain the fee is rounded down in lovelace.)

## Fixed odds vs a moving pool

"Fixed" means the two stakes are agreed and locked the moment an offer is taken. Nothing that happens later changes them.

In a pool market, the payout depends on everyone who bets after you. You put 100 on Yes when the pool is 100 Yes against 270 No and expect about 370 if you win. Fifty more people pile into Yes before the close, the winnings are split between all of them, and you might get 150 even though you were right. Foretell avoids this by giving every deal its own box.

**Polymarket is for trading. Foretell is for people who want to know their payout and trust the ending.**

What Foretell gives up for that:

- **You need a taker.** Someone has to accept your exact offer. On Polymarket you can buy or sell at any moment.
- **Money is spread out.** Each deal is separate, so small markets may get no takers, where a pool keeps all the money in one place.
- **No selling early.** A taken position stays until the market settles.

## What else can happen

- **Nobody takes your offer.** Cancel it at any time and get your stake back, even while the protocol is paused. Offers also expire at their own `expiry` time or the market's `deadline`, whichever comes first.
- **Some money can't be matched.** It stays in open offers until someone takes them or the maker cancels.
- **Nobody settles the market in time.** After `resolve_by`, anyone can void it. Every Position then refunds both people their own stake, with no fee and no signature from either of them.
- **Someone disputes the result.** A challenger names themselves, signs and posts a bond equal to the resolver's. The market's named committee decides by quorum. If the committee doesn't decide by `resolve_by`, the market can be voided and everyone is refunded.
- **The bonds.** Today both bonds stay in the market box after the outcome. Paying them out is the first item on the roadmap (see Known limits).

## Repository map

```
on-chain/validators/market.ak     market identity policy + market state machine (one script)
on-chain/validators/offer.ak      unmatched offers: Cancel, Take
on-chain/validators/position.ak   matched positions: Claim, Refund
on-chain/lib/foretell/            types, market id derivation, reference-input reader, test mocks
on-chain/lib/protocol_settings.ak reads the contracts-library Settings UTxO
off-chain/src/foretell.ts         MeshJS builders and chain readers for the whole lifecycle
off-chain/src/settings.ts         contracts-library Settings launch, propose, apply
off-chain/src/node.ts             provider selection (Yaci, Blockfrost, Koios, Demeter)
devnet/                           Yaci DevKit lifecycle for just test
spec/                             protocol notes
```

Script parameters chain one way, so nothing is circular: market - Settings policy and token name; position - market policy, treasury key, fee; offer - market policy and position script hash.

## Verify it yourself

```bash
just build    # Aiken build, blueprint bundle, MeshJS typecheck and build
just test     # Aiken tests, off-chain unit tests, then a throwaway Yaci devnet running the e2e suite
```

To prove the devnet test really ran (and was not skipped), install Yaci DevKit and force it:

```bash
npm install -g @bloxbean/yaci-devkit
CARDANO_INIT_REQUIRE_DEVNET=1 just test
```

| Check | Result |
| --- | --- |
| Aiken checks | 75 passing, 0 errors, 0 warnings (run on 13 Dec 2026): 68 Foretell (market 34, offer 17, position 14, id encoding 3), 47 of them must-fail; 7 from the cardano-init gift card example. |
| Off-chain + devnet | `just test` on 13 Dec 2026: 9 off-chain unit tests pass; against a fresh Yaci devnet, the Foretell e2e (`off-chain/src/foretell.integration.test.ts`) passes in 78 s. |
| Devnet e2e path | Two wallets: launch Settings, create market, post offer, take offer, propose, confirm, claim. Also checks two refusals: a maker taking their own offer, and a claim before the market is finalised. Fee of 1% reaches the treasury. |
| Warnings | 0 (`aiken check`, 13 Dec 2026) |

## Preprod deployment

Deployed on 11 December 2026 with `just deploy-preprod`, which writes every value below to [`deployments/preprod.json`](deployments/preprod.json). Links open on Cardanoscan.

| Item | Value |
| --- | --- |
| Network | preprod |
| contracts-library Settings policy ID | `e2adf1e89bc29199ddf562c2be3c7fb2303167b780b3727f8d45b840` |
| Settings token name | `73657474696e6773` ("settings") |
| Settings UTxO | [`dde2b2f37c1f54aa026445fe9b7db8bfd1b1851ecff3a39bb8332f9f33b2e97d#0`](https://preprod.cardanoscan.io/transaction/dde2b2f37c1f54aa026445fe9b7db8bfd1b1851ecff3a39bb8332f9f33b2e97d) |
| Settings script address | [`addr_test1wr32mu0gn0pfrxwa743v903u07erqvt8k7qtxunl34zmssqqr59ej`](https://preprod.cardanoscan.io/address/addr_test1wr32mu0gn0pfrxwa743v903u07erqvt8k7qtxunl34zmssqqr59ej) |
| Market script hash (= market policy ID) | `299d1f6f06fdccd17127ad2fd154242b422f5adeee5b9311a93c4991` |
| Market script address | [`addr_test1wq5e68m0qm7ue5t3y7kjl525ys45yt66mmh9hyc34y7ynygvm2jx0`](https://preprod.cardanoscan.io/address/addr_test1wq5e68m0qm7ue5t3y7kjl525ys45yt66mmh9hyc34y7ynygvm2jx0) |
| Offer script address | [`addr_test1wpekrsh4yy6slk2yvg68tfs2fqwdgsnk0s09xdf6rn6mlpq945g7l`](https://preprod.cardanoscan.io/address/addr_test1wpekrsh4yy6slk2yvg68tfs2fqwdgsnk0s09xdf6rn6mlpq945g7l) |
| Position script hash | `2b49ccfb80e8c899abf7f571852430d59b574e17f53775451a3b6d65` |
| Position script address | [`addr_test1wq45nn8msr5v3xdt7l6hrpfyxr2ek46wzl6nwa29rgak6egzhnt8n`](https://preprod.cardanoscan.io/address/addr_test1wq45nn8msr5v3xdt7l6hrpfyxr2ek46wzl6nwa29rgak6egzhnt8n) |
| Treasury key hash and fee | `dd580daed77ddbc49d97016df1a70bb3a19a57af48e95ea81a3f4a67`, fee_bps = 100 (1% of the pot, on winning claims only) |
| Example market id | `fcf72ef25ce8445a3a533c957b9be05ed37742040cd827156c66905f0b25d4ef` (settled demo) |
| Live markets | 12 on preprod, opened by `just seed-preprod`; every hash is in [`off-chain/seed.preprod.json`](off-chain/seed.preprod.json) |

**Example transactions (both settlement paths, run end to end on preprod on 11 and 12 December 2026):**

| Step | Settled market (Yes won) | Voided market (reporter silent) |
| --- | --- | --- |
| Create the market | [`c715412ce5…`](https://preprod.cardanoscan.io/transaction/c715412ce566e5d2d71b86a43378ef608553035a84a5110dad8fedb4f0f6c5c9) | [`ed18ab3743…`](https://preprod.cardanoscan.io/transaction/ed18ab37436a06413b70f592d14e24701b4d25e5996d664d30b2c684f53d9597) |
| Post an offer (30 ₳ Yes against 70 ₳ No) | [`fc69696de8…`](https://preprod.cardanoscan.io/transaction/fc69696de89f45b2916af8f38d2eafb48edf4be5dd4b86d4564b2a7dad2ef3b5) | [`81efbd3b51…`](https://preprod.cardanoscan.io/transaction/81efbd3b5186c92a677977cadaaf041aa20f15c9494913c826b35578859c08a4) |
| A second wallet takes it | [`8bde2b6c1a…`](https://preprod.cardanoscan.io/transaction/8bde2b6c1a82630e48381b919f5ae930b3832d3e4a953a193bff8f6938c70f5b) | [`175e9f408b…`](https://preprod.cardanoscan.io/transaction/175e9f408bc3de69f32d7ba782df0f58228be03bf26559e9618490483fe19b4a) |
| Reporter proposes Yes, posting the bond | [`e58b9ccb8f…`](https://preprod.cardanoscan.io/transaction/e58b9ccb8fa33964c4df88bbb68783e91621fff152467399acf61fd72c21a48b) | (nobody reports) |
| Keeper on Railway confirms / voids, unattended | [`f136c1fd39…`](https://preprod.cardanoscan.io/transaction/f136c1fd39555c7e80b6a6690f5325175c2a307aed15694b85f30a9e652691db) | [`21553ffda9…`](https://preprod.cardanoscan.io/transaction/21553ffda9ed897874290ada70793b4a1ee6fc0f0adb92db1888d3c7a3e4d5e1) |
| Winner claims, 1% fee to the treasury / both refunded, no fee | [`b58d029154…`](https://preprod.cardanoscan.io/transaction/b58d029154ac4b667d8300c5c7cf52a08234bcf8b5a741d4e78cc4eeefabd794) | [`50b00c44d3…`](https://preprod.cardanoscan.io/transaction/50b00c44d3fca4b4e2fefb09608812589e669294be08cd12eeee8f04073eaf1e) |

The keeper ([`off-chain/src/keeper.ts`](off-chain/src/keeper.ts)) runs on Railway and does the two permissionless steps people forget: it confirms an unchallenged result as soon as the challenge window closes, and voids a market still open after its settle-by date. Its live status: https://keeper-production-78536c40.up.railway.app/status

To deploy your own copy: `just deploy-preprod`. It makes a throwaway deploy wallet in `off-chain/.env.local` (gitignored, never printed), shows its address to fund with about 20 tADA, then launches Settings and records the addresses.

## What is new and what came from the scaffold

Only the work below is Foretell's. Everything else in the first commit (2bba4c6) is the `cardano-init` scaffold, kept unchanged unless marked:

| From the scaffold | Status |
| --- | --- |
| `on-chain/validators/giftcard.ak` and its 7 tests | Example validator, unchanged, not used by Foretell |
| `off-chain/src/contract.ts`, `settings.ts`, `cli.ts` | Gift card example and contracts-library Settings helpers, unchanged; Foretell calls `launchSettings` from `settings.ts` |
| `off-chain/src/node.ts` | Modified: Koios provider added (`KOIOS_TOKEN` / `KOIOS_URL`) |
| `off-chain/src/contract.integration.test.ts` | Modified: faucet top-ups retried, marked in the file |
| Justfiles, `devnet/`, `.env` seam, `AGENTS.md` | Scaffold; `just app` and `just deploy-preprod` added to the root Justfile |

New work: `on-chain/validators/{market,offer,position}.ak`, `on-chain/lib/foretell/`, `on-chain/lib/protocol_settings.ak`, `off-chain/src/foretell.ts`, `off-chain/src/deploy.ts`, `off-chain/src/foretell.integration.test.ts`, `frontend/` and `deployments/`.

## Tools used

**cardano-init.** The repository's first commit (2bba4c6) is the untouched `cardano-init` output, generated with `--contracts-library -d yaci`. Foretell keeps its layout, Justfiles, `just build` / `just test` contract, `.env` network seam and devnet lifecycle.

**contracts-library (IOG, beta).** Foretell uses the Settings protocol as a protocol-wide pause switch:

- On-chain, `protocol_settings.read` (built on `contracts_library/settings/utils.get_settings_datum`, `contracts-library-aiken` v0.1.0) reads the Settings UTxO as a reference input. Its policy and token name are validator parameters, never datum or redeemer values.
- **Market creation** (`CreateMarket` mint) and **taking an offer** (`Take`) fail while `pause_protocol` is true.
- **Cancel, Propose, Challenge, Confirm, Decide, Expire, Claim and Refund are deliberately not gated**, so a pause can never trap a stake or a bond in flight.
- Off-chain, `@contracts-library/meshjs` 0.2.0 launches the Settings instance and runs its propose/apply flow (`off-chain/src/settings.ts`).

**Aiken, MeshJS 2.0.1, Yaci DevKit** as required. Off-chain also accepts a Blockfrost or Koios key for public networks.

## Security notes

Found and fixed during our own audit before any deploy:

1. **Double satisfaction.** Two offers or two positions could share one payout output. Each validator now allows only one input from its own address per transaction.
2. **Pre-decided market.** A market could be minted already `Finalised`. The mint now locates the single output carrying the identity token and requires `status == Open` and sane terms.
3. **Signer order.** Offer and challenge logic once relied on "the first required signer", which the ledger sorts by key hash. The taker is now read from the position datum, and the challenger is named in the redeemer and checked by membership, with multi-signer tests. A maker can't take their own offer.
4. **Closed markets.** Offers could be matched into a market that had stopped trading. Take now requires an Open market before its deadline.

Design choices that protect users:

- Terms can't change after creation (`unchanged_terms`).
- Fee and treasury are script parameters, fixed in the script hash, never read from a datum.
- Refund is permissionless, so one party can't strand the other by not showing up.
- No admin key and no withdrawal path on positions.

## Protections: built today vs proposed

| Risk | Status | How |
| --- | --- | --- |
| Taking your own offer | Built | Take requires taker != maker, and the taker signs. |
| Changing the fee | Built | `fee_bps` and `treasury` are script parameters, fixed in the script hash. |
| One side refusing to refund | Built | Refund needs nobody's signature and must pay both parties. |
| Funds trapped by a pause | Built | Settings pause blocks only creating markets and taking offers. Cancel, propose, decide, expire, claim and refund all keep working. |
| Stale offers taken after news | Built | Take must happen before the offer's `expiry` and the market's `deadline`. |
| Betting after the answer is known | Partly | Taking stops at `deadline`. Nothing yet forces the creator to set `deadline` before the event starts. Proposed: the creation form requires it. |
| Unanswerable questions | Partly | A market nobody can settle is voided after `resolve_by` and refunds everyone. Proposed: cancel conditions written at creation and **Invalid** as a third answer the resolver or committee can give, which refunds at once. Today the resolver and committee can only answer Yes or No. |
| Bonds never paid out | Proposed | Return the bond of the side the final outcome proves right, and pay the losing bond to it or the treasury. |
| Creator judging their own market | Proposed | Block the market creator from being its resolver. The market datum doesn't record a creator yet. |
| Spam markets | Proposed | A creation deposit, lost if the question turns out unanswerable. |
| Unknown resolvers | Proposed | Show each resolver's past rulings and disputes. |

## Known limits

- **Bonds stay locked.** The resolver's and challenger's bonds are added to the market UTxO, but no transition pays them out or slashes the wrong side yet.
- **Confirm vs Expire race.** An unchallenged proposal must be confirmed before `resolve_by`. After that, anyone can void the market instead.
- **Rule quality.** The chain stores the rule as text and can't tell a clear rule from a vague one. A front-end template that demands a condition and a named source is the planned fix.
- **People still judge disputes.** The committee can be wrong or collude. Foretell makes who they are visible per market before anyone stakes.
- **Liquidity.** Every bet needs a taker for the whole offer, so thin markets trade slower than a pool or an order book.
- **No partial fills.** Take matches an offer in full. If three people want to bet against you, you post three offers.
- **contracts-library is pre-release and unaudited**, and so is Foretell.

## Roadmap

1. **Bond settlement:** pay back the bond of the side the outcome proves right, and pay the losing bond to it or the treasury.
2. **Invalid answer:** cancel conditions written into the market at creation, and Invalid as a third answer that refunds everyone with no fee.
3. **Question form:** the app requires the evidence source, the deadline (before the event) and what counts as Yes. The market datum already stores `question`, `rule` and `deadline`.
4. **Creator is not resolver:** record the creator and reject markets where they are also the resolver.
5. **Partial fills:** one big offer at fixed odds taken in small pieces. Each taker's piece becomes its own Position locked at the offer's odds, and the offer shrinks until it is used up or cancelled. Needs a minimum bet size and careful rounding.
6. **Creation deposit and resolver track record.**
7. **Markets on Cardano governance and ecosystem questions** (treasury votes, hard-fork dates, CIP milestones).

Foretell runs on the preprod test network as a demo. Real-money use would need a legal review in each country it serves.

## Questions judges may ask

- **Who decides the result?** A named resolver proposes it. Anyone can challenge with a bond. The market's named committee rules on disputes. If nobody settles it by `resolve_by`, everyone is refunded.
- **Who takes the other side of my bet?** Another user, through an open offer. There is no house and no company money at risk.
- **What if the question can't be answered?** Today the market is voided after `resolve_by` and every stake comes back with no fee. Next, an Invalid answer will refund straight away.
- **Why not a pool like Polymarket?** In a pool your payout keeps changing until the close. Here it is fixed when your offer is taken. The cost is that you need a taker, and money is spread across separate deals.
- **Can many people bet on one question?** Yes, each through their own deal. Partial fills, which let many people take pieces of one offer, are on the roadmap.

## License

MIT. See [LICENSE](LICENSE).
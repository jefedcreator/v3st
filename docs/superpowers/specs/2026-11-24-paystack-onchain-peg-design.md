# V3ST Paystack ramp: on-chain Chainlink peg

Revises [the Paystack test ramp design](2026-11-24-paystack-test-ramp-design.md). The earlier design remains authoritative for the Paystack leg, durable workers, refunds and webhooks. This document replaces its Milestone 2, its FX source and its settlement-token handling.

## Why

Yellow Card could not provide a sandbox account. V3ST needs its own cash ramp for the beta. Paystack test mode carries naira in and out. A testnet dollar token is issued and redeemed at Chainlink's naira rate, and the live beta on Base Sepolia must be able to use it. The operator chose an on-chain peg on 2026-11-24. A contract must enforce the Chainlink rate for ramp issuance and redemption, not only the app.

## Shortfalls in the Tasks 1–5 implementation

1. Chain 31337 is hard-coded through deposits, payouts, minting, FX and reconciliation, so the live beta (`APP_CUSTOMER_CHAIN=basesepolia`) cannot use Paystack.
2. No Chainlink feed is used. Only an Anvil mock exists.
3. The mock publishes "USD / NGN" (naira per dollar, `1500e8`). Chainlink publishes **NGN / USD** (dollars per naira, 8 decimals). The reader's `kobo = answer × 100` conversion would misprice the real feed by roughly six orders of magnitude.
4. The 300-second freshness limit rejects every real observation.
5. The settlement token has no knowledge of the rate. The peg exists only in application code.

## Facts the design rests on (verified 2026-11-24)

- Chainlink's Base Sepolia directory lists 11 feeds and no NGN feed.
- Base mainnet lists `NGN / USD` at proxy `0xdfbb5Cbc88E382de007bfe6CE99C388176ED80aD`, 8 decimals, heartbeat 3600 s, deviation 0.5 %, market hours `Forex_NGN`. On chain, `description()` returned `"NGN / USD"`, `decimals()` returned 8 and the latest answer was 73232 (₦1,365.52 per $1).
- Over the 150 rounds from 2026-11-19 to 2026-11-24, the feed updated on weekends, gaps reached 11.0 h and the answer ranged from 72257 to 74060.

## Approaches

| Approach | Trade-off | Decision |
| --- | --- | --- |
| **Mirror + vault (on-chain peg)** | A relay copies Chainlink's mainnet rounds into an AggregatorV3-compatible mirror on the customer chain, keeping the source round IDs so anyone can verify them. A vault issues and redeems test dollars at the mirrored round. Needs two contracts, a relay job and an operator-run Base Sepolia deploy. | **Chosen.** The rate is enforced and auditable on chain. |
| App-enforced peg | The app reads the mainnet feed read-only and the token stays unchanged. Smallest change, but no contract enforces the peg. | Rejected: does not meet the request. |
| Chainlink CRE workflow | Official testnet write path. Needs CRE early access and an approved FX source, and would not use the NGN/USD data feed itself. | Rejected: unavailable within the 2026-12-05 deadline. |

## Design

### Contracts (`contracts/testnet/`)

**`NgnUsdFeedMirror`** replaces `MockUsdNgnFeed`. It is AggregatorV3-compatible with `decimals() = 8`, `description() = "NGN / USD"`, `getRoundData` and `latestRoundData`. It records `sourceChainId` (8453) and `sourceFeed` (the proxy), and it is writable only by its immutable `relayer`. `relay(roundId, answer, startedAt, updatedAt)` stores the source round under the source round ID and sets `answeredInRound = roundId`. It requires an advancing round ID, non-decreasing `updatedAt`, a positive answer, `0 < startedAt ≤ updatedAt ≤ block.timestamp`. Historical rounds remain readable. It deploys on 31337 and 84532.

**`CashRampVault`** is the peg. It holds a reserve of the existing six-decimal test dollar. Its immutable inputs are `token`, `feed` (the mirror), `operator` (the V3ST relayer) and `maxRoundAge` (7 days). Its rate for a round with answer `A` and `d` decimals is identical to the app's `Rate { kobo: 100·10^d, microUsd: A·10^6 }`:

- `issue(operationId, to, netKobo, roundId)` transfers `floor(netKobo · A · 10^6 / (100 · 10^d))` from the unlocked reserve to `to`. The operation ID is single-use and bound to its payload.
- `openRedemption(redemptionId, escrowOperationId, account, microUsd, grossKobo, roundId)` requires the token's `railOperations(escrowOperationId)` to equal `keccak256(abi.encode(account, vault, microUsd))`. That proves the managed escrow moved exactly those tokens into the vault. It also requires `microUsd == ceil(grossKobo · A · 10^6 / (100 · 10^d))`, then locks the amount. Each escrow can be claimed once.
- `settleRedemption` moves an open redemption to Paid and returns its tokens to the reserve. `cancelRedemption` moves Open to Cancelled and returns the tokens to the account. `reverseRedemption` moves Paid to Reversed and pays the account from the reserve. All three are idempotent.
- Every priced call requires a positive answer and `block.timestamp − updatedAt ≤ maxRoundAge`. Issuance can never spend locked funds (`balance − locked`). Events record the round, answer and amounts.

The vault does not change the token. The token's owner keeps its fixture powers, so the vault enforces the rate for every ramp operation but is not a trustless issuer. The docs say so.

### Rate source

- A pinned, read-only Chainlink reader sends raw `eth_call`s to the Base mainnet proxy only, through `CHAINLINK_SOURCE_RPC_URL` (default `https://mainnet.base.org`, HTTPS, redirects rejected). It checks `eth_chainId == 8453`, `description` and `decimals`. No signer or wallet client exists for chain 8453. `assertChainIdAllowed` is unchanged.
- The quote reader reads the mirror on the customer chain. It checks the mirror's description, decimals and pinned source identity, and requires a complete, positive round that is not in the future. The round must be no older than `policy.paystack.fx.maxObservationAgeSeconds` (24 h, which covers the observed 11 h gaps). On Base Sepolia, every quote re-reads the same round from Chainlink and fails closed (`FX_SOURCE_MISMATCH`) unless answer, `startedAt` and `updatedAt` match. Anvil can carry synthetic rounds and skips the cross-check.
- The relay is a scheduled `fx.relay` worker job (every 5 min). It copies the latest source round when it advances, using the relayer's durable, nonce-allocated transaction path. It runs on Base Sepolia, and on Anvil only when `CHAINLINK_SOURCE_RPC_URL` is set. `yarn testnet:fx:refresh` relays a synthetic round, or the live round with `--live`.

### Ramp flows (both managed chains)

The ramp runs on whichever chain the order uses: the customer chain at creation, persisted on the order.

- **Deposit.** The quote and checkout flow is unchanged. Settlement calls `vault.issue` with operation key `paystack-deposit:<order>`, the order's net kobo (`ngnAmount − feeNgn`) and the locked round. The worker credits the ledger only after the receipt shows exactly the locked `usdAmount` moving from the vault to the recipient. The journal is `depositReceivedDirect` on the order's chain.
- **Payout.**
  1. Escrow is a managed transfer from the customer's account to the vault (`…:escrow`). Then `openRedemption` (`…:open`) uses the quote's gross kobo, debit and round.
  2. Paystack is reconciled as before.
  3. Success calls `settleRedemption` (`…:settle`) and journals reserved cash to `external(paystack, USDC)`. Confirmed failure calls `cancelRedemption` (`…:release`) and releases the reservation. A later reversal calls `reverseRedemption` (`…:reversal`) and journals `external(paystack, USDC)` back to cash.
  4. The beta treasury is no longer involved, and per-order escrow addresses are removed.
- **Failures.** Vault calls are simulated before signing. A simulated revert never consumes a nonce: the order retries, and an alert is raised when the reserve is low. If `openRedemption` is rejected after escrow, the order is held for review.
- **Reconciliation.** Paystack orders reconcile on any managed chain at the canonical cutoff. Open escrow in the vault counts toward the customer's cash, and every movement must carry its bound `Transfer` or vault event.

### Deployment

- `yarn testnet:deploy` deploys the mirror and vault, then relays a synthetic round (₦1,600 per $1, answer 62500) or the live round with `--live-fx`. It seeds a 100,000-dollar test reserve through the durable path.
- `yarn sepolia:ramp:deploy` adds the mirror and vault to the existing Base Sepolia manifest, with code hashes, then relays the live round and seeds the reserve. **It is operator-run** and needs the Base Sepolia relayer key, testnet ETH and the operator's go-ahead. Running it is not part of this change.

## Non-goals

- Changing the settlement token or redeploying the Base Sepolia stock stack.
- Paycrest or Yellow Card behaviour, fee policy, customer vocabulary (no crypto terms in app copy) or mainnet transactions.
- Migrating Paystack orders created before this change. They exist only in local development databases on the unmerged branch. Reset the local chain.

## Left to the builder

- Contract storage layout, event field order and error strings.
- How the durable relayer call is factored out of `performManagedTransfer`, provided existing transfer behaviour is unchanged.
- Separating the mirror writer from the vault operator is a follow-up hardening. On Base Sepolia, the per-quote Chainlink cross-check covers mirror integrity meanwhile.

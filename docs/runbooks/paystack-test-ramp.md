# Paystack test-mode cash ramp

The Paystack cash ramp moves naira through Paystack test mode and settles six-decimal test dollars on the customer network: local Anvil (31337) or Base Sepolia (84532). Chainlink's NGN / USD rate sets the price, and a contract enforces it:

- **`NgnUsdFeedMirror`** is an AggregatorV3-compatible copy of Chainlink's NGN / USD feed. Chainlink publishes the feed on Base mainnet only (proxy `0xdfbb5Cbc88E382de007bfe6CE99C388176ED80aD`, 8 decimals, US dollars per naira). The V3ST relayer copies each source round under its original round ID and timestamps.
- **`CashRampVault`** holds a reserve of the test dollar. It issues test dollars for verified naira payments at the round the quote locked, rounded down, and opens payout redemptions only at that round's exact price, rounded up. It also requires the managed escrow transfer the token recorded. It settles, cancels or reverses each redemption once.

Accepted quotes keep their original provider.

## How a quote is priced

The quote reader reads the mirror on the customer network. It checks the description (`NGN / USD`), the 8 decimals and the pinned source identity. The round must be complete, positive, not in the future, and at most 24 hours old (`policy.paystack.fx.maxObservationAgeSeconds`). The rate is `100 × 10^8` kobo per `answer × 10^6` micro-dollars. At answer 73232, one test dollar is ₦1,365.52.

On Base Sepolia, each binding quote re-reads the same round from Chainlink on Base mainnet and fails closed (`FX_SOURCE_MISMATCH`) unless the answer and timestamps match. That read is a plain `eth_call` to the pinned proxy over `CHAINLINK_SOURCE_RPC_URL` (default `https://mainnet.base.org`). No signer exists for Base mainnet, and every execution path still rejects mainnet. Balance displays skip the cross-check.

From 2026-11-19 to 2026-11-24, the feed's gaps reached 11 hours, weekends included, despite its 1-hour heartbeat. That is why the limit is 24 hours. The vault refuses rounds older than 7 days as an on-chain backstop.

## Order flow

- **Deposit.** The quote locks the customer's verified Privy embedded wallet address before hosted checkout. After server-side verification of the test domain, reference, currency and amount, `vault.issue(paystack-deposit:<order>)` uses the locked FX round. The ledger credits cash when the receipt confirms delivery of the locked amount from the vault to that address. Previously quoted deposits retain the recipient recorded on the order.
- **Stock buys.** An authorized cash buy draws from the linked wallet first, up to the amount reserved for the order. Any remainder comes from existing cash in the execution account. The beta relayer funds the execution account and pays for the Hydrex swap, which delivers stock tokens to that account. Retries reuse the signed funding and swap transactions. A failed buy returns the confirmed wallet funding before releasing the cash reservation.
- **Withdrawals.** An authorized withdrawal uses cash in the execution account and transfers any shortfall from the linked wallet. Reconciliation checks both addresses for settlement tokens at the same confirmed block.
- **Payout.**
  1. The quote leads to a managed escrow from the customer's account to the vault, then `openRedemption`.
  2. Then the Paystack recipient and transfer.
  3. A verified success runs `settleRedemption`, which books reserved cash to `ext:paystack:USDC`. A verified failure runs `cancelRedemption`, which returns the escrow and releases the reservation. A later reversal runs `reverseRedemption`, which repays the account and books cash back.
- **Failures.** Every vault and mirror call is simulated before it is signed. A rejection (`reserve too low`, `round too old`) signs nothing, raises `paystack.vault_rejected` and retries. A payout whose redemption the vault refuses after escrow is held for review (`PAYSTACK_REDEMPTION_REJECTED`), and the escrow stays counted for the customer. An issuance that reverts on chain holds the deposit for review.
- **Relay.** The `fx.relay` worker job (every 5 minutes) copies an advancing Chainlink round through the relayer's durable, nonce-allocated path. A new slot retries an exhausted job, using the original transaction key for each round. It runs on Base Sepolia, and on Anvil only when `CHAINLINK_SOURCE_RPC_URL` is set.

## Local verification (Anvil)

1. Follow the [local environment setup](../../README.md) with an isolated PostgreSQL database. Put a Paystack test secret key in the server environment as `PAYSTACK_SECRET_KEY` and set `PAYSTACK_CASH_ENABLED=1`.
2. Start Anvil with `yarn testnet:start`, then deploy with `yarn testnet:deploy`. The deploy adds the mirror and vault and seeds a 100,000-dollar test reserve. It relays a synthetic ₦1,600 round, or Chainlink's live round with `yarn testnet:deploy --live-fx`.
3. Use the synthetic beta identity and Paystack's published test card for checkout. Return to the deposit receipt and wait for the worker. Confirm the settled order, the credited balance, the vault's `Issued` event and the settlement token balance at the recorded wallet address.
4. Set up the published Zenith Bank test recipient (bank code `057`, account `1000000001`). Preview and submit a cash withdrawal. Confirm the escrow into the vault, `RedemptionOpened`, the verified Paystack transfer and `RedemptionPaid`.
5. Synthetic fixtures cover duplicate webhooks, timeouts, late payments, payout failures and reversals. Paystack test transfers normally report success.

If quotes stop with `FX_STALE_OBSERVATION`, run `yarn testnet:fx:refresh` (synthetic) or `yarn testnet:fx:refresh --live`. The refresh relays through the durable path, so it is safe while the worker runs. Outstanding orders keep their locked round and amounts.

The worker polls Paystack verification from localhost. Where a test webhook endpoint is authorized, point Paystack test mode at `/api/v1/webhooks/paystack`. The endpoint verifies the HMAC-SHA512 signature against the server-side test key and queues reconciliation. Keep the test key out of terminal output, browser code and commits.

If Paystack accepts initialization but V3ST receives no checkout link, a duplicate response on retry closes the unpaid order, and the receipt asks the tester to start a fresh deposit. A later payment on the original reference goes through the verified refund flow.

## Base Sepolia (operator-run)

Base Sepolia needs the existing deployment from `yarn sepolia:deploy`, the fresh testnet-only `BASE_SEPOLIA_RELAYER_PRIVATE_KEY` that owns its settlement token, and testnet ETH for gas.

1. Stop the worker, because the script signs directly with the relayer.
2. Run `yarn sepolia:ramp:deploy --confirm-public-testnet`. It reads Chainlink's current round before writing anything, then deploys the mirror and vault and relays that round. It also seeds the reserve (`--reserve-micro-usd`, default 100,000 test dollars) and adds both contracts to `.testnet/base-sepolia/manifest.json` with code hashes. The deployment ID, token, stocks and pools are unchanged.
3. Set `PAYSTACK_CASH_ENABLED=1` and `PAYSTACK_SECRET_KEY` (test key), and optionally `CHAINLINK_SOURCE_RPC_URL`. Restart the app and worker. The relay job keeps the mirror current.
4. Check that the mirror's latest round matches `getRoundData` on the Base mainnet proxy. Run one deposit and one payout, and record the mirror and vault addresses, the round IDs and the transaction hashes here.

Each deposit and payout can be checked independently:

- the vault's `Issued`, `RedemptionOpened` and `RedemptionPaid` events carry the round ID and answer;
- the mirror's round carries Chainlink's round ID;
- Chainlink's proxy on Base mainnet returns the same answer for that round.

## Trust model and limits

- Paystack test mode carries no real money, and the test dollar has no value or redemption rights outside the beta.
- The vault enforces the Chainlink rate for every ramp issuance and redemption. It cannot verify the naira leg. The relayer attests to that after Paystack verification, and the payment reference is recorded with each order.
- The relayer writes the mirror and operates the vault. On Base Sepolia, the per-quote Chainlink cross-check stops a misrelayed round from pricing an order. Separating the mirror writer from the vault operator is a follow-up hardening.
- The token's owner (the relayer) keeps its test-fixture powers, such as `managedMint`. The vault is a rate-enforcing ramp, not a trustless issuer.

## References

- [Paystack test fixtures](https://paystack.com/docs/payments/test-payments/)
- [Paystack test transfer setup](https://paystack.com/docs/v2/disbursements/get-started)
- [Chainlink Base Sepolia feed directory](https://reference-data-directory.vercel.app/feeds-ethereum-testnet-sepolia-base-1.json) (no NGN feed, checked 2026-11-24)
- [Chainlink Base mainnet feed directory](https://reference-data-directory.vercel.app/feeds-ethereum-mainnet-base-1.json)
- [Chainlink NGN/USD on Base](https://data.chain.link/feeds/base/base/ngn-usd)

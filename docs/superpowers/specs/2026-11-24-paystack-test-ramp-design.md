# V3ST Paystack test-mode ramp

Use Paystack test-mode checkout and transfers for the NGN leg. Use a six-decimal USD-denominated test token for the settlement leg. One whole token represents one test dollar. The Chainlink USD/NGN rate determines how many kobo each test dollar buys or redeems for. The peg is an issuance and redemption rule within the beta, with Paystack test transactions and test tokens carrying no redemption rights outside it.

## Milestones

1. **Anvil beta.** Run collections and payouts against synthetic Paystack responses first, then against Paystack test mode. Use the existing six-decimal settlement token and a mock AggregatorV3-compatible USD/NGN feed. Keep test-mode reconciliation usable through polling on localhost.
2. **Base Sepolia beta.** Wire a verified Chainlink USD/NGN source into the same quote contract. If the network has no suitable published feed, use Chainlink CRE with an operator-approved FX source and a receiver pinned to the authorized workflow. Enable this milestone only after confirming network support, report authentication and observation freshness. Keep the mock feed confined to Anvil.

## Provider and pricing

- Add a distinct Paystack provider ID and make it opt-in for new ramp orders. Persist provider and mode on each order so existing Yellow Card and Paycrest orders continue through their original reconciliation paths. Accept only a server-side `sk_test_` key, use the fixed Paystack HTTPS API origin, and require `domain: test` on verified transactions and transfers.
- The contract's FX reader should expose an AggregatorV3-compatible interface. Use a mock aggregator with controlled rounds on Anvil. A Base Sepolia deployment requires a verified USD/NGN feed, or a Chainlink Runtime Environment workflow that queries an approved FX source and publishes validated observations to a receiver that authenticates workflow reports. A public Base Sepolia USD/NGN feed has not been verified for this design.
- Check that the answer is positive, the observation timestamp is present, current within a configured maximum age, and no later than the current time. Reject incomplete rounds and unexpected feed decimals. Fail the quote if the feed is unavailable or stale. Store the round or report ID, timestamp, exact rate, fee, and expiry with the quote. Use integer kobo and token micro-units. For an integer rate R with d decimal places expressed as NGN per USD, convert kobo to token micro-units with floor(kobo × 10^d × 10^6 / (100 × R)). For USD-to-NGN payouts, round down to kobo. Apply the existing fee policy once at quote time.
- Reuse the existing test settlement token and idempotent managed mint where the chain manifest supports it. Gate ramp issuance with a dedicated settlement operator and per-order operation ID. Keep the FX reader separate from the token so a rate update affects new quotes without changing existing balances.

## Deposit

1. Create a deposit order with the locked quote and persist a unique Paystack transaction reference before initializing hosted checkout for the exact NGN amount. Represent checkout as an explicit collection instruction in the customer API and cash modal alongside the existing bank transfer instruction.
2. Treat checkout return and signed webhooks as signals to reconcile. Verify the transaction server-side, checking test domain, successful status, exact reference, currency and amount. Deduplicate webhook deliveries after verifying the raw-body HMAC-SHA512 signature. Reconcile by polling when no webhook is available.
3. Submit the managed mint with a stable operation ID bound to the deposit order, amount and destination. Credit the ledger once after confirming the matching on-chain receipt. Resume from the recorded reference or transaction hash after interruptions. Use a durable reconciliation job for the gap between provider verification, chain confirmation and ledger commit. Send confirmed payments against expired orders or mismatched amounts to reconciliation for a test refund.

## Withdrawal

1. Reserve the quoted test-token amount using the existing ledger flow, and escrow the corresponding tokens on chain before starting a payout. Persist the reservation and escrow operation ID. Use a test bank recipient and keep its recipient code and the unique transfer reference with the order.
2. Initiate the NGN transfer in kobo using that reference. Verify the test domain, final status, reference, amount, currency and recipient. Reuse the same reference on retries and keep escrow locked while the result is ambiguous.
3. On confirmed success, settle the ledger and move the escrowed tokens to the beta treasury. On confirmed failure, release the escrow and ledger reservation once. Record reversals after settlement as compensating operations with their own IDs and require reconciliation before returning tokens.

## Implementation and acceptance

Add the provider and checkout instruction to the existing ramp interfaces, and reuse the deposit and withdrawal workers, reconciliation jobs and customer status endpoints. A Paystack webhook route should use `withMiddleware<null, null, null>` with raw-body signature verification and return after durably recording the reconciliation work. Keep the local simulation available for development.

Exercise both flows on Anvil with synthetic Paystack responses before sandbox verification. Cover stale FX, quote expiry, amount mismatch, duplicate callbacks and webhooks, interrupted chain submissions, payout timeouts, and reversals. Paystack documents immediate success for test transfers, so use the simulator to cover failure and reversal paths. Complete sandbox checks with Paystack test credentials and published test payment and bank details.

## References

- [Paystack authentication and test keys](https://paystack.com/docs/api/authentication/)
- [Paystack test payment fixtures](https://paystack.com/docs/payments/test-payments/)
- [Paystack test transfers](https://paystack.com/docs/transfers/single-transfers/)
- [Paystack webhook verification](https://paystack.com/docs/payments/webhooks/)
- [Chainlink Data Feeds API](https://docs.chain.link/data-feeds/api-reference)
- [Chainlink Runtime Environment HTTP capability](https://docs.chain.link/cre/guides/workflow/using-http-client/get-request)

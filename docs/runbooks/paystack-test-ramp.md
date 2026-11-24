# Paystack test-mode cash ramp

The Paystack cash ramp uses local Anvil (chain 31337), the V3ST test settlement token, and a mock USD/NGN feed. The pay-in and payout amounts are priced in NGN from the feed observation stored with each quote. Existing orders retain their original provider. Stock and earnings flows use their existing routes.

## Local verification

1. Follow the [local environment setup](../../README.md) and use an isolated PostgreSQL database. Put a Paystack test secret key in the server environment as `PAYSTACK_SECRET_KEY`. Set `PAYSTACK_CASH_ENABLED=1` to route new local cash operations through Paystack.
2. Start Anvil with `yarn testnet:start` and deploy the test fixtures with `yarn testnet:deploy`. The manifest includes the mock FX feed and its initial test round. Confirm the application is using the local customer chain and the same deployment manifest.
3. Use the synthetic beta identity and Paystack's published test card for checkout. Return to the deposit receipt and wait for reconciliation. Confirm the settled order and credited test balance. Leave callback verification to the worker even if the browser reports success.
4. Set up the published Zenith Bank test recipient with bank code `057` and account number `1000000001`. Preview and submit a cash withdrawal. Confirm the test-token escrow, the verified Paystack transfer, and the ledger settlement.
5. Check duplicate webhook delivery, timeouts, late payments, and payout reversals with local fixtures. Paystack test transfers normally report success, so synthetic responses cover failure and reversal branches.

The worker can poll Paystack verification endpoints from localhost. Where a test webhook endpoint is already authorized, configure Paystack test mode to send events to `/api/v1/webhooks/paystack`. The endpoint verifies signatures against the server-side test key and queues reconciliation. Keep the test key out of terminal output, browser code, and commits.

If quotes stop because the mock observation is stale, run `yarn testnet:fx:refresh` on the existing Anvil deployment. Outstanding orders retain their locked amounts. Disabling new Paystack cash orders leaves existing orders eligible for reconciliation while the test key remains configured.

If Paystack accepts initialization but V3ST receives no checkout link, a duplicate response on retry closes the unpaid order. The receipt directs the tester to start a fresh deposit. A later payment on the original reference goes through the verified refund flow. An ambiguous or rejected payout initiation holds the test funds in escrow. The worker checks the same transfer reference until it can verify an outcome.

## Base Sepolia

Base Sepolia remains gated pending a verified USD/NGN source. Chainlink lists an NGN/USD feed on Base mainnet and lists Base Sepolia in the CRE forwarder directory. A CRE rollout requires an approved FX source, tenant access for Base Sepolia, and verification of authorized report delivery, source freshness and replay rejection. The mock feed deploys only on chain 31337.

- [Paystack test fixtures](https://paystack.com/docs/payments/test-payments/)
- [Paystack test transfer setup](https://paystack.com/docs/v2/disbursements/get-started)
- [Base Sepolia feed directory](https://reference-data-directory.vercel.app/feeds-ethereum-testnet-sepolia-base-1.json)
- [Chainlink NGN/USD feed on Base mainnet](https://data.chain.link/feeds/base/base/ngn-usd)
- [Chainlink CRE forwarders](https://docs.chain.link/cre/guides/workflow/using-evm-client/forwarder-directory-ts)

# Paystack Test Ramp Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans. Track progress with the checkboxes below.

**Goal:** Add an opt-in V3ST ramp using Paystack NGN test payments and USD-denominated test tokens.

**Architecture:** Paystack supplies verified payment and payout outcomes. Existing ramp workers own orchestration, an AggregatorV3-compatible reader supplies FX, and the existing settlement rail and ledger record test-token movements.

**Tech Stack:** Node from `.nvmrc`, Yarn 1.22.22, Next.js, Prisma/PostgreSQL, viem, Solidity, Forge, Anvil, Paystack test mode and Chainlink.

**Spec:** [Paystack test ramp design](../specs/2026-11-24-paystack-test-ramp-design.md)

## Global constraints

- Start from the approved spec commit on a dedicated feature branch. Keep each task in a focused commit.
- Use a disposable database ending in `_test`. Local Anvil uses chain 31337. Base Sepolia uses chain 84532.
- Use published synthetic payment and bank details and server-only `sk_test_` credentials. Pin the API origin and reject redirects and non-test results.
- Preserve existing provider and mode assignments on persisted orders. Keep Paycrest simulated-only. Paystack selection requires explicit configuration and fails closed if unavailable.
- Use integer kobo and token micro-units and the existing fee policy. Keep customer copy in the existing vocabulary. Use the standing three-channel middleware contract for every changed product handler.
- Leave Base Sepolia enablement gated on source verification. Public testnet deployment and webhook exposure require separate authorization.

### Task 1 — Add the sandbox provider boundary

**Files:** `src/env.js`, `.env.example`, `prisma/schema.prisma`, `prisma/migrations/`, `src/backend/integrations/beta-policy.ts`, `src/backend/services/ramp/index.ts`, new `src/backend/services/ramp/paystack/client.ts` and `tests/unit/paystack-client.test.ts`.

- [x] Write tests using an injected fetch implementation. Assert that a live key fails before fetch, requests use the pinned origin with redirects disabled, malformed responses fail validation, and verified results with a live domain are rejected.
- [x] Run `yarn test tests/unit/paystack-client.test.ts` and confirm the missing client causes failure.
- [x] Add the provider enum migration and sandbox-only configuration. Implement initialization, payment verification and refund, recipient creation, transfer initiation and transfer verification. Preserve provider HTTP errors as typed errors so workers distinguish ambiguous requests from confirmed outcomes. Reject bigint amounts outside the safe positive integer range before serialization.
- [x] Keep Paystack selection disabled until Tasks 2–5 pass. Task 3 begins the adapter against the existing RampProvider interface.
- [x] Run the client tests and Prisma generation, then commit the provider boundary.

Task 1 used the plan checklist directly. The focused unit run used a temporary Vitest configuration without PostgreSQL or Anvil setup. It first failed on the missing client import and then passed all 14 synthetic fixture tests. Prisma client generation passed.

The resumption followed this checklist directly. The preceding implementation commits are `95dd2a0` and `57631a9` for FX, `cafbe76` and `4be8083` for deposits, `d2dd6fd` and `99265e1` for withdrawals, and `e35798f`, `542cb5a`, `9ef1aa8`, `5f2e034` and `e8b3fc0` for routing and reconciliation. The earlier red runs for Tasks 2–5 are undocumented.

### Task 2 — Persist FX quotes from an Anvil feed

**Files:** new `contracts/testnet/MockUsdNgnFeed.sol`, `scripts/testnet-deploy.ts`, `src/backend/services/onchain/manifests.ts`, new `src/backend/services/ramp/paystack/fx.ts`, `prisma/schema.prisma`, new `tests/unit/paystack-fx.test.ts`.

- [x] Write tests for an 8-decimal rate of 1,500 NGN per USD. Before fees, 150,000 kobo must yield 1,000,000 micro-units. Check that 1,001 micro-units convert to 150 kobo, and reject missing, incomplete, stale, future and nonpositive observations and unexpected decimals.
- [ ] Run `yarn test tests/unit/paystack-fx.test.ts` and confirm the missing reader causes failure.
- [x] Deploy a configurable mock alongside Anvil fixtures. Read `decimals()` and `latestRoundData()` through viem. Represent NGN/USD as the existing rational `Rate` with `kobo = answer * 100n` and `microUsd = 10n ** BigInt(decimals) * 1_000_000n`. Use existing integer conversion and fee helpers. Persist the feed address, round, observation timestamp, quote expiry and exact rate through order creation so settlement can use the locked amounts.
- [x] Run FX tests and typecheck, then commit.

### Task 3 — Collect and mint test tokens

**Files:** `src/backend/services/ramp/types.ts`, new `src/backend/services/ramp/paystack/index.ts`, `src/backend/services/deposits/index.ts`, `src/backend/services/deposits/dto.ts`, `src/types/app.ts`, `src/components/app/cash/add-money-dialog.tsx`, `tests/integration/deposits.test.ts`.

- [x] Add tests proving initialization retries reuse one reference, a checkout return cannot credit an order, and only a verified test-domain payment with matching reference, currency and amount can mint. Cover an expired quote, altered amount, and a worker interruption between chain confirmation and ledger commit.
- [ ] Run `yarn test tests/integration/deposits.test.ts` against the isolated fixture database and confirm the new cases fail.
- [x] Persist the collection reference before the first external request. Extend collection instructions with a discriminator for hosted checkout and retain support for pre-existing bank instructions. Accept only the expected HTTPS checkout host.
- [x] Verify with Paystack before settlement. Bind managed mint to a deterministic operation ID and the persisted order amount and recipient. Reconcile the matching receipt before crediting the ledger. Persist verified mismatches or late payments for test refund and confirm refund status before closing.
- [x] Run deposit tests and typecheck, then commit.

### Task 4 — Escrow and pay out test funds

**Files:** `src/backend/services/ramp/paystack/index.ts`, `src/backend/services/withdrawals/index.ts`, `src/backend/services/treasury/settlement.ts`, `tests/integration/withdrawals.test.ts`.

- [x] Add tests for reserve and escrow before transfer, transfer timeout followed by successful verification, failure with exactly one release, and post-settlement reversal with exactly one compensating operation.
- [ ] Run `yarn test tests/integration/withdrawals.test.ts` and confirm the new cases fail.
- [x] Use the test settlement rail to move the reserved token amount into escrow. Persist recipient code and transfer reference before payout initiation. Bind the transfer verification to reference, recipient, currency, amount and test domain. Reuse the reference on ambiguous retries and retain escrow until a verified outcome.
- [x] On success, move escrow to treasury and finalize the existing ledger reservation. On confirmed failure, release both once. Reconcile later reversals through a durable compensating operation keyed to the original transfer. Use distinct deterministic operation IDs for escrow, treasury transfer and release.
- [x] Run withdrawal tests and typecheck, then commit.

### Task 5 — Unify webhook and polling reconciliation

**Files:** new `src/app/api/v1/webhooks/paystack/route.ts`, `src/backend/services/webhooks/index.ts`, `src/backend/services/reconciliation/index.ts`, `src/backend/services/ramp/index.ts`, `tests/integration/webhooks.test.ts`, new `docs/runbooks/paystack-test-ramp.md`.

- [x] Add tests for invalid or missing HMAC, duplicate delivery, two different lifecycle events for the same transfer and simultaneous webhook and polling reconciliation. Verify that persisted legacy orders retain their provider routing.
- [ ] Run `yarn test tests/integration/webhooks.test.ts` and confirm the new cases fail.
- [x] Use `withMiddleware<null, null, null>` with raw mode. Verify HMAC-SHA512 over exact bytes with length-checked constant-time comparison before parsing. Persist the event and durable reconciliation work before acknowledging it. Use the same verified reconciliation path for webhook hints and polling.
- [x] Enable the opt-in provider after the simulated flows pass. Document environment settings, local polling, synthetic fixtures and how to verify both flows with a Paystack test key supplied via local environment.
- [x] Run `yarn test`, `yarn test:contracts`, `yarn typecheck` and `yarn lint`. Run the app browser suite against isolated Anvil and PostgreSQL and verify checkout and payout using test credentials when available. Record separately which checks used synthetic responses and which used Paystack test mode, then commit.

The local verification used Node 24.15.0, Yarn 1.22.22, disposable PostgreSQL databases and separate loopback Anvil chains. The Solidity suite passed all 21 tests. The app build and all 22 Chromium scenarios passed with simulated providers. Paystack cases used injected responses with `domain: "test"`. Hosted checkout and payout against Paystack's endpoints are pending a sandbox key.

The final `yarn test` run passed all 748 tests across 144 files. Typecheck passed. Lint passed with eight warnings using a 4 GiB Node heap. Earlier runs exposed three fixture issues. Tests now keep provider settings from the local `.env` out of their workers, mine between batches of confirmation retries, and use the seeded round's timestamp for the FX integration check.

### Task 6 — Superseded: on-chain Chainlink peg

The original Task 6 (verify a Base Sepolia feed or build a CRE receiver) is superseded by [the on-chain peg design](../specs/2026-11-24-paystack-onchain-peg-design.md), chosen by the operator on 2026-11-24. Chainlink lists no NGN feed on Base Sepolia. Base mainnet carries `NGN / USD` (dollars per naira), which is the inverse of the Anvil mock. Tasks 6a–6e replace it. As before, run no test, lint, typecheck or build command until Task 6e.

### Task 6a — Mirror and vault contracts

**Files:** new `contracts/testnet/NgnUsdFeedMirror.sol`, `contracts/testnet/CashRampVault.sol`, `contracts/test/NgnUsdFeedMirror.t.sol`, `contracts/test/CashRampVault.t.sol`; remove `contracts/testnet/MockUsdNgnFeed.sol` and its test.

- [x] The mirror is AggregatorV3-compatible: `NGN / USD`, 8 decimals and a pinned source identity. It is relayer-only, with advancing rounds, non-decreasing time, a positive answer, complete rounds and no future timestamps.
- [x] The vault issues from its unlocked reserve at the round's floor rate. It opens a redemption only against the token's recorded escrow rail operation and the round's exact ceiling rate, and it settles, cancels or reverses each redemption once. It rejects rounds older than `maxRoundAge` and accepts calls from the operator only.
- [x] Forge tests cover every rule above, plus replay with a changed payload, a double claim of one escrow, a low reserve and locked funds that issuance cannot spend.

### Task 6b — Chainlink source and NGN/USD quotes on any managed chain

**Files:** `src/backend/config/policy.ts`, `src/env.js`, `.env.example`, new `src/backend/services/ramp/paystack/chainlink-source.ts`, `src/backend/services/ramp/paystack/fx.ts`, `src/backend/services/ramp/paystack/config.ts`, `src/backend/services/onchain/manifests.ts`, `tests/unit/paystack-fx.test.ts`, new `tests/unit/chainlink-source.test.ts`.

- [x] The pinned read-only reader only calls the Base mainnet proxy, over HTTPS with redirects rejected. It verifies chain 8453, the description and the decimals, and has no signer.
- [x] Quotes read the mirror on the order's chain. The rate is `{ kobo: 100·10^8, microUsd: answer·10^6 }`. Freshness comes from `policy.paystack.fx.maxObservationAgeSeconds` (24 h). On Base Sepolia, quotes cross-check the source round and fail closed on mismatch.
- [x] Unit tests cover the NGN/USD conversion, source identity, staleness, future and incomplete rounds, and cross-check mismatch on Base Sepolia.

### Task 6c — Durable relayer calls, the relay job and deployments

**Files:** `src/backend/services/wallets/managed-transfers.ts`, new `src/backend/services/ramp/paystack/vault.ts` and `relay.ts`, `src/backend/services/jobs/types.ts`, `src/backend/services/jobs/schedule.ts`, `src/backend/workers/handlers.ts`, `src/backend/services/onchain/testnet.ts`, `src/backend/services/onchain/ramp-fixture.ts` (was `anvil-fx-fixture.ts`), `src/backend/services/execution/receipts.ts`, `tests/global-setup.ts`, `scripts/testnet-deploy.ts`, `scripts/testnet-fx-refresh.ts`, new `scripts/sepolia-ramp-deploy.ts`, `package.json`.

- [x] Factor a durable relayer call out of `performManagedTransfer`, with existing transfer behaviour unchanged. Vault and mirror calls are simulated before signing.
- [x] The scheduled `fx.relay` job copies an advancing source round. It re-broadcasts an unsent earlier relay first, so the relayer never leaves a nonce gap.
- [x] Anvil deploys the mirror and vault, relays a synthetic or live round and seeds the reserve durably. The Base Sepolia script adds both contracts to the existing manifest and is operator-run only.

### Task 6d — Vault-backed ramp on the customer chain

**Files:** `src/backend/services/deposits/index.ts`, `src/backend/services/withdrawals/index.ts`, `src/backend/services/withdrawals/paystack.ts`, `src/backend/services/treasury/settlement.ts`, `src/backend/services/ledger/postings.ts`, `src/backend/services/app/cash.ts`, `src/backend/services/bank-accounts/index.ts`, `src/backend/services/reconciliation/onchain.ts`, `src/backend/services/reconciliation/index.ts`, `src/backend/services/orders/poller.ts`, `vitest.config.ts`, new `tests/helpers/ramp.ts`, and the integration tests for deposits, withdrawals, on-chain reconciliation, bank accounts and Paystack FX.

- [x] Paystack orders run on the order's managed chain (31337 or 84532), with recipients and payout wallets taken from that chain's execution account.
- [x] Deposits settle through `vault.issue`, and the ledger is credited only after the bound receipt. Payouts escrow to the vault, open a redemption, then settle, cancel or reverse it. The beta treasury and per-order escrow addresses are no longer used.
- [x] Reconciliation covers Paystack escrow in the vault on any managed chain. The generic treasury check for the local chain is restored.
- [x] Integration tests use the synthetic ₦1,600 round and cover issuance through the vault, redemption settlement, cancellation, reversal and a rejected redemption held for review.

### Task 6e — Runbook and final verification

**Files:** `docs/runbooks/paystack-test-ramp.md`, `docs/api/customer-app.md` (only if the contract changes), this plan.

- [x] Document the mirror, vault, relay, deploy commands, the verification steps for Base Sepolia and the trust model.
- [x] Run `yarn test:contracts`, `yarn test`, `yarn typecheck` and `yarn lint` once. Record which checks ran against synthetic responses and which against live Chainlink reads.

Tasks 6a–6e followed this checklist natively. Gates ran once, at the end, on Node 24.15.0, Forge and Anvil 1.10.0, a disposable PostgreSQL 14 database ending in `_test`, and the suite's own loopback Anvil.

- `yarn test:contracts` passed all 39 Solidity tests: 8 mirror tests, 14 vault tests and the 17 existing ones. The first run failed one vault test whose 1-kobo "zero issue" case cannot round to zero at ₦1,600 per dollar; it now uses 0 kobo.
- `yarn typecheck` passed. `yarn lint` reported 0 errors and the same eight warnings as before. Typing the nullable order chain needed a managed-chain type guard.
- `yarn test` ran 771 tests across 145 files. The first full run failed one new reconciliation test whose fixture created no treasury wallets; after the fix the file passes 5 of 5. The final full run failed one existing simulated-venue test (`trades.test.ts`). That file is flaky before this work too: on commit `219869d` it failed 1 of 13 runs on the same tests. No other test failed.
- The Vitest global setup needs `APP_STAGE=beta` in the shell environment. Without it, `rpcRequest` rejects every readiness poll and Anvil reports "did not become ready".
- Synthetic: every Paystack response and every Anvil mirror round in the suite. Unit tests inject the Chainlink source reader's RPC responses, and the suite never reaches Base mainnet (`CHAINLINK_SOURCE_RPC_URL` is blanked and `fetch` is stubbed).
- Live Chainlink (read-only `eth_call` to the Base mainnet proxy, 2026-11-24/25): the reader verified chain 8453, `NGN / USD` and 8 decimals, and read rounds 6466 (answer 73509) and later. A throwaway Anvil deployed the token, mirror and vault, then relayed live round `36893488147419109725` (answer 73206). The app quote and the vault both priced ₦10,000 at 7,320,600 micro-dollars, with a reserve of 100,000 test dollars.
- Not run: hosted Paystack checkout and payout with a real `sk_test_` key (none is configured), and `yarn sepolia:ramp:deploy`. The deploy needs the operator's go-ahead, the Base Sepolia relayer key and testnet ETH.


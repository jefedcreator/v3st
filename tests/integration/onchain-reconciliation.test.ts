import { describe, expect, it, vi } from "vitest";
import { db, withTx } from "@/server/db";
import { acct } from "@/backend/services/ledger/accounts";
import { ledgerService } from "@/backend/services/ledger";
import { cashReserved, depositReceivedDirect } from "@/backend/services/ledger/postings";
import { orderService } from "@/backend/services/orders";
import { walletService } from "@/backend/services/wallets";
import { escrowToVault, issueFromVault, rampKeys } from "@/backend/services/ramp/paystack/vault";
import { progressPaystackWithdrawal } from "@/backend/services/withdrawals/paystack";
import { controlsService } from "@/backend/services/controls";
import { onchainChecks } from "@/backend/services/reconciliation/onchain";
import { reconciliationService } from "@/backend/services/reconciliation";
import { publicClientFor, rpcRequest } from "@/backend/services/onchain/testnet";
import { testnetWalletService } from "@/backend/services/wallets/testnet";
import { useTestDatabase } from "../helpers/db";
import { relayFreshRound } from "../helpers/ramp";
import { ensureTestnetNetwork, testnet } from "../helpers/testnet";
import { fundCash, makeUserWithWallets } from "../helpers/factories";

useTestDatabase();

describe("onchain reconciliation", () => {
  it("unexplainedPositionDeltaPausesAffectedRail without editing journals", async () => {
    const handle = await testnet();
    await ensureTestnetNetwork();
    const user = await makeUserWithWallets();
    const ref = await testnetWalletService.ensureExecutionAccount(user.id);
    await fundCash(user.id, 1_000_000n, "testnet");
    await handle.mintSettlement(ref.accountAddress, 2_000_000n);
    await handle.mine(3);
    const before = await db.ledgerJournal.count();
    const checks = await onchainChecks();
    expect(checks.find((c) => c.check.includes(`cash:${ref.wallet.id}`))).toMatchObject({ status: "breach", delta: "1000000" });
    await reconciliationService.run(new Date());
    expect(await controlsService.isPaused("trading")).toBe(true);
    expect(await controlsService.isPaused("payouts")).toBe(true);
    expect(await db.ledgerJournal.count()).toBe(before);
  });

  it("unavailableReadIsNotBalanced and a code change cannot pass deployment checks", async () => {
    const handle = await testnet();
    await ensureTestnetNetwork();
    const snapshot = await handle.snapshot();
    try {
      await rpcRequest(handle.url, 31337, "anvil_setCode", [handle.settlement, "0x"]);
      const checks = await onchainChecks();
      expect(checks.some((c) => c.status === "unavailable" && c.observed === null)).toBe(true);
      expect(checks.some((c) => c.status === "ok")).toBe(false);
    } finally {
      await handle.revert(snapshot);
    }
    const code = await publicClientFor().getCode({ address: handle.settlement });
    expect(code!).not.toBe("0x");
  });
});

describe("Paystack vault movements at the Anvil reconciliation cutoff", () => {
  async function fixture() {
    const chain = await testnet();
    await ensureTestnetNetwork();
    const round = await relayFreshRound();
    const user = await makeUserWithWallets();
    const wallet = await testnetWalletService.ensureExecutionAccount(user.id);
    // The reconciliation run reads every chain's treasury; the vault replaces none of them.
    await walletService.ensureTreasuryWallets();
    // N16,000 buys exactly ten test dollars at the synthetic N1,600 round.
    const amount = 10_000_000n;
    const grossKobo = 1_600_000n;
    async function order(kind: "withdrawal" | "deposit") {
      return db.rampOrder.create({ data: {
        userId: user.id, kind, direction: kind === "deposit" ? "in" : "out",
        status: kind === "deposit" ? "received" : "created",
        provider: "paystack", providerMode: "sandbox", settlementModel: "direct_chain",
        chain: "testnet", idempotencyKey: `${user.id}:${kind}`, requestHash: kind,
        ngnAmount: grossKobo, netNgn: grossKobo - 10_000n, debitUsdc: amount, feeNgn: 0n,
        usdAmount: amount, depositRecipient: wallet.accountAddress, paystackPayoutWallet: wallet.accountAddress,
        quoteRoundId: round.source.roundId.toString(), quoteFeedAddress: round.source.feedAddress,
        quoteObservedAt: round.source.observedAt,
      } });
    }
    function cashCheck(checks: Awaited<ReturnType<typeof onchainChecks>>) {
      return checks.find((check) => check.check.includes(`cash:${wallet.wallet.id}`));
    }
    return { chain, user, wallet, amount, grossKobo, round, order, cashCheck };
  }

  it("counts escrow held in the vault and an interrupted settlement at the cutoff", async () => {
    const f = await fixture();
    const order = await f.order("withdrawal");
    await f.chain.mintSettlement(f.wallet.accountAddress, f.amount);
    await fundCash(f.user.id, f.amount, "testnet");
    await withTx((tx) => ledgerService.post(tx, cashReserved({
      key: `order:${order.id}`, userId: f.user.id, chain: "testnet", amount: f.amount, from: "cash",
    })));

    const runProgress = () => progressPaystackWithdrawal(order.id);
    await controlsService.set(db, { scope: "payouts", paused: true, reason: "test", actorId: null });
    await runProgress();
    expect(await db.localChainTransfer.findUnique({ where: { key: rampKeys.escrow(order.id) } })).toBeNull();

    // A confirmed escrow whose worker has not committed the stage can reconcile during the pause.
    await escrowToVault({ chainId: 31337, orderId: order.id, account: f.wallet.accountAddress, microUsd: f.amount });
    let checks = await onchainChecks();
    expect(f.cashCheck(checks)).toMatchObject({ expected: f.amount.toString(), observed: f.amount.toString(), status: "ok" });
    await runProgress();
    expect(await db.rampOrder.findUniqueOrThrow({ where: { id: order.id } })).toMatchObject({ status: "funds_collected" });
    await controlsService.set(db, { scope: "payouts", paused: false, reason: "test", actorId: null });
    expect((await reconciliationService.run(new Date())).status).toBe("balanced");
    expect(await controlsService.isPaused("trading")).toBe(false);
    expect(await controlsService.isPaused("payouts")).toBe(false);

    await db.rampOrder.update({ where: { id: order.id }, data: { status: "submitted", paystackPayoutStage: "success" } });
    const interruption = vi.spyOn(orderService, "transition").mockRejectedValueOnce(new Error("ledger interrupted"));
    try {
      await expect(runProgress()).rejects.toThrow("ledger interrupted");
    } finally {
      interruption.mockRestore();
    }

    // The vault settled the redemption on chain before the ledger booked the payout.
    checks = await onchainChecks();
    expect(f.cashCheck(checks)).toMatchObject({ expected: "0", observed: "0", status: "ok" });
    expect(await ledgerService.balance(acct.userReserved(f.user.id, "testnet"))).toBe(f.amount);
    await runProgress();
    expect(await ledgerService.balance(acct.userReserved(f.user.id, "testnet"))).toBe(0n);
    expect(await ledgerService.balance(acct.external("paystack", "USDC"))).toBe(f.amount);
    expect((await reconciliationService.run(new Date())).status).toBe("balanced");
  });

  it("compares through a confirmed vault issuance before credit and still detects unexplained tokens", async () => {
    const f = await fixture();
    const order = await f.order("deposit");
    await issueFromVault({
      chainId: 31337, orderId: order.id, to: f.wallet.accountAddress,
      netKobo: f.grossKobo, roundId: f.round.source.roundId, microUsd: f.amount,
    });
    expect(f.cashCheck(await onchainChecks())).toMatchObject({
      expected: f.amount.toString(), observed: f.amount.toString(), status: "ok",
    });
    expect(await ledgerService.balance(acct.userCash(f.user.id, "testnet"))).toBe(0n);

    await f.chain.mintSettlement(f.wallet.accountAddress, 1n);
    await f.chain.mine(3);
    expect(f.cashCheck(await onchainChecks())).toMatchObject({ status: "breach", delta: "1" });

    await withTx(async (tx) => {
      await ledgerService.post(tx, depositReceivedDirect({
        orderId: order.id, provider: "paystack", userId: f.user.id, chain: "testnet", amount: f.amount,
      }));
      await tx.rampOrder.update({ where: { id: order.id }, data: { status: "settled" } });
    });
    expect(f.cashCheck(await onchainChecks())).toMatchObject({ status: "breach", delta: "1" });
  });

  it("refuses an issuance whose amount differs from the vault's price", async () => {
    const f = await fixture();
    const order = await f.order("deposit");
    await expect(issueFromVault({
      chainId: 31337, orderId: order.id, to: f.wallet.accountAddress,
      netKobo: f.grossKobo, roundId: f.round.source.roundId, microUsd: f.amount + 1n,
    })).rejects.toMatchObject({ code: "OPERATION_UNRESOLVED" });
  });
});

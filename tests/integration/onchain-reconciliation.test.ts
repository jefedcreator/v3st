import { describe, expect, it, vi } from "vitest";
import { db, withTx } from "@/server/db";
import { acct } from "@/backend/services/ledger/accounts";
import { ledgerService } from "@/backend/services/ledger";
import { cashReserved, depositReceivedDirect } from "@/backend/services/ledger/postings";
import { orderService } from "@/backend/services/orders";
import { movePaystackTestTokens } from "@/backend/services/treasury/settlement";
import { walletService } from "@/backend/services/wallets";
import { mintPaystackDeposit } from "@/backend/services/wallets/managed-transfers";
import { paystackEscrowAddress, progressPaystackWithdrawal } from "@/backend/services/withdrawals/paystack";
import { toDbRaw } from "@/utils/asset-units";
import { controlsService } from "@/backend/services/controls";
import { onchainChecks } from "@/backend/services/reconciliation/onchain";
import { reconciliationService } from "@/backend/services/reconciliation";
import { publicClientFor, rpcRequest } from "@/backend/services/onchain/testnet";
import { testnetWalletService } from "@/backend/services/wallets/testnet";
import { useTestDatabase } from "../helpers/db";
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

describe("Paystack movements at the Anvil reconciliation cutoff", () => {
  async function fixture() {
    const chain = await testnet();
    await ensureTestnetNetwork();
    const user = await makeUserWithWallets();
    const wallet = await testnetWalletService.ensureExecutionAccount(user.id);
    await walletService.ensureTreasuryWallets();
    const treasury = paystackEscrowAddress(`treasury:${user.id}`);
    await db.treasuryWallet.update({ where: { chain: "testnet" }, data: { address: treasury } });
    const amount = 10_000_000n;
    async function order(kind: "withdrawal" | "deposit") {
      return db.rampOrder.create({ data: {
        userId: user.id, kind, direction: kind === "deposit" ? "in" : "out",
        status: kind === "deposit" ? "received" : "created",
        provider: "paystack", providerMode: "sandbox", settlementModel: "direct_chain",
        chain: "testnet", idempotencyKey: `${user.id}:${kind}`, requestHash: kind,
        ngnAmount: 1_500_000n, netNgn: 1_490_000n, debitUsdc: amount,
        usdAmount: amount, depositRecipient: wallet.accountAddress, paystackPayoutWallet: wallet.accountAddress,
      } });
    }
    function cashCheck(checks: Awaited<ReturnType<typeof onchainChecks>>) {
      return checks.find((check) => check.check.includes(`cash:${wallet.wallet.id}`));
    }
    return { chain, user, wallet, treasury, amount, order, cashCheck };
  }

  it("counts confirmed escrow and real treasury during an interrupted ledger settlement", async () => {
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
    const key = `paystack-payout:${order.id}`;
    expect(await db.localChainTransfer.findUnique({ where: { key: `${key}:escrow` } })).toBeNull();

    const escrow = paystackEscrowAddress(order.id);
    // A confirmed transfer whose worker has not committed the stage can reconcile during the pause.
    await movePaystackTestTokens({
      key: `${key}:escrow`, fromAddress: f.wallet.accountAddress, toAddress: escrow, amount: f.amount,
    });
    let checks = await onchainChecks();
    expect(f.cashCheck(checks)).toMatchObject({ observed: f.amount.toString(), status: "ok" });
    expect(checks.find((check) => check.check.includes(`escrow:${order.id}`))).toMatchObject({ status: "ok" });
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

    checks = await onchainChecks();
    expect(f.cashCheck(checks)).toMatchObject({ expected: "0", observed: "0", status: "ok" });
    expect(checks.find((check) => check.check === "treasury:testnet")).toMatchObject({
      expected: f.amount.toString(), observed: f.amount.toString(), status: "ok",
    });
    expect(await ledgerService.balance(acct.userReserved(f.user.id, "testnet"))).toBe(f.amount);
    await runProgress();
    expect(await ledgerService.balance(acct.userReserved(f.user.id, "testnet"))).toBe(0n);
    expect((await reconciliationService.run(new Date())).status).toBe("balanced");
  });

  it("compares through a confirmed deposit mint before credit and still detects unexplained tokens", async () => {
    const f = await fixture();
    const order = await f.order("deposit");
    await mintPaystackDeposit(order.id, f.wallet.accountAddress, toDbRaw(f.amount));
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
});

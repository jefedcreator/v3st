import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as paystackConfig from "@/backend/services/ramp/paystack/config";
import * as paystackFx from "@/backend/services/ramp/paystack/fx";
import { PaystackHttpError } from "@/backend/services/ramp/paystack/client";
import { createPaystackPayout, paystackPayout } from "@/backend/services/ramp/paystack/payout";
import { testnetWalletService } from "@/backend/services/wallets/testnet";
import type { User } from "@/server/prisma";
import { db, withTx } from "@/server/db";
import { ledgerService } from "@/backend/services/ledger";
import { acct } from "@/backend/services/ledger/accounts";
import { openingBalance } from "@/backend/services/ledger/postings";
import { orderService } from "@/backend/services/orders";
import { simRamp } from "@/backend/services/simulator/ramp";
import { walletService } from "@/backend/services/wallets";
import { withdrawalService } from "@/backend/services/withdrawals";
import { controlsService } from "@/backend/services/controls";

import { useTestDatabase } from "../helpers/db";
import {
  fundCash,
  makeBankAccount,
  makeStock,
  makeVerifiedUser,
  seedFloat,
  seedTreasury,
} from "../helpers/factories";
import { ensureTestnetNetwork, testnet } from "../helpers/testnet";
import { setNow } from "../helpers/time";
import { drainJobs } from "../helpers/worker";

useTestDatabase();

let ada: User;

beforeEach(async () => {
  setNow("2026-11-13T09:00:00Z");
  ada = await makeVerifiedUser("ada_tier2");
  await makeBankAccount(ada.id);
  await walletService.ensureUserWallets(ada.id);
  await seedFloat("yellowcard", 100_000_000_000n);
  await seedTreasury("base", 1_000_000_000_000n);
});

describe("withdrawals", () => {
  it("quotes gross, fee, net and debit for a N5,000 withdrawal", async () => {
    await fundCash(ada.id, 10_000_000n);
    const q = await withdrawalService.quote(ada.id, { ngn_amount: 500_000n });
    expect(q).toMatchObject({
      ngn_amount: "500000",
      fee_ngn: "10000",
      net_ngn: "490000",
      debit_usdc: "3225807",
      expires_at: "2026-11-13T09:01:00.000Z",
    });
  });

  it("lets only one of two concurrent withdrawals spend the same cash", async () => {
    await fundCash(ada.id, 10_000_000n);
    const [q1, q2] = await Promise.all([
      withdrawalService.quote(ada.id, { ngn_amount: 1_085_000n }),
      withdrawalService.quote(ada.id, { ngn_amount: 1_085_000n }),
    ]);
    const results = await Promise.allSettled([
      withdrawalService.confirm(ada.id, q1.id, "key-aaaa1"),
      withdrawalService.confirm(ada.id, q2.id, "key-bbbb2"),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find((r) => r.status === "rejected")).toMatchObject({
      reason: { code: "INSUFFICIENT_FUNDS" },
    });
    expect(await ledgerService.balance(acct.userCash(ada.id, "base"))).toBe(3_000_000n);
  });

  it("rejects expired and reused quotes", async () => {
    await fundCash(ada.id, 10_000_000n);
    const q = await withdrawalService.quote(ada.id, { ngn_amount: 500_000n });
    setNow("2026-11-13T09:01:01.000Z");
    await expect(withdrawalService.confirm(ada.id, q.id, "key-exp-1")).rejects.toMatchObject({
      code: "QUOTE_EXPIRED",
    });
    setNow("2026-11-13T09:00:30.000Z");
    await withdrawalService.confirm(ada.id, q.id, "key-ok-1");
    await expect(withdrawalService.confirm(ada.id, q.id, "key-ok-2")).rejects.toMatchObject({
      code: "QUOTE_CONSUMED",
    });
  });

  it("pays out end to end and records the bank reference", async () => {
    await fundCash(ada.id, 10_000_000n);
    const q = await withdrawalService.quote(ada.id, { ngn_amount: 500_000n });
    const { withdrawal } = await withdrawalService.confirm(ada.id, q.id, "key-pay-1");
    await drainJobs();
    const dto = await withdrawalService.get(ada.id, withdrawal.id);
    expect(dto.status).toBe("paid");
    expect(dto.bank_reference).not.toBeNull();
    expect(await ledgerService.balance(acct.treasury("base"))).toBe(1_000_000_000_000n + 3_225_807n);
    expect(await ledgerService.balance(acct.float("yellowcard"))).toBe(100_000_000_000n - 3_225_807n);
  });

  it("does not resubmit a send after a crash following acceptance", async () => {
    await fundCash(ada.id, 10_000_000n);
    const q = await withdrawalService.quote(ada.id, { ngn_amount: 500_000n });
    const { withdrawal } = await withdrawalService.confirm(ada.id, q.id, "key-crash-1");
    const spy = vi.spyOn(orderService, "transition").mockRejectedValueOnce(new Error("boom"));
    await drainJobs();
    spy.mockRestore();
    await drainJobs();
    const payouts = await db.simRampTx.count({
      where: { provider: "yellowcard", kind: "payout", key: withdrawal.id },
    });
    expect(payouts).toBe(1);
    expect((await withdrawalService.get(ada.id, withdrawal.id)).status).toBe("paid");
  });

  it("holds instead of sending when the locked rate moved past the cap", async () => {
    await fundCash(ada.id, 10_000_000n);
    const q = await withdrawalService.quote(ada.id, { ngn_amount: 500_000n });
    const { withdrawal } = await withdrawalService.confirm(ada.id, q.id, "key-rate-1");
    simRamp.rateOverride.sell = "1500";
    try {
      await drainJobs();
      const dto = await withdrawalService.get(ada.id, withdrawal.id);
      expect(dto.status).toBe("funds_collected");
      expect(dto.hold_reason).toBe("rate_moved");
      expect(
        await db.simRampTx.count({
          where: { provider: "yellowcard", kind: "payout", key: withdrawal.id },
        }),
      ).toBe(0);
      expect(await ledgerService.balance(acct.userCash(ada.id, "base"))).toBe(6_774_193n);
    } finally {
      simRamp.rateOverride.sell = undefined;
    }
  });

  it("reverses a bank rejection and restores cash only after the return confirms", async () => {
    await fundCash(ada.id, 10_000_000n);
    await makeBankAccount(ada.id, "0000000000");
    const q = await withdrawalService.quote(ada.id, { ngn_amount: 500_000n });
    const { withdrawal } = await withdrawalService.confirm(ada.id, q.id, "key-rev-1");
    await drainJobs({
      until: async () => (await withdrawalService.get(ada.id, withdrawal.id)).status === "reversed",
    });
    let dto = await withdrawalService.get(ada.id, withdrawal.id);
    expect(dto.status).toBe("reversed");
    await withdrawalService.progress(withdrawal.id);
    dto = await withdrawalService.get(ada.id, withdrawal.id);
    expect(dto.return_status).toBe("pending");
    expect(await ledgerService.balance(acct.userPending(ada.id))).toBe(3_225_807n);
    expect(await ledgerService.balance(acct.userCash(ada.id, "base"))).toBe(6_774_193n);
    await drainJobs();
    dto = await withdrawalService.get(ada.id, withdrawal.id);
    expect(dto.return_status).toBe("returned");
    expect(await ledgerService.balance(acct.userCash(ada.id, "base"))).toBe(10_000_000n);
  });

  it("sells the chosen stock first and keeps surplus proceeds as cash", async () => {
    const s = await makeStock();
    await withTx((tx) =>
      ledgerService.post(
        tx,
        openingBalance({ account: acct.userStock(ada.id, s.id), amount: 5_000_000n }),
      ),
    );
    const q = await withdrawalService.quote(ada.id, { ngn_amount: 500_000n, stock_id: s.id });
    expect(q.sell_quantity).not.toBeNull();
    const { withdrawal } = await withdrawalService.confirm(ada.id, q.id, "key-stk-1");
    await drainJobs();
    const dto = await withdrawalService.get(ada.id, withdrawal.id);
    expect(dto.status).toBe("paid");
    expect(dto.trade?.status).toBe("filled");
    expect(await ledgerService.balance(acct.userCash(ada.id, "base"))).toBe(3_258_066n - 3_225_807n);
  });

  it("refuses new withdrawals while payouts are paused but finishes submitted ones", async () => {
    await fundCash(ada.id, 20_000_000n);
    const q1 = await withdrawalService.quote(ada.id, { ngn_amount: 500_000n });
    const { withdrawal } = await withdrawalService.confirm(ada.id, q1.id, "key-pau-1");
    await drainJobs();
    expect((await withdrawalService.get(ada.id, withdrawal.id)).status).toBe("paid");
    await controlsService.set(db, {
      scope: "payouts",
      paused: true,
      reason: "test pause",
      actorId: null,
    });
    await expect(
      withdrawalService.quote(ada.id, { ngn_amount: 500_000n }),
    ).rejects.toMatchObject({ code: "PAYOUTS_PAUSED" });
  });
});

describe("Paystack testnet cash withdrawals", () => {
  const amount = 4_000_000n;
  const recipient = { domain: "test", currency: "NGN", recipient_code: "RCP_test" } as const;

  afterEach(() => vi.restoreAllMocks());

  async function startWithdrawal() {
    await ensureTestnetNetwork();
    const chain = await testnet();
    const { accountAddress: wallet } = await testnetWalletService.ensureExecutionAccount(ada.id);
    await chain.mintSettlement(wallet, amount);
    await fundCash(ada.id, amount, "testnet");
    await db.bankAccount.updateMany({
      where: { userId: ada.id },
      data: { bankCode: "057", accountNumber: "1000000001", bankName: "Zenith Bank" },
    });
    const selection = vi.spyOn(paystackConfig, "paystackCashEnabled").mockReturnValue(true);
    const fx = vi.spyOn(paystackFx, "readAnvilUsdNgnFx").mockResolvedValue({
      rate: { kobo: 150_000n, microUsd: 1_000_000n },
      source: { chainId: 31337, feedAddress: chain.settlement, roundId: 42n, observedAt: new Date("2026-11-13T09:00:00Z") },
    });
    const quote = await withdrawalService.quote(ada.id, { ngn_amount: 500_000n }, { chain: "testnet", paystackCash: true });
    const { withdrawal } = await withdrawalService.confirm(ada.id, quote.id, "paystack-test-key");
    const id = withdrawal.id;
    const debit = BigInt(quote.debit_usdc);
    const net = BigInt(quote.net_ngn);
    const reference = `v3st-payout-${id}`;
    const key = `paystack-payout:${id}`;
    const transfer = { ...recipient, amount: Number(net), reference, transfer_code: "TRF_test", status: "success" };
    const createRecipient = vi.fn().mockResolvedValue(recipient);
    const verifyTransfer = vi.fn().mockResolvedValue({ ...transfer, recipient });
    const initiateTransfer = vi.fn().mockResolvedValue(transfer);
    vi.spyOn(paystackPayout, "forSandbox").mockReturnValue(
      createPaystackPayout({ createRecipient, verifyTransfer, initiateTransfer }),
    );
    selection.mockReturnValue(false);
    fx.mockRejectedValue(new Error("payout progression must use the persisted quote"));

    const progress = () => withdrawalService.progress(id);
    const load = () => db.rampOrder.findUniqueOrThrow({ where: { id } });
    const cash = () => ledgerService.balance(acct.userCash(ada.id, "testnet"));
    const reserved = () => ledgerService.balance(acct.userReserved(ada.id, "testnet"));
    const operations = () => db.localChainTransfer.findMany({
      where: { key: { startsWith: key } }, select: { key: true }, orderBy: { key: "asc" },
    });

    expect(await load()).toMatchObject({ provider: "paystack", providerMode: "sandbox", quoteRoundId: "42", netNgn: net });
    expect(await reserved()).toBe(debit);
    expect(await chain.settlementBalance(wallet)).toBe(amount);
    await progress();
    expect(await load()).toMatchObject({ status: "funds_collected", providerRef: reference });
    expect(await chain.settlementBalance(wallet)).toBe(amount - debit);
    expect(await reserved()).toBe(debit);
    expect(createRecipient).not.toHaveBeenCalled();
    expect(initiateTransfer).not.toHaveBeenCalled();
    await progress();
    expect(await load()).toMatchObject({ status: "submitted", paystackRecipientCode: recipient.recipient_code });
    expect(initiateTransfer).not.toHaveBeenCalled();
    return {
      chain, wallet, progress, load, cash, reserved, operations, debit, net, reference, key,
      transfer, verifyTransfer, initiateTransfer,
    };
  }

  it("keeps legacy withdrawal quotes on their existing provider when the cash opt-in is enabled", async () => {
    const selection = vi.spyOn(paystackConfig, "paystackCashEnabled").mockReturnValue(true);
    await fundCash(ada.id, amount, "testnet");
    const quote = await withdrawalService.quote(ada.id, { ngn_amount: 500_000n }, { chain: "testnet" });
    const saved = await db.withdrawalQuote.findUniqueOrThrow({ where: { id: quote.id } });
    expect(saved.provider).toBe("yellowcard");
    expect(selection).not.toHaveBeenCalled();
  });

  it("settles a timed-out transfer by verification and resumes a confirmed treasury move", async () => {
    const w = await startWithdrawal();
    w.verifyTransfer.mockRejectedValueOnce(new PaystackHttpError(404));
    w.initiateTransfer.mockRejectedValueOnce(new PaystackHttpError(408));
    await expect(w.progress()).rejects.toMatchObject({ code: "PAYSTACK_HTTP_408" });
    expect(w.initiateTransfer).toHaveBeenCalledWith({
      reference: w.reference, recipient: recipient.recipient_code, amountKobo: w.net,
    });
    expect(await w.reserved()).toBe(w.debit);
    expect(await w.operations()).toEqual([{ key: `${w.key}:escrow` }]);

    await w.progress();
    expect(await w.load()).toMatchObject({ status: "submitted", paystackPayoutStage: "success" });
    const interruption = vi.spyOn(orderService, "transition").mockRejectedValueOnce(new Error("interrupted"));
    await expect(w.progress()).rejects.toThrow("interrupted");
    interruption.mockRestore();
    expect(await w.reserved()).toBe(w.debit);
    await w.progress();
    expect(await w.load()).toMatchObject({ status: "paid", bankReference: "TRF_test" });
    expect(await w.reserved()).toBe(0n);
    expect(await w.cash()).toBe(amount - w.debit);
    expect(w.initiateTransfer).toHaveBeenCalledTimes(1);
    expect(await w.operations()).toEqual([{ key: `${w.key}:escrow` }, { key: `${w.key}:treasury` }]);
  });

  it("holds escrow for a mismatched response and releases a verified failure once", async () => {
    const w = await startWithdrawal();
    w.verifyTransfer.mockResolvedValueOnce({ ...w.transfer, amount: Number(w.net) + 1, recipient });
    await expect(w.progress()).rejects.toMatchObject({ code: "PAYSTACK_TRANSFER_MISMATCH" });
    expect(await w.reserved()).toBe(w.debit);
    expect(await w.operations()).toEqual([{ key: `${w.key}:escrow` }]);

    w.verifyTransfer.mockResolvedValue({ ...w.transfer, status: "failed", recipient });
    await w.progress();
    await w.progress();
    await w.progress();
    expect(await w.load()).toMatchObject({ status: "reversed", failureReason: "PAYOUT_FAILED" });
    expect(await w.chain.settlementBalance(w.wallet)).toBe(amount);
    expect(await w.cash()).toBe(amount);
    expect(await w.reserved()).toBe(0n);
    expect(await w.operations()).toEqual([{ key: `${w.key}:escrow` }, { key: `${w.key}:release` }]);
  });

  it("holds escrow after an initiation rejection until a verified transfer is conclusive", async () => {
    const w = await startWithdrawal();
    w.verifyTransfer.mockRejectedValueOnce(new PaystackHttpError(404));
    w.initiateTransfer.mockRejectedValueOnce(new PaystackHttpError(400));

    await w.progress();
    expect(await w.load()).toMatchObject({ status: "submitted", holdReason: "needs_review" });
    expect(await w.reserved()).toBe(w.debit);
    expect(await w.operations()).toEqual([{ key: `${w.key}:escrow` }]);

    w.verifyTransfer.mockResolvedValue({ ...w.transfer, status: "blocked", recipient });
    await w.progress();
    await w.progress();
    expect(await w.load()).toMatchObject({ status: "reversed", holdReason: null, failureReason: "PAYOUT_FAILED" });
    expect(await w.chain.settlementBalance(w.wallet)).toBe(amount);
    expect(await w.reserved()).toBe(0n);
    expect(w.initiateTransfer).toHaveBeenCalledTimes(1);
  });

  it("records and reconciles one compensating operation after a paid transfer reverses", async () => {
    const w = await startWithdrawal();
    await w.progress();
    await w.progress();
    expect(await w.load()).toMatchObject({ status: "paid" });
    w.verifyTransfer.mockResolvedValue({ ...w.transfer, status: "reversed", recipient });
    await w.progress();
    expect(await w.load()).toMatchObject({ status: "paid", paystackPayoutStage: "reversal" });
    expect(await w.cash()).toBe(amount - w.debit);
    await w.progress();
    await w.progress();
    expect(await w.load()).toMatchObject({ status: "reversed" });
    expect(await w.cash()).toBe(amount);
    expect(await w.chain.settlementBalance(w.wallet)).toBe(amount);
    expect(await w.operations()).toEqual([
      { key: `${w.key}:escrow` }, { key: `${w.key}:reversal` }, { key: `${w.key}:treasury` },
    ]);
  });
});

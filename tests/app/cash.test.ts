import { beforeEach, describe, expect, it, vi } from "vitest";
import { encodeFunctionData, getAddress, parseEventLogs, type Hex } from "viem";

import { GET as cashGET } from "@/app/api/v1/app/cash/route";
import { GET as homeGET } from "@/app/api/v1/app/home/route";
import { POST as depositsPOST } from "@/app/api/v1/app/cash/deposits/route";
import { GET as depositGET } from "@/app/api/v1/app/cash/deposits/[id]/route";
import { POST as betaCompletePOST } from "@/app/api/v1/app/beta/deposits/[id]/complete/route";
import { GET as banksGET } from "@/app/api/v1/app/banks/route";
import { GET as bankAccountGET, PUT as bankAccountPUT } from "@/app/api/v1/app/bank-account/route";
import { POST as withdrawalPreviewPOST } from "@/app/api/v1/app/withdrawals/preview/route";
import { POST as withdrawalsPOST } from "@/app/api/v1/app/withdrawals/route";
import { GET as withdrawalGET } from "@/app/api/v1/app/withdrawals/[id]/route";
import { POST as orderPreviewPOST } from "@/app/api/v1/app/orders/preview/route";
import { POST as ordersPOST } from "@/app/api/v1/app/orders/route";
import { now } from "@/backend/clock";
import type {
  AppBankAccountDto,
  AppDepositDto,
  AppWithdrawalDto,
  AppWithdrawalPreviewDto,
} from "@/backend/services/app/cash";
import { ledgerService } from "@/backend/services/ledger";
import { acct } from "@/backend/services/ledger/accounts";
import { depositService } from "@/backend/services/deposits";
import { executionService } from "@/backend/services/execution";
import { withPrivyCash } from "@/backend/services/wallets/privy-cash";
import { hydrexPoolAbi } from "@/backend/services/onchain/abis";
import { publicClientFor } from "@/backend/services/onchain/testnet";
import { register, reset, rampRegistry } from "@/backend/services/ramp";
import * as paystackConfig from "@/backend/services/ramp/paystack/config";
import { createPaystackDeposits } from "@/backend/services/ramp/paystack/deposit";
import { quotePaystackPayIn } from "@/backend/services/ramp/paystack/fx";
import { createPaystackPayout, paystackPayout } from "@/backend/services/ramp/paystack/payout";
import { rampKeys } from "@/backend/services/ramp/paystack/vault";
import { onchainChecks } from "@/backend/services/reconciliation/onchain";
import { executionAccounts } from "@/backend/services/wallets/execution-accounts";
import { db } from "@/server/db";
import type { AppDepositMethod, AppHomeDto, AppOrderDto, AppOrderPreviewDto } from "@/types/app";
import { fromDbRaw } from "@/utils/asset-units";

import { callAppRoute, ORIGIN, readyCustomer, signInCustomer } from "../helpers/app";
import { useTestDatabase } from "../helpers/db";
import { fundCash, seedTreasury } from "../helpers/factories";
import { relayFreshRound } from "../helpers/ramp";
import { ensureTestnetNetwork, makeTestnetStock, seedHydrexStockPool, testnet } from "../helpers/testnet";
import { setNow } from "../helpers/time";
import { drainChainJobs, drainJobs } from "../helpers/worker";

useTestDatabase();

beforeEach(async () => {
  setNow("2026-11-17T09:00:00Z");
  await ensureTestnetNetwork();
  await seedTreasury("testnet", 1_000_000_000_000n);
});

function dataOf<T>(json: unknown): T {
  return (json as { data: T }).data;
}

async function postDeposit(cookie: string, amountKobo: string, key: string, payWith?: AppDepositMethod) {
  return callAppRoute(depositsPOST, {
    method: "POST",
    url: `${ORIGIN}/api/v1/app/cash/deposits`,
    cookie,
    headers: { "idempotency-key": key },
    body: { amount_kobo: amountKobo, pay_with: payWith },
  });
}

async function addMoneyAndComplete(cookie: string, amountKobo: string, key: string) {
  const res = await postDeposit(cookie, amountKobo, key);
  expect(res.status).toBe(201);
  const id = dataOf<AppDepositDto>(res.json).id;
  const complete = await callAppRoute(betaCompletePOST, {
    method: "POST",
    url: `${ORIGIN}/api/v1/app/beta/deposits/${id}/complete`,
    cookie,
    params: { id },
  });
  expect(complete.status).toBe(200);
  const handle = await testnet();
  for (let i = 0; i < 8; i += 1) {
    await drainChainJobs(handle);
  }
  return id;
}

describe("customer cash", () => {
  it("needs a verified identity before adding money", async () => {
    const { cookie } = await signInCustomer("fresh@v3st.test");
    const res = await postDeposit(cookie, "2000000", "cash-key-fresh-01");
    expect(res.status).toBe(409);
    expect((res.json as { code: string }).code).toBe("SETUP_REQUIRED");
  });

  it("adds money through bank transfer instructions and credits cash", async () => {
    const { cookie, userId } = await readyCustomer("cash1@v3st.test");
    const res = await postDeposit(cookie, "2000000", "cash-key-add-01");
    expect(res.status).toBe(201);
    const deposit = dataOf<AppDepositDto>(res.json);
    expect(deposit.status).toBe("waiting");
    expect(deposit.title).toBe("Waiting for your transfer");
    expect(deposit.amount_kobo).toBe("2000000");
    expect(deposit.reference).toMatch(/^V3-/);
    expect(deposit.pay_to).not.toBeNull();
    expect(deposit.pay_to!.amount_kobo).toBe("2000000");
    expect(deposit.pay_to!.account_number).toMatch(/^\d{10}$/);
    expect(deposit.pay_to!.bank_name).toBeTruthy();

    const replay = await postDeposit(cookie, "2000000", "cash-key-add-01");
    expect(replay.status).toBe(200);
    expect(dataOf<AppDepositDto>(replay.json).id).toBe(deposit.id);
    const reused = await postDeposit(cookie, "3000000", "cash-key-add-01");
    expect(reused.status).toBe(409);
    expect((reused.json as { code: string }).code).toBe("TRY_AGAIN");

    const depositId = await addMoneyAndComplete(cookie, "2000000", "cash-key-add-02");
    const done = await callAppRoute(depositGET, {
      method: "GET",
      url: `${ORIGIN}/api/v1/app/cash/deposits/${depositId}`,
      cookie,
      params: { id: depositId },
    });
    expect(dataOf<AppDepositDto>(done.json)).toMatchObject({
      status: "completed",
      title: "Money added",
    });

    const cash = await callAppRoute(cashGET, {
      method: "GET",
      url: `${ORIGIN}/api/v1/app/cash`,
      cookie,
    });
    const balance = dataOf<{
      available_kobo: string | null;
      on_hold_kobo: string | null;
      incoming_kobo: string | null;
      as_of: string;
    }>(cash.json);
    expect(BigInt(balance.available_kobo!)).toBeGreaterThan(0n);
    expect(balance.on_hold_kobo).not.toBeNull();
    expect(balance.incoming_kobo).not.toBeNull();
    expect(balance.as_of).toBeTruthy();
    expect(await ledgerService.balance(acct.userCash(userId, "testnet"))).toBeGreaterThan(0n);
  });

  it("uses bank transfer when Paystack is enabled and binds the method to the idempotency key", async () => {
    const { cookie } = await readyCustomer("cash-method@v3st.test");
    const enabled = vi.spyOn(paystackConfig, "paystackCashEnabled").mockReturnValue(true);
    try {
      const key = "cash-key-method-01";
      const response = await postDeposit(cookie, "2000000", key, "bank_transfer");
      expect(response.status).toBe(201);
      const deposit = dataOf<AppDepositDto>(response.json);
      expect(deposit.pay_to?.amount_kobo).toBe("2000000");
      expect(deposit.collection_instruction).toBeUndefined();

      const replay = await postDeposit(cookie, "2000000", key, "bank_transfer");
      expect(replay.status).toBe(200);
      expect(dataOf<AppDepositDto>(replay.json).id).toBe(deposit.id);
      expect((await postDeposit(cookie, "2000000", key, "paystack")).status).toBe(409);
    } finally {
      enabled.mockRestore();
    }
  });

  it("returns an unavailable response for an explicit Paystack request while disabled", async () => {
    const { cookie, userId } = await readyCustomer("cash-unavailable@v3st.test");
    const response = await postDeposit(cookie, "2000000", "cash-key-method-02", "paystack");
    expect(response.status).toBe(503);
    expect(response.json).toMatchObject({ code: "TEMPORARILY_UNAVAILABLE" });
    expect(await db.rampOrder.count({ where: { userId, kind: "deposit" } })).toBe(0);
  });

  it("spends linked Paystack cash through sponsored Hydrex buys and restores a reverted buy", async () => {
    const amountKobo = 10_000_000n;
    const chain = await testnet();
    const round = await relayFreshRound();
    setNow(round.source.observedAt.toISOString());
    const email = "cash-onramp@v3st.test";
    const { cookie, userId } = await readyCustomer(email);
    const user = await db.user.findUniqueOrThrow({ where: { id: userId } });
    const embeddedWallet = getAddress(user.privyWalletAddress!);
    const account = await executionAccounts.ensure(userId, 31337);
    expect(embeddedWallet).not.toBe(account.accountAddress);
    const cash = () => ledgerService.balance(acct.userCash(userId, "testnet"));

    const checkoutUrl = "https://checkout.paystack.com/test-onramp";
    let paymentStatus = "pending";
    const verifyPayment = vi.fn(async (reference: string) => ({
      id: 1, domain: "test", currency: "NGN", reference,
      amount: Number(amountKobo), status: paymentStatus, paid_at: now().toISOString(),
    }));
    register({
      ...rampRegistry.get("yellowcard"), id: "paystack", mode: "sandbox", settlementModel: "direct_chain",
      paystackDeposits: createPaystackDeposits({
        initializePayment: async ({ reference }) => ({ reference, authorization_url: checkoutUrl }),
        verifyPayment,
        createRefund: vi.fn(),
        findRefund: vi.fn(),
      }, quotePaystackPayIn),
    });
    vi.spyOn(paystackConfig, "paystackCashEnabled").mockReturnValue(true);
    try {
      await db.user.update({ where: { id: userId }, data: { privyWalletAddress: null } });
      const retrySignIn = await postDeposit(cookie, amountKobo.toString(), "cash-paystack-wallet", "paystack");
      expect(retrySignIn.status).toBe(401);
      expect(retrySignIn.json).toMatchObject({ code: "SIGN_IN_AGAIN" });
      expect(await db.rampOrder.count({ where: { userId } })).toBe(0);
      expect((await signInCustomer(email)).userId).toBe(userId);

      const start = await postDeposit(cookie, amountKobo.toString(), "cash-paystack-wallet", "paystack");
      expect(start.status).toBe(201);
      const deposit = dataOf<AppDepositDto>(start.json);
      expect(deposit.collection_instruction).toEqual({ kind: "hosted_checkout", checkout_url: checkoutUrl });
      const loadDeposit = () => db.rampOrder.findUniqueOrThrow({ where: { id: deposit.id } });
      const order = await loadDeposit();
      expect(order.depositRecipient).toBe(embeddedWallet.toLowerCase());
      await depositService.progress(order.id);
      expect(await chain.settlementBalance(embeddedWallet)).toBe(0n);
      expect(await cash()).toBe(0n);

      paymentStatus = "success";
      await drainJobs({ until: async () => (await loadDeposit()).status === "settled" });
      expect((await loadDeposit()).status).toBe("settled");
      await depositService.progress(order.id);
      expect(verifyPayment).toHaveBeenCalledTimes(2);
      expect(await chain.settlementBalance(embeddedWallet)).toBe(order.usdAmount);
      expect(await chain.settlementBalance(account.accountAddress)).toBe(0n);
      expect(await cash()).toBe(order.usdAmount);
      const home = await callAppRoute(homeGET, {
        method: "GET", url: `${ORIGIN}/api/v1/app/home`, cookie,
      });
      expect(home.status).toBe(200);
      const dashboard = dataOf<AppHomeDto>(home.json);
      expect(dashboard.balance_usd_micro).toBe(order.usdAmount?.toString());
      expect(BigInt(dashboard.cash.available_kobo!)).toBeGreaterThan(0n);

      const { stock, token } = await makeTestnetStock({ symbol: "TSTA", referencePriceMicroUsd: 2_000_000n });
      await chain.seedO1Pool(token, 1_000_000_000_000n, 500_000n * 10n ** 18n);
      const pool = await seedHydrexStockPool(stock, token);
      await db.stock.update({ where: { id: stock.id }, data: { displayTicker: "TSTA", referenceAsOf: now() } });
      // The execution account already has enough to pay. The purchase should
      // still draw from the linked wallet's Paystack balance.
      const earlierCash = 15_000_000n;
      await chain.mintSettlement(account.accountAddress, earlierCash);
      await fundCash(userId, earlierCash, "testnet");
      const client = publicClientFor();
      expect(await client.getBalance({ address: embeddedWallet })).toBe(0n);

      async function placeBuy(key: string) {
        await db.stock.update({ where: { id: stock.id }, data: { referenceAsOf: now() } });
        const preview = await callAppRoute(orderPreviewPOST, {
          method: "POST", url: `${ORIGIN}/api/v1/app/orders/preview`, cookie,
          body: { stock_id: stock.id, side: "buy", amount_kobo: "2000000" },
        });
        expect(preview.status).toBe(200);
        const buy = await callAppRoute(ordersPOST, {
          method: "POST", url: `${ORIGIN}/api/v1/app/orders`, cookie,
          headers: { "idempotency-key": key },
          body: { preview_id: dataOf<AppOrderPreviewDto>(preview.json).preview_id, pin: "1357" },
        });
        expect(buy.status).toBe(201);
        const id = dataOf<AppOrderDto>(buy.json).id;
        const saved = await db.customerOrder.findUniqueOrThrow({ where: { id } });
        const investment = await db.investment.findUniqueOrThrow({ where: { id: saved.investmentId! } });
        return { id, opId: investment.operationId!, amount: fromDbRaw(investment.amountIn) };
      }

      async function settleBuy(id: string, status: "completed" | "failed") {
        const load = () => db.customerOrder.findUniqueOrThrow({ where: { id } });
        for (let i = 0; i < 8; i += 1) {
          await drainChainJobs(chain);
          if ((await load()).status === status) return;
        }
        expect((await load()).status).toBe(status);
      }

      const buy = await placeBuy("cash-paystack-buy");
      expect(buy.amount).toBeLessThan(earlierCash);
      await executionService.prepare(buy.opId);
      await db.simFault.create({ data: { scope: "execution.broadcast", key: buy.opId } });
      await expect(executionService.submit(buy.opId)).rejects.toThrow("BROADCAST_INTERRUPTED");
      const afterFunding = await chain.settlementBalance(embeddedWallet);
      expect(afterFunding).toBe(order.usdAmount! - buy.amount);
      // A later cash job can hold this lease while waiting for the signed buy.
      const resumed = await withPrivyCash(userId, 31337, async (cashLease) => {
        expect(cashLease).not.toBeNull();
        await executionService.submit(buy.opId);
        return true;
      });
      expect(resumed).toBe(true);
      await settleBuy(buy.id, "completed");
      expect(await chain.settlementBalance(embeddedWallet)).toBe(afterFunding);
      expect(await chain.settlementBalance(account.accountAddress)).toBe(earlierCash);
      expect(await client.getBalance({ address: embeddedWallet })).toBe(0n);
      const op = await db.onchainOperation.findUniqueOrThrow({ where: { id: buy.opId } });
      expect(op.providerId).toBe("hydrex");
      const receipt = await client.getTransactionReceipt({ hash: op.txHash as Hex });
      expect(receipt.from.toLowerCase()).toBe(chain.account.address.toLowerCase());
      const received = await chain.tokenBalance(token, account.accountAddress);
      expect(received).toBeGreaterThan(0n);
      const swaps = parseEventLogs({ abi: hydrexPoolAbi, logs: receipt.logs, eventName: "SwapExecuted" });
      expect(swaps).toHaveLength(1);
      expect(swaps[0]?.address.toLowerCase()).toBe(pool.toLowerCase());
      expect(swaps[0]?.args).toMatchObject({
        amountIn: buy.amount, amountOut: received, recipient: getAddress(account.accountAddress), settlementIn: true,
      });

      const cashBeforeFailure = await cash();
      const failed = await placeBuy("cash-paystack-reverted-buy");
      await chain.sendTx({
        to: pool,
        data: encodeFunctionData({ abi: hydrexPoolAbi, functionName: "applyLoss", args: [500n] }),
      });
      await settleBuy(failed.id, "failed");
      expect(await cash()).toBe(cashBeforeFailure);
      expect(await chain.settlementBalance(embeddedWallet)).toBe(afterFunding);
      expect(await chain.settlementBalance(account.accountAddress)).toBe(earlierCash);
      expect(await chain.tokenBalance(token, account.accountAddress)).toBe(received);
      expect(await db.localChainTransfer.count({ where: { key: `privy-cash-return:${failed.opId}` } })).toBe(1);

      const beforePayout = await chain.settlementBalance(embeddedWallet);
      expect(beforePayout).toBeLessThan(order.usdAmount!);
      expect(beforePayout + await chain.settlementBalance(account.accountAddress)).toBe(await cash());

      await db.bankAccount.updateMany({ where: { userId }, data: { bankCode: "057", accountNumber: "1000000001" } });
      const preview = await callAppRoute(withdrawalPreviewPOST, {
        method: "POST", url: `${ORIGIN}/api/v1/app/withdrawals/preview`, cookie, body: { amount_kobo: "3000000" },
      });
      expect(preview.status).toBe(200);
      const payout = await callAppRoute(withdrawalsPOST, {
        method: "POST", url: `${ORIGIN}/api/v1/app/withdrawals`, cookie,
        headers: { "idempotency-key": "cash-paystack-withdraw" },
        body: { preview_id: dataOf<AppWithdrawalPreviewDto>(preview.json).preview_id, pin: "1357" },
      });
      expect(payout.status).toBe(201);
      const payoutId = dataOf<AppWithdrawalDto>(payout.json).id;
      const loadPayout = () => db.rampOrder.findUniqueOrThrow({ where: { id: payoutId } });
      const saved = await loadPayout();
      const recipient = { domain: "test", currency: "NGN", recipient_code: "RCP_wallet" } as const;
      vi.spyOn(paystackPayout, "forSandbox").mockReturnValue(createPaystackPayout({
        createRecipient: vi.fn().mockResolvedValue(recipient),
        verifyTransfer: async (reference) => ({
          ...recipient, reference, recipient, amount: Number(saved.netNgn), transfer_code: "TRF_wallet", status: "success",
        }),
        initiateTransfer: vi.fn(),
      }));
      await drainJobs({ until: async () => (await loadPayout()).status === "paid" });
      expect((await loadPayout()).status).toBe("paid");
      expect(await chain.settlementBalance(embeddedWallet)).toBeLessThan(beforePayout);
      expect(await db.localChainTransfer.count({ where: { key: rampKeys.issue(order.id) } })).toBe(1);
      expect((await onchainChecks()).find((check) => check.check.includes(`cash:${account.wallet.id}:`)))
        .toMatchObject({ status: "ok", expected: (await cash()).toString() });
    } finally {
      vi.restoreAllMocks();
      reset();
    }
  });

  it("previews and confirms a withdrawal with the PIN", async () => {
    const { cookie, userId } = await readyCustomer("cash2@v3st.test");
    await addMoneyAndComplete(cookie, "2000000", "cash-key-wd-dep-1");

    const preview = await callAppRoute(withdrawalPreviewPOST, {
      method: "POST",
      url: `${ORIGIN}/api/v1/app/withdrawals/preview`,
      cookie,
      body: { amount_kobo: "500000" },
    });
    expect(preview.status).toBe(200);
    const p = dataOf<AppWithdrawalPreviewDto>(preview.json);
    expect(p.amount_kobo).toBe("500000");
    expect(p.fee_kobo).toBe("10000");
    expect(p.you_receive_kobo).toBe("490000");
    expect(p.to).toMatchObject({ account_ending: "6789", account_name: "ADAEZE OBI" });
    expect(p.expires_at).toBeTruthy();

    const wrong = await callAppRoute(withdrawalsPOST, {
      method: "POST",
      url: `${ORIGIN}/api/v1/app/withdrawals`,
      cookie,
      headers: { "idempotency-key": "cash-key-wd-01" },
      body: { preview_id: p.preview_id, pin: "9999" },
    });
    expect(wrong.status).toBe(422);
    expect((wrong.json as { code: string }).code).toBe("PIN_INCORRECT");
    expect(
      await db.rampOrder.count({
        where: { idempotencyKey: `withdrawal:${userId}:app-withdrawal:${userId}:cash-key-wd-01` },
      }),
    ).toBe(0);

    const confirmed = await callAppRoute(withdrawalsPOST, {
      method: "POST",
      url: `${ORIGIN}/api/v1/app/withdrawals`,
      cookie,
      headers: { "idempotency-key": "cash-key-wd-01" },
      body: { preview_id: p.preview_id, pin: "1357" },
    });
    expect(confirmed.status).toBe(201);
    const withdrawal = dataOf<AppWithdrawalDto>(confirmed.json);
    expect(withdrawal.status).toBe("processing");
    expect(withdrawal.title).toBe("Sending to your bank");
    expect(withdrawal.fee_kobo).toBe("10000");
    expect(withdrawal.you_receive_kobo).toBe("490000");
    expect(withdrawal.to.account_ending).toBe("6789");

    // Replaying the same key with a wrong PIN returns the stored withdrawal
    // without running the PIN check again.
    const replay = await callAppRoute(withdrawalsPOST, {
      method: "POST",
      url: `${ORIGIN}/api/v1/app/withdrawals`,
      cookie,
      headers: { "idempotency-key": "cash-key-wd-01" },
      body: { preview_id: p.preview_id, pin: "9999" },
    });
    expect(replay.status).toBe(200);
    expect(dataOf<AppWithdrawalDto>(replay.json).id).toBe(withdrawal.id);
    const user = await db.user.findUniqueOrThrow({ where: { id: userId } });
    expect(user.pinFailedAttempts).toBe(0);

    // The same key with a different preview is a conflict.
    const preview2 = await callAppRoute(withdrawalPreviewPOST, {
      method: "POST",
      url: `${ORIGIN}/api/v1/app/withdrawals/preview`,
      cookie,
      body: { amount_kobo: "100000" },
    });
    const reused = await callAppRoute(withdrawalsPOST, {
      method: "POST",
      url: `${ORIGIN}/api/v1/app/withdrawals`,
      cookie,
      headers: { "idempotency-key": "cash-key-wd-01" },
      body: {
        preview_id: dataOf<AppWithdrawalPreviewDto>(preview2.json).preview_id,
        pin: "1357",
      },
    });
    expect(reused.status).toBe(409);
    expect((reused.json as { code: string }).code).toBe("TRY_AGAIN");

    const fetched = await callAppRoute(withdrawalGET, {
      method: "GET",
      url: `${ORIGIN}/api/v1/app/withdrawals/${withdrawal.id}`,
      cookie,
      params: { id: withdrawal.id },
    });
    expect(dataOf<AppWithdrawalDto>(fetched.json)).toMatchObject({
      id: withdrawal.id,
      reference: withdrawal.reference,
    });
  });

  it("refuses a bank account in someone else's name and lists banks", async () => {
    const { cookie } = await readyCustomer("cash3@v3st.test");
    const banks = await callAppRoute(banksGET, {
      method: "GET",
      url: `${ORIGIN}/api/v1/app/banks`,
      cookie,
    });
    expect(banks.status).toBe(200);
    const list = dataOf<{ code: string; name: string }[]>(banks.json);
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ code: "sim-bank-a" });

    const res = await callAppRoute(bankAccountPUT, {
      method: "PUT",
      url: `${ORIGIN}/api/v1/app/bank-account`,
      cookie,
      body: { bank_code: "sim-bank-a", account_number: "0345678912", pin: "1357" },
    });
    expect(res.status).toBe(422);
    expect((res.json as { code: string }).code).toBe("NAME_MISMATCH");

    const active = await callAppRoute(bankAccountGET, {
      method: "GET",
      url: `${ORIGIN}/api/v1/app/bank-account`,
      cookie,
    });
    expect(dataOf<AppBankAccountDto>(active.json)).toMatchObject({
      bank_name: "Beta Test Bank A (simulated)",
      account_ending: "6789",
      account_name: "ADAEZE OBI",
    });
  });
});

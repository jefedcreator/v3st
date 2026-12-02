import { randomBytes, randomUUID } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { User } from "@/server/prisma";
import { db } from "@/server/db";
import { now } from "@/backend/clock";
import { policy } from "@/backend/config/policy";
import { controlsService } from "@/backend/services/controls";
import { appActivityService } from "@/backend/services/app/activity";
import { appCashService } from "@/backend/services/app/cash";
import { depositService } from "@/backend/services/deposits";
import { ledgerService } from "@/backend/services/ledger";
import { acct } from "@/backend/services/ledger/accounts";
import * as paystackConfig from "@/backend/services/ramp/paystack/config";
import { createPaystackDeposits, type PaystackDepositClient } from "@/backend/services/ramp/paystack/deposit";
import type { PaystackFxQuote } from "@/backend/services/ramp/paystack/fx";
import * as paystackVault from "@/backend/services/ramp/paystack/vault";
import { RelayerCallRejected } from "@/backend/services/wallets/managed-transfers";
import { executionAccounts } from "@/backend/services/wallets/execution-accounts";
import { ProviderError } from "@/backend/services/ramp/errors";
import { register, rampRegistry, reset } from "@/backend/services/ramp";
import { simRamp } from "@/backend/services/simulator/ramp";
import { simVenue } from "@/backend/services/simulator/venue";
import { walletService } from "@/backend/services/wallets";
import { POST as depositsPOST } from "@/app/api/v1/deposits/route";
import { GET as depositGET } from "@/app/api/v1/deposits/[id]/route";
import { env } from "@/env";
import type { AppDepositMethod } from "@/types/app";

import { callRoute } from "../helpers/http";
import { useTestDatabase } from "../helpers/db";
import {
  creditTreasury,
  makeBankAccount,
  makeStock,
  makeVerifiedUser,
  seedTreasury,
} from "../helpers/factories";
import { setNow } from "../helpers/time";
import { drainJobs } from "../helpers/worker";

useTestDatabase();

let ada: User;
let adaToken: string;

async function sessionFor(u: User): Promise<string> {
  const sessionToken = randomBytes(32).toString("base64url");
  await db.session.create({
    data: {
      sessionToken,
      userId: u.id,
      expires: new Date(now().getTime() + 86_400_000),
    },
  });
  return sessionToken;
}

beforeEach(async () => {
  setNow("2026-11-13T09:00:00Z");
  await seedTreasury("base", 1_000_000_000n);
  ada = await makeVerifiedUser("ada_tier2");
  await makeBankAccount(ada.id);
  await walletService.ensureUserWallets(ada.id);
  adaToken = await sessionFor(ada);
});

function headers(token: string, key?: string) {
  const result: Record<string, string> = {
    cookie: `sara-session=${token}`,
    origin: "http://localhost:3000",
  };
  if (key) {
    result["idempotency-key"] = key;
  }
  return result;
}

async function postDeposit(token: string, body: unknown, key: string) {
  return callRoute(depositsPOST, {
    method: "POST",
    url: "http://localhost:3000/api/v1/deposits",
    body: JSON.stringify(body),
    headers: headers(token, key),
  });
}

async function createDeposit(ngnAmount: string, extra?: { stock_id?: string }, key?: string) {
  const res = await postDeposit(adaToken, { ngn_amount: ngnAmount, ...extra }, key ?? randomUUID());
  expect([200, 201, 202]).toContain(res.status);
  return (res.json as { data: { id: string } }).data;
}

describe("deposits", () => {
  it("returns locked bank instructions for a N20,000 deposit", async () => {
    const res = await postDeposit(adaToken, { ngn_amount: "2000000" }, "key-0001");
    expect(res.status).toBe(201);
    expect(res.json).toMatchObject({
      data: {
        status: "awaiting_transfer",
        fee_ngn: "20000",
        usd_amount: "12375000",
        rate: { kobo: "4", micro_usd: "25", ngn_per_usd: "1600.00" },
        bank_details: { test_details_only: true },
      },
    });
  });

  it("returns the same order for a replayed key and 409 for a changed body", async () => {
    const first = await postDeposit(adaToken, { ngn_amount: "2000000" }, "key-replay");
    const replay = await postDeposit(adaToken, { ngn_amount: "2000000" }, "key-replay");
    expect(replay.status).toBe(200);
    expect((replay.json as { data: { id: string } }).data.id).toBe(
      (first.json as { data: { id: string } }).data.id,
    );
    const changed = await postDeposit(adaToken, { ngn_amount: "3000000" }, "key-replay");
    expect(changed.status).toBe(409);
    expect(changed.json).toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
  });

  it("answers 202 and finishes the collection in the worker when the partner is slow", async () => {
    const base = rampRegistry.get("yellowcard");
    let calls = 0;
    register({
      ...base,
      createCollection: (input: Parameters<typeof base.createCollection>[0]) => {
        calls += 1;
        if (calls === 1) throw new ProviderError("transient", "TRANSIENT");
        return base.createCollection(input);
      },
    });
    try {
      const res = await postDeposit(adaToken, { ngn_amount: "2000000" }, "key-slow");
      expect(res.status).toBe(202);
      expect((res.json as { data: { status: string } }).data.status).toBe("created");
      await drainJobs();
      const d = (res.json as { data: { id: string } }).data;
      expect((await depositService.get(ada.id, d.id)).status).toBe("awaiting_transfer");
    } finally {
      reset();
      register(base);
    }
  });

  it("credits a matching payment once across webhook, poll and retries", async () => {
    const d = await createDeposit("2000000");
    await simRamp.markCollectionPaid("yellowcard", d.id, {
      ngnAmount: 2_000_000n,
      senderName: "ADAEZE OBI",
    });
    await Promise.all(
      [depositService.progress(d.id), depositService.progress(d.id), depositService.progress(d.id)].map(
        (p) => p.catch(() => undefined),
      ),
    );
    await drainJobs();
    expect(await db.ledgerJournal.count({ where: { key: `deposit:${d.id}:received` } })).toBe(1);
    expect(await db.chainTransfer.count({ where: { key: `fund:${d.id}` } })).toBe(1);
    expect((await depositService.get(ada.id, d.id)).status).toBe("settled");
    expect(await ledgerService.balance(acct.userCash(ada.id, "base"))).toBe(12_375_000n);
  });

  it("buys the chosen stock after funding, or settles as cash when the buy reverts", async () => {
    const s = await makeStock();
    const d = await createDeposit("2000000", { stock_id: s.id });
    await simRamp.markCollectionPaid("yellowcard", d.id, {
      ngnAmount: 2_000_000n,
      senderName: "ADAEZE OBI",
    });
    await drainJobs();
    const dto = await depositService.get(ada.id, d.id);
    expect(dto.status).toBe("settled");
    expect(dto.trade?.status).toBe("filled");
  });

  it("settles as cash when the stock buy reverts", async () => {
    const s = await makeStock({ symbol: "TSTC" });
    const d = await createDeposit("2000000", { stock_id: s.id });
    await simVenue.addFault("swap", `deposit-buy:${d.id}`);
    await simRamp.markCollectionPaid("yellowcard", d.id, {
      ngnAmount: 2_000_000n,
      senderName: "ADAEZE OBI",
    });
    await drainJobs();
    const dto = await depositService.get(ada.id, d.id);
    expect(dto.status).toBe("settled");
    expect(dto.trade?.status).toBe("failed");
    expect(await ledgerService.balance(acct.userCash(ada.id, "base"))).toBe(12_375_000n);
  });

  it("refunds a third-party payment without crediting", async () => {
    const d = await createDeposit("2000000");
    await simRamp.markCollectionPaid("yellowcard", d.id, {
      ngnAmount: 2_000_000n,
      senderName: "CHINEDU EZE",
    });
    await depositService.progress(d.id);
    let dto = await depositService.get(ada.id, d.id);
    expect(dto.status).toBe("awaiting_transfer");
    expect(dto.hold_reason).toBe("name_mismatch");
    setNow("2026-11-13T09:01:00Z");
    await drainJobs();
    dto = await depositService.get(ada.id, d.id);
    expect(dto.status).toBe("refunded");
    expect(await db.ledgerJournal.count({ where: { orderId: d.id } })).toBe(0);
  });

  it("credits an underpayment inside tolerance at the partner-reported value", async () => {
    const d = await createDeposit("2000000");
    await simRamp.markCollectionPaid("yellowcard", d.id, {
      ngnAmount: 1_990_000n,
      senderName: "ADAEZE OBI",
    });
    await depositService.progress(d.id);
    const dto = await depositService.get(ada.id, d.id);
    expect(dto.status).toBe("received");
    expect(dto.received_ngn_amount).toBe("1990000");
  });

  it("refunds a payment outside tolerance", async () => {
    const d = await createDeposit("2000000");
    await simRamp.markCollectionPaid("yellowcard", d.id, {
      ngnAmount: 1_900_000n,
      senderName: "ADAEZE OBI",
    });
    await depositService.progress(d.id);
    const dto = await depositService.get(ada.id, d.id);
    expect(dto.hold_reason).toBe("amount_mismatch");
    setNow("2026-11-13T09:01:00Z");
    await drainJobs();
    expect((await depositService.get(ada.id, d.id)).status).toBe("refunded");
  });

  it("expires an unpaid deposit yet still credits a late payment", async () => {
    const d = await createDeposit("2000000");
    setNow("2026-11-13T13:01:00Z");
    await drainJobs();
    expect((await depositService.get(ada.id, d.id)).status).toBe("expired");
    await simRamp.markCollectionPaid("yellowcard", d.id, {
      ngnAmount: 2_000_000n,
      senderName: "ADAEZE OBI",
    });
    await drainJobs();
    expect((await depositService.get(ada.id, d.id)).status).toBe("settled");
  });

  it("waits in received while the treasury is short, then funds after top-up", async () => {
    const d = await createDeposit("500000000");
    await simRamp.markCollectionPaid("yellowcard", d.id, {
      ngnAmount: 500_000_000n,
      senderName: "ADAEZE OBI",
    });
    await depositService.progress(d.id);
    await expect(depositService.progress(d.id)).rejects.toMatchObject({ code: "TREASURY_SHORT" });
    let dto = await depositService.get(ada.id, d.id);
    expect(dto.status).toBe("received");
    expect(dto.hold_reason).toBe("treasury_short");
    expect(
      await db.operationalAlert.count({
        where: { kind: "treasury.short", resolvedAt: null },
      }),
    ).toBe(1);
    await creditTreasury("base", 10_000_000_000n);
    await depositService.progress(d.id).catch(() => undefined);
    await drainJobs();
    dto = await depositService.get(ada.id, d.id);
    expect(dto.status).toBe("settled");
    expect(dto.hold_reason).toBeNull();
  });

  it("refuses new deposits while paused but keeps progressing open ones", async () => {
    const d = await createDeposit("2000000");
    await controlsService.set(db, {
      scope: "deposits",
      paused: true,
      reason: "test pause",
      actorId: null,
    });
    const res = await postDeposit(adaToken, { ngn_amount: "2000000" }, "key-paused");
    expect(res.status).toBe(503);
    expect(res.json).toMatchObject({ code: "DEPOSITS_PAUSED" });
    await simRamp.markCollectionPaid("yellowcard", d.id, {
      ngnAmount: 2_000_000n,
      senderName: "ADAEZE OBI",
    });
    await drainJobs();
    expect((await depositService.get(ada.id, d.id)).status).toBe("settled");
  });

  it("hides other users' deposits", async () => {
    const d = await createDeposit("2000000");
    const other = await makeVerifiedUser("tunde_tier1");
    const otherToken = await sessionFor(other);
    const res = await callRoute(depositGET, {
      method: "GET",
      url: `http://localhost:3000/api/v1/deposits/${d.id}`,
      headers: headers(otherToken),
      params: { id: d.id },
    });
    expect(res.status).toBe(404);
  });
});

describe("Paystack test deposits", () => {
  const amountKobo = 2_000_000n;
  const recipient = "0x0000000000000000000000000000000000000001";
  const checkoutUrl = "https://checkout.paystack.com/test-session";
  const transactionId = 42;
  const feeNgn = 20_000n;
  const usdAmount = 1_320_000n;

  afterEach(() => vi.restoreAllMocks());

  async function installSyntheticPaystack() {
    const enabled = vi.spyOn(paystackConfig, "paystackCashEnabled").mockReturnValue(true);
    const expiresAt = new Date(now().getTime() + 60_000);
    const quote = vi.fn(async (chainId: number, ngnAmount: bigint): Promise<PaystackFxQuote> => ({
      ngnAmount,
      feeNgn,
      usdAmount,
      expiresAt,
      rate: { kobo: 160_000n, microUsd: 1_000_000n },
      source: { chainId, feedAddress: recipient, roundId: 3n, observedAt: now() },
    }));
    const verifyPayment = vi.fn(async (reference: string) => ({
      id: transactionId,
      domain: "test",
      currency: "NGN",
      status: "pending",
      reference,
      paid_at: now().toISOString(),
      amount: Number(amountKobo),
    }));
    const initializePayment = vi.fn(async (input: Parameters<PaystackDepositClient["initializePayment"]>[0]) => {
      const order = await db.rampOrder.findUniqueOrThrow({
        where: { provider_providerRef: { provider: "paystack", providerRef: input.reference } },
      });
      expect(order).toMatchObject({
        checkoutUrl: null, depositRecipient: recipient, expiresAt,
        quoteRoundId: "3", quoteFeedAddress: recipient,
      });
      expect(input.email).toBe(`${input.reference}@example.com`);
      expect(input.callbackUrl).toBe(new URL(`/activity/dep_${order.id}`, env.NEXT_PUBLIC_APP_URL).href);
      return { reference: input.reference, authorization_url: checkoutUrl };
    });
    const createRefund = vi.fn(async () => undefined);
    const findRefund = vi.fn(async (_input: { transactionId: bigint; reference: string; amountKobo: bigint }): Promise<{
      transaction: number; domain: string; currency: string; status: string; reference?: string; amount: number;
    } | null> => null);
    const legacy = rampRegistry.get("yellowcard");
    const provider = {
      ...legacy,
      id: "paystack" as const,
      mode: "sandbox" as const,
      settlementModel: "direct_chain" as const,
      paystackDeposits: createPaystackDeposits({ initializePayment, verifyPayment, createRefund, findRefund }, quote),
    };
    vi.spyOn(rampRegistry, "get").mockReturnValue(provider);
    vi.spyOn(rampRegistry, "forOrder").mockReturnValue(provider);
    vi.spyOn(executionAccounts, "ensure").mockResolvedValue({
      accountAddress: recipient,
      wallet: await db.wallet.findUniqueOrThrow({ where: { userId_family: { userId: ada.id, family: "evm" } } }),
      custodyProfileId: "test",
    });
    const mint = vi.spyOn(paystackVault, "issueFromVault").mockResolvedValue({ status: "confirmed", txHash: "0x01" });

    const create = (key = randomUUID(), chain: "testnet" | "basesepolia" = "testnet", payWith?: AppDepositMethod) => depositService.create(
      ada.id, { ngn_amount: amountKobo, pay_with: payWith }, key, { chain, paystackCash: true },
    );
    const payment = (reference: string, overrides = {}) => ({
      id: transactionId, domain: "test", currency: "NGN", status: "success",
      reference, paid_at: now().toISOString(), amount: Number(amountKobo), ...overrides,
    });
    return { enabled, quote, initializePayment, verifyPayment, createRefund, findRefund, mint, create, payment };
  }

  it("persists the reference and locked quote before checkout, then reuses them after opt-out", async () => {
    const synthetic = await installSyntheticPaystack();
    synthetic.initializePayment.mockRejectedValueOnce(new ProviderError("transient", "TIMEOUT"));
    const key = randomUUID();
    const first = await synthetic.create(key);
    expect(first.deposit.status).toBe("created");
    const fresh = await db.rampOrder.findUniqueOrThrow({ where: { id: first.deposit.id } });
    expect(fresh.providerRef).toBeTruthy();
    synthetic.enabled.mockReturnValue(false);

    const retry = await synthetic.create(key);
    expect(retry.created).toBe(false);
    expect(retry.deposit.id).toBe(first.deposit.id);
    expect(synthetic.initializePayment.mock.calls.map(([input]) => input.reference)).toEqual([
      fresh.providerRef, fresh.providerRef,
    ]);
    expect(synthetic.quote).toHaveBeenCalledTimes(1);
    expect(await appCashService.getDeposit(ada.id, retry.deposit.id)).toMatchObject({
      pay_to: null,
      collection_instruction: { kind: "hosted_checkout", checkout_url: checkoutUrl },
    });
    expect(synthetic.mint).not.toHaveBeenCalled();

    await expect(depositService.progress(retry.deposit.id)).resolves.toBeUndefined();
    expect(synthetic.mint).not.toHaveBeenCalled();
  });

  it("returns a quote error without creating a deposit, then starts checkout on retry", async () => {
    const synthetic = await installSyntheticPaystack();
    const key = randomUUID();
    synthetic.quote.mockRejectedValueOnce(new ProviderError("transient", "FX_STALE_OBSERVATION"));

    await expect(synthetic.create(key, "testnet", "paystack")).rejects.toMatchObject({
      statusCode: 503, code: "RAIL_UNAVAILABLE",
    });
    expect(await db.rampOrder.count({ where: { userId: ada.id } })).toBe(0);
    expect(synthetic.initializePayment).not.toHaveBeenCalled();

    const retry = await synthetic.create(key, "testnet", "paystack");
    expect(retry.deposit.collection_instruction).toEqual({ kind: "hosted_checkout", checkout_url: checkoutUrl });
  });

  it("checks deposit limits before saving and excludes unquoted legacy attempts", async () => {
    const synthetic = await installSyntheticPaystack();
    await db.user.update({ where: { id: ada.id }, data: { kycTier: 1 } });
    const legacy = await db.rampOrder.create({
      data: {
        userId: ada.id, kind: "deposit", direction: "in", provider: "paystack",
        providerMode: "sandbox", settlementModel: "direct_chain", chain: "testnet",
        ngnAmount: policy.compliance.limits.tier1.dayKobo, createdAt: now(),
        providerRef: `v3st-${randomUUID()}`, idempotencyKey: randomUUID(), requestHash: "legacy",
      },
    });

    const { deposit } = await synthetic.create(randomUUID(), "testnet", "paystack");
    expect(deposit.collection_instruction).toEqual({ kind: "hosted_checkout", checkout_url: checkoutUrl });

    await expect(depositService.create(
      ada.id,
      { ngn_amount: policy.compliance.limits.tier1.dayKobo, pay_with: "paystack" },
      randomUUID(),
      { chain: "testnet", paystackCash: true },
    )).rejects.toMatchObject({ statusCode: 409, code: "LIMIT_EXCEEDED" });
    expect(await db.rampOrder.count({ where: { userId: ada.id } })).toBe(2);

    await depositService.progress(legacy.id);
    expect(synthetic.initializePayment).toHaveBeenCalledTimes(1);
    expect(await appActivityService.get(ada.id, `dep_${legacy.id}`)).toMatchObject({
      status: "failed", title: "This is above your current limit.",
    });
  });

  it("expires a lost checkout after an accepted timeout and duplicate, then refunds any payment", async () => {
    const synthetic = await installSyntheticPaystack();
    synthetic.initializePayment
      .mockRejectedValueOnce(new ProviderError("transient", "PAYSTACK_NETWORK_ERROR"))
      .mockRejectedValueOnce(new ProviderError("duplicate", "PAYSTACK_HTTP_400"));
    const key = randomUUID();
    const { deposit } = await synthetic.create(key);
    expect(deposit.status).toBe("created");

    const retry = await synthetic.create(key);
    expect(retry.deposit).toMatchObject({ id: deposit.id, status: "expired", collection_instruction: null });
    const expired = await db.rampOrder.findUniqueOrThrow({ where: { id: deposit.id } });
    expect(expired).toMatchObject({ checkoutUrl: null, failureReason: "PAYSTACK_CHECKOUT_UNAVAILABLE" });
    expect(synthetic.initializePayment.mock.calls.map(([input]) => input.reference)).toEqual([
      expired.providerRef, expired.providerRef,
    ]);
    const receipt = await appActivityService.get(ada.id, `dep_${deposit.id}`);
    expect(receipt).toMatchObject({
      status: "cancelled", title: "Checkout unavailable. Start a new deposit.",
    });
    expect(receipt.lines.map(({ label }) => label)).not.toContain("Added to your cash");

    const replacement = await synthetic.create();
    expect(replacement.deposit).toMatchObject({ status: "awaiting_transfer" });
    expect(replacement.deposit.id).not.toBe(deposit.id);
    expect(synthetic.initializePayment.mock.calls[2]?.[0].reference).not.toBe(expired.providerRef);

    synthetic.verifyPayment.mockResolvedValueOnce(synthetic.payment(expired.providerRef!));
    await depositService.progress(expired.id);
    const refund = await db.rampOrder.findUniqueOrThrow({ where: { id: expired.id } });
    expect(refund.expiresAt!.getTime()).toBeGreaterThan(now().getTime());
    expect(refund).toMatchObject({ status: "expired", depositRefundRef: `refund-${expired.providerRef}` });
    expect(synthetic.mint).not.toHaveBeenCalled();
  });

  it("rejects unbound verification and credits once after recovering from a ledger interruption", async () => {
    const synthetic = await installSyntheticPaystack();
    const { deposit } = await synthetic.create();
    const order = await db.rampOrder.findUniqueOrThrow({ where: { id: deposit.id } });
    const reference = order.providerRef!;
    for (const overrides of [{ domain: "live" }, { reference: "other-reference" }, { currency: "USD" }]) {
      synthetic.verifyPayment.mockResolvedValueOnce(synthetic.payment(reference, overrides));
      await expect(depositService.progress(order.id)).rejects.toThrow("PAYSTACK_VERIFICATION_MISMATCH");
    }
    expect(synthetic.mint).not.toHaveBeenCalled();

    synthetic.verifyPayment.mockResolvedValueOnce(synthetic.payment(reference));
    vi.spyOn(ledgerService, "post").mockRejectedValueOnce(new Error("simulated interruption"));
    await expect(depositService.progress(order.id)).rejects.toThrow("simulated interruption");
    const received = await db.rampOrder.findUniqueOrThrow({ where: { id: order.id } });
    expect(received).toMatchObject({ status: "received", depositTransactionId: BigInt(transactionId) });
    expect(await ledgerService.balance(acct.userCash(ada.id, "testnet"))).toBe(0n);

    await depositService.progress(order.id);
    await depositService.progress(order.id);
    expect(synthetic.verifyPayment).toHaveBeenCalledTimes(4);
    expect(synthetic.mint).toHaveBeenCalledTimes(2);
    expect(synthetic.mint.mock.calls[0]).toEqual(synthetic.mint.mock.calls[1]);
    // The vault prices the net naira at the round the quote locked.
    expect(synthetic.mint).toHaveBeenCalledWith({
      chainId: 31337, orderId: order.id, to: recipient, netKobo: amountKobo - feeNgn, roundId: 3n, microUsd: usdAmount,
    });
    expect(synthetic.quote).toHaveBeenCalledWith(31337, amountKobo);
    expect(await ledgerService.balance(acct.userCash(ada.id, "testnet"))).toBe(usdAmount);
    expect(await appCashService.getDeposit(ada.id, order.id)).toMatchObject({ status: "completed", pay_to: null });
    expect((await appCashService.getDeposit(ada.id, order.id)).collection_instruction).toBeUndefined();
  });

  it("settles a Base Sepolia deposit through that network's vault and ledger", async () => {
    const synthetic = await installSyntheticPaystack();
    const { deposit } = await synthetic.create(randomUUID(), "basesepolia", "paystack");
    const order = await db.rampOrder.findUniqueOrThrow({ where: { id: deposit.id } });
    expect(order).toMatchObject({ chain: "basesepolia", provider: "paystack", depositRecipient: recipient });
    expect(synthetic.quote).toHaveBeenCalledWith(84532, amountKobo);

    synthetic.verifyPayment.mockResolvedValueOnce(synthetic.payment(order.providerRef!));
    await depositService.progress(order.id);
    expect(synthetic.mint).toHaveBeenCalledWith({
      chainId: 84532, orderId: order.id, to: recipient, netKobo: amountKobo - feeNgn, roundId: 3n, microUsd: usdAmount,
    });
    expect(await ledgerService.balance(acct.userCash(ada.id, "basesepolia"))).toBe(usdAmount);
    expect(await ledgerService.balance(acct.userCash(ada.id, "testnet"))).toBe(0n);
  });

  it("alerts and retries without crediting when the vault rejects issuance", async () => {
    const synthetic = await installSyntheticPaystack();
    const { deposit } = await synthetic.create();
    const order = await db.rampOrder.findUniqueOrThrow({ where: { id: deposit.id } });
    synthetic.verifyPayment.mockResolvedValue(synthetic.payment(order.providerRef!));
    synthetic.mint.mockRejectedValueOnce(new RelayerCallRejected("reserve too low"));

    await expect(depositService.progress(order.id)).rejects.toThrow("RELAYER_CALL_REJECTED");
    expect(await db.rampOrder.findUniqueOrThrow({ where: { id: order.id } })).toMatchObject({ status: "received" });
    expect(await db.operationalAlert.findFirst({ where: { dedupeKey: `paystack.vault_rejected:${order.id}` } })).toBeTruthy();
    expect(await ledgerService.balance(acct.userCash(ada.id, "testnet"))).toBe(0n);

    await depositService.progress(order.id);
    expect((await depositService.get(ada.id, order.id)).status).toBe("settled");
    expect(await ledgerService.balance(acct.userCash(ada.id, "testnet"))).toBe(usdAmount);
  });

  it("holds a deposit for review when a signed issuance reverts", async () => {
    const synthetic = await installSyntheticPaystack();
    const { deposit } = await synthetic.create();
    const order = await db.rampOrder.findUniqueOrThrow({ where: { id: deposit.id } });
    synthetic.verifyPayment.mockResolvedValue(synthetic.payment(order.providerRef!));
    synthetic.mint.mockResolvedValueOnce({ status: "failed", txHash: "0x02" });

    await depositService.progress(order.id);
    expect(await db.rampOrder.findUniqueOrThrow({ where: { id: order.id } })).toMatchObject({
      status: "received", holdReason: "needs_review",
    });
    await depositService.progress(order.id);
    expect(synthetic.mint).toHaveBeenCalledTimes(1);
    expect(await ledgerService.balance(acct.userCash(ada.id, "testnet"))).toBe(0n);
  });

  it.each(["late", "mismatched"] as const)("records a %s payment and waits for its bound refund", async (kind) => {
    const synthetic = await installSyntheticPaystack();
    const { deposit } = await synthetic.create();
    const order = await db.rampOrder.findUniqueOrThrow({ where: { id: deposit.id } });
    const paidAmount = kind === "mismatched" ? amountKobo + 1n : amountKobo;
    if (kind === "late") {
      setNow("2026-11-13T09:02:00Z");
      await depositService.progress(order.id);
      expect((await depositService.get(ada.id, order.id)).status).toBe("expired");
      expect((await appCashService.getDeposit(ada.id, order.id)).collection_instruction).toBeUndefined();
    }
    synthetic.verifyPayment.mockResolvedValueOnce(synthetic.payment(order.providerRef!, { amount: Number(paidAmount) }));

    await depositService.progress(order.id);
    const held = await db.rampOrder.findUniqueOrThrow({ where: { id: order.id } });
    expect(held).toMatchObject({
      status: kind === "late" ? "expired" : "awaiting_transfer",
      receivedNgn: paidAmount,
      checkoutUrl: null,
    });
    expect(held.depositRefundRef).toBeTruthy();
    expect(synthetic.createRefund).toHaveBeenCalledWith({
      transaction: String(transactionId), reference: held.depositRefundRef, amountKobo: paidAmount,
    });
    const refund = {
      transaction: transactionId, domain: "test",
      currency: "NGN", status: "processed", amount: Number(paidAmount),
    };
    synthetic.findRefund.mockResolvedValueOnce({ ...refund, transaction: transactionId + 1 });
    await expect(depositService.progress(order.id)).rejects.toThrow("PAYSTACK_REFUND_MISMATCH");
    synthetic.findRefund.mockResolvedValueOnce(refund);
    await depositService.progress(order.id);
    expect((await depositService.get(ada.id, order.id)).status).toBe("refunded");
    expect(synthetic.createRefund).toHaveBeenCalledTimes(1);
    expect(synthetic.mint).not.toHaveBeenCalled();
    expect(await ledgerService.balance(acct.userCash(ada.id, "testnet"))).toBe(0n);
  });
});

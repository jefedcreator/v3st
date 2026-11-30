import { afterEach, describe, expect, it, vi } from "vitest";

import { bankAccountService } from "@/backend/services/bank-accounts";
import { ProviderError } from "@/backend/services/ramp/errors";
import { register, rampRegistry, reset } from "@/backend/services/ramp";
import * as paystackConfig from "@/backend/services/ramp/paystack/config";
import { db } from "@/server/db";

import { useTestDatabase } from "../helpers/db";
import { makeUser, makeVerifiedUser } from "../helpers/factories";

useTestDatabase();

describe("bank accounts", () => {
  it("stores a name-matched account as the single active destination", async () => {
    const u = await makeVerifiedUser("ada_tier2");
    const first = await bankAccountService.add(u.id, {
      bank_code: "sim-bank-a",
      account_number: "0123456789",
    });
    expect(first.account_number_masked).toBe("******6789");
    expect(first.resolved_name).toBe("ADAEZE OBI");
    await bankAccountService.add(u.id, {
      bank_code: "sim-bank-b",
      account_number: "0000000000",
    });
    const active = await db.bankAccount.findMany({
      where: { userId: u.id, status: "active" },
    });
    expect(active).toHaveLength(1);
    expect(active[0]!.accountNumber).toBe("0000000000");
    expect(
      await db.bankAccount.count({ where: { userId: u.id, status: "replaced" } }),
    ).toBe(1);
    expect(await bankAccountService.getActive(u.id)).toMatchObject({
      account_number_masked: "******0000",
    });
  });

  it("rejects a third-party account and keeps the previous destination", async () => {
    const u = await makeVerifiedUser("ada_tier2");
    await bankAccountService.add(u.id, {
      bank_code: "sim-bank-a",
      account_number: "0123456789",
    });
    await expect(
      bankAccountService.add(u.id, {
        bank_code: "sim-bank-a",
        account_number: "0345678912",
      }),
    ).rejects.toMatchObject({ statusCode: 422, code: "NAME_MISMATCH" });
    const active = await db.bankAccount.findFirstOrThrow({
      where: { userId: u.id, status: "active" },
    });
    expect(active.accountNumber).toBe("0123456789");
    expect(
      await db.bankAccount.count({ where: { userId: u.id, status: "rejected" } }),
    ).toBe(1);
  });

  it("stores nothing when name resolution is unavailable", async () => {
    const u = await makeVerifiedUser("ada_tier2");
    const base = rampRegistry.get("yellowcard");
    register({
      ...base,
      resolveBankAccount: () => {
        throw new ProviderError("transient", "UNAVAILABLE");
      },
    });
    try {
      await expect(
        bankAccountService.add(u.id, {
          bank_code: "sim-bank-a",
          account_number: "0123456789",
        }),
      ).rejects.toMatchObject({ statusCode: 503, code: "RAIL_UNAVAILABLE" });
      expect(await db.bankAccount.count({ where: { userId: u.id } })).toBe(0);
    } finally {
      reset();
      register(base);
    }
  });

  it("lists supported banks", async () => {
    const u = await makeVerifiedUser("ada_tier2");
    void u;
    const banks = await bankAccountService.listBanks();
    expect(banks.length).toBeGreaterThan(0);
    expect(banks[0]).toHaveProperty("bank_code");
    expect(banks[0]).toHaveProperty("bank_name");
  });
});

describe("Paystack sandbox bank account", () => {
  const fixture = { bank_code: "057", account_number: "1000000001" };
  const bank = { bank_code: "057", bank_name: "Zenith Bank (Paystack test only)" };

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("only lists the test bank while enabled, including on a warm bank cache", async () => {
    const enabled = vi.spyOn(paystackConfig, "paystackCashEnabled").mockReturnValue(false);
    const legacyBanks = await bankAccountService.listBanks();
    expect(legacyBanks).not.toContainEqual(bank);
    enabled.mockReturnValue(true);
    expect(await bankAccountService.listBanks()).toEqual([...legacyBanks, bank]);
    enabled.mockReturnValue(false);
    expect(await bankAccountService.listBanks()).toEqual(legacyBanks);
  });

  it("resolves the exact fixture locally and replaces the active account", async () => {
    vi.spyOn(paystackConfig, "paystackCashEnabled").mockReturnValue(true);
    const user = await makeVerifiedUser("ada_tier2");
    const previous = await bankAccountService.add(user.id, {
      bank_code: "sim-bank-a",
      account_number: "0123456789",
    });
    const getProvider = vi.spyOn(rampRegistry, "get");
    const result = await bankAccountService.add(user.id, fixture);
    expect(getProvider).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      ...bank,
      account_number_masked: "******0001",
      resolved_name: "ADAEZE OBI",
    });
    expect(await bankAccountService.getActiveRow(user.id)).toMatchObject({
      accountNumber: fixture.account_number,
      provider: "paystack",
      providerMode: "sandbox",
      nameMatch: true,
    });
    expect(await db.bankAccount.findUnique({ where: { id: previous.id } })).toMatchObject({
      status: "replaced",
    });
  });

  it("offers the Paystack test bank in Base Sepolia setup, where the vault settles cash", async () => {
    vi.stubEnv("APP_CUSTOMER_CHAIN", "basesepolia");
    vi.spyOn(paystackConfig, "paystackCashEnabled").mockReturnValue(true);
    const user = await makeVerifiedUser("ada_tier2");
    expect(await bankAccountService.listBanks()).toContainEqual(bank);
    expect(bankAccountService.testAccountFor("ADAEZE OBI")).toEqual({
      bankCode: fixture.bank_code, accountNumber: fixture.account_number,
    });
    await expect(bankAccountService.add(user.id, fixture)).resolves.toMatchObject({
      ...bank, resolved_name: "ADAEZE OBI",
    });
  });

  it("rejects the disabled fixture and wrong account numbers without provider resolution", async () => {
    const enabled = vi.spyOn(paystackConfig, "paystackCashEnabled").mockReturnValue(false);
    const getProvider = vi.spyOn(rampRegistry, "get");
    const user = await makeVerifiedUser("ada_tier2");
    await expect(bankAccountService.add(user.id, fixture)).rejects.toMatchObject({
      code: "ACCOUNT_NOT_FOUND",
    });
    enabled.mockReturnValue(true);
    await expect(
      bankAccountService.add(user.id, { ...fixture, account_number: "0123456789" }),
    ).rejects.toMatchObject({ code: "ACCOUNT_NOT_FOUND" });
    expect(getProvider).not.toHaveBeenCalled();
    expect(await bankAccountService.getActiveRow(user.id)).toBeNull();
  });

  it("preserves KYC and name-match checks for the fixture", async () => {
    vi.spyOn(paystackConfig, "paystackCashEnabled").mockReturnValue(true);
    const unverified = await makeUser();
    await expect(bankAccountService.add(unverified.id, fixture)).rejects.toMatchObject({
      code: "KYC_REQUIRED",
    });
    const otherPersona = await makeVerifiedUser("tunde_tier1");
    expect(bankAccountService.testAccountFor("BABATUNDE ADEYEMI")).toEqual({
      bankCode: "sim-bank-a", accountNumber: "0234567891",
    });
    await expect(bankAccountService.add(otherPersona.id, fixture)).rejects.toMatchObject({
      code: "NAME_MISMATCH",
    });
    expect(await bankAccountService.getActiveRow(otherPersona.id)).toBeNull();
    expect(await db.bankAccount.findFirst({ where: { userId: otherPersona.id } })).toMatchObject({
      status: "rejected",
      nameMatch: false,
    });
  });
});

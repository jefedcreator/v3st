import type { BankAccount } from "@/server/prisma";
import { db, lockRows, withTx } from "@/server/db";
import { now } from "@/backend/clock";
import { nameMatches } from "@/backend/services/compliance/name-match";
import { BETA_PERSONAS } from "@/backend/services/kyc/personas";
import { ProviderError } from "@/backend/services/ramp/errors";
import { rampRegistry } from "@/backend/services/ramp";
import { paystackCashEnabled } from "@/backend/services/ramp/paystack/config";
import { isPaystackTestBank, PAYSTACK_TEST_ACCOUNT } from "@/backend/services/ramp/paystack/payout";
import { SIM_BANK_ACCOUNTS, SIM_BANKS } from "@/backend/services/simulator/ramp";
import type { BankAccountDto, BankDto } from "@/types/dto";
import {
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from "@/utils/exceptions";

const BANK_CACHE_MS = 10 * 60 * 1_000;
let bankCache: { at: number; banks: BankDto[] } | null = null;

const PAYSTACK_TEST_BANK: BankDto = {
  bank_code: PAYSTACK_TEST_ACCOUNT.bankCode,
  bank_name: "Zenith Bank (Paystack test only)",
};
const paystackTestAccountName = BETA_PERSONAS.find((persona) => persona.id === "ada_tier2")?.name;

export function maskAccountNumber(accountNumber: string): string {
  return `******${accountNumber.slice(-4)}`;
}

function toDto(row: BankAccount): BankAccountDto {
  return {
    id: row.id,
    bank_code: row.bankCode,
    bank_name: row.bankName,
    account_number_masked: maskAccountNumber(row.accountNumber),
    resolved_name: row.resolvedName,
    created_at: row.createdAt.toISOString(),
  };
}

class BankAccountService {
  async listBanks(): Promise<BankDto[]> {
    const banks = await this.listProviderBanks();
    if (!paystackCashEnabled()) return banks;
    return [
      ...banks.filter((bank) => bank.bank_code !== PAYSTACK_TEST_BANK.bank_code),
      PAYSTACK_TEST_BANK,
    ];
  }

  testAccountFor(verifiedName: string): { bankCode: string; accountNumber: string } | null {
    if (paystackCashEnabled() && paystackTestAccountName && nameMatches(verifiedName, paystackTestAccountName)) {
      return PAYSTACK_TEST_ACCOUNT;
    }
    if (rampRegistry.get("yellowcard").mode !== "simulated") return null;

    const [bank] = SIM_BANKS;
    const account = SIM_BANK_ACCOUNTS.find(({ accountName }) => nameMatches(verifiedName, accountName));
    if (!bank || !account) return null;
    return { bankCode: bank.code, accountNumber: account.accountNumber };
  }

  private async listProviderBanks(): Promise<BankDto[]> {
    const at = now().getTime();
    if (bankCache && at - bankCache.at < BANK_CACHE_MS) {
      return bankCache.banks;
    }
    const banks = (await rampRegistry.get("yellowcard").listBanks()).map((b) => ({
      bank_code: b.code,
      bank_name: b.name,
    }));
    bankCache = { at, banks };
    return banks;
  }

  async add(
    userId: string,
    input: { bank_code: string; account_number: string },
  ): Promise<BankAccountDto> {
    const { bank_code, account_number } = input;
    const isTestAccount = isPaystackTestBank(bank_code, account_number);
    const usePaystack = bank_code === PAYSTACK_TEST_BANK.bank_code && paystackCashEnabled();
    if (isTestAccount || usePaystack) {
      if (!usePaystack || !isTestAccount || !paystackTestAccountName) {
        throw new NotFoundException("Bank account not found", "ACCOUNT_NOT_FOUND");
      }
      return this.save(userId, input, {
        bankName: PAYSTACK_TEST_BANK.bank_name,
        resolvedName: paystackTestAccountName,
        provider: "paystack",
        providerMode: "sandbox",
      });
    }
    const provider = rampRegistry.get("yellowcard");
    let resolvedName: string;
    try {
      resolvedName = await provider.resolveBankAccount(input.bank_code, input.account_number);
    } catch (error) {
      if (error instanceof ProviderError && error.kind === "rejected") {
        throw new NotFoundException("Bank account not found", "ACCOUNT_NOT_FOUND");
      }
      throw new ServiceUnavailableException(
        "Bank name resolution is unavailable",
        "RAIL_UNAVAILABLE",
      );
    }
    const banks = await this.listProviderBanks();
    const bank = banks.find((b) => b.bank_code === input.bank_code);
    if (!bank) {
      throw new UnprocessableEntityException("Unknown bank code", "VALIDATION_FAILED");
    }
    return this.save(userId, input, {
      bankName: bank.bank_name,
      resolvedName,
      provider: provider.id,
      providerMode: provider.mode,
    });
  }

  private async save(
    userId: string,
    input: { bank_code: string; account_number: string },
    resolution: Pick<BankAccount, "bankName" | "resolvedName" | "provider" | "providerMode">,
  ): Promise<BankAccountDto> {
    const account = {
      ...resolution,
      userId,
      bankCode: input.bank_code,
      accountNumber: input.account_number,
    };
    const result = await withTx(async (tx) => {
      await lockRows(tx, "users", [userId]);
      const user = await tx.user.findUniqueOrThrow({ where: { id: userId } });
      if (!user.verifiedName) {
        throw new ForbiddenException("KYC verification required", "KYC_REQUIRED");
      }
      const match = nameMatches(user.verifiedName, resolution.resolvedName);
      if (!match) {
        const row = await tx.bankAccount.create({
          data: {
            ...account,
            nameMatch: false,
            status: "rejected",
          },
        });
        return { row, match };
      }
      await tx.bankAccount.updateMany({
        where: { userId, status: "active" },
        data: { status: "replaced" },
      });
      const row = await tx.bankAccount.create({
        data: {
          ...account,
          nameMatch: true,
          status: "active",
        },
      });
      return { row, match };
    });
    if (!result.match) {
      throw new UnprocessableEntityException(
        "Account name does not match the verified name",
        "NAME_MISMATCH",
      );
    }
    return toDto(result.row);
  }

  async getActiveRow(userId: string): Promise<BankAccount | null> {
    return db.bankAccount.findFirst({ where: { userId, status: "active" } });
  }

  async getActive(userId: string): Promise<BankAccountDto | null> {
    const row = await this.getActiveRow(userId);
    return row ? toDto(row) : null;
  }

  async list(userId: string): Promise<BankAccountDto[]> {
    const rows = await db.bankAccount.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
    });
    return rows.map(toDto);
  }
}

export const bankAccountService = new BankAccountService();

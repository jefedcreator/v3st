import { env } from "@/env";

import { ProviderError } from "../errors";
import { createPaystackClient } from "./client";

type Client = Pick<ReturnType<typeof createPaystackClient>,
  "createRecipient" | "initiateTransfer" | "verifyTransfer"
>;

export const PAYSTACK_TEST_ACCOUNT = {
  bankCode: "057",
  accountNumber: "1000000001",
} as const;

export function isPaystackTestBank(bankCode: string | null, accountNumber: string | null): boolean {
  return bankCode === PAYSTACK_TEST_ACCOUNT.bankCode &&
    accountNumber === PAYSTACK_TEST_ACCOUNT.accountNumber;
}

type Transfer = { reference: string; recipient: string; amountKobo: bigint };

export function createPaystackPayout(client: Client) {
  return {
    async createRecipient(bankCode: string, accountNumber: string): Promise<string> {
      if (!isPaystackTestBank(bankCode, accountNumber)) {
        throw new ProviderError("rejected", "PAYSTACK_TEST_BANK_REQUIRED");
      }
      const recipient = await client.createRecipient({
        bankCode, accountNumber, name: "Synthetic Recipient",
      });
      if (recipient.domain !== "test" || recipient.currency !== "NGN" || !recipient.recipient_code) {
        throw new ProviderError("transient", "PAYSTACK_RECIPIENT_MISMATCH");
      }
      return recipient.recipient_code;
    },

    async reconcile(input: Transfer, allowInitiation: boolean) {
      let transfer;
      try {
        transfer = await client.verifyTransfer(input.reference);
      } catch (error) {
        if (!(error instanceof ProviderError) || error.kind !== "not_found") throw error;
        if (allowInitiation) {
          try {
            await client.initiateTransfer(input);
          } catch (initiationError) {
            if (!(initiationError instanceof ProviderError)) throw initiationError;
            // A rejected request is an operational hold. It proves nothing
            // about a previous attempt using this same reference.
            if (initiationError.kind === "rejected") return { state: "initiation_rejected" } as const;
            if (initiationError.kind !== "duplicate") throw initiationError;
          }
        }
        return { state: "pending" } as const;
      }
      if (
        transfer.domain !== "test" || transfer.currency !== "NGN" ||
        transfer.reference !== input.reference || BigInt(transfer.amount) !== input.amountKobo ||
        transfer.recipient.domain !== "test" || transfer.recipient.currency !== "NGN" ||
        transfer.recipient.recipient_code !== input.recipient
      ) {
        throw new ProviderError("transient", "PAYSTACK_TRANSFER_MISMATCH");
      }
      switch (transfer.status) {
        case "success":
          return { state: "success", bankReference: transfer.transfer_code } as const;
        case "failed":
        case "abandoned":
        case "blocked":
        case "rejected":
          return { state: "failed" } as const;
        case "reversed":
          return { state: "reversed" } as const;
        default:
          return { state: "pending" } as const;
      }
    },
  };
}

export const paystackPayout = {
  forSandbox() {
    if (!env.PAYSTACK_SECRET_KEY) {
      throw new ProviderError("transient", "PAYSTACK_SANDBOX_UNAVAILABLE");
    }
    return createPaystackPayout(createPaystackClient({ apiKey: env.PAYSTACK_SECRET_KEY }));
  },
};

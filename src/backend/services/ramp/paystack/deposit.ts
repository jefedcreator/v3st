import { env } from "@/env";
import { ServiceUnavailableException } from "@/utils/exceptions";
import { paystackCheckoutHref } from "@/utils/paystack-checkout";

import { ProviderError } from "../errors";
import { createPaystackClient } from "./client";
import { PAYSTACK_FX_MAX_AGE_SECONDS } from "./config";
import { quoteAnvilPaystackPayIn, type PaystackFxQuote } from "./fx";

export const PAYSTACK_CHECKOUT_UNAVAILABLE = "PAYSTACK_CHECKOUT_UNAVAILABLE";

export type HostedCheckout = { kind: "hosted_checkout"; checkout_url: string };

type RefundLookup = { transactionId: bigint; reference: string; amountKobo: bigint };

type MoneyResult = {
  domain: string;
  currency: string;
  amount: number;
  reference: string;
  status: string;
};

export type PaystackDepositClient = {
  initializePayment(input: { email: string; reference: string; amountKobo: bigint; callbackUrl: string }): Promise<{
    authorization_url: string;
    reference: string;
  }>;
  verifyPayment(reference: string): Promise<MoneyResult & { paid_at?: string | null; id?: number }>;
  createRefund(input: { transaction: string; reference: string; amountKobo: bigint }): Promise<unknown>;
  findRefund(input: RefundLookup): Promise<(Omit<MoneyResult, "reference"> & { reference?: string; transaction: number }) | null>;
};

export function hostedCheckout(url: string | null): HostedCheckout | null {
  const href = paystackCheckoutHref(url);
  return href ? { kind: "hosted_checkout", checkout_url: href } : null;
}

function assertMatches(result: MoneyResult, reference: string): void {
  if (result.domain !== "test" || result.currency !== "NGN" || result.reference !== reference ||
      !Number.isSafeInteger(result.amount) || result.amount <= 0) {
    throw new ProviderError("transient", "PAYSTACK_VERIFICATION_MISMATCH");
  }
}

export function createPaystackDeposits(
  client: PaystackDepositClient,
  quote: (amountKobo: bigint) => Promise<PaystackFxQuote>,
) {
  return {
    quote,

    async initialize(reference: string, amountKobo: bigint, callbackUrl: string): Promise<HostedCheckout> {
      const result = await client.initializePayment({
        email: `${reference}@example.com`,
        reference,
        amountKobo,
        callbackUrl,
      });
      const instruction = hostedCheckout(result.authorization_url);
      if (!instruction || result.reference !== reference) {
        throw new ProviderError("transient", "PAYSTACK_CHECKOUT_MISMATCH");
      }
      return instruction;
    },

    async verify(reference: string) {
      try {
        const result = await client.verifyPayment(reference);
        assertMatches(result, reference);
        if (result.status !== "success") return null;
        const paidAt = new Date(result.paid_at ?? "");
        if (!Number.isFinite(paidAt.getTime()) || result.id === undefined ||
          !Number.isSafeInteger(result.id) || result.id <= 0) {
          throw new ProviderError("transient", "PAYSTACK_PAYMENT_DETAILS_MISSING");
        }
        return { amountKobo: BigInt(result.amount), paidAt, transactionId: result.id };
      } catch (error) {
        if (error instanceof ProviderError && error.kind === "not_found") return null;
        throw error;
      }
    },

    async refund(input: RefundLookup): Promise<boolean> {
      const refund = await client.findRefund(input);
      if (!refund) {
        await client.createRefund({
          transaction: input.transactionId.toString(), reference: input.reference, amountKobo: input.amountKobo,
        });
        return false;
      }
      if (refund.domain !== "test" || refund.currency !== "NGN" ||
          (refund.reference !== undefined && refund.reference.toLowerCase() !== input.reference.toLowerCase()) ||
          !Number.isSafeInteger(refund.transaction) || !Number.isSafeInteger(refund.amount) ||
          BigInt(refund.transaction) !== input.transactionId || BigInt(refund.amount) !== input.amountKobo) {
        throw new ProviderError("transient", "PAYSTACK_REFUND_MISMATCH");
      }
      return refund.status === "processed";
    },
  };
}

export type PaystackDeposits = ReturnType<typeof createPaystackDeposits>;

export function configuredPaystackDeposits(): PaystackDeposits {
  if (!env.PAYSTACK_SECRET_KEY) {
    throw new ServiceUnavailableException("The payment sandbox is unavailable.", "RAIL_UNAVAILABLE");
  }
  return createPaystackDeposits(
    createPaystackClient({ apiKey: env.PAYSTACK_SECRET_KEY }),
    (amountKobo) => quoteAnvilPaystackPayIn(amountKobo, PAYSTACK_FX_MAX_AGE_SECONDS),
  );
}

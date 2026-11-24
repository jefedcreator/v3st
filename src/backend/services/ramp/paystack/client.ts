import { z } from "zod";

import { assertPaystackTestKey, PAYSTACK_API_ORIGIN } from "@/backend/integrations/beta-policy";

import { ProviderError, type ProviderErrorKind } from "../errors";

const nonempty = z.string().min(1);
const positiveInteger = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const testResult = z.object({
  domain: z.literal("test"),
  currency: z.literal("NGN"),
});
const moneyResult = testResult.extend({
  amount: positiveInteger,
  status: nonempty,
  reference: nonempty,
});
const verifiedPayment = moneyResult.extend({
  id: positiveInteger.optional(),
  paid_at: z.string().datetime({ offset: true }).nullish(),
});
const initializedPayment = z.object({
  authorization_url: z.string().url().refine((value) => {
    const url = new URL(value);
    return url.protocol === "https:" && url.origin === "https://checkout.paystack.com"
      && !url.username && !url.password;
  }),
  access_code: nonempty,
  reference: nonempty,
  domain: z.literal("test").optional(),
});
const refund = moneyResult.extend({
  id: positiveInteger,
  transaction: testResult.extend({ id: positiveInteger, reference: nonempty }),
});
const refundLookup = moneyResult.extend({
  reference: nonempty.optional(),
  id: positiveInteger,
  transaction: positiveInteger,
});
const successEnvelope = z.object({ status: z.literal(true), data: z.unknown() });
const errorEnvelope = z.object({
  status: z.literal(false),
  code: z.unknown(),
  message: z.unknown(),
});

const recipient = testResult.extend({ recipient_code: nonempty });
const transfer = moneyResult.extend({ transfer_code: nonempty });
const verifiedTransfer = transfer.extend({ recipient });

export class PaystackHttpError extends ProviderError {
  constructor(
    readonly status: number,
    readonly providerCode?: string,
    classifiedKind?: "duplicate" | "not_found",
  ) {
    const kind: ProviderErrorKind = classifiedKind ?? (
      status === 409 ? "duplicate"
      : status === 404 ? "not_found"
      : status === 408 || status === 429 || status >= 500 || status < 400 ? "transient"
      : "rejected");
    super(kind, `PAYSTACK_HTTP_${status}`);
    this.name = "PaystackHttpError";
    Object.setPrototypeOf(this, PaystackHttpError.prototype);
  }
}

function serializeKobo(amount: bigint): number {
  if (amount <= 0n || amount > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError("Paystack amount must be a positive safe integer in kobo");
  }
  return Number(amount);
}

function referenceSegment(reference: string): string {
  if (!reference || reference === "." || reference === "..") {
    throw new RangeError("Invalid Paystack reference");
  }
  return encodeURIComponent(reference);
}

export function createPaystackClient({ apiKey, fetch: fetchFn = globalThis.fetch }: {
  apiKey: string;
  fetch?: typeof fetch;
}) {
  assertPaystackTestKey(apiKey);

  async function request<T>(
    path: string,
    schema: z.ZodType<T>,
    body?: object,
  ): Promise<T> {
    const options: RequestInit = {
      method: body === undefined ? "GET" : "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
    };
    if (body !== undefined) options.body = JSON.stringify(body);

    let response: Response;
    try {
      response = await fetchFn(`${PAYSTACK_API_ORIGIN}${path}`, options);
    } catch {
      throw new ProviderError("transient", "PAYSTACK_NETWORK_ERROR");
    }
    const payload: unknown = await response.json().catch(() => undefined);
    const failure = errorEnvelope.safeParse(payload);
    if (!response.ok || failure.success) {
      const code = failure.success ? failure.data.code : undefined;
      const providerCode = typeof code === "string" && /^[a-z0-9_]{1,80}$/i.test(code)
        ? code
        : undefined;
      const rawMessage = failure.success ? failure.data.message : undefined;
      const message = typeof rawMessage === "string" ? rawMessage.trim().toLowerCase() : undefined;
      const duplicateReference =
        providerCode?.toLowerCase() === "duplicate_transaction_reference"
        || providerCode?.toLowerCase() === "duplicate_reference"
        || message === "duplicate transaction reference"
        || (path === "/transfer" && message === "please provide a unique reference. reference already exists on a transfer");
      const missingReference = response.status === 400 && (
        (path.startsWith("/transfer/verify/") && message === "transfer not found") ||
        (path.startsWith("/transaction/verify/") &&
          (message === "transaction reference not found" || message === "transaction not found"))
      );
      const kind = duplicateReference ? "duplicate" : missingReference ? "not_found" : undefined;
      throw new PaystackHttpError(response.status, providerCode, kind);
    }

    const envelope = successEnvelope.safeParse(payload);
    if (!envelope.success) throw new ProviderError("transient", "PAYSTACK_INVALID_RESPONSE");

    const data = schema.safeParse(envelope.data.data);
    if (!data.success) throw new ProviderError("transient", "PAYSTACK_INVALID_RESPONSE");
    return data.data;
  }

  return {
    async initializePayment(input: {
      email: string;
      reference: string;
      amountKobo: bigint;
      callbackUrl?: string;
    }) {
      const body: {
        email: string;
        reference: string;
        amount: number;
        currency: "NGN";
        callback_url?: string;
      } = {
        email: input.email,
        reference: input.reference,
        amount: serializeKobo(input.amountKobo),
        currency: "NGN",
      };
      if (input.callbackUrl !== undefined) body.callback_url = input.callbackUrl;
      return request("/transaction/initialize", initializedPayment, body);
    },

    verifyPayment(reference: string) {
      return request(`/transaction/verify/${referenceSegment(reference)}`, verifiedPayment);
    },

    async createRefund(input: { transaction: string; reference: string; amountKobo: bigint }) {
      return request("/refund", refund, {
        transaction: input.transaction,
        reference: input.reference,
        amount: serializeKobo(input.amountKobo),
        currency: "NGN",
      });
    },

    async findRefund({ reference, transactionId, amountKobo }: { reference: string; transactionId: bigint; amountKobo: bigint }) {
      if (!/^[A-Za-z0-9_-]{8,64}$/.test(reference)) {
        throw new RangeError("Invalid Paystack refund reference");
      }
      const query = new URLSearchParams({ reference, transaction: transactionId.toString(), currency: "NGN" });
      const refunds = await request(`/refund?${query}`, refundLookup.array());
      const [result] = refunds;
      if (!result) return null;
      if (refunds.length !== 1 ||
          (result.reference !== undefined && result.reference.toLowerCase() !== reference.toLowerCase()) ||
          BigInt(result.transaction) !== transactionId || BigInt(result.amount) !== amountKobo) {
        throw new ProviderError("transient", "PAYSTACK_REFUND_LOOKUP_MISMATCH");
      }
      return result;
    },

    createRecipient(input: { name: string; accountNumber: string; bankCode: string }) {
      return request("/transferrecipient", recipient, {
        type: "nuban",
        name: input.name,
        account_number: input.accountNumber,
        bank_code: input.bankCode,
        currency: "NGN",
      });
    },

    async initiateTransfer(input: { recipient: string; reference: string; amountKobo: bigint }) {
      return request("/transfer", transfer, {
        source: "balance",
        recipient: input.recipient,
        reference: input.reference,
        amount: serializeKobo(input.amountKobo),
        currency: "NGN",
      });
    },

    verifyTransfer(reference: string) {
      return request(`/transfer/verify/${referenceSegment(reference)}`, verifiedTransfer);
    },
  };
}

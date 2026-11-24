import { describe, expect, it, vi } from "vitest";

import { createPaystackClient, PaystackHttpError } from "@/backend/services/ramp/paystack/client";

const apiKey = "sk_test_SYNTHETIC_FIXTURE";
const reference = "synthetic-order-001";
const payment = { reference, domain: "test", status: "success", currency: "NGN", amount: 150_000 };
const recipient = { domain: "test", recipient_code: "RCP_fixture", currency: "NGN" };
const transfer = { ...payment, transfer_code: "TRF_fixture" };

function fixture(data: unknown) {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
    Response.json({ status: true, data }),
  );
  return { fetch, client: createPaystackClient({ apiKey, fetch }) };
}

describe("Paystack sandbox client", () => {
  it("rejects a live key before fetch", () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    expect(() => createPaystackClient({ apiKey: "sk_live_SYNTHETIC_FIXTURE", fetch }))
      .toThrow("test key");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("pins the origin and disables redirects", async () => {
    const { client, fetch } = fixture(payment);
    await expect(client.verifyPayment(reference)).resolves.toEqual(payment);
    const [url, options] = fetch.mock.calls[0]!;
    expect(url).toBe(`https://api.paystack.co/transaction/verify/${reference}`);
    expect(options).toMatchObject({ method: "GET", redirect: "error" });
    expect(new Headers(options?.headers).get("Authorization")).toBe(`Bearer ${apiKey}`);
  });

  it("rejects malformed responses", async () => {
    const { client } = fixture({ ...payment, amount: "150000" });
    await expect(client.verifyPayment(reference)).rejects.toMatchObject({
      kind: "transient", code: "PAYSTACK_INVALID_RESPONSE",
    });
  });

  it("rejects verified payments and transfers from the live domain", async () => {
    const { client } = fixture({ ...transfer, domain: "live", recipient });
    await expect(client.verifyPayment(reference)).rejects.toMatchObject({
      code: "PAYSTACK_INVALID_RESPONSE",
    });
    await expect(client.verifyTransfer(reference)).rejects.toMatchObject({
      code: "PAYSTACK_INVALID_RESPONSE",
    });
  });

  it("initializes hosted checkout in integer kobo", async () => {
    const checkout = {
      authorization_url: "https://checkout.paystack.com/synthetic",
      access_code: "synthetic",
      reference,
    };
    const { client, fetch } = fixture(checkout);
    await expect(client.initializePayment({
      email: "fixture@example.test", reference, amountKobo: 150_000n,
    })).resolves.toEqual(checkout);
    expect(fetch).toHaveBeenCalledWith(
      "https://api.paystack.co/transaction/initialize",
      expect.objectContaining({ method: "POST", body: JSON.stringify({
        email: "fixture@example.test", reference, amount: 150_000, currency: "NGN",
      }) }),
    );
  });

  it.each([
    "https://checkout.paystack.com.example.test",
    "blob:https://checkout.paystack.com/synthetic",
  ])("rejects invalid checkout URL %s", async (authorization_url) => {
    const { client } = fixture({ authorization_url, access_code: "synthetic", reference });
    await expect(client.initializePayment({
      email: "fixture@example.test", reference, amountKobo: 150_000n,
    })).rejects.toMatchObject({ code: "PAYSTACK_INVALID_RESPONSE" });
  });

  it("preserves the queued refund outcome", async () => {
    const refund = {
      ...payment, status: "pending", id: 2,
      transaction: { domain: "test", currency: "NGN", id: 1, reference },
    };
    const { client, fetch } = fixture(refund);
    await expect(client.createRefund({
      transaction: reference, reference, amountKobo: 150_000n,
    })).resolves.toEqual(refund);
    expect(fetch).toHaveBeenCalledWith(
      "https://api.paystack.co/refund",
      expect.objectContaining({ method: "POST", body: JSON.stringify({
        transaction: reference, reference, amount: 150_000, currency: "NGN",
      }) }),
    );
  });

  it("maps a message-only refund conflict to a duplicate", async () => {
    const { client, fetch } = fixture(null);
    fetch.mockResolvedValueOnce(Response.json({
      status: false,
      message: `A refund with reference ${reference} already exists`,
    }, { status: 409 }));

    await expect(client.createRefund({
      transaction: "synthetic-payment", reference, amountKobo: 150_000n,
    })).rejects.toMatchObject({
      status: 409, kind: "duplicate", code: "PAYSTACK_HTTP_409", providerCode: undefined,
    });
  });

  const lookup = { reference, transactionId: 1n, amountKobo: 150_000n };
  const listedRefund = { domain: "test", currency: "NGN", amount: 150_000, status: "processed", id: 2, transaction: 1 };

  it("binds a filtered refund response even when it omits the reference", async () => {
    const { client, fetch } = fixture([listedRefund]);

    await expect(client.findRefund(lookup)).resolves.toEqual(listedRefund);
    expect(fetch).toHaveBeenCalledWith(
      `https://api.paystack.co/refund?reference=${reference}&transaction=1&currency=NGN`,
      expect.objectContaining({ method: "GET", redirect: "error" }),
    );
  });

  it("returns null for an empty refund lookup", async () => {
    const { client } = fixture([]);
    await expect(client.findRefund(lookup)).resolves.toBeNull();
  });

  it.each([{ domain: "live" }, { currency: "USD" }])("rejects refund lookup results outside the test boundary", async (change) => {
    const { client } = fixture([{ ...listedRefund, ...change }]);
    await expect(client.findRefund(lookup)).rejects.toMatchObject({ code: "PAYSTACK_INVALID_RESPONSE" });
  });

  it.each([
    [{ ...listedRefund, reference: "different-refund" }],
    [{ ...listedRefund, transaction: 2 }],
    [{ ...listedRefund, amount: 150_001 }],
    [listedRefund, { ...listedRefund, id: 3 }],
  ].map((results) => ({ results })))("rejects ambiguous or mismatched refund lookup results", async ({ results }) => {
    const { client } = fixture(results);
    await expect(client.findRefund(lookup)).rejects.toMatchObject({ code: "PAYSTACK_REFUND_LOOKUP_MISMATCH" });
  });

  it("retains the payment ID and timestamp for reconciliation", async () => {
    const verified = { ...payment, id: 1, paid_at: "2026-11-24T09:00:00.000Z" };
    const { client } = fixture(verified);
    await expect(client.verifyPayment(reference)).resolves.toEqual(verified);
  });

  it("creates a recipient and validates the separate initiation and verification shapes", async () => {
    const { client, fetch } = fixture(recipient);
    fetch.mockResolvedValueOnce(Response.json({ status: true, data: recipient }));
    fetch.mockResolvedValueOnce(Response.json({ status: true, data: { ...transfer, recipient: 1 } }));
    fetch.mockResolvedValueOnce(Response.json({ status: true, data: { ...transfer, recipient } }));

    await expect(client.createRecipient({
      name: "Synthetic Recipient", accountNumber: "0123456789", bankCode: "033",
    })).resolves.toEqual(recipient);
    await expect(client.initiateTransfer({
      recipient: recipient.recipient_code, reference, amountKobo: 150_000n,
    })).resolves.toEqual(transfer);
    await expect(client.verifyTransfer(reference)).resolves.toEqual({ ...transfer, recipient });
    expect(fetch.mock.calls.map(([url, options]) => [url, options?.method])).toEqual([
      ["https://api.paystack.co/transferrecipient", "POST"],
      ["https://api.paystack.co/transfer", "POST"],
      [`https://api.paystack.co/transfer/verify/${reference}`, "GET"],
    ]);
  });

  it("treats an interrupted request as ambiguous", async () => {
    const { client, fetch } = fixture(null);
    fetch.mockRejectedValueOnce(new TypeError("Synthetic connection interruption"));
    await expect(client.verifyPayment(reference)).rejects.toMatchObject({
      kind: "transient", code: "PAYSTACK_NETWORK_ERROR",
    });
  });

  it.each([0n, -1n, BigInt(Number.MAX_SAFE_INTEGER) + 1n])(
    "rejects invalid kobo amounts before fetch (%s)",
    async (amountKobo) => {
      const { client, fetch } = fixture(null);
      await expect(client.initializePayment({ email: "fixture@example.test", reference, amountKobo }))
        .rejects.toThrow(RangeError);
      await expect(client.createRefund({ transaction: reference, reference, amountKobo }))
        .rejects.toThrow(RangeError);
      await expect(client.initiateTransfer({ recipient: "RCP_fixture", reference, amountKobo }))
        .rejects.toThrow(RangeError);
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it.each([200, 400, 422, 503])("uses a duplicate reference code with HTTP %i", async (status) => {
    const { client, fetch } = fixture(null);
    fetch.mockResolvedValueOnce(Response.json({
      status: false, code: "duplicate_transaction_reference", message: "Synthetic provider message",
    }, { status }));
    await expect(client.verifyPayment(reference)).rejects.toMatchObject({
      kind: "duplicate", status, providerCode: "duplicate_transaction_reference",
      code: `PAYSTACK_HTTP_${status}`,
    });
  });

  it("recognizes the documented message when Paystack omits a machine code", async () => {
    const { client, fetch } = fixture(null);
    fetch.mockResolvedValueOnce(Response.json({
      status: false, message: "Duplicate Transaction Reference",
    }, { status: 400 }));
    await expect(client.initializePayment({
      email: "fixture@example.test", reference, amountKobo: 150_000n,
    })).rejects.toMatchObject({ kind: "duplicate", status: 400, providerCode: undefined });
  });

  it("recognizes the documented duplicate transfer message", async () => {
    const { client, fetch } = fixture(null);
    fetch.mockResolvedValueOnce(Response.json({
      status: false, message: "Please provide a unique reference. Reference already exists on a transfer",
    }, { status: 400 }));

    await expect(client.initiateTransfer({
      recipient: recipient.recipient_code, reference, amountKobo: 150_000n,
    })).rejects.toMatchObject({ kind: "duplicate", status: 400 });
  });

  it("recognizes missing references on verification even with a bad-request status", async () => {
    const { client, fetch } = fixture(null);
    fetch.mockResolvedValueOnce(Response.json({
      status: false, message: "Transaction reference not found",
    }, { status: 400 }));
    fetch.mockResolvedValueOnce(Response.json({
      status: false, message: "Transfer not found",
    }, { status: 400 }));

    await expect(client.verifyPayment(reference)).rejects.toMatchObject({ kind: "not_found", status: 400 });
    await expect(client.verifyTransfer(reference)).rejects.toMatchObject({ kind: "not_found", status: 400 });
  });

  it("preserves other machine codes separately from the HTTP code", async () => {
    const { client, fetch } = fixture(null);
    fetch.mockResolvedValueOnce(Response.json({
      status: false, code: "validation_error", message: "Synthetic provider message",
    }, { status: 400 }));
    await expect(client.verifyPayment(reference)).rejects.toMatchObject({
      kind: "rejected", status: 400, code: "PAYSTACK_HTTP_400",
      providerCode: "validation_error", message: "PAYSTACK_HTTP_400",
    });
  });

  it.each([[404, "not_found"], [429, "transient"], [503, "transient"]] as const)(
    "preserves HTTP status %i as a typed %s error",
    async (status, kind) => {
      const { client, fetch } = fixture(null);
      fetch.mockResolvedValue(new Response(null, { status }));
      const result = client.verifyPayment(reference);
      await expect(result).rejects.toBeInstanceOf(PaystackHttpError);
      await expect(result).rejects.toMatchObject({ status, kind });
    },
  );
});

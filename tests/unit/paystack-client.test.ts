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
    expect(fetch).toHaveBeenCalledWith(
      `https://api.paystack.co/transaction/verify/${reference}`,
      expect.objectContaining({
        method: "GET",
        redirect: "error",
        headers: expect.objectContaining({ Authorization: `Bearer ${apiKey}` }),
      }),
    );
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

    fetch.mockResolvedValueOnce(Response.json({
      status: true, data: { ...checkout, authorization_url: "https://checkout.paystack.com.example.test" },
    }));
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

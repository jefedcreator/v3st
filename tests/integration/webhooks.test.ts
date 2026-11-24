import { createHmac } from "node:crypto";

import { beforeEach, expect, it, vi } from "vitest";

import { POST as paystackPOST } from "@/app/api/v1/webhooks/paystack/route";
import { POST } from "@/app/api/v1/webhooks/yellowcard/route";
import { now } from "@/backend/clock";
import { jobService } from "@/backend/services/jobs";
import { PermanentJobError } from "@/backend/services/jobs/types";
import { pollOpenWork } from "@/backend/services/orders/poller";
import { register, reset } from "@/backend/services/ramp";
import { YellowCardProvider } from "@/backend/services/ramp/yellowcard";
import { webhookService } from "@/backend/services/webhooks";
import type * as EnvModule from "@/env";
import { db } from "@/server/db";

import { useTestDatabase } from "../helpers/db";
import { callRoute } from "../helpers/http";
import { makeOrder } from "../helpers/factories";

useTestDatabase();

const paystackConfig = vi.hoisted(() => ({ key: undefined as string | undefined }));
vi.mock("@/env", async (importOriginal) => {
  const actual = await importOriginal<typeof EnvModule>();
  return {
    ...actual,
    env: {
      ...actual.env,
      get PAYSTACK_SECRET_KEY() {
        return paystackConfig.key;
      },
    },
  };
});

const rawBody =
  '{"id":"8f0c4d2e","sequenceId":"dep_test_0001","status":"complete","apiKey":"test-key","event":"RECEIVE.COMPLETE","executedAt":1763017200000}';
const secret = "test-secret";

function signedHeaders(body = rawBody): Headers {
  const sig = createHmac("sha256", secret).update(body).digest("base64");
  return new Headers({ "X-YC-Signature": sig });
}

beforeEach(() => {
  paystackConfig.key = "sk_test_webhook_fixture";
  reset();
  register(new YellowCardProvider({ apiKey: "test-key", secret }));
});

const transferRef = "v3st_test_transfer";

function paystackBody(event = "transfer.success", domain = "test", reference = transferRef) {
  return `{ "event": "${event}", "data": { "domain": "${domain}", "reference": "${reference}" } }\n`;
}

function paystackSignature(body: string) {
  return createHmac("sha512", "sk_test_webhook_fixture").update(body).digest("hex");
}

function deliverPaystack(body: string, signature?: string) {
  return callRoute(paystackPOST, {
    method: "POST",
    url: "/api/v1/webhooks/paystack",
    body,
    headers: signature === undefined ? {} : { "x-paystack-signature": signature },
  });
}

it("rejects missing, malformed and mismatched Paystack signatures before parsing", async () => {
  const body = paystackBody();
  for (const signature of [undefined, "abcd", "f".repeat(128), paystackSignature(body.trim())]) {
    expect((await deliverPaystack(body, signature)).status).toBe(401);
  }
  expect((await deliverPaystack("{broken", "f".repeat(128))).status).toBe(401);
  expect(await db.webhookEvent.count()).toBe(0);
  expect(await db.job.count()).toBe(0);
});

it("rejects signed non-test Paystack events and disables ingress without a key", async () => {
  const body = paystackBody("transfer.success", "live");
  expect((await deliverPaystack(body, paystackSignature(body))).status).toBe(400);
  paystackConfig.key = undefined;
  expect((await deliverPaystack(body, paystackSignature(body))).status).toBe(404);
  expect(await db.webhookEvent.count()).toBe(0);
  expect(await db.job.count()).toBe(0);
});

it("deduplicates concurrent Paystack deliveries and preserves distinct transfer lifecycle events", async () => {
  const body = paystackBody();
  const deliveries = await Promise.all([
    deliverPaystack(body, paystackSignature(body)),
    deliverPaystack(body, paystackSignature(body)),
  ]);
  expect(deliveries.map((delivery) => delivery.status)).toEqual([200, 200]);
  expect(deliveries.map((delivery) => delivery.json)).toEqual(expect.arrayContaining([
    expect.objectContaining({ data: { duplicate: false } }),
    expect.objectContaining({ data: { duplicate: true } }),
  ]));

  const reversed = paystackBody("transfer.reversed");
  expect((await deliverPaystack(reversed, paystackSignature(reversed))).status).toBe(200);
  expect(await db.webhookEvent.count({ where: { provider: "paystack", signatureValid: true } })).toBe(2);
  expect(await db.job.count({ where: { kind: "webhook.process" } })).toBe(2);
});

it("rolls back the Paystack event if enqueue fails and accepts a retry", async () => {
  const body = paystackBody();
  const enqueue = vi.spyOn(jobService, "enqueue").mockRejectedValueOnce(new Error("Queue unavailable"));
  try {
    expect((await deliverPaystack(body, paystackSignature(body))).status).toBe(500);
    expect(await db.webhookEvent.count()).toBe(0);
    expect(await db.job.count()).toBe(0);
    expect((await deliverPaystack(body, paystackSignature(body))).status).toBe(200);
    expect(await db.webhookEvent.count()).toBe(1);
    expect(await db.job.count()).toBe(1);
  } finally {
    enqueue.mockRestore();
  }
});

it("converges Paystack webhook and polling work without rerouting persisted legacy orders", async () => {
  const payout = await makeOrder({
    provider: "paystack",
    providerMode: "sandbox",
    providerRef: transferRef,
    direction: "out",
    kind: "withdrawal",
    status: "submitted",
  });
  const legacy = await makeOrder({
    providerRef: transferRef,
    status: "awaiting_transfer",
  });
  const body = paystackBody();
  expect((await deliverPaystack(body, paystackSignature(body))).status).toBe(200);
  const eventJob = await db.job.findFirstOrThrow({ where: { kind: "webhook.process" } });
  await Promise.all([webhookService.process(eventJob.subjectId), pollOpenWork(new Date())]);
  expect(await db.job.count({ where: { kind: "payout.progress" } })).toBe(1);
  expect(await db.job.findUnique({ where: { key: `payout.progress:${payout.id}` } })).not.toBeNull();
  expect(await db.job.findUnique({ where: { key: `deposit.progress:${legacy.id}` } })).not.toBeNull();
  expect(await db.job.findUnique({ where: { key: `deposit.progress:${payout.id}` } })).toBeNull();
  expect(await db.job.findUnique({ where: { key: `payout.progress:${legacy.id}` } })).toBeNull();
  expect(await db.rampOrder.findUnique({ where: { id: legacy.id } })).toMatchObject({
    provider: "yellowcard",
    providerMode: "simulated",
  });
  const processed = await db.webhookEvent.findFirst({ where: { provider: "paystack" } });
  expect(processed?.processedAt).toBeInstanceOf(Date);
  expect(await db.ledgerJournal.count()).toBe(0);
});

it("revives dead paid Paystack payout verification when a signed reversal hint arrives", async () => {
  const payout = await makeOrder({
    provider: "paystack",
    providerMode: "sandbox",
    providerRef: transferRef,
    direction: "out",
    kind: "withdrawal",
    status: "paid",
  });
  await jobService.enqueue(db, { kind: "payout.progress", subjectId: payout.id });
  const [deadJob] = await jobService.claim("worker", 1, now());
  await jobService.fail(deadJob!, new PermanentJobError("TEST_FAILURE"), now());
  const body = paystackBody("transfer.reversed");
  expect((await deliverPaystack(body, "f".repeat(128))).status).toBe(401);
  expect(await db.job.findUnique({ where: { id: deadJob!.id } })).toMatchObject({ status: "dead" });
  expect((await deliverPaystack(body, paystackSignature(body))).status).toBe(200);
  const eventJob = await db.job.findFirstOrThrow({ where: { kind: "webhook.process" } });
  await webhookService.process(eventJob.subjectId);
  expect(await db.job.findUnique({ where: { id: deadJob!.id } })).toMatchObject({
    status: "pending",
    attempts: 0,
    lastError: null,
  });
  expect(await db.rampOrder.findUnique({ where: { id: payout.id } })).toMatchObject({ status: "paid" });
  expect(await db.ledgerJournal.count()).toBe(0);
});

it("stores a signed event once and enqueues one processing job", async () => {
  const first = await webhookService.accept("yellowcard", signedHeaders(), Buffer.from(rawBody));
  const second = await webhookService.accept("yellowcard", signedHeaders(), Buffer.from(rawBody));
  expect([first.duplicate, second.duplicate]).toEqual([false, true]);
  expect(await db.webhookEvent.count()).toBe(1);
  expect(await db.job.count({ where: { kind: "webhook.process" } })).toBe(1);
});

it("records an invalid signature without queueing work or touching money", async () => {
  await expect(
    webhookService.accept("yellowcard", new Headers({ "X-YC-Signature": "AAAA" }), Buffer.from(rawBody)),
  ).rejects.toMatchObject({ statusCode: 401 });
  expect(await db.webhookEvent.findFirst()).toMatchObject({ signatureValid: false });
  expect(await db.job.count()).toBe(0);
  expect(await db.ledgerJournal.count()).toBe(0);
});

it("keeps later states of the same transaction as separate events", async () => {
  const pending = rawBody
    .replace("RECEIVE.COMPLETE", "RECEIVE.PENDING")
    .replace("1763017200000", "1763017100000");
  await webhookService.accept("yellowcard", signedHeaders(pending), Buffer.from(pending));
  await webhookService.accept("yellowcard", signedHeaders(), Buffer.from(rawBody));
  expect(await db.webhookEvent.count()).toBe(2);
});

it("routes a processed event to the owning order by provider ref or sequenceId", async () => {
  const order = await makeOrder({ id: "dep_test_0001", kind: "deposit", providerRef: null });
  await webhookService.accept("yellowcard", signedHeaders(), Buffer.from(rawBody));
  await webhookService.process("8f0c4d2e:RECEIVE.COMPLETE:1763017200000");
  expect(await db.job.count({ where: { key: `deposit.progress:${order.id}` } })).toBe(1);
  const ev = await db.webhookEvent.findFirstOrThrow({
    where: { eventKey: "8f0c4d2e:RECEIVE.COMPLETE:1763017200000" },
  });
  expect(ev.processedAt).not.toBeNull();
});

it("answers 404 when Yellow Card runs simulated", async () => {
  reset();
  const res = await callRoute(POST, {
    method: "POST",
    url: "/api/v1/webhooks/yellowcard",
    body: rawBody,
    headers: { "X-YC-Signature": "AAAA" },
  });
  expect(res.status).toBe(404);
});

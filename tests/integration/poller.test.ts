import { expect, it } from "vitest";

import { now } from "@/backend/clock";
import { jobService } from "@/backend/services/jobs";
import { PermanentJobError } from "@/backend/services/jobs/types";
import { pollOpenWork } from "@/backend/services/orders/poller";
import { db } from "@/server/db";

import { useTestDatabase } from "../helpers/db";
import { makeOrder } from "../helpers/factories";
import { setNow } from "../helpers/time";

useTestDatabase();

it("polls recorded Paystack refunds after the late-payment discovery window closes", async () => {
  const at = setNow("2026-11-24T10:00:00Z");
  const old = new Date("2026-10-01T10:00:00Z");
  const paystack = { provider: "paystack", providerMode: "sandbox", chain: "testnet", status: "expired" } as const;
  const refund = await makeOrder({ ...paystack, updatedAt: old, depositRefundRef: "refund-recorded" });
  await makeOrder({ ...paystack, updatedAt: old });
  await makeOrder({ ...paystack, providerMode: "simulated", updatedAt: old, depositRefundRef: "refund-simulated" });
  await makeOrder({ status: "expired", updatedAt: old, depositRefundRef: "refund-legacy" });
  const recentLegacy = await makeOrder({ status: "expired", updatedAt: at });

  expect(await pollOpenWork(at)).toBe(2);
  const jobs = await db.job.findMany({ where: { kind: "deposit.progress" } });
  expect(jobs.map((job) => job.subjectId).sort()).toEqual([refund.id, recentLegacy.id].sort());
});

function makePaidPayout(overrides: Parameters<typeof makeOrder>[0] = {}) {
  return makeOrder({
    provider: "paystack",
    providerMode: "sandbox",
    chain: "testnet",
    kind: "withdrawal",
    direction: "out",
    status: "paid",
    updatedAt: now(),
    ...overrides,
  });
}

it("polls an old paid sandbox payout after open work and waits before rechecking", async () => {
  const at = setNow("2026-11-24T10:00:00Z");
  const paid = await makePaidPayout({
    providerRef: "paid-sandbox",
    updatedAt: new Date("2026-10-01T10:00:00Z"),
  });
  await makePaidPayout();
  await makePaidPayout({ providerRef: "simulated", providerMode: "simulated" });
  await makePaidPayout({ providerRef: "legacy", provider: "yellowcard" });
  const open = await makeOrder({ kind: "withdrawal", direction: "out", status: "submitted" });

  expect(await pollOpenWork(at)).toBe(2);
  const [legacyJob] = await jobService.claim("worker", 10, at);
  expect(legacyJob?.subjectId).toBe(open.id);
  await jobService.complete(legacyJob!, at);
  expect(await pollOpenWork(at)).toBe(1);

  const due = setNow("2026-11-24T10:01:00Z");
  const paidJob = (await jobService.claim("worker", 10, due)).find((job) => job.subjectId === paid.id);
  expect(paidJob?.kind).toBe("payout.progress");
  await jobService.complete(paidJob!, due);
  expect(await pollOpenWork(setNow("2026-11-24T10:15:59Z"))).toBe(1);
  expect(await pollOpenWork(setNow("2026-11-24T10:16:00Z"))).toBe(2);
  expect(await db.job.count()).toBe(2);
});

it("recovers a dead paid Paystack check after cooldown while leaving a dead legacy job alone", async () => {
  setNow("2026-11-24T10:00:00Z");
  const paid = await makePaidPayout({
    providerRef: "dead-paid",
    updatedAt: new Date("2026-10-01T10:00:00Z"),
  });
  const legacy = await makeOrder({ kind: "withdrawal", direction: "out", status: "submitted" });
  for (const subjectId of [paid.id, legacy.id]) {
    await jobService.enqueue(db, { kind: "payout.progress", subjectId });
  }
  const jobs = await jobService.claim("worker", 10, now());
  expect(jobs).toHaveLength(2);
  for (const job of jobs) {
    await jobService.enqueue(db, { kind: "payout.progress", subjectId: job.subjectId });
    await jobService.fail(job, new PermanentJobError("TEST_FAILURE"), now());
  }

  expect(await pollOpenWork(setNow("2026-11-24T10:14:59Z"))).toBe(0);
  expect(await pollOpenWork(setNow("2026-11-24T10:15:00Z"))).toBe(1);
  expect(await db.job.findUniqueOrThrow({ where: { key: `payout.progress:${paid.id}` } })).toMatchObject({
    status: "pending",
    runAt: new Date("2026-11-24T10:16:00Z"),
    attempts: 0,
    lastError: null,
    rearmAt: null,
  });
  expect(await db.job.findUniqueOrThrow({ where: { key: `payout.progress:${legacy.id}` } })).toMatchObject({
    status: "dead",
    attempts: 1,
    lastError: "TEST_FAILURE",
  });
});

it("caps a sweep of paid payouts and schedules the remaining payout next", async () => {
  const at = setNow("2026-11-24T10:00:00Z");
  for (let index = 0; index < 5; index += 1) {
    await makePaidPayout({ providerRef: `paid-${index}` });
  }
  expect(await pollOpenWork(at)).toBe(4);
  expect(await db.job.count({ where: { kind: "payout.progress" } })).toBe(4);
  expect(await pollOpenWork(setNow("2026-11-24T10:01:00Z"))).toBe(1);
  expect(await db.job.count({ where: { kind: "payout.progress" } })).toBe(5);
});

it("queues one paid payout check across simultaneous sweeps", async () => {
  const at = setNow("2026-11-24T10:00:00Z");
  await makePaidPayout({ providerRef: "concurrent-paid" });
  const [first, second] = await Promise.all([pollOpenWork(at), pollOpenWork(at)]);
  expect(first + second).toBe(1);
  expect(await db.job.count({ where: { kind: "payout.progress" } })).toBe(1);
});

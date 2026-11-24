import { expect, it } from "vitest";

import { now } from "@/backend/clock";
import { jobService } from "@/backend/services/jobs";
import { pollOpenWork } from "@/backend/services/orders/poller";
import { db } from "@/server/db";

import { useTestDatabase } from "../helpers/db";
import { makeOrder } from "../helpers/factories";
import { setNow } from "../helpers/time";

useTestDatabase();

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

it("polls a referenced paid sandbox payout after open work and waits before rechecking", async () => {
  const at = setNow("2026-11-24T10:00:00Z");
  const paid = await makePaidPayout({ providerRef: "paid-sandbox" });
  await makePaidPayout();
  await makePaidPayout({ providerRef: "simulated", providerMode: "simulated" });
  await makePaidPayout({ providerRef: "legacy", provider: "yellowcard" });
  await makePaidPayout({
    providerRef: "old",
    updatedAt: new Date("2026-11-23T09:59:59Z"),
  });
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

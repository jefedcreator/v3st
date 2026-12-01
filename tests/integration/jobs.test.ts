import { setTimeout } from "node:timers/promises";

import { expect, it, vi } from "vitest";

import { now } from "@/backend/clock";
import { policy } from "@/backend/config/policy";
import { jobService } from "@/backend/services/jobs";
import { scheduler } from "@/backend/services/jobs/schedule";
import { PermanentJobError, RetryableError } from "@/backend/services/jobs/types";
import { db, withTx } from "@/server/db";

import { useTestDatabase } from "../helpers/db";
import { setNow } from "../helpers/time";

useTestDatabase();

it("lets only one of two workers claim a due job", async () => {
  setNow("2026-11-13T07:00:00Z");
  await jobService.enqueue(db, { kind: "reconcile.run", subjectId: "2026-11-13" });
  const [a, b] = await Promise.all([
    jobService.claim("w1", 5, now()),
    jobService.claim("w2", 5, now()),
  ]);
  expect(a.length + b.length).toBe(1);
});

it("reclaims a job whose lease expired", async () => {
  setNow("2026-11-13T07:00:00Z");
  await jobService.enqueue(db, { kind: "reconcile.run", subjectId: "x" });
  const [first] = await jobService.claim("w1", 1, now());
  setNow("2026-11-13T07:02:01Z");
  const [again] = await jobService.claim("w2", 1, now());
  expect(again?.id).toBe(first?.id);
  expect(again?.attempts).toBe(2);
});

it("ignores stale completion and failure after the same worker ID reclaims a job", async () => {
  setNow("2026-11-13T07:00:00Z");
  const input = { kind: "payout.progress", subjectId: "reclaimed-payout" } as const;
  await jobService.enqueue(db, input);
  const [first] = await jobService.claim("worker", 1, now());
  setNow("2026-11-13T07:02:01Z");
  const [reclaimed] = await jobService.claim("worker", 1, now());
  expect(reclaimed?.attempts).toBe(2);
  const runAt = new Date(now().getTime() + 60_000);
  await jobService.enqueue(db, { ...input, runAt });

  await jobService.complete(first!, now());
  await jobService.fail(first!, new PermanentJobError("STALE_FAILURE"), now());

  expect(await db.job.findUniqueOrThrow({ where: { id: first!.id } })).toMatchObject({
    status: "running",
    attempts: 2,
    lockedBy: "worker",
    lockedUntil: reclaimed!.lockedUntil,
    rearmAt: runAt,
  });
  expect(await db.operationalAlert.count({ where: { kind: "job.dead" } })).toBe(0);
  await jobService.complete(reclaimed!, now());
  expect(await db.job.findUniqueOrThrow({ where: { id: first!.id } })).toMatchObject({
    status: "pending",
    runAt,
    rearmAt: null,
  });
});

it("re-arms a finished job instead of inserting another row", async () => {
  setNow("2026-11-13T07:00:00Z");
  await jobService.enqueue(db, { kind: "reconcile.run", subjectId: "rearm" });
  const [job] = await jobService.claim("w1", 1, now());
  await jobService.complete(job!, now());
  await jobService.enqueue(db, { kind: "reconcile.run", subjectId: "rearm" });
  const rows = await db.job.findMany({ where: { key: "reconcile.run:rearm" } });
  expect(rows).toHaveLength(1);
  expect(rows[0]?.status).toBe("pending");
  expect(rows[0]?.attempts).toBe(0);
});

it("reruns a job re-armed while it was running", async () => {
  setNow("2026-11-13T07:00:00Z");
  await jobService.enqueue(db, { kind: "reconcile.run", subjectId: "running-rearm" });
  const [job] = await jobService.claim("w1", 1, now());
  await jobService.enqueue(db, { kind: "reconcile.run", subjectId: "running-rearm" });
  const during = await db.job.findUniqueOrThrow({ where: { key: "reconcile.run:running-rearm" } });
  expect(during.status).toBe("running");
  expect(during.rearmAt).not.toBeNull();
  await jobService.complete(job!, now());
  const after = await db.job.findUniqueOrThrow({ where: { key: "reconcile.run:running-rearm" } });
  expect(after.status).toBe("pending");
});

it("preserves a rearm that commits while completion waits on the job row", async () => {
  setNow("2026-11-13T07:00:00Z");
  const input = { kind: "payout.progress", subjectId: "paid-paystack-payout" } as const;
  const runAt = new Date(now().getTime() + 60_000);
  await jobService.enqueue(db, input);
  const [job] = await jobService.claim("w1", 1, now());
  expect(job).toBeDefined();

  let completion: Promise<void> | undefined;
  try {
    await withTx(async (tx) => {
      await jobService.enqueue(tx, { ...input, runAt });
      completion = jobService.complete(job!, now());
      void completion.catch(() => undefined);

      // Wait for completion to reach the row before allowing the rearm to commit.
      const deadline = performance.now() + 3_000;
      while (performance.now() < deadline) {
        const [activity] = await tx.$queryRaw<Array<{ blocked: boolean }>>`
          SELECT EXISTS (
            SELECT 1 FROM pg_stat_activity
            WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))
          ) AS blocked
        `;
        if (activity?.blocked) return;
        await setTimeout(10);
      }
      throw new Error("Completion did not reach the locked job row");
    });
  } finally {
    await completion;
  }

  expect(await db.job.findUniqueOrThrow({ where: { id: job!.id } })).toMatchObject({
    status: "pending",
    runAt,
    attempts: 0,
    lockedBy: null,
    lockedUntil: null,
    rearmAt: null,
  });
});

it("dead-letters after ten attempts and raises one alert", async () => {
  setNow("2026-11-13T07:00:00Z");
  await jobService.enqueue(db, { kind: "reconcile.run", subjectId: "d" });
  let dead = false;
  for (let i = 0; i < 12 && !dead; i++) {
    const claimed = await jobService.claim("w1", 1, now());
    const job = claimed[0];
    if (!job) break;
    await jobService.fail(job, new RetryableError("X"), now());
    const row = await db.job.findUniqueOrThrow({ where: { id: job.id } });
    if (row.status === "dead") dead = true;
    setNow(new Date(now().getTime() + 3_700_000).toISOString());
  }
  const row = await db.job.findUniqueOrThrow({ where: { key: "reconcile.run:d" } });
  expect(row.status).toBe("dead");
  expect(await db.operationalAlert.count({ where: { kind: "job.dead" } })).toBe(1);
});

it("fires each schedule slot once across concurrent ticks", async () => {
  setNow("2026-11-12T21:00:00Z");
  await Promise.all([scheduler.tick(now()), scheduler.tick(now())]);
  expect(await db.scheduleRun.count({ where: { name: "earnings.harvest" } })).toBe(1);
  expect(await db.job.count({ where: { kind: "earnings.harvest" } })).toBe(1);
});

it("recovers an exhausted FX relay on the next schedule slot", async () => {
  vi.stubEnv("APP_CUSTOMER_CHAIN", "basesepolia");
  vi.stubEnv("PAYSTACK_CASH_ENABLED", "1");
  try {
    setNow("2026-11-13T07:00:00Z");
    await scheduler.tick(now());
    const where = { key: "fx.relay:global" };
    const job = await db.job.findUniqueOrThrow({ where });
    await db.job.update({
      where,
      data: { status: "dead", attempts: job.maxAttempts, lastError: "FX_SOURCE_UNAVAILABLE" },
    });
    await scheduler.tick(now());
    expect(await db.job.findUniqueOrThrow({ where })).toMatchObject({ status: "dead" });

    setNow(new Date(now().getTime() + policy.paystack.fx.relaySeconds * 1_000).toISOString());
    await Promise.all([scheduler.tick(now()), scheduler.tick(now())]);
    expect(await db.job.findUniqueOrThrow({ where })).toMatchObject({
      id: job.id,
      status: "pending",
      attempts: 0,
      lastError: null,
      runAt: now(),
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

it("stores runAt exactly when the database session is not in UTC", async () => {
  setNow("2026-11-12T20:01:00Z");
  const runAt = new Date("2026-11-12T20:01:04.000Z");
  const stored = await withTx(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL TIME ZONE 'Africa/Lagos'`);
    await jobService.enqueue(tx, { kind: "chain.progress", subjectId: "tz-check", runAt });
    const due = await tx.$queryRawUnsafe<Array<{ due: boolean }>>(
      `SELECT "runAt" <= ($1::timestamptz AT TIME ZONE 'UTC') AS due FROM "jobs" WHERE key = 'chain.progress:tz-check'`,
      new Date("2026-11-12T20:01:04.000Z"),
    );
    return { row: await tx.job.findUniqueOrThrow({ where: { key: "chain.progress:tz-check" } }), due: due[0]?.due };
  });
  expect(stored.row.runAt.toISOString()).toBe("2026-11-12T20:01:04.000Z");
  expect(stored.due).toBe(true);
});

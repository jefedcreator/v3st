import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

import { env, paystackTestKeySchema } from "@/env";
import { Prisma, type ProviderId } from "@/server/prisma";
import { db, withTx } from "@/server/db";
import { now } from "@/backend/clock";
import { rampRegistry } from "@/backend/services/ramp";
import { alertService } from "@/backend/services/alerts";
import { jobService } from "@/backend/services/jobs";
import { sha256Hex } from "@/utils";
import { parseProviderJson } from "@/utils/money";
import { BadRequestException, NotFoundException, UnauthorizedException } from "@/utils/exceptions";

const paystackJobPrefix = "paystack-event:";
const paystackEventSchema = z.object({
  event: z.enum(["charge.success", "transfer.success", "transfer.failed", "transfer.reversed"]),
  data: z.object({
    domain: z.literal("test"),
    reference: z.string().min(1).max(255),
  }),
});

const paystackHintSchema = z.object({
  ref: z.string().min(1),
  direction: z.enum(["in", "out"]),
});

class WebhookService {
  async acceptPaystack(headers: Headers, rawBody: Uint8Array): Promise<{ duplicate: boolean }> {
    const key = paystackTestKeySchema.safeParse(env.PAYSTACK_SECRET_KEY);
    if (env.APP_STAGE !== "beta" || !key.success) {
      throw new NotFoundException("Webhook endpoint is not configured");
    }
    const signature = headers.get("x-paystack-signature");
    if (!signature || !/^[a-f0-9]{128}$/i.test(signature)) {
      throw new UnauthorizedException("Invalid webhook signature");
    }
    const supplied = Buffer.from(signature, "hex");
    const expected = createHmac("sha512", key.data).update(rawBody).digest();
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      throw new UnauthorizedException("Invalid webhook signature");
    }

    let payload: unknown;
    try {
      payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawBody));
    } catch {
      throw new BadRequestException("Invalid Paystack webhook");
    }
    const result = paystackEventSchema.safeParse(payload);
    if (!result.success) throw new BadRequestException("Invalid Paystack test webhook");

    const { event, data } = result.data;
    const ref = data.reference;
    const direction = event === "charge.success" ? "in" : "out";
    const eventKey = `${event}:${sha256Hex(ref)}`;
    return withTx(async (tx) => {
      const inserted = await tx.webhookEvent.createMany({
        data: {
          provider: "paystack",
          eventKey,
          payload: { event, ref, direction },
          signatureValid: true,
          providerMode: "sandbox",
          receivedAt: now(),
        },
        skipDuplicates: true,
      });
      if (inserted.count === 0) return { duplicate: true };
      await jobService.enqueue(tx, {
        kind: "webhook.process",
        subjectId: `${paystackJobPrefix}${eventKey}`,
      });
      return { duplicate: false };
    });
  }

  async accept(
    provider: ProviderId,
    headers: Headers,
    rawBody: Uint8Array,
  ): Promise<{ duplicate: boolean }> {
    const p = rampRegistry.get(provider);
    const webhooksAllowed =
      p.mode === "sandbox" || (provider === "paycrest" && p.mode === "simulated");
    if (!webhooksAllowed) {
      throw new NotFoundException("Webhook endpoint is not available in simulated mode");
    }
    const valid = p.verifyWebhook(headers, rawBody);
    const text = new TextDecoder().decode(rawBody);
    let payload: unknown = {};
    try {
      payload = parseProviderJson(text);
    } catch {
      payload = {};
    }
    if (!valid) {
      const eventKey = `invalid:${sha256Hex(rawBody)}`;
      const data: Prisma.WebhookEventCreateInput = {
        provider,
        eventKey,
        payload: payload as Prisma.InputJsonValue,
        signatureValid: false,
        providerMode: p.mode,
        receivedAt: now(),
      };
      try {
        await db.webhookEvent.create({ data });
      } catch (error) {
        if (
          !(
            error instanceof Prisma.PrismaClientKnownRequestError &&
            error.code === "P2002"
          )
        ) {
          throw error;
        }
      }
      throw new UnauthorizedException("Invalid webhook signature");
    }

    const hint = p.parseWebhook(rawBody);
    const storedPayload = {
      ...(payload as Record<string, unknown>),
      provider,
      ref: hint.ref,
      key: hint.key,
      direction: hint.direction,
    };
    return withTx(async (tx) => {
      const eventData: Prisma.WebhookEventCreateInput = {
        provider,
        eventKey: hint.eventKey,
        payload: storedPayload,
        signatureValid: true,
        providerMode: p.mode,
        receivedAt: now(),
      };
      try {
        await tx.webhookEvent.create({ data: eventData });
      } catch (error) {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === "P2002"
        ) {
          return { duplicate: true };
        }
        throw error;
      }
      await jobService.enqueue(tx, {
        kind: "webhook.process",
        subjectId: hint.eventKey,
        payload: {
          provider,
          eventKey: hint.eventKey,
          ref: hint.ref,
          key: hint.key ?? "",
          direction: hint.direction ?? "",
        },
      });
      return { duplicate: false };
    });
  }

  async process(subjectId: string): Promise<void> {
    if (subjectId.startsWith(paystackJobPrefix)) {
      await this.processPaystack(subjectId.slice(paystackJobPrefix.length));
      return;
    }
    const eventKey = subjectId;
    const event = await db.webhookEvent.findFirst({ where: { eventKey } });
    if (!event) return;
    const payload = event.payload as {
      provider?: ProviderId;
      ref?: string;
      key?: string;
    };
    const provider = payload.provider ?? event.provider;
    let order = null as null | Awaited<ReturnType<typeof db.rampOrder.findFirst>>;
    if (payload.ref) {
      order = await db.rampOrder.findFirst({
        where: { provider, providerRef: payload.ref },
      });
    }
    if (!order && payload.key) {
      order = await db.rampOrder.findFirst({
        where: { provider, id: payload.key },
      });
    }
    if (order) {
      await jobService.enqueue(db, {
        kind: order.kind === "deposit" ? "deposit.progress" : "payout.progress",
        subjectId: order.id,
      });
    } else {
      await alertService.raise(db, {
        kind: "webhook.unmatched",
        severity: "warning",
        dedupeKey: `webhook.unmatched:${provider}:${payload.ref ?? payload.key ?? eventKey}`,
        message: `Webhook ${eventKey} matched no order`,
        context: { provider, ref: payload.ref ?? "", key: payload.key ?? "" },
      });
    }
    await db.webhookEvent.update({
      where: { id: event.id },
      data: { processedAt: now() },
    });
  }

  private async processPaystack(eventKey: string): Promise<void> {
    const event = await db.webhookEvent.findUnique({
      where: { provider_eventKey: { provider: "paystack", eventKey } },
    });
    if (!event || event.processedAt || !event.signatureValid || event.providerMode !== "sandbox") return;
    const hint = paystackHintSchema.parse(event.payload);
    const order = await db.rampOrder.findFirst({
      where: {
        provider: event.provider,
        providerMode: event.providerMode,
        providerRef: hint.ref,
        direction: hint.direction,
      },
    });
    if (!order) {
      await alertService.raise(db, {
        kind: "webhook.unmatched",
        severity: "warning",
        dedupeKey: `webhook.unmatched:paystack:${eventKey}`,
        message: "Paystack webhook matched no order",
        context: { provider: event.provider, eventKey },
      });
    }

    await withTx(async (tx) => {
      const updated = await tx.webhookEvent.updateMany({
        where: { id: event.id, processedAt: null },
        data: { processedAt: now() },
      });
      if (updated.count === 0 || !order) return;
      await jobService.enqueue(
        tx,
        { kind: order.kind === "deposit" ? "deposit.progress" : "payout.progress", subjectId: order.id },
        { recoverDead: true },
      );
    });
  }
}

export const webhookService = new WebhookService();

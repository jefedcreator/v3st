"use client";

import { useRouter } from "next/navigation";
import * as React from "react";

import { appApi, AppApiError } from "@/utils/app-api";
import type { AppDepositMethod } from "@/types/app";
import type { MoneyLimits } from "@/types/app-ui";
import { AmountField } from "@/components/app/money/amount-field";
import { amountCheck } from "@/components/app/money/amount";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Label,
  RadioGroup,
  RadioGroupItem,
} from "@/primitives";
import { paystackCheckoutHref } from "@/utils/paystack-checkout";
import { useIdempotencyKey } from "@/hooks/app/use-idempotency-key";

export function AddMoneyDialog({
  open,
  onOpenChange,
  limits,
  paystackAvailable,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  limits: MoneyLimits;
  paystackAvailable: boolean;
}) {
  const router = useRouter();
  const { key, renew } = useIdempotencyKey();
  const [kobo, setKobo] = React.useState<string | null>(null);
  const [payWith, setPayWith] = React.useState<AppDepositMethod>("bank_transfer");
  const [error, setError] = React.useState<string | null>(null);
  const [pending, setPending] = React.useState(false);

  React.useEffect(() => {
    if (open) {
      setKobo(null);
      setPayWith("bank_transfer");
      setError(null);
      renew();
    }
  }, [open, renew]);

  async function onContinue() {
    if (pending || kobo === null || amountCheck(kobo, {
      minKobo: limits.depositMinKobo,
      maxKobo: limits.depositMaxKobo,
    }) !== "ok") return;
    setPending(true);
    setError(null);
    try {
      const method = paystackAvailable ? payWith : "bank_transfer";
      const deposit = await appApi.cash.createDeposit(kobo, key, method);
      if (method === "paystack") {
        if (deposit.collection_instruction?.kind === "hosted_checkout") {
          const href = paystackCheckoutHref(deposit.collection_instruction.checkout_url);
          if (href === null) {
            setError("Couldn’t open Paystack checkout. Please try again.");
            return;
          }
          window.location.assign(href);
          return;
        }
        if (deposit.status === "failed" || deposit.status === "cancelled") {
          setError(deposit.title);
          return;
        }
        if (deposit.status === "waiting") {
          setError("Paystack checkout is still getting ready. Select Continue to try again.");
          return;
        }
      }

      onOpenChange(false);
      router.push(`/activity/dep_${deposit.id}`);
    } catch (caught) {
      if (caught instanceof AppApiError) setError(caught.message);
      else setError("Something went wrong. Please try again.");
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!pending) onOpenChange(next);
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add money</DialogTitle>
          <DialogDescription>
            {paystackAvailable
              ? "Enter an amount and choose how to pay."
              : "Enter an amount to get your bank transfer details."}
          </DialogDescription>
        </DialogHeader>
        <div className="mt-2 flex flex-col gap-4">
          <AmountField
            id="add-money-amount"
            label="Amount"
            kobo={kobo}
            onKoboChange={setKobo}
            minKobo={limits.depositMinKobo}
            maxKobo={limits.depositMaxKobo}
            disabled={pending}
          />
          {paystackAvailable && (
            <div className="flex flex-col gap-2">
              <p id="deposit-pay-with-label" className="text-foreground text-sm font-medium">
                Pay with
              </p>
              <RadioGroup
                aria-labelledby="deposit-pay-with-label"
                name="deposit-pay-with"
                value={payWith}
                disabled={pending}
                onValueChange={(value) => {
                  if (value === "bank_transfer" || value === "paystack") {
                    setPayWith(value);
                    setError(null);
                  }
                }}
                className="gap-2"
              >
                <Label
                  htmlFor="deposit-pay-bank"
                  className="has-[[data-state=checked]]:border-signal flex min-h-11 items-center gap-3 rounded-lg border border-stroke bg-surface px-4 font-normal transition-colors"
                >
                  <RadioGroupItem id="deposit-pay-bank" value="bank_transfer" /> Bank transfer
                </Label>
                <Label
                  htmlFor="deposit-pay-paystack"
                  className="has-[[data-state=checked]]:border-signal flex min-h-11 items-center gap-3 rounded-lg border border-stroke bg-surface px-4 font-normal transition-colors"
                >
                  <RadioGroupItem id="deposit-pay-paystack" value="paystack" /> Paystack checkout
                </Label>
              </RadioGroup>
            </div>
          )}
          <Button
            onClick={() => void onContinue()}
            disabled={
              kobo === null ||
              amountCheck(kobo, {
                minKobo: limits.depositMinKobo,
                maxKobo: limits.depositMaxKobo,
              }) !== "ok" ||
              pending
            }
          >
            {pending ? "Getting payment details…" : "Continue"}
          </Button>
          {error !== null && (
            <p role="status" aria-live="polite" className="text-loss text-sm">
              {error}
            </p>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

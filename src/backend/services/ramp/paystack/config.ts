import { env } from "@/env";
import { ServiceUnavailableException } from "@/utils/exceptions";

export const PAYSTACK_FX_MAX_AGE_SECONDS = 300;

export function paystackCashEnabled(): boolean {
  if (env.PAYSTACK_CASH_ENABLED !== "1") return false;
  if (!env.PAYSTACK_SECRET_KEY) {
    throw new ServiceUnavailableException(
      "The payment sandbox is unavailable.",
      "RAIL_UNAVAILABLE",
    );
  }
  return true;
}

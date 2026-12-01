import { env } from "@/env";
import { BASE_SEPOLIA_CHAIN_ID } from "@/backend/integrations/onchain-policy";
import { ServiceUnavailableException } from "@/utils/exceptions";

export function paystackCashConfigured(): boolean {
  return env.PAYSTACK_CASH_ENABLED === "1" && Boolean(env.PAYSTACK_SECRET_KEY);
}

export function paystackCashEnabled(): boolean {
  if (env.PAYSTACK_CASH_ENABLED !== "1") return false;
  if (!paystackCashConfigured()) {
    throw new ServiceUnavailableException(
      "The payment sandbox is unavailable.",
      "RAIL_UNAVAILABLE",
    );
  }
  return true;
}

// The relay runs wherever binding quotes need fresh Chainlink rounds: always on
// Base Sepolia, and on local Anvil only when a source RPC is configured (offline
// development uses synthetic rounds from yarn testnet:fx:refresh).
export function fxRelayEnabled(chainId: number): boolean {
  if (process.env.PAYSTACK_CASH_ENABLED !== "1") return false;
  return chainId === BASE_SEPOLIA_CHAIN_ID || Boolean(process.env.CHAINLINK_SOURCE_RPC_URL);
}

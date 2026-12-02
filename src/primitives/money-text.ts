import { formatNaira, formatSignedNaira, groupDigits } from "@/utils/format";

// Unknown money renders as an em dash, never ₦0. A direction signs it.
export function moneyText(kobo: string | null, direction: "in" | "out" | "none" = "none"): string {
  if (kobo === null) return "—";
  if (direction === "none") return formatNaira(kobo);
  return formatSignedNaira(kobo, direction);
}

export function usdBalanceText(microDollars: string | null): string {
  if (microDollars === null) return "—";
  const amount = BigInt(microDollars);
  const dollars = groupDigits((amount / 1_000_000n).toString());
  const fraction = (amount % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "").padEnd(2, "0");
  return `$${dollars}.${fraction}`;
}

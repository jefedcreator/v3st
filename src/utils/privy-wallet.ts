import type { User } from "@privy-io/react-auth";

export function hasEmbeddedEthereumWallet(user: User): boolean {
  return user.linkedAccounts.some(
    (account) =>
      account.type === "wallet" &&
      account.chainType === "ethereum" &&
      (account.walletClientType === "privy" || account.walletClientType === "privy-v2"),
  );
}

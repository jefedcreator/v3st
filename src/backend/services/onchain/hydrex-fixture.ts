import type { Address, Hex } from "viem";

import { hydrexPoolAbi, settlementTokenAbi, stockTokenAbi } from "./abis";
import { publicClientFor, relayerAccount, TESTNET_CHAIN_ID, walletClientFor, type TestnetManifest } from "./testnet";

export const localHydrexStocks = [
  { symbol: "TSTA", name: "Test Stock A", referencePriceMicroUsd: 2_000_000n },
  { symbol: "TSTB", name: "Test Stock B", referencePriceMicroUsd: 5_000_000n },
] as const;

export async function seedHydrexPool(
  manifest: TestnetManifest,
  pool: Address,
  stock: Address,
  settlementAmount: bigint,
  stockAmount: bigint,
): Promise<void> {
  if (manifest.chainId !== TESTNET_CHAIN_ID) throw new Error("Hydrex fixtures require the local beta chain");
  const settlement = manifest.contracts.TestSettlementToken!.address;
  const relayer = relayerAccount();
  const wallet = walletClientFor(relayer, manifest.rpcUrl);
  const client = publicClientFor(manifest.rpcUrl);
  async function confirm(hash: Promise<Hex>) {
    const receipt = await client.waitForTransactionReceipt({ hash: await hash });
    if (receipt.status !== "success") throw new Error("Hydrex fixture funding failed");
  }
  await confirm(wallet.writeContract({
    address: settlement, abi: settlementTokenAbi, functionName: "mint", args: [relayer.address, settlementAmount],
  }));
  await confirm(wallet.writeContract({
    address: settlement, abi: settlementTokenAbi, functionName: "approve", args: [pool, settlementAmount],
  }));
  await confirm(wallet.writeContract({
    address: stock, abi: stockTokenAbi, functionName: "approve", args: [pool, stockAmount],
  }));
  await confirm(wallet.writeContract({
    address: pool, abi: hydrexPoolAbi, functionName: "seed", args: [settlementAmount, stockAmount],
  }));
}

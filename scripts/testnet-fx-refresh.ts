import { seedAnvilUsdNgnFeed } from "../src/backend/services/onchain/anvil-fx-fixture";
import { readManifest, testnetService } from "../src/backend/services/onchain/testnet";

async function main(): Promise<void> {
  const manifest = readManifest();
  const verification = await testnetService.verify(manifest);
  if (!verification.ok) throw new Error(verification.reason ?? "Local network verification failed");
  await seedAnvilUsdNgnFeed(manifest);
  console.log("Refreshed the local USD/NGN test observation.");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

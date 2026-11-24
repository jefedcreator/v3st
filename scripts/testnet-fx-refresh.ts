import { TESTNET_CHAIN_ID } from "../src/backend/integrations/onchain-policy";
import { publicClientOn } from "../src/backend/services/onchain/chains";
import { ANVIL_NGN_USD_ANSWER } from "../src/backend/services/onchain/ramp-fixture";
import { readManifest, testnetService } from "../src/backend/services/onchain/testnet";
import { chainlinkSource } from "../src/backend/services/ramp/paystack/chainlink-source";
import { mirroredLatestRoundId, relayRound } from "../src/backend/services/ramp/paystack/relay";

// Relays a fresh NGN / USD round into the local feed mirror through the relayer's
// durable path, so it never races a running worker for a nonce. The default is a
// synthetic N1,600 round; --live copies Chainlink's current Base mainnet round.
async function main(): Promise<void> {
  const manifest = readManifest();
  const verification = await testnetService.verify(manifest);
  if (!verification.ok) throw new Error(verification.reason ?? "Local network verification failed");

  const latest = await mirroredLatestRoundId(TESTNET_CHAIN_ID);
  let round;
  if (process.argv.includes("--live")) {
    round = await chainlinkSource().latestRound();
    if (round.roundId <= latest) {
      console.log(`The local mirror already holds Chainlink round ${round.roundId}.`);
      return;
    }
  } else {
    const { timestamp } = await publicClientOn(TESTNET_CHAIN_ID).getBlock();
    round = { roundId: latest + 1n, answer: ANVIL_NGN_USD_ANSWER, startedAt: timestamp, updatedAt: timestamp };
  }
  await relayRound(TESTNET_CHAIN_ID, round);
  console.log(`Relayed NGN / USD round ${round.roundId} (answer ${round.answer}) to the local mirror.`);
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });

/** biome-ignore-all lint/suspicious/noConsole: CLI script */

/**
 * Creates a governance proposal that sets the fee PythLazer charges in
 * `verifyUpdate` on each selected EVM chain. Each payload is an EvmExecute
 * instruction in which the chain's executor (the proxy owner) calls
 * `setVerificationFee(fee)`.
 *
 * Every chain is checked first: its proxy must be owned by the executor in the
 * store, that executor must trust the vault's emitter, its fee must differ from
 * the new one, and `setVerificationFee` must succeed when simulated from the
 * owner (it does not exist before 0.3.0).
 *
 * Default is a dry run. Pass --submit with --ops-key-path to create the
 * proposal.
 *
 * Usage:
 *   pnpm tsx scripts/generate_evm_lazer_set_fee_proposal.ts \
 *     --chain base_sepolia --chain arbitrum_sepolia --fee 0 \
 *     [--submit --ops-key-path <path>]
 */
import yargs from "yargs";
import { hideBin } from "yargs/helpers";

import { DefaultStore } from "../src/node/utils/store";
import {
  checkEvmLazerGovernance,
  getSelectedChains,
  parseUnsignedInteger,
  proposeOrDryRun,
} from "./common";

const parser = yargs(hideBin(process.argv))
  .usage(
    "Usage: $0 --chain <chain_1> --chain <chain_2> --fee <wei> [--submit --ops-key-path <path>]",
  )
  .options({
    chain: {
      demandOption: true,
      desc: "Chains to set the fee on",
      string: true,
      type: "array",
    },
    fee: {
      demandOption: true,
      desc: "New verification fee in wei",
      type: "string",
    },
    "ops-key-path": {
      desc: "Path to the ops key file (required with --submit)",
      type: "string",
    },
    submit: {
      default: false,
      desc: "Create the proposal (otherwise dry run)",
      type: "boolean",
    },
    vault: {
      default: "mainnet-beta_FVQyHcooAtThJ83XFrNnv74BcinbRH3bRmfFamAHBfuj",
      desc: "Vault ID",
      type: "string",
    },
  });

async function main() {
  const argv = await parser.argv;
  const fee = parseUnsignedInteger("--fee", argv.fee);
  const chains = getSelectedChains({
    allChains: false,
    chain: argv.chain,
    testnet: false,
  });
  const vault = DefaultStore.vaults[argv.vault];
  if (!vault) throw new Error(`Vault '${argv.vault}' does not exist.`);
  const vaultEmitter = (await vault.getEmitter()).toBuffer().toString("hex");

  const payloads: Buffer[] = [];
  const summary: string[] = [];
  const problems: string[] = [];
  for (const chain of chains) {
    try {
      const checked = await checkEvmLazerGovernance(chain, vault, vaultEmitter);
      if (typeof checked === "string") {
        problems.push(checked);
        continue;
      }
      const { contract, owner } = checked;
      const [version, currentFee] = await Promise.all([
        contract.getVersion(),
        contract.getVerificationFee(),
      ]);
      if (currentFee === fee) {
        problems.push(`${chain.getId()}: fee is already ${fee} wei`);
        continue;
      }
      try {
        await chain.getWeb3().eth.call({
          data: contract.encodeSetVerificationFee(fee),
          from: owner,
          to: contract.address,
        });
      } catch (error) {
        problems.push(
          `${chain.getId()}: setVerificationFee reverts when simulated from the owner (version ${version}): ${String(error)}`,
        );
        continue;
      }
      payloads.push(await contract.generateSetVerificationFeePayload(fee));
      summary.push(
        `${payloads.length}. ${chain.getId()} ${contract.address} v${version}: ${currentFee} -> ${fee} wei, executor ${owner}`,
      );
    } catch (error) {
      problems.push(`${chain.getId()}: ${String(error)}`);
    }
  }

  await proposeOrDryRun(vault, payloads, summary, problems, {
    opsKeyPath: argv["ops-key-path"],
    submit: argv.submit,
  });
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});

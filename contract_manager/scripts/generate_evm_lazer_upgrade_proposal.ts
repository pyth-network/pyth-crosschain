/** biome-ignore-all lint/suspicious/noConsole: CLI script */

/**
 * Creates a governance proposal that upgrades the PythLazer proxy on each
 * selected EVM chain to an implementation that is already deployed there.
 * Optionally, the same proposal sets the verification fee and updates trusted
 * signers.
 *
 * Per chain, the proposal holds these EvmExecute instructions, in order:
 *   1. `upgradeToAndCall(implementation, data)`. With `--fee`, `data` is
 *      `setVerificationFee(fee)`, so the upgrade and the fee change run in one
 *      call. Otherwise `data` is empty.
 *   2. One `updateTrustedSigner(address, expiresAt)` per `--trusted-signer`.
 *
 * Use it for chains that an earlier upgrade proposal left out. For example,
 * Sepolia's proxy runs an early 0.1.1 build that never wrote
 * `trustedSignerToExpiresAtMapping`. 0.3.0 reads only that mapping, so after
 * the upgrade Sepolia's signer must be set again.
 *
 * Every chain is checked first: the implementation must have code and report
 * `--expected-version`, the proxy must be owned by the executor in the store,
 * and that executor must trust the vault's emitter. Each instruction is
 * simulated from the executor. The signer updates are simulated with the proxy
 * implementation slot overridden to the new implementation.
 *
 * Default is a dry run. Pass --submit with --ops-key-path to create the
 * proposal.
 *
 * Usage:
 *   pnpm tsx scripts/generate_evm_lazer_upgrade_proposal.ts --chain sepolia \
 *     --implementation 0xA089a10d05CE37f4B99Dc4F1824ba253434A779E \
 *     --expected-version 0.3.0 --fee 0 \
 *     --trusted-signer 0xb8d50f0bAE75BF6E03c104903d7C3aFc4a6596Da:2047479720 \
 *     [--submit --ops-key-path <path>]
 */
import Web3 from "web3";
import yargs from "yargs";
import { hideBin } from "yargs/helpers";

import type { EvmChain } from "../src/core/chains";
import { parseRpcUrl } from "../src/core/chains";
import { EvmLazerContract } from "../src/core/contracts";
import { loadHotWallet } from "../src/node/utils/governance";
import { DefaultStore } from "../src/node/utils/store";
import { findExecutorContract, getSelectedChains } from "./common";

// ERC-1967 implementation slot: keccak256("eip1967.proxy.implementation") - 1
const IMPLEMENTATION_SLOT =
  "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

const parser = yargs(hideBin(process.argv))
  .usage(
    "Usage: $0 --chain <chain> --implementation <address> --expected-version <version> [--fee <wei>] [--trusted-signer <address>:<expiresAt>] [--submit --ops-key-path <path>]",
  )
  .options({
    chain: {
      demandOption: true,
      desc: "Chains to upgrade",
      string: true,
      type: "array",
    },
    "expected-version": {
      demandOption: true,
      desc: "version() the implementation must report, e.g. 0.3.0",
      type: "string",
    },
    fee: {
      desc: "Verification fee in wei to set during the upgrade",
      type: "string",
    },
    implementation: {
      demandOption: true,
      desc: "Address of the implementation, already deployed on every selected chain",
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
    "trusted-signer": {
      default: [],
      desc: "Trusted signer to set after the upgrade, as <address>:<expiresAt unix seconds>. Repeatable.",
      string: true,
      type: "array",
    },
    vault: {
      default: "mainnet-beta_FVQyHcooAtThJ83XFrNnv74BcinbRH3bRmfFamAHBfuj",
      desc: "Vault ID",
      type: "string",
    },
  });

type TrustedSigner = { address: string; expiresAt: bigint };

function parseTrustedSigner(value: string): TrustedSigner {
  const [address, expiresAt, ...rest] = value.split(":");
  if (
    rest.length > 0 ||
    address === undefined ||
    expiresAt === undefined ||
    !Web3.utils.isAddress(address) ||
    !/^\d+$/.test(expiresAt)
  ) {
    throw new Error(
      `--trusted-signer '${value}' must be <address>:<expiresAt unix seconds>`,
    );
  }
  const parsed = { address, expiresAt: BigInt(expiresAt) };
  if (parsed.expiresAt <= BigInt(Math.floor(Date.now() / 1000))) {
    throw new Error(`--trusted-signer '${value}': expiresAt is in the past`);
  }
  return parsed;
}

/**
 * Runs eth_call from `from`, with the proxy's implementation slot set to
 * `implementation`. web3 1.x has no state-override argument, so this sends the
 * JSON-RPC request directly.
 */
async function simulateAfterUpgrade(
  chain: EvmChain,
  proxy: string,
  implementation: string,
  from: string,
  data: string,
): Promise<void> {
  const slotValue = `0x${implementation.replace("0x", "").toLowerCase().padStart(64, "0")}`;
  const response = await fetch(parseRpcUrl(chain.rpcUrl), {
    body: JSON.stringify({
      id: 1,
      jsonrpc: "2.0",
      method: "eth_call",
      params: [
        { data, from, to: proxy },
        "latest",
        { [proxy]: { stateDiff: { [IMPLEMENTATION_SLOT]: slotValue } } },
      ],
    }),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  const body = (await response.json()) as {
    error?: { message: string; data?: string };
  };
  if (body.error) {
    throw new Error(
      `${body.error.message}${body.error.data ? ` (${body.error.data})` : ""}`,
    );
  }
}

async function main() {
  const argv = await parser.argv;
  const implementation = argv.implementation;
  if (!Web3.utils.isAddress(implementation))
    throw new Error(`--implementation '${implementation}' is not an address`);
  const fee = argv.fee === undefined ? undefined : BigInt(argv.fee);
  if (fee !== undefined && fee < 0n)
    throw new Error("--fee must not be negative");
  const signers = argv["trusted-signer"].map((value) =>
    parseTrustedSigner(value),
  );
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
    const contracts = Object.values(DefaultStore.lazer_contracts).filter(
      (c): c is EvmLazerContract =>
        c instanceof EvmLazerContract && c.chain.getId() === chain.getId(),
    );
    const contract = contracts[0];
    if (contracts.length !== 1 || !contract) {
      problems.push(
        `${chain.getId()}: expected 1 EVM Lazer contract in the store, found ${contracts.length}`,
      );
      continue;
    }
    try {
      const executor = findExecutorContract(chain);
      if (!executor) {
        problems.push(`${chain.getId()}: no executor contract in the store`);
        continue;
      }
      const web3 = chain.getWeb3();
      const implContract = new EvmLazerContract(chain, implementation);
      const [code, currentVersion, owner, governance, currentImplSlot] =
        await Promise.all([
          web3.eth.getCode(implementation),
          contract.getVersion(),
          contract.getOwner(),
          executor.getGovernanceDataSource(),
          web3.eth.getStorageAt(contract.address, IMPLEMENTATION_SLOT),
        ]);
      if (code === "0x") {
        problems.push(
          `${chain.getId()}: no code at implementation ${implementation}`,
        );
        continue;
      }
      const newVersion = await implContract.getVersion();
      if (newVersion !== argv["expected-version"]) {
        problems.push(
          `${chain.getId()}: implementation reports version ${newVersion}, expected ${argv["expected-version"]}`,
        );
        continue;
      }
      const currentImpl = `0x${currentImplSlot.slice(-40)}`;
      if (currentImpl.toLowerCase() === implementation.toLowerCase()) {
        problems.push(
          `${chain.getId()}: proxy already uses implementation ${implementation}`,
        );
        continue;
      }
      if (owner.toLowerCase() !== executor.address.toLowerCase()) {
        problems.push(
          `${chain.getId()}: owner ${owner} is not the store executor ${executor.address}`,
        );
        continue;
      }
      if (governance.emitterAddress.toLowerCase() !== vaultEmitter) {
        problems.push(
          `${chain.getId()}: executor trusts emitter ${governance.emitterAddress}, not vault ${vault.getId()} (${vaultEmitter})`,
        );
        continue;
      }

      const lazer = contract.getContract();
      const initData =
        fee === undefined
          ? "0x"
          : implContract
              .getContract()
              .methods.setVerificationFee(fee.toString())
              .encodeABI();
      const upgradeData = lazer.methods
        .upgradeToAndCall(implementation, initData)
        .encodeABI();
      try {
        await web3.eth.call({
          data: upgradeData,
          from: owner,
          to: contract.address,
        });
      } catch (error) {
        problems.push(
          `${chain.getId()}: upgradeToAndCall reverts when simulated from the owner: ${String(error)}`,
        );
        continue;
      }
      const chainPayloads = [
        chain.generateExecutorPayload(owner, contract.address, upgradeData),
      ];
      const lines = [
        `${chain.getId()} ${contract.address}: upgrade v${currentVersion} (${currentImpl}) -> v${newVersion} (${implementation})${fee === undefined ? "" : `, set fee to ${fee} wei`}, executor ${owner}`,
      ];

      let signerFailed = false;
      for (const signer of signers) {
        const data = implContract
          .getContract()
          .methods.updateTrustedSigner(
            signer.address,
            signer.expiresAt.toString(),
          )
          .encodeABI();
        try {
          await simulateAfterUpgrade(
            chain,
            contract.address,
            implementation,
            owner,
            data,
          );
        } catch (error) {
          problems.push(
            `${chain.getId()}: updateTrustedSigner(${signer.address}) reverts when simulated after the upgrade: ${String(error)}`,
          );
          signerFailed = true;
          break;
        }
        chainPayloads.push(
          chain.generateExecutorPayload(owner, contract.address, data),
        );
        lines.push(
          `${chain.getId()}: updateTrustedSigner(${signer.address}, ${signer.expiresAt}) (${new Date(Number(signer.expiresAt) * 1000).toISOString()})`,
        );
      }
      if (signerFailed) continue;

      payloads.push(...chainPayloads);
      for (const line of lines) summary.push(`${summary.length + 1}. ${line}`);
    } catch (error) {
      problems.push(`${chain.getId()}: ${String(error)}`);
    }
  }

  console.log(`\n=== ${payloads.length} payloads ===`);
  for (const line of summary) console.log(line);
  for (const payload of payloads) console.log(payload.toString("hex"));
  if (problems.length > 0) {
    throw new Error(
      `Not proposing. Fix or drop these chains:\n${problems.join("\n")}`,
    );
  }

  if (!argv.submit) {
    console.log(
      "\nDry run complete. Re-run with --submit --ops-key-path <path> to create the proposal.",
    );
    return;
  }
  if (!argv["ops-key-path"])
    throw new Error("--submit requires --ops-key-path");
  const wallet = await loadHotWallet(argv["ops-key-path"]);
  console.log(
    "Using vault",
    vault.getId(),
    "wallet",
    wallet.publicKey.toBase58(),
  );
  vault.connect(wallet);
  const proposal = await vault.proposeWormholeMessage(payloads);
  console.log("Proposal address", proposal.address.toBase58());
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});

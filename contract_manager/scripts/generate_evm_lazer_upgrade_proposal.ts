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
 * implementation slot overridden to the new implementation. Every unexpired
 * signer in the proxy's `trustedSigners` array that is not passed with
 * `--trusted-signer` must still pass `isValidSigner` after the upgrade.
 *
 * The proposal posts each instruction as its own VAA, with consecutive
 * sequence numbers. Relay them in sequence order. A signer update relayed
 * before the upgrade succeeds on the old implementation, and the executor then
 * rejects the upgrade VAA as out of order.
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
import type { Vault } from "../src/node/utils/governance";
import { DefaultStore } from "../src/node/utils/store";
import {
  checkEvmLazerGovernance,
  getSelectedChains,
  parseUnsignedInteger,
  proposeOrDryRun,
} from "./common";

// ERC-1967 implementation slot: keccak256("eip1967.proxy.implementation") - 1
const IMPLEMENTATION_SLOT =
  "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

// Rejects expiresAt values in milliseconds or with extra digits.
const MAX_SIGNER_LIFETIME_SECONDS = 20n * 365n * 24n * 60n * 60n;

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
  const now = BigInt(Math.floor(Date.now() / 1000));
  if (parsed.expiresAt <= now) {
    throw new Error(`--trusted-signer '${value}': expiresAt is in the past`);
  }
  if (parsed.expiresAt > now + MAX_SIGNER_LIFETIME_SECONDS) {
    throw new Error(
      `--trusted-signer '${value}': expiresAt is more than 20 years away. It must be in unix seconds.`,
    );
  }
  return parsed;
}

/**
 * Runs eth_call from `from`, with the proxy's implementation slot set to
 * `implementation`. web3 1.x has no state-override argument, so this sends the
 * JSON-RPC request directly.
 * @returns the call's return data
 */
async function simulateAfterUpgrade(
  chain: EvmChain,
  proxy: string,
  implementation: string,
  from: string,
  data: string,
): Promise<string> {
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
  if (!response.ok) {
    throw new Error(
      `RPC returned HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`,
    );
  }
  const body = (await response.json()) as {
    error?: { message: string; data?: string };
    result?: unknown;
  };
  if (body.error) {
    throw new Error(
      `${body.error.message}${body.error.data ? ` (${body.error.data})` : ""}`,
    );
  }
  if (
    typeof body.result !== "string" ||
    !/^0x([\da-fA-F]{2})*$/.test(body.result)
  ) {
    throw new Error(
      `RPC returned no hex result: ${JSON.stringify(body).slice(0, 200)}`,
    );
  }
  return body.result;
}

async function main() {
  const argv = await parser.argv;
  const implementation = argv.implementation;
  if (!Web3.utils.isAddress(implementation))
    throw new Error(`--implementation '${implementation}' is not an address`);
  const fee =
    argv.fee === undefined
      ? undefined
      : parseUnsignedInteger("--fee", argv.fee);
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
    try {
      const problem = await planChain(
        chain,
        implementation,
        argv["expected-version"],
        fee,
        signers,
        vault,
        vaultEmitter,
        payloads,
        summary,
      );
      if (problem) problems.push(problem);
    } catch (error) {
      problems.push(`${chain.getId()}: ${String(error)}`);
    }
  }

  await proposeOrDryRun(vault, payloads, summary, problems, {
    opsKeyPath: argv["ops-key-path"],
    submit: argv.submit,
  });
}

/**
 * Checks one chain and, if every check passes, appends its payloads and
 * summary lines.
 * @returns a problem description, or undefined when the chain is ready
 */
async function planChain(
  chain: EvmChain,
  implementation: string,
  expectedVersion: string,
  fee: bigint | undefined,
  signers: TrustedSigner[],
  vault: Vault,
  vaultEmitter: string,
  payloads: Buffer[],
  summary: string[],
): Promise<string | undefined> {
  const id = chain.getId();
  const checked = await checkEvmLazerGovernance(chain, vault, vaultEmitter);
  if (typeof checked === "string") return checked;
  const { contract, owner } = checked;
  if (implementation.toLowerCase() === contract.address.toLowerCase()) {
    return `${id}: --implementation ${implementation} is the proxy itself`;
  }

  const web3 = chain.getWeb3();
  const implContract = new EvmLazerContract(chain, implementation);
  const [code, currentVersion, currentImplSlot] = await Promise.all([
    web3.eth.getCode(implementation),
    contract.getVersion(),
    web3.eth.getStorageAt(contract.address, IMPLEMENTATION_SLOT),
  ]);
  if (code === "0x")
    return `${id}: no code at implementation ${implementation}`;
  const newVersion = await implContract.getVersion();
  if (newVersion !== expectedVersion) {
    return `${id}: implementation reports version ${newVersion}, expected ${expectedVersion}`;
  }
  const currentImpl = `0x${currentImplSlot.slice(-40)}`;
  if (currentImpl.toLowerCase() === implementation.toLowerCase()) {
    return `${id}: proxy already uses implementation ${implementation}`;
  }

  const initData =
    fee === undefined ? "0x" : contract.encodeSetVerificationFee(fee);
  try {
    await web3.eth.call({
      data: contract.encodeUpgradeToAndCall(implementation, initData),
      from: owner,
      to: contract.address,
    });
  } catch (error) {
    return `${id}: upgradeToAndCall reverts when simulated from the owner: ${String(error)}`;
  }
  const chainPayloads = [
    await contract.generateUpgradeLazerContractPayload(
      implementation,
      initData,
    ),
  ];
  const lines = [
    `${id} ${contract.address}: upgrade v${currentVersion} (${currentImpl}) -> v${newVersion} (${implementation})${fee === undefined ? "" : `, set fee to ${fee} wei`}, executor ${owner}`,
  ];

  for (const signer of signers) {
    try {
      await simulateAfterUpgrade(
        chain,
        contract.address,
        implementation,
        owner,
        contract.encodeUpdateTrustedSigner(signer.address, signer.expiresAt),
      );
    } catch (error) {
      return `${id}: updateTrustedSigner(${signer.address}) reverts when simulated after the upgrade: ${String(error)}`;
    }
    chainPayloads.push(
      await contract.generateUpdateTrustedSignerPayload(
        signer.address,
        signer.expiresAt,
      ),
    );
    lines.push(
      `${id}: updateTrustedSigner(${signer.address}, ${signer.expiresAt}) (${new Date(Number(signer.expiresAt) * 1000).toISOString()})`,
    );
  }

  // A signer that is valid now must stay valid after the upgrade, unless this
  // proposal sets it again. An old build may not fill the storage the new
  // implementation reads.
  const now = BigInt(Math.floor(Date.now() / 1000));
  const reset = new Set(signers.map((s) => s.address.toLowerCase()));
  const existing = await contract.getTrustedSigners();
  for (const signer of existing) {
    if (signer.expiresAt <= now || reset.has(signer.address.toLowerCase()))
      continue;
    const result = await simulateAfterUpgrade(
      chain,
      contract.address,
      implementation,
      owner,
      contract.getContract().methods.isValidSigner(signer.address).encodeABI(),
    );
    if (!web3.eth.abi.decodeParameter("bool", result)) {
      return `${id}: signer ${signer.address} (expires ${signer.expiresAt}) is not valid after the upgrade. Pass --trusted-signer ${signer.address}:${signer.expiresAt} to set it again.`;
    }
  }

  payloads.push(...chainPayloads);
  for (const line of lines) summary.push(`${summary.length + 1}. ${line}`);
  return undefined;
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});

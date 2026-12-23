/* eslint-disable tsdoc/syntax */
/* eslint-disable @typescript-eslint/no-unsafe-return */
/* eslint-disable @typescript-eslint/no-unsafe-call */

/* eslint-disable @typescript-eslint/no-unsafe-argument */

/* eslint-disable @typescript-eslint/no-unsafe-member-access */
/* eslint-disable @typescript-eslint/no-unsafe-assignment */

/* eslint-disable @typescript-eslint/restrict-template-expressions */
/* eslint-disable no-console */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import Web3 from "web3";
import type { Contract } from "web3-eth-contract";
import type { InferredOptionType } from "yargs";

import type { DeploymentType, PrivateKey } from "../src/core/base";
import {
  getDefaultDeploymentConfig,
  isProDeploymentType,
} from "../src/core/base";
import { EvmChain } from "../src/core/chains";
import type { EvmEntropyContract } from "../src/core/contracts";
import {
  EvmExecutorContract,
  EvmLazerContract,
  EvmPriceFeedContract,
  EvmWormholeContract,
} from "../src/core/contracts";
import type { Vault } from "../src/node/utils/governance";
import { loadHotWallet } from "../src/node/utils/governance";
import { DefaultStore } from "../src/node/utils/store";

export type BaseDeployConfig = {
  type: DeploymentType;
  gasMultiplier: number;
  gasPriceMultiplier: number;
  jsonOutputDir: string;
  privateKey: PrivateKey;
};

// Deploys a contract if it was not deployed before.
// It will check for the past deployments in file `cacheFile` against a key
// If `cacheKey` is provided it will be used as the key, else it will use
// a key - `${chain.getId()}-${artifactName}`
export async function deployIfNotCached(
  cacheFile: string,
  chain: EvmChain,
  config: BaseDeployConfig,
  artifactName: string,
  deployArgs: any[], // eslint-disable-line  @typescript-eslint/no-explicit-any
  cacheKey?: string,
): Promise<string> {
  const runIfNotCached = makeCacheFunction(cacheFile);
  const key = cacheKey ?? `${chain.getId()}-${artifactName}-${config.type}`;
  return runIfNotCached(key, async () => {
    const artifact = JSON.parse(
      readFileSync(
        path.join(
          config.jsonOutputDir,
          `${artifactName}.sol`,
          `${artifactName}.json`,
        ),
        "utf8",
      ),
    );

    // Handle bytecode which can be either a string or an object with an 'object' property
    let bytecode = artifact.bytecode;
    if (
      typeof bytecode === "object" &&
      bytecode !== null &&
      "object" in bytecode
    ) {
      bytecode = bytecode.object;
    }

    // Ensure bytecode starts with 0x
    if (!bytecode.startsWith("0x")) {
      bytecode = `0x${bytecode}`;
    }

    console.log(`Deploying ${artifactName} on ${chain.getId()}...`);
    const addr = await chain.deploy(
      config.privateKey,
      artifact.abi,
      bytecode,
      deployArgs,
      config.gasMultiplier,
      config.gasPriceMultiplier,
    );
    console.log(`✅ Deployed ${artifactName} on ${chain.getId()} at ${addr}`);

    return addr;
  });
}

export function getWeb3Contract(
  jsonOutputDir: string,
  artifactName: string,
  address: string,
): Contract {
  const artifact = JSON.parse(
    readFileSync(
      path.join(jsonOutputDir, `${artifactName}.sol`, `${artifactName}.json`),
      "utf8",
    ),
  );
  const web3 = new Web3();
  return new web3.eth.Contract(artifact.abi, address);
}

export const COMMON_DEPLOY_OPTIONS = {
  chain: {
    demandOption: true,
    desc: "Chains to upload the contract on. Must be one of the chains available in the store",
    string: true,
    type: "array",
  },
  "deployment-type": {
    default: "stable",
    demandOption: false,
    desc: "Deployment type to use. Can be 'stable', 'beta', 'pro-compatible-staging', or 'pro-compatible-production'",
    type: "string",
  },
  "gas-multiplier": {
    // Proxy (ERC1967) contract gas estimate is insufficient in many networks and thus we use 2 by default to make it work.
    default: 2,
    demandOption: false,
    desc: "Gas multiplier to use for the deployment. This is useful when gas estimates are not accurate",
    type: "number",
  },
  "gas-price-multiplier": {
    default: 1,
    demandOption: false,
    desc: "Gas price multiplier to use for the deployment. This is useful when gas price estimates are not accurate",
    type: "number",
  },
  "private-key": {
    demandOption: true,
    desc: "Private key to sign the transactions with",
    type: "string",
  },
  "save-contract": {
    default: true,
    demandOption: false,
    desc: "Save the contract to the store",
    type: "boolean",
  },
  "std-output-dir": {
    demandOption: true,
    desc: "Path to the Foundry output directory (typically 'out/' directory, contains Contract.sol/Contract.json structure)",
    type: "string",
  },
} as const;
export const CHAIN_SELECTION_OPTIONS = {
  "all-chains": {
    default: false,
    desc: "Upgrade the contract on all chains. Use with --testnet flag to upgrade all testnet contracts",
    type: "boolean",
  },
  chain: {
    desc: "Chains to upgrade the contract on",
    string: true,
    type: "array",
  },
  testnet: {
    default: false,
    desc: "Upgrade testnet contracts instead of mainnet",
    type: "boolean",
  },
} as const;
export const COMMON_UPGRADE_OPTIONS = {
  ...CHAIN_SELECTION_OPTIONS,
  "ops-key-path": {
    demandOption: true,
    desc: "Path to the private key of the proposer to use for the operations multisig governance proposal",
    type: "string",
  },
  "private-key": COMMON_DEPLOY_OPTIONS["private-key"],
  "std-output": {
    demandOption: false,
    desc: "Path to the standard JSON output of the pyth contract (build artifact)",
    type: "string",
  },
} as const;

export function makeCacheFunction(
  cacheFile: string,
): (cacheKey: string, fn: () => Promise<string>) => Promise<string> {
  async function runIfNotCached(
    cacheKey: string,
    fn: () => Promise<string>,
  ): Promise<string> {
    const cache = existsSync(cacheFile)
      ? JSON.parse(readFileSync(cacheFile, "utf8"))
      : {};
    if (cache[cacheKey]) {
      return cache[cacheKey];
    }
    const result = await fn();
    cache[cacheKey] = result;
    writeFileSync(cacheFile, JSON.stringify(cache, undefined, 2));
    return result;
  }

  return runIfNotCached;
}

/**
 * Resolves the chains a run acts on from `--all-chains`/`--testnet`/`--chain`.
 *
 * Mixing mainnet and testnet in one selection is rejected by default: for a script whose target
 * network is otherwise implicit, a mainnet chain in what the operator thinks is a testnet batch
 * spends real gas or sends real governance. `allowMixedNetworks` lifts that for callers where the
 * network genuinely is not what scopes the run — the Pro cutover picks its vault by deployment
 * type, and its legacy proxies share one governance emitter across both networks, so a mixed
 * batch is the correct unit of work there.
 * @param {object} argv The parsed chain selection flags.
 * @param {object} options Selection overrides.
 * @param {boolean} options.allowMixedNetworks Permit a selection spanning mainnet and testnet.
 * @returns The selected chains.
 */
export function getSelectedChains(
  argv: {
    chain: InferredOptionType<(typeof COMMON_UPGRADE_OPTIONS)["chain"]>;
    testnet: InferredOptionType<(typeof COMMON_UPGRADE_OPTIONS)["testnet"]>;
    allChains: InferredOptionType<
      (typeof COMMON_UPGRADE_OPTIONS)["all-chains"]
    >;
  },
  options: { allowMixedNetworks?: boolean } = {},
) {
  const selectedChains: EvmChain[] = [];
  if (argv.allChains && argv.chain)
    throw new Error("Cannot use both --all-chains and --chain");
  if (!argv.allChains && !argv.chain)
    throw new Error("Must use either --all-chains or --chain");
  for (const chain of Object.values(DefaultStore.chains)) {
    if (!(chain instanceof EvmChain)) continue;
    if (
      (argv.allChains && chain.isMainnet() !== argv.testnet) ||
      argv.chain?.includes(chain.getId())
    )
      selectedChains.push(chain);
  }
  if (argv.chain && selectedChains.length !== argv.chain.length) {
    // Name what is missing rather than what was found. The usual cause is a shell that passed the
    // whole list as one argument, and "some chains were not found" plus the empty found-set gives
    // no hint of that; the unmatched value does.
    const found = new Set(selectedChains.map((chain) => chain.getId()));
    const missing = argv.chain
      .map((chain) => String(chain))
      .filter((id) => !found.has(id));
    throw new Error(`Some chains were not found: ${missing.join(", ")}`);
  }
  if (options.allowMixedNetworks !== true) {
    for (const chain of selectedChains) {
      if (chain.isMainnet() != selectedChains[0]?.isMainnet())
        throw new Error("All chains must be either mainnet or testnet");
    }
  }
  return selectedChains;
}

/**
 * Finds the entropy contract for a given EVM chain.
 * @param {EvmChain} chain The EVM chain to find the entropy contract for.
 * @returns The entropy contract for the given EVM chain.
 * @throws {Error} an error if the entropy contract is not found for the given EVM chain.
 */
export function findEntropyContract(chain: EvmChain): EvmEntropyContract {
  for (const contract of Object.values(DefaultStore.entropy_contracts)) {
    if (contract.getChain().getId() === chain.getId()) {
      return contract;
    }
  }
  throw new Error(`Entropy contract not found for chain ${chain.getId()}`);
}

/**
 * Finds the wormhole contract for a given EVM chain.
 * @param {EvmChain} chain The EVM chain to find the wormhole contract for.
 * @param {DeploymentType} deploymentType The deployment type to find the wormhole contract for.
 * If deploymentType is "stable" or "beta", it will also find wormhole contracts with no deployment to preserve backwards compatibility.
 * @returns If found, the wormhole contract for the given EVM chain. Else, undefined
 */
export function findWormholeContract(
  chain: EvmChain,
  deploymentType: DeploymentType,
): EvmWormholeContract | undefined {
  const isCanonicalWormhole =
    deploymentType === "stable" || deploymentType === "beta";
  for (const contract of Object.values(DefaultStore.wormhole_contracts)) {
    if (!(contract instanceof EvmWormholeContract)) continue;
    if (contract.getChain().getId() !== chain.getId()) continue;
    if (
      contract.deploymentType === deploymentType ||
      (isCanonicalWormhole && !contract.deploymentType)
    ) {
      return contract;
    }
  }
  return;
}

/**
 * Finds the price feed contracts for a given EVM chain.
 * @param {EvmChain} chain The EVM chain to find the price feed contracts for.
 * @param {DeploymentType} deploymentType The deployment type to find the price feed contracts for.
 * If deploymentType is "stable" or "beta", it will also find price feed contracts with no deployment
 * type to preserve backwards compatibility.
 * @returns Every matching price feed contract on the chain, which can be more than one. EVM
 * governance payloads carry a target chain but no target address, so several proxies on the same
 * chain can share a single governance stream. Sepolia, for example, hosts two legacy proxies that
 * have executed the same governance sequence. Callers that act on a contract must handle all of
 * them rather than assume a single match.
 */
export function findPriceFeedContracts(
  chain: EvmChain,
  deploymentType: DeploymentType,
): EvmPriceFeedContract[] {
  const isCanonicalPriceFeed =
    deploymentType === "stable" || deploymentType === "beta";
  return Object.values(DefaultStore.contracts).filter(
    (contract): contract is EvmPriceFeedContract =>
      contract instanceof EvmPriceFeedContract &&
      contract.getChain().getId() === chain.getId() &&
      (contract.deploymentType === deploymentType ||
        (isCanonicalPriceFeed && !contract.deploymentType)),
  );
}

/**
 * Finds the executor contract for a given EVM chain.
 * @param {EvmChain} chain The EVM chain to find the executor contract for.
 * @returns If found, the executor contract for the given EVM chain. Else, undefined
 */
export function findExecutorContract(
  chain: EvmChain,
): EvmExecutorContract | undefined {
  for (const contract of Object.values(DefaultStore.executor_contracts)) {
    if (
      contract instanceof EvmExecutorContract &&
      contract.chain.getId() === chain.getId()
    ) {
      console.log(
        `Found executor contract for ${chain.getId()} at ${contract.address}`,
      );
      return contract;
    }
  }
  return;
}

export type EvmLazerGovernance = {
  contract: EvmLazerContract;
  executor: EvmExecutorContract;
  /** Proxy owner. Equal to `executor.address`. */
  owner: string;
};

/**
 * Checks that governance can act on the PythLazer contract on `chain`: the
 * store holds exactly one EVM Lazer contract and one executor for the chain,
 * the executor owns the proxy, and the executor trusts the vault's emitter.
 * @param vaultEmitter - The vault's emitter address, hex without 0x
 * @returns the contract, executor and owner, or a problem description
 */
export async function checkEvmLazerGovernance(
  chain: EvmChain,
  vault: Vault,
  vaultEmitter: string,
): Promise<EvmLazerGovernance | string> {
  const contracts = Object.values(DefaultStore.lazer_contracts).filter(
    (c): c is EvmLazerContract =>
      c instanceof EvmLazerContract && c.chain.getId() === chain.getId(),
  );
  const contract = contracts[0];
  if (contracts.length !== 1 || !contract) {
    return `${chain.getId()}: expected 1 EVM Lazer contract in the store, found ${contracts.length}`;
  }
  const executor = findExecutorContract(chain);
  if (!executor) return `${chain.getId()}: no executor contract in the store`;
  const [owner, governance] = await Promise.all([
    contract.getOwner(),
    executor.getGovernanceDataSource(),
  ]);
  if (owner.toLowerCase() !== executor.address.toLowerCase()) {
    return `${chain.getId()}: owner ${owner} is not the store executor ${executor.address}`;
  }
  if (governance.emitterAddress.toLowerCase() !== vaultEmitter.toLowerCase()) {
    return `${chain.getId()}: executor trusts emitter ${governance.emitterAddress}, not vault ${vault.getId()} (${vaultEmitter})`;
  }
  return { contract, executor, owner };
}

/**
 * Prints the payloads and the summary, then fails if any chain has a problem.
 * Otherwise, with `submit`, proposes the payloads on `vault` with the ops key;
 * without it, ends the dry run.
 */
export async function proposeOrDryRun(
  vault: Vault,
  payloads: Buffer[],
  summary: string[],
  problems: string[],
  options: { submit: boolean; opsKeyPath: string | undefined },
): Promise<void> {
  console.log(`\n=== ${payloads.length} payloads ===`);
  for (const line of summary) console.log(line);
  for (const payload of payloads) console.log(payload.toString("hex"));
  if (problems.length > 0) {
    throw new Error(
      `Not proposing. Fix or drop these chains:\n${problems.join("\n")}`,
    );
  }
  if (!options.submit) {
    console.log(
      "\nDry run complete. Re-run with --submit --ops-key-path <path> to create the proposal.",
    );
    return;
  }
  if (!options.opsKeyPath) throw new Error("--submit requires --ops-key-path");
  const wallet = await loadHotWallet(options.opsKeyPath);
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

/**
 * Parses a non-negative integer in decimal, e.g. a fee in wei. Rejects empty
 * strings, which `BigInt` would read as 0.
 */
export function parseUnsignedInteger(name: string, value: string): bigint {
  if (!/^\d+$/.test(value)) {
    throw new Error(`${name} '${value}' must be a non-negative integer`);
  }
  return BigInt(value);
}

export type DeployWormholeReceiverContractsConfig = {
  saveContract: boolean;
  type: DeploymentType;
} & BaseDeployConfig;
/**
 * Deploys the wormhole receiver contract for a given EVM chain.
 * @param {EvmChain} chain The EVM chain to find the wormhole receiver contract for.
 * @param {DeployWormholeReceiverContractsConfig} config The deployment configuration.
 * @param {string} cacheFile The path to the cache file.
 * @returns {EvmWormholeContract} The wormhole contract for the given EVM chain.
 */
export async function deployWormholeContract(
  chain: EvmChain,
  config: DeployWormholeReceiverContractsConfig,
  cacheFile: string,
): Promise<EvmWormholeContract> {
  const { wormholeConfig } = getDefaultDeploymentConfig(config.type);

  const receiverSetupAddr = await deployIfNotCached(
    cacheFile,
    chain,
    config,
    "ReceiverSetup",
    [],
  );

  const receiverImplAddr = await deployIfNotCached(
    cacheFile,
    chain,
    config,
    wormholeConfig.quorum === "half"
      ? "ReceiverImplementationHalf"
      : "ReceiverImplementation",
    [],
  );

  // Craft the init data for the proxy contract
  const setupContract = getWeb3Contract(
    config.jsonOutputDir,
    "ReceiverSetup",
    receiverSetupAddr,
  );

  const initData = setupContract.methods
    .setup(
      receiverImplAddr,
      wormholeConfig.initialGuardianSet.map((addr: string) => "0x" + addr),
      chain.getWormholeChainId(),
      wormholeConfig.governanceChainId,
      "0x" + wormholeConfig.governanceContract,
    )
    .encodeABI();

  const wormholeReceiverAddr = await deployIfNotCached(
    cacheFile,
    chain,
    config,
    "WormholeReceiver",
    [receiverSetupAddr, initData],
  );

  const wormholeContract = new EvmWormholeContract(
    chain,
    wormholeReceiverAddr,
    config.type,
  );

  if (config.type === "stable") {
    console.log(`Syncing mainnet guardian sets for ${chain.getId()}...`);
    await wormholeContract.syncMainnetGuardianSets(
      config.privateKey,
      config.gasPriceMultiplier,
    );
    console.log(`✅ Synced mainnet guardian sets for ${chain.getId()}`);
  }

  // A Pro receiver is set up with the set-0 keys, but the Pro routers sign with the latest set,
  // so without replaying the rotations this receiver would verify nothing at all.
  if (isProDeploymentType(config.type)) {
    // biome-ignore lint/suspicious/noConsole: deploy progress, as elsewhere in this script
    console.log(`Syncing ${config.type} guardian sets for ${chain.getId()}...`);
    await wormholeContract.syncProGuardianSets(
      config.type,
      config.privateKey,
      config.gasPriceMultiplier,
    );
    // biome-ignore lint/suspicious/noConsole: deploy progress, as elsewhere in this script
    console.log(`✅ Synced ${config.type} guardian sets for ${chain.getId()}`);
  }

  if (config.saveContract) {
    DefaultStore.wormhole_contracts[wormholeContract.getId()] =
      wormholeContract;
    DefaultStore.saveAllContracts();
  }

  return wormholeContract;
}

/**
 * Returns the wormhole contract for a given EVM chain.
 * If there was no wormhole contract deployed for the given chain, it will deploy the wormhole contract and save it to the default store.
 * @param {EvmChain} chain The EVM chain to find the wormhole contract for.
 * @param {DeployWormholeReceiverContractsConfig} config The deployment configuration.
 * @param {string} cacheFile The path to the cache file.
 * @returns {EvmWormholeContract} The wormhole contract for the given EVM chain.
 */
export async function getOrDeployWormholeContract(
  chain: EvmChain,
  config: DeployWormholeReceiverContractsConfig,
  cacheFile: string,
): Promise<EvmWormholeContract> {
  const existing = findWormholeContract(chain, config.type);
  if (existing === undefined) {
    return deployWormholeContract(chain, config, cacheFile);
  }
  // A receiver already in the store can still be behind: it may predate a rotation, or have been
  // left half-rotated by a failed run. Replaying is a no-op once it is at the latest set.
  if (isProDeploymentType(config.type)) {
    await existing.syncProGuardianSets(
      config.type,
      config.privateKey,
      config.gasPriceMultiplier,
    );
  }
  return existing;
}

export type DefaultAddresses = {
  mainnet: string;
  testnet: string;
};

export async function topupAccountsIfNecessary(
  chain: EvmChain,
  deploymentConfig: BaseDeployConfig,
  accounts: [string, DefaultAddresses][],
  minBalance = 0.01,
) {
  for (const [accountName, defaultAddresses] of accounts) {
    const accountAddress = chain.isMainnet()
      ? defaultAddresses.mainnet
      : defaultAddresses.testnet;
    const web3 = chain.getWeb3();
    const balance = Number(
      web3.utils.fromWei(await web3.eth.getBalance(accountAddress), "ether"),
    );
    console.log(`${accountName} balance: ${balance} ETH`);
    if (balance < minBalance) {
      console.log(
        `Balance is less than ${minBalance}. Topping up the ${accountName} address...`,
      );
      const signer = web3.eth.accounts.privateKeyToAccount(
        deploymentConfig.privateKey,
      );
      web3.eth.accounts.wallet.add(signer);

      // Get the current nonce to avoid conflicts with pending transactions
      const nonce = await web3.eth.getTransactionCount(
        signer.address,
        "pending",
      );
      console.log(`Using nonce: ${nonce}`);

      // Get gas price and apply multiplier
      const baseGasPrice = await chain.getGasPrice();
      const gasPrice = Math.trunc(
        Number(baseGasPrice) * deploymentConfig.gasPriceMultiplier,
      );

      const estimatedGas = await web3.eth.estimateGas({
        from: signer.address,
        to: accountAddress,
        value: web3.utils.toWei(`${minBalance}`, "ether"),
      });

      const tx = await web3.eth.sendTransaction({
        from: signer.address,
        gas: estimatedGas * deploymentConfig.gasMultiplier,
        gasPrice: gasPrice.toString(),
        nonce: nonce,
        to: accountAddress,
        value: web3.utils.toWei(`${minBalance}`, "ether"),
        // // Uncomment this if your tx are getting stuck in the mempool. Or if you get this error:
        // // "An existing transaction had higher priority"
        // maxPriorityFeePerGas: gasPrice.toString(),
      });

      console.log(
        `Topped up the ${accountName} address. Tx:`,
        tx.transactionHash,
      );
    }
  }
}

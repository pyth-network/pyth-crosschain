/** biome-ignore-all lint/suspicious/noConsole: CLI script */
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Wallet } from "@coral-xyz/anchor";
import type { PythCluster } from "@pythnetwork/client/lib/cluster";
import { getPythClusterApiUrl } from "@pythnetwork/client/lib/cluster";
import {
  CosmosUpgradeContract,
  EvmExecute,
  EvmSetWormholeAddress,
  EvmUpgradeContract,
  getProposalInstructions,
  MultisigParser,
  SetDataSources,
  SetFee,
  UpdateTrustedSigner256Bit,
  UpdateTrustedSigner264Bit,
  UpgradeSuiLazerContract,
  WithdrawFee,
  WormholeMultisigInstruction,
} from "@pythnetwork/xc-admin-common";
import type { AccountMeta } from "@solana/web3.js";
import { Keypair, PublicKey } from "@solana/web3.js";
import SquadsMeshClass from "@sqds/mesh";
import Web3 from "web3";
import yargs from "yargs";
import { hideBin } from "yargs/helpers";

import {
  CosmWasmChain,
  EvmChain,
  IotaChain,
  SuiChain,
} from "../src/core/chains";
import { IotaLazerContract, SuiLazerContract } from "../src/core/contracts";
import {
  EvmEntropyContract,
  EvmLazerContract,
  EvmPriceFeedContract,
  EvmWormholeContract,
  getCodeDigestWithoutAddress,
} from "../src/core/contracts/evm";
import { DefaultStore } from "../src/node/utils/store";
import type { ProposedAction } from "./proposal_review";
import {
  actionNameOf,
  groupByTargetChain,
  identifyDataSources,
  reviewProposedActions,
} from "./proposal_review";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));

function getSquadsMesh() {
  // Handle nested default export from @sqds/mesh
  return (
    (SquadsMeshClass as { default?: typeof SquadsMeshClass }).default ??
    SquadsMeshClass
  );
}

function evmChainsFor(targetChainId: string, cluster: PythCluster): EvmChain[] {
  return Object.values(DefaultStore.chains).filter(
    (chain): chain is EvmChain =>
      chain instanceof EvmChain &&
      chain.isMainnet() === (cluster === "mainnet-beta") &&
      chain.wormholeChainName === targetChainId,
  );
}

function pythContractsOn(chain: EvmChain): EvmPriceFeedContract[] {
  return Object.values(DefaultStore.contracts).filter(
    (contract): contract is EvmPriceFeedContract =>
      contract instanceof EvmPriceFeedContract &&
      contract.getChain().getId() === chain.getId(),
  );
}

/** Render a unix-seconds expiry as `<seconds> (<ISO date>)`. */
function formatExpiry(expiresAt: bigint): string {
  // The largest timestamp a JS Date can hold is 8.64e15 ms.
  const expiresAtMs = expiresAt * 1000n;
  if (expiresAtMs > 8_640_000_000_000_000n) {
    return `${expiresAt} (too large to render as a date)`;
  }
  return `${expiresAt} (${new Date(Number(expiresAtMs)).toISOString()})`;
}

const parser = yargs(hideBin(process.argv))
  .usage("Usage: $0 --cluster <cluster_id> --proposal <proposal_address>")
  .options({
    "allow-governance-transfer": {
      default: false,
      desc: "Downgrade governance data source transfer actions from a failure to a warning. Only set this when the proposal is deliberately handing governance to a new emitter",
      type: "boolean",
    },
    cluster: {
      demandOption: true,
      desc: "Multsig Cluster name to check proposal on can be one of [devnet, testnet, mainnet-beta]",
      type: "string",
    },
    "contract-type": {
      choices: ["entropy", "lazer"],
      demandOption: false,
      desc: "Type of EVM contract to verify (entropy or lazer). Required when checking EvmExecute instructions.",
      type: "string",
    },
    proposal: {
      demandOption: true,
      desc: "The proposal address to check",
      type: "string",
    },
  });

async function main() {
  const argv = await parser.argv;
  const cluster = argv.cluster as PythCluster;
  const mesh = getSquadsMesh();
  const squad = mesh.endpoint(
    getPythClusterApiUrl(cluster),
    new Wallet(Keypair.generate()), // dummy wallet
  );
  const transaction = await squad.getTransaction(new PublicKey(argv.proposal));
  const instructions = await getProposalInstructions(squad, transaction);
  const multisigParser = MultisigParser.fromCluster(cluster);
  const parsedInstructions = instructions.map((instruction) => {
    return multisigParser.parseInstruction({
      data: instruction.data as Buffer,
      keys: instruction.keys as AccountMeta[],
      programId: instruction.programId,
    });
  });

  for (const instruction of parsedInstructions) {
    if (instruction instanceof WormholeMultisigInstruction) {
      if (instruction.governanceAction instanceof EvmSetWormholeAddress) {
        console.log(
          `Verifying EVM set wormhole address on ${instruction.governanceAction.targetChainId}`,
        );
        for (const chain of Object.values(DefaultStore.chains)) {
          if (
            chain instanceof EvmChain &&
            chain.wormholeChainName ===
              instruction.governanceAction.targetChainId
          ) {
            const address = instruction.governanceAction.address;
            const contract = new EvmWormholeContract(chain, address);
            const currentIndex = await contract.getCurrentGuardianSetIndex();
            const guardianSet = await contract.getGuardianSet();

            const proxyContract = new EvmPriceFeedContract(chain, address);
            const proxyCode = await proxyContract.getCode();
            const receiverImplementation =
              await proxyContract.getImplementationAddress();
            const implementationCode = await new EvmPriceFeedContract(
              chain,
              receiverImplementation,
            ).getCode();
            const proxyDigest = Web3.utils.keccak256(proxyCode);
            const implementationDigest =
              Web3.utils.keccak256(implementationCode);
            const guardianSetDigest = Web3.utils.keccak256(
              JSON.stringify(guardianSet),
            );
            console.log(
              `${chain.getId()}  Address:\t\t${address}\nproxy digest:\t\t${proxyDigest}\nimplementation digest:\t${implementationDigest} \nguardian set index:\t${currentIndex} \nguardian set:\t\t${guardianSetDigest}`,
            );
          }
        }
      }
      if (instruction.governanceAction instanceof EvmUpgradeContract) {
        console.log(
          `Verifying EVM Upgrade Contract on ${instruction.governanceAction.targetChainId}`,
        );
        for (const chain of Object.values(DefaultStore.chains)) {
          if (
            chain instanceof EvmChain &&
            chain.isMainnet() === (cluster === "mainnet-beta") &&
            chain.wormholeChainName ===
              instruction.governanceAction.targetChainId
          ) {
            const address = instruction.governanceAction.address;
            const contract = new EvmPriceFeedContract(chain, address);
            const code = await contract.getCodeDigestWithoutAddress();
            // this should be the same keccak256 of the deployedCode property generated by truffle
            console.log(`${chain.getId()}  Address:${address} digest:${code}`);
          }
        }
      }
      if (instruction.governanceAction instanceof SetDataSources) {
        const { targetChainId, dataSources } = instruction.governanceAction;
        console.log(`\nVerifying SetDataSources on ${targetChainId}`);
        for (const source of dataSources) {
          console.log(`  ${source.emitterChain}:${source.emitterAddress}`);
        }
        const matched = identifyDataSources(dataSources);
        console.log(
          matched === undefined
            ? "  these match no deployment config in this repo"
            : `  these are the ${matched} data sources`,
        );
      }
      if (instruction.governanceAction instanceof CosmosUpgradeContract) {
        console.log(
          `Verifying Cosmos Upgrade Contract on ${instruction.governanceAction.targetChainId}`,
        );
        for (const chain of Object.values(DefaultStore.chains)) {
          if (
            chain instanceof CosmWasmChain &&
            chain.wormholeChainName ===
              instruction.governanceAction.targetChainId
          ) {
            const codeId = instruction.governanceAction.codeId;
            const code = await chain.getCode(Number(codeId));
            // this should be the same checksums.txt in our release file
            console.log(
              `${chain.getId()} Code Id:${codeId} digest:${createHash("sha256")
                .update(code)
                .digest("hex")}`,
            );
          }
        }
      }
      if (instruction.governanceAction instanceof SetFee) {
        const { targetChainId, newFeeValue, newFeeExpo } =
          instruction.governanceAction;
        const newFee = instruction.governanceAction.getNewFeeAmount();

        console.log(`\nVerifying SetFee on ${targetChainId}`);
        console.log(
          `  new fee: ${
            newFee ?? `<expo ${newFeeExpo} exceeds ${SetFee.MAX_EXPO}>`
          } (${newFeeValue} * 10^${newFeeExpo})`,
        );
        for (const chain of evmChainsFor(targetChainId, cluster)) {
          for (const contract of pythContractsOn(chain)) {
            const currentFee = await contract.getBaseUpdateFee();
            console.log(
              `${chain.getId()}  Address:${contract.address} current fee:${currentFee.amount}`,
            );
          }
        }
      }
      if (instruction.governanceAction instanceof WithdrawFee) {
        const { targetChainId, expo } = instruction.governanceAction;
        const recipient = `0x${instruction.governanceAction.targetAddress.toString("hex")}`;
        const requested = instruction.governanceAction.getTotalAmount();

        console.log(`\nVerifying WithdrawFee on ${targetChainId}`);
        console.log(`  recipient: ${recipient}`);
        console.log(
          `  amount:    ${
            requested ?? `<expo ${expo} exceeds ${WithdrawFee.MAX_EXPO}>`
          }`,
        );
        for (const chain of evmChainsFor(targetChainId, cluster)) {
          const web3 = chain.getWeb3();
          const hasCode = (await web3.eth.getCode(recipient)) !== "0x";
          const recipientBalance = BigInt(await web3.eth.getBalance(recipient));
          if (hasCode || recipientBalance > 0n) {
            console.log(
              `${chain.getId()}  recipient exists — code:${hasCode ? "yes" : "no"} balance:${recipientBalance}`,
            );
          } else {
            console.log(
              `${chain.getId()}  RECIPIENT DOES NOT EXIST — ${recipient} has no code and no balance on this chain`,
            );
          }
          // A chain can host several Pyth deployments, only one of which
          // executes this instruction, so the withdrawal only definitely
          // reverts when none of them holds the requested amount.
          let funded = false;
          for (const contract of pythContractsOn(chain)) {
            const balance = (await contract.getTotalFee()).amount;
            funded ||= requested !== undefined && requested <= balance;
            console.log(
              `${chain.getId()}  Address:${contract.address} balance:${balance}`,
            );
          }
          if (requested !== undefined && !funded) {
            console.log(
              `${chain.getId()}  INSUFFICIENT BALANCE — no Pyth contract on ${chain.getId()} holds ${requested}, withdrawFee reverts`,
            );
          }
        }
      }
      if (instruction.governanceAction instanceof EvmExecute) {
        console.log(
          `\nVerifying EVMExecute on ${instruction.governanceAction.targetChainId}`,
        );
        for (const chain of Object.values(DefaultStore.chains)) {
          if (
            chain instanceof EvmChain &&
            chain.wormholeChainName ===
              instruction.governanceAction.targetChainId
          ) {
            const executorAddress =
              instruction.governanceAction.executorAddress;
            const callAddress = instruction.governanceAction.callAddress;
            const calldata = instruction.governanceAction.calldata;

            // Get contract type from flag, default to "entropy" for backward compatibility
            const contractType = argv["contract-type"] ?? "entropy";

            const contract: EvmEntropyContract | EvmLazerContract =
              contractType === "lazer"
                ? new EvmLazerContract(chain, callAddress)
                : new EvmEntropyContract(chain, callAddress);
            const owner = await contract.getOwner();

            if (
              executorAddress.toUpperCase() !==
              owner.replace("0x", "").toUpperCase()
            ) {
              console.log(
                `Executor Address: ${executorAddress.toUpperCase()} is not equal to Owner Address: ${owner
                  .replace("0x", "")
                  .toUpperCase()}`,
              );
              continue;
            }

            const calldataHex = calldata.toString("hex");
            const web3 = new Web3();
            const selectorOf = (signature: string) =>
              web3.eth.abi.encodeFunctionSignature(signature).replace("0x", "");
            const selector = calldataHex.slice(0, 8);
            const args = "0x" + calldataHex.slice(8);

            const isUpgradeTo = selector === selectorOf("upgradeTo(address)");
            if (
              isUpgradeTo ||
              selector === selectorOf("upgradeToAndCall(address,bytes)")
            ) {
              let newImplementationAddress: string;
              let callDescription: string;
              if (isUpgradeTo) {
                newImplementationAddress = web3.eth.abi.decodeParameter(
                  "address",
                  args,
                ) as unknown as string;
                callDescription = `upgradeTo(${newImplementationAddress})`;
              } else {
                const decoded = web3.eth.abi.decodeParameters(
                  ["address", "bytes"],
                  args,
                );
                newImplementationAddress = decoded[0] as string;
                callDescription = `upgradeToAndCall(${newImplementationAddress}, ${(decoded[1] as string | null) ?? "0x"})`;
              }
              const newImplementationCode = await getCodeDigestWithoutAddress(
                chain.getWeb3(),
                newImplementationAddress,
              );
              // this should be the same keccak256 of the deployedCode property generated by truffle
              console.log(
                `${chain.getId()}  call ${callDescription} on ${contract.getType()} at address:${callAddress} from executor:${executorAddress}.`,
              );
              console.log(
                `${chain.getId()}    new implementation address:${newImplementationAddress} has code digest:${newImplementationCode}`,
              );
            } else if (selector === selectorOf("setPythFee(uint128)")) {
              const newFee = BigInt(
                web3.eth.abi.decodeParameter(
                  "uint128",
                  args,
                ) as unknown as string,
              );
              let currentFee = "<unavailable>";
              try {
                const currentFeeHex = await chain.getWeb3().eth.call({
                  data: web3.eth.abi.encodeFunctionSignature("getPythFee()"),
                  to: callAddress,
                });
                currentFee = BigInt(currentFeeHex).toString();
              } catch {
                // leave "<unavailable>"; the decoded proposal value is still shown
              }
              console.log(
                `${chain.getId()}  call setPythFee(${newFee}) on ${contract.getType()} at address:${callAddress} from executor:${executorAddress}.`,
              );
              console.log(
                `${chain.getId()}    current on-chain fee: ${currentFee} wei -> proposed: ${newFee} wei`,
              );
            } else if (
              selector === selectorOf("withdrawFee(address,uint128)")
            ) {
              const decoded = web3.eth.abi.decodeParameters(
                ["address", "uint128"],
                args,
              );
              const targetAddress = decoded[0] as string;
              const amount = BigInt(decoded[1] as string);
              console.log(
                `${chain.getId()}  call withdrawFee(${targetAddress}, ${amount}) on ${contract.getType()} at address:${callAddress} from executor:${executorAddress}.`,
              );
              const targetCode = await chain
                .getWeb3()
                .eth.getCode(targetAddress);
              if (targetCode === "0x" || targetCode === "") {
                console.log(
                  `${chain.getId()}    WARNING: withdraw target ${targetAddress} has NO code on this chain (expected a deployed multisig)`,
                );
              } else {
                console.log(
                  `${chain.getId()}    withdraw target ${targetAddress} is a deployed contract (code digest:${Web3.utils.keccak256(targetCode)})`,
                );
              }
              if (contract instanceof EvmEntropyContract) {
                const accrued = BigInt(await contract.getAccruedPythFees());
                // Accrued fees decrease only via a governance withdrawFee, so
                // the proposal amount must be <= the current accrued balance or
                // the withdrawal would revert.
                if (amount > accrued) {
                  console.log(
                    `${chain.getId()}    WARNING: amount ${amount} exceeds current accrued fees ${accrued} — execution would revert`,
                  );
                } else {
                  console.log(
                    `${chain.getId()}    amount ${amount} <= current accrued fees ${accrued}`,
                  );
                }
              }
            } else if (selector === selectorOf("setVerificationFee(uint256)")) {
              const newFee = BigInt(
                web3.eth.abi.decodeParameter(
                  "uint256",
                  args,
                ) as unknown as string,
              );
              let currentFee = "<unavailable>";
              try {
                const currentFeeHex = await chain.getWeb3().eth.call({
                  data: web3.eth.abi.encodeFunctionSignature(
                    "verification_fee()",
                  ),
                  to: callAddress,
                });
                currentFee = BigInt(currentFeeHex).toString();
              } catch {
                // leave "<unavailable>"; the decoded proposal value is still shown
              }
              console.log(
                `${chain.getId()}  call setVerificationFee(${newFee}) on ${contract.getType()} at address:${callAddress} from executor:${executorAddress}.`,
              );
              console.log(
                `${chain.getId()}    current on-chain fee: ${currentFee} wei -> proposed: ${newFee} wei`,
              );
            } else if (
              selector === selectorOf("updateTrustedSigner(address,uint256)")
            ) {
              const decoded = web3.eth.abi.decodeParameters(
                ["address", "uint256"],
                args,
              );
              const trustedSigner = decoded[0] as string;
              const expiresAt = BigInt(decoded[1] as string);
              const isRemoval = expiresAt === 0n;
              const isZeroAddress = /^0x0{40}$/i.test(trustedSigner);
              const lazerContract = new EvmLazerContract(chain, callAddress);
              console.log(
                `${chain.getId()}  call updateTrustedSigner(${trustedSigner}, ${expiresAt}) on ${lazerContract.getType()} at address:${callAddress} from executor:${executorAddress}.`,
              );
              if (isZeroAddress) {
                // On-chain, address(0) matches the first empty slot: the call
                // changes that slot's expiry (or succeeds as a no-op removal)
                // and never adds a signer.
                console.log(
                  `${chain.getId()}    WARNING: trusted signer is the zero address; this call adds no signer`,
                );
              } else {
                console.log(
                  `${chain.getId()}    ${isRemoval ? "removes" : "adds or updates"} trusted signer ${trustedSigner}`,
                );
              }
              if (!isRemoval) {
                console.log(
                  `${chain.getId()}    expires at: ${formatExpiry(expiresAt)}`,
                );
                if (expiresAt <= BigInt(Math.floor(Date.now() / 1000))) {
                  console.log(
                    `${chain.getId()}    WARNING: expiry ${expiresAt} is not in the future; the signer would not be valid`,
                  );
                }
              }
              let signers: { address: string; expiresAt: bigint }[];
              try {
                signers = await lazerContract.getTrustedSigners();
              } catch (error) {
                console.log(
                  `${chain.getId()}    could not read current trusted signers: ${String(error)}`,
                );
                continue;
              }
              const current = signers.find(
                (signer) =>
                  signer.address.toLowerCase() === trustedSigner.toLowerCase(),
              );
              // Skip the add/revert prediction for the zero address; see the
              // warning above. getTrustedSigners() never lists it.
              if (current === undefined && !isZeroAddress) {
                console.log(
                  `${chain.getId()}    signer is not currently trusted (${signers.length}/100 slots in use)`,
                );
                if (isRemoval) {
                  console.log(
                    `${chain.getId()}    WARNING: removing a signer that is not trusted; this call will revert with "no such pubkey"`,
                  );
                } else if (signers.length >= 100) {
                  console.log(
                    `${chain.getId()}    WARNING: all 100 signer slots are in use; this call will revert with "no space for new signer"`,
                  );
                }
              } else if (current !== undefined) {
                console.log(
                  `${chain.getId()}    current expiry: ${formatExpiry(current.expiresAt)}`,
                );
              }
              for (const signer of signers) {
                console.log(
                  `${chain.getId()}    on-chain signer ${signer.address} expires at ${formatExpiry(signer.expiresAt)}`,
                );
              }
            } else if (selector === selectorOf("withdrawFees(address)")) {
              const recipient = web3.eth.abi.decodeParameter(
                "address",
                args,
              ) as unknown as string;
              console.log(
                `${chain.getId()}  call withdrawFees(${recipient}) on ${contract.getType()} at address:${callAddress} from executor:${executorAddress}.`,
              );
              if (BigInt(recipient) === 0n) {
                console.log(
                  `${chain.getId()}    WARNING: recipient is the zero address; this call will revert with "Invalid recipient"`,
                );
              } else {
                const balance = await chain
                  .getWeb3()
                  .eth.getBalance(callAddress);
                console.log(
                  `${chain.getId()}    sends the whole contract balance: ${balance} wei`,
                );
                const recipientCode = await chain
                  .getWeb3()
                  .eth.getCode(recipient);
                if (recipientCode === "0x" || recipientCode === "") {
                  console.log(
                    `${chain.getId()}    WARNING: recipient ${recipient} has NO code on this chain (expected a deployed multisig)`,
                  );
                } else {
                  console.log(
                    `${chain.getId()}    recipient ${recipient} is a deployed contract (code digest:${Web3.utils.keccak256(recipientCode)})`,
                  );
                }
              }
            } else {
              console.log(
                `${chain.getId()}  call with UNKNOWN selector 0x${selector} on ${contract.getType()} at address:${callAddress} from executor:${executorAddress}.`,
              );
              console.log(`${chain.getId()}    raw calldata: 0x${calldataHex}`);
            }
          }
        }
      }
      if (
        instruction.governanceAction instanceof UpdateTrustedSigner264Bit ||
        instruction.governanceAction instanceof UpdateTrustedSigner256Bit
      ) {
        const { targetChainId, publicKey, expiresAt } =
          instruction.governanceAction;

        console.log(
          `Verifying ${instruction.governanceAction.action} on '${targetChainId}'`,
        );

        const expiresAtMs = expiresAt * 1000n;
        if (expiresAtMs > Number.MAX_SAFE_INTEGER) {
          console.error(
            "expiration value in milliseconds cannot be represented as a JS integer:",
            expiresAtMs,
          );
          continue;
        }
        const expiresAtDate = new Date(Number(expiresAtMs));

        console.log("Trusted signer proposal info:");
        console.log("  public key:", publicKey);
        console.log("  expires at:", expiresAtDate);
      }
      if (instruction.governanceAction instanceof UpgradeSuiLazerContract) {
        const { targetChainId, version, hash } = instruction.governanceAction;

        console.log(`Verifying UpgradeSuiLazerContract on '${targetChainId}'`);

        if (targetChainId === "sui") {
          const chain = DefaultStore.chains.sui_mainnet;

          if (!(chain instanceof SuiChain)) {
            console.error("Could not find valid Sui mainnet chain in store");
            continue;
          }

          const packagePath = path.resolve(
            scriptDir,
            "../../lazer/contracts/sui",
          );

          const contracts = Object.values(DefaultStore.lazer_contracts)
            .filter((c) => c instanceof SuiLazerContract)
            .filter((c) => c.chain.isMainnet());

          if (contracts.length === 0) {
            console.error("Could not find valid Sui Lazer contract in store");
            continue;
          }

          const client = chain.getProvider();
          for (const contract of contracts) {
            const info = await chain.getStatePackageInfo(
              client,
              contract.stateId,
            );
            if (BigInt(info.version) + 1n !== version) {
              console.log(
                "Proposal upgrade version does not follow current version:",
              );
              console.log(
                `  current version is ${info.version}, proposed ${version}`,
              );
            }
          }

          await chain.updateLazerMeta(packagePath, {
            receiver_chain_id: chain.getWormholeChainId(),
            version: version.toString(),
          });
          const pkg = await chain.buildPackage(packagePath);
          const buildHash = Buffer.from(pkg.digest).toString("hex");
          if (buildHash !== hash) {
            console.log("Proposal package digest does not match local build:");
            console.log(`  expected ${buildHash}`);
            console.log(`     found ${hash}`);
          }
        } else if (targetChainId.startsWith("iota_sui_")) {
          const chain = Object.values(DefaultStore.chains).find(
            (candidate) =>
              candidate instanceof IotaChain &&
              candidate.wormholeChainName === targetChainId,
          );

          if (!(chain instanceof IotaChain)) {
            console.error(`'${targetChainId}' is not a valid IOTA chain`);
            continue;
          }

          const packagePath = path.resolve(
            scriptDir,
            "../../lazer/contracts/iota",
          );

          const contracts = Object.values(DefaultStore.lazer_contracts)
            .filter((contract) => contract instanceof IotaLazerContract)
            .filter((contract) => contract.chain.getId() === chain.getId());

          if (contracts.length === 0) {
            console.error(
              `Could not find valid IOTA Lazer contract for '${targetChainId}' in store`,
            );
            continue;
          }

          const client = chain.getProvider();
          for (const contract of contracts) {
            const info = await chain.getStatePackageInfo(
              client,
              contract.stateId,
            );
            if (BigInt(info.version) + 1n !== version) {
              console.log(
                "Proposal upgrade version does not follow current version:",
              );
              console.log(
                `  current version is ${info.version}, proposed ${version}`,
              );
            }

            await chain.updateLazerMeta(
              packagePath,
              {
                receiver_chain_id: chain.getWormholeChainId(),
                version: version.toString(),
              },
              info.package,
            );
            const pkg = await chain.buildLazerPackage(
              packagePath,
              contract.wormholeStateId,
            );
            const buildHash = Buffer.from(pkg.digest).toString("hex");
            if (buildHash !== hash) {
              console.log(
                "Proposal package digest does not match local build:",
              );
              console.log(`  expected ${buildHash}`);
              console.log(`     found ${hash}`);
            }
          }
        } else {
          console.log(`Unsupported target chain '${targetChainId}'`);
        }
      }
    }
  }

  // Governance actions are chain-scoped and only their order within a chain matters, so this is
  // the shape a reviewer has to reason about, not the flat list above.
  const proposedActions: ProposedAction[] = parsedInstructions.flatMap(
    (instruction, index) =>
      instruction instanceof WormholeMultisigInstruction &&
      instruction.governanceAction !== undefined
        ? [{ action: instruction.governanceAction, index }]
        : [],
  );
  const byChain = groupByTargetChain(proposedActions);

  console.log(
    `\n=== ${proposedActions.length} governance action(s) across ${byChain.size} target chain(s) ===`,
  );
  for (const [chainName, entries] of byChain) {
    console.log(`\n${chainName}`);
    for (const entry of entries) {
      console.log(`  #${entry.index + 1}  ${actionNameOf(entry.action)}`);
    }
  }

  const findings = reviewProposedActions(proposedActions, {
    allowGovernanceTransfer: argv.allowGovernanceTransfer,
  });
  if (findings.length === 0) {
    console.log("\nNo problems found.");
    return;
  }
  console.log(`\n=== ${findings.length} finding(s) ===`);
  for (const finding of findings) {
    console.log(`  ${finding.severity}  ${finding.message}`);
  }
  if (findings.some((finding) => finding.severity === "CRITICAL")) {
    console.log(
      "\nDo not approve this proposal until every CRITICAL finding is explained.",
    );
    process.exitCode = 1;
  }
}

main();

/** biome-ignore-all lint/suspicious/noConsole: this is a CLI script */

/**
 * Proposes one multisig proposal that adds (or updates the expiry of) a Lazer
 * trusted signer on every Lazer contract in the store for one network.
 *
 * A Lazer signing key has three on-chain forms, and each ecosystem stores one or
 * more of them:
 * - EVM address (20 bytes): EVM contracts, Solana `trusted_ecdsa_signers`.
 * - ed25519 public key (32 bytes, base58): Solana `trusted_signers`, Cardano.
 * - compressed secp256k1 public key (33 bytes, hex): Sui, IOTA, Stellar.
 *
 * Every contract whose key form was not passed is skipped, and the skip is
 * printed. EVM, Sui, IOTA, Stellar and Cardano get a Wormhole governance
 * payload. Solana gets a direct instruction, signed by the vault authority,
 * which is the program's `top_authority` on mainnet.
 */

import { ECDH } from "node:crypto";

import type { ProposedAction } from "@pythnetwork/xc-admin-common";
import { PublicKey } from "@solana/web3.js";
import { getAddress, isAddress } from "viem";
import { publicKeyToAddress } from "viem/accounts";
import yargs from "yargs";
import { hideBin } from "yargs/helpers";

import {
  CardanoLazerContract,
  EvmLazerContract,
  IotaLazerContract,
  SolanaLazerContract,
  StellarLazerContract,
  SuiLazerContract,
} from "../src/core/contracts";
import { loadHotWallet } from "../src/node/utils/governance";
import { DefaultStore } from "../src/node/utils/store";

const parser = yargs(hideBin(process.argv))
  .usage(
    "Usage: $0 --expires-at <unix seconds> [--evm-signer <0x address>] " +
      "[--ed25519-signer <base58>] [--secp256k1-signer <hex33>] " +
      "[--testnet] [--chain <id>..] [--exclude-chain <id>..] [--ops-key-path <path> | --dry-run]",
  )
  .options({
    chain: {
      desc: "Only include contracts on these chain ids. Defaults to every chain of the network",
      type: "array",
    },
    "dry-run": {
      default: false,
      desc: "Build and print every action, but do not submit the proposal",
      type: "boolean",
    },
    "ed25519-signer": {
      desc: "ed25519 signer public key, base58. Added to Solana (ed25519 set) and Cardano",
      type: "string",
    },
    "evm-signer": {
      desc: "EVM address of the secp256k1 signer. Added to EVM and Solana (ECDSA set)",
      type: "string",
    },
    "exclude-chain": {
      desc: "Leave out contracts on these chain ids",
      type: "array",
    },
    "expires-at": {
      demandOption: true,
      desc: "Expiration timestamp (unix seconds) of the new signer",
      type: "number",
    },
    "ops-key-path": {
      desc: "Path to the ops key file that pays for the proposal. Required unless --dry-run",
      type: "string",
    },
    "secp256k1-signer": {
      desc: "33-byte compressed secp256k1 signer public key, hex without 0x. Added to Sui, IOTA and Stellar. Must match --evm-signer if both are set",
      type: "string",
    },
    testnet: {
      default: false,
      desc: "Target testnet contracts instead of mainnet. Pass the matching --vault",
      type: "boolean",
    },
    vault: {
      default: "mainnet-beta_FVQyHcooAtThJ83XFrNnv74BcinbRH3bRmfFamAHBfuj",
      desc: "Vault ID",
      type: "string",
    },
  });

/** EVM address of a compressed secp256k1 public key. */
function secp256k1ToEvmAddress(compressedHex: string): string {
  const uncompressed = ECDH.convertKey(
    compressedHex,
    "secp256k1",
    "hex",
    "hex",
    "uncompressed",
  ) as string;
  return publicKeyToAddress(`0x${uncompressed}`);
}

type Signers = {
  evm?: string;
  ed25519?: PublicKey;
  secp256k1?: string;
};

function parseSigners(argv: {
  "evm-signer": string | undefined;
  "ed25519-signer": string | undefined;
  "secp256k1-signer": string | undefined;
}): Signers {
  const signers: Signers = {};
  if (argv["evm-signer"] !== undefined) {
    // Strict isAddress rejects a mixed-case address with a bad checksum, which
    // getAddress alone would silently re-checksum.
    if (!isAddress(argv["evm-signer"])) {
      throw new Error(
        `--evm-signer ${argv["evm-signer"]} is not a valid address (bad format or checksum)`,
      );
    }
    signers.evm = getAddress(argv["evm-signer"]);
  }
  if (argv["ed25519-signer"] !== undefined) {
    signers.ed25519 = new PublicKey(argv["ed25519-signer"]);
  }
  if (argv["secp256k1-signer"] !== undefined) {
    const key = argv["secp256k1-signer"].replace(/^0x/, "").toLowerCase();
    if (!/^0[23][0-9a-f]{64}$/.test(key)) {
      throw new Error(
        "--secp256k1-signer must be a 33-byte compressed key: 02 or 03 followed by 64 hex chars",
      );
    }
    const derived = secp256k1ToEvmAddress(key);
    console.log(`--secp256k1-signer has EVM address ${derived}`);
    if (signers.evm !== undefined && derived !== signers.evm) {
      throw new Error(
        `--secp256k1-signer has EVM address ${derived}, which is not --evm-signer ${signers.evm}`,
      );
    }
    signers.secp256k1 = key;
    // The secp256k1 key implies the EVM address, so EVM chains and the Solana
    // ECDSA set get the signer without --evm-signer.
    signers.evm ??= derived;
  }
  if (
    signers.evm === undefined &&
    signers.ed25519 === undefined &&
    signers.secp256k1 === undefined
  ) {
    throw new Error("Pass at least one signer key");
  }
  return signers;
}

type LazerContract = (typeof DefaultStore.lazer_contracts)[string];

/**
 * Build the actions that add the signers to one contract. Returns the actions
 * and a line per action (or per skipped key form) for the log.
 */
async function buildActions(
  contract: LazerContract,
  signers: Signers,
  expiresAt: bigint,
  vaultAuthority: PublicKey,
): Promise<{ actions: ProposedAction[]; notes: string[] }> {
  const actions: ProposedAction[] = [];
  const notes: string[] = [];
  const skip = (flag: string) => notes.push(`skipped: needs ${flag}`);

  if (contract instanceof EvmLazerContract) {
    if (signers.evm === undefined) skip("--evm-signer");
    else {
      actions.push({
        payload: await contract.generateUpdateTrustedSignerPayload(
          signers.evm,
          Number(expiresAt),
        ),
      });
      notes.push(`executor payload: updateTrustedSigner(${signers.evm})`);
    }
  } else if (contract instanceof SolanaLazerContract) {
    // The instructions only execute if the vault signs as the program's
    // `top_authority`. Check it now rather than after the proposal passes.
    const topAuthority = await contract.getTopAuthority();
    if (topAuthority !== vaultAuthority.toBase58()) {
      throw new Error(
        `Program top_authority is ${topAuthority}, not the vault authority ${vaultAuthority.toBase58()}`,
      );
    }
    if (signers.ed25519 === undefined) skip("--ed25519-signer");
    else {
      actions.push({
        instruction: contract.buildUpdateTrustedSignerInstruction(
          vaultAuthority,
          signers.ed25519,
          expiresAt,
        ),
      });
      notes.push(`instruction: update(${signers.ed25519.toBase58()})`);
    }
    if (signers.evm === undefined) skip("--evm-signer");
    else {
      actions.push({
        instruction: contract.buildUpdateTrustedEcdsaSignerInstruction(
          vaultAuthority,
          signers.evm,
          expiresAt,
        ),
      });
      notes.push(`instruction: update_ecdsa_signer(${signers.evm})`);
    }
  } else if (contract instanceof CardanoLazerContract) {
    if (signers.ed25519 === undefined) skip("--ed25519-signer");
    else {
      const hex = signers.ed25519.toBuffer().toString("hex");
      actions.push({
        payload: contract.generateUpdateTrustedSignerPayload(hex, expiresAt),
      });
      notes.push(`payload: UpdateTrustedSigner256Bit(${hex})`);
    }
  } else if (
    contract instanceof SuiLazerContract ||
    contract instanceof IotaLazerContract
  ) {
    if (signers.secp256k1 === undefined) skip("--secp256k1-signer");
    else {
      actions.push({
        payload: contract.chain.generateGovernanceUpdateTrustedSignerPayload(
          signers.secp256k1,
          expiresAt,
        ),
      });
      notes.push(`payload: UpdateTrustedSigner264Bit(${signers.secp256k1})`);
    }
  } else if (contract instanceof StellarLazerContract) {
    if (signers.secp256k1 === undefined) skip("--secp256k1-signer");
    else {
      actions.push({
        payload: await contract.generateUpdateTrustedSignerPayload(
          signers.secp256k1,
          expiresAt,
        ),
      });
      notes.push(
        `executor payload: update_trusted_signer(${signers.secp256k1})`,
      );
    }
  } else {
    notes.push("skipped: unsupported contract type");
  }
  return { actions, notes };
}

async function main() {
  const argv = await parser.argv;

  if (argv["expires-at"] < Date.now() / 1000) {
    throw new Error("Expiration timestamp must be in the future");
  }
  if (!argv["dry-run"] && argv["ops-key-path"] === undefined) {
    throw new Error("Pass --ops-key-path, or --dry-run to only print actions");
  }
  const expiresAt = BigInt(argv["expires-at"]);
  const signers = parseSigners(argv);
  const chainFilter = argv.chain?.map(String);
  const excluded = new Set(argv["exclude-chain"]?.map(String) ?? []);

  const vault = DefaultStore.vaults[argv.vault];
  if (!vault) {
    throw new Error(`Vault with ID '${argv.vault}' does not exist.`);
  }
  const vaultAuthority = vault.getEmitter();
  console.log(`Vault ${vault.getId()}, authority ${vaultAuthority.toBase58()}`);

  const contracts = Object.values(DefaultStore.lazer_contracts).filter(
    (contract) =>
      contract.chain.isMainnet() !== argv.testnet &&
      !excluded.has(contract.chain.getId()) &&
      (chainFilter === undefined ||
        chainFilter.includes(contract.chain.getId())),
  );
  if (chainFilter !== undefined) {
    const found = new Set(contracts.map((c) => c.chain.getId()));
    const missing = chainFilter.filter((id) => !found.has(id));
    if (missing.length > 0) {
      throw new Error(`No Lazer contract on chain(s): ${missing.join(", ")}`);
    }
  }

  const actions: ProposedAction[] = [];
  const failed: string[] = [];
  for (const contract of contracts) {
    console.log(`\n${contract.getId()}`);
    try {
      const built = await buildActions(
        contract,
        signers,
        expiresAt,
        vaultAuthority,
      );
      actions.push(...built.actions);
      for (const note of built.notes) console.log(`  ${note}`);
    } catch (error) {
      failed.push(contract.getId());
      console.error(`  failed: ${String(error)}`);
    }
  }

  // A partial proposal would leave chains without the new signer, so stop.
  if (failed.length > 0) {
    throw new Error(
      `Could not build actions for ${failed.length.toString()} contract(s): ${failed.join(", ")}. Fix the cause or leave them out with --exclude-chain`,
    );
  }
  if (actions.length === 0) {
    throw new Error("No actions to propose");
  }

  console.log(`\n${actions.length.toString()} action(s) in total`);
  if (argv["dry-run"]) {
    console.log("Dry run, no proposal was submitted");
    return;
  }

  const wallet = loadHotWallet(argv["ops-key-path"] as string);
  console.log("Using wallet", wallet.publicKey.toBase58());
  vault.connect(wallet);
  const proposal = await vault.proposeActions(actions);
  console.log("Proposal address", proposal.address.toBase58());
}

await main();
